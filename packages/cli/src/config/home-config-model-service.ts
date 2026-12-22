import { type BrandIconV1, cloneBrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import { isProviderBrandChoice, type ProviderBrandChoice } from '../model-selector-branding.js'
import type { ModelServiceRuntimeOptions } from '../model-service-contracts.js'
import { MODEL_SERVICE_HEADER_ENV_PREFIX, parseModelServiceRuntimeOptions } from './model-service-runtime-options.js'

/** Validation for `model-service` provider declarations in the CordisX home config. */

export type HomeConfigProviderProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions'
  | 'google-generative-ai'

export interface HomeConfigModelServiceProvider {
  readonly id: string
  readonly kind: 'model-service'
  readonly displayName: string
  readonly baseUrl: string
  readonly apiKeyEnv: string
  /** Protocols this endpoint serves. A projection requires the protocol its app speaks. */
  readonly protocols: readonly HomeConfigProviderProtocol[]
  /** Explicit protocol when a runtime can use more than one declared protocol. */
  readonly runtimeProtocols?: Readonly<Partial<Record<'agy' | 'dsh', HomeConfigProviderProtocol>>>
  /** Model ids per app id. */
  readonly models?: Readonly<Record<string, readonly string[]>>
  /** Exact provider-declared response IDs for a selected Codex model, never inferred by suffix. */
  readonly responseModelAliases?: Readonly<Record<string, readonly string[]>>
  /** App ids this service is projected into. Omitted means every app it has a protocol for. */
  readonly appliesTo?: readonly string[]
  readonly enabled?: boolean
  readonly runtimeOptions?: ModelServiceRuntimeOptions | null
  readonly timeoutMs?: number
  readonly selectorBrand?: ProviderBrandChoice
  readonly icon?: BrandIconV1
}

const PROVIDER_PROTOCOLS = [
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
  'google-generative-ai',
] as const
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/
const PORTABLE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const ENVIRONMENT_KEY = /^[A-Z_][A-Z0-9_]{0,127}$/

export interface ModelServiceParseContext {
  readonly record: (value: unknown, label: string) => Record<string, unknown>
  readonly rejectUnknownKeys: (value: Record<string, unknown>, allowed: readonly string[], label: string) => void
  readonly nonEmptyString: (value: unknown, label: string) => string
}

export function isModelServiceProviderId(value: unknown): boolean {
  return typeof value === 'string' && PROVIDER_ID.test(value)
}

function parseProtocols(value: unknown, label: string): HomeConfigProviderProtocol[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} must be a non-empty array`)
  const seen = new Set<HomeConfigProviderProtocol>()
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !(PROVIDER_PROTOCOLS as readonly string[]).includes(item)) {
      throw new Error(`${label}[${index}] must be one of ${PROVIDER_PROTOCOLS.join(', ')}`)
    }
    seen.add(item as HomeConfigProviderProtocol)
  }
  return [...seen]
}

function parseEndpoint(value: unknown, label: string, text: ModelServiceParseContext['nonEmptyString']): string {
  const raw = text(value, label)
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${label} must be a valid URL`)
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error(`${label} must use HTTPS or loopback HTTP`)
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error(`${label} must not contain credentials, a query, or a fragment`)
  }
  return url.toString().replace(/\/$/u, '')
}

function parseModels(
  value: unknown,
  label: string,
  context: ModelServiceParseContext,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (value === undefined) return undefined
  const source = context.record(value, label)
  const result: Record<string, readonly string[]> = Object.create(null) as Record<string, readonly string[]>
  for (const [appId, models] of Object.entries(source)) {
    if (!PORTABLE_ID.test(appId)) throw new Error(`${label} app id is invalid: ${appId}`)
    if (!Array.isArray(models) || models.length === 0) throw new Error(`${label}.${appId} must be a non-empty array`)
    result[appId] = Object.freeze(
      models.map((model, index) => context.nonEmptyString(model, `${label}.${appId}[${index}]`)),
    )
  }
  return Object.freeze(result)
}

function parseResponseModelAliases(
  value: unknown,
  models: Readonly<Record<string, readonly string[]>> | undefined,
  label: string,
  context: ModelServiceParseContext,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (value === undefined) return undefined
  const source = context.record(value, label), allowed = new Set(models?.codex ?? [])
  if (Object.keys(source).length > 512) throw new Error(`${label} contains too many models`)
  const owners = new Map<string, string>(), result: Record<string, readonly string[]> = Object.create(null)
  for (const [model, aliases] of Object.entries(source)) {
    if (!allowed.has(model) || !Array.isArray(aliases) || aliases.length === 0 || aliases.length > 16) {
      throw new Error(`${label} contains an invalid model mapping`)
    }
    const parsed: string[] = []
    for (const alias of aliases) {
      if (
        typeof alias !== 'string' || !alias.trim() || alias.length > 512 || /[\u0000-\u001f\u007f]/u.test(alias)
        || allowed.has(alias) && alias !== model || owners.has(alias) || parsed.includes(alias)
      ) {
        throw new Error(`${label} contains an invalid or ambiguous response model`)
      }
      owners.set(alias, model)
      parsed.push(alias)
    }
    result[model] = Object.freeze(parsed)
  }
  return Object.freeze(result)
}

const MAX_CUSTOM_ICON_BASE64_CHARS = 96 * 1024
const MAX_CUSTOM_ICON_DIMENSION = 256

