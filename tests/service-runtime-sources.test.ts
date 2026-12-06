import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ManagementOverlayStore } from '../packages/cli/src/model-catalog/management-overlay.js'
import { serviceRuntimeSources } from '../packages/cli/src/cli/service-runtime-sources.js'

it('combines CordisX-managed services and admitted native sources without exposing credentials', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-runtime-sources-'))
  const configPath = path.join(root, 'config.json')
  const config = createDefaultHomeConfig()
  await writeFile(
    configPath,
    JSON.stringify({
      ...config,
      apps: {
        codex: {
          defaultProfile: 'default',
          profiles: {
            default: {
              ...config.apps.codex!.profiles.default!,
              configModelCatalogs: { native: 'models.json', missing: 'models.json', incompatible: 'models.json' },
            },
          },
        },
      },
    }),
  )
  await writeFile(
    path.join(root, 'models.json'),
    JSON.stringify({
      models: ['zulu', 'blocked', 'allowed', 'alpha', 'pinned'].map(slug => ({ slug })),
    }),
  )
  const nativeConfig = [
    'model_provider = "native"',
    'model = "alpha"',
    '[model_providers.native]',
    'name = "Native source"',
    'wire_api = "responses"',
    'base_url = "https://native.example/v1"',
    'experimental_bearer_token = "fixture-secret"',
    '[model_providers.native.http_headers]',
    'extra = "fixture-private-header"',
    '[model_providers.missing]',
    'wire_api = "responses"',
    'base_url = "https://missing.example/v1"',
    'env_key = "MISSING_KEY"',
    '[model_providers.incompatible]',
    'wire_api = "chat-completions"',
    'base_url = "https://incompatible.example/v1"',
    'experimental_bearer_token = "fixture-secret"',
  ].join('\n')
  await writeFile(path.join(root, 'config.toml'), nativeConfig)
  const preferences = new ManagementOverlayStore(async () => {}, {
    schemaVersion: 3,
    revision: 1,
    bindings: [{
      bindingRef: 'codex-config:native',
      revision: '1',
      providerFavorite: false,
      entries: [{ id: 'blocked', blocked: true }, { id: 'pinned', blocked: false, pinRank: 1 }],
    }],
  })
  const managed = {
    catalog: async () => [{ providerId: 'managed', models: [{ id: 'model', label: 'Model' }] }],
    owns: (id: string) => id === 'managed',
    connect: async () => ({ baseUrl: 'https://managed.example/v1', headers: {}, dispose() {} }),
  }
  const authority = serviceRuntimeSources({
    managed,
    configPath,
    codexHome: root,
    profileId: 'default',
    environment: {},
    preferences,
  })
  try {
    const catalog = await authority.catalog()
    expect(catalog.map(item => item.providerId)).toEqual(['managed', 'native'])
    expect(catalog[1]!.models.map(item => item.id)).toEqual(['pinned', 'zulu', 'allowed', 'alpha'])
    expect(JSON.stringify(catalog)).not.toMatch(/fixture-secret|fixture-private-header|native\.example/u)
    const effective = { native: { wire_api: 'responses', base_url: 'https://native.example/v1' } }
    const codex = await authority.nativeCodexCatalog!(effective, {})
    expect(codex.map(entry => [entry.providerId, entry.models.map(model => model.id)])).toEqual([
      ['native', ['pinned', 'zulu', 'allowed', 'alpha']],
    ])
    expect(codex[0]?.defaultModelId).toBe('alpha')
    expect(JSON.stringify(codex)).not.toMatch(/fixture-secret|fixture-private-header|native\.example/u)
    expect(
      await authority.nativeCodexCatalog!(
        { native: { ...effective.native, base_url: 'https://different.example/v1' } },
        {},
      ),
    ).toEqual([])
    expect(await authority.nativeCodexCatalog!({}, {})).toEqual([])
    expect(authority.owns('native')).toBe(true)
    const connection = await authority.connect('native', 'allowed', new AbortController().signal)
    expect(connection.headers).toEqual({ authorization: 'Bearer fixture-secret', extra: 'fixture-private-header' })
    await expect(authority.connect('native', 'blocked', new AbortController().signal)).rejects.toThrow(
      'MODEL_SERVICE_UNAVAILABLE',
    )
    await writeFile(
      path.join(root, 'config.toml'),
      nativeConfig.replace('wire_api = "responses"', 'wire_api = "chat-completions"'),
    )
    await expect(authority.connect('native', 'allowed', new AbortController().signal)).rejects.toThrow(
      'MODEL_SERVICE_UNAVAILABLE',
    )
    expect((await authority.catalog()).map(item => item.providerId)).toEqual(['managed'])
    expect(authority.owns('native')).toBe(false)

    const withSavedCredentials = JSON.parse(await readFile(configPath, 'utf8'))
    withSavedCredentials.environmentVariables = [{ name: 'NATIVE_KEY', value: 'owner-secret', enabled: true }]
    await writeFile(configPath, JSON.stringify(withSavedCredentials))
    await writeFile(
      path.join(root, 'config.toml'),
      nativeConfig.replace('experimental_bearer_token = "fixture-secret"', 'env_key = "NATIVE_KEY"'),
    )
    expect(await authority.nativeCodexCredentialNames!()).toEqual(['NATIVE_KEY'])
    expect(await authority.nativeCodexCatalog!(effective, { NATIVE_KEY: 'different-owner' })).toEqual([])
    expect((await authority.nativeCodexCatalog!(effective, { NATIVE_KEY: 'owner-secret' })).map(row => row.providerId))
      .toEqual(['native'])
    withSavedCredentials.environmentVariables[0].enabled = false
    await writeFile(configPath, JSON.stringify(withSavedCredentials))
    expect(await authority.nativeCodexCatalog!(effective, { NATIVE_KEY: 'owner-secret' })).toEqual([])
    expect(await authority.nativeCodexCredentialNames!()).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
