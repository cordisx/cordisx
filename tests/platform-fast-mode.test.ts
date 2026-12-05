import { describe, expect, it } from 'vitest'
import { configureIdleModel } from '../packages/cli/src/providers/configure-idle-model.js'
import { platformNativeSpeedCatalog } from '../packages/cli/src/launcher/platform-native-speed-catalog.js'
import { SessionSpeedObservations } from '../packages/cli/src/providers/local-fast-mode.js'
import {
  isFastModeChange,
  supportsCreationSettings,
  validCreationSettings,
} from '../packages/cli/src/platform-creation-settings.js'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import {
  executeServiceTaskRequest,
  parseServiceTaskRequest,
} from '../packages/cli/src/cli/service-renderer-task-operations.js'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const settings = { contract: 'cordisx.platform-creation-settings/v2', schemaVersion: 2, fastMode: true } as const
const ref = { providerId: 'one', remoteSessionId: 's' }
const toggle = { action: 'configure-fast-mode-v1', session: ref, expectedModelId: 'm', fastMode: false } as const

describe('model-scoped Platform speed controls', () => {
  it('keeps v1 frozen and binds an exact session-model request', () => {
    expect(validCreationSettings(settings)).toBe(true)
    expect(validCreationSettings({ ...settings, fastMode: false, reasoningEffort: 'high' })).toBe(true)
    expect(validCreationSettings({ ...settings, contract: 'cordisx.platform-creation-settings/v1', schemaVersion: 1 }))
      .toBe(false)
    expect(validCreationSettings({ ...settings, fastMode: 'default' })).toBe(false)
    expect(supportsCreationSettings(['creation-settings/v1'], settings)).toBe(false)
    expect(isFastModeChange({ ...toggle, providerId: 'two' })).toBe(false)
    expect(parseServiceTaskRequest('control-task', toggle).requested).toEqual({
      session: ref,
      providerId: 'one',
      model: { providerId: 'one', modelId: 'm' },
    })
  })
  it('requires the signed-in native provider and its model tier; rejects partial and unrelated catalogs', async () => {
    const providers = [{
      providerId: 'openai',
      pluginId: 'codex',
      models: ['m', 'other'].map(id => ({ id, label: id, aliases: [], supportsFastMode: true })),
    }, {
      providerId: 'other',
      pluginId: 'custom',
      models: [{ id: 'm', label: 'm', aliases: [], supportsFastMode: false }],
    }]
    async function project(accountType: string, repeat = false) {
      const server = {
        generation: '1',
        close: async () => {},
        async request<T>(method: string, params: unknown): Promise<T> {
          if (method === 'account/read') return { account: { type: accountType, planType: 'plus' } } as T
          expect(params).toMatchObject({ modelProvider: 'openai' })
          return {
            data: [{ model: 'm', hidden: false, serviceTiers: [{ id: 'priority' }] }],
            nextCursor: repeat ? 'again' : null,
          } as T
        },
      }
      return (await platformNativeSpeedCatalog(providers, server)).flatMap(p => p.models.map(m => m.supportsFastMode))
    }
    expect(await project('chatgpt')).toEqual([true, false, false])
    expect(await project('apiKey')).toEqual([false, false, false])
    expect(await project('chatgpt', true)).toEqual([false, false, false])
  })
  it('discards older responses and never attributes an observation to a different model or session', () => {
    const observations = new SessionSpeedObservations(), start = observations.revision()
    observations.remember('s', { model: 'm', modelProvider: 'p', serviceTier: null })
    observations.remember('s', { model: 'm', modelProvider: 'p', serviceTier: 'priority' }, start)
    expect(observations.read('s', 'p', 'm')).toBe(false)
    expect(observations.read('s', 'p', 'n')).toBeUndefined()
    expect(observations.read('q', 'p', 'm')).toBeUndefined()
    observations.forget('s')
    expect(observations.read('s', 'p', 'm')).toBeUndefined()
  })
  it('dispatches only supported requests and insists on exact fresh settings before reporting success', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-speed-'))
    const subscriptions = new Set<(method: string, params: unknown) => void>()
    let reports = true,
      model = 'm',
      eventModel = 'm',
      returnedTier: unknown = 'priority',
      busy = false,
      loaded = true,
      race = false,
      updates = 0,
      starts = 0
    const thread = () => ({
      id: 's',
      model,
      modelProvider: 'one',
      cwd: dir,
      status: { type: loaded ? 'idle' : 'notLoaded' },
      turns: busy ? [{ id: 'turn', status: 'inProgress', items: [] }] : [],
    })
    const platform = createServiceCodexPlatform({
      generation: 'g',
      stateDirectory: dir,
      backend: {
        models: async () => ({
          providers: [{ providerId: 'one', models: [{ id: 'm', label: 'M', supportsFastMode: reports }] }],
        }),
        subscribeNotifications(listener) {
          subscriptions.add(listener)
          return () => subscriptions.delete(listener)
        },
        async nativeRequest(method, params, check) {
          if (method === 'thread/settings/update' && race) {
            for (const notify of subscriptions) notify('turn/started', { threadId: 's', turn: { id: 'racing' } })
          }
          if (check && !check()) throw Error('denied')
          if (method === 'thread/start') {
            starts++
            expect(params.serviceTier).toBe('priority')
            return { model, modelProvider: 'one', serviceTier: returnedTier, thread: thread() }
          }
          if (method === 'thread/read') return { thread: thread() }
          if (method === 'thread/settings/update') {
            updates++
            expect(params).toEqual({ threadId: 's', serviceTier: null })
            for (const notify of subscriptions) {
              notify('thread/settings/updated', {
                threadId: 's',
                threadSettings: { model: eventModel, modelProvider: 'one', serviceTier: returnedTier },
              })
            }
            return {}
          }
          throw Error('unexpected ' + method)
        },
      },
    })
    try {
      const create = () => platform.createTask({ model: { providerId: 'one', modelId: 'm' }, cwd: dir, settings })
      expect(await create()).toMatchObject({ ok: true, value: { fastMode: true, creationSettingsStatus: 'applied' } })
      expect(await platform.readTask({ session: ref })).toMatchObject({ ok: true, value: { fastMode: true } })
      returnedTier = undefined
      expect(await create()).toMatchObject({ ok: true, value: { creationSettingsStatus: 'unconfirmed' } })
      expect((await platform.controlTask(toggle)).ok).toBe(false)
      returnedTier = null
      eventModel = 'other'
      expect((await platform.controlTask(toggle)).ok).toBe(false)
      eventModel = 'm'
      expect(await platform.controlTask(toggle)).toMatchObject({ ok: true, value: { session: { fastMode: false } } })
      race = true
      expect((await platform.controlTask(toggle)).ok).toBe(false)
      race = false
      loaded = false
      expect(await platform.readTask({ session: ref })).not.toMatchObject({ value: { fastMode: false } })
      expect((await platform.controlTask(toggle)).ok).toBe(false)
      loaded = true
      model = 'another'
      expect((await platform.controlTask(toggle)).ok).toBe(false)
      model = 'm'
      busy = true
      expect((await platform.controlTask(toggle)).ok).toBe(false)
      busy = false
      reports = false
      expect((await create()).ok).toBe(false)
      expect((await platform.controlTask(toggle)).ok).toBe(false)
      expect(starts).toBe(2)
      expect(updates).toBe(3)
    } finally {
      await platform.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

it('rechecks the complete session, expected model and effective speed at the service boundary', async () => {
  const request = parseServiceTaskRequest('control-task', toggle)
  let effects = 0
  let modelId = 'm'
  let observed: boolean | undefined = false
  const run = (session = ref) =>
    executeServiceTaskRequest({
      request,
      scope: { sessions: [session] },
      current: () => true,
      markEffect: () => effects++,
      platform: {
        readTask: async () => ({
          ok: true,
          value: { ref, cwd: '/project', model: { providerId: ref.providerId, modelId }, turns: [] },
        }),
        controlTask: async () => ({
          ok: true,
          value: {
            action: toggle.action,
            session: { ref, cwd: '/project', model: { providerId: ref.providerId, modelId }, fastMode: observed },
          },
        }),
      } as never,
    })
  expect(await run({ ...ref, providerId: 'other' })).toMatchObject({ ok: false })
  modelId = 'stale'
  expect(await run()).toMatchObject({ ok: false })
  expect(effects).toBe(0)
  modelId = 'm'
  expect(await run()).toMatchObject({ ok: true, value: { session: { fastMode: false } } })
  observed = undefined
  expect(await run()).toMatchObject({ ok: false, error: { retryable: false } })
  expect(effects).toBe(2)
})

it('clears an inherited Fast tier on model switch and requires actual ordinary-tier readback', async () => {
  for (const reported of [null, 'priority', undefined]) {
    let modelId = 'm', listener: ((method: string, data: unknown) => void) | undefined
    const result = await configureIdleModel({
      action: 'configure-model-v1',
      session: ref,
      expectedModelId: 'm',
      modelId: 'ordinary',
    }, {
      rpc: {
        generation: 'g',
        close: async () => {},
        subscribeNotifications(fn) {
          listener = fn
          return () => {
            listener = undefined
          }
        },
        async request<T>(method: string, params: unknown): Promise<T> {
          expect(method).toBe('thread/settings/update')
          expect(params).toEqual({ threadId: 's', model: 'ordinary', serviceTier: null })
          listener?.('thread/settings/updated', {
            threadId: 's',
            threadSettings: { model: 'ordinary', modelProvider: 'one', serviceTier: reported },
          })
          return {} as T
        },
      },
      sourceModel: 'ordinary',
      sourceProvider: 'one',
      models: async () => ({
        ok: true,
        value: ['m', 'ordinary'].map(id => ({
          contract: 'cordisx.platform-model/v1',
          schemaVersion: 1,
          hostId: 'h',
          label: id,
          ref: { providerId: 'one', modelId: id },
          features: id === 'm' ? ['fast-mode/v1'] : [],
        })),
      }),
      read: async () => ({
        ok: true,
        value: {
          contract: 'cordisx.platform-session/v1',
          schemaVersion: 1,
          cwd: '/test',
          hostId: 'h',
          state: 'active',
          ref,
          model: { providerId: 'one', modelId },
          turns: [],
          fastMode: modelId === 'm' || reported === 'priority',
        },
      }),
      record: async () => {
        modelId = 'ordinary'
      },
    })
    expect(result.ok).toBe(reported === null)
  }
})
