import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { CodexChatConfiguration } from '../packages/cli/src/launcher/codex-chat-configuration.js'

test('restores the precise uncertain-effect fence after restart without blocking ordinary unknown settings', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-uncertain-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  const input = { file, configPath, appId: 'codex', profileId: 'default' }
  await ensureHomeConfig(configPath)
  let preferences = await ChatExecutionPreferences.open(input)
  const prepared = await preferences.prepare('turn/start', { threadId: 'chat' })
  await preferences.uncertain(prepared.captureId!)
  await preferences.close()
  preferences = await ChatExecutionPreferences.open(input)
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'thread/read') {
      return {
        thread: {
          id: params.threadId,
          status: { type: 'idle' },
          cwd: root,
          ...(params.threadId === 'ordinary' ? { model: 'model', sandbox: { type: 'dangerFullAccess' } } : {}),
        },
      }
    }
    if (method === 'thread/settings/update') {
      await preferences.observe(String(params.threadId), { ...params, serviceTier: 'default' })
      return {}
    }
    throw new Error('unexpected request')
  })
  const service = await CodexChatConfiguration.open({
    preferences,
    file: path.join(root, 'configuration.json'),
    request,
  })
  try {
    expect(await service.call('project', { sessionId: 'chat' })).toMatchObject({ status: 'ok' })
    // Implicit automatic project binding stays cautious while prior native effect is uncertain.
    expect(await service.bindCreatedProject('chat', 'p')).toBe(false)
    expect(preferences.read('local', 'chat')).toMatchObject({ application: 'unknown', code: 'NATIVE_EFFECT_UNCERTAIN' })
    // Explicit user settings edits are NOT bricked across restarts and reconcile once observed.
    expect(await service.call('fast-set', { sessionId: 'chat', fast: false, expectedRevision: 0 }))
      .toMatchObject({ status: 'applied' })
    expect(preferences.read('local', 'chat')?.code).toBeUndefined()

    await preferences.recordModelSelection('ordinary')
    expect(preferences.read('local', 'ordinary')).toMatchObject({ application: 'unknown' })
    expect(await service.call('fast-set', { sessionId: 'ordinary', fast: false, expectedRevision: 0 }))
      .toMatchObject({ status: 'applied' })
  } finally {
    await service.close()
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})
