import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'

it('advertises the native reasoning levels and confirms creation and idle updates', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-reasoning-'))
  const listeners = new Set<(method: string, params: unknown) => void>()
  let effort = 'medium'
  let notify = true
  const requests: { method: string; params: Readonly<Record<string, unknown>> }[] = []
  const thread = (turns = false) => ({
    id: 'task',
    cwd: directory,
    modelProvider: 'provider',
    model: 'model',
    status: { type: 'idle' },
    ...(turns ? { turns: [] } : {}),
  })
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({
        providers: [{
          providerId: 'provider',
          models: [{
            id: 'model',
            label: 'Model',
            reasoningCapabilities: { efforts: ['medium', 'high'], defaultEffort: 'medium' },
          }],
        }],
      }),
      subscribeNotifications: listener => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      nativeRequest: async (method, params) => {
        requests.push({ method, params })
        if (method === 'thread/start') {
          const config = params.config as { model_reasoning_effort?: string } | undefined
          effort = config?.model_reasoning_effort ?? effort
          return { thread: thread(), model: 'model', reasoningEffort: effort }
        }
        if (method === 'thread/read') return { thread: thread(true) }
        if (method === 'thread/settings/update') {
          effort = String(params.effort)
          if (notify) {
            for (const listener of listeners) {
              listener('thread/settings/updated', {
                threadId: 'task',
                threadSettings: { model: 'model', modelProvider: 'provider', effort },
              })
            }
          }
          return {}
        }
        throw Error('unexpected request')
      },
    },
    stateDirectory: directory,
    generation: 'fixture',
  })
  try {
    const models = await platform.listModels({})
    expect(models.ok && models.value.models[0]?.features).toEqual(expect.arrayContaining([
      'creation-settings/v1',
      'configure-idle-model/v1',
      'reasoning-effort/medium',
      'reasoning-effort/high',
      'default-reasoning-effort/medium',
    ]))
    const created = await platform.createTask({
      model: { providerId: 'provider', modelId: 'model' },
      cwd: directory,
      settings: { contract: 'cordisx.platform-creation-settings/v1', schemaVersion: 1, reasoningEffort: 'high' },
    })
    expect(created).toMatchObject({ ok: true, value: { creationSettingsStatus: 'applied' } })
    expect(requests).toContainEqual(expect.objectContaining({
      method: 'thread/start',
      params: expect.objectContaining({ config: { model_reasoning_effort: 'high' } }),
    }))
    const changed = await platform.controlTask({
      action: 'configure-model-v1',
      session: { providerId: 'provider', remoteSessionId: 'task' },
      expectedModelId: 'model',
      modelId: 'model',
      effort: 'medium',
    })
    expect(changed).toMatchObject({ ok: true, value: { action: 'configure-model-v1', effort: 'medium' } })
    expect(requests).toContainEqual(expect.objectContaining({
      method: 'thread/settings/update',
      params: expect.objectContaining({ threadId: 'task', effort: 'medium' }),
    }))
    notify = false
    expect(
      await platform.controlTask({
        action: 'configure-model-v1',
        session: { providerId: 'provider', remoteSessionId: 'task' },
        expectedModelId: 'model',
        modelId: 'model',
        effort: 'high',
      }),
    ).toMatchObject({ ok: false, error: { code: 'adapter-failure' } })
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not advertise unverified reasoning levels or idle configuration', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-service-reasoning-missing-'))
  const platform = createServiceCodexPlatform({
    backend: {
      models: async () => ({
        providers: [{
          providerId: 'provider',
          models: [{ id: 'model', label: 'Model', reasoningCapabilities: { efforts: ['high', 'unknown'] } }],
        }],
      }),
      nativeRequest: async () => ({}),
    },
    stateDirectory: directory,
    generation: 'fixture',
  })
  try {
    const models = await platform.listModels({})
    expect(models.ok).toBe(true)
    if (models.ok) {
      expect(models.value.models[0]?.features ?? []).not.toContain('configure-idle-model/v1')
      expect(models.value.models[0]?.features?.some(feature => feature.startsWith('reasoning-effort/'))).not.toBe(true)
      expect(models.value.models[0]?.features?.some(feature => feature.startsWith('default-reasoning-effort/')))
        .not.toBe(true)
    }
  } finally {
    await platform.close()
    await rm(directory, { recursive: true, force: true })
  }
})
