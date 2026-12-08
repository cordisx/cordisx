import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  prepareDirectDesktopStart,
  settleDirectDesktopStart,
} from '../packages/cli/assets/launcher/native-direct-start.mjs'
import { NativeTurnDiagnostics } from '../packages/cli/assets/launcher/native-turn-diagnostics.mjs'

function fixture() {
  let stamp = 'a'.repeat(64), route = 'generation-a', provider = 'aiden', status = 'idle'
  const ports = {
    nativeCall: async () => ({ thread: { id: 'target', modelProvider: provider, status: { type: status } } }),
    controlCall: async () => stamp,
    remoteThreadGeneration: (_thread, current) => current === provider ? route : undefined,
  }
  return {
    ports,
    setStamp: value => {
      stamp = value
    },
    setRoute: value => {
      route = value
    },
    setProvider: value => {
      provider = value
    },
    setStatus: value => {
      status = value
    },
  }
}

const image = { type: 'image', url: 'data:image/png;base64,c3ludGhldGlj' }
const message = (id, clientUserMessageId = `message-${id}`) => ({
  id,
  method: 'turn/start',
  params: {
    threadId: 'target',
    clientUserMessageId,
    model: 'model',
    effort: 'high',
    input: [{ type: 'text', text: 'synthetic' }, image],
  },
})

test('allows same-owner start with unchanged text, image and settings, and fences duplicate delivery', async () => {
  const f = fixture(), original = message('start-1'), snapshot = structuredClone(original)
  const permit = await prepareDirectDesktopStart(original, f.ports)
  assert.ok(permit)
  assert.deepEqual(original, snapshot)
  assert.equal(await prepareDirectDesktopStart(message('start-duplicate', 'message-start-1'), f.ports), undefined)
  assert.equal(await permit(), true)
  assert.equal(await permit.atDispatch(), true)
  settleDirectDesktopStart({ id: original.id, result: { turn: { id: 'turn-1' } } })
  assert.equal(await prepareDirectDesktopStart(message('start-duplicate-2', 'message-start-1'), f.ports), undefined)
  settleDirectDesktopStart({ method: 'turn/completed', params: { threadId: 'target', turn: { id: 'turn-1' } } })
  const after = await prepareDirectDesktopStart(message('start-after', 'message-start-1'), f.ports)
  assert.ok(after)
  after.notWritten()
})

test('forwards the native tool-output frame unchanged and fences an unknown outcome', async () => {
  const f = fixture(), original = message('official-tool-output')
  original.params.input = []
  original.params.toolOutput = {
    namespace: 'codex_app',
    name: 'send_message_to_thread',
    output: '<codex_delegation>synthetic</codex_delegation>',
    retain: true,
    futureNativeField: { untouched: true },
  }
  const snapshot = structuredClone(original)
  const permit = await prepareDirectDesktopStart(original, f.ports)
  assert.ok(permit)
  assert.equal(await permit(), true)
  assert.equal(await permit.atDispatch(), true)
  assert.deepEqual(original, snapshot)
  // An ambiguous response is not evidence that the operation was rejected.
  settleDirectDesktopStart({ id: original.id, error: { code: -32000 } })
  assert.equal(
    await prepareDirectDesktopStart(message('official-duplicate', original.params.clientUserMessageId), f.ports),
    undefined,
  )
})

test('native tool-output frames still require the current target, provider, route and owner', async () => {
  for (const change of [f => f.setStamp('b'.repeat(64)), f => f.setRoute(undefined), f => f.setProvider('other')]) {
    const f = fixture(), original = message(`official-scope-${Math.random()}`)
    original.params.input = []
    original.params.toolOutput = { namespace: 'codex_app', name: 'send_message_to_thread', output: 'synthetic' }
    const permit = await prepareDirectDesktopStart(original, f.ports)
    assert.ok(permit)
    change(f)
    assert.equal(await permit(), false)
  }
  const f = fixture(), original = message('official-foreign-target')
  original.params.input = []
  original.params.toolOutput = { namespace: 'codex_app', name: 'send_message_to_thread', output: 'synthetic' }
  f.ports.nativeCall = async () => ({ thread: { id: 'other-target', modelProvider: 'aiden' } })
  assert.equal(await prepareDirectDesktopStart(original, f.ports), undefined)
})

