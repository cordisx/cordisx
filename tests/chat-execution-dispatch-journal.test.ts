import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionDispatchJournal } from '../packages/cli/src/launcher/chat-execution-dispatch-journal.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'

it('preserves only the unassociated creation when its result is unknown', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-creation-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  const journal = new ChatExecutionDispatchJournal(file)
  try {
    const creation = await preferences.prepare('thread/start', { model: 'synthetic' })
    expect(await preferences.pinQueueDispatch(creation.captureId!)).toBe(true)
    expect(await journal.unresolvedCreations()).toEqual([{ captureId: creation.captureId, status: 'pending' }])
    await preferences.unpinQueueDispatch(creation.captureId!)
    await preferences.uncertain(creation.captureId!)
    expect(await journal.unresolvedCreations()).toEqual([{ captureId: creation.captureId, status: 'unknown' }])
    expect(preferences.read('local', 'unrelated')).toBeUndefined()
    const next = await preferences.prepare('thread/start', { model: 'synthetic' })
    expect(await preferences.pinQueueDispatch(next.captureId!)).toBe(true)
    await preferences.abandon(next.captureId!)
    const text = await readFile(`${file}.dispatch-intents/creation-${creation.captureId}.intent`, 'utf8')
    expect(text).not.toContain('synthetic')
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(
      ['captureId', 'ownerPid', 'ownerStart', 'schema', 'state'].sort(),
    )
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['abandon', 'rejected', 'accepted', 'missing-id'] as const)(
  'settles a creation only with a definite result: %s',
  async outcome => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-creation-result-'))
    const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
    await ensureHomeConfig(configPath)
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    const journal = new ChatExecutionDispatchJournal(file)
    try {
      const capture = await preferences.prepare('thread/start', { model: 'synthetic' })
      expect(await preferences.pinQueueDispatch(capture.captureId!)).toBe(true)
      if (outcome === 'abandon') await preferences.abandon(capture.captureId!)
      else {await preferences.complete(
          capture.captureId!,
          outcome !== 'rejected',
          outcome === 'accepted'
            ? { thread: { id: 'new-thread' } }
            : {},
        )}
      const entries = await journal.unresolvedCreations()
      expect(entries).toEqual(outcome === 'missing-id' ? [{ captureId: capture.captureId, status: 'unknown' }] : [])
      if (outcome === 'accepted') expect(preferences.read('local', 'new-thread')).toBeDefined()
    } finally {
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('retains dead, unidentifiable, and corrupt creation intents without affecting other threads', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-creation-owner-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const directory = `${file}.dispatch-intents`
  await mkdir(directory, { mode: 0o700 })
  await writeFile(
    path.join(directory, 'creation-dead.intent'),
    JSON.stringify({
      schema: 'cordisx.chat-execution-creation/v1',
      captureId: 'dead',
      ownerPid: process.pid,
      ownerStart: 'Sat Jan  1 00:00:00 2000',
      state: 'pending',
    }),
    { mode: 0o600 },
  )
  await writeFile(path.join(directory, 'creation-corrupt.intent'), '{', { mode: 0o600 })
  await writeFile(
    path.join(directory, 'creation-no-identity.intent'),
    JSON.stringify({
      schema: 'cordisx.chat-execution-creation/v1',
      captureId: 'no-identity',
      ownerPid: process.pid,
      state: 'pending',
    }),
    { mode: 0o600 },
  )
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    expect(
      (await new ChatExecutionDispatchJournal(file).unresolvedCreations()).sort((a, b) =>
        a.captureId.localeCompare(b.captureId)
      ),
    ).toEqual([
      { captureId: 'corrupt', status: 'unknown' },
      { captureId: 'dead', status: 'unknown' },
      { captureId: 'no-identity', status: 'unknown' },
    ])
    await expect(preferences.set('local', 'unrelated', { execution: 'read-only' }, 0)).resolves.toMatchObject({
      application: 'saved',
    })
    const next = await preferences.prepare('thread/start', { model: 'synthetic' })
    expect(await preferences.pinQueueDispatch(next.captureId!)).toBe(true)
    await preferences.abandon(next.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('preserves a live owner intent without treating it as a failure', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-live-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const journal = new ChatExecutionDispatchJournal(file)
  await journal.register('synthetic-capture', 'synthetic-thread')
  try {
    const name = `${Buffer.from('synthetic-thread').toString('base64url')}.synthetic-capture.json`
    const intent = JSON.parse(await readFile(`${file}.dispatch-intents/${name}`, 'utf8'))
    expect(Object.keys(intent).sort()).toEqual(['captureId', 'ownerPid', 'ownerStart', 'schema', 'threadId'].sort())
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(preferences.read('local', 'synthetic-thread')).toBeUndefined()
      const saved = await preferences.set('local', 'synthetic-thread', { execution: 'read-only' }, 0)
      expect(saved.application).toBe('saved')
    } finally {
      await preferences.close()
    }
  } finally {
    await journal.remove('synthetic-capture')
    await rm(root, { recursive: true, force: true })
  }
})

it('uses process start identity to recover a dead owner even when its PID is reused', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-reused-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const directory = `${file}.dispatch-intents`
  const name = `${Buffer.from('synthetic-thread').toString('base64url')}.synthetic-capture.json`
  await mkdir(directory, { mode: 0o700 })
  await writeFile(
    path.join(directory, name),
    JSON.stringify({
      schema: 'cordisx.chat-execution-dispatch/v1',
      captureId: 'synthetic-capture',
      threadId: 'synthetic-thread',
      ownerPid: process.pid,
      ownerStart: 'Sat Jan  1 00:00:00 2000',
    }),
    { mode: 0o600 },
  )
  const [preferences, other] = await Promise.all([
    ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' }),
    ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' }),
  ])
  try {
    expect(preferences.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    expect(other.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    process.kill(process.pid, 0)
    await expect(readFile(path.join(directory, name))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await preferences.close()
    await other.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not pin a native write when its durable intent cannot be created', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-broken-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    const capture = await preferences.prepare('turn/start', { threadId: 'synthetic-thread' })
    await writeFile(`${file}.dispatch-intents`, 'synthetic obstruction')
    await expect(preferences.pinQueueDispatch(capture.captureId!)).rejects.toThrow()
    await rm(`${file}.dispatch-intents`)
    expect(await preferences.pinQueueDispatch(capture.captureId!)).toBe(true)
    await preferences.unpinQueueDispatch(capture.captureId!)
    await preferences.abandon(capture.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects only a creation whose durable intent cannot be written', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-broken-creation-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    const capture = await preferences.prepare('thread/start', { model: 'synthetic' })
    await writeFile(`${file}.dispatch-intents`, 'synthetic obstruction')
    await expect(preferences.pinQueueDispatch(capture.captureId!)).rejects.toThrow()
    await rm(`${file}.dispatch-intents`)
    expect(await preferences.pinQueueDispatch(capture.captureId!)).toBe(true)
    await preferences.abandon(capture.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('confines a corrupt write intent to its identifiable thread', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-corrupt-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const directory = `${file}.dispatch-intents`
  await mkdir(directory, { mode: 0o700 })
  const name = `${Buffer.from('affected').toString('base64url')}.synthetic-capture.json`
  await writeFile(path.join(directory, name), 'synthetic malformed intent', { mode: 0o600 })
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    expect(preferences.read('local', 'affected')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    await expect(preferences.set('local', 'affected', { execution: 'read-only' }, 0)).rejects.toThrow()
    await expect(preferences.set('local', 'unrelated', { execution: 'read-only' }, 0)).resolves.toMatchObject({
      application: 'saved',
    })
    expect(await readFile(path.join(directory, name), 'utf8')).toBe('synthetic malformed intent')
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('shows an unverified owner identity as unknown only for its thread', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-unknown-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const directory = `${file}.dispatch-intents`
  await mkdir(directory, { mode: 0o700 })
  const name = `${Buffer.from('affected').toString('base64url')}.synthetic-capture.json`
  await writeFile(
    path.join(directory, name),
    JSON.stringify({
      schema: 'cordisx.chat-execution-dispatch/v1',
      captureId: 'synthetic-capture',
      threadId: 'affected',
      ownerPid: process.pid,
    }),
    { mode: 0o600 },
  )
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    expect(preferences.read('local', 'affected')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    await expect(preferences.set('local', 'affected', { execution: 'read-only' }, 0)).rejects.toThrow()
    await expect(preferences.set('local', 'unrelated', { execution: 'read-only' }, 0)).resolves.toMatchObject({
      application: 'saved',
    })
    expect(await readFile(path.join(directory, name), 'utf8')).toContain('synthetic-capture')
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([true, false])('recovers an unresolved write when its owner closes (still pinned: %s)', async pinned => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-closed-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  let preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    const capture = await preferences.prepare('turn/start', { threadId: 'synthetic-thread' })
    expect(await preferences.pinQueueDispatch(capture.captureId!)).toBe(true)
    if (!pinned) await preferences.unpinQueueDispatch(capture.captureId!)
    await preferences.close()
    preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    expect(preferences.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('retires a stale completed write as unknown without blocking a different thread', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-stale-intent-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    const first = await preferences.prepare('turn/start', { threadId: 'first' })
    expect(await preferences.pinQueueDispatch(first.captureId!)).toBe(true)
    await preferences.unpinQueueDispatch(first.captureId!)
    ;(preferences as any).captures.get(first.captureId).createdAt -= 121_000
    const next = await preferences.prepare('turn/start', { threadId: 'second' })
    expect(next.captureId).toBeTypeOf('string')
    expect(preferences.read('local', 'first')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    await preferences.abandon(next.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('admits a new thread after the capture limit consists of stale settled writes', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-many-intents-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    const captures: string[] = []
    for (let index = 0; index < 128; index++) {
      const capture = await preferences.prepare('turn/start', { threadId: `synthetic-${index}` })
      captures.push(capture.captureId!)
      expect(await preferences.pinQueueDispatch(capture.captureId!)).toBe(true)
      await preferences.unpinQueueDispatch(capture.captureId!)
    }
    for (const id of captures) (preferences as any).captures.get(id).createdAt -= 121_000
    const next = await preferences.prepare('turn/start', { threadId: 'unrelated' })
    expect(next.captureId).toBeTypeOf('string')
    expect(preferences.read('local', 'synthetic-0')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
    await preferences.abandon(next.captureId!)
  } finally {
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