/** Validate an optional custom raster icon declared on a model service. */
export function parseModelServiceIcon(value: unknown, label: string): BrandIconV1 {
  const cloned = cloneBrandIconV1(value)
  if (typeof cloned === 'string' || cloned.kind !== 'raster-image') {
    throw new Error(`${label} must be a raster-image BrandIconV1`)
  }
  const { data, width, height } = cloned.image
  if (
    data.length > MAX_CUSTOM_ICON_BASE64_CHARS
    || width > MAX_CUSTOM_ICON_DIMENSION
    || height > MAX_CUSTOM_ICON_DIMENSION
  ) {
    throw new Error(`${label} exceeds the maximum size (256x256, 96 KB base64)`)
  }
  return cloned
}

export function parseModelServiceProvider(
  value: unknown,
  label: string,
  context: ModelServiceParseContext,
): HomeConfigModelServiceProvider {
  const provider = context.record(value, label)
  context.rejectUnknownKeys(provider, [
    'id',
    'kind',
    'displayName',
    'baseUrl',
    'apiKeyEnv',
    'protocols',
    'runtimeProtocols',
    'models',
    'responseModelAliases',
    'appliesTo',
    'enabled',
    'timeoutMs',
    'runtimeOptions',
    'selectorBrand',
    'icon',
  ], label)
  const { nonEmptyString } = context
  const id = nonEmptyString(provider.id, `${label}.id`)
  if (!PROVIDER_ID.test(id)) throw new Error(`${label}.id is invalid: ${id}`)
  const displayName = nonEmptyString(provider.displayName, `${label}.displayName`)
  const baseUrl = parseEndpoint(provider.baseUrl, `${label}.baseUrl`, nonEmptyString)
  const apiKeyEnv = nonEmptyString(provider.apiKeyEnv, `${label}.apiKeyEnv`)
  if (!ENVIRONMENT_KEY.test(apiKeyEnv) || apiKeyEnv.startsWith(MODEL_SERVICE_HEADER_ENV_PREFIX)) {
    throw new Error(`${label}.apiKeyEnv must be an environment name`)
  }
  const protocols = parseProtocols(provider.protocols, `${label}.protocols`)
  let runtimeProtocols: HomeConfigModelServiceProvider['runtimeProtocols']
  if (provider.runtimeProtocols !== undefined) {
    const choices = context.record(provider.runtimeProtocols, `${label}.runtimeProtocols`)
    context.rejectUnknownKeys(choices, ['agy', 'dsh'], `${label}.runtimeProtocols`)
    for (const [runtime, protocol] of Object.entries(choices)) {
      if (
        typeof protocol !== 'string' || !(protocols as readonly string[]).includes(protocol)
        || runtime === 'agy' && !['google-generative-ai', 'openai-completions'].includes(protocol)
      ) throw new Error(`${label}.runtimeProtocols.${runtime} is not a supported declared protocol`)
    }
    runtimeProtocols = Object.freeze({ ...choices }) as HomeConfigModelServiceProvider['runtimeProtocols']
  }
  const models = parseModels(provider.models, `${label}.models`, context)
  const responseModelAliases = parseResponseModelAliases(
    provider.responseModelAliases,
    models,
    `${label}.responseModelAliases`,
    context,
  )
  let appliesTo: readonly string[] | undefined
  if (provider.appliesTo !== undefined) {
    if (!Array.isArray(provider.appliesTo) || provider.appliesTo.length === 0) {
      throw new Error(`${label}.appliesTo must be a non-empty array`)
    }
    appliesTo = Object.freeze(provider.appliesTo.map((app, index) => {
      if (typeof app !== 'string' || !PORTABLE_ID.test(app)) {
        throw new Error(`${label}.appliesTo[${index}] must be an app id`)
      }
      return app
    }))
  }
  if (provider.enabled !== undefined && typeof provider.enabled !== 'boolean') {
    throw new Error(`${label}.enabled must be a boolean`)
  }
  if (provider.timeoutMs !== undefined && !Number.isInteger(provider.timeoutMs)) {
    throw new Error(`${label}.timeoutMs must be an integer`)
  }
  const runtimeOptions = provider.runtimeOptions == null
    ? provider.runtimeOptions
    : parseModelServiceRuntimeOptions(provider.runtimeOptions, `${label}.runtimeOptions`)
  let selectorBrand: ProviderBrandChoice | undefined
  if (provider.selectorBrand !== undefined) {
    if (!isProviderBrandChoice(provider.selectorBrand)) {
      throw new Error(`${label}.selectorBrand is unsupported`)
    }
    selectorBrand = provider.selectorBrand
  }
  const icon = provider.icon === undefined ? undefined : parseModelServiceIcon(provider.icon, `${label}.icon`)
  return Object.freeze({
    id,
    kind: 'model-service',
    displayName,
    baseUrl,
    apiKeyEnv,
    protocols: Object.freeze(protocols),
    ...(runtimeProtocols === undefined ? {} : { runtimeProtocols }),
    ...(runtimeOptions === undefined ? {} : { runtimeOptions }),
    ...(models === undefined ? {} : { models }),
    ...(responseModelAliases === undefined ? {} : { responseModelAliases }),
    ...(appliesTo === undefined ? {} : { appliesTo }),
    ...(provider.enabled === undefined ? {} : { enabled: provider.enabled }),
    ...(provider.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs as number }),
    ...(selectorBrand === undefined ? {} : { selectorBrand }),
    ...(icon === undefined ? {} : { icon }),
  })
}
