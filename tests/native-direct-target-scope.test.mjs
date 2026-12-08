import assert from 'node:assert/strict'
import { test } from 'vitest'
import { bindDelegatedProviderStamp } from '../packages/cli/src/launcher/native-delegated-binding.ts'
import { nativeMessageScopeCheck } from '../packages/cli/src/cli/owner-adapter-native-message-scope.ts'

test('target prebinding uses the owner target scope and current owner', async () => {
  let targetCheck, ownerCurrent = true, seen
  bindDelegatedProviderStamp({
    attachedCodexMessages: async (scope, matchesOwner) => {
      seen = scope
      return ownerCurrent && matchesOwner({})
    },
    source: () => 'remote',
    cdp: { queueReplayAllowed: () => true },
    remote: { queueOwner: () => undefined, matchesOwner: () => ownerCurrent },
    controller: { boundRemoteIdentity: () => undefined, borrowRemoteQueueLease: () => undefined },
    control: {
      bindDelegatedScope: () => {},
      bindDirectTargetScope: check => {
        targetCheck = check
      },
    },
  })
  assert.equal(await targetCheck({ threadId: 'target', turn: 'direct-start:one' }), true)
  assert.deepEqual(seen, { source: 'target', target: 'target', turn: 'direct-start:one', kind: 'desktop-direct' })
  ownerCurrent = false
  assert.equal(await targetCheck({ threadId: 'target', turn: 'direct-start:one' }), false)
})

test('the actual owner scope rejects a Channel target without claiming caller identity', async () => {
  const owner = {
    channel: {
      consumer: { lifecycle: { suspended: false } },
      tools: {
        executionGuard: async (_name, target) => target.sessionId === 'channel' ? { rejected: true } : undefined,
      },
    },
  }
  const check = nativeMessageScopeCheck(() => owner, new AbortController().signal)
  const context = { current: () => true, live: () => true }
  const scope = thread => ({ source: thread, target: thread, turn: 'direct-start:one', kind: 'desktop-direct' })
  assert.equal(await check(scope('local'), context), true)
  assert.equal(await check(scope('channel'), context), false)
})

test('an observed source is checked separately from the destination', async () => {
  let observed
  const owner = {
    channel: {
      consumer: { lifecycle: { suspended: false } },
      tools: {
        executionGuard: async (_name, target, metadata) => {
          observed = { target, metadata }
          return metadata['x-codex-turn-metadata'].thread_id === 'channel' ? { rejected: true } : undefined
        },
      },
    },
  }
  const check = nativeMessageScopeCheck(() => owner, new AbortController().signal)
  const context = { current: () => true, live: () => true }
  assert.equal(await check({ source: 'source', target: 'target', turn: 'turn' }, context), true)
  assert.equal(observed.metadata['x-codex-turn-metadata'].thread_id, 'source')
  assert.equal(observed.target.sessionId, 'target')
  assert.equal(await check({ source: 'channel', target: 'target', turn: 'turn' }, context), false)
})
