import { nonEmptyString, record, rejectUnknownKeys } from './home-config-values.js'

/** Deployer-configurable LAN/public web access listener and canonical share origin. */
export interface HomeConfigWebAccess {
  readonly enabled?: boolean
  readonly bindHost?: string
  readonly port?: number
  readonly publicOrigin?: string
}

/** Generic per-provider auth configuration stored under `HomeConfig.auth.providers[providerId]`. */
export type HomeConfigAuthProviderConfig = Readonly<Record<string, unknown>>

/** Provider-agnostic Host Web authentication configuration. */
export interface HomeConfigAuth {
  readonly providers?: Readonly<Record<string, HomeConfigAuthProviderConfig>>
}

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u

function parseOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`)
  return value
}

function parseOrigin(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  const raw = nonEmptyString(value, label)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`${label} must be a valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http or https`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain credentials`)
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`${label} must be an origin without path, query, or hash`)
  }
  return parsed.origin
}

export function parseHomeConfigWebAccess(value: unknown, label = 'config.webAccess'): HomeConfigWebAccess {
  const input = record(value, label)
  rejectUnknownKeys(input, ['enabled', 'bindHost', 'port', 'publicOrigin'], label)
  const enabled = parseOptionalBoolean(input.enabled, `${label}.enabled`)
  const bindHost = input.bindHost === undefined ? undefined : nonEmptyString(input.bindHost, `${label}.bindHost`)
  if (bindHost !== undefined && !/^[A-Za-z0-9.:[\]-]{1,255}$/u.test(bindHost)) {
    throw new Error(`${label}.bindHost is invalid`)
  }
  let port: number | undefined
  if (input.port !== undefined) {
    if (!Number.isInteger(input.port) || (input.port as number) < 0 || (input.port as number) > 65535) {
      throw new Error(`${label}.port must be an integer between 0 and 65535`)
    }
    port = input.port as number
  }
  const publicOrigin = parseOrigin(input.publicOrigin, `${label}.publicOrigin`)
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(bindHost === undefined ? {} : { bindHost }),
    ...(port === undefined ? {} : { port }),
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
  }
}

function isPlainJsonScalarOrArray(value: unknown): boolean {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) {
    return value.length <= 256
      && value.every(item =>
        typeof item === 'string' || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))
      )
  }
  return false
}

export function parseHomeConfigAuthProviderConfig(
  value: unknown,
  label: string,
): HomeConfigAuthProviderConfig {
  const input = record(value, label)
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const entries = Object.entries(input)
  if (entries.length > 64) throw new Error(`${label} has too many fields`)
  for (const [key, entry] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u.test(key)) {
      throw new Error(`${label}.${key} is not a valid provider config key`)
    }
    if (entry === undefined) continue
    if (!isPlainJsonScalarOrArray(entry)) {
      throw new Error(`${label}.${key} must be a JSON scalar or array of scalars`)
    }
    if (key === 'enabled' && typeof entry !== 'boolean') {
      throw new Error(`${label}.enabled must be a boolean`)
    }
    output[key] = Array.isArray(entry) ? [...entry] : entry
  }
  return output
}

export function parseHomeConfigAuth(value: unknown, label = 'config.auth'): HomeConfigAuth {
  const input = record(value, label)
  rejectUnknownKeys(input, ['providers'], label)
  if (input.providers === undefined) return {}
  const rawProviders = record(input.providers, `${label}.providers`)
  const providers: Record<string, HomeConfigAuthProviderConfig> = Object.create(null) as Record<
    string,
    HomeConfigAuthProviderConfig
  >
  for (const [providerId, rawConfig] of Object.entries(rawProviders)) {
    if (!PROVIDER_ID_PATTERN.test(providerId)) {
      throw new Error(`${label}.providers.${providerId} has an invalid provider id`)
    }
    providers[providerId] = parseHomeConfigAuthProviderConfig(rawConfig, `${label}.providers.${providerId}`)
  }
  return { providers }
}
