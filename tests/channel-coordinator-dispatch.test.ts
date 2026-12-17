import { describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef, ChannelUserInput } from '@cordisx/channel-runtime'
import {
  type ControlPlaneTaskCreateRequestV1,
  type ControlPlaneTaskEventEnvelopeV1,
  formatTaskId,
} from '../packages/cli/src/control-plane/contracts.js'
import { enrichPageWithChannelTasks } from '../packages/cli/src/cli/service-local-history-router.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import { channelCoordinatorTasksActiveForRecord } from '../packages/cli/src/launcher/channel-coordinator-records.js'
import { channelNativeMessagePrompt } from '../packages/cli/src/launcher/channel-native-message-prompt.js'
import type { ChannelControlPlaneBridge } from '../packages/cli/src/launcher/channel-task-orchestrator.js'
import type { CordisXSessionSummary } from '../packages/cli/src/platform-contracts.js'
import { a, account, channel, fixture, settle } from './helpers/channel-conversation-fixture.js'

const GROUP = channel('oc_team_chat', 'group')

function groupMessage(id: string, userId: string, text: string): ChannelUserInput {
  return {
    contract: 'cordisx.channel-user-input/v1',
    schemaVersion: 1,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'channel',
      event: {
        ...GROUP,
        eventId: id,
        messageId: `om_${id}`,
        actor: { ...account, userId },
      },
    },
    receivedAt: '2026-12-17T00:00:00Z',
  }
}