test('refuses changes of owner, provider and route before native write', async () => {
  for (
    const change of [
      f => f.setStamp('b'.repeat(64)),
      f => f.setRoute('generation-b'),
      f => f.setProvider('other'),
    ]
  ) {
    const f = fixture(), permit = await prepareDirectDesktopStart(message(`change-${Math.random()}`), f.ports)
    assert.ok(permit)
    change(f)
    assert.equal(await permit(), false)
  }
})

test('does not turn a stale or absent native status into an authorization failure', async () => {
  for (const status of ['active', 'notLoaded', undefined]) {
    const f = fixture()
    f.setStatus(status)
    const permit = await prepareDirectDesktopStart(message(`native-status-${status}`), f.ports)
    assert.ok(permit)
    assert.equal(await permit(), true)
    assert.equal(await permit.atDispatch(), true)
    permit.notWritten()
  }
  const f = fixture(), permit = await prepareDirectDesktopStart(message('status-race'), f.ports)
  assert.ok(permit)
  f.setStatus('active')
  assert.equal(await permit(), true)
  assert.equal(await permit.atDispatch(), true)
  permit.notWritten()
})

test('checks the same credential owner again at dispatch and keeps an unknown outcome fenced', async () => {
  const f = fixture(), original = message('unknown-outcome')
  const permit = await prepareDirectDesktopStart(original, f.ports)
  assert.equal(await permit(), true)
  f.setStamp('c'.repeat(64))
  assert.equal(await permit.atDispatch(), false)
  assert.equal(
    await prepareDirectDesktopStart(message('repeat-unknown', 'message-unknown-outcome'), f.ports),
    undefined,
  )
  permit.notWritten()
})

test('records only the failed stage when the target route is unavailable', async () => {
  const f = fixture(), stages = []
  f.setRoute(undefined)
  const original = message('missing-route')
  assert.equal(
    await prepareDirectDesktopStart(original, { ...f.ports, onRefusal: stage => stages.push(stage) }),
    undefined,
  )
  assert.deepEqual(stages, ['direct-start-route'])
})

test('correlates a refusal without recording the message or attachment', async () => {
  const events = [], diagnostic = new NativeTurnDiagnostics(event => events.push(event)), f = fixture()
  const original = message('diagnostic')
  diagnostic.queued(original)
  f.setRoute(undefined)
  await prepareDirectDesktopStart(original, {
    ...f.ports,
    onRefusal: reason => diagnostic.stage(original, reason, 'failed'),
  })
  assert.equal(events.at(-1).phase, 'direct-start-route')
  assert.equal(events.at(-1).state, 'failed')
  assert.equal(JSON.stringify(events).includes('synthetic'), false)
  assert.equal(JSON.stringify(events).includes('data:image'), false)
})

test('forwards observed cross-session source and turn to direct-start-scope and blocks if source ends', async () => {
  const f = fixture(), scopes = []
  let active = true
  f.ports.controlCall = async (type, input) => {
    scopes.push({ type, input })
    return 'a'.repeat(64)
  }
  const original = message('official-observed-source')
  original.params.input = []
  original.params.toolOutput = { namespace: 'codex_app', name: 'send_message_to_thread', output: 'synthetic' }
  const permit = await prepareDirectDesktopStart(original, {
    ...f.ports,
    source: { source: 'caller-thread', turn: 'caller-turn', current: () => active },
  })
  assert.ok(permit)
  assert.equal(scopes[0].type, 'direct-start-scope')
  assert.equal(scopes[0].input.source, 'caller-thread')
  assert.equal(scopes[0].input.turn, 'caller-turn')
  assert.equal(await permit(), true)
  active = false
  assert.equal(await permit.atDispatch(), false)
  permit.notWritten()
})
