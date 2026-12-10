import type { HomeConfig } from '../config/home-config.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { modelServiceCodexProvider, modelServiceRuntimeEnvironment } from '../launcher/model-service-runtime.js'
import { modelsForApp, servicesForApp } from '../launcher/model-service-projection.js'
import { selectRuntimeServiceProtocol } from '../launcher/model-service-runtime-protocol.js'
import {
  collectSelfModelApiPorts,
  isSelfLoopingModelServiceEndpoint,
  selfLoopEndpointError,
} from '../launcher/model-service-validation.js'
import { isDeepSeekOfficialEndpoint } from '../launcher/model-catalog/deepseek.js'
import { isOpenCodeGoEndpoint } from '../launcher/model-catalog/opencode-go.js'
import { isOpenRouterEndpoint } from '../launcher/model-catalog/openrouter.js'

export function anthropicBaseUrlForService(baseUrl: string): string {
  if (isDeepSeekOfficialEndpoint(baseUrl)) return 'https://api.deepseek.com/anthropic'
  if (isOpenRouterEndpoint(baseUrl)) return 'https://openrouter.ai/api'
  if (isOpenCodeGoEndpoint(baseUrl)) return 'https://opencode.ai/zen/go'
  return baseUrl
}

/** Antigravity appends its wire protocol's versioned path to a gateway root. */
export function agyGatewayRoot(baseUrl: string, protocol: 'openai-completions' | 'google-generative-ai'): string {
  const url = new URL(baseUrl)
  const version = protocol === 'openai-completions' ? '/v1' : '/v1beta'
  const path = url.pathname.replace(/\/+$/u, '')
  if (path.endsWith(version)) url.pathname = path.slice(0, -version.length) || '/'
  return url.toString().replace(/\/$/u, '')
}

export function sharedTerminalServices(
  config: HomeConfig,
  client: 'codex' | 'claude-code' | 'agy' | 'dsh',
  agySurface: 'cli' | 'acp' = 'cli',
) {
  const app = client === 'codex'
    ? 'codex'
    : client === 'claude-code'
    ? 'claude'
    : client === 'agy' && agySurface === 'acp'
    ? 'agy-acp'
    : client
  return servicesForApp(config.providers, app).map(service => ({
    providerId: service.id,
    title: service.displayName,
    managed: false,
    source: 'model-service' as const,
    models: modelsForApp(service, app).map(id => ({ id, label: id })),
  }))
}

