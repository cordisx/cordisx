import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React, { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultHomeConfig, loadHomeConfig } from '../packages/cli/src/config/home-config.js'
import { prepareSharedTerminalService } from '../packages/cli/src/cli/terminal-shared-service.js'
import { codexConfigModelProviders } from '../packages/cli/src/launcher/codex-config-model-providers.js'
import type { ManagedServiceNativeActivation } from '../packages/cli/src/launcher/managed-service-plugin-lifecycle.js'
import { mergeDeclaredIntoCodexProjection } from '../packages/cli/src/launcher/model-service-projection.js'
import { readModelServices, saveModelServices } from '../packages/cli/src/launcher/model-service-store.js'
import { createServiceTerminalProvider } from '../packages/cli/src/launcher/service-terminal-provider.js'
import { managedProviderDisplay } from '../packages/cli/src/managed-provider-display.js'
import type { ModelServicesReadResult } from '../packages/cli/src/model-service-contracts.js'
import { modelBrandAssetUrl, ModelBrandIcon } from '../packages/cli/src/renderer/host-ui/ModelBrandIcon.js'
import { ModelProviderRegistry } from '../packages/cli/src/renderer/model-providers.js'
import { createManagerRendererModelServicesChannel } from '../packages/cli/src/cli/manager-renderer-model-services.js'
import { createCodexModelServices } from '../packages/cli/src/launcher/codex-model-services.js'
import { dispatchCodexSettings } from '../packages/cli/src/launcher/codex-settings-dispatch.js'
import { StandaloneModelServices } from '../packages/cli/src/renderer/standalone-model-services.js'
import type { ModelServicesSecondaryPage } from '../packages/cli/src/renderer/manager/pages/model-catalog/ModelTransferPages.js'
import { ModelServicesPage } from '../packages/cli/src/renderer/manager/pages/ModelServicesPage.js'
import { computeVisibleModelGroup } from '../packages/cli/src/renderer/manager/pages/model-catalog/UnifiedProviderCards.js'
import type {
  ModelPreferencesMap,
  ModelPreferencesReadResult,
  ModelPreferencesSaveRequest,
  ModelPreferencesSaveResult,
} from '../packages/cli/src/renderer/manager/pages/model-catalog/useModelPreferences.js'
import { reactManagerFixture } from './helpers/react-manager.js'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Unified Cross-App Model Services, ByteCloud Ark Projection, ModelHub Archival & UI Redesign', () => {
  it('encodes ark.svg and propagates brand icons & friendly titles across service-terminal-provider and remote-terminal-provider', async () => {
    const arkSvg = await readFile(new URL('../packages/cli/assets/model-brands/ark.svg', import.meta.url), 'utf8')
    const encoded = modelBrandAssetUrl(arkSvg)
    expect(encoded).toMatch(/^data:image\/svg\+xml;charset=utf-8,/u)
    expect(managedProviderDisplay('fm-bytedance-ark')).toMatchObject({
      providerId: 'fm-bytedance-ark',
      title: '字节云方舟（fakemodel）',
      selectorBrand: 'ark',
    })
    expect(managedProviderDisplay('fm-doubao')?.title).toBe('豆包工作（fakemodel）')
    expect(managedProviderDisplay('fm-aiden')?.title).toBe('Aiden（fakemodel）')
    expect(managedProviderDisplay('aiden')?.title).toBe('Aiden')

    const activation = {
      startup: {
        hasProvider: () => false,
        providerReference: () => undefined,
        targets: () => [],
      },
      startupObserver: { read: async () => ({ entries: [] }) },
      revision: 1,
      nativeProviderIds: ['fm-bytedance-ark', 'aiden'],
      subscribeNativeProviders: () => () => {},
      prepareNativeConnection: (providerId: string) => ({
        value: {
          service: { pluginId: providerId === 'aiden' ? 'aiden' : 'model-services', serviceId: 'gw', generation: 'g1' },
          endpoint: { origin: 'http://127.0.0.1:50123', apiPath: '/v1' as const, auth: { scheme: 'none' as const } },
          models: {
            generation: 'm1',
            defaultAlias: 'azure-gpt-6-2-sol',
            aliases: [
              { alias: 'azure-gpt-6-2-sol', gatewayModelId: 'fm-ns/bytedance-ark/ai/gpt-6.2-sol' },
            ],
          },
          cleanup: { authorityId: 'test' },
        },
        dispose: () => {},
      }),
    } as unknown as ManagedServiceNativeActivation

    const terminal = createServiceTerminalProvider({ activation })
    try {
      const listed = await terminal.request({ kind: 'list' })
      expect(listed.kind).toBe('list')
      if (listed.kind !== 'list') throw new Error('expected list')
      const ark = listed.providers.find(p => p.providerId === 'fm-bytedance-ark')
      const aiden = listed.providers.find(p => p.providerId === 'aiden')
      expect(ark?.title).toBe('字节云方舟（fakemodel）')
      expect(ark?.display?.selectorBrand).toBe('ark')
      expect(aiden?.title).toBe('Aiden')
      expect(aiden?.display?.icon).toMatchObject({ kind: 'raster-image' })

      // Cross-runtime prepare leases for dsh and agy
      const dshPrepared = await terminal.request({
        kind: 'prepare',
        providerId: 'fm-bytedance-ark',
        model: 'fm-ns/bytedance-ark/ai/gpt-6.2-sol',
        client: 'dsh',
      })
      expect(dshPrepared.kind).toBe('prepared')

      // Desktop App RemoteTerminalProviderClient rewrites pluginId -> 'remote-terminal-provider'
      const registry = new ModelProviderRegistry(async () => [
        {
          providerId: 'fm-bytedance-ark',
          pluginId: 'remote-terminal-provider',
          display: ark?.display,
          models: [{ id: 'bytedance-ark/ai/gpt-6.2-sol', label: 'azure-gpt-6-2-sol' }],
        },
        {
          providerId: 'fm-doubao',
          pluginId: 'remote-terminal-provider',
          models: [{ id: 'doubao/seed-2.0', label: 'Doubao-Seed-2.0-pro' }],
        },
        {
          providerId: 'aiden',
          pluginId: 'remote-terminal-provider',
          models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }],
        },
      ])
      await registry.refresh()
      const snap = registry.snapshot()
      expect(snap.providers.map(p => [p.providerId, p.title, p.selectorBrand, typeof p.icon])).toEqual([
        ['fm-bytedance-ark', '字节云方舟（fakemodel）', 'ark', 'object'],
        ['fm-doubao', '豆包工作（fakemodel）', undefined, 'object'],
        ['aiden', 'Aiden', undefined, 'object'],
      ])
    } finally {
      await terminal.close()
    }

    const fixture = reactManagerFixture()
    try {
      await fixture.render(<ModelBrandIcon brand="ark" kind="provider" />)
      expect(fixture.element('[data-selector-brand="ark"] img').getAttribute('src')).toMatch(
        /(?:ark\.svg$|^data:image\/svg\+xml)/u,
      )
    } finally {
      await fixture.dispose()
    }
  })

  it('promotes Codex providers (deepseek, opencode-go, openrouter) across all runtimes, archives ModelHub (Native Direct), and respects subsequent deletions', async () => {
    const cordisxHome = await makeTempDir('cx-promote-home-')
    const codexHome = await makeTempDir('cx-promote-codex-')
    const catalogsDir = path.join(codexHome, 'catalogs')
    await mkdir(catalogsDir, { recursive: true })

    await writeFile(
      path.join(catalogsDir, 'deepseek.json'),
      JSON.stringify({
        models: [
          {
            slug: 'deepseek-v4-pro',
            display_name: 'DeepSeek V4 Pro',
            default_reasoning_level: 'medium',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
          },
          { slug: 'deepseek-flash', display_name: 'DeepSeek Flash' },
        ],
      }),
    )
    await writeFile(
      path.join(catalogsDir, 'opencode-go.json'),
      JSON.stringify({ models: [{ slug: 'glm-5.1', display_name: 'GLM-5.1' }] }),
    )
    await writeFile(
      path.join(catalogsDir, 'openrouter.json'),
      JSON.stringify({ models: [{ slug: 'openai/gpt-5.4', display_name: 'OpenAI: GPT-5.4' }] }),
    )
    await writeFile(
      path.join(catalogsDir, 'modelhub.json'),
      JSON.stringify({ models: [{ slug: 'ep-retired', display_name: 'Retired ModelHub' }] }),
    )

    await writeFile(
      path.join(codexHome, 'config.toml'),
      [
        'model_provider = "openai"',
        'model = "gpt-5.4"',
        '',
        '[model_providers.deepseek]',
        'name = "deepseek"',
        'base_url = "https://api.deepseek.com/"',
        'wire_api = "responses"',
        'experimental_bearer_token = "fixture-deepseek-secret"',
        'requires_openai_auth = false',
        '',
        '[model_providers.opencode-go]',
        'name = "OpenCode Go"',
        'base_url = "https://opencode.ai/zen/go/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "fixture-opencode-secret"',
        'supports_websockets = false',
        'request_max_retries = 2',
        '',
        '[model_providers.openrouter]',
        'name = "OpenRouter (Native Responses)"',
        'base_url = "https://openrouter.ai/api/v1"',
        'wire_api = "responses"',
        'env_key = "OPENROUTER_API_KEY"',
        '',
        '[model_providers.modelhub]',
        '# preserved legacy comment inside modelhub block',
        'name = "ModelHub (Native Direct)"',
        'base_url = "https://aidp.bytedance.net/api/modelhub/online"',
        'wire_api = "responses"',
        'experimental_bearer_token = "fixture-modelhub-secret"',
        '[model_providers.modelhub.http_headers]',
        'X-Legacy = "1"',
      ].join('\n'),
    )
    const originalTomlBytes = await readFile(path.join(codexHome, 'config.toml'))

    const baseConfig = createDefaultHomeConfig()
    const configPath = path.join(cordisxHome, 'config.json')
    await writeFile(
      configPath,
      JSON.stringify({
        ...baseConfig,
        environmentVariables: [{ name: 'OPENROUTER_API_KEY', value: 'fixture-openrouter-secret', enabled: true }],
        apps: {
          ...baseConfig.apps,
          codex: {
            defaultProfile: 'default',
            profiles: {
              default: {
                displayName: 'Default',
                dataMode: 'shared',
                configModelCatalogs: {
                  deepseek: path.join(catalogsDir, 'deepseek.json'),
                  'opencode-go': path.join(catalogsDir, 'opencode-go.json'),
                  openrouter: path.join(catalogsDir, 'openrouter.json'),
                  modelhub: path.join(catalogsDir, 'modelhub.json'),
                },
              },
            },
          },
        },
      }),
      { mode: 0o600 },
    )

    const env = { CODEX_HOME: codexHome }
    const firstRead = await readModelServices(configPath, env)
    expect(firstRead.status).toBe('ok')
    if (firstRead.status !== 'ok') throw new Error('expected ok')

    expect(firstRead.services.map(s => [s.id, s.displayName, s.keyConfigured])).toEqual([
      ['deepseek', 'DeepSeek', true],
      ['opencode-go', 'OpenCode Go', true],
      ['openrouter', 'OpenRouter', true],
    ])
    // Never leaks tokens in read result
    expect(JSON.stringify(firstRead)).not.toMatch(/fixture-(?:deepseek|opencode|openrouter|modelhub)-secret/u)

    // Verify ModelHub archival backup & read-only config.toml guarantee (byte-for-byte unchanged)
    const afterReadTomlBytes = await readFile(path.join(codexHome, 'config.toml'))
    expect(Buffer.compare(afterReadTomlBytes, originalTomlBytes)).toBe(0)

    const backupPath = path.join(cordisxHome, 'backups', 'archived-model-providers', 'modelhub.json')
    const backupStat = await stat(backupPath)
    expect(backupStat.mode & 0o777).toBe(0o600)
    const backupJson = JSON.parse(await readFile(backupPath, 'utf8')) as {
      reason: string
      rawTomlTable: string
    }
    expect(backupJson.reason).toBe('deprecated-modelhub-native-direct')
    expect(backupJson.rawTomlTable).toContain('[model_providers.modelhub]')
    expect(backupJson.rawTomlTable).toContain('# preserved legacy comment inside modelhub block')
    expect(backupJson.rawTomlTable).toContain('[model_providers.modelhub.http_headers]')
    expect(backupJson.rawTomlTable).toContain('X-Legacy = "1"')

    const updatedHomeConfig = await loadHomeConfig(configPath)
    expect(updatedHomeConfig.apps.codex?.profiles.default?.configModelCatalogs).not.toHaveProperty('modelhub')

    const codexProjection = await codexConfigModelProviders(
      codexHome,
      updatedHomeConfig.apps.codex?.profiles.default?.configModelCatalogs,
    )
    expect(codexProjection.providers.some(p => p.providerId === 'modelhub')).toBe(false)
    expect(codexProjection.providerIds.has('modelhub')).toBe(false)

    // Verify mergeDeclaredIntoCodexProjection preserves brand icons, display labels, and reasoning capabilities
    const merged = mergeDeclaredIntoCodexProjection(codexProjection, updatedHomeConfig.providers)
    const mergedDeepSeek = merged.providers.find(p => p.providerId === 'deepseek')
    expect(mergedDeepSeek?.selectorBrand).toEqual({ brand: 'deepseek', source: 'inferred' })
    expect(mergedDeepSeek?.models[0]).toMatchObject({
      id: 'deepseek-v4-pro',
      label: 'DeepSeek V4 Pro',
      reasoningCapabilities: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    })

    // Verify all 4 runtimes (codex, claude-code, agy, dsh) can prepare promoted services
    const claudeDeepSeek = prepareSharedTerminalService(
      updatedHomeConfig,
      'claude-code',
      'deepseek',
      'deepseek-v4-pro',
      {},
    )
    expect(claudeDeepSeek?.environment.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.com/anthropic')
    const claudeOpenRouter = prepareSharedTerminalService(
      updatedHomeConfig,
      'claude-code',
      'openrouter',
      'openai/gpt-5.4',
      {},
    )
    expect(claudeOpenRouter?.environment.ANTHROPIC_BASE_URL).toBe('https://openrouter.ai/api')
    const agyDeepSeek = prepareSharedTerminalService(updatedHomeConfig, 'agy', 'deepseek', 'deepseek-flash', {})
    expect(agyDeepSeek?.environment.AGY_LLM_GATEWAY_URL).toBe('https://api.deepseek.com')
    expect(agyDeepSeek?.environment.AGY_LLM_GATEWAY_WIRE_PROTOCOL).toBe('openai')
    const dshOpenCode = prepareSharedTerminalService(updatedHomeConfig, 'dsh', 'opencode-go', 'glm-5.1', {})
    expect(dshOpenCode?.dsh?.baseUrl).toBe('https://opencode.ai/zen/go/v1')

    // Deleting a promoted service must NOT resurrect it on subsequent reads
    const remaining = firstRead.services.filter(s => s.id !== 'opencode-go').map(s => ({
      id: s.id,
      displayName: s.displayName,
      baseUrl: s.baseUrl,
      protocols: s.protocols,
      ...(s.runtimeProtocols === undefined ? {} : { runtimeProtocols: s.runtimeProtocols }),
      codexModels: s.codexModels,
      claudeModels: s.claudeModels,
      sharedModels: s.sharedModels,
      enabled: s.enabled,
    }))
    const saved = await saveModelServices(configPath, { expectedRevision: firstRead.revision, services: remaining })
    expect(saved.status).toBe('applied')
    const secondRead = await readModelServices(configPath, env)
    expect(secondRead.status === 'ok' && secondRead.services.map(s => s.id)).toEqual(['deepseek', 'openrouter'])
  })

  it('renders ONE unified deduplicated Model Services card list without the empty cross-app banner and supports top-bar Add/Edit/Delete', async () => {
    let sharedServices: ModelServicesReadResult = {
      status: 'ok',
      revision: 'rev-1',
      services: [
        {
          id: 'deepseek',
          displayName: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com',
          apiKeyEnv: 'CORDISX_MODEL_SERVICE_DEEPSEEK_KEY',
          protocols: ['openai-responses', 'openai-completions', 'anthropic-messages'],
          codexModels: ['deepseek-v4-pro', 'deepseek-flash'],
          claudeModels: ['deepseek-v4-pro', 'deepseek-flash'],
          sharedModels: ['deepseek-v4-pro', 'deepseek-flash'],
          enabled: true,
          keyConfigured: true,
        },
        {
          id: 'anthropic-direct',
          displayName: 'Anthropic Direct',
          baseUrl: 'https://api.anthropic.com',
          apiKeyEnv: 'ANTHROPIC_KEY',
          protocols: ['anthropic-messages'],
          codexModels: [],
          claudeModels: ['claude-sonnet-4-6'],
          sharedModels: ['claude-sonnet-4-6'],
          enabled: true,
          keyConfigured: true,
        },
      ],
    }
    const modelServicesSave = vi.fn(async () => ({
      status: 'applied' as const,
      applies: 'app-restart' as const,
      revision: 'rev-2',
    }))
    const snapshot = {
      loading: false,
      entries: [],
      providers: [
        {
          providerId: 'fm-bytedance-ark',
          title: '字节云方舟（fakemodel）',
          icon: 'host:settings' as const,
          selectorBrand: 'ark' as const,
          defaultModelId: 'bytedance-ark/ai/gpt-6.2-sol',
          models: [
            { id: 'bytedance-ark/ai/gpt-5.6-sol', label: 'azure-gpt-5-6-sol', group: '字节云方舟' },
            { id: 'bytedance-ark/ai/gpt-6-astra', label: 'azure-gpt-6-astra', group: '字节云方舟' },
            { id: 'bytedance-ark/ai/gpt-6.2-sol', label: 'azure-gpt-6-2-sol', group: '字节云方舟' },
          ],
        },
        {
          providerId: 'deepseek',
          title: 'deepseek',
          icon: 'host:settings' as const,
          selectorBrand: 'deepseek' as const,
          models: [
            { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
            { id: 'deepseek-flash', label: 'DeepSeek Flash' },
          ],
        },
      ],
    }
    const registry = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: async () => {},
      hasLiveSource: () => true,
      standaloneModelServices: {
        modelServicesAvailable: true,
        modelServicesWritable: true,
        modelServicesRead: vi.fn(async () => sharedServices),
        modelServicesSave,
      },
    } as unknown as ModelProviderRegistry

    const fixture = reactManagerFixture()
    try {
      await fixture.render(<ModelServicesPage registry={registry} locale="zh-CN" />)
      await vi.waitFor(() =>
        expect(fixture.document.querySelector('[data-shared-model-service="deepseek"]')).not.toBeNull()
      )

      // 1. Legacy split box "跨应用模型服务 / 还没有跨应用模型服务" is completely gone
      expect(fixture.document.querySelector('[data-shared-model-services]')).toBeNull()
      expect(fixture.document.body.textContent).not.toContain('还没有跨应用模型服务')

      // 2. Top SearchToolbar has compact IconButton for branching "添加" menu
      const addBtn = fixture.element('.cxh-search-toolbar .cxms-add-service-button') as HTMLButtonElement
      expect(addBtn.getAttribute('aria-label')).toBe('添加')

      // 3. Deduplicated: 3 unified cards total (fm-bytedance-ark, deepseek merged once, anthropic-direct)
      const cards = [...fixture.document.querySelectorAll('.cxms-card')]
      expect(cards).toHaveLength(3)
      expect(cards[0]?.textContent).toContain('字节云方舟（fakemodel）')
      expect(cards[0]?.querySelector('.cxms-model-count-badge')?.textContent).toBe('3')
      expect(cards[0]?.querySelector('.cxms-model-count-badge')?.getAttribute('aria-label')).toBe('3 个模型')
      expect(cards[0]?.querySelector('[data-badge-id="fakemodel"]')?.getAttribute('aria-label')).toBe('FakeModel')
      expect(cards[1]?.getAttribute('data-shared-model-service')).toBe('deepseek')
      expect(cards[1]?.textContent).toContain('DeepSeek')
      expect(cards[1]?.querySelector('[data-badge-id="cross-app"]')?.getAttribute('aria-label')).toBe('跨应用')
      expect(cards[2]?.getAttribute('data-shared-model-service')).toBe('anthropic-direct')

      // 4. Expand 字节云方舟（fakemodel） card and verify model rows, slug chips, default pill & redundant group suppression
      const arkToggle = cards[0]!.querySelector('.cxms-provider-toggle') as HTMLButtonElement
      await act(async () => arkToggle.click())
      expect(arkToggle.getAttribute('aria-expanded')).toBe('true')
      expect(cards[0]!.querySelectorAll('.cxms-model-list > li')).toHaveLength(3)
      expect(cards[0]!.textContent).toContain('azure-gpt-6-2-sol')
      expect(cards[0]!.textContent).toContain('bytedance-ark/ai/gpt-6.2-sol')
      expect(cards[0]!.textContent).toContain('默认')
      expect(cards[0]!.querySelectorAll('.cxms-model-group')).toHaveLength(0)

      // 5. Clicking top-bar "添加" -> "添加模型服务" opens a dedicated sub-page (hiding the provider list)
      await act(async () => addBtn.click())
      await act(async () => (fixture.element('[data-add-menu-service="true"]') as HTMLButtonElement).click())
      expect(fixture.element('section.cxmp-management').hasAttribute('hidden')).toBe(true)
      expect(fixture.element('[data-model-service-editor-page="create"]')).not.toBeNull()
      expect(fixture.element('.cxms-subpage-back').textContent).toContain('返回模型服务')
      expect(fixture.element('.cxmc-editor')).not.toBeNull()
      await act(async () => (fixture.element('.cxmc-editor-actions button:first-child') as HTMLButtonElement).click())
      expect(fixture.document.querySelector('[data-model-service-editor-page]')).toBeNull()
      expect(fixture.element('section.cxmp-management').hasAttribute('hidden')).toBe(false)

      // 5b. Clicking Edit opens the dedicated Edit sub-page with service name heading and Escape returns to list
      const editBtn = fixture.element(
        '[data-shared-model-service="deepseek"] .cxms-shared-actions button[data-action="edit"]',
      ) as HTMLButtonElement
      await act(async () => editBtn.click())
      expect(fixture.element('section.cxmp-management').hasAttribute('hidden')).toBe(true)
      expect(fixture.element('[data-model-service-editor-page="edit"]')).not.toBeNull()
      expect(fixture.element('.cxms-subpage-title').textContent).toBe('编辑服务 · DeepSeek')
      await act(async () => {
        const KeyEvent = fixture.document.defaultView!.KeyboardEvent
        fixture.document.dispatchEvent(new KeyEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(fixture.document.querySelector('[data-model-service-editor-page]')).toBeNull()
      expect(fixture.element('section.cxmp-management').hasAttribute('hidden')).toBe(false)

      // 6. Deleting anthropic-direct saves remaining declarations cleanly
      sharedServices = { ...sharedServices, services: sharedServices.services.slice(0, 1) }
      const deleteBtn = fixture.element(
        '[data-shared-model-service="anthropic-direct"] .cxms-shared-actions button[data-action="delete"]',
      ) as HTMLButtonElement
      expect(deleteBtn.getAttribute('aria-label')).toContain('删除')
      await act(async () => deleteBtn.click())
      expect(modelServicesSave).toHaveBeenCalledOnce()
    } finally {
      await fixture.dispose()
    }
  })

  it('suppresses redundant model.group labels while preserving genuinely distinct sub-groups', () => {
    expect(
      computeVisibleModelGroup(
        'Aiden',
        { providerId: 'fm-aiden', title: 'Aiden（fakemodel）' },
        [{ group: 'Aiden' }, { group: 'Aiden' }],
      ),
    ).toBeUndefined()
    expect(
      computeVisibleModelGroup(
        'ByteCloud Ark',
        { providerId: 'fm-bytedance-ark', title: '字节云方舟（fakemodel）' },
        [{ group: 'ByteCloud Ark' }, { group: 'ByteCloud Ark' }],
      ),
    ).toBeUndefined()
    expect(
      computeVisibleModelGroup(
        'Reasoning',
        { providerId: 'openrouter', title: 'OpenRouter' },
        [{ group: 'Chat' }, { group: 'Reasoning' }],
      ),
    ).toBe('Reasoning')
    expect(
      computeVisibleModelGroup(
        'OpenRouter',
        { providerId: 'openrouter', title: 'OpenRouter' },
        [{ group: 'OpenRouter' }, { group: 'Reasoning' }],
      ),
    ).toBeUndefined()
  })

  it('supports universal Set Default, Pin, Favorite, Hide/Unhide, ordering, and CAS conflict retry on plugin-injected and shared providers', async () => {
    let prefsRevision = 1
    let prefsMap: ModelPreferencesMap = {}
    let injectConflictOnce = true
    const saveCalls: ModelPreferencesSaveRequest[] = []

    const modelPreferencesRead = vi.fn(
      async (): Promise<ModelPreferencesReadResult> => ({
        status: 'ok',
        revision: prefsRevision,
        preferences: prefsMap,
      }),
    )
    const modelPreferencesSave = vi.fn(
      async (request: ModelPreferencesSaveRequest): Promise<ModelPreferencesSaveResult> => {
        saveCalls.push(request)
        if (injectConflictOnce && request.providerId === 'deepseek') {
          injectConflictOnce = false
          prefsRevision += 1
          return { status: 'conflict', revision: prefsRevision, preferences: prefsMap }
        }
        if (request.expectedRevision !== prefsRevision) {
          return { status: 'conflict', revision: prefsRevision, preferences: prefsMap }
        }
        prefsRevision += 1
        prefsMap = { ...prefsMap, [request.providerId]: request.preferences }
        return { status: 'saved', revision: prefsRevision, preferences: prefsMap }
      },
    )

    const snapshot = {
      loading: false,
      entries: [],
      providers: [
        {
          providerId: 'fm-aiden',
          title: 'Aiden（fakemodel）',
          icon: 'host:settings' as const,
          defaultModelId: 'aiden/model-a',
          models: [
            { id: 'aiden/model-a', label: 'Model A', group: 'Aiden' },
            { id: 'aiden/model-b', label: 'Model B', group: 'Aiden' },
            { id: 'aiden/model-c', label: 'Model C', group: 'Aiden' },
          ],
        },
        {
          providerId: 'deepseek',
          title: 'DeepSeek',
          icon: 'host:settings' as const,
          defaultModelId: 'deepseek-chat',
          models: [
            { id: 'deepseek-chat', label: 'DeepSeek Chat', group: 'Chat' },
            { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', group: 'Reasoning' },
          ],
        },
      ],
    }

    const registry = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: async () => {},
      hasLiveSource: () => true,
      standaloneModelServices: {
        modelServicesAvailable: true,
        modelServicesWritable: true,
        modelServicesRead: vi.fn(async () => ({ status: 'ok' as const, revision: 'rev-1', services: [] })),
        modelServicesSave: vi.fn(),
        modelPreferencesRead,
        modelPreferencesSave,
      },
    } as unknown as ModelProviderRegistry

    const fixture = reactManagerFixture()
    try {
      await fixture.render(<ModelServicesPage registry={registry} locale="zh-CN" />)
      await vi.waitFor(() => expect(modelPreferencesRead).toHaveBeenCalled())

      const cards = [...fixture.document.querySelectorAll('.cxms-card')]
      expect(cards).toHaveLength(2)

      // Expand fm-aiden card
      await act(async () => (cards[0]!.querySelector('.cxms-provider-toggle') as HTMLButtonElement).click())
      // Redundant "Aiden" group must be suppressed
      expect(cards[0]!.querySelectorAll('.cxms-model-group')).toHaveLength(0)
      // Normal non-default rows have zero state badges
      expect(cards[0]!.querySelectorAll('li[data-model-id="aiden/model-b"] [data-model-badge]')).toHaveLength(0)

      // 1. Set default on aiden/model-b (moves "默认" badge from model-a to model-b)
      await act(async () => {
        ;(cards[0]!.querySelector(
          'li[data-model-id="aiden/model-b"] button[data-action="default"]',
        ) as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(() => {
        expect(cards[0]!.querySelector('li[data-model-id="aiden/model-b"] [data-model-badge="default"]')).not.toBeNull()
      })
      expect(cards[0]!.querySelector('li[data-model-id="aiden/model-a"] [data-model-badge="default"]')).toBeNull()

      // 2. Favorite model-b, then Pin model-c -> order MUST be: pinned (model-c) -> favorite (model-b) -> rest (model-a)
      await act(async () => {
        ;(cards[0]!.querySelector(
          'li[data-model-id="aiden/model-b"] button[data-action="favorite"]',
        ) as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(() => {
        expect(cards[0]!.querySelector('li[data-model-id="aiden/model-b"] [data-model-badge="favorite"]')).not
          .toBeNull()
      })
      await act(async () => {
        ;(cards[0]!.querySelector('li[data-model-id="aiden/model-c"] button[data-action="pin"]') as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(() => {
        const order = [...cards[0]!.querySelectorAll('.cxms-model-list > li[data-model-id]')].map(li =>
          li.getAttribute('data-model-id')
        )
        expect(order).toEqual(['aiden/model-c', 'aiden/model-b', 'aiden/model-a'])
      })
      expect(cards[0]!.querySelector('li[data-model-id="aiden/model-c"] [data-model-badge="pinned"]')).not.toBeNull()

      // 3. Hide model-a -> excluded from visible list, shows "显示已隐藏 (1)" toggle
      await act(async () => {
        ;(cards[0]!.querySelector('li[data-model-id="aiden/model-a"] button[data-action="hide"]') as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(() => {
        expect(cards[0]!.querySelector('li[data-model-id="aiden/model-a"]')).toBeNull()
      })
      const toggleHidden = cards[0]!.querySelector('button[data-action="toggle-hidden-models"]') as HTMLButtonElement
      expect(toggleHidden.textContent).toContain('显示已隐藏 (1)')

      // 4. Reveal hidden models -> model-a appears with data-hidden="true", then Unhide restores it
      await act(async () => toggleHidden.click())
      expect(toggleHidden.textContent).toContain('收起已隐藏')
      const hiddenRow = cards[0]!.querySelector('li[data-model-id="aiden/model-a"]')!
      expect(hiddenRow.getAttribute('data-hidden')).toBe('true')
      await act(async () => {
        ;(hiddenRow.querySelector('button[data-action="hide"]') as HTMLButtonElement).click()
      })
      await vi.waitFor(() => {
        expect(cards[0]!.querySelector('button[data-action="toggle-hidden-models"]')).toBeNull()
        expect(cards[0]!.querySelector('li[data-model-id="aiden/model-a"]')?.getAttribute('data-hidden')).toBeNull()
      })

      // 5. Distinct sub-groups on DeepSeek are kept, and CAS conflict retries automatically on setDefault
      await act(async () => (cards[1]!.querySelector('.cxms-provider-toggle') as HTMLButtonElement).click())
      const groups = [...cards[1]!.querySelectorAll('.cxms-model-group')].map(el => el.textContent)
      expect(groups).toEqual(['Chat', 'Reasoning'])
      await act(async () => {
        ;(cards[1]!.querySelector(
          'li[data-model-id="deepseek-reasoner"] button[data-action="default"]',
        ) as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(() => {
        expect(cards[1]!.querySelector('li[data-model-id="deepseek-reasoner"] [data-model-badge="default"]'))
          .not.toBeNull()
      })
      expect(saveCalls.filter(call => call.providerId === 'deepseek')).toHaveLength(2)
    } finally {
      await fixture.dispose()
    }
  })

  it('persists setDefault, pin, favorite, and hide on slash-containing fm-aiden model IDs via real StandaloneModelServices and surfaces errors', async () => {
    const root = await makeTempDir('cx-ms-prefs-real-')
    const configPath = path.join(root, 'config.json')
    await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()), { mode: 0o600 })

    const authority = { modelServices: createCodexModelServices({ configPath }) }
    let forceFailSave = false
    const channel = createManagerRendererModelServicesChannel({
      profileId: 'default',
      generation: 'gen-1',
      isCurrent: () => true,
      call: async (operation, input) => {
        if (forceFailSave && operation === 'model-preferences:save') {
          return { status: 'unavailable', message: 'Simulated save failure' }
        }
        return await dispatchCodexSettings(authority, operation, input)
      },
    })
    const abortController = new AbortController()
    globalThis.__cordisxModelServicesRequestV1 = payload => {
      const prepared = channel.prepare(payload, {
        profileId: 'default',
        rendererId: 'r-1',
        ownerGeneration: 'gen-1',
        signal: abortController.signal,
        admitted: true,
      })
      void prepared.dispatch().then(reply => {
        globalThis.__cordisxModelServicesReceiveV1?.(JSON.stringify(reply))
      })
    }

    const upstreamDefault = 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/ark-deepseek-v4.1-flash'
    const targetModel = 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/gpt-6.1-sol'
    const extraModel = 'fm-de2e6585b57af6e4463ecf59/aiden/aiden-local-fakemodel-admin/ark-glm-5.2'
    const snapshot = {
      loading: false,
      entries: [],
      providers: [
        {
          providerId: 'fm-aiden',
          title: 'Aiden（fakemodel）',
          icon: 'host:settings' as const,
          defaultModelId: upstreamDefault,
          models: [
            { id: upstreamDefault, label: 'ark-deepseek-v4.1-flash-1017' },
            { id: targetModel, label: 'gpt-6.1-sol' },
            { id: extraModel, label: 'ark-glm-5.2' },
          ],
        },
      ],
    }

    const client = StandaloneModelServices.connect()!
    expect(client).toBeDefined()
    const registry = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: async () => {},
      hasLiveSource: () => true,
      standaloneModelServices: client,
    } as unknown as ModelProviderRegistry

    const secondaryChanges: Array<ModelServicesSecondaryPage | undefined> = []
    const fixture = reactManagerFixture()
    try {
      await fixture.render(
        <ModelServicesPage
          registry={registry}
          locale="zh-CN"
          onSecondaryPageChange={page => secondaryChanges.push(page)}
        />,
      )
      await vi.waitFor(() => {
        expect(fixture.document.querySelector('button[data-action="default"]')).not.toBeNull()
      })

      // Expand Aiden（fakemodel）
      await act(async () => (fixture.element('.cxms-provider-toggle') as HTMLButtonElement).click())
      expect(
        fixture.document.querySelector(`li[data-model-id="${upstreamDefault}"] [data-model-badge="default"]`),
      ).not.toBeNull()

      // Click 设为默认 on slash-containing gpt-6.1-sol -> persists to HomeConfig & overrides upstream default!
      await act(async () => {
        ;(fixture.element(
          `li[data-model-id="${targetModel}"] button[data-action="default"]`,
        ) as HTMLButtonElement).click()
      })
      await vi.waitFor(() => {
        expect(
          fixture.document.querySelector(`li[data-model-id="${targetModel}"] [data-model-badge="default"]`),
        ).not.toBeNull()
      })
      expect(
        fixture.document.querySelector(`li[data-model-id="${upstreamDefault}"] [data-model-badge="default"]`),
      ).toBeNull()

      // Pin & Favorite & Hide also persist through real StandaloneModelServices prototype methods
      await vi.waitFor(() => {
        expect(
          (fixture.element(`li[data-model-id="${targetModel}"] button[data-action="pin"]`) as HTMLButtonElement)
            .disabled,
        ).toBe(false)
      })
      await act(async () => {
        ;(fixture.element(`li[data-model-id="${targetModel}"] button[data-action="pin"]`) as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(() => {
        expect(
          fixture.document.querySelector(`li[data-model-id="${targetModel}"] [data-model-badge="pinned"]`),
        ).not.toBeNull()
        expect(
          (fixture.element(`li[data-model-id="${targetModel}"] button[data-action="favorite"]`) as HTMLButtonElement)
            .disabled,
        ).toBe(false)
      })
      await act(async () => {
        ;(fixture.element(`li[data-model-id="${targetModel}"] button[data-action="favorite"]`) as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(() => {
        expect(
          fixture.document.querySelector(`li[data-model-id="${targetModel}"] [data-model-badge="favorite"]`),
        ).not.toBeNull()
        expect(
          (fixture.element(`li[data-model-id="${extraModel}"] button[data-action="hide"]`) as HTMLButtonElement)
            .disabled,
        ).toBe(false)
      })
      await act(async () => {
        ;(fixture.element(`li[data-model-id="${extraModel}"] button[data-action="hide"]`) as HTMLButtonElement)
          .click()
      })
      await vi.waitFor(async () => {
        const persisted = await loadHomeConfig(configPath)
        expect(persisted.modelPreferences?.['fm-aiden']).toEqual({
          defaultModelId: targetModel,
          pinnedModelIds: [targetModel],
          favoriteModelIds: [targetModel],
          hiddenModelIds: [extraModel],
        })
      })
      await vi.waitFor(() => {
        expect(
          (fixture.element(`li[data-model-id="${upstreamDefault}"] button[data-action="default"]`) as HTMLButtonElement)
            .disabled,
        ).toBe(false)
      })

      // Simulated RPC failure surfaces a visible error toast and reverts cleanly (never fails silently)
      forceFailSave = true
      await act(async () => {
        ;(fixture.element(
          `li[data-model-id="${upstreamDefault}"] button[data-action="default"]`,
        ) as HTMLButtonElement).click()
      })
      await vi.waitFor(() => {
        expect(fixture.document.querySelector('[data-model-preferences-error="true"]')?.textContent)
          .toContain('Simulated save failure')
      })
      // Default badge reverted to persisted gpt-6.1-sol
      expect(
        fixture.document.querySelector(`li[data-model-id="${targetModel}"] [data-model-badge="default"]`),
      ).not.toBeNull()
      // Dismiss toast
      await act(async () => (fixture.element('.cxms-preferences-toast-close') as HTMLButtonElement).click())
      expect(fixture.document.querySelector('[data-model-preferences-error="true"]')).toBeNull()

      // When hosted with ManagerHeader (onSecondaryPageChange provided), omit redundant inner back bar
      await act(async () => (fixture.element('.cxms-add-service-button') as HTMLButtonElement).click())
      await act(async () => (fixture.element('[data-add-menu-service="true"]') as HTMLButtonElement).click())
      expect(fixture.document.querySelector('[data-model-service-editor-page="create"]')).not.toBeNull()
      expect(fixture.document.querySelector('.cxms-subpage-bar')).toBeNull()
      expect(secondaryChanges.at(-1)?.id).toBe('shared-service-create')
      await act(async () => secondaryChanges.at(-1)!.back())
      expect(fixture.document.querySelector('[data-model-service-editor-page]')).toBeNull()

      // Reload (fresh mount) keeps persisted default badge on gpt-6.1-sol
      const reloaded = reactManagerFixture()
      try {
        await reloaded.render(<ModelServicesPage registry={registry} locale="zh-CN" />)
        await vi.waitFor(() => {
          expect(
            reloaded.document.querySelector(`li[data-model-id="${targetModel}"] [data-model-badge="default"]`),
          ).not.toBeNull()
        })
        expect(
          reloaded.document.querySelector(`li[data-model-id="${upstreamDefault}"] [data-model-badge="default"]`),
        ).toBeNull()
      } finally {
        await reloaded.dispose()
      }
    } finally {
      await fixture.dispose()
      client.dispose()
      globalThis.__cordisxModelServicesRequestV1 = undefined
      globalThis.__cordisxModelServicesReceiveV1 = undefined
    }
  })
})
