import { createHmac, randomBytes } from 'node:crypto'
import path from 'node:path'
import {
  type HomeConfig,
  type HomeConfigModelServiceProvider,
  loadHomeConfig,
  parseHomeConfig,
  updateHomeConfigAtomic,
} from '../config/home-config.js'
import { parseModelServiceIcon } from '../config/home-config-model-service.js'
import { isProviderBrandChoice } from '../model-selector-branding.js'
import {
  type ModelServiceInput,
  modelServiceKeyEnv,
  type ModelServiceRuntimeOptions,
  type ModelServicesReadResult,
  type ModelServicesSaveRequest,
  type ModelServicesSaveResult,
  type ModelServiceView,
} from '../model-service-contracts.js'
import {
  modelServiceRuntimeOptionsView,
  parseModelServiceHeaders,
  parseModelServiceRuntimeOptions,
} from '../config/model-service-runtime-options.js'
import { modelServicesOf } from './model-service-projection.js'
import { reconcileCodexProvidersToModelServices } from './model-service-migration.js'
import {
  collectSelfModelApiPorts,
  isSelfLoopingModelServiceEndpoint,
  readRecordedModelApiPorts,
  validateModelServiceConfiguration,
} from './model-service-validation.js'

/**
 * Reads and writes the top-level `model-service` providers for the manager
 * page. Gateway providers (`cli-proxy-api`) in the same array are kept as they
 * are. Keys go to `environmentVariables` under the declaration's `apiKeyEnv`
 * and are never read back.
 */

// The process-local HMAC protects CAS without publishing an offline verifier for write-only values.
const revisionKey = randomBytes(32)
function revisionOf(config: HomeConfig): string {
  const providers = modelServicesOf(config.providers)
  const names = new Set(providers.map(provider => provider.apiKeyEnv))
  const credentials = config.environmentVariables.filter(entry => names.has(entry.name))
  return createHmac('sha256', revisionKey).update(JSON.stringify({ providers, credentials })).digest('hex')
}

function keyConfigured(
  config: HomeConfig,
  name: string,
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  const stored = config.environmentVariables.find(entry => entry.name === name)
  if (stored !== undefined) return stored.enabled && (stored.value !== '' || stored.generator !== undefined)
  return typeof environment[name] === 'string' && environment[name] !== ''
}

function view(
  config: HomeConfig,
  provider: HomeConfigModelServiceProvider,
  environment: Readonly<Record<string, string | undefined>>,
  selfPorts: readonly number[],
): ModelServiceView {
  const validationIssues = validateModelServiceConfiguration({ provider, config, environment, selfPorts })
  return {
    id: provider.id,
    displayName: provider.displayName,
    baseUrl: provider.baseUrl,
    apiKeyEnv: provider.apiKeyEnv,
    protocols: [...provider.protocols],
    ...(provider.runtimeProtocols === undefined ? {} : { runtimeProtocols: { ...provider.runtimeProtocols } }),
    codexModels: [...provider.models?.codex ?? []],
    claudeModels: [...provider.models?.claude ?? []],
    sharedModels: [...provider.models?.shared ?? []],
    agyModels: [...provider.models?.agy ?? []],
    dshModels: [...provider.models?.dsh ?? []],
    enabled: provider.enabled !== false,
    ...(provider.selectorBrand === undefined ? {} : { selectorBrand: provider.selectorBrand }),
    ...(provider.icon === undefined ? {} : { icon: provider.icon }),
    ...modelServiceRuntimeOptionsView(provider.runtimeOptions),
    keyConfigured: keyConfigured(config, provider.apiKeyEnv, environment),
    ...(validationIssues.length === 0 ? {} : { validationIssues }),
  }
}

export async function readModelServices(
  configPath: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly selfModelApiPorts?: readonly number[]; readonly codexHome?: string | undefined } = {},
): Promise<ModelServicesReadResult> {
  try {
    await reconcileCodexProvidersToModelServices(configPath, environment, {
      ...(options.codexHome === undefined ? {} : { codexHome: options.codexHome }),
    })
    const config = await loadHomeConfig(configPath)
    const recordedPorts = await readRecordedModelApiPorts(path.dirname(path.resolve(configPath)))
    const selfPorts = collectSelfModelApiPorts({
      ...(options.selfModelApiPorts === undefined ? {} : { explicitPorts: options.selfModelApiPorts }),
      environment,
      recordedPorts,
    })
    return {
      status: 'ok',
      revision: revisionOf(config),
      services: modelServicesOf(config.providers).map(provider => view(config, provider, environment, selfPorts)),
    }
  } catch {
    return { status: 'rejected', code: 'unavailable' }
  }
}

