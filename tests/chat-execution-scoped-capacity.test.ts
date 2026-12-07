import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { lockChatExecutionStore } from '../packages/cli/src/launcher/chat-execution-store-lock.js'
import { ThreadScopedCaptures } from '../packages/cli/src/launcher/thread-scoped-captures.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-scoped-capacity-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const prefs = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  return {
    root,
    file,
    prefs,
    async close() {
      await prefs.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

it('checks the eventual thread scope if preparation changes it', () => {
  const captures = new ThreadScopedCaptures<{ threadId?: string; createdAt: number }>()
  for (let index = 0; index < 128; index++) {
    captures.set(`synthetic-${index}`, { threadId: 'full', createdAt: Date.now() })
  }
  const finish = captures.begin('original')
  expect(() => finish('full')).toThrow('EXECUTION_CAPTURE_BUSY')
  finish()
  const next = captures.begin('original')
  next()
})

it('does not wait for an unrelated thread stalled behind the shared store write lock', async () => {
  const f = await fixture()
  const releaseStore = await lockChatExecutionStore(f.file)
  const entered = Promise.withResolvers<void>()
  const original = (f.prefs as any).mutate.bind(f.prefs)
  ;(f.prefs as any).mutate = (...args: unknown[]) => {
    entered.resolve()
    return original(...args)
  }
  let pending: Promise<unknown> | undefined, nextId = ''
  try {
    pending = f.prefs.set('local', 'stalled', { execution: 'read-only' }, 0)
    await entered.promise
    const result = await Promise.race([
      f.prefs.prepare('turn/start', { threadId: 'other' }),
      new Promise<never>((_, reject) => setTimeout(() => reject(Error('unrelated thread blocked')), 2000)),
    ])
    nextId = result.captureId!
    expect(await f.prefs.pinQueueDispatch(nextId)).toBe(true)
    await f.prefs.abandon(nextId)
    nextId = ''
  } finally {
    await releaseStore()
    await pending
    if (nextId) await f.prefs.abandon(nextId)
    await f.close()
  }
})

it('never publishes an older disk snapshot over a concurrent local settings write', async () => {
  const f = await fixture(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const original = (f.prefs as any).readDisk.bind(f.prefs)
  let hold = true, id = ''
  ;(f.prefs as any).readDisk = async () => {
    const snapshot = await original()
    if (hold) {
      hold = false
      started.resolve()
      await release.promise
    }
    return snapshot
  }
  try {
    const preparing = f.prefs.prepare('turn/start', { threadId: 'other' })
    await started.promise
    await f.prefs.set('local', 'updated', { execution: 'read-only' }, 0)
    release.resolve()
    id = (await preparing).captureId!
    expect(f.prefs.read('local', 'updated')).toMatchObject({ revision: 1, override: { execution: 'read-only' } })
    await f.prefs.abandon(id)
    id = ''
  } finally {
    release.resolve()
    if (id) await f.prefs.abandon(id)
    await f.close()
  }
})

it('rechecks the target after its concurrent settings write completes', async () => {
  const f = await fixture(), releaseStore = await lockChatExecutionStore(f.file)
  const entered = Promise.withResolvers<void>(), original = (f.prefs as any).mutate.bind(f.prefs)
  ;(f.prefs as any).mutate = (...args: unknown[]) => {
    entered.resolve()
    return original(...args)
  }
  let pending: Promise<unknown> | undefined, id = ''
  try {
    pending = f.prefs.set('local', 'target', { execution: 'read-only' }, 0)
    await entered.promise
    const prepared = await f.prefs.prepare('turn/start', { threadId: 'target' })
    id = prepared.captureId!
    let settled = false
    const pin = f.prefs.pinQueueDispatch(id).then(result => {
      settled = true
      return result
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(settled).toBe(false)
    await releaseStore()
    await pending
    pending = undefined
    expect(await pin).toBe(false)
    await f.prefs.abandon(id)
    id = ''
  } finally {
    await releaseStore()
    await pending
    if (id) await f.prefs.abandon(id)
    await f.close()
  }
})

it('does not let 128 durable pending operations with reservations block an unrelated thread', async () => {
  const f = await fixture(), ids: string[] = []
  const release = vi.fn()
  f.prefs.bindConfiguration(async (_method, params) => params, async () => {}, undefined, () => release)
  try {
    for (let index = 0; index < 128; index++) {
      const item = await f.prefs.prepare('turn/start', { threadId: `held-${index}` })
      ids.push(item.captureId!)
      expect(await f.prefs.pinQueueDispatch(item.captureId!)).toBe(true)
      await f.prefs.unpinQueueDispatch(item.captureId!)
    }
    expect((f.prefs as any).configurationLeases.size).toBe(128)
    expect((await (f.prefs as any).dispatchJournal.entries()).length).toBe(128)
    const next = await f.prefs.prepare('turn/start', { threadId: 'unrelated' })
    expect(await f.prefs.pinQueueDispatch(next.captureId!)).toBe(true)
    await f.prefs.complete(next.captureId!, true, { turn: { id: 'synthetic-target' } })
    expect((await (f.prefs as any).dispatchJournal.entries()).length).toBe(128)
    expect(release).toHaveBeenCalledTimes(1)
  } finally {
    for (const id of ids) await f.prefs.abandon(id)
    await f.close()
  }
}, 30_000)

it('bounds one thread independently and permits unrelated work', async () => {
  const f = await fixture(), ids: string[] = []
  try {
    for (let index = 0; index < 128; index++) {
      ids.push((await f.prefs.prepare('turn/start', { threadId: 'crowded' })).captureId!)
    }
    await expect(f.prefs.prepare('turn/start', { threadId: 'crowded' })).rejects.toThrow('EXECUTION_CAPTURE_BUSY')
    const other = await f.prefs.prepare('turn/start', { threadId: 'other' })
    await f.prefs.abandon(other.captureId!)
  } finally {
    for (const id of ids) await f.prefs.abandon(id)
    await f.close()
  }
})

it('does not combine 129 independent creations into a single unidentified thread', async () => {
  const f = await fixture(), ids: string[] = []
  try {
    for (let index = 0; index < 129; index++) ids.push((await f.prefs.prepare('thread/start', {})).captureId!)
    expect(new Set(ids).size).toBe(129)
  } finally {
    for (const id of ids) await f.prefs.abandon(id)
    await f.close()
  }
})

it('does not await an unrelated stale unknown or scan all captured operations', async () => {
  const f = await fixture()
  let staleId = '', otherId = ''
  try {
    const stale = await f.prefs.prepare('turn/start', { threadId: 'stale' })
    staleId = stale.captureId!
    expect(await f.prefs.pinQueueDispatch(staleId)).toBe(true)
    await f.prefs.unpinQueueDispatch(staleId)
    ;(f.prefs as any).captures.get(staleId).createdAt -= 121_000
    const uncertain = vi.spyOn(f.prefs, 'uncertain').mockImplementation(async () => {
      throw Error('must not inspect unrelated')
    })
    const captures = (f.prefs as any).captures
    captures[Symbol.iterator] = () => {
      throw Error('must not scan all captures')
    }
    const journal = (f.prefs as any).dispatchJournal, originalEntries = journal.entries.bind(journal)
    const entries = vi.spyOn(journal, 'entries').mockImplementation(async (threadId?: string) => {
      if (!threadId) throw Error('must not read all historical intents')
      if (threadId === 'stale') return await new Promise(() => {})
      return await originalEntries(threadId)
    })
    const next = await f.prefs.prepare('turn/start', { threadId: 'other' })
    otherId = next.captureId!
    expect(uncertain).not.toHaveBeenCalled()
    expect(await f.prefs.pinQueueDispatch(otherId)).toBe(true)
    await f.prefs.abandon(otherId)
    otherId = ''
    expect(f.prefs.read('local', 'stale')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    entries.mockRestore()
    uncertain.mockRestore()
    await f.prefs.abandon(staleId)
    staleId = ''
  } finally {
    vi.restoreAllMocks()
    if (otherId) await f.prefs.abandon(otherId)
    if (staleId) await f.prefs.abandon(staleId)
    await f.close()
  }
})

it('does not evict a stale capture while its pin is still in flight', async () => {
  const f = await fixture()
  const journal = (f.prefs as any).dispatchJournal, original = journal.register.bind(journal)
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let firstId = '', secondId = ''
  try {
    const first = await f.prefs.prepare('turn/start', { threadId: 'same' })
    firstId = first.captureId!
    ;(f.prefs as any).captures.get(firstId).createdAt -= 121_000
    journal.register = async (...args: unknown[]) => {
      entered.resolve()
      await release.promise
      return await original(...args)
    }
    const pin = f.prefs.pinQueueDispatch(firstId)
    await entered.promise
    const next = await f.prefs.prepare('turn/start', { threadId: 'same' })
    secondId = next.captureId!
    expect((f.prefs as any).captures.has(firstId)).toBe(true)
    release.resolve()
    expect(await pin).toBe(true)
    await f.prefs.abandon(firstId)
    firstId = ''
    await f.prefs.abandon(secondId)
    secondId = ''
  } finally {
    release.resolve()
    if (firstId) await f.prefs.abandon(firstId)
    if (secondId) await f.prefs.abandon(secondId)
    await f.close()
  }
})
