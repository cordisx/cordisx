import { describe, expect, it, vi } from 'vitest'
import type { ControlPlaneTaskEventEnvelopeV1 } from '../packages/cli/src/control-plane/contracts.js'
import {
  notifyTaskControlCatalogChange,
  notifyTaskCreatedCatalogChange,
} from '../packages/cli/src/cli/service-codex-realtime.js'
import { channelExternalRealtimeHooks } from '../packages/cli/src/launcher/channel-native-sessions-input.js'
import { type BufferedTaskStreamEvent, SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'

describe('SessionRealtimeHub', () => {
  it('translates live Codex app-server deltas, items, turns, approvals, and thread status', () => {
    let now = 1_700_000_000_000
    const hub = new SessionRealtimeHub({ now: () => ++now })
    const sessionEvents: BufferedTaskStreamEvent[] = []
    const statusEvents: BufferedTaskStreamEvent[] = []

    const sessionSub = hub.subscribeSession(
      { providerId: 'openai', sessionId: 'thr_1' },
      entry => sessionEvents.push(entry),
    )
    const statusSub = hub.subscribeStatus(entry => statusEvents.push(entry))

    hub.ingestCodexNotification('turn/started', { threadId: 'thr_1', turn: { id: 'turn_1' } })
    hub.ingestCodexNotification('item/started', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      item: { id: 'item_msg', type: 'agentMessage', status: 'inProgress' },
    })
    hub.ingestCodexNotification('item/agentMessage/delta', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      itemId: 'item_msg',
      delta: 'Hello ',
    })
    hub.ingestCodexNotification('item/reasoning/summaryTextDelta', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      itemId: 'item_reason',
      delta: 'Thinking...',
    })
    hub.ingestCodexNotification('item/commandExecution/inputDelta', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      itemId: 'item_tool',
      delta: 'ls -la',
    })
    hub.ingestCodexNotification('item/commandExecution/outputDelta', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      itemId: 'item_tool',
      delta: 'README.md\n',
    })
    hub.ingestCodexNotification('item/commandExecution/requestApproval', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      itemId: 'item_tool',
    })
    hub.ingestCodexNotification('serverRequest/resolved', {
      threadId: 'thr_1',
      turnId: 'turn_1',
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      item: { id: 'item_tool', type: 'commandExecution', status: 'completed', output: 'README.md\n' },
    })
    hub.ingestCodexNotification('turn/completed', {
      threadId: 'thr_1',
      turn: { id: 'turn_1', status: 'completed' },
    })

    expect(sessionEvents.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(sessionEvents[0]!.event).toMatchObject({
      kind: 'turn',
      providerId: 'openai',
      sessionId: 'thr_1',
      turnId: 'turn_1',
      status: 'running',
    })
    expect(sessionEvents[1]!.event).toMatchObject({
      kind: 'item',
      itemId: 'item_msg',
      itemType: 'message',
      role: 'assistant',
      status: 'in-progress',
    })
    expect(sessionEvents[2]!.event).toMatchObject({
      kind: 'delta',
      channel: 'text',
      itemId: 'item_msg',
      delta: 'Hello ',
    })
    expect(sessionEvents[3]!.event).toMatchObject({
      kind: 'delta',
      channel: 'reasoning',
      itemId: 'item_reason',
      delta: 'Thinking...',
    })
    expect(sessionEvents[4]!.event).toMatchObject({
      kind: 'delta',
      channel: 'tool-input',
      itemId: 'item_tool',
      delta: 'ls -la',
    })
    expect(sessionEvents[5]!.event).toMatchObject({
      kind: 'delta',
      channel: 'tool-output',
      itemId: 'item_tool',
      delta: 'README.md\n',
    })
    expect(sessionEvents[6]!.event).toMatchObject({ kind: 'turn', status: 'awaiting-approval' })
    expect(sessionEvents[7]!.event).toMatchObject({ kind: 'turn', status: 'running' })
    expect(sessionEvents[8]!.event).toMatchObject({
      kind: 'item',
      itemId: 'item_tool',
      itemType: 'tool',
      toolName: 'commandExecution',
      status: 'completed',
      text: 'README.md\n',
    })
    expect(sessionEvents[9]!.event).toMatchObject({ kind: 'turn', status: 'completed' })

    expect(statusEvents.map(e => e.event)).toEqual([
      expect.objectContaining({ kind: 'session-status', providerId: 'openai', sessionId: 'thr_1', status: 'running' }),
      expect.objectContaining({
        kind: 'session-status',
        providerId: 'openai',
        sessionId: 'thr_1',
        status: 'awaiting-approval',
      }),
      expect.objectContaining({ kind: 'session-status', providerId: 'openai', sessionId: 'thr_1', status: 'running' }),
      expect.objectContaining({ kind: 'session-status', providerId: 'openai', sessionId: 'thr_1', status: 'idle' }),
    ])

    sessionSub.unsubscribe()
    statusSub.unsubscribe()
    hub.close()
  })

  it('forwards Control Plane multi-runtime events and live ACP streaming updates', () => {
    const hub = new SessionRealtimeHub()
    const aidenEvents: BufferedTaskStreamEvent[] = []
    const claudeEvents: BufferedTaskStreamEvent[] = []
    const statusEvents: BufferedTaskStreamEvent[] = []

    hub.subscribeSession({ providerId: 'acp-aiden', sessionId: 'aid_1' }, e => aidenEvents.push(e))
    hub.subscribeSession({ providerId: 'claude-code-local', sessionId: 'cc_1' }, e => claudeEvents.push(e))
    hub.subscribeStatus(e => statusEvents.push(e))

    const baseEnvelope = {
      contract: 'cordisx.control-plane.task-event/v1' as const,
      schemaVersion: 1 as const,
      eventId: 'cpevt_1',
      sequence: 1,
      observedAt: '2026-12-09T16:00:00.000Z',
      taskId: 'acp-aiden::aid_1',
      runtimeId: 'aiden' as const,
      providerId: 'acp-aiden',
      sessionId: 'aid_1',
      turnId: 't1',
    }
    const envelopes: ControlPlaneTaskEventEnvelopeV1[] = [
      { ...baseEnvelope, type: 'turn.started' },
      { ...baseEnvelope, type: 'turn.updated', outputText: 'Drafting response...' },
      { ...baseEnvelope, type: 'approval.required' },
      { ...baseEnvelope, type: 'approval.resolved' },
      { ...baseEnvelope, type: 'turn.completed', outputText: 'Final answer' },
      { ...baseEnvelope, type: 'heartbeat' },
    ]
    for (const env of envelopes) hub.ingestControlPlaneEvent(env)

    expect(aidenEvents.map(e => e.event.kind)).toEqual(['turn', 'item', 'turn', 'turn', 'item', 'turn'])
    expect(aidenEvents[1]!.event).toMatchObject({
      kind: 'item',
      itemType: 'message',
      role: 'assistant',
      status: 'in-progress',
      text: 'Drafting response...',
    })
    expect(aidenEvents[4]!.event).toMatchObject({
      kind: 'item',
      itemType: 'message',
      role: 'assistant',
      status: 'completed',
      text: 'Final answer',
    })

    hub.ingestTurnStatus('claude-code-local', 'cc_1', 'ct1', 'running')
    hub.ingestAcpUpdate('claude-code-local', 'cc_1', 'ct1', {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Inspecting files' },
    })
    hub.ingestAcpUpdate('claude-code-local', 'cc_1', 'ct1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool_1',
      title: 'ReadFile',
      status: 'pending',
    })
    hub.ingestAcpUpdate('claude-code-local', 'cc_1', 'ct1', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Done!' },
    })
    hub.ingestTurnStatus('claude-code-local', 'cc_1', 'ct1', 'completed')

    expect(claudeEvents.map(e => e.event)).toEqual([
      expect.objectContaining({ kind: 'turn', status: 'running' }),
      expect.objectContaining({ kind: 'delta', channel: 'reasoning', delta: 'Inspecting files' }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'tool_1',
        itemType: 'tool',
        toolName: 'ReadFile',
        status: 'in-progress',
      }),
      expect.objectContaining({ kind: 'delta', channel: 'text', delta: 'Done!' }),
      expect.objectContaining({ kind: 'turn', status: 'completed' }),
    ])

    expect(statusEvents.some(e => e.event.kind === 'session-status' && e.event.providerId === 'acp-aiden')).toBe(true)
    expect(statusEvents.some(e => e.event.kind === 'session-status' && e.event.providerId === 'claude-code-local'))
      .toBe(true)
    hub.close()
  })

  it('replays missed events from bounded ring buffer or signals gap resync', () => {
    const hub = new SessionRealtimeHub({ maxBufferSize: 3 })
    const target = { providerId: 'openai', sessionId: 'thr_buf' }

    for (let i = 1; i <= 5; i++) {
      hub.publish({
        kind: 'delta',
        providerId: target.providerId,
        sessionId: target.sessionId,
        channel: 'text',
        delta: `chunk-${i}`,
        ts: i,
      })
    }

    // Ring buffer holds seq [3, 4, 5]. Reconnecting from lastSeq=2 can replay 3,4,5 without a gap.
    const caughtUp = hub.subscribeSession(target, () => {}, { lastSeq: 2 })
    expect(caughtUp.seq).toBe(5)
    expect(caughtUp.resyncReason).toBeUndefined()
    expect(caughtUp.replay.map(item => item.seq)).toEqual([3, 4, 5])
    caughtUp.unsubscribe()

    // Reconnecting from lastSeq=1 missed seq=2 (evicted), so hub signals a gap resync.
    const gapped = hub.subscribeSession(target, () => {}, { lastSeq: 1 })
    expect(gapped.seq).toBe(5)
    expect(gapped.resyncReason).toBe('gap')
    expect(gapped.replay).toEqual([])
    gapped.unsubscribe()

    // Fresh status subscription immediately receives active non-idle sessions.
    hub.publish({
      kind: 'session-status',
      providerId: 'openai',
      sessionId: 'thr_active',
      status: 'running',
      updatedAt: 100,
    })
    hub.publish({
      kind: 'session-status',
      providerId: 'openai',
      sessionId: 'thr_idle',
      status: 'idle',
      updatedAt: 101,
    })
    const freshStatus = hub.subscribeStatus(() => {})
    expect(freshStatus.replay).toHaveLength(1)
    expect(freshStatus.replay[0]!.event).toMatchObject({
      kind: 'session-status',
      sessionId: 'thr_active',
      status: 'running',
    })
    freshStatus.unsubscribe()
    hub.close()
  })

  it('isolates failing listeners so other subscribers still receive events', () => {
    const hub = new SessionRealtimeHub()
    const target = { providerId: 'openai', sessionId: 'thr_iso' }
    const healthy = vi.fn()

    hub.subscribeSession(target, () => {
      throw new Error('listener boom')
    })
    hub.subscribeSession(target, healthy)

    hub.publish({
      kind: 'turn',
      providerId: target.providerId,
      sessionId: target.sessionId,
      status: 'running',
      ts: 1,
    })
    expect(healthy).toHaveBeenCalledOnce()
    hub.close()
  })

  it('emits coalesced sessions-changed catalog events on thread lifecycle, new sessions, and task mutations', () => {
    vi.useFakeTimers()
    try {
      let now = 1_700_000_000_000
      const hub = new SessionRealtimeHub({ catalogCoalesceMs: 150, now: () => ++now })
      const statusEvents: BufferedTaskStreamEvent[] = []
      const sub = hub.subscribeStatus(entry => statusEvents.push(entry))

      // Burst of thread/started + thread/name/updated for same session coalesces into one event
      // preserving the higher-priority 'created' reason and latest title.
      hub.ingestCodexNotification('thread/started', {
        thread: { id: 'thr_feishu_1', name: 'Initial Feishu Chat', modelProvider: 'openai' },
      })
      hub.ingestCodexNotification('thread/name/updated', {
        threadId: 'thr_feishu_1',
        threadName: 'Feishu: Project Sync',
      })
      expect(statusEvents).toHaveLength(0)

      vi.advanceTimersByTime(150)
      expect(statusEvents).toHaveLength(1)
      expect(statusEvents[0]!.event).toMatchObject({
        kind: 'sessions-changed',
        providerId: 'openai',
        sessionId: 'thr_feishu_1',
        reason: 'created',
        title: 'Feishu: Project Sync',
      })

      // Subsequent rename, archive, unarchive, and delete notifications emit distinct catalog reasons.
      statusEvents.length = 0
      hub.ingestCodexNotification('thread/name/updated', { threadId: 'thr_feishu_1', name: 'Renamed Thread' })
      vi.advanceTimersByTime(150)
      expect(statusEvents[0]!.event).toMatchObject({
        kind: 'sessions-changed',
        sessionId: 'thr_feishu_1',
        reason: 'updated',
        title: 'Renamed Thread',
      })

      statusEvents.length = 0
      hub.ingestCodexNotification('thread/archived', { threadId: 'thr_feishu_1' })
      vi.advanceTimersByTime(150)
      expect(statusEvents[0]!.event).toMatchObject({
        kind: 'sessions-changed',
        sessionId: 'thr_feishu_1',
        reason: 'archived',
      })

      statusEvents.length = 0
      hub.ingestCodexNotification('thread/unarchived', { threadId: 'thr_feishu_1' })
      vi.advanceTimersByTime(150)
      expect(statusEvents[0]!.event).toMatchObject({
        kind: 'sessions-changed',
        sessionId: 'thr_feishu_1',
        reason: 'updated',
      })

      statusEvents.length = 0
      hub.ingestCodexNotification('thread/deleted', { threadId: 'thr_feishu_1' })
      vi.advanceTimersByTime(150)
      expect(statusEvents[0]!.event).toMatchObject({
        kind: 'sessions-changed',
        sessionId: 'thr_feishu_1',
        reason: 'deleted',
      })

      // Brand-new session discovered via ACP ingestTurnStatus or tasks.create / tasks.control.
      statusEvents.length = 0
      hub.ingestTurnStatus('claude-code-local', 'cc_new_1', 'turn_1', 'running')
      expect(statusEvents.map(e => e.event)).toEqual([
        expect.objectContaining({
          kind: 'session-status',
          providerId: 'claude-code-local',
          sessionId: 'cc_new_1',
          status: 'running',
        }),
      ])
      vi.advanceTimersByTime(150)
      expect(statusEvents[1]!.event).toMatchObject({
        kind: 'sessions-changed',
        providerId: 'claude-code-local',
        sessionId: 'cc_new_1',
        reason: 'created',
      })

      // Platform tasks.create and tasks.control helpers
      statusEvents.length = 0
      notifyTaskCreatedCatalogChange(hub, {
        contract: 'cordisx.platform-session/v1',
        schemaVersion: 1,
        ref: { providerId: 'openai', remoteSessionId: 'thr_created_web' },
        hostId: 'local',
        model: { providerId: 'openai', modelId: 'gpt-5-codex' },
        cwd: '/workspace',
        title: 'New Web Session',
        state: 'active',
      })
      notifyTaskControlCatalogChange(
        hub,
        { session: { providerId: 'openai', remoteSessionId: 'thr_archived_web' }, action: 'archive' },
        { action: 'archive', session: { providerId: 'openai', remoteSessionId: 'thr_archived_web' } },
      )
      vi.advanceTimersByTime(150)
      expect(statusEvents.map(e => e.event)).toEqual([
        expect.objectContaining({
          kind: 'sessions-changed',
          providerId: 'openai',
          sessionId: 'thr_created_web',
          reason: 'created',
          title: 'New Web Session',
        }),
        expect.objectContaining({
          kind: 'sessions-changed',
          providerId: 'openai',
          sessionId: 'thr_archived_web',
          reason: 'archived',
        }),
      ])

      // Channel external ACP session hooks forward dispatch/complete into SessionRealtimeHub.
      statusEvents.length = 0
      const observed = vi.fn()
      const fakeStore = {
        snapshot: () => ({
          externalSessions: {
            ext_feishu_1: { providerId: 'acp-agy-local' },
          },
        }),
      } as unknown as Parameters<typeof channelExternalRealtimeHooks>[0]
      const hooks = channelExternalRealtimeHooks(fakeStore, hub, observed)
      hooks.onDispatch('op_1', 'ext_feishu_1', 'turn_1')
      expect(observed).toHaveBeenCalledWith('op_1', 'ext_feishu_1', 'turn_1')
      vi.advanceTimersByTime(150)
      expect(statusEvents.map(e => e.event)).toEqual([
        expect.objectContaining({
          kind: 'session-status',
          providerId: 'acp-agy-local',
          sessionId: 'ext_feishu_1',
          status: 'running',
        }),
        expect.objectContaining({
          kind: 'sessions-changed',
          providerId: 'acp-agy-local',
          sessionId: 'ext_feishu_1',
          reason: 'created',
        }),
      ])

      sub.unsubscribe()
      hub.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves user vs assistant role on Codex message items across casing, separator, and message.role variants', () => {
    let now = 1_700_000_000_000
    const hub = new SessionRealtimeHub({ now: () => ++now })
    const events: BufferedTaskStreamEvent[] = []
    const sub = hub.subscribeSession({ providerId: 'openai', sessionId: 'thr_roles' }, e => events.push(e))

    hub.ingestCodexNotification('item/started', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_user_camel',
        type: 'userMessage',
        content: [{ type: 'input_text', text: 'Hello from desktop' }],
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_user_pascal',
        type: 'UserMessage',
        content: [{ type: 'text', text: 'PascalCase prompt' }],
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_user_snake',
        type: 'user_message',
        content: [{ type: 'input_text', text: 'Snake prompt' }],
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_user_kebab',
        type: 'user-message',
        content: [{ type: 'text', text: 'Kebab prompt' }],
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_role_user',
        type: 'message',
        role: 'user',
        content: 'Direct string user content',
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_role_assistant',
        type: 'message',
        role: 'assistant',
        text: 'Assistant message via role',
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_role_agent',
        type: 'message',
        role: 'agent',
        text: 'Agent role alias',
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_assistant_snake',
        type: 'agent_message',
        text: 'Agent snake',
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_assistant_camel',
        type: 'assistantMessage',
        text: 'Assistant camel',
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_assistant_kebab',
        type: 'assistant-message',
        text: 'Assistant kebab',
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'msg_role_system',
        type: 'message',
        role: 'system',
        text: 'System message without chat role',
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_roles',
      turnId: 'turn_1',
      item: {
        id: 'item_reason',
        type: 'reasoning',
        summary: 'Internal thoughts',
      },
    })

    expect(events.map(e => e.event)).toEqual([
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_user_camel',
        itemType: 'message',
        role: 'user',
        status: 'in-progress',
        text: 'Hello from desktop',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_user_pascal',
        itemType: 'message',
        role: 'user',
        status: 'completed',
        text: 'PascalCase prompt',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_user_snake',
        itemType: 'message',
        role: 'user',
        status: 'completed',
        text: 'Snake prompt',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_user_kebab',
        itemType: 'message',
        role: 'user',
        status: 'completed',
        text: 'Kebab prompt',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_role_user',
        itemType: 'message',
        role: 'user',
        status: 'completed',
        text: 'Direct string user content',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_role_assistant',
        itemType: 'message',
        role: 'assistant',
        status: 'completed',
        text: 'Assistant message via role',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_role_agent',
        itemType: 'message',
        role: 'assistant',
        status: 'completed',
        text: 'Agent role alias',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_assistant_snake',
        itemType: 'message',
        role: 'assistant',
        status: 'completed',
        text: 'Agent snake',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_assistant_camel',
        itemType: 'message',
        role: 'assistant',
        status: 'completed',
        text: 'Assistant camel',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_assistant_kebab',
        itemType: 'message',
        role: 'assistant',
        status: 'completed',
        text: 'Assistant kebab',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_role_system',
        itemType: 'message',
        status: 'completed',
        text: 'System message without chat role',
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'item_reason',
        itemType: 'reasoning',
        status: 'completed',
        text: 'Internal thoughts',
      }),
    ])
    expect('role' in events[10]!.event).toBe(false)
    expect('role' in events[11]!.event).toBe(false)

    sub.unsubscribe()
    hub.close()
  })

  it('joins multi-block userMessage items with newline while keeping agentMessage concatenation', () => {
    const hub = new SessionRealtimeHub()
    const events: BufferedTaskStreamEvent[] = []
    const sub = hub.subscribeSession({ providerId: 'openai', sessionId: 'thr_envelope' }, e => events.push(e))

    const header =
      '@cordisx/message/2 {"v":1,"kind":"agent-delegated","operationId":"op-1","source":{"originSession":{"sessionId":"src-1"}}}'
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_envelope',
      turnId: 'turn_1',
      item: {
        id: 'msg_delegated',
        type: 'userMessage',
        content: [
          { type: 'text', text: header },
          { type: 'text', text: '[TSK-050 阶段回报] 全部完成' },
        ],
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_envelope',
      turnId: 'turn_1',
      item: {
        id: 'msg_role_user_multi',
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: header },
          { type: 'input_text', text: 'Body from role message' },
        ],
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_envelope',
      turnId: 'turn_1',
      item: {
        id: 'msg_agent_multi',
        type: 'agentMessage',
        content: [
          { type: 'text', text: 'Part 1 ' },
          { type: 'text', text: 'Part 2' },
        ],
      },
    })

    expect(events.map(e => e.event)).toEqual([
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_delegated',
        role: 'user',
        text: `${header}\n[TSK-050 阶段回报] 全部完成`,
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_role_user_multi',
        role: 'user',
        text: `${header}\nBody from role message`,
      }),
      expect.objectContaining({
        kind: 'item',
        itemId: 'msg_agent_multi',
        role: 'assistant',
        text: 'Part 1 Part 2',
      }),
    ])

    sub.unsubscribe()
    hub.close()
  })
})