/** Reuses declarations without persisting an app's default or any provider table. */
export function prepareSharedTerminalService(
  config: HomeConfig,
  client: 'codex' | 'claude-code' | 'agy' | 'dsh',
  id: string,
  model: string,
  base: NodeJS.ProcessEnv,
  agySurface: 'cli' | 'acp' = 'cli',
) {
  const app = client === 'codex'
    ? 'codex'
    : client === 'claude-code'
    ? 'claude'
    : client === 'agy' && agySurface === 'acp'
    ? 'agy-acp'
    : client
  const declared = config.providers.find(provider => provider.id === id && provider.kind === 'model-service')
  if (!declared) return undefined
  const service = servicesForApp(config.providers, app).find(provider => provider.id === id)
  if (!service) {
    throw new Error(
      `Service ${id} is disabled or does not support ${
        client === 'codex'
          ? 'openai-responses'
          : client === 'claude-code'
          ? 'anthropic-messages'
          : 'a supported runtime protocol'
      }`,
    )
  }
  if (!modelsForApp(service, app).includes(model)) {
    throw new Error('Model is not in the selected service catalog; use --list')
  }
  const selfPorts = collectSelfModelApiPorts({ environment: base })
  if (isSelfLoopingModelServiceEndpoint(service.baseUrl, selfPorts)) {
    throw selfLoopEndpointError(service.id, service.baseUrl)
  }
  const merged = mergeHomeEnvironment(base, config.environmentVariables)
  const key = merged[service.apiKeyEnv]
  if (!key) throw new Error(`Service ${id} requires configured environment variable ${service.apiKeyEnv}`)
  if (client === 'codex') {
    for (const reference of Object.values(service.runtimeOptions?.codex?.env_http_headers ?? {})) {
      if (!merged[reference]?.trim()) {
        throw new Error(`Service ${id} requires configured environment variable ${reference}`)
      }
    }
  }
  const environment = {
    ...(client === 'codex' ? modelServiceRuntimeEnvironment([service], merged) : base),
    [service.apiKeyEnv]: key,
  }
  if (client === 'claude-code') {
    environment.ANTHROPIC_BASE_URL = anthropicBaseUrlForService(service.baseUrl)
    environment.ANTHROPIC_AUTH_TOKEN = key
    delete environment.ANTHROPIC_API_KEY
  }
  let agyAcp: {
    readonly id: string
    readonly baseUrl: string
    readonly protocol: ReturnType<typeof selectRuntimeServiceProtocol>
    readonly model: string
    readonly apiKey: string
    readonly needsRelay: boolean
    readonly headers?: Readonly<Record<string, string>>
  } | undefined
  if (client === 'agy') {
    if (model.includes(',')) throw new Error('Antigravity gateway model IDs cannot contain commas')
    const protocol = selectRuntimeServiceProtocol(service, agySurface === 'acp' ? 'agy-acp' : 'agy-cli', model)
    if (agySurface === 'cli' && protocol !== 'openai-completions' && protocol !== 'google-generative-ai') {
      throw new Error('Antigravity gateway protocol is unavailable')
    }
    for (const name of Object.keys(environment)) {
      if (name.startsWith('AGY_LLM_GATEWAY_') || name === 'GOOGLE_GEMINI_BASE_URL' || name === 'GEMINI_API_KEY') {
        delete environment[name]
      }
    }
    if (agySurface === 'acp') {
      const headers: Record<string, string> = { ...service.runtimeOptions?.codex?.http_headers }
      for (const [name, reference] of Object.entries(service.runtimeOptions?.codex?.env_http_headers ?? {})) {
        const value = merged[reference]
        if (value === undefined) throw new Error('A model service header is unavailable')
        headers[name] = value
      }
      const directGemini = protocol === 'google-generative-ai' && Object.keys(headers).length === 0
      environment.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'genai'
      environment.AGY_LLM_GATEWAY_MODELS = model
      if (directGemini) {
        environment.AGY_LLM_GATEWAY_URL = agyGatewayRoot(service.baseUrl, 'google-generative-ai')
        environment.AGY_LLM_GATEWAY_API_KEY = key
      }
      agyAcp = {
        id: service.id,
        baseUrl: service.baseUrl,
        protocol,
        model,
        apiKey: key,
        needsRelay: !directGemini,
        ...(Object.keys(headers).length ? { headers } : {}),
      }
    } else {
      const cliProtocol = protocol as 'openai-completions' | 'google-generative-ai'
      environment.AGY_LLM_GATEWAY_URL = agyGatewayRoot(service.baseUrl, cliProtocol)
      environment.AGY_LLM_GATEWAY_API_KEY = key
      environment.AGY_LLM_GATEWAY_WIRE_PROTOCOL = cliProtocol === 'google-generative-ai' ? 'genai' : 'openai'
      environment.AGY_LLM_GATEWAY_MODELS = model
    }
  }
  const dsh = client === 'dsh'
    ? (() => {
      const headers: Record<string, string> = { ...service.runtimeOptions?.codex?.http_headers }
      for (const [name, reference] of Object.entries(service.runtimeOptions?.codex?.env_http_headers ?? {})) {
        const value = merged[reference]
        if (value === undefined) throw new Error('A model service header is unavailable')
        headers[name] = value
      }
      return {
        id: service.id,
        displayName: service.displayName,
        baseUrl: service.baseUrl,
        protocol: selectRuntimeServiceProtocol(service, 'dsh', model),
        model,
        ...(Object.keys(headers).length ? { headers } : {}),
      }
    })()
    : undefined
  if (dsh) environment.CORDISX_DSH_SERVICE_KEY = key
  return {
    environment,
    providerId: id,
    model,
    runtimeOptionsOwned: service.runtimeOptions !== undefined,
    provider: client === 'codex' ? modelServiceCodexProvider(service) : undefined,
    ...(agyAcp === undefined ? {} : { agyAcp }),
    ...(dsh === undefined ? {} : { dsh }),
  }
}
