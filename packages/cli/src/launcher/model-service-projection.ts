import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  type HomeConfigApp,
  type HomeConfigModelServiceProvider,
  type HomeConfigProvider,
  loadHomeConfig,
} from '../config/home-config.js'
import { inferProviderBrand } from '../model-selector-branding.js'
import {
  type CodexConfigModelProviderProjection,
  codexConfigModelProviders,
  readCodexModelCatalogModels,
} from './codex-config-model-providers.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import { projectModelServiceCodexOptions } from './model-service-codex-options-projection.js'
import { collectSelfModelApiPorts, isSelfLoopingModelServiceEndpoint } from './model-service-validation.js'
import { applyCodexProviderTargetPlans, readCodexProviderTarget } from './provider-profile-sync-codex-target.js'

/**
 * Projects `model-service` provider declarations into each app's own native
 * configuration. A declaration never starts a process: it only adds the
 * provider entry the app reads when it starts.
 */

export const MODEL_SERVICE_PROTOCOLS = [
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
  'google-generative-ai',
] as const

/**
 * Codex only loads `wire_api = "responses"`: `chat` was retired and any other
 * value makes the whole config.toml fail to load. A declaration therefore
 * reaches Codex only when it speaks `openai-responses`.
 */
const CODEX_WIRE_API = 'responses' as const

/** Claude Code speaks Anthropic Messages only. */
export function claudeSpeaks(provider: HomeConfigModelServiceProvider): boolean {
  return provider.protocols.includes('anthropic-messages')
}

export function codexSpeaks(provider: HomeConfigModelServiceProvider): boolean {
  return provider.protocols.includes('openai-responses')
}

export function modelServicesOf(providers: readonly HomeConfigProvider[]): readonly HomeConfigModelServiceProvider[] {
  return providers.filter((provider): provider is HomeConfigModelServiceProvider => provider.kind === 'model-service')
}

function applies(provider: HomeConfigModelServiceProvider, appId: string): boolean {
  return provider.appliesTo === undefined || provider.appliesTo.includes(appId)
}

const DECLARED_PLUGIN_ID = 'cordisx.model-service'

/** Projects one declaration into the catalog entry shape both apps' selectors read. */
export function declarationCatalogEntry(
  provider: HomeConfigModelServiceProvider,
  appId: string,
  existing?: NativeModelProviderCatalogEntry,
): NativeModelProviderCatalogEntry {
  const models = modelsForApp(provider, appId)
  const existingModels = new Map((existing?.models ?? []).map(model => [model.id, model]))
  const inferredBrand = inferProviderBrand({
    providerId: provider.id,
    baseUrl: provider.baseUrl,
    title: provider.displayName,
  })
  const selectorBrand = provider.selectorBrand !== undefined
    ? Object.freeze({ brand: provider.selectorBrand, source: 'override' as const })
    : existing?.selectorBrand
      ?? (inferredBrand === undefined
        ? undefined
        : Object.freeze({ brand: inferredBrand, source: 'inferred' as const }))
  const display = provider.icon !== undefined
    ? Object.freeze({
      providerId: provider.id,
      title: provider.displayName,
      icon: provider.icon,
      ...(provider.selectorBrand === undefined ? {} : { selectorBrand: provider.selectorBrand }),
    })
    : existing?.display
  const defaultModelId = existing?.defaultModelId !== undefined && models.includes(existing.defaultModelId)
    ? existing.defaultModelId
    : models[0]
  return Object.freeze({
    providerId: provider.id,
    pluginId: DECLARED_PLUGIN_ID,
    title: provider.displayName,
    ...(selectorBrand === undefined ? {} : { selectorBrand }),
    ...(display === undefined ? {} : { display }),
    models: Object.freeze(models.map(id => {
      const prior = existingModels.get(id)
      return prior === undefined ? Object.freeze({ id, label: id, aliases: Object.freeze([]) }) : prior
    })),
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
  })
}

/**
 * Enrich declared Codex model-service entries with `reasoningCapabilities`, labels,
 * aliases, and icons from the profile's `configModelCatalogs` and `selectorIcons`.
 */
