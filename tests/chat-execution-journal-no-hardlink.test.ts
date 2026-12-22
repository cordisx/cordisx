import { constants } from 'node:fs'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionDispatchJournal } from '../packages/cli/src/launcher/chat-execution-dispatch-journal.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'

const hooks = vi.hoisted(() => ({
  error: '',
  pause: false,
  failWrite: false,
  failDirectorySync: false,
  started: undefined as undefined | (() => void),
  wait: undefined as undefined | Promise<void>,
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async link(source: string, target: string) {
      if (hooks.error) throw Object.assign(new Error('synthetic link error'), { code: hooks.error })
      return await actual.link(source, target)
    },
    async open(name: string, flags: string | number, mode?: number) {
      const handle = await actual.open(name, flags, mode)
      const isExclusiveCreate = flags === 'wx'
        || (typeof flags === 'number'
          && (flags & (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL))
            === (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL))
      if (hooks.failDirectorySync && flags === 'r' && name.endsWith('.dispatch-intents')) {
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'sync') {
              return async () => {
                throw Object.assign(new Error('synthetic sync failure'), { code: 'EINVAL' })
              }
            }
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      if (
        !hooks.pause && !hooks.failWrite || !isExclusiveCreate || name.includes('.pending-')
        || !name.includes('.dispatch-intents/')
      ) return handle
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'writeFile') {
            return async (input: string | Uint8Array) => {
              const bytes = Buffer.from(input), middle = Math.max(1, Math.floor(bytes.length / 2))
              await target.write(bytes, 0, middle, 0)
              hooks.started?.()
              if (hooks.failWrite) throw Object.assign(new Error('synthetic write failure'), { code: 'ENOSPC' })
              await hooks.wait
              await target.write(bytes, middle, bytes.length - middle, middle)
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})
afterEach(() => {
  hooks.error = ''
  hooks.pause = false
  hooks.failWrite = false
  hooks.failDirectorySync = false
  hooks.started = undefined
  hooks.wait = undefined
  vi.restoreAllMocks()
})

it.each(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])('falls back to exclusive creation only for %s', async code => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-no-link-'))
  const file = path.join(root, 'execution.json'), journal = new ChatExecutionDispatchJournal(file)
  hooks.error = code
  try {
    await journal.register('synthetic-thread-op', 'synthetic-thread')
    await journal.registerCreation('synthetic-creation-op')
    const threadFile = `${file}.dispatch-intents/${
      Buffer.from('synthetic-thread').toString('base64url')
    }.synthetic-thread-op.json`
    expect((await lstat(threadFile)).mode & 0o777).toBe(0o600)
    expect((await lstat(`${file}.dispatch-intents/creation-synthetic-creation-op.intent`)).mode & 0o777).toBe(0o600)
    expect((await journal.entries()).map(value => value.threadId)).toEqual(['synthetic-thread'])
    expect(await journal.unresolvedCreations()).toEqual([{ captureId: 'synthetic-creation-op', status: 'pending' }])
    await journal.remove('synthetic-thread-op')
    await journal.remove('synthetic-creation-op')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['EPERM', 'EACCES', 'ENOSPC', 'EEXIST', 'EROFS', 'EIO'])(
  'does not reinterpret %s as unsupported hard links',
  async code => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-link-error-'))
    const file = path.join(root, 'execution.json'), journal = new ChatExecutionDispatchJournal(file)
    hooks.error = code
    try {
      await expect(journal.register('synthetic-op', 'synthetic-thread')).rejects.toMatchObject({ code })
      expect(await journal.entries()).toEqual([])
      expect(journal.owns('synthetic-op')).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('rejects dispatch if a fallback directory cannot be synchronized', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-no-link-sync-'))
  const file = path.join(root, 'execution.json'), journal = new ChatExecutionDispatchJournal(file)
  hooks.error = 'ENOTSUP'
  hooks.failDirectorySync = true
  try {
    await expect(journal.register('synthetic', 'affected')).rejects.toMatchObject({ code: 'EINVAL' })
    expect(journal.owns('synthetic')).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('never replaces an existing intent during fallback', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-exclusive-'))
  const file = path.join(root, 'execution.json'), first = new ChatExecutionDispatchJournal(file)
  const second = new ChatExecutionDispatchJournal(file)
  hooks.error = 'ENOTSUP'
  try {
    await first.register('same-id', 'synthetic-thread')
    const name = `${file}.dispatch-intents/${Buffer.from('synthetic-thread').toString('base64url')}.same-id.json`
    const before = await readFile(name, 'utf8')
    await expect(second.register('same-id', 'synthetic-thread')).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(name, 'utf8')).toBe(before)
    await first.remove('same-id')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('allows only one concurrent publisher for the same capture', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-exclusive-race-'))
  const file = path.join(root, 'execution.json')
  const publishers = [new ChatExecutionDispatchJournal(file), new ChatExecutionDispatchJournal(file)]
  hooks.error = 'ENOTSUP'
  try {
    const outcomes = await Promise.allSettled(
      publishers.map(journal => journal.register('same-id', 'synthetic-thread')),
    )
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(outcomes.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'EEXIST' } })
    expect((await publishers[0]!.entries())[0]).toMatchObject({ threadId: 'synthetic-thread' })
    await publishers.find(journal => journal.owns('same-id'))!.remove('same-id')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('preserves a partially written failed intent as unknown only for its thread', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-partial-'))
  const file = path.join(root, 'execution.json'), configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const journal = new ChatExecutionDispatchJournal(file)
  hooks.error = 'ENOTSUP'
  hooks.failWrite = true
  try {
    await expect(journal.register('partial', 'affected')).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(journal.owns('partial')).toBe(false)
    expect((await journal.entries())[0]).toMatchObject({ threadId: 'affected', invalid: true })
    hooks.failWrite = false
    const prefs = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(prefs.read('local', 'affected')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      await expect(prefs.set('local', 'other', { execution: 'read-only' }, 0)).resolves.toMatchObject({
        application: 'saved',
      })
    } finally {
      await prefs.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('retains a partial new-thread intent as unknown without blocking another creation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-partial-creation-'))
  const file = path.join(root, 'execution.json'), journal = new ChatExecutionDispatchJournal(file)
  hooks.error = 'ENOTSUP'
  hooks.failWrite = true
  try {
    await expect(journal.registerCreation('partial')).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(journal.owns('partial')).toBe(false)
    expect(await journal.unresolvedCreations()).toEqual([{ captureId: 'partial', status: 'unknown' }])
    hooks.failWrite = false
    await journal.registerCreation('other')
    await journal.remove('other')
    expect(await journal.unresolvedCreations()).toEqual([{ captureId: 'partial', status: 'unknown' }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rechecks a partial read under the thread lock before classifying it as corrupt', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-publish-race-'))
  const file = path.join(root, 'execution.json'), configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const owner = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  hooks.error = 'ENOTSUP'
  hooks.pause = true
  hooks.started = started.resolve
  hooks.wait = release.promise
  let other: ChatExecutionPreferences | undefined
  try {
    const capture = await owner.prepare('turn/start', { threadId: 'affected' })
    const pin = owner.pinQueueDispatch(capture.captureId!)
    await started.promise
    const journal = new ChatExecutionDispatchJournal(file)
    expect((await journal.entries())[0]).toMatchObject({ invalid: true })
    const scanned = vi.spyOn(ChatExecutionDispatchJournal.prototype, 'entries')
    const loading = ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    await vi.waitFor(() => expect(scanned).toHaveBeenCalled())
    expect((await scanned.mock.results[0]!.value)[0]).toMatchObject({ invalid: true })
    release.resolve()
    expect(await pin).toBe(true)
    await owner.unpinQueueDispatch(capture.captureId!)
    other = await loading
    scanned.mockRestore()
    expect(other.read('local', 'affected')).toBeUndefined()
    await owner.abandon(capture.captureId!)
  } finally {
    release.resolve()
    await other?.close()
    await owner.close()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

it('recovers conservatively after the publisher process dies while writing the final file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-no-link-crash-'))
  const file = path.join(root, 'execution.json'), configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const child = fork(path.resolve('tests/fixtures/execution-journal-partial-crash.ts'), [root], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  try {
    expect((await once(child, 'message'))[0]).toEqual({ partial: true })
    child.kill('SIGKILL')
    await once(child, 'exit')
    const prefs = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(prefs.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      await expect(prefs.set('local', 'other', { execution: 'read-only' }, 0)).resolves.toMatchObject({
        application: 'saved',
      })
    } finally {
      await prefs.close()
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await once(child, 'exit')
    }
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
