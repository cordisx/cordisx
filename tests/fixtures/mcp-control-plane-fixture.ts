import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'
import {
  type ControlPlaneAidenRuntime,
  type ControlPlanePlatformSource,
  type ControlPlaneRuntimeTargetV1,
  ControlPlaneService,
  type ControlPlaneTaskDetailV1,
  type ControlPlaneTaskSummaryV1,
} from '../../packages/cli/src/control-plane/index.js'
import { headlessAgentSessions } from '../../packages/cli/src/launcher/headless-agent-sessions.js'
import { SessionEventLog } from '../../packages/cli/src/launcher/session-event-log.js'
import { generateMeshKeypair } from '../../packages/cli/src/mesh/crypto.js'
import { buildMeshNodeDescriptor, MeshIdentityStore } from '../../packages/cli/src/mesh/identity-store.js'
import { MeshPeerRegistry } from '../../packages/cli/src/mesh/peer-registry.js'
import { formatMeshProviderId } from '../../packages/cli/src/mesh/protocol-v1.js'
import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXRuntimeModelTarget,
  CordisXSessionProjection,
  CordisXSessionSummary,
} from '../../packages/cli/src/platform-contracts.js'

function okResult<Value>(value: Value): CordisXPlatformResult<Value> {
  return {
    contract: 'cordisx.platform-result/v1',
    schemaVersion: 1,
    ok: true,
    value,
  }
}

function errResult(
  code: 'task-not-found' | 'turn-not-found' | 'invalid-request' | 'adapter-unavailable',
  message: string,
): CordisXPlatformResult<never> {
  return {
    contract: 'cordisx.platform-result/v1',
    schemaVersion: 1,
    ok: false,
    error: {
      contract: 'cordisx.platform-diagnostic/v1',
      schemaVersion: 1,
      code,
      message,
      retryable: false,
    },
  }
}

function modelDescriptor(
  providerId: string,
  modelId: string,
  label: string,
  isDefault = true,
): CordisXModelDescriptor {
  return {
    contract: 'cordisx.platform-model-descriptor/v1',
    schemaVersion: 1,
    ref: { providerId, modelId },
    label,
    isDefault,
    features: ['reasoning-effort/low', 'reasoning-effort/medium', 'reasoning-effort/high'],
  }
}

export interface MockRecord {
  summary: CordisXSessionSummary
  turns: {
    id: string
    state: 'in-progress' | 'completed' | 'interrupted' | 'failed'
    items: { id: string; kind: 'user-message' | 'assistant-message'; text?: string }[]
  }[]
  submittedMessages: string[]
  steeredMessages: { turnId: string; message: string }[]
  resumedCount: number
}

