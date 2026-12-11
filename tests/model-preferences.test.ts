import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig, loadHomeConfig, parseHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  applyProviderModelPreferences,
  MODEL_FAVORITE_FEATURE,
  MODEL_PINNED_FEATURE,
  normalizeProviderModelPreferences,
  parseHomeConfigModelPreferences,
} from '../packages/cli/src/config/home-config-model-preferences.js'
import {
  parseModelPreferencesSaveRequest,
  projectPlatformModelListResponse,
  projectProviderCatalogEntries,
  readModelPreferences,
  saveModelPreferences,
} from '../packages/cli/src/launcher/model-preferences-store.js'
import {
  createCodexModelServices,
  createNativeModelServicesBridge,
  dispatchNativeCdpModelServices,
  nativeCdpModelServicesChannelScript,
} from '../packages/cli/src/launcher/codex-model-services.js'
import { dispatchCodexSettings } from '../packages/cli/src/launcher/codex-settings-dispatch.js'
import { createHeadlessManagedCodexRoutes } from '../packages/cli/src/launcher/headless-managed-codex-routes.js'
import { createManagerRendererModelServicesChannel } from '../packages/cli/src/cli/manager-renderer-model-services.js'
import { createHeadlessCodexOperations } from '../packages/cli/src/launcher/headless-codex-operations.js'
import { StandaloneModelServices } from '../packages/cli/src/renderer/standalone-model-services.js'
import { ModelCatalogClient } from '../packages/cli/src/renderer/model-catalog-client.js'
import { LocalCodexProviderAdapter } from '../packages/cli/src/providers/local-codex-adapter.js'
import { serviceRuntimeModelCatalog } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import { STANDALONE_MODEL_SERVICES_MARKER } from '../packages/cli/src/model-service-contracts.js'
import type { ProviderFleet } from '../packages/cli/src/providers/fleet.js'
import type { CordisXModelDescriptor } from '../packages/cli/src/platform-contracts.js'

afterEach(() => {
  globalThis.__cordisxModelServicesRequestV1 = undefined
  globalThis.__cordisxModelServicesReceiveV1 = undefined
  vi.useRealTimers()
})

describe('home-config-model-preferences parsing & normalization', () => {
  it('trims, deduplicates, omits empty provider entries, and validates HomeConfig', () => {
    const parsed = parseHomeConfigModelPreferences({
      ' fm-aiden ': {
        defaultModelId: '  gpt-6.1-sol  ',
        pinnedModelIds: [' m2 ', 'm1', 'm2'],
        favoriteModelIds: ['m3', ' m3 '],
        hiddenModelIds: ['m4', 'gpt-6.1-sol'],
      },
      emptyProvider: {
        pinnedModelIds: [],
        favoriteModelIds: [],
        hiddenModelIds: [],
      },
    })
    expect(parsed).toEqual({
      'fm-aiden': {
        defaultModelId: 'gpt-6.1-sol',
        pinnedModelIds: ['m2', 'm1'],
        favoriteModelIds: ['m3'],
        hiddenModelIds: ['m4'],
      },
    })

    const home = parseHomeConfig({
      ...createDefaultHomeConfig(),
      modelPreferences: parsed,
      modelPreferencesRevision: 3,
    })
    expect(home.modelPreferences).toEqual(parsed)
    expect(home.modelPreferencesRevision).toBe(3)
  })

  it('rejects prototype keys, invalid provider ids, unknown fields, and bad revisions', () => {
    expect(() => parseHomeConfigModelPreferences({ constructor: { defaultModelId: 'm1' } })).toThrow()
    expect(() => parseHomeConfigModelPreferences({ prototype: { defaultModelId: 'm1' } })).toThrow()
    expect(() => parseHomeConfigModelPreferences({ 'bad provider!': { defaultModelId: 'm1' } })).toThrow()
    expect(() => parseHomeConfigModelPreferences({ openai: { extra: true } })).toThrow()
    expect(() => parseHomeConfigModelPreferences({ openai: { defaultModelId: '   ' } })).toThrow()
    expect(() => parseHomeConfig({ ...createDefaultHomeConfig(), modelPreferencesRevision: -1 })).toThrow()
    expect(() => parseHomeConfig({ ...createDefaultHomeConfig(), modelPreferencesRevision: 1.5 })).toThrow()
  })

  it('clears defaultModelId when hiding the current default and unhides when setting a new default', () => {
    const hidingDefault = normalizeProviderModelPreferences(
      { defaultModelId: 'm1', hiddenModelIds: ['m1'] },
      { defaultModelId: 'm1' },
    )
    expect(hidingDefault).toEqual({ hiddenModelIds: ['m1'] })

    const settingDefaultUnhides = normalizeProviderModelPreferences(
      { defaultModelId: 'm1', hiddenModelIds: ['m1', 'm2'] },
      { hiddenModelIds: ['m1', 'm2'] },
    )
    expect(settingDefaultUnhides).toEqual({ defaultModelId: 'm1', hiddenModelIds: ['m2'] })
  })
})

