import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { CodexChatConfiguration } from '../packages/cli/src/launcher/codex-chat-configuration.js'

test('allows only live revalidation reads while a Channel setting owns the session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-revalidation-'))
  const configPath = path.join(root, 'config.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({
    file: path.join(root, 'execution.json'),
    configPath,
    appId: 'codex',
    profileId: 'default',
  })
  let actual: Record<string, unknown> = {
    id: 'chat',
    modelProvider: 'openai',
    model: 'model',
    status: { type: 'idle' },
    cwd: root,
    serviceTier: null,
    sandbox: { type: 'dangerFullAccess' },
  }
  let holdRead = false, signalRead!: () => void, releaseRead!: () => void, signalReturned!: () => void
  const readStarted = new Promise<void>(resolve => signalRead = resolve)
  const readGate = new Promise<void>(resolve => releaseRead = resolve)
  const callbackReturned = new Promise<void>(resolve => signalReturned = resolve)
  const service = await CodexChatConfiguration.open({
    preferences,
    file: path.join(root, 'configuration.json'),
    catalog: async () => [{
      providerId: 'openai',
      pluginId: 'codex',
      models: [{ id: 'model', label: 'Model', aliases: [], supportsFastMode: true }],
    }],
    request: async (method, params) => {
      if (method === 'thread/read') {
        if (holdRead) {
          holdRead = false
          signalRead()
          await readGate
        }
        return { thread: { ...actual } }
      }
      if (method === 'thread/settings/update') {
        actual = { ...actual, ...params }
        await preferences.observe('chat', actual)
        return {}
      }
      throw new Error('unexpected request')
    },
  })
  let proceed!: () => void, reached!: () => void, triggerLate!: () => void, releaseSecond: (() => void) | undefined
  let lateRead!: Promise<unknown>, detachedRead!: Promise<unknown>, first = true
  const paused = new Promise<void>(resolve => reached = resolve)
  const gate = new Promise<void>(resolve => proceed = resolve)
  try {
    const setting = service.applyChannel(
      'fast-set',
      { sessionId: 'chat', fast: true, expectedRevision: 0 },
      async () => {
        expect(await service.call('project', { sessionId: 'chat' })).toMatchObject({ status: 'ok' })
        expect(await service.call('fast-set', { sessionId: 'chat', fast: false, expectedRevision: 0 }))
          .toMatchObject({ status: 'rejected', code: 'CHAT_SETTINGS_BUSY' })
        if (first) {
          first = false
          const later = new Promise<void>(resolve => triggerLate = resolve)
          lateRead = later.then(async () => await service.call('project', { sessionId: 'chat' }))
          holdRead = true
          detachedRead = service.call('project', { sessionId: 'chat' })
          await readStarted
          reached()
          await gate
          signalReturned()
        }
        return true
      },
    )
    await paused
    expect(await service.call('project', { sessionId: 'chat' }))
      .toMatchObject({ status: 'rejected', code: 'CHAT_SETTINGS_BUSY' })
    expect(await service.bindCreatedProject('chat', 'p')).toBe(false)
    proceed()
    await callbackReturned
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(actual.serviceTier).toBe(null)
    releaseRead()
    expect(await detachedRead).toMatchObject({ status: 'ok' })
    expect(await setting).toMatchObject({ status: 'applied', revision: 1 })

    let reachedSecond!: () => void
    const pausedSecond = new Promise<void>(resolve => reachedSecond = resolve)
    const gateSecond = new Promise<void>(resolve => releaseSecond = resolve)
    const second = service.applyChannel(
      'fast-set',
      { sessionId: 'chat', fast: false, expectedRevision: 1 },
      async () => {
        reachedSecond()
        await gateSecond
        return true
      },
    )
    await pausedSecond
    triggerLate()
    expect(await lateRead).toMatchObject({ status: 'rejected', code: 'CHAT_SETTINGS_BUSY' })
    releaseSecond!()
    expect(await second).toMatchObject({ status: 'applied', revision: 2 })
  } finally {
    proceed()
    releaseRead()
    releaseSecond?.()
    await service.close()
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})
