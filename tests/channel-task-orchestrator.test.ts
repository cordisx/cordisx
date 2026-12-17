import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChannelUserInput } from '@cordisx/channel-runtime'
import {
  type ControlPlaneRuntimeIdV1,
  type ControlPlaneTaskCreateRequestV1,
  type ControlPlaneTaskEventEnvelopeV1,
  formatTaskId,
} from '../packages/cli/src/control-plane/contracts.js'
import { startControlPlaneHttpServer } from '../packages/cli/src/control-plane/http-server.js'
import { ControlPlaneService } from '../packages/cli/src/control-plane/service.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import {
  type ChannelControlPlaneBridge,
  ChannelTaskOrchestrator,
} from '../packages/cli/src/launcher/channel-task-orchestrator.js'

const ACCOUNT = { adapterId: 'feishu', accountId: 'cli_orch', tenantId: 't1' }
const GROUP_CHANNEL = {
  ...ACCOUNT,
  conversationId: 'oc_group_orch',
  kind: 'group' as const,
  threadId: 'oc_group_orch',
  semantics: 'conversation' as const,
}
const COORDINATOR_SESSION_ID = '01a10000-0000-7000-8000-000000000099'
const BINDING_ID = 'binding-coord-1'

function makeInput(recordId: string, userId: string, text: string): ChannelUserInput {
  return {
    contract: 'cordisx.channel-user-input/v1',
    schemaVersion: 1,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'channel',
      event: {
        ...GROUP_CHANNEL,
        eventId: `evt_${recordId}`,
        messageId: `om_${recordId}`,
        actor: { ...ACCOUNT, userId },
      },
    },
    receivedAt: '2026-12-17T00:00:00Z',
  }
}