function createFakeAidenRuntime() {
  const sessions = new Map<string, ControlPlaneTaskDetailV1>()
  const submittedMessages: string[] = []
  let seq = 0
  let turnSeq = 0
  const listeners = new Set<(notice: { sessionId: string; turnId?: string; type: 'turn.started' }) => void>()

  const runtime = {
    providerId: 'acp-aiden',
    subscribe(listener: (notice: { sessionId: string; turnId?: string; type: 'turn.started' }) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async listTargets() {
      return {
        targets: [
          {
            runtimeId: 'aiden' as const,
            runtimeLabel: 'Aiden',
            providerId: 'acp-aiden',
            serviceId: 'aiden',
            serviceLabel: 'Aiden CLI',
            model: { modelId: 'aiden-pro', label: 'Aiden Pro', isDefault: true },
          },
        ],
      }
    },
    async listTasks(): Promise<readonly ControlPlaneTaskSummaryV1[]> {
      return [...sessions.values()].map(({ turns: _t, connectionState: _c, ...summary }) => summary)
    },
    async hasSession(sessionId: string): Promise<boolean> {
      return sessions.has(sessionId)
    },
    async readTask(sessionId: string): Promise<ControlPlaneTaskDetailV1 | undefined> {
      return sessions.get(sessionId)
    },
    async createTask(input: { cwd: string; modelId?: string; title?: string }) {
      const sessionId = `aiden-sess-${++seq}`
      const task: ControlPlaneTaskDetailV1 = {
        taskId: `acp-aiden::${sessionId}`,
        runtimeId: 'aiden',
        providerId: 'acp-aiden',
        sessionId,
        modelId: input.modelId ?? 'aiden-pro',
        cwd: input.cwd,
        workspace: { kind: 'local', cwd: input.cwd },
        ...(input.title ? { title: input.title } : {}),
        state: 'active',
        turnState: 'idle',
        connectionState: 'ready',
        updatedAt: new Date().toISOString(),
        turns: [],
      }
      sessions.set(sessionId, task)
      return { ok: true as const, summary: task }
    },
    async sendTurn(input: { sessionId: string; message: string }) {
      const existing = sessions.get(input.sessionId)
      if (!existing) {
        return {
          contract: 'cordisx.control-plane.error/v1' as const,
          schemaVersion: 1 as const,
          ok: false as const,
          error: { code: 'task-not-found' as const, message: 'not found', retryable: false },
        }
      }
      const turnId = `aiden-turn-${++turnSeq}`
      submittedMessages.push(input.message)
      const next: ControlPlaneTaskDetailV1 = {
        ...existing,
        turnState: 'in-progress',
        activeTurnId: turnId,
        turns: [
          ...existing.turns,
          {
            id: turnId,
            state: 'in-progress',
            items: [{ id: `u-${turnSeq}`, kind: 'user-message', text: input.message }],
          },
        ],
      }
      sessions.set(input.sessionId, next)
      for (const listener of listeners) listener({ sessionId: input.sessionId, turnId, type: 'turn.started' })
      return { ok: true as const, summary: next, turnId }
    },
    async interruptTurn(input: { sessionId: string; turnId?: string }) {
      const existing = sessions.get(input.sessionId)
      if (!existing) {
        return {
          contract: 'cordisx.control-plane.error/v1' as const,
          schemaVersion: 1 as const,
          ok: false as const,
          error: { code: 'task-not-found' as const, message: 'not found', retryable: false },
        }
      }
      const active = existing.turns.find(t => t.state === 'in-progress')
      const turnId = input.turnId ?? active?.id ?? 'aiden-turn-0'
      sessions.set(input.sessionId, {
        ...existing,
        turnState: 'idle',
        turns: existing.turns.map(t => t.id === turnId ? { ...t, state: 'interrupted' } : t),
      })
      return { ok: true as const, turnId }
    },
    async resumeTask(sessionId: string) {
      const existing = sessions.get(sessionId)
      if (!existing) {
        return {
          contract: 'cordisx.control-plane.error/v1' as const,
          schemaVersion: 1 as const,
          ok: false as const,
          error: { code: 'task-not-found' as const, message: 'not found', retryable: false },
        }
      }
      return { ok: true as const, summary: existing }
    },
    async close() {},
  }

  return {
    runtime: runtime as unknown as ControlPlaneAidenRuntime,
    submittedMessages,
    completeActiveTurn(sessionId: string, replyText: string) {
      const existing = sessions.get(sessionId)
      if (!existing) return
      sessions.set(sessionId, {
        ...existing,
        turnState: 'idle',
        turns: existing.turns.map(t =>
          t.state === 'in-progress'
            ? {
              ...t,
              state: 'completed',
              items: [...t.items, { id: `a-${t.id}`, kind: 'assistant-message', text: replyText }],
            }
            : t
        ),
      })
    },
  }
}

export async function setupUnifiedControlPlaneFixture(
  registerTempDir: (dir: string) => void,
  options?: {
    executionGuard?: (op: string, args: Record<string, unknown>, meta?: unknown) => Promise<unknown>
    bindControlPlaneInitially?: boolean
    listTargets?: () => Promise<{ readonly targets: readonly ControlPlaneRuntimeTargetV1[] }>
  },
) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cx-mcp-cp-'))
  registerTempDir(home)

  const identityStore = new MeshIdentityStore(home)
  const selfIdentity = await identityStore.init({ displayName: 'local-mac', groups: ['dev'] })

  const peerKey = generateMeshKeypair()
  const peerRegistry = new MeshPeerRegistry(home)
  await peerRegistry.open(selfIdentity.meshId)
  await peerRegistry.upsertPeer(
    buildMeshNodeDescriptor({
      identity: {
        meshId: selfIdentity.meshId,
        nodeId: peerKey.nodeId,
        displayName: 'gpu-box',
        publicKey: peerKey.publicKey,
        groups: ['gpu'],
        tags: {},
      },
      endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:29999', priority: 10 }],
    }),
    { resetHeartbeat: true },
  )

  const meshCodexProviderId = formatMeshProviderId(peerKey.nodeId, 'openai')
  const sshWorkspaceId = 'ssh-codex-0123456789abcdef0123456789abcdef'

  const records = new Map<string, MockRecord>()
  const keyFor = (providerId: string, sessionId: string) => `${providerId}::${sessionId}`

  records.set(keyFor('openai', 'local-caller-thread'), {
    summary: {
      contract: 'cordisx.platform-session-summary/v1',
      schemaVersion: 1,
      ref: { providerId: 'openai', remoteSessionId: 'local-caller-thread' },
      runtimeId: 'codex',
      model: { providerId: 'openai', modelId: 'gpt-5.4' },
      cwd: '/local/work',
      title: 'Local Caller',
      state: 'active',
      updatedAt: '2026-12-30T10:00:00.000Z',
    },
    turns: [],
    submittedMessages: [],
    steeredMessages: [],
    resumedCount: 0,
  })

  let sessionSeq = 0
  let turnSeq = 0

  const targets: CordisXRuntimeModelTarget[] = [
    {
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceId: 'openai',
      serviceLabel: 'OpenAI',
      model: modelDescriptor('openai', 'gpt-5.4', 'GPT-5.4', true),
    },
    {
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceId: sshWorkspaceId,
      serviceLabel: 'Prod SSH',
      workspace: { kind: 'ssh', label: 'Prod SSH', host: 'prod.internal', cwd: '/srv/prod' },
      model: modelDescriptor(sshWorkspaceId, 'gpt-5.4', 'GPT-5.4', true),
    },
    {
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceId: 'openai',
      serviceLabel: 'gpu-box · OpenAI',
      model: modelDescriptor(meshCodexProviderId, 'gpt-5.4', 'GPT-5.4', true),
    },
  ]

  const platform: ControlPlanePlatformSource = {
    sshWorkspaceStatuses: () => ({
      workspaces: [
        {
          id: sshWorkspaceId,
          label: 'Prod SSH',
          host: 'prod.internal',
          port: 22,
          user: 'deploy',
          cwd: '/srv/prod',
          modelProvider: 'openai',
          state: 'connected',
        },
      ],
    }),
    listRuntimeTargets: async () => okResult({ targets }),
    listModels: async () => okResult({ models: targets.map(t => t.model) }),
    listTasks: async request => {
      const list = [...records.values()]
        .filter(item => {
          if (request?.providerIds?.length && !request.providerIds.includes(item.summary.ref.providerId)) return false
          if (request?.cwd && item.summary.cwd !== request.cwd) return false
          if (
            request?.searchTerm
            && !item.summary.ref.remoteSessionId.includes(request.searchTerm)
            && !(item.summary.title ?? '').includes(request.searchTerm)
          ) {
            return false
          }
          return true
        })
        .map(item => item.summary)
      return okResult({ sessions: list })
    },
    readTask: async ({ session }) => {
      const rec = records.get(keyFor(session.providerId, session.remoteSessionId))
      if (!rec) return errResult('task-not-found', `Task ${session.remoteSessionId} not found`)
      const projection: CordisXSessionProjection = {
        ...rec.summary,
        contract: 'cordisx.platform-session-projection/v1',
        connectionState: 'ready',
        turns: rec.turns,
      }
      return okResult(projection)
    },
    createTask: async request => {
      const remoteSessionId = `remote-sess-${++sessionSeq}`
      const summary: CordisXSessionSummary = {
        contract: 'cordisx.platform-session-summary/v1',
        schemaVersion: 1,
        ref: { providerId: request.model.providerId, remoteSessionId },
        runtimeId: 'codex',
        model: request.model,
        cwd: request.cwd,
        state: 'active',
        updatedAt: new Date().toISOString(),
      }
      records.set(keyFor(request.model.providerId, remoteSessionId), {
        summary,
        turns: [],
        submittedMessages: [],
        steeredMessages: [],
        resumedCount: 0,
      })
      return okResult(summary)
    },
    submitTurn: async request => {
      const rec = records.get(keyFor(request.session.providerId, request.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'not found')
      const turnId = `turn-${++turnSeq}`
      rec.submittedMessages.push(request.message)
      rec.turns.push({
        id: turnId,
        state: 'in-progress',
        items: [{ id: `item-${turnSeq}`, kind: 'user-message', text: request.message }],
      })
      return okResult({ turnId })
    },
    controlTurn: async request => {
      const rec = records.get(keyFor(request.session.providerId, request.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'not found')
      const turn = rec.turns.find(t => t.id === request.turnId)
      if (!turn || turn.state !== 'in-progress') return errResult('turn-not-found', 'turn not active')
      if (request.action === 'steer') {
        rec.steeredMessages.push({ turnId: request.turnId, message: request.message })
        return okResult({ turnId: request.turnId })
      }
      turn.state = 'interrupted'
      return okResult({ turnId: request.turnId })
    },
    controlTask: async request => {
      const rec = records.get(keyFor(request.session.providerId, request.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'not found')
      if (request.action === 'continue') {
        rec.resumedCount += 1
        return okResult({ session: rec.summary })
      }
      if (request.action === 'rename-v1') {
        rec.summary = { ...rec.summary, title: request.title }
        return okResult({ session: rec.summary })
      }
      return okResult({ session: rec.summary })
    },
  }

  const fakeAiden = createFakeAidenRuntime()
  if (options?.listTargets) {
    ;(fakeAiden.runtime as unknown as { listTargets: typeof options.listTargets }).listTargets = options.listTargets
  }
  const cpService = new ControlPlaneService({
    stateDirectory: path.join(home, 'cp-state'),
    configPath: path.join(home, 'config.json'),
    defaultCwd: '/local/work',
    platform: () => platform,
    aidenRuntime: fakeAiden.runtime,
    eventPollIntervalMs: 25,
  })

  let activeControlPlane: ControlPlaneService | undefined = options?.bindControlPlaneInitially === false
    ? undefined
    : cpService

  const events = new SessionEventLog({
    subscribeSessionEvents: () => () => {},
    respondSessionRequest: async () => ({ status: 'expired' }),
  })

  const nativeRequest = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/list') {
      return { data: [{ id: 'local-native-thread', status: { type: 'idle' } }] }
    }
    if (method === 'thread/read') {
      return { thread: { id: params.threadId, modelProvider: 'openai', status: { type: 'idle' } } }
    }
    if (method === 'thread/fork') {
      return { thread: { id: 'forked-local-thread' } }
    }
    return {}
  })

  const executionGuard = vi.fn(
    options?.executionGuard
      ?? (async (_op: string, _args: Record<string, unknown>, meta?: unknown) => {
        const m = meta && typeof meta === 'object' ? meta as Record<string, unknown> : {}
        if (m['cordisx/channelContext'] !== undefined) {
          return { status: 'rejected', code: 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE' }
        }
        return undefined
      }),
  )

  const sessions = headlessAgentSessions({
    appId: 'codex',
    home,
    profile: 'default',
    configPath: path.join(home, 'config.json'),
    environment: {},
    execution: {} as never,
    configuration: { prepare: async (_m: string, p: Record<string, unknown>) => p } as never,
    events,
    nativeRequest,
    catalog: async () => [],
    controlPlane: () => activeControlPlane,
    native: () => undefined,
    tools: () => ({ executionGuard, call: vi.fn(async () => ({ status: 'rejected' })) }) as never,
    closed: () => false,
  })

  return {
    home,
    selfNodeId: selfIdentity.nodeId,
    peerNodeId: peerKey.nodeId,
    meshCodexProviderId,
    sshWorkspaceId,
    records,
    fakeAiden,
    cpService,
    sessions,
    nativeRequest,
    bindControlPlane() {
      activeControlPlane = cpService
    },
    async close() {
      await sessions.close()
      events.close()
      await cpService.close()
    },
  }
}
