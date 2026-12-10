import { expect, it, vi } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { channelManagedExternalServices } from '../packages/cli/src/launcher/channel-managed-external-service.js'
import { channelExternalCatalog } from '../packages/cli/src/launcher/channel-external-catalog.js'

it('projects only admitted gateway models into DSH without changing the saved configuration', async () => {
  const config = createDefaultHomeConfig()
  const dispose = vi.fn()
  const connect = vi.fn(async () => ({
    baseUrl: 'http://127.0.0.1:12345/v1',
    headers: { authorization: 'Bearer synthetic-lease' },
    protocols: ['openai-responses'],
    dispose,
  }))
  const result = await channelManagedExternalServices({
    config,
    runtime: 'dsh',
    selections: [{ providerId: 'managed', model: 'qualified/model' }],
    managed: id => id === 'managed',
    connect,
  })
  expect(config.providers).toEqual([])
  expect(JSON.stringify(config).includes('synthetic-lease')).toBe(false)
  expect(result.config.providers).toMatchObject([{
    id: 'managed',
    protocols: ['openai-responses'],
    models: { dsh: ['qualified/model'] },
  }])
  expect(result.config.environmentVariables.some(entry => entry.value === 'synthetic-lease')).toBe(true)
  expect(dispose).not.toHaveBeenCalled()
  result.dispose()
  result.dispose()
  expect(dispose).toHaveBeenCalledOnce()
})

it('keeps additional admitted gateway headers inside the transient worker configuration', async () => {
  const config = createDefaultHomeConfig()
  const dispose = vi.fn()
  const projected = await channelManagedExternalServices({
    config,
    runtime: 'dsh',
    selections: [{ providerId: 'managed', model: 'model' }],
    managed: () => true,
    connect: async () => ({
      baseUrl: 'https://fixture.example/v1',
      headers: { authorization: 'Bearer fixture-key', extra: 'private-header' },
      protocols: ['openai-responses'],
      dispose,
    }),
  })
  expect(config.providers).toEqual([])
  expect(projected.config.providers).toMatchObject([{
    runtimeOptions: { codex: { http_headers: { extra: 'private-header' } } },
  }])
  projected.dispose()
  expect(dispose).toHaveBeenCalledOnce()
})

it('projects admitted managed services into AGY with slash model IDs and custom headers', async () => {
  const config = createDefaultHomeConfig()
  const dispose = vi.fn()
  const modelId = 'fm-27301c28f5518f61aa8099a3/aiden/aiden-fengzili-4188/gemini-4-neon'
  const result = await channelManagedExternalServices({
    config,
    runtime: 'agy',
    selections: [{ providerId: 'fm-aiden', model: modelId }],
    managed: id => id === 'fm-aiden',
    connect: async () => ({
      baseUrl: 'http://127.0.0.1:12345/v1',
      headers: { authorization: 'Bearer synthetic-agy-lease', 'x-trace': 'scoped' },
      protocols: ['openai-responses'],
      dispose,
    }),
  })
  expect(config.providers).toEqual([])
  expect(result.config.providers).toMatchObject([{
    id: 'fm-aiden',
    protocols: ['openai-responses'],
    models: { agy: [modelId] },
    runtimeOptions: { codex: { http_headers: { 'x-trace': 'scoped' } } },
  }])
  expect(dispose).not.toHaveBeenCalled()
  result.dispose()
  expect(dispose).toHaveBeenCalledOnce()
})