function createFakeControlPlaneBridge() {
  const createdRequests: ControlPlaneTaskCreateRequestV1[] = []
  const listeners = new Set<(event: ControlPlaneTaskEventEnvelopeV1) => void>()
  const tasks = new Map<string, {
    runtimeId: ControlPlaneRuntimeIdV1
    providerId: string
    sessionId: string
    modelId: string
    cwd: string
    title?: string
    turns: { id: string; state: 'in-progress' | 'completed' | 'interrupted' | 'failed'; text?: string }[]
  }>()
  let counter = 0
  let seq = 0

  const bridge: ChannelControlPlaneBridge = {
    createTask: vi.fn(async input => {
      createdRequests.push(input)
      counter += 1
      const runtimeId = input.runtimeId ?? 'codex'
      const providerId = input.providerId ?? (runtimeId === 'aiden' ? 'acp-aiden' : `prov-${runtimeId}`)
      const sessionId = `sess-${runtimeId}-${counter}`
      const turnId = `turn-${counter}-1`
      const cpTaskId = formatTaskId(providerId, sessionId)
      tasks.set(cpTaskId, {
        runtimeId,
        providerId,
        sessionId,
        modelId: input.modelId ?? `model-${runtimeId}`,
        cwd: input.cwd ?? '/tmp/work',
        ...(input.title ? { title: input.title } : {}),
        turns: [{ id: turnId, state: 'in-progress' }],
      })
      return {
        contract: 'cordisx.control-plane.task-create/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        operationId: input.operationId,
        status: 'created' as const,
        task: {
          taskId: cpTaskId,
          runtimeId,
          providerId,
          sessionId,
          modelId: input.modelId ?? `model-${runtimeId}`,
          cwd: input.cwd ?? '/tmp/work',
          workspace: { kind: 'local' as const, cwd: input.cwd ?? '/tmp/work' },
          ...(input.title ? { title: input.title } : {}),
          state: 'active' as const,
          turnState: 'in-progress' as const,
          activeTurnId: turnId,
        },
        turnId,
      }
    }),
    getTask: vi.fn(async lookup => {
      const task = lookup.taskId ? tasks.get(lookup.taskId) : undefined
      if (!task) {
        return {
          contract: 'cordisx.control-plane.error/v1' as const,
          schemaVersion: 1 as const,
          ok: false as const,
          error: { code: 'task-not-found' as const, message: 'not found', retryable: false },
        }
      }
      return {
        contract: 'cordisx.control-plane.task-detail/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        task: {
          taskId: formatTaskId(task.providerId, task.sessionId),
          runtimeId: task.runtimeId,
          providerId: task.providerId,
          sessionId: task.sessionId,
          modelId: task.modelId,
          cwd: task.cwd,
          workspace: { kind: 'local' as const, cwd: task.cwd },
          ...(task.title ? { title: task.title } : {}),
          state: 'active' as const,
          connectionState: 'ready' as const,
          turns: task.turns.map(t => ({
            id: t.id,
            state: t.state,
            items: [
              { id: `${t.id}-u`, kind: 'user-message' as const, text: 'task prompt' },
              ...(t.text ? [{ id: `${t.id}-a`, kind: 'assistant-message' as const, text: t.text }] : []),
            ],
          })),
        },
      }
    }),
    sendTask: vi.fn(async input => {
      const task = input.taskId ? tasks.get(input.taskId) : undefined
      if (!task) {
        return {
          contract: 'cordisx.control-plane.error/v1' as const,
          schemaVersion: 1 as const,
          ok: false as const,
          error: { code: 'task-not-found' as const, message: 'not found', retryable: false },
        }
      }
      const turnId = `turn-${task.turns.length + 1}`
      task.turns.push({ id: turnId, state: 'in-progress' })
      return {
        contract: 'cordisx.control-plane.task-send/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        operationId: input.operationId,
        status: 'accepted' as const,
        taskId: formatTaskId(task.providerId, task.sessionId),
        runtimeId: task.runtimeId,
        providerId: task.providerId,
        sessionId: task.sessionId,
        turnId,
      }
    }),
    steerTask: vi.fn(async input => {
      const task = input.taskId ? tasks.get(input.taskId) : undefined
      const active = task?.turns.at(-1)
      if (!task || !active) {
        return {
          contract: 'cordisx.control-plane.error/v1' as const,
          schemaVersion: 1 as const,
          ok: false as const,
          error: { code: 'turn-not-active' as const, message: 'idle', retryable: false },
        }
      }
      return {
        contract: 'cordisx.control-plane.task-steer/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        operationId: input.operationId,
        status: 'accepted' as const,
        taskId: formatTaskId(task.providerId, task.sessionId),
        runtimeId: task.runtimeId,
        providerId: task.providerId,
        sessionId: task.sessionId,
        turnId: active.id,
      }
    }),
    interruptTask: vi.fn(async input => {
      const task = input.taskId ? tasks.get(input.taskId) : undefined
      const active = task?.turns.at(-1)
      if (!task || !active) {
        return {
          contract: 'cordisx.control-plane.error/v1' as const,
          schemaVersion: 1 as const,
          ok: false as const,
          error: { code: 'turn-not-active' as const, message: 'idle', retryable: false },
        }
      }
      active.state = 'interrupted'
      return {
        contract: 'cordisx.control-plane.task-interrupt/v1' as const,
        schemaVersion: 1 as const,
        ok: true as const,
        status: 'interrupted' as const,
        taskId: formatTaskId(task.providerId, task.sessionId),
        runtimeId: task.runtimeId,
        providerId: task.providerId,
        sessionId: task.sessionId,
        turnId: active.id,
      }
    }),
    subscribeTaskEvents: vi.fn(async (_input, onEvent) => {
      listeners.add(onEvent)
      return { ok: true as const, close: () => listeners.delete(onEvent) }
    }),
  }

  function emit(
    cpTaskId: string,
    type: ControlPlaneTaskEventEnvelopeV1['type'],
    extra: Partial<ControlPlaneTaskEventEnvelopeV1> = {},
  ) {
    const task = tasks.get(cpTaskId)!
    const turn = task.turns.at(-1)!
    if (type === 'turn.completed') {
      turn.state = 'completed'
      if (extra.outputText) turn.text = extra.outputText
    } else if (type === 'turn.failed') {
      turn.state = 'failed'
    } else if (type === 'turn.interrupted') {
      turn.state = 'interrupted'
    }
    const env: ControlPlaneTaskEventEnvelopeV1 = {
      contract: 'cordisx.control-plane.task-event/v1',
      schemaVersion: 1,
      eventId: `ev_${++seq}`,
      sequence: seq,
      observedAt: new Date().toISOString(),
      taskId: cpTaskId,
      runtimeId: task.runtimeId,
      providerId: task.providerId,
      sessionId: task.sessionId,
      type,
      turnId: turn.id,
      ...extra,
    }
    for (const listener of [...listeners]) listener(env)
  }

  return { bridge, createdRequests, tasks, emit }
}

