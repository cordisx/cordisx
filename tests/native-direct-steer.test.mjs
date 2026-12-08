import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import {
  prepareDirectDesktopSteer,
  settleDirectDesktopSteer,
} from '../packages/cli/assets/launcher/native-direct-steer.mjs'

test('a definitely unwritten steer releases its own stable operation, but unknown remains fenced', async () => {
  const ports = {
    nativeCall: async method =>
      method === 'thread/read'
        ? { thread: { id: 'unwritten-thread', modelProvider: 'managed', status: { type: 'active' } } }
        : { data: [{ id: 'turn', status: 'inProgress' }] },
    remoteThreadGeneration: () => 'generation',
    controlCall: async () => 'a'.repeat(64),
  }
  const message = id => ({
    id,
    method: 'turn/steer',
    params: {
      threadId: 'unwritten-thread',
      expectedTurnId: 'turn',
      clientUserMessageId: 'stable',
      input: [{ type: 'text', text: 'synthetic' }],
    },
  })
  const first = await prepareDirectDesktopSteer(message('first'), ports)
  assert.equal(await first(), true)
  assert.equal(await prepareDirectDesktopSteer(message('unknown'), ports), undefined)
  first.notWritten()
  const retry = await prepareDirectDesktopSteer(message('retry'), ports)
  assert.equal(await retry(), true)
  first.notWritten()
  assert.equal(await prepareDirectDesktopSteer(message('cannot-replay'), ports), undefined)
  settleDirectDesktopSteer({ method: 'turn/completed', params: { threadId: 'unwritten-thread', turn: { id: 'turn' } } })
})

test('direct steer rechecks the existing service scope at the transport handoff', async () => {
  let stamp = 'a'.repeat(64)
  const ports = {
    nativeCall: async method =>
      method === 'thread/read'
        ? { thread: { id: 'service-thread', modelProvider: 'managed', status: { type: 'active' } } }
        : { data: [{ id: 'turn', status: 'inProgress' }] },
    remoteThreadGeneration: () => 'generation',
    controlCall: async () => stamp,
  }
  const message = {
    id: 'late-scope',
    method: 'turn/steer',
    params: {
      threadId: 'service-thread',
      expectedTurnId: 'turn',
      input: [{ type: 'text', text: 'synthetic' }],
    },
  }
  const guard = await prepareDirectDesktopSteer(message, ports)
  assert.equal(await guard(), true)
  assert.equal(await guard.atDispatch(), true)
  stamp = 'b'.repeat(64)
  assert.equal(await guard.atDispatch(), false)
  guard.notWritten()
})

test('direct Desktop steer requires the same active turn, owner, route and service at the native write', async () => {
  let generation = 'one', stamp = 'a'.repeat(64), active = 'turn', owner = true, model = 'model'
  const ports = {
    nativeCall: async method =>
      method === 'thread/read'
        ? { thread: { id: 'thread', modelProvider: 'managed', model, status: { type: 'active' } } }
        : { data: [{ id: active, status: 'inProgress' }] },
    remoteThreadGeneration: () => generation,
    controlCall: async (method, input) =>
      method === 'direct-steer-scope' && owner
        && input.threadId === 'thread' && input.turn === 'turn'
        ? stamp
        : undefined,
  }
  const message = id => ({
    id,
    method: 'turn/steer',
    params: {
      threadId: 'thread',
      expectedTurnId: 'turn',
      clientUserMessageId: id,
      input: [{ type: 'text', text: 'synthetic' }],
    },
  })
  const accepted = await prepareDirectDesktopSteer(message('one'), ports)
  assert.equal(typeof accepted, 'function')
  assert.equal(await accepted(), true)
  assert.equal(await accepted(), false)
  assert.equal(await prepareDirectDesktopSteer(message('one'), ports), undefined)
  settleDirectDesktopSteer({ id: 'one', result: { turnId: 'turn' } })
  assert.equal(await prepareDirectDesktopSteer({ ...message('one'), id: 'another-rpc' }, ports), undefined)
  const unmarked = message('no-client-id')
  delete unmarked.params.clientUserMessageId
  unmarked.params.additionalContext = []
  const originalInput = JSON.stringify(unmarked.params.input)
  const fallback = await prepareDirectDesktopSteer(unmarked, ports)
  assert.equal(await fallback(), true)
  assert.equal(JSON.stringify(unmarked.params.input), originalInput)
  assert.equal(await prepareDirectDesktopSteer(unmarked, ports), undefined)
  settleDirectDesktopSteer({ id: 'no-client-id', result: { turnId: 'turn' } })
  const attachment = message('attachment')
  attachment.params.input.push({ type: 'localImage', path: '/synthetic-only.png' })
  assert.equal(await prepareDirectDesktopSteer(attachment, ports), undefined)
  model = null
  const withoutModel = await prepareDirectDesktopSteer(message('missing-model'), ports)
  assert.equal(await withoutModel(), true)
  settleDirectDesktopSteer({ id: 'missing-model', result: { turnId: 'turn' } })
  model = 'model'
  const simultaneous = message('concurrent')
  const [first, second] = await Promise.all([
    prepareDirectDesktopSteer(simultaneous, ports),
    prepareDirectDesktopSteer({ ...simultaneous, id: 'different-rpc' }, ports),
  ])
  assert.equal(typeof first, 'function')
  assert.equal(second, undefined)
  assert.equal(await first(), true)
  settleDirectDesktopSteer({ id: simultaneous.id, result: { turnId: 'turn' } })
  const unknown = message('unknown-result')
  const attempted = await prepareDirectDesktopSteer(unknown, ports)
  assert.equal(await attempted(), true)
  // No response: neither a different RPC ID nor normal later sends replay this operation.
  assert.equal(await prepareDirectDesktopSteer({ ...unknown, id: 'unknown-retry' }, ports), undefined)
  const independent = await prepareDirectDesktopSteer(message('independent'), ports)
  assert.equal(await independent(), true)
  settleDirectDesktopSteer({ id: 'independent', result: { turnId: 'turn' } })
  for (let index = 0; index < 1100; index++) {
    const request = message(`normal-${index}`)
    const ready = await prepareDirectDesktopSteer(request, ports)
    assert.equal(await ready(), true)
    settleDirectDesktopSteer({ id: request.id, result: { turnId: 'turn' } })
  }
  settleDirectDesktopSteer({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn' } } })
  const afterTurn = await prepareDirectDesktopSteer(message('one'), ports)
  assert.equal(typeof afterTurn, 'function')
  assert.equal(await afterTurn(), true)
  settleDirectDesktopSteer({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn' } } })
  const changed = await prepareDirectDesktopSteer(message('two'), ports)
  generation = 'two'
  assert.equal(await changed(), false)
  generation = 'one'
  const switched = await prepareDirectDesktopSteer(message('three'), ports)
  stamp = 'b'.repeat(64)
  assert.equal(await switched(), false)
  active = 'other-turn'
  assert.equal(await prepareDirectDesktopSteer(message('four'), ports), undefined)
  active = 'turn'
  owner = false
  assert.equal(await prepareDirectDesktopSteer(message('five'), ports), undefined)
  owner = true
  assert.equal(await prepareDirectDesktopSteer({ ...message('six'), method: 'turn/start' }, ports), undefined)
})
