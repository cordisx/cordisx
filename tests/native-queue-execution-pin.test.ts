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
    let settled = false
    const setting = f.preferences.set('local', 'chat', { execution: 'read-only' }, 0).then(value => {
      settled = true
      return value
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(settled).toBe(false)
    await f.preferences.set('local', 'other', { execution: 'read-only' }, 0)
    await f.preferences.unpinQueueDispatch(prepared.captureId!)
    expect((await setting).revision).toBe(1)
    await f.preferences.abandon(prepared.captureId!)
  } finally {
    await f.close()
  }
})

it('allows pinning a recovery capture when an earlier native effect is uncertain', async () => {
  const f = await fixture()
  try {
    const first = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    await f.preferences.uncertain(first.captureId!)
    const next = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    expect(await f.preferences.pinQueueDispatch(next.captureId!)).toBe(true)
    await f.preferences.unpinQueueDispatch(next.captureId!)
    await f.preferences.abandon(next.captureId!)
  } finally {
    await f.close()
  }
})

it('rechecks creation defaults and serializes their changes only during the native write', async () => {
  const f = await fixture()
  try {
    const old = await f.preferences.prepare('thread/start', { model: 'synthetic' })
    await f.preferences.setDefaults({ execution: 'read-only' }, 0)
    expect(await f.preferences.pinQueueDispatch(old.captureId!)).toBe(false)
    await f.preferences.abandon(old.captureId!)
    const current = await f.preferences.prepare('thread/start', { model: 'synthetic' })
    expect(await f.preferences.pinQueueDispatch(current.captureId!)).toBe(true)
    let settled = false
    const setting = f.preferences.setDefaults({ execution: 'full-access' }, 1).then(value => {
      settled = true
      return value
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(settled).toBe(false)
    await f.preferences.unpinQueueDispatch(current.captureId!)
    expect((await setting).revision).toBe(2)
    await f.preferences.abandon(current.captureId!)
  } finally {
    await f.close()
  }
})

it('detects creation defaults changed while configuration preparation is still in flight', async () => {
  const f = await fixture()
  let release!: () => void
  let started!: () => void
  const begin = new Promise<void>(resolve => {
    started = resolve
  })
  const pending = new Promise<void>(resolve => {
    release = resolve
  })
  f.preferences.bindConfiguration(async (_method, params) => {
    started()
    await pending
    return params
  }, async () => {})
  try {
    const prepare = f.preferences.prepare('thread/start', { model: 'synthetic' })
    await begin
    await f.preferences.setCreationDefaults({ model: 'new-model' }, 0)
    release()
    const capture = await prepare
    expect(await f.preferences.pinQueueDispatch(capture.captureId!)).toBe(false)
    await f.preferences.abandon(capture.captureId!)
  } finally {
    release()
    await f.close()
  }
})

it('serializes a native observation with the short in-flight write without extending the turn', async () => {
  const f = await fixture()
  try {
    await f.preferences.set('local', 'chat', { execution: 'read-only' }, 0)
    const prepared = await f.preferences.prepare('turn/start', { threadId: 'chat' })
    expect(await f.preferences.pinQueueDispatch(prepared.captureId!)).toBe(true)
    let settled = false
    const observation = f.preferences.observe('chat', { sandboxPolicy: { type: 'readOnly' } }).then(() => {
      settled = true
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(settled).toBe(false)
    await f.preferences.unpinQueueDispatch(prepared.captureId!)
    await observation
    expect(settled).toBe(true)
    await f.preferences.abandon(prepared.captureId!)
  } finally {
    await f.close()
  }
})
