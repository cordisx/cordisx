import { expect, it } from 'vitest'
import { NativeTurnDiagnostics } from '../packages/cli/assets/launcher/native-turn-diagnostics.mjs'
it('correlates native queue, dispatch, first event and completion without retaining chat or errors', () => {
  const events: Record<string, unknown>[] = []
  let now = 0
  const tracker = new NativeTurnDiagnostics((event: Record<string, unknown>) => events.push(event), () => now)
  tracker.received({
    result: { thread: { id: 'thread-private' }, modelProvider: 'provider-test', model: 'model-test' },
  })
  const request = {
    id: 4,
    method: 'turn/start',
    params: { threadId: 'thread-private', input: [{ text: 'SECRET_CHAT' }], config: { api_key: 'SECRET_KEY' } },
  }
  tracker.queued(request)
  now = 10
  tracker.issued(request)
  tracker.received({ id: 4, result: { turn: { id: 'turn-private' } } })
  now = 20
  tracker.received({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-private', turnId: 'turn-private', delta: 'SECRET_REPLY' },
  })
  now = 30
  tracker.received({
    method: 'turn/completed',
    params: { turn: { id: 'turn-private', status: 'failed', error: { message: 'SECRET_ERROR' } } },
  })
  expect(events.map(event => event.event)).toEqual([
    'model-queued',
    'model-issued',
    'model-accepted',
    'model-first-event',
    'model-first-content',
    'model-failed',
  ])
  expect(new Set(events.map(event => event.requestRef)).size).toBe(1)
  expect(events.at(-1)).toMatchObject({ elapsedMs: 30, provider: 'provider-test', model: 'model-test' })
  expect(JSON.stringify(events)).not.toMatch(/SECRET|thread-private|turn-private/u)
  expect(tracker.turns.size).toBe(0)
})
it('records send stages, steering acknowledgement and local rejections for the same conversation', async () => {
  const events: Record<string, unknown>[] = []
  let now = 0
  const tracker = new NativeTurnDiagnostics((event: Record<string, unknown>) => events.push(event), () => now)
  const steer = { id: 7, method: 'turn/steer', params: { threadId: 'thread-private', expectedTurnId: 'turn-private' } }
  tracker.queued(steer)
  now = 5
  tracker.stage(steer, 'input-queue', 'ready')
  await tracker.measure(steer, 'queue-authorize', async () => {
    now = 17
  })
  tracker.issued(steer)
  now = 20
  tracker.received({ id: 7, result: { turnId: 'turn-private' } })
  expect(events.map(event => [event.event, event.phase, event.state, event.elapsedMs])).toEqual([
    ['model-queued', undefined, undefined, 0],
    ['model-send-stage', 'input-queue', 'ready', 5],
    ['model-send-stage', 'queue-authorize', 'pending', 5],
    ['model-send-stage', 'queue-authorize', 'ready', 17],
    ['model-issued', undefined, undefined, 17],
    ['model-accepted', undefined, undefined, 20],
  ])
  expect(new Set(events.map(event => event.threadRef)).size).toBe(1)
  expect(events.every(event => event.method === 'turn/steer')).toBe(true)
  expect(tracker.turns.size).toBe(0)
  const rejected = { id: 8, method: 'turn/start', params: { threadId: 'thread-private' } }
  tracker.queued(rejected)
  tracker.rejected({ id: 8, error: { message: 'PRIVATE_ERROR' } })
  expect(events.at(-1)).toMatchObject({ event: 'model-failed', reason: 'pre-dispatch-rejected' })
  expect(JSON.stringify(events)).not.toMatch(/PRIVATE_ERROR|thread-private|turn-private/u)
})
it('records cancellation and bounded correlation loss without affecting native pass-through', () => {
  const events: Record<string, unknown>[] = []
  const tracker = new NativeTurnDiagnostics((event: Record<string, unknown>) => events.push(event))
  for (let id = 0; id < 520; id++) tracker.queued({ id, method: 'turn/start', params: { threadId: 'same' } })
  expect(tracker.requests.size).toBe(512)
  expect(events.some(event => event.event === 'model-evidence-gap')).toBe(true)
  tracker.close()
  expect(events.at(-1)?.event).toBe('model-cancelled')
})

it('links a marked native dispatch to its Host preparation and retains only the hashed client operation', () => {
  const events: Record<string, unknown>[] = []
  const tracker = new NativeTurnDiagnostics((event: Record<string, unknown>) => events.push(event))
  const message = {
    id: 12,
    method: 'turn/start',
    params: { threadId: 'private-thread', clientUserMessageId: 'PRIVATE_OPERATION' },
  }
  const preparationRef = '00112233-4455-4666-a777-8899aabbccdd'
  tracker.queued(message)
  expect(events[0]!.operationRef).toMatch(/^[a-f0-9]{20}$/u)
  expect(events[0]!.preparationRef).toBeUndefined()
  tracker.selected(12, { providerId: 'synthetic', model: 'fixture', preparationRef: 'PRIVATE_TOKEN' })
  tracker.issued(message)
  expect(events.at(-1)!.preparationRef).toBeUndefined()
  tracker.selected(12, { providerId: 'synthetic', model: 'fixture', preparationRef })
  tracker.received({ id: 12, result: { turn: { id: 'private-turn' } } })
  expect(events.at(-1)).toMatchObject({
    event: 'model-accepted',
    preparationRef,
    operationRef: events[0]!.operationRef,
  })
  expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|private-thread|private-turn/u)
})

it('records an execution-state conflict as a pre-dispatch rejection without message content', async () => {
  const { nativeAdmissionError } = await import('../packages/cli/assets/launcher/native-provider-errors.mjs')
  const { projectDiagnostic } = await import('../packages/cli/src/diagnostics/journal.js')
  const events: Record<string, unknown>[] = []
  const tracker = new NativeTurnDiagnostics((event: Record<string, unknown>) => events.push(event))
  tracker.queued({
    id: 19,
    method: 'turn/start',
    params: { threadId: 'private-thread', input: [{ text: 'private-text' }] },
  })
  tracker.rejected({ id: 19, error: nativeAdmissionError('CX-SEND-EXECUTION-STATE') })
  expect(events.at(-1)).toMatchObject({
    event: 'model-failed',
    reason: 'pre-dispatch-rejected',
    errorCode: 'CX-SEND-EXECUTION-STATE',
  })
  const projected = projectDiagnostic(events.at(-1) as any)
  expect(projected.errorCode).toBe('CX-SEND-EXECUTION-STATE')
  expect(JSON.stringify(events)).not.toMatch(/private-thread|private-text/u)
})
