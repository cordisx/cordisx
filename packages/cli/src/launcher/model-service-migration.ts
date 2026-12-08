import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'smol-toml'
import {
  type HomeConfig,
  type HomeConfigProviderProtocol,
  loadHomeConfig,
  parseHomeConfig,
  updateHomeConfigAtomic,
} from '../config/home-config.js'
import { isModelServiceProviderId } from '../config/home-config-model-service.js'
import {
  MODEL_SERVICE_HEADER_ENV_PREFIX,
  parseModelServiceRuntimeOptions,
} from '../config/model-service-runtime-options.js'
import { modelServiceKeyEnv, type ModelServiceRuntimeOptions } from '../model-service-contracts.js'
import { archiveDeprecatedModelHubRecord, isDeprecatedModelHubNativeDirect } from './archived-model-providers.js'
import { isDeepSeekOfficialEndpoint } from './model-catalog/deepseek.js'
import { isOpenCodeGoEndpoint } from './model-catalog/opencode-go.js'
import { isOpenRouterEndpoint } from './model-catalog/openrouter.js'

const MAX_CONFIG_BYTES = 4 * 1024 * 1024
const MAX_CATALOG_BYTES = 32 * 1024 * 1024
const MAX_PROMOTED_MODELS = 512
const ENVIRONMENT_KEY = /^[A-Z_][A-Z0-9_]{0,127}$/u
const MANAGED_PROVIDER_IDS = new Set(['openai', 'aiden', 'traex'])

interface MigrationReceipt {
  readonly schemaVersion: 1
  readonly promotedIds: readonly string[]
  readonly archivedIds: readonly string[]
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value)
    ? value.trim()
    : undefined

function isManagedOrReservedProvider(id: string, baseUrl: string): boolean {
  const lower = id.toLowerCase()
  if (MANAGED_PROVIDER_IDS.has(lower) || lower.startsWith('fm-') || lower.startsWith('cordisx-')) return true
  try {
    const url = new URL(baseUrl)
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]') return true
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return true
    return false
  } catch {
    return true
  }
}

function normalizedDisplayName(id: string, rawTitle: string, baseUrl: string): string {
  if (isDeepSeekOfficialEndpoint(baseUrl) && rawTitle.toLowerCase() === 'deepseek') return 'DeepSeek'
  if (
    isOpenRouterEndpoint(baseUrl)
    && (rawTitle === 'OpenRouter (Native Responses)' || rawTitle.toLowerCase() === 'openrouter')
  ) {
    return 'OpenRouter'
  }
  if (isOpenCodeGoEndpoint(baseUrl) && rawTitle.toLowerCase() === 'opencode-go') return 'OpenCode Go'
  return rawTitle || id
}

function inferredProtocols(baseUrl: string, wireApi: 'responses' | 'chat-completions'): HomeConfigProviderProtocol[] {
  if (isDeepSeekOfficialEndpoint(baseUrl) || isOpenRouterEndpoint(baseUrl) || isOpenCodeGoEndpoint(baseUrl)) {
    return ['openai-responses', 'openai-completions', 'anthropic-messages']
  }
  return wireApi === 'responses' ? ['openai-responses', 'openai-completions'] : ['openai-completions']
}

async function readBoundedCatalogSlugs(codexHome: string, catalogRef: string | undefined): Promise<string[]> {
  if (!catalogRef) return []
  try {
    const resolved = path.isAbsolute(catalogRef) ? catalogRef : path.resolve(codexHome, catalogRef)
    const info = await stat(resolved)
    if (!info.isFile() || info.size > MAX_CATALOG_BYTES) return []
    const parsed = record(JSON.parse(await readFile(resolved, 'utf8')))
    if (!Array.isArray(parsed?.models)) return []
    const seen = new Set<string>()
    const slugs: string[] = []
    for (const item of parsed.models) {
      const slug = text(record(item)?.slug, 512)
      if (!slug || seen.has(slug)) continue
      seen.add(slug)
      slugs.push(slug)
      if (slugs.length >= MAX_PROMOTED_MODELS) break
    }
    return slugs
  } catch {
    return []
  }
}

