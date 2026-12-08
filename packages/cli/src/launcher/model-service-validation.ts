import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { HomeConfig, HomeConfigModelServiceProvider } from '../config/home-config.js'

export const DEFAULT_MODEL_API_PORT = 8398

export interface ModelServiceValidationIssue {
  readonly code: 'self-loop-endpoint' | 'missing-environment-variable'
  readonly message: string
  readonly variable?: string
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '[::1]' || normalized === '::1'
}

function endpointPort(url: URL): number {
  if (url.port !== '') return Number(url.port)
  return url.protocol === 'https:' ? 443 : 80
}

/** Parse a configured positive `CORDISX_MODEL_API_PORT` value from an environment map. */
export function parseConfiguredModelApiPort(
  environment: Readonly<Record<string, string | undefined>> = {},
): number | undefined {
  const raw = environment.CORDISX_MODEL_API_PORT?.trim()
  if (!raw) return undefined
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined
}

/** Collect listening model API ports recorded under `<homeDir>/run/model-api/<profile>/server.json`. */
export async function readRecordedModelApiPorts(homeDir: string): Promise<readonly number[]> {
  const root = path.join(path.resolve(homeDir), 'run', 'model-api')
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return []
  }
  const ports = new Set<number>()
  for (const profileId of entries) {
    try {
      const raw = JSON.parse(await readFile(path.join(root, profileId, 'server.json'), 'utf8')) as {
        readonly baseUrl?: unknown
      }
      if (typeof raw.baseUrl !== 'string') continue
      const url = new URL(raw.baseUrl)
      if (!isLoopbackHostname(url.hostname)) continue
      const port = endpointPort(url)
      if (Number.isInteger(port) && port >= 1 && port <= 65_535) ports.add(port)
    } catch {
      // Ignore unreadable or retired bindings.
    }
  }
  return [...ports]
}

/** Combine explicit model API ports, configured env port, and recorded profile ports into a deduplicated set. */
export function collectSelfModelApiPorts(input: {
  readonly explicitPorts?: readonly number[]
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly recordedPorts?: readonly number[]
  readonly includeDefaultPort?: boolean
}): readonly number[] {
  const ports = new Set<number>()
  for (const port of input.explicitPorts ?? []) {
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) ports.add(port)
  }
  const configured = parseConfiguredModelApiPort(input.environment)
  if (configured !== undefined) ports.add(configured)
  else if (input.includeDefaultPort) ports.add(DEFAULT_MODEL_API_PORT)
  for (const port of input.recordedPorts ?? []) {
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) ports.add(port)
  }
  return [...ports]
}

/**
 * Detect whether a `model-service` `baseUrl` targets one of CordisX's own local model API endpoints
 * (such as an isolated preview's `http://127.0.0.1:18398/v1`), which would self-loop on request.
 */
export function isSelfLoopingModelServiceEndpoint(baseUrl: string, selfPorts: readonly number[]): boolean {
  if (selfPorts.length === 0) return false
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return false
  }
  if (!isLoopbackHostname(url.hostname)) return false
  return selfPorts.includes(endpointPort(url))
}

/** Return all required environment variable names referenced by a `model-service` declaration. */
export function requiredModelServiceEnvironmentVariables(
  provider: Pick<HomeConfigModelServiceProvider, 'apiKeyEnv' | 'runtimeOptions'>,
): readonly string[] {
  const names = new Set<string>([provider.apiKeyEnv])
  for (const envName of Object.values(provider.runtimeOptions?.codex?.env_http_headers ?? {})) {
    names.add(envName)
  }
  return [...names]
}

/** Return required environment variable names that have no active value in config or launch environment. */
export function missingModelServiceEnvironmentVariables(
  provider: Pick<HomeConfigModelServiceProvider, 'apiKeyEnv' | 'runtimeOptions'>,
  config: Pick<HomeConfig, 'environmentVariables'>,
  environment: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const missing: string[] = []
  for (const name of requiredModelServiceEnvironmentVariables(provider)) {
    const stored = config.environmentVariables.find(entry => entry.name === name)
    const configured = stored !== undefined
      ? stored.enabled && (stored.value.trim() !== '' || stored.generator !== undefined)
      : typeof environment[name] === 'string' && environment[name]!.trim() !== ''
    if (!configured) missing.push(name)
  }
  return missing
}

/** Produce structured, non-secret validation diagnostics for a `model-service` declaration. */
export function validateModelServiceConfiguration(input: {
  readonly provider: Pick<HomeConfigModelServiceProvider, 'id' | 'baseUrl' | 'apiKeyEnv' | 'runtimeOptions' | 'enabled'>
  readonly config: Pick<HomeConfig, 'environmentVariables'>
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly selfPorts: readonly number[]
}): readonly ModelServiceValidationIssue[] {
  const issues: ModelServiceValidationIssue[] = []
  if (isSelfLoopingModelServiceEndpoint(input.provider.baseUrl, input.selfPorts)) {
    issues.push({
      code: 'self-loop-endpoint',
      message:
        `Model service ${input.provider.id} points back to this CordisX model API endpoint (${input.provider.baseUrl})`,
    })
  }
  for (const variable of missingModelServiceEnvironmentVariables(input.provider, input.config, input.environment)) {
    issues.push({
      code: 'missing-environment-variable',
      variable,
      message: `Model service ${input.provider.id} is missing required environment variable ${variable}`,
    })
  }
  return Object.freeze(issues)
}

export function selfLoopEndpointError(providerId: string, baseUrl: string): Error {
  return new Error(
    `Model service ${providerId} points back to this CordisX model API endpoint (${baseUrl}); configure an upstream endpoint or use the managed provider directly`,
  )
}

/** Validate a declared model-service endpoint against self-loops and missing required credentials. */
export function assertDeclaredModelServiceReady(input: {
  readonly provider: Pick<HomeConfigModelServiceProvider, 'id' | 'baseUrl' | 'apiKeyEnv' | 'runtimeOptions'>
  readonly config: Pick<HomeConfig, 'environmentVariables'>
  readonly modelApiBaseUrl?: string | undefined
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly discoveryEnvironment?: Readonly<Record<string, string | undefined>> | undefined
}): void {
  const selfPorts = collectSelfModelApiPorts({
    ...(input.modelApiBaseUrl ? { explicitPorts: [Number(new URL(input.modelApiBaseUrl).port)] } : {}),
    environment: input.environment,
  })
  if (isSelfLoopingModelServiceEndpoint(input.provider.baseUrl, selfPorts)) {
    throw selfLoopEndpointError(input.provider.id, input.provider.baseUrl)
  }
  const missing = requiredModelServiceEnvironmentVariables(input.provider).filter(name => {
    const stored = input.config.environmentVariables.find(entry => entry.name === name)
    const value = input.discoveryEnvironment?.[name]
      ?? (stored?.enabled ? stored.value : undefined)
      ?? process.env[name]
    return !value?.trim()
  })
  if (missing.length > 0) throw new Error(`Provider credential is unavailable: ${missing.join(', ')}`)
}
