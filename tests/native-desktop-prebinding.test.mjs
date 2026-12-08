import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createDesktopPrebinding,
  withObservedSource,
} from '../packages/cli/assets/launcher/native-desktop-prebinding.mjs'

const event = (source = 'source', server = 'any-server', tool = 'any-tool') => ({
  method: 'item/started',
  params: {
    threadId: source,
    turnId: 'turn',
    item: {
      type: 'mcpToolCall',
      id: 'call',
      status: 'inProgress',
      server,
      tool,
      arguments: { threadId: 'target', prompt: 'synthetic' },
    },
  },
})
const message = () => ({
  id: 'rpc',
  method: 'turn/start',
  params: {
    threadId: 'target',
    input: [],
    toolOutput: {
      namespace: 'any-server',
      name: 'any-tool',
      output:
        '<codex_delegation>\n  <source_thread_id>source</source_thread_id>\n  <input>synthetic</input>\n</codex_delegation>',
    },
  },
})
function fixture() {
  let route, status = 'notLoaded', permitted = true, provider = 'provider', resumeFails = false
  const calls = []
  const controlCall = async (type, params) => {
    calls.push({ type, params })
    if (type === 'direct-target-scope') return permitted && params.source !== 'channel'
    if (type === 'resume') return { kind: 'resume', resumeToken: 'synthetic-token-long', configOverrides: {} }
    return type === 'resume-complete'
  }
  const thread = () => ({ id: 'target', status: { type: status }, modelProvider: provider, model: 'model' })
  const nativeCall = async method => {
    calls.push({ type: method })
    if (method === 'thread/read') return { thread: thread() }
    if (method === 'thread/resume') {
      if (resumeFails) throw new Error('synthetic resume response lost')
      route = 'generation'
      status = 'idle'
      return { thread: thread(), modelProvider: 'provider', model: 'model' }
    }
    throw new Error('unexpected write')
  }
  const coordinator = createDesktopPrebinding({
    marker: 'cordisx.operation_token',
    controlCall,
    transport: { captureThreadRoute: () => ({ unbound: !route }) },
    prebind: {
      nativeCall,
      controlCall,
      busy: () => false,
      begin: () => {},
      end: () => {},
      cancelled: () => false,
      route: () => route,
    },
  })
  return {
    coordinator,
    calls,
    deny: () => {
      permitted = false
    },
    useLocalProvider: () => {
      provider = 'openai'
    },
    loseResumeResponse: () => {
      resumeFails = true
    },
    useBoundRoute: () => {
      route = 'existing'
    },
  }
}

test('correlates actual native source, binds the target, and keeps the payload unchanged', async () => {
  const f = fixture(), input = message(), original = structuredClone(input)
  f.coordinator.observe(event())
  const result = await f.coordinator.prepare(JSON.stringify(input))
  assert.equal(result.prebound?.route, 'generation')
  assert.equal(result.source.source, 'source')
  assert.ok(f.calls.some(call => call.type === 'direct-target-scope' && call.params.source === 'source'))
  assert.deepEqual(input, original)
  assert.equal(await withObservedSource(undefined, result.source, result.allowed)(), true)
})

test('does not prepare a target for a Channel source', async () => {
  const f = fixture(), e = event('channel'), input = message()
  input.params.toolOutput.output = input.params.toolOutput.output.replace(
    '>source</source_thread_id>',
    '>channel</source_thread_id>',
  )
  f.coordinator.observe(e)
  const result = await f.coordinator.prepare(JSON.stringify(input))
  assert.equal(result.prebound, undefined)
  assert.equal(result.source, undefined)
  assert.ok(!f.calls.some(call => call.type === 'resume' || call.type === 'thread/resume'))
})

test('a missing native source event preserves the existing path', async () => {
  const f = fixture()
  assert.deepEqual(await f.coordinator.prepare(JSON.stringify(message())), {})
  assert.deepEqual(f.calls, [])
})

