import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  argumentDigest,
  NativeDelegationEvidence,
} from '../packages/cli/assets/launcher/native-delegation-evidence.mjs'

test('association diagnostics identify the missing link without granting or logging tool arguments', () => {
  const evidence = new NativeDelegationEvidence({})
  const failures = []
  const fail = value => failures.push(value)
  assert.equal(evidence.claim(undefined, 'target', 'turn/start', fail), false)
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
  assert.equal(evidence.claim(witness, 'target', 'turn/start', fail), false)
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
  assert.equal(evidence.claim(witness, 'target', 'turn/start', fail), false)
  assert.equal(failures.pop(), 'desktop-decision-unavailable')
  assert.equal(
    evidence.claim({ ...witness, digest: argumentDigest({ different: true }) }, 'target', 'turn/start', fail),
    false,
  )
  assert.equal(failures.pop(), 'native-call-mismatch')
  assert.equal(JSON.stringify(failures).includes('private fixture'), false)
})
