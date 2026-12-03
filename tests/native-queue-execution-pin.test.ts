import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queue-execution-pin-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  return {
    preferences,
    async close() {
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

it('rejects a queue capture after a newer setting or native observation', async () => {
  const f = await fixture()
  try {
    const a = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    await f.preferences.set('local', 'chat', { execution: 'read-only' }, 0)
    expect(await f.preferences.pinQueueDispatch(a.captureId!)).toBe(false)
    await f.preferences.abandon(a.captureId!)

    const b = await f.preferences.prepare('turn/start', { threadId: 'other' })
    await f.preferences.observe('other', { sandbox: { type: 'readOnly' } })
    expect(await f.preferences.pinQueueDispatch(b.captureId!)).toBe(false)
    await f.preferences.abandon(b.captureId!)
  } finally {
    await f.close()
  }
})

it('holds only the target chat settings during the write and releases the pin', async () => {
  const f = await fixture()
  try {
    const prepared = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    expect(await f.preferences.pinQueueDispatch(prepared.captureId!)).toBe(true)
    await expect(f.preferences.set('local', 'chat', { execution: 'read-only' }, 0))
      .rejects.toThrow('EXECUTION_CAPTURE_BUSY')
    await f.preferences.set('local', 'other', { execution: 'read-only' }, 0)
    f.preferences.unpinQueueDispatch(prepared.captureId!)
    await f.preferences.set('local', 'chat', { execution: 'read-only' }, 0)
    await f.preferences.abandon(prepared.captureId!)
  } finally {
    await f.close()
  }
})

it('does not pin a capture when an earlier native effect is uncertain', async () => {
  const f = await fixture()
  try {
    const first = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    await f.preferences.uncertain(first.captureId!)
    const next = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    expect(await f.preferences.pinQueueDispatch(next.captureId!)).toBe(false)
    await f.preferences.abandon(next.captureId!)
  } finally {
    await f.close()
  }
})