class ModelServiceConflict extends Error {}
class ModelServiceInvalid extends Error {}

function declaration(
  input: ModelServiceInput,
  previous: HomeConfigModelServiceProvider | undefined,
): Record<string, unknown> {
  const models: Record<string, readonly string[]> = { ...previous?.models }
  const setModels = (name: string, value: readonly string[] | undefined) => {
    if (value === undefined) return
    if (value.length === 0) delete models[name]
    else models[name] = [...value]
  }
  setModels('codex', input.codexModels)
  setModels('claude', input.claudeModels)
  setModels('shared', input.sharedModels)
  setModels('agy', input.agyModels)
  setModels('dsh', input.dshModels)
  // Older clients cannot express the added catalogs or protocols. Preserve them
  // when such a client edits an existing service instead of silently deleting it.
  const legacyInput = input.sharedModels === undefined && input.agyModels === undefined && input.dshModels === undefined
  const protocols = legacyInput
    ? [
      ...new Set([
        ...input.protocols,
        ...previous?.protocols.filter(protocol =>
          protocol === 'openai-completions' || protocol === 'google-generative-ai'
        )
          ?? [],
      ]),
    ]
    : [...input.protocols]
  const runtimeProtocols = input.runtimeProtocols ?? previous?.runtimeProtocols
  let runtimeOptions: ModelServiceRuntimeOptions | null | undefined = input.runtimeOptions === undefined
    ? previous?.runtimeOptions
    : input.runtimeOptions
  const headers: Record<string, string> = Object.assign(
    Object.create(null),
    input.runtimeOptions === null ? undefined : previous?.runtimeOptions?.codex?.http_headers,
  )
  if (input.httpHeadersPatch !== undefined) {
    for (const [name, value] of Object.entries(input.httpHeadersPatch)) {
      for (const previousName of Object.keys(headers)) {
        if (previousName.toLowerCase() === name.toLowerCase()) delete headers[previousName]
      }
      if (value !== null) headers[name] = value
    }
  }
  if (
    Object.keys(headers).length > 0 || runtimeOptions != null
    || runtimeOptions !== null && Object.keys(input.httpHeadersPatch ?? {}).length > 0
  ) {
    const { http_headers: _fixed, ...codex } = runtimeOptions?.codex ?? {}
    runtimeOptions = { codex: { ...codex, ...(Object.keys(headers).length === 0 ? {} : { http_headers: headers }) } }
  }
  const selectorBrand = input.selectorBrand === undefined
    ? previous?.selectorBrand
    : input.selectorBrand === null
    ? undefined
    : input.selectorBrand
  const icon = input.icon === undefined
    ? previous?.icon
    : input.icon === null
    ? undefined
    : input.icon
  return {
    id: input.id,
    kind: 'model-service',
    displayName: input.displayName,
    baseUrl: input.baseUrl,
    // A declaration keeps the variable it already names; a new one gets a CordisX-owned name.
    apiKeyEnv: previous?.apiKeyEnv ?? modelServiceKeyEnv(input.id),
    protocols,
    ...(runtimeProtocols === undefined || Object.keys(runtimeProtocols).length === 0 ? {} : { runtimeProtocols }),
    ...(runtimeOptions === undefined ? {} : { runtimeOptions }),
    ...(Object.keys(models).length === 0 ? {} : { models }),
    ...(previous?.responseModelAliases && previous.baseUrl === input.baseUrl && input.apiKey === undefined
      ? {
        responseModelAliases: Object.fromEntries(
          Object.entries(previous.responseModelAliases).filter(([id]) => input.codexModels.includes(id)),
        ),
      }
      : {}),
    ...(previous?.appliesTo === undefined ? {} : { appliesTo: [...previous.appliesTo] }),
    ...(previous?.timeoutMs === undefined ? {} : { timeoutMs: previous.timeoutMs }),
    ...(selectorBrand === undefined ? {} : { selectorBrand }),
    ...(icon === undefined ? {} : { icon }),
    ...(input.enabled ? {} : { enabled: false }),
  }
}