test('an existing target route does not require or consume source evidence', async () => {
  const f = fixture()
  f.useBoundRoute()
  f.coordinator.observe(event())
  assert.deepEqual(await f.coordinator.prepare(JSON.stringify(message())), {})
  assert.deepEqual(f.calls, [])
})

test('ordinary Desktop input does not require a tool source event', async () => {
  const f = fixture(), input = message()
  delete input.params.toolOutput
  input.params.input = [{ type: 'text', text: 'synthetic', text_elements: [] }]
  const result = await f.coordinator.prepare(JSON.stringify(input))
  assert.equal(result.prebound?.route, 'generation')
  assert.equal(result.source, undefined)
  assert.ok(f.calls.some(call => call.type === 'direct-target-scope' && call.params.source === undefined))
})

test('does not add a source gate to a local provider when prebinding never applies', async () => {
  const f = fixture()
  f.useLocalProvider()
  f.coordinator.observe(event())
  const result = await f.coordinator.prepare(JSON.stringify(message()))
  assert.equal(result.prebound, undefined)
  assert.equal(result.source, undefined)
  assert.ok(!f.calls.some(call => call.type === 'direct-target-scope'))
})

test('keeps source checking if a native resume was attempted but its result is unknown', async () => {
  const f = fixture()
  f.loseResumeResponse()
  f.coordinator.observe(event())
  const result = await f.coordinator.prepare(JSON.stringify(message()))
  assert.equal(result.prebound, undefined)
  assert.equal(result.source.source, 'source')
  f.deny()
  assert.equal(await withObservedSource(undefined, result.source, result.allowed)(), false)
})

test('source changes prevent the final write and release the original reservation', async () => {
  const f = fixture()
  f.coordinator.observe(event())
  const result = await f.coordinator.prepare(JSON.stringify(message()))
  let releases = 0
  const base = async () => true
  base.notWritten = () => {
    releases++
  }
  base.atDispatch = async () => true
  const guard = withObservedSource(base, result.source, result.allowed)
  assert.equal(await guard(), true)
  f.deny()
  assert.equal(await guard.atDispatch(), false)
  assert.equal(releases, 1)
})

test('reports precise scope and provider failures and correlates observed sources for already-bound targets', async () => {
  const denied = fixture(), channelEvent = event('channel'), channelInput = message()
  channelEvent.params.item.arguments.hostId = 'local'
  channelInput.params.toolOutput.output = channelInput.params.toolOutput.output.replace(
    '>source</source_thread_id>',
    '>channel</source_thread_id>',
  )
  denied.coordinator.observe(channelEvent)
  const deniedResult = await denied.coordinator.prepare(JSON.stringify(channelInput))
  assert.equal(deniedResult.failure, 'CX-SEND-SCOPE')

  const localUnloaded = fixture(), ordinaryInput = message()
  delete ordinaryInput.params.toolOutput
  ordinaryInput.params.input = [{ type: 'text', text: 'synthetic', text_elements: [] }]
  localUnloaded.deny()
  const ordinaryResult = await localUnloaded.coordinator.prepare(JSON.stringify(ordinaryInput))
  assert.equal(ordinaryResult.prebound, undefined)
  assert.equal(ordinaryResult.failure, undefined)

  const failedResume = fixture()
  failedResume.loseResumeResponse()
  failedResume.coordinator.observe(event())
  const resumeResult = await failedResume.coordinator.prepare(JSON.stringify(message()))
  assert.equal(resumeResult.failure, 'CX-SEND-PROVIDER')

  const bound = fixture(), localEvent = event()
  localEvent.params.item.arguments.hostId = 'local'
  bound.useBoundRoute()
  bound.coordinator.observe(localEvent)
  assert.deepEqual(await bound.coordinator.prepare(JSON.stringify(message())), {})
  const claimed = bound.coordinator.claimSource(message())
  assert.equal(claimed?.source, 'source')
  assert.equal(claimed?.turn, 'turn')
  assert.equal(claimed?.current(), true)
})