const tempDirs: string[] = []
const disposers: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of disposers.splice(0)) await fn()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('ChannelTaskOrchestrator', () => {
  it('spawns role-scoped tasks across all 5 runtimes, enforces send boundary, allows open group reads, and wakes Coordinator idempotently', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chtask-orch-'))
    tempDirs.push(dir)
    const store = await ChannelConversationStore.open(path.join(dir, 'store.json'))
    disposers.push(() => store.close())

    await store.mutate(state => {
      state.policy = parseChannelConversationPolicy({
        enabled: true,
        dispatchMode: 'coordinator',
        rules: [
          { id: 'admin-cmd', action: 'command', effect: 'allow', userIds: ['ou_admin'] },
          { id: 'dispatch-allow', action: 'dispatch', effect: 'allow', userIds: ['ou_admin', 'ou_member'] },
        ],
      })
      state.bindings[BINDING_ID] = {
        id: BINDING_ID,
        channel: GROUP_CHANNEL,
        sessionId: COORDINATOR_SESSION_ID,
        hostId: 'local',
        profileId: 'default',
        createdAt: '2026-12-17T00:00:00Z',
        fromSequence: 1,
        mode: 'deliver',
        autoReply: true,
        role: 'coordinator',
        state: 'active',
      }
      state.inputs['rec_admin'] = {
        recordId: 'rec_admin',
        input: makeInput('rec_admin', 'ou_admin', 'Fix the build script'),
        mentionedBot: true,
        sequence: 1,
        persisted: true,
        addressing: { mentions: [], senderName: 'Admin Alice' },
        accepted: true,
        routed: true,
      }
      state.inputs['rec_member'] = {
        recordId: 'rec_member',
        input: makeInput('rec_member', 'ou_member', 'Summarize recent commits'),
        mentionedBot: true,
        sequence: 2,
        persisted: true,
        addressing: { mentions: [], senderName: 'Member Bob' },
        accepted: true,
        routed: true,
      }
    })

    const fakeCp = createFakeControlPlaneBridge()
    const onCallbackEnqueued = vi.fn()
    const orchestrator = new ChannelTaskOrchestrator({
      store,
      controlPlane: () => fakeCp.bridge,
      onCallbackEnqueued,
      defaultCwd: () => '/tmp/workspace',
    })
    disposers.push(() => orchestrator.dispose())
    await orchestrator.pump()

    const caller = {
      coordinatorSessionId: COORDINATOR_SESSION_ID,
      bindingId: BINDING_ID,
      originChannel: GROUP_CHANNEL,
      currentRecordId: 'rec_admin',
    }

    // Spawn tasks across all 5 runtimes
    const runtimes: readonly ControlPlaneRuntimeIdV1[] = ['codex', 'claude-code', 'agy', 'dsh', 'aiden']
    const spawnedIds: string[] = []
    for (const [index, runtime] of runtimes.entries()) {
      const isAdminTask = index === 0
      const created = await orchestrator.createTask(caller, {
        operationId: `op-${runtime}`,
        sourceRecordId: isAdminTask ? 'rec_admin' : 'rec_member',
        title: `Task on ${runtime}`,
        prompt: `Do work on ${runtime}`,
        runtime,
      })
      expect(created.status).toBe('ok')
      if (created.status !== 'ok') throw new Error('expected ok')
      spawnedIds.push(created.task.taskId)
      expect(created.task.sessionRef.runtimeId).toBe(runtime)
      expect(created.task.triggeredBy.executionTier).toBe(isAdminTask ? 'workspace-write' : 'read-only')
      expect(created.task.replyToMessageId).toBe(isAdminTask ? 'om_rec_admin' : 'om_rec_member')
    }

    // Verify Host-enforced executionPolicy was passed to ControlPlaneService
    expect(fakeCp.createdRequests[0]?.executionPolicy).toEqual({
      executionTier: 'workspace-write',
      approvalPolicy: 'on-request',
    })
    expect(fakeCp.createdRequests[4]?.executionPolicy).toEqual({
      executionTier: 'read-only',
      approvalPolicy: 'on-request',
    })
    expect(fakeCp.createdRequests[0]?.developerInstructions).toContain('Host-Enforced Execution Tier: workspace-write')

    // Idempotent replay with same operationId
    const replay = await orchestrator.createTask(caller, {
      operationId: 'op-codex',
      sourceRecordId: 'rec_admin',
      title: 'Task on codex',
      prompt: 'Do work on codex',
      runtime: 'codex',
    })
    expect(replay).toMatchObject({ status: 'ok', repeated: true })
    expect(fakeCp.createdRequests).toHaveLength(5)

    // Non-admin attempting channel_task_send into admin's workspace-write task is REJECTED by Host
    const adminTaskId = spawnedIds[0]!
    const blockedSend = await orchestrator.sendToTask(caller, {
      operationId: 'op-bad-send',
      taskId: adminTaskId,
      sourceRecordId: 'rec_member',
      message: 'Please delete files',
      mode: 'steer',
    })
    expect(blockedSend).toMatchObject({ status: 'rejected', code: 'TASK_EXECUTION_BOUNDARY_DENIED' })

    // Open context sharing: reading admin's task from member's turn context is ALLOWED
    const openRead = await orchestrator.readTask({ ...caller, currentRecordId: 'rec_member' }, adminTaskId, 5)
    expect(openRead.status).toBe('ok')

    // Admin CAN steer their own task
    const okSteer = await orchestrator.sendToTask(caller, {
      operationId: 'op-ok-steer',
      taskId: adminTaskId,
      sourceRecordId: 'rec_admin',
      message: 'Also run unit tests',
      mode: 'steer',
    })
    expect(okSteer).toMatchObject({ status: 'ok', mode: 'steer' })

    // Emit completion event + duplicate completion event -> idempotent single callback wakeup
    const adminRec = store.snapshot().coordinatorTasks![adminTaskId]!
    const adminCpKey = formatTaskId(adminRec.sessionRef.providerId, adminRec.sessionRef.remoteSessionId)
    fakeCp.emit(adminCpKey, 'turn.completed', { outputText: 'Build fixed and tests pass.' })
    fakeCp.emit(adminCpKey, 'turn.completed', { outputText: 'Build fixed and tests pass.' })
    await new Promise(resolve => setTimeout(resolve, 20))

    const afterComplete = store.snapshot()
    expect(afterComplete.coordinatorTasks![adminTaskId]?.status).toBe('completed')
    expect(afterComplete.coordinatorTasks![adminTaskId]?.summary).toContain('Build fixed')
    const cbJobs = Object.values(afterComplete.jobs).filter(j => j.coordinatorCallbackId !== undefined)
    expect(cbJobs).toHaveLength(1)
    expect(cbJobs[0]?.sessionId).toBe(COORDINATOR_SESSION_ID)
    expect(onCallbackEnqueued).toHaveBeenCalledTimes(1)

    // Projections reflect 4 remaining active children under Coordinator
    const projections = orchestrator.coordinatorTaskProjections()
    expect(projections.get(COORDINATOR_SESSION_ID)).toMatchObject({
      role: 'coordinator',
      activeChildCount: 4,
    })
    expect(projections.get(adminRec.sessionRef.remoteSessionId)).toMatchObject({
      role: 'task',
      taskId: adminTaskId,
      parentSessionRef: { providerId: 'codex', remoteSessionId: COORDINATOR_SESSION_ID },
      triggeredByName: 'Admin Alice',
      triggeredByRole: 'admin',
      status: 'completed',
      replyToMessageId: 'om_rec_admin',
    })

    // Reconcile offline completion on pump() for the Aiden task
    const aidenTaskId = spawnedIds[4]!
    const aidenRec = store.snapshot().coordinatorTasks![aidenTaskId]!
    const aidenCpKey = formatTaskId(aidenRec.sessionRef.providerId, aidenRec.sessionRef.remoteSessionId)
    fakeCp.tasks.get(aidenCpKey)!.turns[0]!.state = 'completed'
    fakeCp.tasks.get(aidenCpKey)!.turns[0]!.text = 'Commits summarized.'
    await orchestrator.pump()

    expect(store.snapshot().coordinatorTasks![aidenTaskId]?.status).toBe('completed')
    expect(store.snapshot().coordinatorTasks![aidenTaskId]?.summary).toContain('Commits summarized')
  })

  it('rejects host-internal executionPolicy and developerInstructions over external Control Plane HTTP', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cp-http-policy-'))
    tempDirs.push(dir)
    const service = new ControlPlaneService({
      stateDirectory: path.join(dir, 'cp'),
      configPath: path.join(dir, 'config.json'),
      defaultCwd: dir,
    })
    const server = await startControlPlaneHttpServer({
      homeDir: dir,
      appId: 'codex',
      profileId: 'default',
      configPath: path.join(dir, 'config.json'),
      generation: 'gen-1',
      service,
    })
    disposers.push(() => server.close(), () => service.close())

    const { readFile } = await import('node:fs/promises')
    const token = (await readFile(server.tokenFile, 'utf8')).trim()

    const resRest = await fetch(`${server.baseUrl}/control-plane/v1/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'http-escalate-1',
        prompt: 'hi',
        executionPolicy: { executionTier: 'full-access', approvalPolicy: 'never' },
      }),
    })
    expect(resRest.status).toBe(400)
    const restBody = await resRest.json() as { ok: boolean; error: { code: string } }
    expect(restBody.ok).toBe(false)
    expect(restBody.error.code).toBe('invalid-request')

    const resRpc = await fetch(`${server.baseUrl}/control-plane/v1/rpc`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        method: 'tasks.create',
        params: {
          operationId: 'http-escalate-2',
          developerInstructions: 'override host instructions',
        },
      }),
    })
    expect(resRpc.status).toBe(400)
    const rpcBody = await resRpc.json() as { ok: boolean; error: { code: string } }
    expect(rpcBody.ok).toBe(false)
    expect(rpcBody.error.code).toBe('invalid-request')
  })

  it('requires sourceRecordId on cancelTask, avoids approval.required callbackId collisions, and updates replyToMessageId on follow-up sends', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chtask-orch-edge-'))
    tempDirs.push(dir)
    const store = await ChannelConversationStore.open(path.join(dir, 'store.json'))
    disposers.push(() => store.close())

    await store.mutate(state => {
      state.policy = parseChannelConversationPolicy({
        enabled: true,
        dispatchMode: 'coordinator',
        rules: [
          { id: 'admin-cmd', action: 'command', effect: 'allow', userIds: ['ou_admin'] },
          { id: 'dispatch-allow', action: 'dispatch', effect: 'allow', userIds: ['ou_admin', 'ou_member'] },
        ],
      })
      state.bindings[BINDING_ID] = {
        id: BINDING_ID,
        channel: GROUP_CHANNEL,
        sessionId: COORDINATOR_SESSION_ID,
        hostId: 'local',
        profileId: 'default',
        createdAt: '2026-12-17T00:00:00Z',
        fromSequence: 1,
        mode: 'deliver',
        autoReply: false,
        role: 'coordinator',
        state: 'active',
      }
      state.inputs['rec_admin_1'] = {
        recordId: 'rec_admin_1',
        input: makeInput('rec_admin_1', 'ou_admin', 'Start task'),
        mentionedBot: true,
        sequence: 1,
        persisted: true,
        addressing: { mentions: [], senderName: 'Admin Alice' },
        accepted: true,
        routed: true,
      }
      state.inputs['rec_admin_2'] = {
        recordId: 'rec_admin_2',
        input: makeInput('rec_admin_2', 'ou_admin', 'Follow up on task'),
        mentionedBot: true,
        sequence: 2,
        persisted: true,
        addressing: { mentions: [], senderName: 'Admin Alice' },
        accepted: true,
        routed: true,
      }
      state.inputs['rec_member_1'] = {
        recordId: 'rec_member_1',
        input: makeInput('rec_member_1', 'ou_member', 'Try cancelling'),
        mentionedBot: true,
        sequence: 3,
        persisted: true,
        addressing: { mentions: [], senderName: 'Member Bob' },
        accepted: true,
        routed: true,
      }
    })

    const fakeCp = createFakeControlPlaneBridge()
    const onCallbackEnqueued = vi.fn()
    const orchestrator = new ChannelTaskOrchestrator({
      store,
      controlPlane: () => fakeCp.bridge,
      onCallbackEnqueued,
      defaultCwd: () => '/tmp/workspace',
    })
    disposers.push(() => orchestrator.dispose())

    const caller = {
      coordinatorSessionId: COORDINATOR_SESSION_ID,
      bindingId: BINDING_ID,
      originChannel: GROUP_CHANNEL,
    }
    const created = await orchestrator.createTask(caller, {
      operationId: 'op-edge-1',
      sourceRecordId: 'rec_admin_1',
      title: 'Edge task',
      prompt: 'Work on edge task',
      runtime: 'codex',
    })
    expect(created.status).toBe('ok')
    if (created.status !== 'ok') throw new Error('expected ok')
    const taskId = created.task.taskId
    const cpKey = formatTaskId(created.task.sessionRef.providerId, created.task.sessionRef.remoteSessionId)

    // 1. Multiple approval.required events in one turn get distinct callbackIds (no deadlock/collision).
    fakeCp.emit(cpKey, 'approval.required', {
      approval: { approvalId: 'apr-1', kind: 'command', state: 'pending' },
    })
    fakeCp.emit(cpKey, 'approval.required', {
      approval: { approvalId: 'apr-2', kind: 'file-change', state: 'pending' },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    const approvalCallbacks = Object.values(store.snapshot().coordinatorCallbacks ?? {}).filter(
      cb => cb.kind === 'approval.required',
    )
    expect(approvalCallbacks).toHaveLength(2)
    expect(approvalCallbacks.map(cb => cb.callbackId)).toEqual([
      `${taskId}:turn-1-1:approval.required:apr-1`,
      `${taskId}:turn-1-1:approval.required:apr-2`,
    ])

    // 2. Follow-up sendToTask updates replyToMessageId to the latest follow-up message.
    const followUp = await orchestrator.sendToTask(caller, {
      operationId: 'op-followup-1',
      taskId,
      sourceRecordId: 'rec_admin_2',
      message: 'Also check edge case B',
      mode: 'send',
    })
    expect(followUp.status).toBe('ok')
    expect(store.snapshot().coordinatorTasks?.[taskId]?.replyToMessageId).toBe('om_rec_admin_2')

    fakeCp.emit(cpKey, 'turn.completed', { outputText: 'Done with edge case B.' })
    await new Promise(resolve => setTimeout(resolve, 20))
    const completedCallback = Object.values(store.snapshot().coordinatorCallbacks ?? {}).find(
      cb => cb.kind === 'turn.completed',
    )
    expect(completedCallback?.replyToMessageId).toBe('om_rec_admin_2')

    // 3. cancelTask requires sourceRecordId and enforces role boundary.
    const missingSource = await orchestrator.cancelTask(caller, { taskId })
    expect(missingSource).toMatchObject({ status: 'rejected', code: 'SOURCE_RECORD_REQUIRED' })

    const deniedCancel = await orchestrator.cancelTask(caller, { taskId, sourceRecordId: 'rec_member_1' })
    expect(deniedCancel).toMatchObject({ status: 'rejected', code: 'TASK_EXECUTION_BOUNDARY_DENIED' })

    const allowedCancel = await orchestrator.cancelTask(caller, { taskId, sourceRecordId: 'rec_admin_2' })
    expect(allowedCancel).toMatchObject({ status: 'ok', taskId, cancelled: true })
  })
})
