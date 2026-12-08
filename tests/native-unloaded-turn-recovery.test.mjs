import assert from 'node:assert/strict'
import { test } from 'vitest'
import { recoverUnloadedTurn } from '../packages/cli/assets/launcher/native-unloaded-turn-recovery.mjs'

test('existing recovery replays only after the same managed thread resumes', async () => {
  const calls = [], replies = [], recoveries = new Set(), cancelled = new Set()
  let read = 0
  const thread = status => ({ id: 'target', status: { type: status }, modelProvider: 'provider', model: 'model' })
  const ports = {
    recoveringTurns: recoveries,
    switching: new Set(),
    cancelledRecovery: cancelled,
    lifecyclePending: () => false,
    writeDesktop: async value => {
      replies.push(value)
    },
    controlCall: async type =>
      type === 'resume'
        ? { kind: 'resume', resumeToken: 'synthetic-token-123', configOverrides: {} }
        : true,
    nativeCall: async method => {
      calls.push(method)
      if (method === 'thread/read') return { thread: thread(read++ ? 'idle' : 'notLoaded') }
      if (method === 'thread/resume') return { thread: thread('idle'), modelProvider: 'provider', model: 'model' }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      throw new Error('unexpected method')
    },
  }
  await recoverUnloadedTurn('id', { threadId: 'target' }, { error: 'missing' }, undefined, ports)
  assert.deepEqual(calls, ['thread/read', 'thread/resume', 'thread/read', 'turn/start'])
  assert.deepEqual(replies, [{ id: 'id', result: { turn: { id: 'turn' } } }])
  assert.equal(recoveries.size, 0)
})