const PROTOCOLS = new Set(['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai'])
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value)
const modelIds = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) && value.length <= 512 && value.every(item => bounded(item, 512)) ? value as string[] : undefined

/** Strict shape check for a renderer-supplied save; the home config parser validates the rest. */
export function parseModelServicesSaveRequest(value: unknown): ModelServicesSaveRequest | undefined {
  const request = object(value)
  if (!request || !bounded(request.expectedRevision, 128) || !Array.isArray(request.services)) return undefined
  if (request.services.length > 64) return undefined
  const services: ModelServiceInput[] = []
  for (const item of request.services) {
    const service = object(item)
    if (
      !service
      || Object.keys(service).some(key =>
        ![
          'id',
          'displayName',
          'baseUrl',
          'protocols',
          'runtimeProtocols',
          'codexModels',
          'claudeModels',
          'sharedModels',
          'agyModels',
          'dshModels',
          'enabled',
          'apiKey',
          'runtimeOptions',
          'httpHeadersPatch',
          'selectorBrand',
          'icon',
        ].includes(key)
      )
      || !bounded(service.id, 96) || !bounded(service.displayName, 200) || !bounded(service.baseUrl, 2048)
      || !Array.isArray(service.protocols) || service.protocols.length === 0
      || !service.protocols.every(protocol => typeof protocol === 'string' && PROTOCOLS.has(protocol))
      || typeof service.enabled !== 'boolean'
      || service.apiKey !== undefined && !bounded(service.apiKey, 16_384)
    ) return undefined
    const codexModels = modelIds(service.codexModels)
    const claudeModels = modelIds(service.claudeModels)
    if (codexModels === undefined || claudeModels === undefined) return undefined
    const runtimeProtocols = service.runtimeProtocols === undefined ? undefined : object(service.runtimeProtocols)
    if (service.runtimeProtocols !== undefined && !runtimeProtocols) return undefined
    if (
      runtimeProtocols
      && Object.entries(runtimeProtocols).some(([runtime, protocol]) =>
        !['agy', 'dsh'].includes(runtime) || typeof protocol !== 'string'
        || !(service.protocols as string[]).includes(protocol)
        || runtime === 'agy' && !['google-generative-ai', 'openai-completions'].includes(protocol)
      )
    ) return undefined
    const sharedModels = service.sharedModels === undefined ? undefined : modelIds(service.sharedModels)
    const agyModels = service.agyModels === undefined ? undefined : modelIds(service.agyModels)
    const dshModels = service.dshModels === undefined ? undefined : modelIds(service.dshModels)
    if (
      service.sharedModels !== undefined && sharedModels === undefined
      || service.agyModels !== undefined && agyModels === undefined
      || service.dshModels !== undefined && dshModels === undefined
    ) return undefined
    let runtimeOptions: ModelServiceInput['runtimeOptions']
    let httpHeadersPatch: ModelServiceInput['httpHeadersPatch']
    let selectorBrand: ModelServiceInput['selectorBrand']
    let icon: ModelServiceInput['icon']
    try {
      if (service.runtimeOptions === null) runtimeOptions = null
      else if (service.runtimeOptions !== undefined) {
        const parsed = parseModelServiceRuntimeOptions(service.runtimeOptions)
        if (parsed.codex?.http_headers !== undefined) return undefined
        runtimeOptions = parsed
      }
      if (service.httpHeadersPatch !== undefined) {
        httpHeadersPatch = parseModelServiceHeaders(service.httpHeadersPatch, 'httpHeadersPatch', true)
      }
      if (service.selectorBrand === null) selectorBrand = null
      else if (service.selectorBrand !== undefined) {
        if (!isProviderBrandChoice(service.selectorBrand)) return undefined
        selectorBrand = service.selectorBrand
      }
      if (service.icon === null) icon = null
      else if (service.icon !== undefined) {
        icon = parseModelServiceIcon(service.icon, 'icon')
      }
    } catch {
      return undefined
    }
    services.push({
      id: service.id,
      displayName: service.displayName,
      baseUrl: service.baseUrl,
      protocols: [...new Set(service.protocols as ModelServiceInput['protocols'][number][])],
      ...(runtimeProtocols === undefined
        ? {}
        : { runtimeProtocols: runtimeProtocols as NonNullable<ModelServiceInput['runtimeProtocols']> }),
      codexModels,
      claudeModels,
      ...(sharedModels === undefined ? {} : { sharedModels }),
      ...(agyModels === undefined ? {} : { agyModels }),
      ...(dshModels === undefined ? {} : { dshModels }),
      enabled: service.enabled,
      ...(selectorBrand === undefined ? {} : { selectorBrand }),
      ...(icon === undefined ? {} : { icon }),
      ...(runtimeOptions === undefined ? {} : { runtimeOptions }),
      ...(httpHeadersPatch === undefined ? {} : { httpHeadersPatch }),
      ...(service.apiKey === undefined ? {} : { apiKey: service.apiKey as string }),
    })
  }
  return { expectedRevision: request.expectedRevision, services }
}

