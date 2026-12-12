import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type HomeConfig, type HomeConfigProviderProtocol, loadHomeConfig } from '../config/home-config.js'
import { applyProviderModelPreferences } from '../config/home-config-model-preferences.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { inferProviderBrand } from '../model-selector-branding.js'
import { codexConfigModelProviders, type CodexConfigNativeProvider } from './codex-config-model-providers.js'
import { modelServicesOf } from './model-service-projection.js'
import {
  collectSelfModelApiPorts,
  isSelfLoopingModelServiceEndpoint,
  readRecordedModelApiPorts,
} from './model-service-validation.js'

export const CORDISX_ACTIVE_GATEWAY_MODEL = 'cordisx/active'
export const MAX_ADVERTISED_GATEWAY_MODELS = 40
const ACTIVE_SERVICE_ADVERTISED_LIMIT = 12
const SECONDARY_SERVICE_ADVERTISED_LIMIT = 4

export type AgyUpstreamWireProtocol =
  | 'openai-completions'
  | 'openai-responses'
  | 'google-generative-ai'
  | 'anthropic-messages'
  | 'cordisx-service-model-api'

export interface AgyCatalogModelEntry {
  readonly id: string
  readonly label: string
}

export interface AgyCatalogServiceEntry {
  readonly id: string
  readonly displayName: string
  readonly brand: string
  readonly iconDataUrl: string
  readonly darkIconDataUrl: string
  readonly source: 'managed-service' | 'model-service' | 'codex-config'
  readonly upstreamProtocol: AgyUpstreamWireProtocol
  readonly baseUrl: string
  readonly headers: Readonly<Record<string, string>>
  readonly apiKey?: string
  readonly models: readonly AgyCatalogModelEntry[]
  readonly defaultModelId: string
}

export interface AgyActiveSelection {
  readonly serviceId: string
  readonly modelId: string
  readonly updatedAt: string
}

export interface AgyResolvedGatewayRoute {
  readonly requestedModel: string
  readonly dynamicActive: boolean
  readonly service: AgyCatalogServiceEntry
  readonly modelId: string
  readonly modelLabel: string
}

const FRIENDLY_PROVIDER_NAMES: Readonly<Record<string, string>> = Object.freeze({
  aiden: 'Aiden',
  'fm-aiden': 'Aiden（fakemodel）',
  'fm-ark': '字节云方舟（fakemodel）',
  'fm-bytedance-ark': '字节云方舟（fakemodel）',
  'bytedance-ark': '字节云方舟（fakemodel）',
  'fm-doubao': '豆包工作（fakemodel）',
  'fm-traex': 'TraeX（fakemodel）',
  openrouter: 'OpenRouter',
  'opencode-go': 'OpenCode Go',
  opencode: 'OpenCode Go',
})

const INLINE_BRAND_SVGS: Readonly<Record<string, { readonly light: string; readonly dark: string }>> = Object.freeze({
  cordisx: {
    light:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><defs><linearGradient id="cxg" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse"><stop stop-color="#4F46E5"/><stop offset="0.55" stop-color="#06B6D4"/><stop offset="1" stop-color="#10B981"/></linearGradient></defs><circle cx="12" cy="12" r="9.25" stroke="url(#cxg)" stroke-width="2"/><ellipse cx="12" cy="12" rx="9.25" ry="4.1" transform="rotate(-28 12 12)" stroke="url(#cxg)" stroke-width="1.6"/><circle cx="12" cy="12" r="2.4" fill="url(#cxg)"/></svg>',
    dark:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><defs><linearGradient id="cxgd" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse"><stop stop-color="#818CF8"/><stop offset="0.55" stop-color="#22D3EE"/><stop offset="1" stop-color="#34D399"/></linearGradient></defs><circle cx="12" cy="12" r="9.25" stroke="url(#cxgd)" stroke-width="2"/><ellipse cx="12" cy="12" rx="9.25" ry="4.1" transform="rotate(-28 12 12)" stroke="url(#cxgd)" stroke-width="1.6"/><circle cx="12" cy="12" r="2.4" fill="url(#cxgd)"/></svg>',
  },
  aiden: {
    light:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect x="2.5" y="2.5" width="19" height="19" rx="5.5" fill="#2563EB"/><path d="M12 6.2L17.2 17.5H14.6L13.5 14.9H10.5L9.4 17.5H6.8L12 6.2ZM11.3 12.8H12.7L12 10.9L11.3 12.8Z" fill="#FFFFFF"/></svg>',
    dark:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect x="2.5" y="2.5" width="19" height="19" rx="5.5" fill="#3B82F6"/><path d="M12 6.2L17.2 17.5H14.6L13.5 14.9H10.5L9.4 17.5H6.8L12 6.2ZM11.3 12.8H12.7L12 10.9L11.3 12.8Z" fill="#FFFFFF"/></svg>',
  },
  ark: {
    light:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path d="M12 2.8L20.4 7.6V16.4L12 21.2L3.6 16.4V7.6L12 2.8Z" fill="#1664FF"/><path d="M12 6.6L16.8 15.2H14.1L12 11.2L9.9 15.2H7.2L12 6.6Z" fill="#FFFFFF"/></svg>',
    dark:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path d="M12 2.8L20.4 7.6V16.4L12 21.2L3.6 16.4V7.6L12 2.8Z" fill="#3C82FF"/><path d="M12 6.6L16.8 15.2H14.1L12 11.2L9.9 15.2H7.2L12 6.6Z" fill="#FFFFFF"/></svg>',
  },
  generic: {
    light:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.5" stroke="#475569" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="#475569"/></svg>',
    dark:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.5" stroke="#CBD5E1" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="#CBD5E1"/></svg>',
  },
})