async function readMigrationReceipt(receiptPath: string): Promise<MigrationReceipt> {
  try {
    const parsed = record(JSON.parse(await readFile(receiptPath, 'utf8')))
    const promotedIds = Array.isArray(parsed?.promotedIds)
      ? parsed.promotedIds.filter((v): v is string => typeof v === 'string')
      : []
    const archivedIds = Array.isArray(parsed?.archivedIds)
      ? parsed.archivedIds.filter((v): v is string => typeof v === 'string')
      : []
    return { schemaVersion: 1, promotedIds, archivedIds }
  } catch {
    return { schemaVersion: 1, promotedIds: [], archivedIds: [] }
  }
}

async function writeMigrationReceipt(receiptPath: string, receipt: MigrationReceipt): Promise<void> {
  await mkdir(path.dirname(receiptPath), { recursive: true, mode: 0o700 })
  await writeFile(
    receiptPath,
    `${
      JSON.stringify(
        {
          schemaVersion: 1,
          promotedIds: [...new Set(receipt.promotedIds)].sort(),
          archivedIds: [...new Set(receipt.archivedIds)].sort(),
        },
        null,
        2,
      )
    }\n`,
    { mode: 0o600 },
  )
}

export function resolveMigratableCodexHomes(
  config: HomeConfig,
  configPath: string,
  environment: Readonly<Record<string, string | undefined>>,
  explicitCodexHome?: string,
): readonly { readonly profileId: string; readonly codexHome: string }[] {
  const cordisxHome = path.dirname(path.resolve(configPath))
  const codexApp = config.apps.codex
  if (!codexApp) return []
  const explicit = text(explicitCodexHome, 4_096) ?? text(environment.CODEX_HOME, 4_096)
  const home = text(environment.HOME, 4_096)
  const sharedDefault = explicit
    ?? (home && path.resolve(cordisxHome) === path.resolve(home, '.cordisx') ? path.join(home, '.codex') : undefined)
  const targets: Array<{ profileId: string; codexHome: string }> = []
  for (const [profileId, profile] of Object.entries(codexApp.profiles)) {
    const targetHome = profile.dataMode === 'host-isolated'
      ? path.join(cordisxHome, 'apps', 'codex', 'profiles', profileId, 'codex-home')
      : sharedDefault
    if (targetHome) targets.push({ profileId, codexHome: targetHome })
  }
  return targets
}

const activeMigrations = new Map<string, Promise<void>>()

/**
 * Safe, idempotent, non-destructive promotion of Codex-only `[model_providers.*]`
 * into shared cross-app `HomeConfig.providers` (`kind: 'model-service'`), plus
 * archival of deprecated `ModelHub (Native Direct)`.
 */
export async function reconcileCodexProvidersToModelServices(
  configPath: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly codexHome?: string | undefined; readonly archiveCodexToml?: boolean | undefined } = {},
): Promise<void> {
  const resolvedConfigPath = path.resolve(configPath)
  const inflight = activeMigrations.get(resolvedConfigPath)
  if (inflight) return await inflight
  const run = reconcileOnce(resolvedConfigPath, environment, options).finally(() => {
    activeMigrations.delete(resolvedConfigPath)
  })
  activeMigrations.set(resolvedConfigPath, run)
  await run
}

