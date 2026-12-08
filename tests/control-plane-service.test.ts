import { chmod, lstat, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  ControlPlaneAidenRuntime,
  controlPlaneError,
  ControlPlaneOperationLedger,
  controlPlanePaths,
  type ControlPlanePlatformSource,
  ControlPlaneService,
  discoverControlPlaneEndpoint,
  ensureOwnerControlPlaneToken,
  publishControlPlaneServerRecord,
  removeControlPlaneServerRecord,
  verifyControlPlaneBearerToken,
} from '../packages/cli/src/control-plane/index.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXRuntimeModelTarget,
  CordisXSessionProjection,
  CordisXSessionSummary,
} from '../packages/cli/src/platform-contracts.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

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
  features: readonly string[] = ['reasoning-effort/low', 'reasoning-effort/medium', 'reasoning-effort/high'],
  isDefault = false,
): CordisXModelDescriptor {
  return {
    contract: 'cordisx.platform-model-descriptor/v1',
    schemaVersion: 1,
    ref: { providerId, modelId },
    label,
    isDefault,
    features,
  }
}

interface MockSessionRecord {
  summary: CordisXSessionSummary
  connectionState: 'ready' | 'resume-required'
  turns: {
    id: string
    state: 'in-progress' | 'completed' | 'interrupted' | 'failed'
    items: { id: string; kind: 'user-message' | 'assistant-message'; text?: string }[]
  }[]
  steeredInputs: { turnId: string; message: string }[]
  submittedOperationIds: (string | undefined)[]
  resumedCount: number
}

