import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'

const oldModule = process.env.CORDISX_TEST_OLD_CONVERSATION_STORE

it.skipIf(!oldModule)('an older Host rejects new effort state without changing unresolved records', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-effort-rollback-'))
  const file = path.join(root, 'state.json')
  const id = 'cx-acp-00000000-0000-4000-8000-000000000001'
  const turn = 'cx-turn-00000000-0000-4000-8000-000000000002'
  try {
    const store = await ChannelConversationStore.open(file)
    await store.mutate(state => {
      state.externalSessions = {
        [id]: {
          id,
          runtime: 'claude-code',
          providerId: 'fixture',
          model: 'model',
          effort: 'high',
          cwd: root,
          nativeId: 'native',
          state: 'ready',
        },
      }
      state.externalTurns = { [turn]: { id: turn, sessionId: id, operationId: 'uncertain', state: 'unknown' } }
      state.jobs.job = {
        id: 'job',
        recordId: 'input',
        autoCreate: true,
        sessionId: id,
        turnId: turn,
        state: 'reconciliation-required',
        code: 'NATIVE_EFFECT_UNCERTAIN',
      }
    })
    await store.close()
    const before = await readFile(file)
    const old = await import(/* @vite-ignore */ pathToFileURL(oldModule!).href) as {
      ChannelConversationStore: { open(file: string): Promise<unknown> }
    }
    await expect(old.ChannelConversationStore.open(file)).rejects.toThrow('INVALID_CONVERSATION_STORE')
    expect(await readFile(file)).toEqual(before)
    const reopened = await ChannelConversationStore.open(file)
    expect(reopened.snapshot().externalSessions?.[id]?.effort).toBe('high')
    expect(reopened.snapshot().externalTurns?.[turn]?.state).toBe('unknown')
    expect(reopened.snapshot().jobs.job.state).toBe('reconciliation-required')
    await reopened.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
