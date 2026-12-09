import { describe, expect, it, vi } from 'vitest'
import type { ControlPlaneTaskEventEnvelopeV1 } from '../packages/cli/src/control-plane/contracts.js'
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
    expect(aidenEvents[4]!.event).toMatchObject({
      kind: 'item',
      itemType: 'message',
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
})
