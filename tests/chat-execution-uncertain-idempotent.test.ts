import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { nativeExecutionControl } from '../packages/cli/src/launcher/native-execution-control.js'

async function fixture(method = 'turn/start') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-uncertain-idempotent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const prefs = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  const capture = await prefs.prepare(method, method === 'thread/start' ? {} : { threadId: 'synthetic-thread' })
  expect(await prefs.pinQueueDispatch(capture.captureId!)).toBe(true)
  await prefs.unpinQueueDispatch(capture.captureId!)
  return {
    root,
    file,
    configPath,
    prefs,
    id: capture.captureId!,
    async close() {
      await prefs.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

it('retains capture and intent after a failed unknown-state write and retries safely', async () => {
  const f = await fixture()
  const original = (f.prefs as any).mutate.bind(f.prefs)
  let fail = true
  ;(f.prefs as any).mutate = async (...args: unknown[]) => {
    if (fail) {
      fail = false
      throw new Error('synthetic store failure')
    }
    return await original(...args)
  }
  try {
    await expect(f.prefs.uncertain(f.id)).rejects.toThrow('synthetic store failure')
    expect((f.prefs as any).captures.has(f.id)).toBe(true)
    expect((f.prefs as any).dispatchJournal.owns(f.id)).toBe(true)
    await expect(f.prefs.abandon(f.id)).rejects.toThrow('EXECUTION_CAPTURE_BUSY')
    await expect(f.prefs.complete(f.id, true, { turn: { id: 'synthetic-turn' } })).rejects.toThrow(
      'EXECUTION_CAPTURE_BUSY',
    )
    expect(f.prefs.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    await expect(f.prefs.set('local', 'synthetic-thread', { execution: 'read-only' }, 0)).rejects.toThrow(
      'EXECUTION_OWNER_UNAVAILABLE',
    )
    const next = await f.prefs.prepare('turn/start', { threadId: 'synthetic-thread' })
    expect(await f.prefs.pinQueueDispatch(next.captureId!)).toBe(false)
    await f.prefs.abandon(next.captureId!)
    await f.prefs.set('local', 'unrelated', { execution: 'read-only' }, 0)
    await f.prefs.uncertain(f.id)
    expect(f.prefs.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    expect((f.prefs as any).dispatchJournal.owns(f.id)).toBe(false)
  } finally {
    await f.close()
  }
})

it('retries after state was written but its fsync failed, without dropping the intent', async () => {
  const f = await fixture()
  const original = (f.prefs as any).mutate.bind(f.prefs)
  let fail = true
  ;(f.prefs as any).mutate = async (...args: unknown[]) => {
    const result = await original(...args)
    if (fail) {
      fail = false
      await rename(f.file, `${f.file}.held`)
    }
    return result
  }
  try {
    await expect(f.prefs.uncertain(f.id)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((f.prefs as any).captures.has(f.id)).toBe(true)
    expect((f.prefs as any).dispatchJournal.owns(f.id)).toBe(true)
    await rename(`${f.file}.held`, f.file)
    await f.prefs.uncertain(f.id)
    expect(f.prefs.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    expect((f.prefs as any).dispatchJournal.owns(f.id)).toBe(false)
  } finally {
    await f.close()
  }
})

it('accepts a repeated uncertain RPC after its successful response is lost', async () => {
  const f = await fixture()
  try {
    const message = { type: 'execution-uncertain', captureId: f.id }
    await nativeExecutionControl(message, f.prefs) // The caller loses this successful response.
    await nativeExecutionControl(message, f.prefs)
    expect(f.prefs.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    expect((f.prefs as any).dispatchJournal.owns(f.id)).toBe(false)
  } finally {
    await f.close()
  }
})

it('retains the capture if persisting a completed response fails, then records unknown', async () => {
  const f = await fixture()
  const original = (f.prefs as any).mutate.bind(f.prefs)
  let fail = true
  ;(f.prefs as any).mutate = async (...args: unknown[]) => {
    if (fail) {
      fail = false
      throw new Error('synthetic completion failure')
    }
    return await original(...args)
  }
  try {
    await expect(f.prefs.complete(f.id, true, { turn: { id: 'synthetic-turn' } })).rejects.toThrow(
      'synthetic completion failure',
    )
    expect((f.prefs as any).captures.has(f.id)).toBe(true)
    await f.prefs.uncertain(f.id)
    expect(f.prefs.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
  } finally {
    await f.close()
  }
})

it('holds only the affected thread while retrying the unknown-state write', async () => {
  const f = await fixture()
  const original = (f.prefs as any).mutate.bind(f.prefs)
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let hold = true
  ;(f.prefs as any).mutate = async (...args: unknown[]) => {
    if (hold) {
      hold = false
      started.resolve()
      await release.promise
    }
    return await original(...args)
  }
  try {
    const pending = f.prefs.uncertain(f.id)
    await started.promise
    let finished = false
    const same = f.prefs.set('local', 'synthetic-thread', { execution: 'read-only' }, 0)
      .catch(() => undefined).then(() => {
        finished = true
      })
    await f.prefs.set('local', 'unrelated', { execution: 'read-only' }, 0)
    expect(finished).toBe(false)
    release.resolve()
    await pending
    await same
    expect(f.prefs.read('local', 'synthetic-thread')).toMatchObject({
      revision: 1,
      application: 'saved',
      override: { execution: 'read-only' },
    })
  } finally {
    release.resolve()
    await f.close()
  }
})

it('never deletes an owned journal when an inconsistent capture is missing', async () => {
  const f = await fixture()
  try {
    ;(f.prefs as any).captures.delete(f.id)
    await expect(f.prefs.uncertain(f.id)).rejects.toThrow('EXECUTION_CAPTURE_UNAVAILABLE')
    expect((f.prefs as any).dispatchJournal.owns(f.id)).toBe(true)
  } finally {
    await f.close()
  }
})

it('retains an unassociated creation intent across failed persistence and repeated unknown RPCs', async () => {
  const f = await fixture('thread/start')
  const journal = (f.prefs as any).dispatchJournal
  const original = journal.uncertainCreation.bind(journal)
  let fail = true
  journal.uncertainCreation = async (id: string) => {
    if (fail) {
      fail = false
      throw new Error('synthetic fsync failure')
    }
    await original(id)
  }
  try {
    await expect(f.prefs.uncertain(f.id)).rejects.toThrow('synthetic fsync failure')
    expect((f.prefs as any).captures.has(f.id)).toBe(true)
    await expect(f.prefs.abandon(f.id)).rejects.toThrow('EXECUTION_CAPTURE_BUSY')
    await f.prefs.uncertain(f.id)
    await f.prefs.uncertain(f.id)
    expect(await journal.unresolvedCreations()).toEqual([{ captureId: f.id, status: 'unknown' }])
  } finally {
    await f.close()
  }
})

it('does not let a failed creation completion erase its unknown result on a later abandon', async () => {
  const f = await fixture('thread/start')
  const original = (f.prefs as any).mutate.bind(f.prefs)
  let fail = true
  ;(f.prefs as any).mutate = async (...args: unknown[]) => {
    const result = await original(...args)
    if (fail) {
      fail = false
      await rename(f.file, `${f.file}.held`)
    }
    return result
  }
  try {
    await expect(f.prefs.complete(f.id, true, { thread: { id: 'synthetic-created' } })).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(f.prefs.abandon(f.id)).rejects.toThrow('EXECUTION_CAPTURE_BUSY')
    await rename(`${f.file}.held`, f.file)
    await f.prefs.uncertain(f.id)
    expect(await (f.prefs as any).dispatchJournal.unresolvedCreations()).toEqual([{
      captureId: f.id,
      status: 'unknown',
    }])
  } finally {
    await f.close()
  }
})

it('recovers the durable intent when its owner process identity is gone', async () => {
  const f = await fixture()
  const name = `${Buffer.from('synthetic-thread').toString('base64url')}.${f.id}.json`
  const intentFile = `${f.file}.dispatch-intents/${name}`
  const intent = JSON.parse(await readFile(intentFile, 'utf8'))
  intent.ownerStart = 'Sat Jan  1 00:00:00 2000'
  await writeFile(intentFile, JSON.stringify(intent))
  try {
    const recovered = await ChatExecutionPreferences.open({
      file: f.file,
      configPath: f.configPath,
      appId: 'codex',
      profileId: 'default',
    })
    try {
      expect(recovered.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      await recovered.uncertain(f.id)
      expect(recovered.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    } finally {
      await recovered.close()
    }
  } finally {
    ;(f.prefs as any).captures.delete(f.id)
    await f.close()
  }
})

it('recovers an unknown write after the owner dies following a persistence failure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-uncertain-killed-owner-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const child = fork(path.resolve('tests/fixtures/execution-uncertain-fault-owner.ts'), [root], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  try {
    expect((await once(child, 'message'))[0]).toEqual({ failed: true })
    child.kill('SIGKILL')
    await once(child, 'exit')
    const recovered = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(recovered.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      await expect(recovered.set('local', 'unrelated', { execution: 'read-only' }, 0)).resolves.toMatchObject({
        application: 'saved',
      })
    } finally {
      await recovered.close()
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await once(child, 'exit')
    }
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
