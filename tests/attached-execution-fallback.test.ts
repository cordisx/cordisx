import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { createAttachedExecutionControl } from '../packages/cli/src/cli/attached-execution-control.js'
import { attachedExecutionWithoutOwner } from '../packages/cli/src/cli/attached-execution-fallback.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { ChatExecutionDispatchJournal } from '../packages/cli/src/launcher/chat-execution-dispatch-journal.js'
import { nativeExecutionControl } from '../packages/cli/src/launcher/native-execution-control.js'
import { lockChatExecutionThread } from '../packages/cli/src/launcher/chat-execution-store-lock.js'
import { fork } from 'node:child_process'
import { once } from 'node:events'

it.each(['uncertain', 'missing-id', 'abandon', 'accepted'] as const)(
  'keeps fallback creation scoped on %s',
  async outcome => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-fallback-creation-'))
    await ensureHomeConfig(path.join(homeDir, 'config.json'))
    const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
    const journal = new ChatExecutionDispatchJournal(file)
    const control = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => undefined })
    try {
      const capture = await control({ type: 'execution-prepare', method: 'thread/start', params: {} }) as {
        captureId: string
      }
      expect(await control({ type: 'execution-queue-pin', captureId: capture.captureId })).toBe(true)
      if (outcome === 'uncertain' || outcome === 'abandon') {
        await control({ type: `execution-${outcome}`, captureId: capture.captureId })
      } else {
        await control({
          type: 'execution-complete',
          captureId: capture.captureId,
          accepted: true,
          result: outcome === 'accepted' ? { thread: { id: 'synthetic-thread' } } : {},
        })
      }
      expect(await journal.unresolvedCreations()).toEqual(
        outcome === 'uncertain' || outcome === 'missing-id'
          ? [{ captureId: capture.captureId, status: 'unknown' }]
          : [],
      )
    } finally {
      await control.close()
      await rm(homeDir, { recursive: true, force: true })
    }
  },
)

