import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import { parseChannelExternalRecords } from '../packages/cli/src/launcher/channel-external-records.js'

const sessionId = 'cx-acp-00000000-0000-4000-8000-000000000001'
const turnId = 'cx-turn-00000000-0000-4000-8000-000000000002'

it('refuses a turn without an owned session or a ready session without a native identity', () => {
  const turn = { id: turnId, sessionId, operationId: 'operation', state: 'running' }
  expect(() => parseChannelExternalRecords({}, { [turnId]: turn })).toThrow('INVALID_EXTERNAL_RUNTIME_STORE')
  expect(() =>
    parseChannelExternalRecords({
      [sessionId]: {
        id: sessionId,
        runtime: 'agy',
        providerId: 'service',
        model: 'model',
        cwd: '/workspace',
        state: 'ready',
      },
    }, {})
  ).toThrow('INVALID_EXTERNAL_RUNTIME_STORE')
})

it('marks an interrupted external turn uncertain instead of replaying it after restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-external-records-'))
  const file = path.join(root, 'state.json')
  try {
    const first = await ChannelConversationStore.open(file)
    await first.mutate(state => {
      state.externalSessions = {
        [sessionId]: {
          id: sessionId,
          runtime: 'dsh',
          providerId: 'service',
          model: 'model',
          cwd: root,
          nativeId: 'native-session',
          state: 'ready',
        },
      }
      state.externalTurns = { [turnId]: { id: turnId, sessionId, operationId: 'operation', state: 'running' } }
      state.jobs.job = { id: 'job', recordId: 'input', autoCreate: true, sessionId, turnId, state: 'running' }
    })
    await first.close()
    const second = await ChannelConversationStore.open(file)
    const snapshot = second.snapshot()
    expect(snapshot.externalSessions?.[sessionId]).toMatchObject({ nativeId: 'native-session', state: 'ready' })
    expect(snapshot.externalTurns?.[turnId]?.state).toBe('unknown')
    expect(snapshot.jobs.job).toMatchObject({ state: 'reconciliation-required', code: 'NATIVE_EFFECT_UNCERTAIN' })
    await second.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
