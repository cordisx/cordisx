import { describe, expect, it, vi } from 'vitest'
import { startHeadlessCodexBackend } from '../packages/cli/src/launcher/headless-codex-backend.js'
import { codexCreationSelection } from '../packages/cli/src/launcher/codex-creation-selection.js'
import type { HeadlessManagedCodexAuthority } from '../packages/cli/src/launcher/headless-managed-codex-routes.js'

describe('headless Codex backend managed provider catalog', () => {
  it('merges managed providers into models(list|select), deduplicates against declared providers, and routes managed thread/resume', async () => {
    const managedModel = 'fm-de2e6585/aiden/gpt-6.1-sol'
    const dispose = vi.fn()
    const connect = vi.fn(async () => ({
      baseUrl: 'http://127.0.0.1:24861/v1',
      headers: { authorization: 'Bearer fm-token' },
      protocols: ['openai-responses'],
      dispose,
    }))
    const managedCodexRuntime: HeadlessManagedCodexAuthority = {
      catalog: async () => [
        {
          providerId: 'fm-aiden',
          title: 'FakeModel Aiden',
          defaultModelId: managedModel,
          models: [{ id: managedModel, label: 'GPT 6.1 Sol', aliases: [] }],
        },
        {
          providerId: 'declared-shared',
          title: 'Shadowed Declared',
          models: [{ id: 'shadowed', label: 'Shadowed', aliases: [] }],
        },
      ],
      owns: id => id === 'fm-aiden' || id === 'declared-shared',
      connect,
    }
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'model/list') {
        return { data: [{ id: 'gpt-5', model: 'gpt-5', hidden: false, isDefault: true }] }
      }
      if (method === 'thread/read') {
        return { thread: { id: 'thread-fm', modelProvider: 'fm-aiden', status: { type: 'notLoaded' } } }
      }
      if (method === 'thread/resume') {
        return { thread: { id: 'thread-fm' }, modelProvider: 'fm-aiden', model: managedModel }
      }
      throw new Error(`unexpected ${method} ${JSON.stringify(params)}`)
    })
    const backend = await startHeadlessCodexBackend({
      codexExecutable: '/codex',
      codexHome: '/login',
      home: '/user',
      onRequest: () => ({}),
      declaredProviders: [{
        providerId: 'declared-shared',
        pluginId: 'cordisx.model-service',
        models: [{ id: 'declared-model', label: 'Declared', aliases: [] }],
        defaultModelId: 'declared-model',
      }],
      managedCodexRuntime,
      startServer: async () => ({ request, subscribeRequests: () => () => {}, close: async () => {} }) as never,
    })
    try {
      const listed = await backend.models('list', {})
      expect(listed.providers?.map(provider => provider.providerId)).toEqual(['openai', 'declared-shared', 'fm-aiden'])
      expect(listed.providers?.find(provider => provider.providerId === 'declared-shared')?.models)
        .toEqual([{ id: 'declared-model', label: 'Declared', aliases: [] }])
      expect(listed.providers?.find(provider => provider.providerId === 'fm-aiden')).toMatchObject({
        providerId: 'fm-aiden',
        pluginId: 'cordisx.managed-runtime',
        title: 'FakeModel Aiden',
        defaultModelId: managedModel,
        models: [{ id: managedModel, label: 'GPT 6.1 Sol' }],
      })

      expect(await backend.models('select', { threadId: 'thread-fm', providerId: 'fm-aiden', model: 'missing' }))
        .toEqual({ status: 'rejected', reason: 'selection-outside-catalog' })
      expect(await backend.models('select', { threadId: 'thread-fm', providerId: 'fm-aiden', model: managedModel }))
        .toEqual({ status: 'selected' })
      expect(connect).toHaveBeenCalledWith('fm-aiden', managedModel, expect.any(AbortSignal))
      expect(request).toHaveBeenCalledWith('thread/resume', {
        threadId: 'thread-fm',
        excludeTurns: true,
        modelProvider: 'fm-aiden',
        model: managedModel,
        config: {
          'model_providers.fm-aiden': {
            name: 'FakeModel Aiden',
            base_url: 'http://127.0.0.1:24861/v1',
            wire_api: 'responses',
            http_headers: { authorization: 'Bearer fm-token' },
          },
        },
      })
    } finally {
      await backend.close()
    }
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('isolates staticCatalog and modelCatalogPath from dynamic managed providers', async () => {
    const managedModel = 'fm-de2e6585/aiden/gpt-6.1-sol'
    const managedCatalog = vi.fn(async () => [{
      providerId: 'fm-aiden',
      title: 'FakeModel Aiden',
      defaultModelId: managedModel,
      models: [{ id: managedModel, label: 'GPT 6.1 Sol', aliases: [] }],
    }])
    const managedCodexRuntime: HeadlessManagedCodexAuthority = {
      catalog: managedCatalog,
      owns: id => id === 'fm-aiden',
      connect: vi.fn(),
    }
    const request = vi.fn(async (method: string) => {
      if (method === 'model/list') {
        return { data: [{ id: 'gpt-5', model: 'gpt-5', hidden: false, isDefault: true }] }
      }
      throw new Error(`unexpected ${method}`)
    })
    for (
      const isolation of [
        { modelCatalogPath: '/tmp/static-models.json' },
        {
          staticCatalog: {
            path: '/tmp/static-models.json',
            bytes: new Uint8Array([123, 125]),
            sha256: 'a'.repeat(64),
            nativeVersion: '0.172.0',
          },
        },
      ] as const
    ) {
      managedCatalog.mockClear()
      const backend = await startHeadlessCodexBackend({
        codexExecutable: '/codex',
        codexHome: '/login',
        home: '/user',
        onRequest: () => ({}),
        managedCodexRuntime,
        ...isolation,
        startServer: async () => ({ request, subscribeRequests: () => () => {}, close: async () => {} }) as never,
      })
      try {
        expect((await backend.models('list', {})).providers?.map(provider => provider.providerId)).toEqual(['openai'])
        expect(await backend.models('select', { threadId: 'thread-1', providerId: 'fm-aiden', model: managedModel }))
          .toEqual({ status: 'rejected', reason: 'selection-outside-catalog' })
        expect((await backend.listPlatformModels()).providers?.map(provider => provider.providerId)).toEqual(['openai'])
        expect(managedCatalog).not.toHaveBeenCalled()
      } finally {
        await backend.close()
      }
    }
  })

  it('does not duplicate managed or native config providers in listPlatformModels', async () => {
    const managedModel = 'fm-de2e6585/aiden/gpt-6.1-sol'
    const managedCatalog = vi.fn(async () => [
      {
        providerId: 'fm-aiden',
        title: 'FakeModel Aiden',
        defaultModelId: managedModel,
        models: [{ id: managedModel, label: 'GPT 6.1 Sol', aliases: [] }],
      },
      {
        providerId: 'native-custom',
        title: 'Native Custom',
        models: [{ id: 'custom-model', label: 'Custom Model', aliases: [] }],
      },
    ])
    const managedCodexRuntime: HeadlessManagedCodexAuthority = {
      catalog: managedCatalog,
      owns: id => id === 'fm-aiden' || id === 'native-custom',
      connect: vi.fn(),
    }
    const request = vi.fn(async (method: string) => {
      if (method === 'model/list') {
        return { data: [{ id: 'gpt-5', model: 'gpt-5', hidden: false, isDefault: true }] }
      }
      if (method === 'config/read') {
        return {
          config: {
            model_providers: {
              'native-custom': { wire_api: 'responses', base_url: 'https://custom.example/v1' },
            },
          },
        }
      }
      throw new Error(`unexpected ${method}`)
    })
    const backend = await startHeadlessCodexBackend({
      codexExecutable: '/codex',
      codexHome: '/login',
      home: '/user',
      onRequest: () => ({}),
      managedCodexRuntime,
      nativePlatformCatalog: async () => [{
        providerId: 'native-custom',
        pluginId: 'codex-config',
        title: 'Native Config Custom',
        models: [{ id: 'custom-model', label: 'Custom Model', aliases: [] }],
      }],
      startServer: async () => ({ request, subscribeRequests: () => () => {}, close: async () => {} }) as never,
    })
    try {
      const listed = await backend.listPlatformModels()
      expect(listed.providers.map(provider => provider.providerId)).toEqual(['openai', 'native-custom', 'fm-aiden'])
      expect(listed.providers.find(provider => provider.providerId === 'native-custom')?.pluginId).toBe('codex-config')
      expect(managedCatalog).toHaveBeenCalledTimes(1)
    } finally {
      await backend.close()
    }
  })

  it('prepares Channel Codex sessions and creation selection end-to-end for a managed provider', async () => {
    const managedModel = 'fm-de2e6585/aiden/gpt-6.1-sol'
    const dispose = vi.fn()
    const connect = vi.fn(async () => ({
      baseUrl: 'http://127.0.0.1:24861/v1',
      headers: { authorization: 'Bearer fm-secret' },
      protocols: ['openai-responses'],
      dispose,
    }))
    const managedCodexRuntime: HeadlessManagedCodexAuthority = {
      catalog: async () => [{
        providerId: 'fm-aiden',
        title: 'FakeModel Aiden',
        defaultModelId: managedModel,
        models: [{ id: managedModel, label: 'GPT 6.1 Sol', aliases: [] }],
      }],
      owns: id => id === 'fm-aiden',
      connect,
    }
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'model/list') {
        return { data: [{ id: 'gpt-5', model: 'gpt-5', hidden: false, isDefault: true }] }
      }
      if (method === 'thread/start') {
        return {
          thread: { id: 'thread-created' },
          modelProvider: params.modelProvider,
          model: params.model,
        }
      }
      throw new Error(`unexpected ${method} ${JSON.stringify(params)}`)
    })
    const bindCreatedProject = vi.fn(async () => true)
    const backend = await startHeadlessCodexBackend({
      codexExecutable: '/codex',
      codexHome: '/login',
      home: '/user',
      onRequest: () => ({}),
      managedCodexRuntime,
      prepareProject: async () => ({ cwd: '/workspace', config: { 'sandbox_workspace_write.network_access': false } }),
      bindCreatedProject,
      nativeRequest: async (method, params, next) => {
        if (method === 'thread/start') {
          const catalog = (await backend.models('list', {})).providers ?? []
          const selected = codexCreationSelection(
            { providerId: 'fm-aiden', model: managedModel },
            {
              ...(typeof params.modelProvider === 'string' ? { providerId: params.modelProvider } : {}),
              ...(typeof params.model === 'string' ? { model: params.model } : {}),
            },
            catalog,
          )
          return await next({ ...params, modelProvider: selected.providerId, model: selected.model })
        }
        return await next(params)
      },
      startServer: async () => ({ request, subscribeRequests: () => () => {}, close: async () => {} }) as never,
    })
    try {
      const listed = (await backend.models('list', {})).providers ?? []
      expect(codexCreationSelection({ providerId: 'fm-aiden', model: managedModel }, {}, listed)).toEqual({
        providerId: 'fm-aiden',
        model: managedModel,
      })
      expect(codexCreationSelection({}, { providerId: 'fm-aiden' }, listed)).toEqual({
        providerId: 'fm-aiden',
        model: managedModel,
      })

      const prepared = await backend.prepareChannelSession(
        {
          operationId: 'channel:dm:start',
          providerId: 'fm-aiden',
          model: managedModel,
          projectId: 'project-1',
          execution: {},
        },
        async () => true,
        () => true,
      )
      expect(prepared).toEqual({ state: 'prepared', sessionId: 'thread-created' })
      expect(connect).toHaveBeenCalledWith('fm-aiden', managedModel, expect.any(AbortSignal))
      expect(bindCreatedProject).toHaveBeenCalledWith('thread-created', 'project-1', expect.any(Function))
      expect(request).toHaveBeenCalledWith(
        'thread/start',
        expect.objectContaining({
          cwd: '/workspace',
          modelProvider: 'fm-aiden',
          model: managedModel,
          config: {
            'sandbox_workspace_write.network_access': false,
            'model_providers.fm-aiden': {
              name: 'FakeModel Aiden',
              base_url: 'http://127.0.0.1:24861/v1',
              wire_api: 'responses',
              http_headers: { authorization: 'Bearer fm-secret' },
            },
          },
        }),
      )
    } finally {
      await backend.close()
    }
    expect(dispose).toHaveBeenCalledOnce()
  })
})