const ASSET_BRAND_FILES: Readonly<Record<string, { readonly light: string; readonly dark: string }>> = Object.freeze({
  antigravity: { light: 'antigravity.svg', dark: 'antigravity.svg' },
  'aws-bedrock': { light: 'aws-bedrock.svg', dark: 'aws-bedrock.svg' },
  'azure-foundry': { light: 'azure-foundry.svg', dark: 'azure-foundry.svg' },
  'azure-openai': { light: 'azure-openai.svg', dark: 'azure-openai.svg' },
  cerebras: { light: 'cerebras.png', dark: 'cerebras.png' },
  claude: { light: 'claude.svg', dark: 'claude.svg' },
  anthropic: { light: 'claude.svg', dark: 'claude.svg' },
  dashscope: { light: 'dashscope.svg', dark: 'dashscope.svg' },
  deepseek: { light: 'deepseek.svg', dark: 'deepseek.svg' },
  doubao: { light: 'doubao.svg', dark: 'doubao.svg' },
  fireworks: { light: 'fireworks.svg', dark: 'fireworks.svg' },
  gemini: { light: 'gemini.png', dark: 'gemini.png' },
  google: { light: 'google.svg', dark: 'google.svg' },
  'google-vertex': { light: 'google-vertex.svg', dark: 'google-vertex.svg' },
  huggingface: { light: 'huggingface.svg', dark: 'huggingface.svg' },
  kimi: { light: 'kimi-light.svg', dark: 'kimi-dark.svg' },
  minimax: { light: 'minimax-light.svg', dark: 'minimax-dark.svg' },
  moonshot: { light: 'moonshot-light.svg', dark: 'moonshot-dark.svg' },
  openai: { light: 'openai.svg', dark: 'openai.svg' },
  opencode: { light: 'opencode-light.svg', dark: 'opencode-dark.svg' },
  openrouter: { light: 'openrouter-light.svg', dark: 'openrouter-dark.svg' },
  siliconflow: { light: 'siliconflow.png', dark: 'siliconflow.png' },
  together: { light: 'together.svg', dark: 'together.svg' },
  xai: { light: 'xai-light.svg', dark: 'xai-dark.svg' },
  zai: { light: 'zai-light.svg', dark: 'zai-dark.svg' },
})

const brandAssetCache = new Map<string, Promise<string | undefined>>()