describe('model-preferences-store CAS persistence', () => {
  it('supports read, CAS save, mutual exclusion, empty cleanup, and conflict detection', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cx-model-prefs-store-'))
    const configPath = path.join(root, 'config.json')
    try {
      // Missing file returns revision 0 cleanly.
      expect(await readModelPreferences(configPath)).toEqual({
        status: 'ok',
        revision: 0,
        preferences: {},
      })

      await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })

      // Save initial preferences (rev 0 -> 1).
      const saved1 = await saveModelPreferences(configPath, {
        expectedRevision: 0,
        providerId: 'fm-aiden',
        preferences: {
          defaultModelId: 'm-default',
          pinnedModelIds: ['m-pin-2', 'm-pin-1', 'm-pin-2'],
          favoriteModelIds: ['m-fav'],
          hiddenModelIds: ['m-hide', 'm-default'],
        },
      })
      expect(saved1).toEqual({
        status: 'saved',
        revision: 1,
        preferences: {
          'fm-aiden': {
            defaultModelId: 'm-default',
            pinnedModelIds: ['m-pin-2', 'm-pin-1'],
            favoriteModelIds: ['m-fav'],
            hiddenModelIds: ['m-hide'],
          },
        },
      })

      // Stale expectedRevision returns conflict with latest revision & preferences.
      const conflict = await saveModelPreferences(configPath, {
        expectedRevision: 0,
        providerId: 'fm-aiden',
        preferences: { defaultModelId: 'other' },
      })
      expect(conflict).toMatchObject({
        status: 'conflict',
        revision: 1,
        preferences: saved1.preferences,
      })

      // Hiding the current defaultModelId clears defaultModelId atomically (rev 1 -> 2).
      const saved2 = await saveModelPreferences(configPath, {
        expectedRevision: 1,
        providerId: 'fm-aiden',
        preferences: {
          defaultModelId: 'm-default',
          hiddenModelIds: ['m-hide', 'm-default'],
        },
      })
      expect(saved2).toEqual({
        status: 'saved',
        revision: 2,
        preferences: {
          'fm-aiden': {
            hiddenModelIds: ['m-hide', 'm-default'],
          },
        },
      })

      // Setting defaultModelId to a currently hidden model unhides it (rev 2 -> 3).
      const saved3 = await saveModelPreferences(configPath, {
        expectedRevision: 2,
        providerId: 'fm-aiden',
        preferences: {
          defaultModelId: 'm-default',
          hiddenModelIds: ['m-hide', 'm-default'],
        },
      })
      expect(saved3).toEqual({
        status: 'saved',
        revision: 3,
        preferences: {
          'fm-aiden': {
            defaultModelId: 'm-default',
            hiddenModelIds: ['m-hide'],
          },
        },
      })

      // Clearing all fields omits empty provider entry & removes modelPreferences from config.json (rev 3 -> 4).
      const saved4 = await saveModelPreferences(configPath, {
        expectedRevision: 3,
        providerId: 'fm-aiden',
        preferences: {},
      })
      expect(saved4).toEqual({
        status: 'saved',
        revision: 4,
        preferences: {},
      })
      const disk = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
      expect(disk.modelPreferences).toBeUndefined()
      expect(disk.modelPreferencesRevision).toBe(4)
      expect((await loadHomeConfig(configPath)).modelPreferences).toBeUndefined()

      // Invalid requests are rejected cleanly.
      expect(parseModelPreferencesSaveRequest({ expectedRevision: -1, providerId: 'a', preferences: {} }))
        .toBeUndefined()
      expect(
        await saveModelPreferences(configPath, {
          expectedRevision: 4,
          providerId: 'bad provider!',
          preferences: {},
        }),
      ).toMatchObject({ status: 'invalid' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('RPC dispatch and transport channels', () => {
  it('routes model-preferences:read and model-preferences:save via dispatchCodexSettings with guard', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cx-model-prefs-dispatch-'))
    const configPath = path.join(root, 'config.json')
    try {
      await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
      const guarded = createCodexModelServices({
        configPath,
        guard: async (_op, _args, meta) => (meta === 'blocked' ? { status: 'rejected', code: 'DENIED' } : undefined),
      })
      const read1 = await dispatchCodexSettings({ modelServices: guarded }, 'model-preferences:read', {})
      expect(read1).toEqual({ status: 'ok', revision: 0, preferences: {} })

      const blocked = await dispatchCodexSettings(
        { modelServices: guarded },
        'model-preferences:save',
        { expectedRevision: 0, providerId: 'openai', preferences: { defaultModelId: 'gpt-5' } },
        'blocked',
      )
      expect(blocked).toMatchObject({ status: 'unavailable' })

      const saved = await dispatchCodexSettings(
        { modelServices: guarded },
        'model-preferences:save',
        { expectedRevision: 0, providerId: 'openai', preferences: { defaultModelId: 'gpt-5' } },
      )
      expect(saved).toEqual({
        status: 'saved',
        revision: 1,
        preferences: { openai: { defaultModelId: 'gpt-5' } },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('transports model preferences through manager-renderer channel and StandaloneModelServices', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cx-model-prefs-channel-'))
    const configPath = path.join(root, 'config.json')
    const controller = new AbortController()
    try {
      await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
      const call = createHeadlessCodexOperations({ configPath, environment: {}, closed: () => false })
      const channel = createManagerRendererModelServicesChannel({
        profileId: 'default',
        generation: 'owner-1',
        isCurrent: () => true,
        call,
      })

      globalThis.__cordisxModelServicesRequestV1 = payload => {
        const prepared = channel.prepare(payload, {
          profileId: 'default',
          rendererId: 'b'.repeat(64),
          ownerGeneration: 'owner-1',
          signal: controller.signal,
          admitted: true,
        })
        void prepared.dispatch().then(response => {
          globalThis.__cordisxModelServicesReceiveV1?.(JSON.stringify(response))
        })
      }

      const client = StandaloneModelServices.connect()!
      try {
        expect(await client.modelPreferencesRead()).toEqual({ status: 'ok', revision: 0, preferences: {} })
        const saved = await client.modelPreferencesSave({
          expectedRevision: 0,
          providerId: 'fm-ark',
          preferences: { pinnedModelIds: ['doubao-1'], favoriteModelIds: ['doubao-2'] },
        })
        expect(saved).toEqual({
          status: 'saved',
          revision: 1,
          preferences: {
            'fm-ark': { pinnedModelIds: ['doubao-1'], favoriteModelIds: ['doubao-2'] },
          },
        })
        expect(await client.modelPreferencesRead()).toEqual({
          status: 'ok',
          revision: 1,
          preferences: {
            'fm-ark': { pinnedModelIds: ['doubao-1'], favoriteModelIds: ['doubao-2'] },
          },
        })
      } finally {
        client.dispose()
      }

      // Unadmitted renderer cannot save preferences.
      const unadmittedSave = JSON.stringify({
        version: 1,
        token: STANDALONE_MODEL_SERVICES_MARKER,
        requestId: 'unadmitted-pref-save',
        operation: 'preferences-save',
        request: { expectedRevision: 1, providerId: 'fm-ark', preferences: {} },
      })
      expect(() =>
        channel.prepare(unadmittedSave, {
          profileId: 'default',
          rendererId: 'b'.repeat(64),
          ownerGeneration: 'owner-1',
          signal: controller.signal,
          admitted: false,
        })
      ).toThrow('MODEL_SERVICES_INVALID')
    } finally {
      controller.abort()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('forwards modelPreferencesRead/Save through ModelCatalogClient and CDP bridge', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cx-model-prefs-cdp-'))
    const configPath = path.join(root, 'config.json')
    try {
      await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })
      const bridge = createNativeModelServicesBridge(configPath, {})
      const script = nativeCdpModelServicesChannelScript(bridge)
      expect(script).toContain("modelPreferencesRead:()=>call('modelPreferencesRead',{generation})")
      expect(script).toContain("modelPreferencesSave:request=>call('modelPreferencesSave',{generation,request})")

      const readRes = await dispatchNativeCdpModelServices(bridge, 'modelPreferencesRead', undefined)
      expect(readRes).toEqual({ status: 'ok', revision: 0, preferences: {} })

      const saveRes = await dispatchNativeCdpModelServices(bridge, 'modelPreferencesSave', {
        expectedRevision: 0,
        providerId: 'aiden',
        preferences: { defaultModelId: 'gpt-6' },
      })
      expect(saveRes).toEqual({
        status: 'saved',
        revision: 1,
        preferences: { aiden: { defaultModelId: 'gpt-6' } },
      })

      const catalogClient = new ModelCatalogClient({
        catalogManagementRead: async () => ({ epoch: 'e1', sequence: 1, views: [] }),
        catalogManagementSubscribe: () => () => {},
        catalogManagementCommand: async () => ({ status: 'applied' }),
        modelPreferencesRead: () => bridge.preferencesRead!(),
        modelPreferencesSave: req => bridge.preferencesSave!(req),
      })
      try {
        expect(await catalogClient.modelPreferencesRead()).toEqual({
          status: 'ok',
          revision: 1,
          preferences: { aiden: { defaultModelId: 'gpt-6' } },
        })
      } finally {
        catalogClient.dispose()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('platform model projection', () => {
  it('filters hidden, overrides default, and sorts pinned -> favorite -> rest preserving order', () => {
    const models = [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }, { id: 'm4' }, { id: 'm5' }, { id: 'm6' }]
    const projected = applyProviderModelPreferences(
      models,
      {
        defaultModelId: 'm4',
        pinnedModelIds: ['m5', 'm2'],
        favoriteModelIds: ['m2', 'm6', 'm3'],
        hiddenModelIds: ['m1'],
      },
      'm1',
    )
    expect(projected.models.map(m => m.id)).toEqual(['m5', 'm2', 'm6', 'm3', 'm4'])
    expect(projected.defaultModelId).toBe('m4')
    expect([...projected.pinnedIds]).toEqual(['m5', 'm2'])
    expect([...projected.favoriteIds]).toEqual(['m2', 'm6', 'm3'])

    // Hiding the original default promotes the top visible (pinned) model when no explicit default is set.
    const hiddenDefault = applyProviderModelPreferences(
      [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
      { pinnedModelIds: ['m3'], hiddenModelIds: ['m1'] },
      'm1',
    )
    expect(hiddenDefault.models.map(m => m.id)).toEqual(['m3', 'm2'])
    expect(hiddenDefault.defaultModelId).toBe('m3')
  })

  it('projects preferences in headless managed routes, platform model/list, and LocalCodexProviderAdapter', async () => {
    const routes = createHeadlessManagedCodexRoutes(
      {
        owns: id => id === 'fm-aiden',
        catalog: async () => [{
          providerId: 'fm-aiden',
          title: 'Aiden (fakemodel)',
          defaultModelId: 'm1',
          models: [
            { id: 'm1', label: 'Model 1' },
            { id: 'm2', label: 'Model 2' },
            { id: 'm3', label: 'Model 3' },
            { id: 'm4', label: 'Model 4' },
          ],
        }],
        connect: vi.fn(async (_id, model) => ({
          baseUrl: 'https://example.test/v1',
          headers: {},
          protocols: ['openai-responses'] as const,
          dispose: () => {},
          selectedModel: model,
        })) as never,
      },
      [],
      async () => ({
        'fm-aiden': {
          defaultModelId: 'm3',
          pinnedModelIds: ['m4'],
          favoriteModelIds: ['m2', 'm4'],
          hiddenModelIds: ['m1'],
        },
      }),
    )

    const listed = await routes.listProviders(new Set())
    expect(listed).toHaveLength(1)
    expect(listed[0]!.defaultModelId).toBe('m3')
    expect(listed[0]!.models.map(m => ({ id: m.id, pinned: m.pinned, favorite: m.favorite }))).toEqual([
      { id: 'm4', pinned: true, favorite: true },
      { id: 'm2', pinned: undefined, favorite: true },
      { id: 'm3', pinned: undefined, favorite: undefined },
    ])

    // Verify projectPlatformModelListResponse + LocalCodexProviderAdapter emit features.
    const modelListPayload = projectPlatformModelListResponse(listed[0]!)
    const adapter = new LocalCodexProviderAdapter(
      {
        id: 'fm-aiden',
        kind: 'local-codex',
        displayName: 'Aiden',
        sourceProviderId: 'fm-aiden',
        codexExecutable: 'codex',
        codexHome: '/tmp/nonexistent-codex-home',
        enabled: true,
        timeoutMs: 5_000,
      },
      {
        generation: 'gen-1',
        providerBoundModelCatalog: true,
        request: async method => {
          if (method === 'model/list') return modelListPayload as never
          throw new Error(`unexpected ${method}`)
        },
        close: async () => {},
      },
    )
    const result = await adapter.listModels()
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.map(m => m.ref.modelId)).toEqual(['m4', 'm2', 'm3'])
      expect(result.value.find(m => m.ref.modelId === 'm4')?.features).toEqual(
        expect.arrayContaining([MODEL_PINNED_FEATURE, MODEL_FAVORITE_FEATURE]),
      )
      expect(result.value.find(m => m.ref.modelId === 'm2')?.features).toContain(MODEL_FAVORITE_FEATURE)
      expect(result.value.find(m => m.ref.modelId === 'm2')?.features).not.toContain(MODEL_PINNED_FEATURE)
      expect(result.value.find(m => m.ref.modelId === 'm3')?.isDefault).toBe(true)
      expect(result.value.find(m => m.ref.modelId === 'm4')?.isDefault).toBeUndefined()
    }
    routes.close()
  })

  it('applies preferences in serviceRuntimeModelCatalog across Codex and local ACP runtimes', async () => {
    const mkModel = (providerId: string, modelId: string, isDefault = false): CordisXModelDescriptor => ({
      contract: 'cordisx.platform-model/v1',
      schemaVersion: 1,
      ref: { providerId, modelId },
      hostId: providerId,
      label: modelId,
      ...(isDefault ? { isDefault: true } : {}),
      features: ['text'],
    })
    const fakeFleet = {
      listModels: async ({ providerIds }: { readonly providerIds?: readonly string[] }) => {
        if (providerIds?.includes('fm-aiden')) {
          return {
            ok: true as const,
            value: {
              models: [
                mkModel('fm-aiden', 'm1', true),
                mkModel('fm-aiden', 'm2'),
                mkModel('fm-aiden', 'm3'),
                mkModel('fm-aiden', 'm4'),
              ],
            },
          }
        }
        return {
          ok: true as const,
          value: {
            models: [
              mkModel('acp-dsh-fm-aiden', 'm1', true),
              mkModel('acp-dsh-fm-aiden', 'm2'),
              mkModel('acp-dsh-fm-aiden', 'm3'),
            ],
          },
        }
      },
    } as unknown as ProviderFleet

    const page = await serviceRuntimeModelCatalog(
      fakeFleet,
      [{ providerId: 'fm-aiden', title: 'Aiden' }],
      [{
        id: 'acp-dsh-fm-aiden',
        kind: 'local-acp',
        displayName: 'DSH',
        enabled: true,
        stateDirectory: '/tmp/dsh',
        runtime: 'dsh',
        serviceId: 'fm-aiden',
      }],
      [],
      undefined,
      undefined,
      {},
      {
        modelPreferences: {
          'fm-aiden': {
            defaultModelId: 'm3',
            pinnedModelIds: ['m2'],
            favoriteModelIds: ['m3'],
            hiddenModelIds: ['m1'],
          },
        },
      },
    )

    expect(page.ok).toBe(true)
    if (page.ok) {
      const codexTargets = page.value.targets.filter(t => t.runtimeId === 'codex')
      expect(codexTargets.map(t => t.model.ref.modelId)).toEqual(['m2', 'm3', 'm4'])
      expect(codexTargets[0]!.model.features).toContain(MODEL_PINNED_FEATURE)
      expect(codexTargets[1]!.model.features).toContain(MODEL_FAVORITE_FEATURE)
      expect(codexTargets[1]!.model.isDefault).toBe(true)
      expect(codexTargets[0]!.model.isDefault).toBeUndefined()

      const dshTargets = page.value.targets.filter(t => t.runtimeId === 'dsh')
      expect(dshTargets.map(t => t.model.ref.modelId)).toEqual(['m2', 'm3'])
      expect(dshTargets[0]!.model.features).toContain(MODEL_PINNED_FEATURE)
      expect(dshTargets[1]!.model.isDefault).toBe(true)
    }

    // Also verify projectProviderCatalogEntries idempotency.
    const once = projectProviderCatalogEntries(
      [{
        providerId: 'openai',
        defaultModelId: 'a',
        models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      }],
      { openai: { pinnedModelIds: ['c'], favoriteModelIds: ['b'], hiddenModelIds: ['a'] } },
    )
    const twice = projectProviderCatalogEntries(
      once,
      { openai: { pinnedModelIds: ['c'], favoriteModelIds: ['b'], hiddenModelIds: ['a'] } },
    )
    expect(twice).toEqual(once)
  })
})