/** Replaces the declared model services as one compare-and-swap edit of the home config. */
export async function saveModelServices(
  configPath: string,
  request: ModelServicesSaveRequest,
  options: {
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly selfModelApiPorts?: readonly number[]
  } = {},
): Promise<ModelServicesSaveResult> {
  const parsed = parseModelServicesSaveRequest(request)
  if (!parsed) return { status: 'rejected', code: 'invalid' }
  request = parsed
  const recordedPorts = await readRecordedModelApiPorts(path.dirname(path.resolve(configPath)))
  const selfPorts = collectSelfModelApiPorts({
    ...(options.selfModelApiPorts === undefined ? {} : { explicitPorts: options.selfModelApiPorts }),
    environment: options.environment ?? process.env,
    recordedPorts,
  })
  const ids = new Set<string>()
  for (const service of request.services) {
    if (ids.has(service.id)) return { status: 'rejected', code: 'invalid', message: `duplicate id: ${service.id}` }
    if (service.enabled && isSelfLoopingModelServiceEndpoint(service.baseUrl, selfPorts)) {
      return {
        status: 'rejected',
        code: 'invalid',
        message:
          `model service ${service.id} baseUrl cannot point to this CordisX model API endpoint (${service.baseUrl})`,
      }
    }
    ids.add(service.id)
  }
  let saved: HomeConfig
  try {
    saved = await updateHomeConfigAtomic(current => {
      if (revisionOf(current) !== request.expectedRevision) throw new ModelServiceConflict()
      try {
        const previous = new Map(modelServicesOf(current.providers).map(provider => [provider.id, provider]))
        const gateways = current.providers.filter(provider => provider.kind !== 'model-service')
        if (gateways.some(provider => ids.has(provider.id))) {
          throw new Error('an id is already used by a gateway provider')
        }
        const declarations = request.services.map(service => declaration(service, previous.get(service.id)))
        for (const [index, service] of request.services.entries()) {
          const name = declarations[index]!.apiKeyEnv as string
          const others = current.providers.some(provider => provider.id !== service.id && provider.apiKeyEnv === name)
            || declarations.some((provider, other) => other !== index && provider.apiKeyEnv === name)
          if (others && service.apiKey !== undefined) {
            throw new Error('credential variable is already used by another provider')
          }
          if (
            !previous.has(service.id) && (others || current.environmentVariables.some(entry => entry.name === name))
          ) {
            throw new Error('credential variable is already used; choose another service id')
          }
        }
        let environmentVariables = [...current.environmentVariables]
        for (const [index, service] of request.services.entries()) {
          if (service.apiKey === undefined) continue
          const name = declarations[index]!.apiKeyEnv as string
          const entry = {
            name,
            value: service.apiKey,
            enabled: true,
            description: `${service.displayName} API key (CordisX model service)`,
          }
          environmentVariables = environmentVariables.some(item => item.name === name)
            ? environmentVariables.map(item => item.name === name ? entry : item)
            : [...environmentVariables, entry]
        }
        // Plugins and clients may read environment variables dynamically. There is no
        // authoritative reference inventory, so removing a service never removes a key.
        // Full validation of the edited document before it is written.
        return parseHomeConfig({
          ...current,
          environmentVariables,
          providers: [...gateways, ...declarations],
        })
      } catch (error) {
        throw new ModelServiceInvalid(error instanceof Error ? error.message : 'invalid model service')
      }
    }, configPath)
  } catch (error) {
    if (error instanceof ModelServiceConflict) return { status: 'rejected', code: 'conflict' }
    if (error instanceof ModelServiceInvalid) return { status: 'rejected', code: 'invalid', message: error.message }
    return { status: 'rejected', code: 'persist-failed' }
  }
  return { status: 'applied', applies: 'app-restart', revision: revisionOf(saved) }
}