export async function resolveDeclaredCodexProviders(
  services: readonly HomeConfigModelServiceProvider[],
  input: { readonly codexHome: string; readonly configPath: string; readonly profileId: string },
): Promise<readonly NativeModelProviderCatalogEntry[]> {
  if (services.length === 0) return []
  let existingById = new Map<string, NativeModelProviderCatalogEntry>()
  let configModelCatalogs: Readonly<Record<string, string>> | undefined
  try {
    const config = await loadHomeConfig(input.configPath)
    const profile = config.apps.codex?.profiles[input.profileId]
    configModelCatalogs = profile?.configModelCatalogs
    const projection = await codexConfigModelProviders(
      input.codexHome,
      configModelCatalogs,
      profile?.selectorIcons,
    )
    existingById = new Map(projection.providers.map(provider => [provider.providerId, provider]))
  } catch {
    // Fall back to bare declarations when config or catalog files cannot be read.
  }
  const results: NativeModelProviderCatalogEntry[] = []
  for (const service of services) {
    let existing = existingById.get(service.id)
    const hasReasoning = existing?.models.some(m => m.reasoningCapabilities !== undefined) ?? false
    const catalogFile = configModelCatalogs?.[service.id]
    if (!hasReasoning && catalogFile !== undefined) {
      try {
        const models = await readCodexModelCatalogModels(catalogFile, input.codexHome)
        if (models.length > 0) {
          existing = Object.freeze({
            providerId: service.id,
            pluginId: existing?.pluginId ?? DECLARED_PLUGIN_ID,
            ...(existing?.title === undefined ? {} : { title: existing.title }),
            ...(existing?.display === undefined ? {} : { display: existing.display }),
            ...(existing?.selectorBrand === undefined ? {} : { selectorBrand: existing.selectorBrand }),
            ...(existing?.defaultModelId === undefined ? {} : { defaultModelId: existing.defaultModelId }),
            models,
          })
        }
      } catch {
        // Ignore unreadable provider catalog files and retain bare declaration.
      }
    }
    results.push(declarationCatalogEntry(service, 'codex', existing))
  }
  return results
}

/**
 * Adds every enabled declaration to a Codex projection read from `config.toml`.
 *
 * A declaration wins over a native table of the same id: it is the entry the
 * user manages in CordisX, and the native table is the copy a previous launch
 * projected from it.
 */
export function mergeDeclaredIntoCodexProjection(
  projection: CodexConfigModelProviderProjection,
  providers: readonly HomeConfigProvider[],
): CodexConfigModelProviderProjection {
  const declared = servicesForApp(providers, 'codex')
  if (declared.length === 0) return projection
  const declaredIds = new Set(declared.map(provider => provider.id))
  const existingById = new Map(projection.providers.map(provider => [provider.providerId, provider]))
  const wireApis = new Map(projection.providerWireApis)
  for (const provider of declared) wireApis.set(provider.id, CODEX_WIRE_API)
  const ids = new Set([...projection.providerIds].filter(id => !declaredIds.has(id)))
  for (const provider of declared) ids.add(provider.id)
  return Object.freeze({
    ...projection,
    providers: Object.freeze([
      ...projection.providers.filter(provider => !declaredIds.has(provider.providerId)),
      ...declared.map(provider => declarationCatalogEntry(provider, 'codex', existingById.get(provider.id))),
    ]),
    providerIds: ids,
    providerWireApis: wireApis,
  })
}

/** Enabled declarations that both target this app and speak a protocol the app understands. */
export function servicesForApp(
  providers: readonly HomeConfigProvider[],
  appId: string,
): readonly HomeConfigModelServiceProvider[] {
  const appliesApp = appId === 'agy-acp' ? 'agy' : appId
  const speaks = appId === 'claude'
    ? claudeSpeaks
    : appId === 'codex'
    ? codexSpeaks
    : appId === 'agy'
    ? (provider: HomeConfigModelServiceProvider) =>
      provider.protocols.includes('google-generative-ai') || provider.protocols.includes('openai-completions')
    : appId === 'dsh' || appId === 'agy-acp'
    ? (provider: HomeConfigModelServiceProvider) =>
      provider.protocols.some(protocol => (MODEL_SERVICE_PROTOCOLS as readonly string[]).includes(protocol))
    : undefined
  if (speaks === undefined) return Object.freeze([])
  return Object.freeze(
    modelServicesOf(providers)
      .filter(provider => provider.enabled !== false && applies(provider, appliesApp) && speaks(provider)),
  )
}

export function modelsForApp(
  provider: HomeConfigModelServiceProvider,
  appId: string,
): readonly string[] {
  const lookupApp = appId === 'agy-acp' ? 'agy' : appId
  const explicit = provider.models?.[lookupApp] ?? provider.models?.shared
  if (explicit !== undefined) return explicit
  if (appId !== 'dsh' && appId !== 'agy-acp') return []
  // Existing declarations already name the models available through their
  // Codex and Claude protocols. Multi-protocol ACP surfaces reuse those without a second catalog.
  return [
    ...new Set([
      ...(provider.protocols.includes('openai-responses') ? provider.models?.codex ?? [] : []),
      ...(provider.protocols.includes('anthropic-messages') ? provider.models?.claude ?? [] : []),
    ]),
  ]
}

