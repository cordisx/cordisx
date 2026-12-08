import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  argumentDigest,
  NativeDelegationEvidence,
} from '../packages/cli/assets/launcher/native-delegation-evidence.mjs'

test('independent native tool targets retain their own witness capacity', async () => {
  const evidence = new NativeDelegationEvidence({
    nativeCall: async (_method, params) => ({
      thread: { id: params.threadId, modelProvider: 'managed', model: 'model', status: { type: 'idle' } },
    }),
    remoteThreadGeneration: () => 'generation',
    controlCall: async () => 'a'.repeat(64),
  })
  const observe = index => {
    const args = { sessionId: `target-${index}`, operationId: `op-${index}`, params: { input: [] } }
    evidence.observe({
      method: 'item/started',
      params: {
        threadId: 'source',
        turnId: 'turn',
        item: {
          type: 'mcpToolCall',
          id: `call-${index}`,
          status: 'inProgress',
          server: 'cordisx_models',
          tool: 'session_send',
          arguments: args,
        },
      },
    })
    return {
      source: 'source',
      turn: 'turn',
      call: `call-${index}`,
      tool: 'session_send',
      digest: argumentDigest(args),
      checkRef: 'check',
    }
  }
  const witnesses = Array.from({ length: 129 }, (_, index) => observe(index))
  const check = await evidence.claimSameOwner(witnesses[128], 'target-128', 'turn/start')
  assert.equal(typeof check, 'function')
  assert.equal(await check(), true)
  const first = await evidence.claimSameOwner(witnesses[0], 'target-0', 'turn/start')
  assert.equal(typeof first, 'function')
  assert.equal(await first(), true)
})

test('same-target capacity preserves existing witnesses and releases on matching completion', async () => {
  const evidence = new NativeDelegationEvidence({
    nativeCall: async (_method, params) => ({
      thread: { id: params.threadId, modelProvider: 'managed', model: 'model', status: { type: 'idle' } },
    }),
    remoteThreadGeneration: () => 'generation',
    controlCall: async () => 'b'.repeat(64),
  })
  const observe = index => {
    const args = { sessionId: 'shared-target', operationId: `op-${index}`, params: { input: [] } }
    const item = {
      type: 'mcpToolCall',
      id: `call-${index}`,
      status: 'inProgress',
      server: 'cordisx_models',
      tool: 'session_send',
      arguments: args,
    }
    evidence.observe({ method: 'item/started', params: { threadId: 'source', turnId: 'turn', item } })
    return {
      source: 'source',
      turn: 'turn',
      call: item.id,
      tool: 'session_send',
      digest: argumentDigest(args),
      checkRef: 'check',
    }
  }
  const witnesses = Array.from({ length: 129 }, (_, index) => observe(index))
  assert.equal(await evidence.claimSameOwner(witnesses[128], 'shared-target', 'turn/start'), false)
  const first = await evidence.claimSameOwner(witnesses[0], 'shared-target', 'turn/start')
  assert.equal(typeof first, 'function')
  assert.equal(await first(), true)
  evidence.observe({
    method: 'item/completed',
    params: { threadId: 'source', turnId: 'turn', item: { type: 'mcpToolCall', id: 'call-0' } },
  })
  const newWitness = observe(129)
  const next = await evidence.claimSameOwner(newWitness, 'shared-target', 'turn/start')
  assert.equal(typeof next, 'function')
  assert.equal(await next(), true)
})
