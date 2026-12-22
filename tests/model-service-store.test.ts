import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  parseModelServicesSaveRequest,
  readModelServices,
  saveModelServices,
} from '../packages/cli/src/launcher/model-service-store.js'
import { modelServiceKeyEnv } from '../packages/cli/src/model-service-contracts.js'

async function home(extra: Record<string, unknown> = {}): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-model-service-store-'))
  await mkdir(root, { recursive: true, mode: 0o700 })
  const configPath = path.join(root, 'config.json')
  await writeFile(configPath, JSON.stringify({ ...createDefaultHomeConfig(), ...extra }), { mode: 0o600 })
  return configPath
}

const gateway = {
  id: 'gw-a',
  kind: 'cli-proxy-api',
  displayName: 'Gateway',
  baseUrl: 'http://127.0.0.1:8317/v1',
  apiKeyEnv: 'CLIPROXY_A_API_KEY',
}

const input = {
  id: 'sub2tok',
  displayName: 'sub2tok',
  baseUrl: 'https://api.sub2tok.com',
  protocols: ['anthropic-messages', 'openai-responses'] as const,
  codexModels: ['gpt-6.1-sol'],
  claudeModels: ['claude-opus-5-5'],
  enabled: true,
}

describe('model service store', () => {
  it('preserves other adapter model lists when Codex and Claude fields are edited', async () => {
    const configPath = await home({
      providers: [{
        id: 'shared',
        kind: 'model-service',
        displayName: 'Shared',
        baseUrl: 'https://example.test',
        apiKeyEnv: 'SHARED_API_KEY',
        protocols: ['openai-responses'],
        models: { codex: ['old-codex'], claude: ['old-claude'], gemini: ['gemini-model'] },
      }],
    })
    const before = await readModelServices(configPath, {})
    if (before.status !== 'ok') throw new Error('fixture read failed')
    const result = await saveModelServices(configPath, {
      expectedRevision: before.revision,
      services: [{ ...input, id: 'shared', displayName: 'Renamed', codexModels: ['new-codex'], claudeModels: [] }],
    })
    expect(result.status).toBe('applied')
    const written = JSON.parse(await readFile(configPath, 'utf8')) as { providers: Array<{ models: unknown }> }
    expect(written.providers[0]!.models).toEqual({ codex: ['new-codex'], gemini: ['gemini-model'] })
  })

  it('preserves exact response aliases only while the provider endpoint and key remain unchanged', async () => {
    const provider = {
      id: input.id,
      kind: 'model-service',
      displayName: input.displayName,
      baseUrl: input.baseUrl,
      apiKeyEnv: 'TEST_KEY',
      protocols: [...input.protocols],
      models: { codex: input.codexModels },
      responseModelAliases: { 'gpt-6.1-sol': ['fixture/upstream'] },
    }
    const configPath = await home({ providers: [provider] })
    const first = await readModelServices(configPath, {}) as { revision: string }
    expect(await saveModelServices(configPath, { expectedRevision: first.revision, services: [input] }))
      .toMatchObject({ status: 'applied' })
    expect(JSON.parse(await readFile(configPath, 'utf8')).providers[0].responseModelAliases)
      .toEqual(provider.responseModelAliases)
    const second = await readModelServices(configPath, {}) as { revision: string }
    expect(
      await saveModelServices(configPath, {
        expectedRevision: second.revision,
        services: [{ ...input, baseUrl: 'https://other.example/v1' }],
      }),
    ).toMatchObject({ status: 'applied' })
    expect(JSON.parse(await readFile(configPath, 'utf8')).providers[0].responseModelAliases).toBeUndefined()
  })
  it('adds a service, stores its key write-only, and keeps gateway providers', async () => {
    const configPath = await home({ providers: [gateway] })
    const empty = await readModelServices(configPath, {})
    expect(empty).toEqual({ status: 'ok', revision: expect.any(String), services: [] })

    const saved = await saveModelServices(configPath, {
      expectedRevision: (empty as { revision: string }).revision,
      services: [{ ...input, apiKey: 'sk-secret' }],
    })
    expect(saved).toEqual({ status: 'applied', applies: 'app-restart', revision: expect.any(String) })

    const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
      providers: Array<Record<string, unknown>>
      environmentVariables: Array<Record<string, unknown>>
    }
    expect(stored.providers.map(provider => provider.id)).toEqual(['gw-a', 'sub2tok'])
    expect(stored.providers[1]).toEqual(expect.objectContaining({
      kind: 'model-service',
      apiKeyEnv: modelServiceKeyEnv('sub2tok'),
      models: { codex: ['gpt-6.1-sol'], claude: ['claude-opus-5-5'] },
    }))
    expect(stored.environmentVariables).toEqual([
      expect.objectContaining({ name: 'CORDISX_MODEL_SERVICE_SUB2TOK_KEY', value: 'sk-secret', enabled: true }),
    ])

    const read = await readModelServices(configPath, {})
    expect(read.status === 'ok' && read.services).toEqual([
      expect.objectContaining({ id: 'sub2tok', keyConfigured: true, codexModels: ['gpt-6.1-sol'] }),
    ])
    expect(JSON.stringify(read)).not.toContain('sk-secret')
  })

  it('keeps the existing key and variable name when an edit leaves the key empty', async () => {
    const configPath = await home({
      providers: [{
        id: 'manual',
        kind: 'model-service',
        displayName: 'Manual',
        baseUrl: 'https://manual.example.com',
        apiKeyEnv: 'MY_OWN_KEY',
        protocols: ['openai-responses'],
      }],
    })
    const before = await readModelServices(configPath, { MY_OWN_KEY: 'from-shell' })
    expect(before.status === 'ok' && before.services[0]!.keyConfigured).toBe(true)
    await saveModelServices(configPath, {
      expectedRevision: (before as { revision: string }).revision,
      services: [{ ...input, id: 'manual', displayName: 'Renamed', protocols: ['openai-responses'], claudeModels: [] }],
    })
    const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
      providers: Array<Record<string, unknown>>
      environmentVariables: unknown[]
    }
    expect(stored.providers[0]).toEqual(expect.objectContaining({ displayName: 'Renamed', apiKeyEnv: 'MY_OWN_KEY' }))
    expect(stored.environmentVariables).toEqual([])
  })

  it('preserves newer runtime catalogs and protocols when an older client edits a service', async () => {
    const configPath = await home()
    const first = await readModelServices(configPath, {}) as { revision: string }
    const saved = await saveModelServices(configPath, {
      expectedRevision: first.revision,
      services: [{
        ...input,
        protocols: ['openai-responses', 'google-generative-ai'],
        runtimeProtocols: { agy: 'google-generative-ai', dsh: 'openai-responses' },
        sharedModels: ['shared-model'],
        agyModels: ['gemini-model'],
        dshModels: ['dsh-model'],
      }],
    }) as { revision: string }
    expect(
      await saveModelServices(configPath, {
        expectedRevision: saved.revision,
        services: [{ ...input, protocols: ['openai-responses'] }],
      }),
    ).toMatchObject({ status: 'applied' })
    const read = await readModelServices(configPath, {})
    expect(read.status === 'ok' && read.services[0]).toMatchObject({
      protocols: ['openai-responses', 'google-generative-ai'],
      runtimeProtocols: { agy: 'google-generative-ai', dsh: 'openai-responses' },
      sharedModels: ['shared-model'],
      agyModels: ['gemini-model'],
      dshModels: ['dsh-model'],
    })
    const revision = (read as { revision: string }).revision
    expect(
      await saveModelServices(configPath, {
        expectedRevision: revision,
        services: [{
          ...input,
          protocols: ['openai-responses'],
          runtimeProtocols: {},
          sharedModels: [],
          agyModels: [],
          dshModels: [],
        }],
      }),
    ).toMatchObject({ status: 'applied' })
    const cleared = await readModelServices(configPath, {})
    expect(cleared.status === 'ok' && cleared.services[0]).toMatchObject({
      protocols: ['openai-responses'],
      sharedModels: [],
      agyModels: [],
      dshModels: [],
    })
  })

  it('keeps credentials and unrelated variables when a service is renamed or deleted', async () => {
    const configPath = await home({
      providers: [{ ...gateway, apiKeyEnv: 'CORDISX_MODEL_SERVICE_SUB2TOK_KEY' }],
      environmentVariables: [
        { name: 'MY_OWN_KEY', value: 'mine', enabled: true },
        { name: 'CORDISX_MODEL_SERVICE_OTHER_KEY', value: 'other-consumer', enabled: false, description: 'keep' },
      ],
    })
    const first = await readModelServices(configPath, {}) as { revision: string }
    // Add the service with an independent key, then introduce a second reader as a
    // separate configuration edit, matching a plugin/client configured later.
    const initial = JSON.parse(await readFile(configPath, 'utf8'))
    initial.providers[0].apiKeyEnv = 'CLIPROXY_A_API_KEY'
    await writeFile(configPath, JSON.stringify(initial))
    const added = await saveModelServices(configPath, {
      expectedRevision: first.revision,
      services: [{ ...input, apiKey: 'sk-secret' }],
    }) as { revision: string }
    const shared = JSON.parse(await readFile(configPath, 'utf8'))
    shared.providers[0].apiKeyEnv = modelServiceKeyEnv(input.id)
    await writeFile(configPath, JSON.stringify(shared))
    const renamed = await saveModelServices(configPath, {
      expectedRevision: added.revision,
      services: [{ ...input, displayName: 'Renamed' }],
    }) as { revision: string }
    await saveModelServices(configPath, { expectedRevision: renamed.revision, services: [] })
    const stored = JSON.parse(await readFile(configPath, 'utf8')) as {
      providers: Array<{ id: string; apiKeyEnv: string }>
      environmentVariables: Array<{ name: string; value: string; enabled: boolean; description?: string }>
    }
    expect(stored.providers).toEqual([
      expect.objectContaining({ id: gateway.id, apiKeyEnv: modelServiceKeyEnv(input.id) }),
    ])
    expect(stored.environmentVariables).toEqual([
      { name: 'MY_OWN_KEY', value: 'mine', enabled: true },
      { name: 'CORDISX_MODEL_SERVICE_OTHER_KEY', value: 'other-consumer', enabled: false, description: 'keep' },
      expect.objectContaining({ name: modelServiceKeyEnv(input.id), value: 'sk-secret', enabled: true }),
    ])
  })

  it('fences stale key edits but does not conflict on unrelated environment changes', async () => {
    const configPath = await home()
    const empty = await readModelServices(configPath, {}) as { revision: string }
    const created = await saveModelServices(configPath, {
      expectedRevision: empty.revision,
      services: [{ ...input, apiKey: 'first' }],
    }) as { revision: string }
    const stale = created.revision
    const second = await saveModelServices(configPath, {
      expectedRevision: stale,
      services: [{ ...input, apiKey: 'second' }],
    }) as { revision: string }
    expect(second.revision).not.toBe(stale)
    expect(
      await saveModelServices(configPath, {
        expectedRevision: stale,
        services: [{ ...input, apiKey: 'stale-overwrite' }],
      }),
    ).toEqual({ status: 'rejected', code: 'conflict' })
    const config = JSON.parse(await readFile(configPath, 'utf8'))
    config.environmentVariables.push({ name: 'OTHER_PLUGIN_KEY', value: 'unrelated', enabled: true })
    await writeFile(configPath, JSON.stringify(config))
    expect(
      await saveModelServices(configPath, {
        expectedRevision: second.revision,
        services: [{ ...input, displayName: 'Safe rename' }],
      }),
    ).toMatchObject({ status: 'applied' })
    const stored = JSON.parse(await readFile(configPath, 'utf8'))
    expect(stored.environmentVariables).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: modelServiceKeyEnv(input.id), value: 'second' }),
      expect.objectContaining({ name: 'OTHER_PLUGIN_KEY', value: 'unrelated' }),
    ]))
  })

  it('refuses to overwrite a pre-existing or shared credential when creating or rotating a service', async () => {
    const key = modelServiceKeyEnv(input.id)
    const configPath = await home({ environmentVariables: [{ name: key, value: 'other-consumer', enabled: true }] })
    const empty = await readModelServices(configPath, {}) as { revision: string }
    expect(
      await saveModelServices(configPath, {
        expectedRevision: empty.revision,
        services: [{ ...input, apiKey: 'new' }],
      }),
    ).toMatchObject({ status: 'rejected', code: 'invalid' })
    expect(JSON.parse(await readFile(configPath, 'utf8')).environmentVariables[0].value).toBe('other-consumer')
  })

  it('refuses a stale revision and an invalid service without writing', async () => {
    const configPath = await home()
    expect(await saveModelServices(configPath, { expectedRevision: 'stale', services: [input] })).toEqual({
      status: 'rejected',
      code: 'conflict',
    })
    const read = await readModelServices(configPath, {})
    const revision = (read as { revision: string }).revision
    const invalid = await saveModelServices(configPath, {
      expectedRevision: revision,
      services: [{ ...input, baseUrl: 'http://api.sub2tok.com' }],
    })
    expect(invalid).toEqual(expect.objectContaining({ status: 'rejected', code: 'invalid' }))
    expect(await saveModelServices(configPath, { expectedRevision: revision, services: [input, input] }))
      .toEqual(expect.objectContaining({ status: 'rejected', code: 'invalid' }))
    expect((await readModelServices(configPath, {}) as { services: unknown[] }).services).toEqual([])
  })

  it('accepts only the documented save request shape from the renderer', () => {
    expect(parseModelServicesSaveRequest({ expectedRevision: 'r', services: [input] })).toEqual({
      expectedRevision: 'r',
      services: [input],
    })
    expect(parseModelServicesSaveRequest({ expectedRevision: 'r', services: [{ ...input, apiKeyEnv: 'X' }] }))
      .toBeUndefined()
    expect(parseModelServicesSaveRequest({ expectedRevision: 'r', services: [{ ...input, protocols: ['grpc'] }] }))
      .toBeUndefined()
    expect(parseModelServicesSaveRequest({ expectedRevision: 'r', services: [{ ...input, agyModels: [1] }] }))
      .toBeUndefined()
    expect(parseModelServicesSaveRequest({
      expectedRevision: 'r',
      services: [{ ...input, runtimeProtocols: { agy: 'anthropic-messages' } }],
    })).toBeUndefined()
    expect(parseModelServicesSaveRequest({ services: [] })).toBeUndefined()
  })

  it('persists, clears, and validates custom selectorBrand and raster icon overrides', async () => {
    const configPath = await home()
    const initial = await readModelServices(configPath, {})
    if (initial.status !== 'ok') throw new Error('fixture read failed')
    const validIcon = {
      kind: 'raster-image' as const,
      image: {
        $schema:
          'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/raster-image-snapshot.v1.schema.json',
        contract: 'cordisx.raster-image-snapshot/v1' as const,
        schemaVersion: 1 as const,
        mediaType: 'image/png' as const,
        encoding: 'base64' as const,
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg==',
        width: 1,
        height: 1,
      },
    }
    const saved = await saveModelServices(configPath, {
      expectedRevision: initial.revision,
      services: [{ ...input, selectorBrand: 'ark', icon: validIcon }],
    })
    expect(saved.status).toBe('applied')
    const afterSave = await readModelServices(configPath, {})
    expect(afterSave.status === 'ok' && afterSave.services[0]?.selectorBrand).toBe('ark')
    expect(afterSave.status === 'ok' && afterSave.services[0]?.icon).toEqual(validIcon)

    const cleared = await saveModelServices(configPath, {
      expectedRevision: (afterSave as { revision: string }).revision,
      services: [{ ...input, selectorBrand: null, icon: null }],
    })
    expect(cleared.status).toBe('applied')
    const afterClear = await readModelServices(configPath, {})
    expect(afterClear.status === 'ok' && afterClear.services[0]?.selectorBrand).toBeUndefined()
    expect(afterClear.status === 'ok' && afterClear.services[0]?.icon).toBeUndefined()

    expect(parseModelServicesSaveRequest({
      expectedRevision: 'r',
      services: [{
        ...input,
        icon: {
          ...validIcon,
          image: { ...validIcon.image, width: 512, height: 512 },
        },
      }],
    })).toBeUndefined()
  })
})