describe('Channel Coordinator dispatch integration', () => {
  it('preserves direct mode behavior 100% unchanged and blocks channel_task_* tools', async () => {
    const f = await fixture(undefined, false)
    await f.consumer.policySet({ enabled: true, autoCreate: true }, 0)

    const token = 'ctx-direct-1'
    const directSource: ChannelEventRef = {
      ...GROUP,
      eventId: 'direct-1',
      messageId: 'om_direct-1',
      actor: { ...account, userId: 'ou_alice' },
    }
    Object.assign(f.native, {
      contextFor: (t: string) => (t === token ? { threadId: a, turnId: 'turn-1', source: directSource } : undefined),
      sourceFor: () => directSource,
    })
    f.consumer.setNativeExtras(() => f.native as never)

    await f.consumer.receive('direct-1', groupMessage('direct-1', 'ou_alice', 'hello'), true)
    await settle(f.consumer)

    expect(f.native.start).toHaveBeenCalledOnce()
    // Direct mode does NOT inject coordinator context or force read-only creationOverrides
    const startArgs = f.native.start.mock.calls[0] as unknown[]
    const passedContext = startArgs[5] as { coordinator?: unknown }
    const passedCreationOverrides = startArgs[7] as { execution?: string } | undefined
    expect(passedContext?.coordinator).toBeUndefined()
    expect(passedCreationOverrides?.execution).toBeUndefined()
    expect(f.consumer.bindings()[0]?.role).toBeUndefined()

    const tools = new ChannelConversationTools(() => f.access, f.consumer)
    const rejected = await tools.call('task-list', {}, { 'cordisx/channelContext': token })
    expect(rejected).toMatchObject({ status: 'rejected', code: 'COORDINATOR_MODE_REQUIRED' })
    tools.dispose()
  })

  it('runs concurrent admin + non-admin tasks in coordinator mode, enforces execution tiers, keeps feedback active, wakes Coordinator, and enriches listTasks', async () => {
    const f = await fixture(undefined, false)
    await f.consumer.policySet({
      enabled: true,
      autoCreate: true,
      dispatchMode: 'coordinator',
      rules: [
        { id: 'admin-cmd', action: 'command', effect: 'allow', userIds: ['ou_admin'] },
        { id: 'allow-group', action: 'dispatch', effect: 'allow', userIds: ['ou_admin', 'ou_member'] },
      ],
    }, 0)

    // Wire an in-memory ControlPlane bridge supporting codex + aiden
    const createdCalls: ControlPlaneTaskCreateRequestV1[] = []
    const listeners = new Set<(event: ControlPlaneTaskEventEnvelopeV1) => void>()
    const cpTasks = new Map<string, {
      runtimeId: 'codex' | 'aiden'
      providerId: string
      sessionId: string
      turnId: string
      state: 'in-progress' | 'completed'
      outputText?: string
    }>()
    let seq = 0

    const cpBridge: ChannelControlPlaneBridge = {
      createTask: vi.fn(async input => {
        createdCalls.push(input)
        const runtimeId = (input.runtimeId ?? 'codex') as 'codex' | 'aiden'
        const providerId = runtimeId === 'aiden' ? 'acp-aiden' : 'codex'
        const sessionId = `child-${runtimeId}-${createdCalls.length}`
        const turnId = `cturn-${createdCalls.length}`
        const cpTaskId = formatTaskId(providerId, sessionId)
        cpTasks.set(cpTaskId, { runtimeId, providerId, sessionId, turnId, state: 'in-progress' })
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
            modelId: input.modelId ?? `${runtimeId}-default`,
            cwd: input.cwd ?? '/tmp/repo',
            workspace: { kind: 'local' as const, cwd: input.cwd ?? '/tmp/repo' },
            ...(input.title ? { title: input.title } : {}),
            state: 'active' as const,
            turnState: 'in-progress' as const,
            activeTurnId: turnId,
          },
          turnId,
        }
      }),
      getTask: vi.fn(async lookup => {
        const t = lookup.taskId ? cpTasks.get(lookup.taskId) : undefined
        if (!t) {
          return {
            contract: 'cordisx.control-plane.error/v1' as const,
            schemaVersion: 1 as const,
            ok: false as const,
            error: { code: 'task-not-found' as const, message: 'missing', retryable: false },
          }
        }
        return {
          contract: 'cordisx.control-plane.task-detail/v1' as const,
          schemaVersion: 1 as const,
          ok: true as const,
          task: {
            taskId: formatTaskId(t.providerId, t.sessionId),
            runtimeId: t.runtimeId,
            providerId: t.providerId,
            sessionId: t.sessionId,
            modelId: `${t.runtimeId}-default`,
            cwd: '/tmp/repo',
            workspace: { kind: 'local' as const, cwd: '/tmp/repo' },
            state: 'active' as const,
            connectionState: 'ready' as const,
            turns: [{
              id: t.turnId,
              state: t.state,
              items: [
                { id: `${t.turnId}-u`, kind: 'user-message' as const, text: 'work' },
                ...(t.outputText
                  ? [{ id: `${t.turnId}-a`, kind: 'assistant-message' as const, text: t.outputText }]
                  : []),
              ],
            }],
          },
        }
      }),
      sendTask: vi.fn(),
      steerTask: vi.fn(),
      interruptTask: vi.fn(),
      subscribeTaskEvents: vi.fn(async (_input, onEvent) => {
        listeners.add(onEvent)
        return { ok: true as const, close: () => listeners.delete(onEvent) }
      }),
    }
    f.consumer.setControlPlane(cpBridge)

    // Wire Host-verified caller context on fake native
    let activeTokenSource: ChannelEventRef | undefined
    Object.assign(f.native, {
      contextFor: (t: string) =>
        t === 'coord-token' && activeTokenSource
          ? { threadId: a, turnId: 'turn-1', source: activeTokenSource }
          : undefined,
      sourceFor: () => activeTokenSource,
    })
    f.consumer.setNativeExtras(() => f.native as never)

    // 1. Admin sends first group message -> Coordinator created with read-only execution overrides
    const adminMsg = groupMessage('rec-admin-1', 'ou_admin', 'Refactor auth middleware')
    await f.consumer.receive('rec-admin-1', adminMsg, true, true, { mentions: [], senderName: 'Admin Alice' })
    await settle(f.consumer)

    expect(f.native.start).toHaveBeenCalledTimes(1)
    const firstCall = f.native.start.mock.calls[0] as unknown[]
    const firstContext = firstCall[5] as { coordinator?: { mode: string; sourceRecordId: string } }
    const firstOverrides = firstCall[7] as { execution?: string; approval?: string }
    expect(firstContext.coordinator?.mode).toBe('coordinator')
    expect(firstContext.coordinator?.sourceRecordId).toBe('rec-admin-1')
    expect(firstOverrides).toMatchObject({ execution: 'read-only', approval: 'on-request' })
    expect(f.consumer.bindings()[0]?.role).toBe('coordinator')

    // Verify prompt framing explicitly communicates open context sharing & Host role enforcement
    const renderedPrompt = channelNativeMessagePrompt({
      operationId: 'op-prompt-check',
      message: adminMsg,
      context: firstCall[5] as never,
      reply: { enabled: false, mode: 'agent', fallbackMode: 'conversation' },
      cli: undefined,
      contextToken: 'coord-token',
      capsule: undefined,
      brief: undefined,
      handoffMarker: undefined,
      logicalHandoff: undefined,
      logicalHistory: false,
    })
    expect(renderedPrompt).toContain('[CordisX Channel Coordinator Mode]')
    expect(renderedPrompt).toContain('Context sharing is OPEN and flexible')
    expect(renderedPrompt).toContain('sourceRecordId="rec-admin-1"')
    expect(renderedPrompt).toContain('channel_task_cancel')
    expect(renderedPrompt).toContain('Current triggering sender (Host-verified):')
    expect(renderedPrompt).toContain('"resolvedRole":"admin"')
    expect(renderedPrompt).toContain('"executionTier":"workspace-write"')

    // 2. Non-admin sends concurrent group message
    const memberMsg = groupMessage('rec-member-1', 'ou_member', 'Research competitor pricing')
    await f.consumer.receive('rec-member-1', memberMsg, true, true, { mentions: [], senderName: 'Member Bob' })
    await settle(f.consumer)

    // 3. Coordinator spawns 2 parallel independent tasks via ChannelConversationTools
    const tools = new ChannelConversationTools(() => f.access, f.consumer)
    activeTokenSource = adminMsg.source.event
    const adminTaskRes = await tools.call(
      'task-create',
      {
        operationId: 'spawn-admin',
        sourceRecordId: 'rec-admin-1',
        title: 'Refactor auth',
        prompt: 'Refactor auth middleware in repo',
        runtime: 'codex',
      },
      { 'cordisx/channelContext': 'coord-token' },
    ) as { status: string; task: { taskId: string; sessionRef: { providerId: string; remoteSessionId: string } } }
    expect(adminTaskRes.status).toBe('ok')

    activeTokenSource = memberMsg.source.event
    const memberTaskRes = await tools.call(
      'task-create',
      {
        operationId: 'spawn-member',
        sourceRecordId: 'rec-member-1',
        title: 'Research pricing',
        prompt: 'Research pricing using shared context from Admin Alice refactor',
        runtime: 'aiden',
      },
      { 'cordisx/channelContext': 'coord-token' },
    ) as { status: string; task: { taskId: string; sessionRef: { providerId: string; remoteSessionId: string } } }
    expect(memberTaskRes.status).toBe('ok')

    // Host strictly bound execution tiers
    expect(createdCalls[0]?.executionPolicy?.executionTier).toBe('workspace-write')
    expect(createdCalls[1]?.executionPolicy?.executionTier).toBe('read-only')

    // Non-admin trying to steer admin's workspace-write task -> rejected
    const deniedSteer = await tools.call(
      'task-send',
      {
        operationId: 'bad-steer',
        taskId: adminTaskRes.task.taskId,
        sourceRecordId: 'rec-member-1',
        message: 'Modify production config too',
        mode: 'steer',
      },
      { 'cordisx/channelContext': 'coord-token' },
    )
    expect(deniedSteer).toMatchObject({ status: 'rejected', code: 'TASK_EXECUTION_BOUNDARY_DENIED' })

    // Unknown/no-op fields and invalid fields report exact field names in RPC validation errors
    const badFieldRes = await tools.call(
      'task-create',
      {
        operationId: 'bad-field',
        title: 'Bad',
        prompt: 'Bad',
        directReply: true,
      },
      { 'cordisx/channelContext': 'coord-token' },
    )
    expect(badFieldRes).toMatchObject({
      status: 'rejected',
      code: 'INVALID_REQUEST',
      message: expect.stringContaining('"directReply"'),
    })
    const badTailRes = await tools.call(
      'task-read',
      { taskId: adminTaskRes.task.taskId, tailTurns: 99 },
      { 'cordisx/channelContext': 'coord-token' },
    )
    expect(badTailRes).toMatchObject({
      status: 'rejected',
      code: 'INVALID_REQUEST',
      message: expect.stringContaining('"tailTurns"'),
    })

    // Open context read within group -> allowed
    const readAdminFromMember = await tools.call(
      'task-read',
      { taskId: adminTaskRes.task.taskId, tailTurns: 3 },
      { 'cordisx/channelContext': 'coord-token' },
    )
    expect(readAdminFromMember).toMatchObject({ status: 'ok' })

    // Feedback helper keeps OnIt alive while spawned tasks are running
    const storeSnapshotRunning = f.consumer.profileLogicalOwner().store.snapshot()
    expect(channelCoordinatorTasksActiveForRecord(storeSnapshotRunning, 'rec-admin-1')).toBe(true)

    // 4. Emit Control Plane completion event -> automatically wakes Coordinator with callback turn
    const adminSessionRef = adminTaskRes.task.sessionRef
    const adminCpKey = formatTaskId(adminSessionRef.providerId, adminSessionRef.remoteSessionId)
    const taskState = cpTasks.get(adminCpKey)!
    taskState.state = 'completed'
    const outputTailMarker = 'UNIQUE_LONG_EXCERPT_TAIL_ONLY_IN_BODY'
    taskState.outputText = `Auth middleware refactored cleanly. ${'x'.repeat(420)} ${outputTailMarker}`
    const event: ControlPlaneTaskEventEnvelopeV1 = {
      contract: 'cordisx.control-plane.task-event/v1',
      schemaVersion: 1,
      eventId: `evt-${++seq}`,
      sequence: seq,
      observedAt: new Date().toISOString(),
      taskId: adminCpKey,
      runtimeId: 'codex',
      providerId: adminSessionRef.providerId,
      sessionId: adminSessionRef.remoteSessionId,
      type: 'turn.completed',
      turnId: taskState.turnId,
      outputText: taskState.outputText,
    }
    for (const listener of [...listeners]) listener(event)

    await new Promise(resolve => setTimeout(resolve, 25))
    await settle(f.consumer)

    // Coordinator was woken up with a callback turn containing replyToMessageId & outputExcerpt
    const callbackCall = f.native.start.mock.calls.find(call => {
      const ctx = call[5] as { coordinator?: { callback?: { taskId: string } } } | undefined
      return ctx?.coordinator?.callback?.taskId === adminTaskRes.task.taskId
    })
    expect(callbackCall).toBeDefined()
    const cbCtx = (callbackCall![5] as {
      coordinator: { callback: { replyToMessageId?: string; outputExcerpt?: string; triggeredByRole: string } }
    }).coordinator.callback
    expect(cbCtx.replyToMessageId).toBe('om_rec-admin-1')
    expect(cbCtx.outputExcerpt).toContain('Auth middleware refactored cleanly.')
    expect(cbCtx.triggeredByRole).toBe('admin')

    // Callback prompt deduplicates outputExcerpt (appears once in message body, not duplicated in developer instructions)
    // and explicitly clarifies autoReply / channel_send / channel_reply_mode mechanics.
    const callbackPrompt = channelNativeMessagePrompt({
      operationId: 'op-cb-prompt',
      message: callbackCall![1] as ChannelUserInput,
      context: callbackCall![5] as never,
      reply: { enabled: false, mode: 'agent', fallbackMode: 'conversation' },
      cli: undefined,
      contextToken: 'coord-token',
      capsule: undefined,
      brief: undefined,
      handoffMarker: undefined,
      logicalHandoff: undefined,
      logicalHistory: false,
    })
    expect(callbackPrompt).toContain('channel_send')
    expect(callbackPrompt).toContain('channel_reply_mode')
    expect(callbackPrompt).toContain('"hasOutputExcerpt":true')
    expect(callbackPrompt).not.toContain('"outputExcerpt"')
    const cbMessageBody = ((callbackCall![1] as ChannelUserInput).content[0] as { text: string }).text
    expect(cbMessageBody).toContain('Auth middleware refactored cleanly.')
    expect(cbMessageBody).toContain(outputTailMarker)
    expect(callbackPrompt.split(outputTailMarker).length - 1).toBe(1)

    // Feedback active flag cleared for rec-admin-1 once its task completed
    expect(channelCoordinatorTasksActiveForRecord(f.consumer.profileLogicalOwner().store.snapshot(), 'rec-admin-1'))
      .toBe(
        false,
      )

    // 5. listTasks projection enrichment attaches channelTask metadata to Coordinator and child task summaries
    const rawSessions: CordisXSessionSummary[] = [
      {
        contract: 'cordisx.platform-session/v1',
        schemaVersion: 1,
        ref: { providerId: 'codex', remoteSessionId: a },
        hostId: 'local',
        model: { providerId: 'codex', modelId: 'gpt-5' },
        cwd: '/tmp/repo',
        state: 'active',
      },
      {
        contract: 'cordisx.platform-session/v1',
        schemaVersion: 1,
        ref: { providerId: adminSessionRef.providerId, remoteSessionId: adminSessionRef.remoteSessionId },
        hostId: 'local',
        model: { providerId: adminSessionRef.providerId, modelId: 'codex-default' },
        cwd: '/tmp/repo',
        state: 'active',
      },
      {
        contract: 'cordisx.platform-session/v1',
        schemaVersion: 1,
        ref: {
          providerId: memberTaskRes.task.sessionRef.providerId,
          remoteSessionId: memberTaskRes.task.sessionRef.remoteSessionId,
        },
        hostId: 'local',
        model: { providerId: memberTaskRes.task.sessionRef.providerId, modelId: 'aiden-default' },
        cwd: '/tmp/repo',
        state: 'active',
      },
    ]

    const enriched = enrichPageWithChannelTasks(
      {
        ok: true,
        value: {
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          query: {},
          snapshotId: 'snap-1',
          sessions: rawSessions,
        },
      },
      f.consumer.coordinatorTaskProjections(),
    )
    expect(enriched.ok).toBe(true)
    if (!enriched.ok) throw new Error('expected ok')

    expect(enriched.value.sessions[0]?.channelTask).toMatchObject({
      role: 'coordinator',
      activeChildCount: 1,
    })
    expect(enriched.value.sessions[1]?.channelTask).toMatchObject({
      role: 'task',
      taskId: adminTaskRes.task.taskId,
      parentSessionRef: { providerId: 'codex', remoteSessionId: a },
      triggeredByName: 'Admin Alice',
      triggeredByRole: 'admin',
      status: 'completed',
      replyToMessageId: 'om_rec-admin-1',
    })
    expect(enriched.value.sessions[2]?.channelTask).toMatchObject({
      role: 'task',
      taskId: memberTaskRes.task.taskId,
      parentSessionRef: { providerId: 'codex', remoteSessionId: a },
      triggeredByName: 'Member Bob',
      triggeredByRole: 'member',
      status: 'running',
      replyToMessageId: 'om_rec-member-1',
    })

    tools.dispose()
  })
})