function svgToDataUrl(svg: string): string {
  const cleaned = svg.replace(/^[\s\uFEFF]*(?:<\?xml[^>]*>[\s\uFEFF]*)?/u, '').trim()
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cleaned)}`
}

export function cordisxSphereIconDataUrls(): { readonly light: string; readonly dark: string } {
  return {
    light: svgToDataUrl(INLINE_BRAND_SVGS.cordisx!.light),
    dark: svgToDataUrl(INLINE_BRAND_SVGS.cordisx!.dark),
  }
}

async function readModelBrandFileDataUrl(filename: string): Promise<string | undefined> {
  const cached = brandAssetCache.get(filename)
  if (cached !== undefined) return await cached
  const load = (async () => {
    const candidates = [
      new URL(`../../assets/model-brands/${filename}`, import.meta.url),
      new URL(`../../../assets/model-brands/${filename}`, import.meta.url),
    ]
    for (const candidate of candidates) {
      try {
        const bytes = await readFile(fileURLToPath(candidate))
        if (filename.endsWith('.svg')) return svgToDataUrl(bytes.toString('utf8'))
        if (filename.endsWith('.png')) return `data:image/png;base64,${bytes.toString('base64')}`
      } catch { /* Try next packaged/source asset location. */ }
    }
    return undefined
  })()
  brandAssetCache.set(filename, load)
  return await load
}

export async function resolveAgyProviderBranding(input: {
  readonly providerId: string
  readonly configuredTitle?: string
  readonly baseUrl?: string
}): Promise<{
  readonly displayName: string
  readonly brand: string
  readonly iconDataUrl: string
  readonly darkIconDataUrl: string
}> {
  const normalizedId = input.providerId.trim()
  const lowerId = normalizedId.toLowerCase()
  const strippedCordisxId = lowerId.startsWith('cordisx-') ? lowerId.slice('cordisx-'.length) : lowerId

  let displayName = FRIENDLY_PROVIDER_NAMES[lowerId] ?? FRIENDLY_PROVIDER_NAMES[strippedCordisxId]
  if (!displayName) {
    if (input.configuredTitle === 'OpenRouter (Native Responses)') displayName = 'OpenRouter'
    else if (input.configuredTitle && input.configuredTitle.trim() && input.configuredTitle !== normalizedId) {
      displayName = input.configuredTitle.trim()
    } else {
      displayName = FRIENDLY_PROVIDER_NAMES[lowerId] ?? normalizedId
    }
  }

  let brand: string | undefined
  if (lowerId === 'aiden' || lowerId === 'fm-aiden' || strippedCordisxId === 'aiden') brand = 'aiden'
  else if (
    lowerId === 'fm-ark' || lowerId === 'bytedance-ark' || lowerId.includes('ark')
    || displayName.includes('方舟')
  ) brand = 'ark'
  else if (lowerId === 'fm-doubao' || lowerId.includes('doubao') || displayName.includes('豆包')) brand = 'doubao'
  else if (lowerId.includes('deepseek')) brand = 'deepseek'
  else if (lowerId.includes('openrouter')) brand = 'openrouter'
  else if (lowerId.includes('opencode')) brand = 'opencode'
  else {
    brand = inferProviderBrand({
      providerId: strippedCordisxId,
      ...(input.configuredTitle === undefined ? {} : { title: input.configuredTitle }),
      ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
    })
  }
  const resolvedBrand = brand ?? 'generic'

  const assetFiles = ASSET_BRAND_FILES[resolvedBrand]
  if (assetFiles !== undefined) {
    const [light, dark] = await Promise.all([
      readModelBrandFileDataUrl(assetFiles.light),
      readModelBrandFileDataUrl(assetFiles.dark),
    ])
    if (light && dark) {
      return { displayName, brand: resolvedBrand, iconDataUrl: light, darkIconDataUrl: dark }
    }
  }
  const inline = INLINE_BRAND_SVGS[resolvedBrand] ?? INLINE_BRAND_SVGS.generic!
  return {
    displayName,
    brand: resolvedBrand,
    iconDataUrl: svgToDataUrl(inline.light),
    darkIconDataUrl: svgToDataUrl(inline.dark),
  }
}

export function formatFriendlyAgyModelLabel(serviceId: string, modelId: string, rawLabel?: string): string {
  if (rawLabel && rawLabel !== modelId && !rawLabel.startsWith('fm-')) return rawLabel
  // FakeModel scoped model IDs look like `fm-<hash>/<channel>/<account>/<slug>`
  const fmMatch = /^fm-[a-f0-9]+\/[^/]+\/[^/]+\/(.+)$/iu.exec(modelId)
  if (fmMatch?.[1]) return fmMatch[1]
  if ((serviceId === 'fm-ark' || serviceId === 'bytedance-ark') && modelId.startsWith('bytedance-ark/')) {
    return modelId.slice('bytedance-ark/'.length)
  }
  return rawLabel || modelId
}

function selectPreferredDeclaredProtocol(protocols: readonly HomeConfigProviderProtocol[]): AgyUpstreamWireProtocol {
  if (protocols.includes('openai-completions')) return 'openai-completions'
  if (protocols.includes('openai-responses')) return 'openai-responses'
  if (protocols.includes('google-generative-ai')) return 'google-generative-ai'
  if (protocols.includes('anthropic-messages')) return 'anthropic-messages'
  return 'openai-completions'
}

function declaredModelsForGateway(provider: ReturnType<typeof modelServicesOf>[number]): readonly string[] {
  const ordered = [
    ...(provider.models?.agy ?? []),
    ...(provider.models?.shared ?? []),
    ...(provider.models?.codex ?? []),
    ...(provider.models?.claude ?? []),
    ...(provider.models?.dsh ?? []),
  ]
  return [...new Set(ordered.filter(model => typeof model === 'string' && model.trim().length > 0))]
}

async function loadServiceOwnerModels(
  cordisxHomeDir: string,
  profileId: string,
): Promise<readonly AgyCatalogServiceEntry[]> {
  const candidates = [profileId, ...(profileId === 'default' ? [] : ['default'])]
  for (const candidateProfile of candidates) {
    const serverPath = path.join(cordisxHomeDir, 'run', 'model-api', candidateProfile, 'server.json')
    try {
      const binding = JSON.parse(await readFile(serverPath, 'utf8')) as {
        readonly baseUrl?: unknown
        readonly accessKeyFile?: unknown
      }
      if (typeof binding.baseUrl !== 'string' || typeof binding.accessKeyFile !== 'string') continue
      const accessKey = (await readFile(binding.accessKeyFile, 'utf8')).trim()
      if (!accessKey) continue
      const response = await fetch(`${binding.baseUrl.replace(/\/$/u, '')}/models`, {
        headers: { authorization: `Bearer ${accessKey}` },
        signal: AbortSignal.timeout(2_500),
      })
      if (!response.ok) continue
      const payload = await response.json() as {
        readonly data?: readonly {
          readonly provider_id?: unknown
          readonly model_id?: unknown
          readonly display_name?: unknown
        }[]
      }
      if (!Array.isArray(payload.data)) continue
      const grouped = new Map<string, AgyCatalogModelEntry[]>()
      for (const item of payload.data) {
        if (typeof item.provider_id !== 'string' || typeof item.model_id !== 'string') continue
        if (item.provider_id === 'openai' || item.provider_id.toLowerCase() === 'modelhub') continue
        const list = grouped.get(item.provider_id) ?? []
        if (!list.some(existing => existing.id === item.model_id)) {
          list.push({
            id: item.model_id,
            label: formatFriendlyAgyModelLabel(
              item.provider_id,
              item.model_id,
              typeof item.display_name === 'string' ? item.display_name : undefined,
            ),
          })
        }
        grouped.set(item.provider_id, list)
      }
      const entries: AgyCatalogServiceEntry[] = []
      for (const [providerId, models] of grouped) {
        if (models.length === 0) continue
        const branding = await resolveAgyProviderBranding({ providerId })
        entries.push({
          id: providerId,
          displayName: branding.displayName,
          brand: branding.brand,
          iconDataUrl: branding.iconDataUrl,
          darkIconDataUrl: branding.darkIconDataUrl,
          source: 'managed-service',
          upstreamProtocol: 'cordisx-service-model-api',
          baseUrl: binding.baseUrl.replace(/\/$/u, ''),
          headers: { authorization: `Bearer ${accessKey}` },
          apiKey: accessKey,
          models,
          defaultModelId: models[0]!.id,
        })
      }
      return entries
    } catch { /* Service owner not running or unreachable for this profile candidate. */ }
  }
  return []
}

async function loadDeclaredModelServices(
  config: HomeConfig,
  mergedEnv: NodeJS.ProcessEnv,
  selfPorts: readonly number[],
  existingIds: ReadonlySet<string>,
): Promise<readonly AgyCatalogServiceEntry[]> {
  const entries: AgyCatalogServiceEntry[] = []
  for (const provider of modelServicesOf(config.providers)) {
    if (provider.enabled === false || existingIds.has(provider.id)) continue
    if (provider.id.toLowerCase() === 'modelhub') continue
    if (isSelfLoopingModelServiceEndpoint(provider.baseUrl, selfPorts)) continue
    const key = mergedEnv[provider.apiKeyEnv]?.trim()
    if (!key) continue
    const models = declaredModelsForGateway(provider)
    if (models.length === 0) continue
    const headers: Record<string, string> = { ...provider.runtimeOptions?.codex?.http_headers }
    let missingHeaderEnv = false
    for (const [headerName, envRef] of Object.entries(provider.runtimeOptions?.codex?.env_http_headers ?? {})) {
      const value = mergedEnv[envRef]?.trim()
      if (!value) {
        missingHeaderEnv = true
        break
      }
      headers[headerName] = value
    }
    if (missingHeaderEnv) continue
    const upstreamProtocol = provider.runtimeProtocols?.agy ?? selectPreferredDeclaredProtocol(provider.protocols)
    const branding = await resolveAgyProviderBranding({
      providerId: provider.id,
      configuredTitle: provider.displayName,
      baseUrl: provider.baseUrl,
    })
    const catalogModels = models.map(id => ({
      id,
      label: formatFriendlyAgyModelLabel(provider.id, id),
    }))
    entries.push({
      id: provider.id,
      displayName: branding.displayName,
      brand: branding.brand,
      iconDataUrl: branding.iconDataUrl,
      darkIconDataUrl: branding.darkIconDataUrl,
      source: 'model-service',
      upstreamProtocol,
      baseUrl: provider.baseUrl.replace(/\/+$/u, ''),
      headers,
      apiKey: key,
      models: catalogModels,
      defaultModelId: catalogModels[0]!.id,
    })
  }
  return entries
}

async function loadCodexProfileServices(
  config: HomeConfig,
  cordisxHomeDir: string,
  profileId: string,
  mergedEnv: NodeJS.ProcessEnv,
  selfPorts: readonly number[],
  existingIds: ReadonlySet<string>,
): Promise<readonly AgyCatalogServiceEntry[]> {
  const codexApp = config.apps.codex
  const codexProfile = codexApp?.profiles[profileId]
    ?? (codexApp ? codexApp.profiles[codexApp.defaultProfile] : undefined)
  if (!codexProfile) return []
  const codexHome = codexProfile.dataMode === 'host-isolated'
    ? path.join(cordisxHomeDir, 'apps', 'codex', 'profiles', profileId, 'codex-home')
    : mergedEnv.CODEX_HOME
    ? path.resolve(mergedEnv.CODEX_HOME)
    : path.join(mergedEnv.HOME ?? os.homedir(), '.codex')

  let nativeProviders: readonly CodexConfigNativeProvider[] = []
  const projection = await codexConfigModelProviders(
    codexHome,
    codexProfile.configModelCatalogs,
    codexProfile.selectorIcons,
    providers => {
      nativeProviders = providers
    },
  ).catch(() => undefined)
  if (!projection || !projection.sourceAvailable) return []

  const entries: AgyCatalogServiceEntry[] = []
  for (const projected of projection.providers) {
    if (existingIds.has(projected.providerId)) continue
    if (projected.providerId === 'openai' || projected.providerId.toLowerCase() === 'modelhub') continue
    const details = nativeProviders.find(item => item.providerId === projected.providerId)
    if (!details?.endpoint || details.requiresOpenAiAuth || !details.runtimeOptionsValid) continue
    if (details.endpoint.toLowerCase().includes('aidp.bytedance.net/api/modelhub')) continue
    if (isSelfLoopingModelServiceEndpoint(details.endpoint, selfPorts)) continue
    if (projected.models.length === 0) continue

    const apiKey = details.credential.kind === 'inline-private'
      ? details.credential.token
      : details.credential.kind === 'environment'
      ? mergedEnv[details.credential.reference]?.trim()
      : details.credential.kind === 'none'
      ? ''
      : undefined
    if (apiKey === undefined || /[\r\n\0]/u.test(apiKey)) continue

    const headers: Record<string, string> = { ...details.runtimeOptions?.codex?.http_headers }
    let missingHeader = false
    for (const [headerName, envRef] of Object.entries(details.runtimeOptions?.codex?.env_http_headers ?? {})) {
      const value = mergedEnv[envRef]?.trim()
      if (!value) {
        missingHeader = true
        break
      }
      headers[headerName] = value
    }
    if (missingHeader) continue

    const branding = await resolveAgyProviderBranding({
      providerId: projected.providerId,
      ...(projected.title === undefined ? {} : { configuredTitle: projected.title }),
      baseUrl: details.endpoint,
    })
    const models = projected.models.map(model => ({
      id: model.id,
      label: formatFriendlyAgyModelLabel(projected.providerId, model.id, model.label),
    }))
    entries.push({
      id: projected.providerId,
      displayName: branding.displayName,
      brand: branding.brand,
      iconDataUrl: branding.iconDataUrl,
      darkIconDataUrl: branding.darkIconDataUrl,
      source: 'codex-config',
      upstreamProtocol: details.wireApi === 'chat-completions' ? 'openai-completions' : 'openai-responses',
      baseUrl: details.endpoint.replace(/\/+$/u, ''),
      headers,
      ...(apiKey ? { apiKey } : {}),
      models,
      defaultModelId: projected.defaultModelId ?? models[0]!.id,
    })
  }
  return entries
}

export async function loadAggregatedAgyCatalog(options: {
  readonly configPath: string
  readonly profileId: string
  readonly environment: NodeJS.ProcessEnv
  readonly gatewayPort?: number
}): Promise<readonly AgyCatalogServiceEntry[]> {
  const cordisxHomeDir = path.dirname(path.resolve(options.configPath))
  const config = await loadHomeConfig(options.configPath)
  const mergedEnv = mergeHomeEnvironment(options.environment, config.environmentVariables)
  const recordedPorts = await readRecordedModelApiPorts(cordisxHomeDir).catch(() => [])
  const selfPorts = collectSelfModelApiPorts({
    ...(options.gatewayPort === undefined ? {} : { explicitPorts: [options.gatewayPort] }),
    environment: mergedEnv,
    recordedPorts,
  })

  const managedEntries = await loadServiceOwnerModels(cordisxHomeDir, options.profileId)
  const seen = new Set(managedEntries.map(entry => entry.id))
  const declaredEntries = await loadDeclaredModelServices(config, mergedEnv, selfPorts, seen)
  for (const entry of declaredEntries) seen.add(entry.id)
  const codexEntries = await loadCodexProfileServices(
    config,
    cordisxHomeDir,
    options.profileId,
    mergedEnv,
    selfPorts,
    seen,
  )
  const rawEntries = [...managedEntries, ...declaredEntries, ...codexEntries]
  const preferences = config.modelPreferences
  if (!preferences || Object.keys(preferences).length === 0) return rawEntries
  const projectedEntries: AgyCatalogServiceEntry[] = []
  for (const entry of rawEntries) {
    const pref = preferences[entry.id]
    if (!pref) {
      projectedEntries.push(entry)
      continue
    }
    const projected = applyProviderModelPreferences(entry.models, pref, entry.defaultModelId)
    if (projected.models.length === 0) continue
    projectedEntries.push({
      ...entry,
      models: projected.models,
      defaultModelId: projected.defaultModelId ?? projected.models[0]!.id,
    })
  }
  return projectedEntries
}

export function selectInitialAgyActiveProvider(
  services: readonly AgyCatalogServiceEntry[],
  preferred?: { readonly serviceId?: string; readonly modelId?: string },
): AgyActiveSelection | undefined {
  if (services.length === 0) return undefined
  const now = new Date().toISOString()
  if (preferred?.serviceId) {
    const matchedService = services.find(service => service.id === preferred.serviceId)
    if (matchedService) {
      const matchedModel = preferred.modelId
        ? matchedService.models.find(model => model.id === preferred.modelId)?.id
        : undefined
      return {
        serviceId: matchedService.id,
        modelId: matchedModel ?? matchedService.defaultModelId,
        updatedAt: now,
      }
    }
  }
  const first = services[0]!
  return {
    serviceId: first.id,
    modelId: first.defaultModelId,
    updatedAt: now,
  }
}

/**
 * Produces a bounded, comma-safe `AGY_LLM_GATEWAY_MODELS` list so 300+ OpenRouter
 * models never flood Antigravity's 1-level dropdown while keeping `cordisx/active`
 * and top models from each enabled service immediately selectable.
 */
export function buildAdvertisedAgyGatewayModels(
  services: readonly AgyCatalogServiceEntry[],
  active: Pick<AgyActiveSelection, 'serviceId' | 'modelId'> | undefined,
): readonly string[] {
  const output: string[] = [CORDISX_ACTIVE_GATEWAY_MODEL]
  const seen = new Set<string>(output)
  const add = (qualified: string) => {
    if (output.length >= MAX_ADVERTISED_GATEWAY_MODELS) return
    if (!qualified || qualified.includes(',') || /[\r\n\0]/u.test(qualified) || seen.has(qualified)) return
    seen.add(qualified)
    output.push(qualified)
  }

  if (active) {
    const activeService = services.find(service => service.id === active.serviceId)
    if (activeService) {
      add(`${activeService.id}/${active.modelId}`)
      let count = 1
      for (const model of activeService.models) {
        if (count >= ACTIVE_SERVICE_ADVERTISED_LIMIT) break
        const before = output.length
        add(`${activeService.id}/${model.id}`)
        if (output.length > before) count += 1
      }
    }
  }

  for (const service of services) {
    if (service.id === active?.serviceId) continue
    let count = 0
    for (const model of service.models) {
      if (count >= SECONDARY_SERVICE_ADVERTISED_LIMIT || output.length >= MAX_ADVERTISED_GATEWAY_MODELS) break
      const before = output.length
      add(`${service.id}/${model.id}`)
      if (output.length > before) count += 1
    }
  }

  return output
}

export function resolveAgyGatewayRoute(
  requestedModel: string,
  services: readonly AgyCatalogServiceEntry[],
  active: Pick<AgyActiveSelection, 'serviceId' | 'modelId'> | undefined,
): AgyResolvedGatewayRoute {
  const trimmed = requestedModel.trim().replace(/^models\//u, '')
  if (services.length === 0) {
    throw new Error('No enabled CordisX model services are available in this profile')
  }

  if (!trimmed || trimmed === CORDISX_ACTIVE_GATEWAY_MODEL || trimmed === 'default') {
    const chosen = active
      ? services.find(service => service.id === active.serviceId)
      : services[0]
    const service = chosen ?? services[0]!
    const modelEntry = (active && service.id === active.serviceId
      ? service.models.find(item => item.id === active.modelId)
      : undefined)
      ?? service.models[0]!
    const modelId = active && service.id === active.serviceId ? active.modelId : modelEntry.id
    return {
      requestedModel: trimmed || CORDISX_ACTIVE_GATEWAY_MODEL,
      dynamicActive: true,
      service,
      modelId,
      modelLabel: service.models.find(item => item.id === modelId)?.label
        ?? formatFriendlyAgyModelLabel(service.id, modelId),
    }
  }

  // Match longest `<serviceId>/` prefix first so service IDs like `opencode-go` win over `opencode`
  // and model IDs with embedded slashes (`anthropic/claude-sonnet-4`, `bytedance-ark/gpt-6.2-sol`) stay intact.
  const byLongestId = [...services].sort((a, b) => b.id.length - a.id.length)
  for (const service of byLongestId) {
    const prefix = `${service.id}/`
    if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
      const modelId = trimmed.slice(prefix.length)
      return {
        requestedModel: trimmed,
        dynamicActive: false,
        service,
        modelId,
        modelLabel: service.models.find(item => item.id === modelId)?.label
          ?? formatFriendlyAgyModelLabel(service.id, modelId),
      }
    }
  }

  // Also support `serviceId::modelId` notation used by CordisX service-model-api.
  const doubleColon = trimmed.indexOf('::')
  if (doubleColon > 0) {
    const serviceId = trimmed.slice(0, doubleColon)
    const modelId = trimmed.slice(doubleColon + 2)
    const service = services.find(item => item.id === serviceId)
    if (service && modelId) {
      return {
        requestedModel: trimmed,
        dynamicActive: false,
        service,
        modelId,
        modelLabel: service.models.find(item => item.id === modelId)?.label
          ?? formatFriendlyAgyModelLabel(service.id, modelId),
      }
    }
  }

  // Bare model ID fallback: check active service first, then any service advertising that exact model ID.
  if (active) {
    const activeService = services.find(service => service.id === active.serviceId)
    const activeMatch = activeService?.models.find(model => model.id === trimmed)
    if (activeService && activeMatch) {
      return {
        requestedModel: trimmed,
        dynamicActive: false,
        service: activeService,
        modelId: activeMatch.id,
        modelLabel: activeMatch.label,
      }
    }
  }
  for (const service of services) {
    const match = service.models.find(model => model.id === trimmed)
    if (match) {
      return {
        requestedModel: trimmed,
        dynamicActive: false,
        service,
        modelId: match.id,
        modelLabel: match.label,
      }
    }
  }

  throw new Error(
    `Unknown model route "${trimmed}"; select a model from CordisX or use "${CORDISX_ACTIVE_GATEWAY_MODEL}"`,
  )
}
