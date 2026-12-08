import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  argumentDigest,
  NativeDelegationEvidence,
} from '../packages/cli/assets/launcher/native-delegation-evidence.mjs'

test('association diagnostics identify the missing link without granting or logging tool arguments', async () => {
  const evidence = new NativeDelegationEvidence({})
  const failures = []
  const fail = value => failures.push(value)
  assert.equal(await evidence.claimSameOwner(undefined, 'target', 'turn/start', fail), false)
  assert.equal(failures.pop(), 'witness-unavailable')
  const args = { sessionId: 'target', operationId: 'operation', syntheticMessage: 'private fixture' }
  const witness = {
    source: 'source',
    turn: 'turn',
    call: 'call',
    tool: 'session_send',
    digest: argumentDigest(args),
    checkRef: 'check',
  }
  assert.equal(await evidence.claimSameOwner(witness, 'target', 'turn/start', fail), false)
  assert.equal(failures.pop(), 'native-call-unavailable')
  evidence.observe({
    method: 'item/started',
    params: {
      threadId: 'source',
      turnId: 'turn',
      item: {
        type: 'mcpToolCall',
        id: 'call',
        status: 'inProgress',
        server: 'cordisx_models',
        tool: 'session_send',
        arguments: args,
      },
    },
  })
  assert.equal(
    await evidence.claimSameOwner(
      { ...witness, digest: argumentDigest({ different: true }) },
      'target',
      'turn/start',
      fail,
    ),
    false,
  )
  assert.equal(failures.pop(), 'native-call-mismatch')
  assert.equal(await evidence.claimSameOwner(witness, 'target', 'turn/start', fail), false)
  assert.equal(failures.pop(), 'same-owner-or-provider-unavailable')
  assert.equal(JSON.stringify(failures).includes('private fixture'), false)
})

test('same-owner admission rechecks the exact live target and binding before a single write', async () => {
  let provider = 'managed', model = 'model', generation = 'generation', live = true, owner = true, status = 'idle'
  const evidence = new NativeDelegationEvidence({
    nativeCall: async () => ({ thread: { id: 'target', modelProvider: provider, model, status: { type: status } } }),
    remoteThreadGeneration: (target, selected) =>
      target === 'target' && selected === provider && live ? generation : undefined,
    controlCall: async (_method, value) =>
      owner && value.source === 'source' && value.turn === 'turn'
        && value.checkRef === 'check'
        ? 'a'.repeat(64)
        : undefined,
  })
  const args = { sessionId: 'target', operationId: 'operation' }
  const witness = {
    source: 'source',
    turn: 'turn',
    call: 'call',
    tool: 'session_send',
    digest: argumentDigest(args),
    checkRef: 'check',
  }
  const start = () =>
    evidence.observe({
      method: 'item/started',
      params: {
        threadId: 'source',
        turnId: 'turn',
        item: {
          type: 'mcpToolCall',
          id: 'call',
          status: 'inProgress',
          server: 'cordisx_models',
          tool: 'session_send',
          arguments: args,
        },
      },
    })
  const end = () =>
    evidence.observe({
      method: 'item/completed',
      params: { threadId: 'source', turnId: 'turn', item: { id: 'call', type: 'mcpToolCall' } },
    })
  start()
  const accepted = await evidence.claimSameOwner(witness, 'target', 'turn/start', undefined, 'model')
  assert.equal(await accepted(), true)
  assert.equal(await accepted(), 'CX-SEND-EXACT-AUTH')
  end()
  start()
  const changed = await evidence.claimSameOwner(witness, 'target', 'turn/start', undefined, 'model')
  generation = 'new-generation'
  assert.equal(await changed(), 'CX-SEND-PROVIDER')
  end()
  start()
  model = 'other-model'
  assert.equal(await evidence.claimSameOwner(witness, 'target', 'turn/start', undefined, 'model'), false)
  end()
  start()
  model = 'model'
  owner = false
  assert.equal(await evidence.claimSameOwner(witness, 'target', 'turn/start'), false)
  end()
  start()
  owner = true
  live = false
  assert.equal(await evidence.claimSameOwner(witness, 'target', 'turn/start'), false)
  end()
  start()
  live = true
  assert.equal(await evidence.claimSameOwner(witness, 'different-target', 'turn/start'), false)
  end()
  start()
  assert.equal(await evidence.claimSameOwner({ ...witness, source: 'another-owner' }, 'target', 'turn/start'), false)
  assert.equal(
    await evidence.claimSameOwner({ ...witness, digest: argumentDigest({ changed: true }) }, 'target', 'turn/start'),
    false,
  )
  assert.equal(await evidence.claimSameOwner(undefined, 'target', 'turn/start'), false)
  end()
  start()
  status = 'active'
  const steer = await evidence.claimSameOwner(witness, 'target', 'turn/steer')
  assert.equal(await steer(), true)
})