it('does not project unauthorized runtimes or arbitrary non-bearer connection headers', async () => {
  const config = createDefaultHomeConfig()
  const dispose = vi.fn()
  const connect = vi.fn(async () => ({
    baseUrl: 'http://127.0.0.1:12345/v1',
    headers: { 'x-secret': 'token' },
    dispose,
  }))
  await expect(channelManagedExternalServices({
    config,
    runtime: 'claude-code',
    selections: [{ providerId: 'managed', model: 'model' }],
    managed: () => true,
    connect,
  })).rejects.toThrow('MODEL_SERVICE_UNAVAILABLE')
  expect(connect).not.toHaveBeenCalled()
  await expect(channelManagedExternalServices({
    config,
    runtime: 'dsh',
    selections: [{ providerId: 'managed', model: 'model' }],
    managed: () => true,
    connect,
  })).rejects.toThrow('MODEL_SERVICE_UNAVAILABLE')
  await expect(channelManagedExternalServices({
    config,
    runtime: 'agy',
    selections: [{ providerId: 'managed', model: 'model' }],
    managed: () => true,
    connect,
  })).rejects.toThrow('MODEL_SERVICE_UNAVAILABLE')
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('supports an admitted unauthenticated loopback gateway without permitting remote unauthenticated endpoints', async () => {
  const dispose = vi.fn()
  const input = {
    config: createDefaultHomeConfig(),
    runtime: 'dsh' as const,
    selections: [{ providerId: 'managed', model: 'model' }],
    managed: () => true,
  }
  const result = await channelManagedExternalServices({
    ...input,
    connect: async () => ({ baseUrl: 'http://127.0.0.1:12345/v1', headers: {}, dispose }),
  })
  expect(result.config.providers).toMatchObject([{ id: 'managed', protocols: ['openai-responses'] }])
  expect(result.config.environmentVariables.some(entry => entry.value === 'cordisx-local-gateway')).toBe(true)
  result.dispose()
  await expect(channelManagedExternalServices({
    ...input,
    connect: async () => ({ baseUrl: 'https://example.test/v1', headers: {}, dispose }),
  })).rejects.toThrow('MODEL_SERVICE_UNAVAILABLE')
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('releases a gateway lease when authorization is withdrawn during acquisition', async () => {
  const dispose = vi.fn()
  let checks = 0
  await expect(channelManagedExternalServices({
    config: createDefaultHomeConfig(),
    runtime: 'dsh',
    selections: [{ providerId: 'managed', model: 'model' }],
    managed: () => true,
    beforeConnect: async () => ++checks === 1,
    connect: async () => ({
      baseUrl: 'http://127.0.0.1:12345/v1',
      headers: { authorization: 'Bearer lease' },
      dispose,
    }),
  })).rejects.toThrow('EXTERNAL_AUTHORITY_CHANGED')
  expect(dispose).toHaveBeenCalledOnce()
})

it('does not merge differently authorized model leases into one worker credential', async () => {
  const dispose = vi.fn()
  await expect(channelManagedExternalServices({
    config: createDefaultHomeConfig(),
    runtime: 'dsh',
    selections: [{ providerId: 'managed', model: 'first' }, { providerId: 'managed', model: 'second' }],
    managed: () => true,
    connect: async (_id, model) => ({
      baseUrl: 'http://127.0.0.1:12345/v1',
      headers: { authorization: `Bearer synthetic-${model}` },
      dispose,
    }),
  })).rejects.toThrow('MODEL_SERVICE_UNAVAILABLE')
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('lists admitted managed providers for DSH and AGY and does not admit unmanaged catalog entries', async () => {
  const input = {
    cwd: '/tmp',
    bridge: () => undefined,
    nativeRequest: vi.fn() as never,
    external: {
      config: async () => createDefaultHomeConfig(),
      env: {},
      managed: (id: string) => id === 'managed',
      connect: vi.fn(),
    },
    models: async () => ({
      providers: [
        { providerId: 'managed', models: [{ id: 'model' }] },
        { providerId: 'unmanaged', models: [{ id: 'model' }] },
      ],
    }),
  }
  expect(await channelExternalCatalog(input, 'dsh')).toMatchObject({
    providers: [{ providerId: 'managed', managed: true, models: [{ id: 'model' }] }],
  })
  expect(await channelExternalCatalog(input, 'agy')).toMatchObject({
    status: 'ok',
    agyNativeStatus: 'permission-required',
    providers: [{ providerId: 'managed', managed: true, models: [{ id: 'model' }] }],
  })
})