it('records an unknown fallback write without a running owner', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-fallback-uncertain-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const control = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => undefined })
  try {
    const prepared = await control({
      type: 'execution-prepare',
      method: 'turn/start',
      params: { threadId: 'synthetic-thread' },
    }) as { captureId: string }
    expect(await control({ type: 'execution-queue-pin', captureId: prepared.captureId })).toBe(true)
    await control({ type: 'execution-queue-unpin', captureId: prepared.captureId })
    await control({ type: 'execution-uncertain', captureId: prepared.captureId })
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(preferences.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      expect(preferences.read('local', 'unrelated')).toBeUndefined()
    } finally {
      await preferences.close()
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('recovers a fallback write intent when the App owner process crashes', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-fallback-crash-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const child = fork(path.resolve('tests/fixtures/attached-execution-fallback-owner.ts'), [homeDir], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const exited = once(child, 'exit')
  try {
    expect((await once(child, 'message'))[0]).toEqual({ ready: true })
    child.kill('SIGKILL')
    await exited
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(preferences.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      expect(preferences.read('local', 'unrelated')).toBeUndefined()
    } finally {
      await preferences.close()
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('retires fallback captures correctly when an owner closes in a live process', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-fallback-close-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const control = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => undefined })
  try {
    const written = await control({
      type: 'execution-prepare',
      method: 'turn/start',
      params: { threadId: 'written' },
    }) as { captureId: string }
    expect(await control({ type: 'execution-queue-pin', captureId: written.captureId })).toBe(true)
    await control({ type: 'execution-queue-unpin', captureId: written.captureId })
    await control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'prepared-only' } })
    await control.close()
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    try {
      expect(preferences.read('local', 'written')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      expect(preferences.read('local', 'prepared-only')).toBeUndefined()
    } finally {
      await preferences.close()
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('keeps native execution when no setting is pending, but never drops a saved pending choice', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-fallback-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const input = { homeDir, profileId: 'default' }
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  const turn = { type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }
  try {
    await expect(attachedExecutionWithoutOwner(input, turn)).resolves.toEqual({ fields: {} })
    await preferences.set('local', 'fixture', { execution: 'inherit' }, 0)
    await expect(attachedExecutionWithoutOwner(input, turn)).resolves.toEqual({ fields: {} })
    await preferences.set('local', 'fixture', { execution: 'read-only' }, 1)
    await expect(attachedExecutionWithoutOwner(input, turn)).rejects.toThrow('EXECUTION_OWNER_UNAVAILABLE')
    await expect(attachedExecutionWithoutOwner(input, { type: 'execution-complete' })).rejects.toThrow(
      'EXECUTION_OWNER_RESULT_UNKNOWN',
    )
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('forces a new-thread capture to be reprepared if its owner reconnects before the write', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-create-reconnect-'))
  await ensureHomeConfig(path.join(homeDir, 'config.json'))
  let connected = false
  const owner = { nativeExecution: async () => ({ fields: {} }) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    const prepared = await control({ type: 'execution-prepare', method: 'thread/start', params: {} }) as {
      captureId: string
    }
    expect(prepared.captureId).toMatch(/^fallback-/)
    connected = true
    await expect(control({ type: 'execution-queue-pin', captureId: prepared.captureId })).resolves.toBe(false)
    await control({ type: 'execution-abandon', captureId: prepared.captureId })
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('marks an offline native observation unknown without injecting an old applied setting on reconnect', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-observed-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  await preferences.set('local', 'fixture', { execution: 'full-access', approval: 'never' }, 0)
  const old = await preferences.prepare('turn/start', { threadId: 'fixture' })
  await preferences.complete(old.captureId!, true, { turn: { id: 'old' } })
  await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
  let connected = false
  const owner = { nativeExecution: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    await control({
      type: 'execution-observed',
      threadId: 'fixture',
      settings: { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'never' },
    })
    connected = true
    const prepared = await control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } })
    expect(prepared).toMatchObject({ fields: {} })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      application: 'unknown',
      nativeObservationUnknown: true,
      code: 'NATIVE_OBSERVATION_UNCONFIRMED',
    })
    expect(preferences.read('local', 'fixture')?.effective).not.toHaveProperty('sandbox')
    await preferences.observe('fixture', { sandboxPolicy: { type: 'readOnly' } })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      application: 'unknown',
      nativeObservationFields: ['approvalPolicy'],
    })
    await preferences.observe('fixture', { approvalPolicy: 'never' })
    expect(preferences.read('local', 'fixture')?.nativeObservationUnknown).toBeUndefined()
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('does not let an older offline observation replace a newer applied owner setting after reconnection', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-order-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  let connected = false
  const owner = { nativeExecution: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    await preferences.set('local', 'fixture', { execution: 'full-access' }, 0)
    await control({
      type: 'execution-observed',
      threadId: 'fixture',
      settings: { sandboxPolicy: { type: 'dangerFullAccess' } },
    })
    await preferences.set('local', 'fixture', { execution: 'read-only' }, 1)
    const newer = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(newer.captureId!, true, { turn: { id: 'newer' } })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'readOnly' } })
    expect(preferences.read('local', 'fixture')?.application).toBe('applied')
    connected = true
    await control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } })
    expect(preferences.read('local', 'fixture')?.effective?.sandbox).toMatchObject({ type: 'readOnly' })
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('does not silently apply an unorderable saved permission change over an offline native change', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-owner-conflict-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  let connected = false
  const owner = { nativeExecution: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    await preferences.set('local', 'fixture', { execution: 'read-only' }, 0)
    const old = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(old.captureId!, true, { turn: { id: 'old' } })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'readOnly' } })
    await preferences.set('local', 'fixture', { execution: 'full-access' }, 1)
    await control({
      type: 'execution-observed',
      threadId: 'fixture',
      settings: { sandboxPolicy: { type: 'readOnly' } },
    })
    connected = true
    await expect(control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }))
      .resolves.toEqual({ executionError: 'EXECUTION_STATE_UNCONFIRMED' })
    expect(preferences.read('local', 'fixture')).toMatchObject({ revision: 2, application: 'saved' })
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('finishes an earlier offline observation before preparing the same thread after reconnection', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-observe-order-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  await preferences.set('local', 'fixture', { execution: 'full-access' }, 0)
  const old = await preferences.prepare('turn/start', { threadId: 'fixture' })
  await preferences.complete(old.captureId!, true, { turn: { id: 'old' } })
  await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' } })
  let connected = false
  const owner = { nativeExecution: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  const unlock = await lockChatExecutionThread(file, 'local', 'fixture')
  let released = false
  try {
    const observation = control({
      type: 'execution-observed',
      threadId: 'fixture',
      settings: { sandboxPolicy: { type: 'readOnly' } },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    connected = true
    let prepared = false
    const send = control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } })
      .then(value => {
        prepared = true
        return value
      })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(prepared).toBe(false)
    await unlock()
    released = true
    await observation
    expect(await send).toMatchObject({ fields: {} })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      application: 'unknown',
      nativeObservationUnknown: true,
    })
  } finally {
    if (!released) await unlock()
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('does not replay a delayed offline observation over a newer applied owner setting', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-observe-late-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  let connected = false
  const owner = { nativeExecution: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    await preferences.set('local', 'fixture', { execution: 'read-only' }, 0)
    const current = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.complete(current.captureId!, true, { turn: { id: 'current' } })
    await preferences.observe('fixture', { sandboxPolicy: { type: 'readOnly' } })
    expect(preferences.read('local', 'fixture')?.application).toBe('applied')
    await control({
      type: 'execution-observed',
      threadId: 'fixture',
      settings: { sandboxPolicy: { type: 'dangerFullAccess' } },
    })
    connected = true
    const prepared = await control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } })
    expect(prepared).toMatchObject({ fields: {} })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      application: 'unknown',
      override: { execution: 'read-only' },
    })
    expect(preferences.read('local', 'fixture')?.effective).not.toHaveProperty('sandbox')
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('applies an independent saved approval choice when only the native sandbox is unconfirmed', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-observe-independent-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  let connected = false
  const owner = { nativeExecution: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    await preferences.set('local', 'fixture', { approval: 'never' }, 0)
    await control({
      type: 'execution-observed',
      threadId: 'fixture',
      settings: { sandboxPolicy: { type: 'readOnly' } },
    })
    connected = true
    const prepared = await control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } })
    expect(prepared).toMatchObject({ fields: { approvalPolicy: 'never' } })
    expect((prepared as any).fields).not.toHaveProperty('sandboxPolicy')
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('does not present a stale model or workspace as confirmed after an offline native change', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-observe-model-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    await preferences.recordModelSelection('fixture', { providerId: 'old', model: 'old-model' })
    await preferences.observe('fixture', { model: 'old-model', modelProvider: 'old', cwd: '/synthetic-old' })
    const control = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => undefined })
    await control({
      type: 'execution-observed',
      threadId: 'fixture',
      settings: { model: 'new-model', cwd: '/synthetic-new' },
    })
    await preferences.refresh()
    expect(preferences.read('local', 'fixture')).toMatchObject({
      modelSelection: { status: 'unknown' },
      nativeObservationUnknown: true,
    })
    expect(preferences.read('local', 'fixture')?.effective).not.toHaveProperty('model')
    expect(preferences.read('local', 'fixture')?.effective).not.toHaveProperty('cwd')
    await preferences.observe('fixture', { model: 'new-model', modelProvider: 'new' })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      nativeObservationUnknown: true,
      nativeObservationFields: ['cwd'],
    })
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('automatically retries a failed offline invalidation before the next send is prepared', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-observe-retry-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  await preferences.set('local', 'fixture', { execution: 'full-access' }, 0)
  const old = await preferences.prepare('turn/start', { threadId: 'fixture' })
  await preferences.complete(old.captureId!, true, { turn: { id: 'old' } })
  await preferences.observe('fixture', { sandboxPolicy: { type: 'dangerFullAccess' } })
  let connected = false
  const owner = { nativeExecution: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    await rename(file, `${file}.synthetic-backup`)
    await writeFile(file, 'invalid synthetic JSON')
    await expect(
      control({ type: 'execution-observed', threadId: 'fixture', settings: { sandboxPolicy: { type: 'readOnly' } } }),
    )
      .rejects.toThrow()
    await expect(
      control({ type: 'execution-observed', threadId: 'fixture', settings: { approvalPolicy: 'on-request' } }),
    )
      .rejects.toThrow()
    await rename(`${file}.synthetic-backup`, file)
    connected = true
    expect(await control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }))
      .toMatchObject({ fields: {} })
    expect(preferences.read('local', 'fixture')).toMatchObject({
      application: 'unknown',
      nativeObservationUnknown: true,
    })
    expect(preferences.read('local', 'fixture')?.nativeObservationFields).toEqual(['sandbox', 'approvalPolicy'])
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('fences an offline resume and rechecks the owner before the native write', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-resume-reconnect-'))
  await ensureHomeConfig(path.join(homeDir, 'config.json'))
  let connected = false
  const owner = { nativeExecution: async () => ({ fields: {} }) }
  const control = createAttachedExecutionControl({
    homeDir,
    profileId: 'default',
    owner: () => connected ? owner : undefined,
  })
  try {
    const prepared = await control({
      type: 'execution-prepare',
      method: 'thread/resume',
      params: { threadId: 'fixture' },
    }) as {
      captureId: string
    }
    expect(prepared.captureId).toMatch(/^fallback-/)
    connected = true
    await expect(control({ type: 'execution-queue-pin', captureId: prepared.captureId })).resolves.toBe(false)
    await control({ type: 'execution-abandon', captureId: prepared.captureId })
    connected = false
    const offline = await control({
      type: 'execution-prepare',
      method: 'thread/resume',
      params: { threadId: 'fixture' },
    }) as {
      captureId: string
    }
    await expect(control({ type: 'execution-queue-pin', captureId: offline.captureId })).resolves.toBe(true)
    await control({ type: 'execution-queue-unpin', captureId: offline.captureId })
    await control({ type: 'execution-abandon', captureId: offline.captureId })
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('does not block fallback resume or turn when only NATIVE_EFFECT_UNCERTAIN is persisted without pending settings', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-fallback-unbrick-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  try {
    const first = await preferences.prepare('turn/start', { threadId: 'fixture' })
    await preferences.uncertain(first.captureId!)
    expect(preferences.read('local', 'fixture')).toMatchObject({
      application: 'unknown',
      code: 'NATIVE_EFFECT_UNCERTAIN',
    })
    await expect(
      attachedExecutionWithoutOwner(
        { homeDir, profileId: 'default' },
        { type: 'execution-prepare', method: 'thread/resume', params: { threadId: 'fixture' } },
      ),
    ).resolves.toEqual({ fields: {} })
    await expect(
      attachedExecutionWithoutOwner(
        { homeDir, profileId: 'default' },
        { type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } },
      ),
    ).resolves.toEqual({ fields: {} })
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('fails open on execution-prepare and execution-observed across transient owner unavailability and restarts', async () => {
  const homeDir = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-exec-fail-open-'))
  const configPath = path.join(homeDir, 'config.json')
  await ensureHomeConfig(configPath)
  const file = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'chat-execution.json')
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  await preferences.set('local', 'fixture', { execution: 'read-only', approval: 'on-request' }, 0)
  try {
    for (
      const message of [
        'adapter-owner-unavailable',
        'EXECUTION_OWNER_UNAVAILABLE',
        'EXECUTION_OWNER_RESULT_UNKNOWN',
        'synthetic socket disconnect',
      ]
    ) {
      const owner = {
        nativeExecution: async () => {
          throw new Error(message)
        },
      }
      const control = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => owner })
      await expect(
        control({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }),
      ).resolves.toEqual({ fields: {} })
      await expect(
        control({
          type: 'execution-observed',
          threadId: 'fixture',
          settings: { sandboxPolicy: { type: 'dangerFullAccess' } },
        }),
      ).resolves.toBeUndefined()
    }
    // Owner disappears mid-call during service restart: still fails open.
    let currentOwner: { nativeExecution(value: Record<string, unknown>): Promise<unknown> } | undefined
    const swappingOwner = {
      nativeExecution: async () => {
        currentOwner = undefined
        return { fields: { approvalPolicy: 'never' }, captureId: 'stale-capture' }
      },
    }
    currentOwner = swappingOwner
    const swapControl = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => currentOwner })
    await expect(
      swapControl({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }),
    ).resolves.toEqual({ fields: {} })
    // Owner completely absent (service restarting) even with a saved pending override: still fails open.
    const offlineControl = createAttachedExecutionControl({ homeDir, profileId: 'default', owner: () => undefined })
    await expect(
      offlineControl({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }),
    ).resolves.toEqual({ fields: {} })
    // Explicit policy conflict remains preserved.
    const conflictControl = createAttachedExecutionControl({
      homeDir,
      profileId: 'default',
      owner: () => ({
        nativeExecution: async () => {
          throw new Error('EXECUTION_STATE_UNCONFIRMED')
        },
      }),
    })
    await expect(
      conflictControl({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'fixture' } }),
    ).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
  } finally {
    await preferences.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})