export interface ModelServiceProjectionDiagnostic {
  readonly appId: string
  readonly providerId: string
  readonly code:
    | 'protocol-unsupported'
    | 'app-not-configured'
    | 'codex-config-unavailable'
    | 'codex-config-unwritable'
    | 'no-models'
    | 'self-loop-endpoint'
}

export interface ModelServiceProjectionResult {
  readonly appId: string
  readonly providerIds: readonly string[]
  /** The declaration this projection made the launch default, when one was chosen. */
  readonly selectedProviderId?: string
  readonly diagnostics: readonly ModelServiceProjectionDiagnostic[]
}

/**
 * Sets top-level TOML keys, replacing the value in place and appending the key
 * when the file does not already have it. Keys before the first table only.
 */
function setRootKeys(raw: string, values: Readonly<Record<string, string>>): string {
  const lines = raw.split(/(?<=\n)/u)
  const pending = new Map(Object.entries(values))
  const output: string[] = []
  let inRoot = true
  let lastRootLine = 0
  for (const line of lines) {
    if (/^\s*\[/u.test(line)) inRoot = false
    if (!inRoot) {
      output.push(line)
      continue
    }
    const match = /^(\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*=/u.exec(line)
    const key = match?.[2]
    if (key !== undefined && pending.has(key)) {
      const newline = line.endsWith('\n') ? '\n' : ''
      const content = newline === '' ? line : line.slice(0, -1)
      const comment = /\s+#.*$/u.exec(content)?.[0] ?? ''
      output.push(`${match![1]}${key} = ${JSON.stringify(pending.get(key))}${comment}${newline}`)
      pending.delete(key)
    } else {
      output.push(line)
    }
    lastRootLine = output.length
  }
  for (const [key, value] of pending) {
    output.splice(lastRootLine, 0, `${key} = ${JSON.stringify(value)}\n`)
    lastRootLine += 1
  }
  return output.join('')
}

/**
 * Resolves the declaration a launch names. Naming none leaves the app's own
 * default untouched: a projection only ever adds providers, never picks one.
 */
function selectedService(
  applicable: readonly HomeConfigModelServiceProvider[],
  selectedId: string | undefined,
): HomeConfigModelServiceProvider | undefined {
  if (selectedId === undefined) return undefined
  return applicable.find(provider => provider.id === selectedId)
}

/** The Codex home a resolved launch plan reads: the user's own, or an isolated one. */
export function codexHomeOfPlan(plan: {
  readonly sharedDataRoots: readonly { readonly name: string; readonly path: string }[]
  readonly isolatedDataRoots: readonly { readonly name: string; readonly path: string }[]
}): string | undefined {
  return plan.sharedDataRoots.find(root => root.name === 'CODEX_HOME')?.path
    ?? plan.isolatedDataRoots.find(root => root.name === 'CODEX_HOME')?.path
}

/**
 * Projects declarations into the Codex home a launch is about to read. Every
 * launch path calls this right before it starts the host, and awaits it, so the
 * host reads the projected file. A failed projection never blocks startup: it
 * is reported and the host starts with the configuration it already had.
 */
export async function projectModelServicesBeforeLaunch(input: {
  readonly providers: readonly HomeConfigProvider[]
  readonly codexHome: string | undefined
  readonly selectedId?: string | undefined
  readonly stdout: (line: string) => void
}): Promise<void> {
  const { selectedId, stdout } = input
  const noDeclarations = modelServicesOf(input.providers).length === 0
  if (noDeclarations) {
    if (selectedId !== undefined) {
      stdout(`[cordisx] --provider ${selectedId}: no model service is declared in the CordisX configuration`)
    }
  }
  if (input.codexHome === undefined) return
  try {
    const result = await projectModelServicesToCodex(
      input.providers,
      input.codexHome,
      selectedId === undefined ? {} : { selectedId },
    )
    for (const diagnostic of result.diagnostics) {
      stdout(`[cordisx] model service ${diagnostic.providerId}: ${diagnostic.code}`)
    }
    if (!noDeclarations && selectedId !== undefined && result.selectedProviderId !== selectedId) {
      const reachable = result.providerIds.length === 0 ? 'none' : result.providerIds.join(', ')
      stdout(`[cordisx] --provider ${selectedId}: not available for Codex (declared: ${reachable})`)
    } else if (result.selectedProviderId !== undefined) {
      stdout(`[cordisx] model service ${result.selectedProviderId} is the launch default`)
    }
  } catch (error) {
    stdout(`[cordisx] model service projection skipped: ${String(error)}`)
  }
}

/** The `beforeHostLaunch` hook a launch path hands to the host runner. */
export function modelServiceLaunchHook(
  config: { readonly providers: readonly HomeConfigProvider[] },
  codexHome: string | undefined,
  options: { readonly provider?: string | undefined },
  stdout: (line: string) => void,
): () => Promise<void> {
  return async () =>
    await projectModelServicesBeforeLaunch({
      providers: config.providers,
      codexHome,
      selectedId: options.provider,
      stdout,
    })
}

/**
 * Writes every enabled `model-service` declaration into `codexHome/config.toml`.
 *
 * Existing provider tables keep their other keys; only the routing and display
 * fields this declaration owns are replaced. When `selectedId` names a
 * declaration, `model_provider` and `model` point at it, so a launch uses that
 * service rather than whichever provider the file already named.
 */
export async function projectModelServicesToCodex(
  providers: readonly HomeConfigProvider[],
  codexHome: string,
  options: {
    readonly selectedId?: string
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly selfModelApiPorts?: readonly number[]
  } = {},
): Promise<ModelServiceProjectionResult> {
  const diagnostics: ModelServiceProjectionDiagnostic[] = []
  const selfPorts = collectSelfModelApiPorts({
    ...(options.selfModelApiPorts === undefined ? {} : { explicitPorts: options.selfModelApiPorts }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
  })
  const selected = servicesForApp(providers, 'codex')
  const applicable = selected.filter(provider => {
    if (isSelfLoopingModelServiceEndpoint(provider.baseUrl, selfPorts)) {
      diagnostics.push({ appId: 'codex', providerId: provider.id, code: 'self-loop-endpoint' })
      return false
    }
    if (modelsForApp(provider, 'codex').length > 0) return true
    diagnostics.push({ appId: 'codex', providerId: provider.id, code: 'no-models' })
    return false
  })
  for (const provider of modelServicesOf(providers)) {
    if (provider.enabled === false || !applies(provider, 'codex') || codexSpeaks(provider)) continue
    diagnostics.push({ appId: 'codex', providerId: provider.id, code: 'protocol-unsupported' })
  }

  const target = {
    adapterId: 'codex',
    hostInstanceId: 'model-service-projection',
    profileId: 'default',
    configRoot: codexHome,
  } as const
  const defaulted = selectedService(applicable, options.selectedId)
  let snapshot: Awaited<ReturnType<typeof readCodexProviderTarget>>
  try {
    snapshot = await readCodexProviderTarget(target)
  } catch {
    diagnostics.push({ appId: 'codex', providerId: '*', code: 'codex-config-unavailable' })
    return Object.freeze({ appId: 'codex', providerIds: Object.freeze([]), diagnostics: Object.freeze(diagnostics) })
  }
  const base = snapshot ?? { raw: '', revision: '', config: {}, tables: new Map() }
  let raw: string
  try {
    raw = applyCodexProviderTargetPlans(
      base as NonNullable<typeof snapshot>,
      applicable.map(provider => ({
        localProviderId: provider.id,
        apply: ['display', 'routing'] as const,
        desired: {
          display: { name: provider.displayName },
          routing: {
            base_url: provider.baseUrl,
            wire_api: CODEX_WIRE_API,
            env_key: provider.apiKeyEnv,
            requires_openai_auth: false,
          },
        },
      })),
    )
    raw = projectModelServiceCodexOptions(raw, applicable)
  } catch {
    diagnostics.push({ appId: 'codex', providerId: '*', code: 'codex-config-unwritable' })
    return Object.freeze({ appId: 'codex', providerIds: Object.freeze([]), diagnostics: Object.freeze(diagnostics) })
  }

  if (defaulted !== undefined) {
    const model = modelsForApp(defaulted, 'codex')[0]
    raw = setRootKeys(raw, {
      model_provider: defaulted.id,
      ...(model === undefined ? {} : { model }),
    })
  }

  const file = path.join(codexHome, 'config.toml')
  if (raw !== base.raw) {
    await mkdir(codexHome, { recursive: true, mode: 0o700 })
    await writeFile(file, raw, { mode: 0o600 })
  }
  return Object.freeze({
    appId: 'codex',
    providerIds: Object.freeze(applicable.map(provider => provider.id)),
    ...(defaulted === undefined ? {} : { selectedProviderId: defaulted.id }),
    diagnostics: Object.freeze(diagnostics),
  })
}

/**
 * Reports the app ids a declaration can reach, so a launch names the apps it
 * actually configured instead of assuming every app.
 */
export function projectableApps(
  provider: HomeConfigModelServiceProvider,
  apps: Readonly<Record<string, HomeConfigApp>>,
): readonly string[] {
  const target = provider.appliesTo ?? Object.keys(apps)
  return Object.freeze(target.filter(appId => Object.hasOwn(apps, appId)))
}
