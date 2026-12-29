import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeChatControl } from '../packages/cli/assets/launcher/native-chat-control.mjs'
import {
  isNativeSessionEvent,
  projectNativeSessionEvent,
} from '../packages/cli/assets/launcher/native-session-event-projection.mjs'
import {
  type AttachedRealtimeOwner,
  createAttachedRealtimeForwarder,
  mapIntermediarySessionEvent,
} from '../packages/cli/src/cli/attached-realtime-forwarder.js'
import {
  createOwnerAdapterNativeSessionEvents,
  MAX_NATIVE_SESSION_EVENTS_BATCH,
  MAX_NATIVE_SESSION_EVENTS_BYTES,
  type NativeSessionEventsPayload,
  parseNativeSessionEventsPayload,
} from '../packages/cli/src/cli/owner-adapter-native-session-events.js'
import {
  dispatchOwnerAdapterRpcOperation,
  parseOwnerAdapterRpcOperation,
} from '../packages/cli/src/cli/owner-adapter-rpc.js'
import {
  type OwnerAdapterManagementContext,
  OwnerAdapterSessions,
} from '../packages/cli/src/cli/owner-adapter-sessions.js'
import {
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  type CordisXPluginActivationRecordV1,
} from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { type BufferedTaskStreamEvent, SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'

afterEach(() => {
  vi.useRealTimers()
})

function managementContext(overrides: Partial<OwnerAdapterManagementContext> = {}): OwnerAdapterManagementContext {
  const controller = new AbortController()
  return {
    secret: 'a'.repeat(64),
    rendererId: 'b'.repeat(64),
    signal: controller.signal,
    live: () => true,
    current: () => true,
    ...overrides,
  }
}

describe('Desktop app-server -> service-owner SessionRealtimeHub proxy bridge', () => {
  describe('Hop 1: native-session-event-projection and native-chat-control backpressure', () => {
    it('recognizes expanded delta, item/updated, and turn/failed methods and bounds item/delta text', () => {
      expect(isNativeSessionEvent('item/updated')).toBe(true)
      expect(isNativeSessionEvent('turn/failed')).toBe(true)
      expect(isNativeSessionEvent('item/reasoning/textDelta')).toBe(true)
      expect(isNativeSessionEvent('item/reasoning/summaryTextDelta')).toBe(true)
      expect(isNativeSessionEvent('item/commandExecution/inputDelta')).toBe(true)
      expect(isNativeSessionEvent('item/commandExecution/outputDelta')).toBe(true)
      expect(isNativeSessionEvent('item/mcpToolCall/inputDelta')).toBe(true)
      expect(isNativeSessionEvent('item/mcpToolCall/outputDelta')).toBe(true)
      expect(isNativeSessionEvent('custom/unknown')).toBe(false)

      const hugeText = 'x'.repeat(90 * 1024)
      const projectedItem = projectNativeSessionEvent('item/completed', {
        threadId: 'thr_1',
        turnId: 'turn_1',
        modelProvider: 'aiden',
        secretField: 'never-forward',
        item: {
          id: 'item_1',
          type: 'commandExecution',
          status: 'completed',
          toolName: 'shell',
          output: hugeText,
          secretItemField: 'never-forward',
        },
      }, 'thr_1')

      expect(projectedItem.type).toBe('native-session-event')
      expect(projectedItem.params).toMatchObject({
        threadId: 'thr_1',
        turnId: 'turn_1',
        modelProvider: 'aiden',
        item: {
          id: 'item_1',
          type: 'commandExecution',
          status: 'completed',
          toolName: 'shell',
        },
      })
      expect(projectedItem.params).not.toHaveProperty('secretField')
      const item = projectedItem.params.item as Record<string, unknown>
      expect(item).not.toHaveProperty('secretItemField')
      expect(typeof item.output).toBe('string')
      expect(Buffer.byteLength(item.output as string)).toBeLessThanOrEqual(64 * 1024)

      const projectedContent = projectNativeSessionEvent('item/updated', {
        threadId: 'thr_1',
        item: {
          id: 'item_msg',
          type: 'agentMessage',
          status: 'inProgress',
          content: [{ type: 'text', text: 'Part 1 ' }, { type: 'text', text: 'Part 2' }],
        },
      }, 'thr_1')
      expect(projectedContent.params.item).toMatchObject({
        id: 'item_msg',
        type: 'agentMessage',
        status: 'inProgress',
        text: 'Part 1 Part 2',
      })

      const projectedRoleMsg = projectNativeSessionEvent('item/completed', {
        threadId: 'thr_1',
        item: {
          id: 'item_user_role',
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Sent from desktop' }],
        },
      }, 'thr_1')
      expect(projectedRoleMsg.params.item).toMatchObject({
        id: 'item_user_role',
        type: 'message',
        role: 'user',
        text: 'Sent from desktop',
      })

      const header =
        '@cordisx/message/2 {"v":1,"kind":"agent-delegated","operationId":"op-2","source":{"originSession":{"sessionId":"src-2"}}}'
      const projectedDelegated = projectNativeSessionEvent('item/completed', {
        threadId: 'thr_1',
        item: {
          id: 'item_user_delegated',
          type: 'userMessage',
          content: [
            { type: 'text', text: header },
            { type: 'text', text: 'Report body' },
          ],
        },
      }, 'thr_1')
      expect(projectedDelegated.params.item).toMatchObject({
        id: 'item_user_delegated',
        type: 'userMessage',
        text: `${header}\nReport body`,
      })

      const projectedRoleMulti = projectNativeSessionEvent('item/completed', {
        threadId: 'thr_1',
        item: {
          id: 'item_user_role_multi',
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: header },
            { type: 'input_text', text: 'Role body' },
          ],
        },
      }, 'thr_1')
      expect(projectedRoleMulti.params.item).toMatchObject({
        id: 'item_user_role_multi',
        type: 'message',
        role: 'user',
        text: `${header}\nRole body`,
      })

      const projectedBounded = projectNativeSessionEvent('item/completed', {
        threadId: 'thr_1',
        item: {
          id: 'item_user_bounded',
          type: 'userMessage',
          content: [
            { type: 'text', text: 'a'.repeat(40 * 1024) },
            { type: 'text', text: 'b'.repeat(40 * 1024) },
          ],
        },
      }, 'thr_1')
      const boundedText = (projectedBounded.params.item as Record<string, unknown>).text as string
      expect(boundedText.includes('\n')).toBe(true)
      expect(Buffer.byteLength(boundedText)).toBeLessThanOrEqual(64 * 1024)
    })

    it('drops streaming deltas under control-socket backpressure without dropping lifecycle or approval events', () => {
      let backpressured = true
      const emitted: Record<string, unknown>[] = []
      const control = createNativeChatControl({
        controlCall: async () => ({}),
        readNative: async () => ({}),
        writeNative: async () => {},
        emit: async event => {
          emitted.push(event)
        },
        isSessionEventBackpressured: () => backpressured,
        closed: () => false,
      })

      control.received({
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_bp', turnId: 't1', itemId: 'm1', delta: 'dropped-1' },
      })
      control.received({
        method: 'item/commandExecution/outputDelta',
        params: { threadId: 'thr_bp', turnId: 't1', itemId: 'tool1', delta: 'dropped-2' },
      })
      control.received({
        method: 'item/reasoning/textDelta',
        params: { threadId: 'thr_bp', turnId: 't1', itemId: 'r1', delta: 'dropped-3' },
      })
      expect(emitted).toHaveLength(0)

      // Lifecycle events and approval requests still emit even under delta backpressure.
      control.received({
        method: 'turn/started',
        params: { threadId: 'thr_bp', turn: { id: 't1' } },
      })
      control.received({
        id: 42,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thr_bp', turnId: 't1', itemId: 'tool1', command: 'echo hi' },
      })
      control.received({
        method: 'turn/failed',
        params: { threadId: 'thr_bp', turn: { id: 't1', status: 'failed' } },
      })

      expect(emitted.some(e => e.type === 'native-session-event' && e.method === 'turn/started')).toBe(true)
      expect(emitted.some(e => e.type === 'native-session-request-event' && e.event === 'requested')).toBe(true)
      expect(emitted.some(e => e.type === 'native-session-event' && e.method === 'turn/failed')).toBe(true)

      // Once backpressure clears, deltas flow again immediately.
      backpressured = false
      control.received({
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_bp', turnId: 't1', itemId: 'm1', delta: 'live-again' },
      })
      expect(emitted.at(-1)).toMatchObject({
        type: 'native-session-event',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_bp', delta: 'live-again' },
      })
      control.dispose()
    })
  })

  describe('Hop 2: createAttachedRealtimeForwarder coalescing, immediate flush, overflow, and reconnect', () => {
    it('coalesces adjacent deltas within the flush window and flushes lifecycle events immediately', async () => {
      vi.useFakeTimers()
      let emitRaw!: (event: Record<string, unknown>) => void
      const batches: NativeSessionEventsPayload[] = []
      const owner: AttachedRealtimeOwner = {
        nativeSessionEvents: vi.fn(async payload => {
          batches.push(payload)
          return true
        }),
      }

      const forwarder = createAttachedRealtimeForwarder({
        subscribe: listener => {
          emitRaw = listener
          return () => {}
        },
        owner: () => owner,
        flushIntervalMs: 25,
      })

      // Lifecycle turn/started flushes immediately without waiting for timer.
      emitRaw({
        type: 'native-session-event',
        method: 'turn/started',
        params: { threadId: 'thr_1', turn: { id: 't1' } },
      })
      await Promise.resolve()
      expect(batches).toHaveLength(1)
      expect(batches[0]!.events).toEqual([
        { method: 'turn/started', params: { threadId: 'thr_1', turn: { id: 't1' } } },
      ])

      // Adjacent deltas for same (threadId, turnId, itemId, method) coalesce into one event.
      emitRaw({
        type: 'native-session-event',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_1', turnId: 't1', itemId: 'm1', delta: 'Hello ' },
      })
      emitRaw({
        type: 'native-session-event',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_1', turnId: 't1', itemId: 'm1', delta: 'world!' },
      })
      // Different itemId stays separate in the same micro-batch.
      emitRaw({
        type: 'native-session-event',
        method: 'item/reasoning/textDelta',
        params: { threadId: 'thr_1', turnId: 't1', itemId: 'r1', delta: 'Think' },
      })
      emitRaw({
        type: 'native-session-event',
        method: 'item/reasoning/textDelta',
        params: { threadId: 'thr_1', turnId: 't1', itemId: 'r1', delta: 'ing...' },
      })

      // Not flushed before the 25ms window.
      expect(batches).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(25)
      expect(batches).toHaveLength(2)
      expect(batches[1]!.events).toEqual([
        {
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_1', turnId: 't1', itemId: 'm1', delta: 'Hello world!' },
        },
        {
          method: 'item/reasoning/textDelta',
          params: { threadId: 'thr_1', turnId: 't1', itemId: 'r1', delta: 'Thinking...' },
        },
      ])

      // Lifecycle turn/completed flushes any queued delta + completion immediately.
      emitRaw({
        type: 'native-session-event',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_1', turnId: 't1', itemId: 'm1', delta: ' Final' },
      })
      emitRaw({
        type: 'native-session-event',
        method: 'turn/completed',
        params: { threadId: 'thr_1', turn: { id: 't1', status: 'completed' } },
      })
      await Promise.resolve()
      expect(batches).toHaveLength(3)
      expect(batches[2]!.events.map(e => e.method)).toEqual(['item/agentMessage/delta', 'turn/completed'])

      forwarder.close()
    })

    it('drops oldest deltas first on bounded queue overflow while disconnected and recovers on owner reconnect', async () => {
      vi.useFakeTimers()
      let emitRaw!: (event: Record<string, unknown>) => void
      let currentOwner: AttachedRealtimeOwner | undefined
      const batches: NativeSessionEventsPayload[] = []

      const forwarder = createAttachedRealtimeForwarder({
        subscribe: listener => {
          emitRaw = listener
          return () => {}
        },
        owner: () => currentOwner,
        flushIntervalMs: 20,
        maxBatchEvents: 4,
        maxQueueEvents: 4,
      })

      // Disconnected: enqueue lifecycle + 4 distinct deltas (different itemIds so they don't coalesce).
      emitRaw({
        type: 'native-session-event',
        method: 'turn/started',
        params: { threadId: 'thr_q', turn: { id: 't1' } },
      })
      for (let i = 1; i <= 4; i++) {
        emitRaw({
          type: 'native-session-event',
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_q', turnId: 't1', itemId: `m${i}`, delta: `d${i}` },
        })
      }

      // Service-owner reconnects and admits link.
      currentOwner = {
        nativeSessionEvents: vi.fn(async payload => {
          batches.push(payload)
          return true
        }),
      }
      forwarder.flush()
      await Promise.resolve()

      expect(batches).toHaveLength(1)
      // Oldest delta (m1) was evicted; lifecycle turn/started and newest deltas m2..m4 survived!
      expect(batches[0]!.events.map(e => e.method === 'turn/started' ? 'turn/started' : e.params.itemId)).toEqual([
        'turn/started',
        'm2',
        'm3',
        'm4',
      ])

      forwarder.close()
    })

    it('maps native-session-request-event without leaking command payloads and avoids flipping cancelled turns to running', () => {
      expect(mapIntermediarySessionEvent({
        type: 'native-session-request-event',
        event: 'requested',
        method: 'item/commandExecution/requestApproval',
        requestId: 7,
        params: { threadId: 'thr_r', turnId: 't1', itemId: 'i1', command: 'secret-cmd' },
      })).toEqual({
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thr_r', turnId: 't1', itemId: 'i1' },
      })

      expect(mapIntermediarySessionEvent({
        type: 'native-session-request-event',
        event: 'answered',
        id: 7,
        threadId: 'thr_r',
        turnId: 't1',
        method: 'item/commandExecution/requestApproval',
      })).toEqual({
        method: 'serverRequest/resolved',
        params: { threadId: 'thr_r', turnId: 't1', requestId: 7 },
      })

      expect(mapIntermediarySessionEvent({
        type: 'native-session-request-event',
        event: 'cancelled',
        id: 7,
        threadId: 'thr_r',
        turnId: 't1',
        method: 'item/commandExecution/requestApproval',
      })).toEqual({
        method: 'thread/status/changed',
        params: { threadId: 'thr_r', turnId: 't1', status: { type: 'idle' } },
      })
    })
  })

  describe('Hop 3: OwnerAdapter validation, dispatch, and end-to-end SessionRealtimeHub routing', () => {
    it('validates native-session-events RPC shape, allowlist, batch count, and byte limits strictly', async () => {
      const sessionId = 'a'.repeat(64)
      const grant = 'b'.repeat(64)
      const parsedRpc = parseOwnerAdapterRpcOperation({
        kind: 'owner-adapter',
        action: 'native-session-events',
        sessionId,
        grant,
        payload: { events: [{ method: 'turn/started', params: { threadId: 'thr_1' } }] },
      })
      expect(parsedRpc.action).toBe('native-session-events')

      expect(() =>
        parseOwnerAdapterRpcOperation({
          kind: 'owner-adapter',
          action: 'native-session-events',
          sessionId,
          grant,
          payload: {},
          extra: true,
        })
      ).toThrow('adapter-request-invalid')

      expect(parseNativeSessionEventsPayload({ events: [] })).toBeUndefined()
      expect(parseNativeSessionEventsPayload({ events: [{ method: 'evil/exec', params: { threadId: 'thr_1' } }] }))
        .toBeUndefined()
      expect(parseNativeSessionEventsPayload({ events: [{ method: 'turn/started', params: {} }] })).toBeUndefined()
      expect(parseNativeSessionEventsPayload({
        events: Array.from({ length: MAX_NATIVE_SESSION_EVENTS_BATCH + 1 }, () => ({
          method: 'turn/started',
          params: { threadId: 'thr_1' },
        })),
      })).toBeUndefined()
      expect(parseNativeSessionEventsPayload({
        events: [{
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_1', delta: 'z'.repeat(MAX_NATIVE_SESSION_EVENTS_BYTES) },
        }],
      })).toBeUndefined()

      const hub = new SessionRealtimeHub()
      const handler = createOwnerAdapterNativeSessionEvents({ hub: () => hub })
      await expect(
        handler({ events: [{ method: 'not/allowed', params: { threadId: 'thr_1' } }] }, managementContext()),
      ).rejects.toThrow('NATIVE_SESSION_EVENTS_INVALID')

      expect(
        await handler(
          { events: [{ method: 'turn/started', params: { threadId: 'thr_1' } }] },
          managementContext({ live: () => false }),
        ),
      ).toBe(false)

      const noHubHandler = createOwnerAdapterNativeSessionEvents({ hub: () => undefined })
      expect(
        await noHubHandler(
          { events: [{ method: 'turn/started', params: { threadId: 'thr_1' } }] },
          managementContext(),
        ),
      ).toBe(false)

      hub.close()
    })

    it('delivers Codex Desktop intermediary events end-to-end through OwnerAdapterSessions to aiden:: and codex:: SessionRealtimeHub subscribers', async () => {
      const hub = new SessionRealtimeHub()
      const nativeSessionEvents = createOwnerAdapterNativeSessionEvents({ hub: () => hub })
      const scope = {
        homeDigest: 'a'.repeat(64),
        ownerAppId: 'codex',
        profileId: 'default',
        generation: 'owner-1',
      }
      const active: CordisXPluginActivationRecordV1 = {
        $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
        schemaVersion: 1,
        recordKind: 'active',
        profileId: scope.profileId,
        runtimeGeneration: scope.generation,
        revision: 1,
        lastGoodRevision: 1,
        plugins: [],
      }
      const snapshot = { active, registryEpoch: 1 }
      const sessions = new OwnerAdapterSessions({
        scope,
        adapter: { appId: 'codex', adapterId: 'codex-desktop' },
        snapshot: () => snapshot,
        attach: async () => {},
        nativeSessionEvents,
        ownerCurrent: () => true,
        identify: async () => 'alive',
      })

      try {
        const opened = await sessions.open({ pid: process.pid, processStartedAt: '2026-12-11T00:00:00.000Z' })
        expect(opened).toBeDefined()
        expect(await sessions.admit(opened!.sessionId, opened!.grant)).toBe(true)

        const ownerClient: AttachedRealtimeOwner = {
          nativeSessionEvents: async payload => {
            const op = parseOwnerAdapterRpcOperation({
              kind: 'owner-adapter',
              action: 'native-session-events',
              sessionId: opened!.sessionId,
              grant: opened!.grant,
              payload,
            })
            const result = await dispatchOwnerAdapterRpcOperation(sessions, op)
            return result.status === 'ok' && result.value === true
          },
        }

        const listeners = new Set<(event: Record<string, unknown>) => void>()
        const chatControl = createNativeChatControl({
          controlCall: async () => ({}),
          readNative: async () => ({}),
          writeNative: async () => {},
          emit: async event => {
            for (const listener of listeners) listener(event)
          },
          isSessionEventBackpressured: () => false,
          closed: () => false,
        })

        const forwarder = createAttachedRealtimeForwarder({
          subscribe: listener => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          owner: () => ownerClient,
          flushIntervalMs: 10,
        })

        // Subscribe for both an `aiden::` Codex Desktop session and a default `codex::` session + sidebar status.
        const aidenThreadId = '01a23af7-859e-74b0-a5f1-48f2a0ffb9a4'
        const codexThreadId = '01a23af7-859e-74b0-a5f1-000000000002'
        const aidenEvents: BufferedTaskStreamEvent[] = []
        const codexEvents: BufferedTaskStreamEvent[] = []
        const statusEvents: BufferedTaskStreamEvent[] = []

        const subAiden = hub.subscribeSession(
          { providerId: 'aiden', sessionId: aidenThreadId },
          entry => aidenEvents.push(entry),
        )
        const subCodex = hub.subscribeSession(
          { providerId: 'codex', sessionId: codexThreadId },
          entry => codexEvents.push(entry),
        )
        const subStatus = hub.subscribeStatus(entry => statusEvents.push(entry))

        // Simulate Codex Desktop app-server streaming an `aiden` turn (without repeating modelProvider on every frame).
        chatControl.received({
          method: 'turn/started',
          params: { threadId: aidenThreadId, turn: { id: 'turn_a1' } },
        })
        chatControl.received({
          method: 'item/completed',
          params: {
            threadId: aidenThreadId,
            turnId: 'turn_a1',
            item: {
              id: 'u1',
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Check repo status' }],
            },
          },
        })
        chatControl.received({
          method: 'item/reasoning/textDelta',
          params: { threadId: aidenThreadId, turnId: 'turn_a1', itemId: 'r1', delta: 'Checking ' },
        })
        chatControl.received({
          method: 'item/reasoning/textDelta',
          params: { threadId: aidenThreadId, turnId: 'turn_a1', itemId: 'r1', delta: 'files...' },
        })
        chatControl.received({
          method: 'item/commandExecution/inputDelta',
          params: { threadId: aidenThreadId, turnId: 'turn_a1', itemId: 'cmd1', delta: 'git status' },
        })
        chatControl.received({
          id: 101,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: aidenThreadId, turnId: 'turn_a1', itemId: 'cmd1', command: 'git status' },
        })
        chatControl.desktopResponse({ id: 101, result: { decision: 'accept' } })
        chatControl.received({
          method: 'item/completed',
          params: {
            threadId: aidenThreadId,
            turnId: 'turn_a1',
            item: { id: 'cmd1', type: 'commandExecution', toolName: 'shell', status: 'completed', output: 'clean\n' },
          },
        })
        chatControl.received({
          method: 'item/agentMessage/delta',
          params: { threadId: aidenThreadId, turnId: 'turn_a1', itemId: 'msg1', delta: 'All ' },
        })
        chatControl.received({
          method: 'item/agentMessage/delta',
          params: { threadId: aidenThreadId, turnId: 'turn_a1', itemId: 'msg1', delta: 'done!' },
        })
        chatControl.received({
          method: 'turn/completed',
          params: { threadId: aidenThreadId, turn: { id: 'turn_a1', status: 'completed' } },
        })

        // Simulate a default `codex::` turn.
        chatControl.received({
          method: 'turn/started',
          params: { threadId: codexThreadId, turn: { id: 'turn_c1' } },
        })
        chatControl.received({
          method: 'item/agentMessage/delta',
          params: { threadId: codexThreadId, turnId: 'turn_c1', itemId: 'msg_c1', delta: 'Codex reply' },
        })
        chatControl.received({
          method: 'turn/completed',
          params: { threadId: codexThreadId, turn: { id: 'turn_c1', status: 'completed' } },
        })

        await vi.waitFor(() => {
          expect(aidenEvents.some(e => e.event.kind === 'turn' && e.event.status === 'completed')).toBe(true)
          expect(codexEvents.some(e => e.event.kind === 'turn' && e.event.status === 'completed')).toBe(true)
        })

        expect(aidenEvents.map(e => e.event)).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'turn', providerId: 'aiden', sessionId: aidenThreadId, status: 'running' }),
          expect.objectContaining({
            kind: 'item',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            itemId: 'u1',
            itemType: 'message',
            role: 'user',
            status: 'completed',
            text: 'Check repo status',
          }),
          expect.objectContaining({
            kind: 'delta',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            channel: 'reasoning',
            delta: 'Checking files...',
          }),
          expect.objectContaining({
            kind: 'delta',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            channel: 'tool-input',
            delta: 'git status',
          }),
          expect.objectContaining({
            kind: 'turn',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            status: 'awaiting-approval',
          }),
          expect.objectContaining({
            kind: 'item',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            itemId: 'cmd1',
            itemType: 'tool',
            toolName: 'shell',
            text: 'clean\n',
            status: 'completed',
          }),
          expect.objectContaining({
            kind: 'delta',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            channel: 'text',
            delta: 'All done!',
          }),
          expect.objectContaining({ kind: 'turn', providerId: 'aiden', sessionId: aidenThreadId, status: 'completed' }),
        ]))

        expect(codexEvents.map(e => e.event)).toEqual([
          expect.objectContaining({ kind: 'turn', providerId: 'codex', sessionId: codexThreadId, status: 'running' }),
          expect.objectContaining({
            kind: 'delta',
            providerId: 'codex',
            sessionId: codexThreadId,
            channel: 'text',
            delta: 'Codex reply',
          }),
          expect.objectContaining({ kind: 'turn', providerId: 'codex', sessionId: codexThreadId, status: 'completed' }),
        ])

        expect(statusEvents.map(e => e.event)).toEqual(expect.arrayContaining([
          expect.objectContaining({
            kind: 'session-status',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            status: 'running',
          }),
          expect.objectContaining({
            kind: 'session-status',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            status: 'awaiting-approval',
          }),
          expect.objectContaining({
            kind: 'session-status',
            providerId: 'aiden',
            sessionId: aidenThreadId,
            status: 'idle',
          }),
          expect.objectContaining({
            kind: 'session-status',
            providerId: 'codex',
            sessionId: codexThreadId,
            status: 'running',
          }),
          expect.objectContaining({
            kind: 'session-status',
            providerId: 'codex',
            sessionId: codexThreadId,
            status: 'idle',
          }),
        ]))

        // Verify modelProvider on thread/started routes an unsubscribed aiden thread to providerId 'aiden' on status channel.
        const unsubscribedAidenId = '01a23af7-859e-74b0-a5f1-000000000003'
        chatControl.received({
          method: 'thread/started',
          params: { thread: { id: unsubscribedAidenId, modelProvider: 'aiden' } },
        })
        chatControl.received({
          method: 'turn/started',
          params: { threadId: unsubscribedAidenId, turn: { id: 'turn_u1' } },
        })
        await vi.waitFor(() => {
          expect(statusEvents.some(e =>
            e.event.kind === 'session-status'
            && e.event.sessionId === unsubscribedAidenId
            && e.event.providerId === 'aiden'
            && e.event.status === 'running'
          )).toBe(true)
        })

        subAiden.unsubscribe()
        subCodex.unsubscribe()
        subStatus.unsubscribe()
        forwarder.close()
        chatControl.dispose()
      } finally {
        sessions.close()
        hub.close()
      }
    })
  })
})