function createFakePlatform() {
  const sessions = new Map<string, MockSessionRecord>()
  let sessionSeq = 0
  let turnSeq = 0
  let sshConnected = true

  const targets: CordisXRuntimeModelTarget[] = [
    {
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceId: 'openai',
      serviceLabel: 'OpenAI Native',
      model: modelDescriptor(
        'openai',
        'gpt-5.4',
        'GPT-5.4',
        ['fast-mode/v1', 'image', 'reasoning-effort/low', 'reasoning-effort/medium', 'reasoning-effort/high'],
        true,
      ),
    },
    {
      runtimeId: 'codex',
      runtimeLabel: 'Codex',
      serviceId: 'ssh-prod',
      serviceLabel: 'Prod Cluster',
      workspace: { kind: 'ssh', label: 'Prod Cluster', host: 'prod.internal', cwd: '/srv/app' },
      model: modelDescriptor(
        'ssh-prod',
        'gpt-5.4',
        'GPT-5.4',
        ['reasoning-effort/medium', 'reasoning-effort/high'],
        true,
      ),
    },
    {
      runtimeId: 'agy',
      runtimeLabel: 'AGY',
      serviceId: 'agy-service',
      serviceLabel: 'AGY Gateway',
      model: modelDescriptor('acp-agy-gateway', 'gemini-2.5-pro', 'Gemini 2.5 Pro', ['image'], true),
    },
    {
      runtimeId: 'claude-code',
      runtimeLabel: 'Claude Code',
      serviceId: 'anthropic',
      serviceLabel: 'Anthropic',
      model: modelDescriptor('acp-claude-code-anthropic', 'claude-sonnet-4-5', 'Claude Sonnet 4.5', [], true),
    },
    {
      runtimeId: 'dsh',
      runtimeLabel: 'DSH',
      serviceId: 'dsh-service',
      serviceLabel: 'DSH Service',
      model: modelDescriptor('acp-dsh-service', 'dsh-coder', 'DSH Coder', [], true),
    },
  ]

  const keyFor = (providerId: string, remoteSessionId: string) => `${providerId}::${remoteSessionId}`

  const toProjection = (rec: MockSessionRecord): CordisXSessionProjection => ({
    ...rec.summary,
    connectionState: rec.connectionState,
    turns: rec.turns.map(t => ({
      contract: 'cordisx.platform-turn/v1',
      schemaVersion: 1,
      id: t.id,
      state: t.state,
      items: t.items.map(i => ({
        contract: 'cordisx.platform-turn-item/v1',
        schemaVersion: 1,
        id: i.id,
        kind: i.kind,
        ...(i.text !== undefined ? { text: i.text } : {}),
      })),
    })),
  })

  const platform: ControlPlanePlatformSource = {
    sshWorkspaceStatuses: () => ({
      workspaces: [
        {
          id: 'ssh-prod',
          label: 'Prod Cluster',
          host: 'prod.internal',
          port: 22,
          user: 'deploy',
          cwd: '/srv/app',
          modelProvider: 'openai',
          state: sshConnected ? 'connected' : 'unreachable',
          modelCount: sshConnected ? 1 : 0,
          ...(sshConnected ? {} : { errorMessage: 'SSH connection timed out' }),
        },
      ],
    }),
    listModels: async () => okResult(targets.map(t => t.model)),
    listRuntimeTargets: async () =>
      okResult({
        contract: 'cordisx.platform-runtime-model-catalog/v1',
        schemaVersion: 1,
        targets,
      }),
    listTasks: async input => {
      let list = [...sessions.values()].map(r => r.summary)
      if (input.providerIds?.length) {
        list = list.filter(s => input.providerIds!.includes(s.ref.providerId))
      }
      if (input.cwd) {
        list = list.filter(s => s.cwd === input.cwd)
      }
      if (input.searchTerm) {
        const needle = input.searchTerm.toLowerCase()
        list = list.filter(s => (s.title ?? '').toLowerCase().includes(needle))
      }
      return okResult({
        contract: 'cordisx.platform-session-page/v1',
        schemaVersion: 1,
        sessions: list.slice(0, input.limit ?? 50),
      })
    },
    readTask: async ({ session }) => {
      const rec = sessions.get(keyFor(session.providerId, session.remoteSessionId))
      if (!rec) return errResult('task-not-found', `Unknown session ${session.remoteSessionId}`)
      return okResult(toProjection(rec))
    },
    createTask: async input => {
      sessionSeq += 1
      const remoteSessionId = `sess_${sessionSeq}`
      const target = targets.find(
        t => t.model.ref.providerId === input.model.providerId && t.model.ref.modelId === input.model.modelId,
      )
      if (!target) return errResult('invalid-request', 'Unknown target model')
      const now = new Date().toISOString()
      const fastMode = input.settings && 'fastMode' in input.settings ? input.settings.fastMode : undefined
      const reasoningEffort = input.settings?.reasoningEffort
      const summary: CordisXSessionSummary = {
        contract: 'cordisx.platform-session-summary/v1',
        schemaVersion: 1,
        ref: { providerId: input.model.providerId, remoteSessionId },
        hostId: 'codex',
        runtimeId: target.runtimeId,
        cwd: input.cwd,
        model: input.model,
        state: 'active',
        ...(typeof fastMode === 'boolean' ? { fastMode } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        createdAt: now,
        updatedAt: now,
      }
      sessions.set(keyFor(summary.ref.providerId, remoteSessionId), {
        summary,
        connectionState: 'ready',
        turns: [],
        steeredInputs: [],
        submittedOperationIds: [],
        resumedCount: 0,
      })
      return okResult(summary)
    },
    submitTurn: async input => {
      const rec = sessions.get(keyFor(input.session.providerId, input.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'Unknown session')
      // Mirror LocalAcpProvider's strict rejection when operationId is passed to ACP providers!
      if (rec.summary.runtimeId !== 'codex' && (input.operationId || input.operationDigest)) {
        return errResult('adapter-unavailable', 'ACP submitTurn rejects native operationId')
      }
      if (rec.connectionState === 'resume-required') {
        return errResult('invalid-request', 'Session must be resumed before submitting a turn')
      }
      turnSeq += 1
      const turnId = `turn_${turnSeq}`
      rec.submittedOperationIds.push(input.operationId)
      rec.turns.push({
        id: turnId,
        state: 'in-progress',
        items: [{ id: `item_u_${turnSeq}`, kind: 'user-message', text: input.message }],
      })
      rec.summary = { ...rec.summary, updatedAt: new Date().toISOString() }
      return okResult({
        contract: 'cordisx.platform-turn-submission/v1',
        schemaVersion: 1,
        session: input.session,
        turnId,
        acceptedAt: new Date().toISOString(),
      })
    },
    controlTask: async input => {
      const rec = sessions.get(keyFor(input.session.providerId, input.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'Unknown session')
      if (input.action === 'rename-v1') {
        rec.summary = { ...rec.summary, title: input.title, updatedAt: new Date().toISOString() }
      } else if (input.action === 'continue') {
        rec.connectionState = 'ready'
        rec.resumedCount += 1
      }
      return okResult({
        contract: 'cordisx.platform-task-lifecycle-outcome/v1',
        schemaVersion: 1,
        action: input.action,
        session: rec.summary,
      })
    },
    controlTurn: async input => {
      const rec = sessions.get(keyFor(input.session.providerId, input.session.remoteSessionId))
      if (!rec) return errResult('task-not-found', 'Unknown session')
      const turn = rec.turns.find(t => t.id === input.turnId && t.state === 'in-progress')
      if (!turn) return errResult('turn-not-found', `Turn ${input.turnId} is not active`)
      if (input.action === 'steer') {
        rec.steeredInputs.push({ turnId: turn.id, message: input.message })
        turn.items.push({ id: `item_steer_${rec.steeredInputs.length}`, kind: 'user-message', text: input.message })
        return okResult({
          contract: 'cordisx.platform-turn-control-outcome/v1',
          schemaVersion: 1,
          action: 'steer',
          session: input.session,
          turnId: turn.id,
        })
      }
      if (input.action === 'interrupt') {
        turn.state = 'interrupted'
        return okResult({
          contract: 'cordisx.platform-turn-control-outcome/v1',
          schemaVersion: 1,
          action: 'interrupt',
          session: input.session,
          turnId: turn.id,
        })
      }
      return errResult('invalid-request', 'Unsupported controlTurn action')
    },
  }

  return {
    platform,
    sessions,
    setSshConnected(connected: boolean) {
      sshConnected = connected
    },
    completeTurn(providerId: string, remoteSessionId: string, turnId: string, reply: string) {
      const rec = sessions.get(keyFor(providerId, remoteSessionId))
      const turn = rec?.turns.find(t => t.id === turnId)
      if (turn) {
        turn.state = 'completed'
        turn.items.push({ id: `item_a_${turnId}`, kind: 'assistant-message', text: reply })
      }
    },
    markUnloaded(providerId: string, remoteSessionId: string) {
      const rec = sessions.get(keyFor(providerId, remoteSessionId))
      if (rec) rec.connectionState = 'resume-required'
    },
  }
}

async function createFakeAidenExecutable(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'fake-aiden.mjs')
  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import readline from 'node:readline'

if (process.argv.includes('--version')) {
  console.log('aiden 1.0.0-test')
  process.exit(0)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let currentSession = 'aiden_sess_1'
let pendingPromptTimer = undefined

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'tmates', title: 'Aiden CLI', version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    })
  } else if (msg.method === 'session/new') {
    currentSession = 'aiden_' + Math.random().toString(36).slice(2, 9)
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: currentSession,
        configOptions: [
          {
            id: 'model',
            type: 'select',
            currentValue: 'aiden-sonnet',
            options: [
              { value: 'aiden-sonnet', name: 'Aiden Sonnet' },
              { value: 'aiden-opus', name: 'Aiden Opus' },
            ],
          },
        ],
      },
    })
  } else if (msg.method === 'session/load') {
    currentSession = msg.params.sessionId
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: currentSession } })
  } else if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text ?? ''
    if (text.includes('SLOW')) {
      pendingPromptTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      }, 5000)
    } else {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Aiden reply to: ' + text },
          },
        },
      })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }
  } else if (msg.method === 'session/cancel') {
    if (pendingPromptTimer) clearTimeout(pendingPromptTimer)
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`,
    { mode: 0o755 },
  )
  return scriptPath
}

describe('ControlPlaneOperationLedger & Owner Auth Discovery', () => {
  test('deduplicates replays, detects payload conflicts, avoids pre-dispatch poisoning, and fences post-dispatch uncertainty', async () => {
    const dir = await makeTempDir('cx-cp-ledger-')
    const ledgerFile = path.join(dir, 'ops.json')
    const ledger = new ControlPlaneOperationLedger(ledgerFile)

    let executions = 0
    const first = await ledger.run({
      operation: 'tasks.send',
      operationId: 'op_1',
      requireOperationId: true,
      payload: { sessionId: 's1', message: 'hello' },
      execute: async markDispatched => {
        executions += 1
        markDispatched()
        return { ok: true as const, status: 'accepted' as const, turnId: 't1' }
      },
    })
    expect(first).toEqual({ ok: true, status: 'accepted', turnId: 't1' })
    expect(executions).toBe(1)

    const replay = await ledger.run({
      operation: 'tasks.send',
      operationId: 'op_1',
      requireOperationId: true,
      payload: { message: 'hello', sessionId: 's1' },
      execute: async () => {
        executions += 1
        return { ok: true as const, status: 'accepted' as const, turnId: 't2' }
      },
    })
    expect(replay).toEqual({ ok: true, status: 'accepted', turnId: 't1', repeated: true })
    expect(executions).toBe(1)

    const conflict = await ledger.run({
      operation: 'tasks.send',
      operationId: 'op_1',
      requireOperationId: true,
      payload: { sessionId: 's1', message: 'different' },
      execute: async () => ({ ok: true as const }),
    })
    expect(conflict).toMatchObject({ ok: false, error: { code: 'operation-conflict' } })

    // Pre-dispatch rejection does NOT consume operationId
    const preFail = await ledger.run({
      operation: 'tasks.send',
      operationId: 'op_retryable',
      requireOperationId: true,
      payload: { sessionId: 's1', message: 'hi' },
      execute: async () => controlPlaneError('task-busy', 'Busy'),
    })
    expect(preFail).toMatchObject({ ok: false, error: { code: 'task-busy' } })

    const retryAfterBusy = await ledger.run({
      operation: 'tasks.send',
      operationId: 'op_retryable',
      requireOperationId: true,
      payload: { sessionId: 's1', message: 'hi' },
      execute: async markDispatched => {
        markDispatched()
        return { ok: true as const, turnId: 't_recovered' }
      },
    })
    expect(retryAfterBusy).toEqual({ ok: true, turnId: 't_recovered' })

    // Post-dispatch throw records durable reconciliation-required
    const uncertain = await ledger.run({
      operation: 'tasks.create',
      operationId: 'op_uncertain',
      requireOperationId: true,
      payload: { prompt: 'deploy' },
      execute: async markDispatched => {
        markDispatched()
        throw new Error('socket hang up')
      },
    })
    expect(uncertain).toMatchObject({ ok: false, error: { code: 'reconciliation-required' } })
    await ledger.flush()

    const reloaded = new ControlPlaneOperationLedger(ledgerFile)
    const reloadedReplay = await reloaded.run({
      operation: 'tasks.create',
      operationId: 'op_uncertain',
      requireOperationId: true,
      payload: { prompt: 'deploy' },
      execute: async () => ({ ok: true as const }),
    })
    expect(reloadedReplay).toMatchObject({ ok: false, error: { code: 'reconciliation-required' } })
  })

  test('enforces 0600 private owner token, rejects symlinks and loose permissions, and verifies live PID', async () => {
    const homeDir = await makeTempDir('cx-cp-auth-')
    const configPath = path.join(homeDir, 'config.json')
    await ensureHomeConfig({ configPath })

    const ensured = await ensureOwnerControlPlaneToken(homeDir, 'codex', 'default')
    expect(ensured.token).toMatch(/^cpx_[0-9a-f]{64}$/u)
    expect(verifyControlPlaneBearerToken(`Bearer ${ensured.token}`, ensured.token)).toBe(true)
    expect(verifyControlPlaneBearerToken('Bearer cpx_wrong', ensured.token)).toBe(false)
    expect(verifyControlPlaneBearerToken(undefined, ensured.token)).toBe(false)

    if (process.platform !== 'win32') {
      const dirStats = await lstat(ensured.directory)
      const tokenStats = await lstat(ensured.tokenFile)
      expect(dirStats.mode & 0o077).toBe(0)
      expect(tokenStats.mode & 0o077).toBe(0)
    }

    await publishControlPlaneServerRecord({
      homeDir,
      appId: 'codex',
      profileId: 'default',
      configPath,
      generation: 'gen-1',
      baseUrl: 'http://127.0.0.1:43123/control-plane/v1',
      tokenFile: ensured.tokenFile,
    })

    const discovered = await discoverControlPlaneEndpoint({
      homeDir,
      configPath,
      appId: 'codex',
      profileId: 'default',
    })
    expect(discovered?.token).toBe(ensured.token)
    expect(discovered?.baseUrl).toBe('http://127.0.0.1:43123/control-plane/v1')

    if (process.platform !== 'win32') {
      await chmod(ensured.tokenFile, 0o644)
      expect(
        await discoverControlPlaneEndpoint({ homeDir, configPath, appId: 'codex', profileId: 'default' }),
      ).toBeUndefined()
      await chmod(ensured.tokenFile, 0o600)
    }

    // Symlinked server.json must be rejected
    const paths = controlPlanePaths(homeDir, 'codex', 'default')
    await removeControlPlaneServerRecord(homeDir, 'codex', 'default', 'gen-1')
    const fakeTarget = path.join(homeDir, 'fake-server.json')
    await writeFile(fakeTarget, '{}')
    await symlink(fakeTarget, paths.serverFile)
    expect(
      await discoverControlPlaneEndpoint({ homeDir, configPath, appId: 'codex', profileId: 'default' }),
    ).toBeUndefined()
  })
})

describe('ControlPlaneService across Codex, ACP Fleet, Aiden ACP, SSH Workspaces, Providers & Plugins', () => {
  test('drives tasks across Codex, AGY, paired SSH workspaces, and real Aiden ACP stdio', async () => {
    const root = await makeTempDir('cx-cp-service-')
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig({ configPath })
    const fakeAidenBin = await createFakeAidenExecutable(root)
    const fake = createFakePlatform()

    const aidenRuntime = new ControlPlaneAidenRuntime({
      stateDirectory: root,
      executable: fakeAidenBin,
      defaultCwd: root,
    })

    const service = new ControlPlaneService({
      stateDirectory: root,
      configPath,
      defaultCwd: root,
      platform: () => fake.platform,
      aidenRuntime,
      eventPollIntervalMs: 40,
    })

    try {
      const catalog = await service.listRuntimes()
      expect(catalog.ok).toBe(true)
      if (!catalog.ok) return
      expect(catalog.runtimes.map(r => [r.runtimeId, r.state])).toEqual([
        ['codex', 'ready'],
        ['claude-code', 'ready'],
        ['agy', 'ready'],
        ['dsh', 'ready'],
        ['aiden', 'ready'],
      ])
      expect(catalog.sshWorkspaces).toHaveLength(1)
      expect(catalog.sshWorkspaces[0]).toMatchObject({ id: 'ssh-prod', state: 'ready', cwd: '/srv/app' })

      // 1. Codex create + fastMode + effort + title + prompt
      const codexCreated = await service.createTask({
        operationId: 'op_create_codex',
        runtimeId: 'codex',
        modelId: 'gpt-5.4',
        effort: 'high',
        fastMode: true,
        title: 'Refactor auth',
        prompt: 'Inspect service-owner',
      })
      expect(codexCreated).toMatchObject({
        ok: true,
        status: 'created',
        turnId: 'turn_1',
        task: {
          runtimeId: 'codex',
          providerId: 'openai',
          title: 'Refactor auth',
          fastMode: true,
          reasoningEffort: 'high',
          turnState: 'in-progress',
          activeTurnId: 'turn_1',
        },
      })
      if (!codexCreated.ok) return

      // Busy task rejects tasks.send
      const busySend = await service.sendTask({
        operationId: 'op_busy_send',
        sessionId: codexCreated.task.sessionId,
        message: 'Premature follow-up',
      })
      expect(busySend).toMatchObject({ ok: false, error: { code: 'task-busy' } })

      // Steer active turn WITHOUT specifying turnId (resolves activeTurn automatically)
      const steeredAuto = await service.steerTask({
        operationId: 'op_steer_1',
        sessionId: codexCreated.task.sessionId,
        message: 'Keep service-owner <= 1000 lines',
      })
      expect(steeredAuto).toMatchObject({
        ok: true,
        status: 'accepted',
        turnId: 'turn_1',
      })

      // Steer with stale turnId fails closed with turn-changed (never starts a new turn!)
      const steeredWrongTurn = await service.steerTask({
        operationId: 'op_steer_wrong',
        sessionId: codexCreated.task.sessionId,
        turnId: 'turn_999',
        message: 'Should reject',
      })
      expect(steeredWrongTurn).toMatchObject({ ok: false, error: { code: 'turn-changed' } })

      // Complete turn_1, mark unloaded (resume-required), then send follow-up (auto-resumes!)
      fake.completeTurn('openai', codexCreated.task.sessionId, 'turn_1', 'Done inspecting.')
      fake.markUnloaded('openai', codexCreated.task.sessionId)

      const idleSteer = await service.steerTask({
        operationId: 'op_steer_idle',
        sessionId: codexCreated.task.sessionId,
        message: 'Too late to steer',
      })
      expect(idleSteer).toMatchObject({ ok: false, error: { code: 'turn-not-active' } })

      const followUp = await service.sendTask({
        operationId: 'op_send_2',
        sessionId: codexCreated.task.sessionId,
        message: 'Now run tests',
      })
      expect(followUp).toMatchObject({
        ok: true,
        status: 'accepted',
        turnId: 'turn_2',
      })
      expect(fake.sessions.get(`openai::${codexCreated.task.sessionId}`)?.resumedCount).toBe(1)

      // Interrupt active turn_2
      const interrupted = await service.interruptTask({
        operationId: 'op_int_2',
        taskId: codexCreated.task.taskId,
      })
      expect(interrupted).toMatchObject({ ok: true, status: 'interrupted', turnId: 'turn_2' })

      // 2. Paired SSH workspace task creation + unreachable workspace guard
      const sshCreated = await service.createTask({
        operationId: 'op_create_ssh',
        sshWorkspaceId: 'ssh-prod',
        prompt: 'Check remote cluster',
      })
      expect(sshCreated).toMatchObject({
        ok: true,
        status: 'created',
        task: {
          providerId: 'ssh-prod',
          cwd: '/srv/app',
          workspace: { kind: 'ssh', workspaceId: 'ssh-prod', host: 'prod.internal', cwd: '/srv/app' },
        },
      })

      fake.setSshConnected(false)
      const sshDown = await service.createTask({
        operationId: 'op_create_ssh_down',
        sshWorkspaceId: 'ssh-prod',
      })
      expect(sshDown).toMatchObject({ ok: false, error: { code: 'workspace-unavailable' } })

      // 3. AGY ACP runtime creation & send (verifying native operationId is omitted for LocalAcpProvider)
      const agyCreated = await service.createTask({
        operationId: 'op_create_agy',
        runtimeId: 'agy',
        prompt: 'Hello AGY',
      })
      expect(agyCreated).toMatchObject({
        ok: true,
        status: 'created',
        task: { runtimeId: 'agy', providerId: 'acp-agy-gateway', modelId: 'gemini-2.5-pro' },
      })
      if (!agyCreated.ok) return
      expect(
        fake.sessions.get(`acp-agy-gateway::${agyCreated.task.sessionId}`)?.submittedOperationIds,
      ).toEqual([undefined])

      const agySteer = await service.steerTask({
        operationId: 'op_agy_steer',
        taskId: agyCreated.task.taskId,
        message: 'Mid-turn steer unsupported on ACP',
      })
      expect(agySteer).toMatchObject({ ok: false, error: { code: 'unsupported-operation' } })

      // 4. Real Aiden ACP stdio runtime create, get, send, resume, and interrupt
      const aidenEvents: string[] = []
      aidenRuntime.subscribe(ev => aidenEvents.push(ev.type))

      const aidenCreated = await service.createTask({
        operationId: 'op_create_aiden',
        runtimeId: 'aiden',
        modelId: 'aiden-sonnet',
        prompt: 'Summarize repo',
      })
      expect(aidenCreated).toMatchObject({
        ok: true,
        status: 'created',
        task: { runtimeId: 'aiden', providerId: 'acp-aiden', modelId: 'aiden-sonnet' },
      })
      if (!aidenCreated.ok) return

      // Wait briefly for fake-aiden's immediate turn completion
      await new Promise(resolve => setTimeout(resolve, 120))
      const aidenDetail = await service.getTask({ sessionId: aidenCreated.task.sessionId })
      expect(aidenDetail.ok).toBe(true)
      if (!aidenDetail.ok) return
      expect(aidenDetail.task.turns[0]?.state).toBe('completed')
      expect(aidenDetail.task.turns[0]?.items[1]?.text).toContain('Aiden reply to: Summarize repo')
      expect(aidenEvents).toContain('turn.completed')

      const aidenResumed = await service.resumeTask({ taskId: aidenCreated.task.taskId })
      expect(aidenResumed).toMatchObject({ ok: true, status: 'resumed' })

      // Start a slow Aiden turn and interrupt it
      const slowSend = await service.sendTask({
        operationId: 'op_aiden_slow',
        taskId: aidenCreated.task.taskId,
        message: 'SLOW operation',
      })
      expect(slowSend).toMatchObject({ ok: true, status: 'accepted' })
      const aidenInterrupted = await service.interruptTask({ taskId: aidenCreated.task.taskId })
      expect(aidenInterrupted).toMatchObject({ ok: true, status: 'interrupted' })

      // Unified tasks.list spans Codex + SSH + AGY + Aiden
      const allTasks = await service.listTasks()
      expect(allTasks.ok).toBe(true)
      if (allTasks.ok) {
        const runtimes = new Set(allTasks.tasks.map(t => t.runtimeId))
        expect(runtimes).toEqual(new Set(['codex', 'agy', 'aiden']))
      }
    } finally {
      await service.close()
    }
  })

  test('manages model service providers (list/save/verify with self-loop & upstream probe) and profile plugins', async () => {
    const root = await makeTempDir('cx-cp-resources-')
    const configPath = path.join(root, 'config.json')
    await ensureHomeConfig({ configPath })

    let upstreamAuthorized = true
    const upstream = createServer((req, res) => {
      if (req.url === '/v1/models') {
        if (upstreamAuthorized && req.headers.authorization === 'Bearer sk-live-secret') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }] }))
        } else {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_api_key' }))
        }
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
    const upstreamPort = (upstream.address() as AddressInfo).port

    let pluginEnabled = false
    let pluginRevision = 1
    const fakePluginManagement = {
      query: async () => ({
        profileId: 'default',
        revision: pluginRevision,
        activationRevision: pluginRevision,
        runtime: { kind: 'active' as const, runtimeGeneration: 'gen-1', mode: 'service' as const },
        plugins: [
          {
            id: 'conversations',
            name: 'Conversations',
            version: '0.1.1',
            digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111' as const,
            enabled: pluginEnabled,
            status: pluginEnabled ? ('active' as const) : ('disabled' as const),
            canonicalSource: 'https://github.com/cordisx/plugin-conversations',
            dependencies: [],
            dependents: [],
          },
        ],
        sources: [],
      }),
      plan: async (req: { kind: 'plugin-enable' | 'plugin-disable'; pluginId: string }) => ({
        status: 'planned' as const,
        snapshot: await fakePluginManagement.query(),
        executionRequest: req,
      }),
      execute: async (req: { kind: 'plugin-enable' | 'plugin-disable'; pluginId: string }) => {
        pluginEnabled = req.kind === 'plugin-enable'
        pluginRevision += 1
        return {
          status: 'applied' as const,
          pendingActivation: false,
          snapshot: await fakePluginManagement.query(),
        }
      },
    } as unknown as PluginManagementService

    let selfPorts: readonly number[] = []
    const service = new ControlPlaneService({
      stateDirectory: root,
      configPath,
      environment: { CORDISX_AIDEN_EXECUTABLE: '/nonexistent/aiden' },
      selfModelApiPorts: () => selfPorts,
      pluginManagement: () => fakePluginManagement,
    })

    try {
      const initialProviders = await service.listProviders()
      expect(initialProviders.ok).toBe(true)
      if (!initialProviders.ok) return

      // Self-looping provider is rejected at save time when selfModelApiPorts is active
      selfPorts = [19999]
      const rejectedSelfLoopSave = await service.saveProviders({
        expectedRevision: initialProviders.revision,
        services: [
          {
            id: 'self-loop-gw',
            displayName: 'Self Loop',
            baseUrl: 'http://127.0.0.1:19999/v1',
            protocols: ['openai-responses'],
            codexModels: ['gpt-5.4'],
            claudeModels: [],
            enabled: true,
          },
        ],
      })
      expect(rejectedSelfLoopSave).toMatchObject({ ok: false, error: { code: 'invalid-request' } })

      // Save before port 19999 becomes owned by local model API, then activate port 19999 to verify runtime self-loop detection
      selfPorts = []
      const saved = await service.saveProviders({
        operationId: 'op_save_providers',
        expectedRevision: initialProviders.revision,
        services: [
          {
            id: 'upstream-gw',
            displayName: 'Upstream Gateway',
            baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
            protocols: ['openai-responses'],
            codexModels: ['gpt-5.4'],
            claudeModels: [],
            enabled: true,
            apiKey: 'sk-live-secret',
          },
          {
            id: 'self-loop-gw',
            displayName: 'Self Loop',
            baseUrl: 'http://127.0.0.1:19999/v1',
            protocols: ['openai-responses'],
            codexModels: ['gpt-5.4'],
            claudeModels: [],
            enabled: true,
          },
        ],
      })
      expect(saved).toMatchObject({ ok: true, status: 'applied', applies: 'app-restart' })
      selfPorts = [19999]

      // Stale revision fails with revision-conflict
      const staleSave = await service.saveProviders({
        expectedRevision: initialProviders.revision,
        services: [],
      })
      expect(staleSave).toMatchObject({ ok: false, error: { code: 'revision-conflict' } })

      // Verify providers including live upstream /models probe + self-loop & missing key detection
      const verified = await service.verifyProviders({ probeUpstream: true })
      expect(verified.ok).toBe(true)
      if (!verified.ok) return
      expect(verified.allReady).toBe(false)
      const gwVerify = verified.results.find(r => r.providerId === 'upstream-gw')
      const loopVerify = verified.results.find(r => r.providerId === 'self-loop-gw')
      expect(gwVerify).toMatchObject({ ready: true, keyConfigured: true, issues: [] })
      expect(loopVerify?.ready).toBe(false)
      expect(loopVerify?.issues.map(i => i.code)).toContain('self-loop-endpoint')

      upstreamAuthorized = false
      const rejectedProbe = await service.verifyProviders({ providerId: 'upstream-gw', probeUpstream: true })
      expect(rejectedProbe.ok).toBe(true)
      if (rejectedProbe.ok) {
        expect(rejectedProbe.results[0]?.ready).toBe(false)
        expect(rejectedProbe.results[0]?.issues[0]).toMatchObject({ code: 'upstream-rejected', httpStatus: 401 })
      }

      // Plugins list / enable / disable + idempotency
      const pluginsBefore = await service.listPlugins()
      expect(pluginsBefore).toMatchObject({
        ok: true,
        plugins: [{ id: 'conversations', enabled: false, status: 'disabled' }],
      })

      const enabled = await service.enablePlugin({ operationId: 'op_plug_en', pluginId: 'conversations' })
      expect(enabled).toMatchObject({ ok: true, action: 'enable', pluginId: 'conversations', revision: 2 })

      const enabledReplay = await service.enablePlugin({ operationId: 'op_plug_en', pluginId: 'conversations' })
      expect(enabledReplay).toMatchObject({ ok: true, repeated: true, revision: 2 })

      const missingPlugin = await service.disablePlugin({ pluginId: 'nonexistent-plugin' })
      expect(missingPlugin).toMatchObject({ ok: false, error: { code: 'plugin-not-found' } })

      const disabled = await service.disablePlugin({ pluginId: 'conversations' })
      expect(disabled).toMatchObject({ ok: true, action: 'disable', revision: 3 })
    } finally {
      await service.close()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    }
  })
})
