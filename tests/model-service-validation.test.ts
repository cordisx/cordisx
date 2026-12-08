import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig, parseHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  availableHeadlessModelServices,
  prepareHeadlessModelServices,
} from '../packages/cli/src/launcher/headless-model-services.js'
import { projectModelServicesToCodex } from '../packages/cli/src/launcher/model-service-projection.js'
import { readModelServices, saveModelServices } from '../packages/cli/src/launcher/model-service-store.js'
import {
  isSelfLoopingModelServiceEndpoint,
  validateModelServiceConfiguration,
} from '../packages/cli/src/launcher/model-service-validation.js'
import { startServiceModelApi } from '../packages/cli/src/launcher/service-model-api.js'
import type { ManagedServiceNativeActivation } from '../packages/cli/src/launcher/managed-service-plugin-lifecycle.js'
import { prepareSharedTerminalService } from '../packages/cli/src/cli/terminal-shared-service.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function createHome(extra: Record<string, unknown> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-aiden-preview-'))
  tempDirs.push(dir)
  const configPath = path.join(dir, 'config.json')
  await writeFile(configPath, JSON.stringify({ ...createDefaultHomeConfig(), ...extra }, null, 2))
  return { dir, configPath }
}

describe('aiden-preview self-loop and missing-env model-service validation', () => {
  it('detects loopback self-loop endpoints across localhost, 127.0.0.1, and [::1]', () => {
    expect(isSelfLoopingModelServiceEndpoint('http://127.0.0.1:18398/v1', [18398])).toBe(true)
    expect(isSelfLoopingModelServiceEndpoint('http://localhost:18398/v1', [18398])).toBe(true)
    expect(isSelfLoopingModelServiceEndpoint('http://[::1]:18398/v1', [18398])).toBe(true)
    expect(isSelfLoopingModelServiceEndpoint('http://127.0.0.1:19999/v1', [18398])).toBe(false)
    expect(isSelfLoopingModelServiceEndpoint('https://api.example.com/v1', [18398])).toBe(false)
  })

  it('rejects saving a self-looping aiden-preview model service and reports diagnostics on read', async () => {
    const { dir, configPath } = await createHome()
    await mkdir(path.join(dir, 'run', 'model-api', 'default'), { recursive: true })
    await writeFile(
      path.join(dir, 'run', 'model-api', 'default', 'server.json'),
      JSON.stringify({ pid: process.pid, profileId: 'default', baseUrl: 'http://127.0.0.1:18398/v1' }),
    )

    const initial = await readModelServices(configPath, {})
    expect(initial.status).toBe('ok')
    if (initial.status !== 'ok') return

    const rejected = await saveModelServices(configPath, {
      expectedRevision: initial.revision,
      services: [{
        id: 'aiden-preview',
        displayName: 'Aiden (隔离预览)',
        baseUrl: 'http://127.0.0.1:18398/v1',
        protocols: ['openai-responses'],
        codexModels: ['aiden::gpt-6.1-terra'],
        claudeModels: [],
        enabled: true,
      }],
    })
    expect(rejected).toMatchObject({ status: 'rejected', code: 'invalid' })
    if (rejected.status === 'rejected') {
      expect(rejected.message).toMatch(/self-loop|CordisX model API/iu)
    }

    // Also diagnose pre-existing broken config cleanly on read (both self-loop + missing env var)
    await writeFile(
      configPath,
      JSON.stringify({
        ...createDefaultHomeConfig(),
        providers: [{
          id: 'aiden-preview',
          kind: 'model-service',
          displayName: 'Aiden (隔离预览)',
          baseUrl: 'http://127.0.0.1:18398/v1',
          apiKeyEnv: 'CORDISX_MODEL_SERVICE_AIDEN_PREVIEW_KEY',
          protocols: ['openai-responses'],
          models: { codex: ['aiden::gpt-6.1-terra'] },
        }],
      }),
    )
    const diagnosed = await readModelServices(configPath, {})
    expect(diagnosed.status).toBe('ok')
    if (diagnosed.status !== 'ok') return
    expect(diagnosed.services[0]?.keyConfigured).toBe(false)
    expect(diagnosed.services[0]?.validationIssues?.map(issue => issue.code)).toEqual([
      'self-loop-endpoint',
      'missing-environment-variable',
    ])
  })

  it('excludes self-looping aiden-preview from headless, Codex projection, terminal prep, and service model API', async () => {
    const { dir, configPath } = await createHome({
      providers: [{
        id: 'aiden-preview',
        kind: 'model-service',
        displayName: 'Aiden (隔离预览)',
        baseUrl: 'http://127.0.0.1:18398/v1',
        apiKeyEnv: 'CORDISX_MODEL_SERVICE_AIDEN_PREVIEW_KEY',
        protocols: ['openai-responses'],
        models: { codex: ['aiden::gpt-6.1-terra'] },
      }, {
        id: 'upstream-ok',
        kind: 'model-service',
        displayName: 'Upstream OK',
        baseUrl: 'https://upstream.example.test/v1',
        apiKeyEnv: 'UPSTREAM_OK_KEY',
        protocols: ['openai-responses'],
        models: { codex: ['gpt-6.1-sol'] },
        runtimeOptions: { codex: { env_http_headers: { 'X-Org': 'UPSTREAM_ORG_KEY' } } },
      }],
      environmentVariables: [
        { name: 'CORDISX_MODEL_SERVICE_AIDEN_PREVIEW_KEY', value: 'preview-key', enabled: true },
        { name: 'UPSTREAM_OK_KEY', value: 'upstream-key', enabled: true },
      ],
    })
    const config = parseHomeConfig(JSON.parse(await readFile(configPath, 'utf8')))

    // 1. Validate structured issues for missing header env var on upstream-ok
    const upstreamIssues = validateModelServiceConfiguration({
      provider: config.providers[1] as Extract<typeof config.providers[number], { kind: 'model-service' }>,
      config,
      environment: {},
      selfPorts: [18398],
    })
    expect(upstreamIssues).toEqual([
      expect.objectContaining({ code: 'missing-environment-variable', variable: 'UPSTREAM_ORG_KEY' }),
    ])

    // 2. Headless availability filters self-looping aiden-preview AND missing-header upstream-ok with distinct codes
    const prepared = prepareHeadlessModelServices(config, { CORDISX_MODEL_API_PORT: '18398' })
    const codes: string[] = []
    const available = availableHeadlessModelServices(prepared, prepared.environment, code => codes.push(code))
    expect(available).toEqual([])
    expect(codes).toEqual([
      'HEADLESS_MODEL_SERVICE_SELF_LOOP:aiden-preview',
      'HEADLESS_MODEL_SERVICE_CREDENTIAL_UNAVAILABLE:upstream-ok',
    ])

    // 3. Codex config projection skips self-looping aiden-preview with diagnostic
    const codexHome = path.join(dir, 'codex-home')
    await mkdir(codexHome, { recursive: true })
    const projected = await projectModelServicesToCodex(config.providers, codexHome, {
      environment: { CORDISX_MODEL_API_PORT: '18398' },
    })
    expect(projected.providerIds).toEqual(['upstream-ok'])
    expect(projected.diagnostics).toContainEqual({
      appId: 'codex',
      providerId: 'aiden-preview',
      code: 'self-loop-endpoint',
    })

    // 4. Terminal shared service rejects both self-loop and missing header env var explicitly
    expect(() =>
      prepareSharedTerminalService(config, 'codex', 'aiden-preview', 'aiden::gpt-6.1-terra', {
        CORDISX_MODEL_API_PORT: '18398',
      })
    ).toThrow(/points back to this CordisX model API endpoint/u)
    expect(() => prepareSharedTerminalService(config, 'codex', 'upstream-ok', 'gpt-6.1-sol', {})).toThrow(
      /UPSTREAM_ORG_KEY/u,
    )

    // 5. Service Model API hides self-looping service pointing at its own actual listening port
    const activation = { nativeProviderIds: [] } as unknown as ManagedServiceNativeActivation
    const api = await startServiceModelApi({
      homeDir: dir,
      configPath,
      profileId: 'preview',
      environment: { CORDISX_MODEL_API_PORT: '0' },
      activation,
    })
    try {
      const actualPort = Number(new URL(api.baseUrl).port)
      await writeFile(
        configPath,
        JSON.stringify({
          ...createDefaultHomeConfig(),
          providers: [{
            id: 'aiden-preview',
            kind: 'model-service',
            displayName: 'Aiden (隔离预览)',
            baseUrl: `http://127.0.0.1:${actualPort}/v1`,
            apiKeyEnv: 'CORDISX_MODEL_SERVICE_AIDEN_PREVIEW_KEY',
            protocols: ['openai-responses'],
            models: { codex: ['aiden::gpt-6.1-terra'] },
          }],
          environmentVariables: [{ name: 'CORDISX_MODEL_SERVICE_AIDEN_PREVIEW_KEY', value: 'k', enabled: true }],
        }),
      )
      const listed = await api.catalog()
      expect(listed.some(item => item.providerId === 'aiden-preview')).toBe(false)
    } finally {
      await api.close()
    }
  })
})
