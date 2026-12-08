import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createNativeDirectScopes,
  nativeSubmissionScopeResult,
} from '../packages/cli/src/launcher/native-submission-scope-rpc.ts'

test('direct scopes bind once and inspect only the requested target', async () => {
  const direct = createNativeDirectScopes()
  direct.bindTarget(async input => input.threadId !== 'channel')
  assert.throws(() => direct.bindTarget(async () => true))
  const ports = { directTarget: direct.target, current: () => true }
  assert.equal(
    await nativeSubmissionScopeResult({ type: 'direct-target-scope', threadId: 'local', turn: 'turn' }, ports),
    true,
  )
  assert.equal(
    await nativeSubmissionScopeResult({ type: 'direct-target-scope', threadId: 'channel', turn: 'turn' }, ports),
    false,
  )
})

test('existing unmarked image and delegated liveness checks remain effective', async () => {
  assert.equal(
    await nativeSubmissionScopeResult({ type: 'unmarked-provider', hasImage: true }, {
      current: () => true,
      unmarked: async () => true,
      image: async () => false,
    }),
    'image-unavailable',
  )
  let checks = 0
  assert.equal(
    await nativeSubmissionScopeResult({
      type: 'delegated-scope',
      checkRef: 'check',
      threadId: 'target',
      providerId: 'provider',
      source: 'source',
      turn: 'turn',
    }, {
      current: () => ++checks === 1,
      delegated: async () => 'stamp',
    }),
    false,
  )
})

test('observed source travels separately to the owner scope', async () => {
  let seen
  const ports = {
    current: () => true,
    directTarget: async value => {
      seen = value
      return true
    },
  }
  assert.equal(
    await nativeSubmissionScopeResult({
      type: 'direct-target-scope',
      threadId: 'target',
      source: 'source',
      turn: 'turn',
    }, ports),
    true,
  )
  assert.deepEqual(seen, { threadId: 'target', source: 'source', turn: 'turn' })
  assert.equal(
    await nativeSubmissionScopeResult({
      type: 'direct-target-scope',
      threadId: 'target',
      source: 'target',
      turn: 'turn',
    }, ports),
    false,
  )
})
