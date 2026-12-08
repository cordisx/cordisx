import assert from 'node:assert/strict'
import { test } from 'vitest'
import { NativeObservedSendEvidence } from '../packages/cli/assets/launcher/native-delegation-evidence.mjs'

const event = (itemId = 'call', source = 'source', target = 'target', prompt = 'hello <world> & more') => ({
  method: 'item/started',
  params: {
    threadId: source,
    turnId: 'source-turn',
    item: {
      type: 'mcpToolCall',
      id: itemId,
      server: 'codex_app',
      tool: 'send_message_to_thread',
      status: 'inProgress',
      arguments: { threadId: target, prompt },
    },
  },
})
const frame = () => ({
  id: 'request',
  method: 'turn/start',
  params: {
    threadId: 'target',
    input: [],
    toolOutput: {
      namespace: 'codex_app',
      name: 'send_message_to_thread',
      retain: true,
      output:
        '<codex_delegation>\n  <source_thread_id>source</source_thread_id>\n  <input>hello &lt;world&gt; &amp; more</input>\n</codex_delegation>',
    },
  },
})

test('matches a current native tool event, never a marker alone, without consuming the payload', () => {
  const calls = new NativeObservedSendEvidence()
  const request = frame(), before = structuredClone(request)
  assert.equal(calls.claim(request), undefined)
  calls.observe(event())
  const witness = calls.claim(request)
  assert.deepEqual({ source: witness.source, turn: witness.turn, target: witness.target }, {
    source: 'source',
    turn: 'source-turn',
    target: 'target',
  })
  assert.equal(witness.current(), true)
  assert.equal(calls.claim(request), undefined)
  assert.deepEqual(request, before)
  calls.observe({ method: 'item/completed', params: event().params })
  assert.equal(witness.current(), false)
})

test('does not correlate changed source, target, prompt, tool namespace or explicit host', () => {
  const altered = [
    f => {
      f.params.threadId = 'other'
    },
    f => {
      f.params.toolOutput.output = f.params.toolOutput.output.replace('source', 'forged')
    },
    f => {
      f.params.toolOutput.output = f.params.toolOutput.output.replace('more', 'changed')
    },
    f => {
      f.params.toolOutput.namespace = 'other'
    },
  ]
  for (const change of altered) {
    const calls = new NativeObservedSendEvidence(), request = frame()
    calls.observe(event())
    change(request)
    assert.equal(calls.claim(request), undefined)
  }
  const calls = new NativeObservedSendEvidence(), remote = event()
  remote.params.item.arguments.hostId = 'another-host'
  calls.observe(remote)
  assert.equal(calls.claim(frame()), undefined)
})

test('accepts different tool names for correlation but never derives authority from them', () => {
  const calls = new NativeObservedSendEvidence(), call = event(), request = frame()
  call.params.item.server = request.params.toolOutput.namespace = 'another-server'
  call.params.item.tool = request.params.toolOutput.name = 'another-tool'
  calls.observe(call)
  assert.equal(calls.claim(request)?.source, 'source')
})

test('does not guess between repeated call IDs or indistinguishable concurrent calls', () => {
  const duplicate = new NativeObservedSendEvidence()
  duplicate.observe(event())
  duplicate.observe(event())
  assert.equal(duplicate.claim(frame()), undefined)
  const calls = new NativeObservedSendEvidence()
  calls.observe(event('one'))
  calls.observe(event('two'))
  assert.equal(calls.claim(frame()), undefined)
})

test('accepts explicit local hostId while rejecting remote hosts', () => {
  const calls = new NativeObservedSendEvidence(), local = event()
  local.params.item.arguments.hostId = 'local'
  calls.observe(local)
  const witness = calls.claim(frame())
  assert.equal(witness?.source, 'source')
  assert.equal(witness?.turn, 'source-turn')
  const remote = event('call-remote')
  remote.params.item.arguments.hostId = 'remote-host'
  calls.observe(remote)
  assert.equal(calls.claim(frame()), undefined)
})

test('many unrelated active calls do not exhaust a global operation limit', () => {
  const calls = new NativeObservedSendEvidence()
  for (let index = 0; index < 1100; index++) {
    calls.observe(event(`other-${index}`, `source-${index}`, `target-${index}`))
  }
  calls.observe(event('wanted'))
  assert.equal(calls.claim(frame())?.source, 'source')
})
