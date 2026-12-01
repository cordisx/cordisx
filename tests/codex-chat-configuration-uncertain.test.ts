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
    expect(await service.bindCreatedProject('chat', 'p')).toBe(false)
    expect(await service.call('project-set', { sessionId: 'chat', projectId: 'p', expectedRevision: 0 }))
      .toMatchObject({ status: 'rejected', code: 'NATIVE_EFFECT_UNCERTAIN' })
    expect(request.mock.calls.map(([method]) => method)).not.toContain('thread/resume')
    expect(request.mock.calls.map(([method]) => method)).not.toContain('thread/settings/update')
    expect(preferences.read('local', 'chat')).toMatchObject({ application: 'unknown', code: 'NATIVE_EFFECT_UNCERTAIN' })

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