async function reconcileOnce(
  configPath: string,
  environment: Readonly<Record<string, string | undefined>>,
  options: { readonly codexHome?: string | undefined; readonly archiveCodexToml?: boolean | undefined },
): Promise<void> {
  let config: HomeConfig
  try {
    config = await loadHomeConfig(configPath)
  } catch {
    return
  }
  const targets = resolveMigratableCodexHomes(config, configPath, environment, options.codexHome)
  if (targets.length === 0) return

  const cordisxHome = path.dirname(configPath)
  const receiptPath = path.join(cordisxHome, 'state', 'codex-model-service-migration.v1.json')
  const receipt = await readMigrationReceipt(receiptPath)
  const promotedSet = new Set(receipt.promotedIds)
  const archivedSet = new Set(receipt.archivedIds)
  const existingProviderIds = new Set(config.providers.map(provider => provider.id))

  const newDeclarations: Array<Record<string, unknown>> = []
  const newCredentials = new Map<string, { name: string; value: string; description: string }>()
  const catalogsToDropByProfile = new Map<string, Set<string>>()
  let receiptDirty = false

  for (const { profileId, codexHome } of targets) {
    const profile = config.apps.codex?.profiles[profileId]
    const mappings = profile?.configModelCatalogs ?? {}
    const tomlPath = path.join(codexHome, 'config.toml')
    let parsedToml: Record<string, unknown> = {}
    try {
      const info = await stat(tomlPath)
      if (!info.isFile() || info.size > MAX_CONFIG_BYTES) continue
      parsedToml = record(parse(await readFile(tomlPath, 'utf8'))) ?? {}
    } catch {
      continue
    }
    const configured = record(parsedToml.model_providers) ?? {}
    const activeProvider = text(parsedToml.model_provider, 128)
    const activeModel = text(parsedToml.model, 512)

    for (const [rawId, rawTable] of Object.entries(configured)) {
      const id = text(rawId, 96)
      const table = record(rawTable)
      if (!id || !table) continue
      const rawTitle = text(table.name, 200) ?? id
      const rawBaseUrl = text(table.base_url, 2048)

      if (isDeprecatedModelHubNativeDirect({ providerId: id, title: rawTitle, baseUrl: rawBaseUrl })) {
        await archiveDeprecatedModelHubRecord({
          cordisxHome,
          providerId: id,
          title: rawTitle,
          baseUrl: rawBaseUrl,
          wireApi: text(table.wire_api, 64),
          envKey: text(table.env_key, 128),
          catalogPath: mappings[id],
          codexHome,
          archiveCodexToml: options.archiveCodexToml !== false,
        })
        if (Object.hasOwn(mappings, id)) {
          const drop = catalogsToDropByProfile.get(profileId) ?? new Set<string>()
          drop.add(id)
          catalogsToDropByProfile.set(profileId, drop)
        }
        if (!archivedSet.has(id)) {
          archivedSet.add(id)
          receiptDirty = true
        }
        continue
      }

      if (
        !isModelServiceProviderId(id)
        || existingProviderIds.has(id)
        || promotedSet.has(id)
        || !rawBaseUrl
        || table.requires_openai_auth === true
        || isManagedOrReservedProvider(id, rawBaseUrl)
      ) {
        continue
      }

      const wireApi = table.wire_api === undefined || table.wire_api === 'responses'
        ? 'responses'
        : table.wire_api === 'chat-completions'
        ? 'chat-completions'
        : undefined
      if (!wireApi) continue

      const baseUrl = new URL(rawBaseUrl).toString().replace(/\/$/u, '')
      const envKey = text(table.env_key, 128)
      const validEnvKey = envKey && ENVIRONMENT_KEY.test(envKey) && !envKey.startsWith(MODEL_SERVICE_HEADER_ENV_PREFIX)
        ? envKey
        : undefined
      const inlineToken = text(table.experimental_bearer_token, 16_384)
      if (!validEnvKey && !inlineToken) continue

      const apiKeyEnv = validEnvKey ?? modelServiceKeyEnv(id)
      const displayName = normalizedDisplayName(id, rawTitle, baseUrl)
      if (inlineToken) {
        newCredentials.set(apiKeyEnv, {
          name: apiKeyEnv,
          value: inlineToken,
          description: `${displayName} API key (CordisX cross-app model service)`,
        })
      }

      let modelSlugs = await readBoundedCatalogSlugs(codexHome, mappings[id])
      if (modelSlugs.length === 0 && activeProvider === id && activeModel) {
        modelSlugs = [activeModel]
      }
      const protocols = inferredProtocols(baseUrl, wireApi)
      let runtimeOptions: ModelServiceRuntimeOptions | undefined
      try {
        const candidate = parseModelServiceRuntimeOptions({
          codex: {
            ...(table.http_headers === undefined ? {} : { http_headers: table.http_headers }),
            ...(table.env_http_headers === undefined ? {} : { env_http_headers: table.env_http_headers }),
            ...(table.supports_websockets === undefined ? {} : { supports_websockets: table.supports_websockets }),
            ...(table.request_max_retries === undefined ? {} : { request_max_retries: table.request_max_retries }),
            ...(table.stream_max_retries === undefined ? {} : { stream_max_retries: table.stream_max_retries }),
            ...(table.stream_idle_timeout_ms === undefined
              ? {}
              : { stream_idle_timeout_ms: table.stream_idle_timeout_ms }),
          },
        })
        if (candidate.codex && Object.keys(candidate.codex).length > 0) runtimeOptions = candidate
      } catch { /* omit unparseable optional runtime tuning */ }

      const models: Record<string, readonly string[]> = modelSlugs.length === 0
        ? {}
        : {
          shared: modelSlugs,
          ...(protocols.includes('openai-responses') ? { codex: modelSlugs } : {}),
          ...(protocols.includes('anthropic-messages') ? { claude: modelSlugs } : {}),
        }

      const runtimeProtocols = protocols.length > 1
        ? {
          dsh: wireApi === 'responses' ? 'openai-responses' as const : 'openai-completions' as const,
        }
        : undefined

      newDeclarations.push({
        id,
        kind: 'model-service',
        displayName,
        baseUrl,
        apiKeyEnv,
        protocols,
        ...(runtimeProtocols === undefined ? {} : { runtimeProtocols }),
        ...(Object.keys(models).length === 0 ? {} : { models }),
        ...(runtimeOptions === undefined ? {} : { runtimeOptions }),
      })
      existingProviderIds.add(id)
      promotedSet.add(id)
      receiptDirty = true
    }
  }

  if (newDeclarations.length === 0 && catalogsToDropByProfile.size === 0) {
    if (receiptDirty) {
      await writeMigrationReceipt(receiptPath, {
        schemaVersion: 1,
        promotedIds: [...promotedSet],
        archivedIds: [...archivedSet],
      }).catch(() => undefined)
    }
    return
  }

  try {
    await updateHomeConfigAtomic(current => {
      const currentIds = new Set(current.providers.map(provider => provider.id))
      const additions = newDeclarations.filter(decl => !currentIds.has(decl.id as string))
      const envVars = [...current.environmentVariables]
      for (const cred of newCredentials.values()) {
        const existing = envVars.find(item => item.name === cred.name)
        if (!existing) {
          envVars.push({ name: cred.name, value: cred.value, enabled: true, description: cred.description })
        }
      }
      let nextApps = current.apps
      if (catalogsToDropByProfile.size > 0 && current.apps.codex) {
        const nextProfiles = { ...current.apps.codex.profiles }
        for (const [profileId, dropSet] of catalogsToDropByProfile) {
          const existingProfile = nextProfiles[profileId]
          if (!existingProfile?.configModelCatalogs) continue
          const remaining = Object.fromEntries(
            Object.entries(existingProfile.configModelCatalogs).filter(([key]) => !dropSet.has(key)),
          )
          const { configModelCatalogs: _old, ...restProfile } = existingProfile
          nextProfiles[profileId] = Object.keys(remaining).length > 0
            ? { ...restProfile, configModelCatalogs: remaining }
            : restProfile
        }
        nextApps = { ...current.apps, codex: { ...current.apps.codex, profiles: nextProfiles } }
      }
      return parseHomeConfig({
        ...current,
        apps: nextApps,
        environmentVariables: envVars,
        providers: [...current.providers, ...additions],
      })
    }, configPath)
    await writeMigrationReceipt(receiptPath, {
      schemaVersion: 1,
      promotedIds: [...promotedSet],
      archivedIds: [...archivedSet],
    })
  } catch { /* fail safe without interrupting reads */ }
}
