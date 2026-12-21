import { ROLE_ID_PATTERN } from '../rbac-policy.js'
import { nonEmptyString, record, rejectUnknownKeys } from './home-config-values.js'

/** Deployer-configurable LAN/public web access listener and canonical share origin. */
export interface HomeConfigWebAccess {
  readonly enabled?: boolean
  readonly bindHost?: string
  readonly port?: number
  readonly publicOrigin?: string
  readonly additionalOrigins?: readonly string[]
}

/** Generic per-provider auth configuration stored under `HomeConfig.auth.providers[providerId]` or `HomeConfig.auth.instances[].config`. */
export type HomeConfigAuthProviderConfig = Readonly<Record<string, unknown>>

/** Concrete configured login instance combining a registered auth provider type with instance-specific config. */
export interface HomeConfigAuthInstance {
  readonly id: string
  readonly type: string
  readonly displayName: string
  /** Controls login (`禁止登录` when false): hides from `/login` and blocks `/start` & `/callback` with `403 LOGIN_DISABLED`. */
  readonly enabled: boolean
  /** Controls new-user registration (`禁止注册` when false): existing bound accounts still sign in, new unbound users receive `403 REGISTRATION_DISABLED`. */
  readonly allowRegistration?: boolean
  /** Optional per-instance default role ID override for new registrations via this instance. */
  readonly defaultRoleId?: string
  readonly config?: HomeConfigAuthProviderConfig
}

/** Controls whether newly registered SSO users require admin approval or activate automatically. */
export type HomeConfigAuthOnboardingApprovalMode = 'approval' | 'auto-approve'

/** Backward-compatible combined onboarding mode (`'invite-only'` maps to `allowRegistration: false`). */
export type HomeConfigAuthOnboardingMode = HomeConfigAuthOnboardingApprovalMode | 'invite-only'

/** Admin-configurable global login & registration policy persisted under `HomeConfig.auth.onboardingPolicy`. */
export interface HomeConfigAuthOnboardingPolicy {
  readonly allowLogin: boolean
  readonly allowRegistration: boolean
  readonly approvalMode: HomeConfigAuthOnboardingApprovalMode
  readonly mode: HomeConfigAuthOnboardingMode
  readonly defaultRoleId: string
  readonly requireApplicationNote: boolean
}

export const DEFAULT_AUTH_ONBOARDING_POLICY: HomeConfigAuthOnboardingPolicy = {
  allowLogin: true,
  allowRegistration: true,
  approvalMode: 'approval',
  mode: 'approval',
  defaultRoleId: 'member',
  requireApplicationNote: false,
}

/** Provider-agnostic Host Web authentication configuration. */
export interface HomeConfigAuth {
  /** Concrete configured login instances (`type` references a registered `cordisx.auth-provider/v1` driver). */
  readonly instances?: readonly HomeConfigAuthInstance[]
  /** Legacy per-provider config map retained for zero-migration backward compatibility. */
  readonly providers?: Readonly<Record<string, HomeConfigAuthProviderConfig>>
  readonly onboardingPolicy?: HomeConfigAuthOnboardingPolicy
}

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const MAX_ADDITIONAL_ORIGINS = 32
const VALID_ONBOARDING_MODES = new Set<HomeConfigAuthOnboardingMode>(['approval', 'auto-approve', 'invite-only'])
const VALID_APPROVAL_MODES = new Set<HomeConfigAuthOnboardingApprovalMode>(['approval', 'auto-approve'])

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
  rejectUnknownKeys(input, ['enabled', 'bindHost', 'port', 'publicOrigin', 'additionalOrigins'], label)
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
  let additionalOrigins: string[] | undefined
  if (input.additionalOrigins !== undefined) {
    if (!Array.isArray(input.additionalOrigins)) {
      throw new Error(`${label}.additionalOrigins must be an array`)
    }
    if (input.additionalOrigins.length > MAX_ADDITIONAL_ORIGINS) {
      throw new Error(`${label}.additionalOrigins must contain at most ${MAX_ADDITIONAL_ORIGINS} origins`)
    }
    const seen = new Set<string>(publicOrigin ? [publicOrigin] : [])
    const deduped: string[] = []
    for (let index = 0; index < input.additionalOrigins.length; index += 1) {
      const entry = input.additionalOrigins[index]
      if (entry === undefined) {
        throw new Error(`${label}.additionalOrigins[${index}] must be a non-empty string`)
      }
      const parsed = parseOrigin(entry, `${label}.additionalOrigins[${index}]`)!
      if (seen.has(parsed)) continue
      seen.add(parsed)
      deduped.push(parsed)
    }
    if (deduped.length > 0) additionalOrigins = deduped
  }
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(bindHost === undefined ? {} : { bindHost }),
    ...(port === undefined ? {} : { port }),
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    ...(additionalOrigins === undefined ? {} : { additionalOrigins }),
  }
}

/** Return `[publicOrigin, ...additionalOrigins]` normalized and deduplicated. */
export function configuredPublicOrigins(webAccess?: HomeConfigWebAccess): readonly string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const add = (candidate: string | undefined) => {
    if (!candidate) return
    const trimmed = candidate.trim()
    if (!trimmed) return
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
    if (!seen.has(parsed.origin)) {
      seen.add(parsed.origin)
      result.push(parsed.origin)
    }
  }
  add(webAccess?.publicOrigin)
  if (webAccess?.additionalOrigins) {
    for (const origin of webAccess.additionalOrigins) add(origin)
  }
  return result
}

function firstHeaderToken(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return undefined
  const first = raw.split(',')[0]?.trim().toLowerCase()
  return first || undefined
}

/**
 * Match a request's `X-Forwarded-Host` (first hop) or `Host` strictly against `configuredOrigins`.
 * Prefers the origin matching `X-Forwarded-Proto` when the same host is listed for both http and https.
 * Never trusts unconfigured hosts; if `X-Forwarded-Host` is present and unconfigured, returns `undefined`.
 */
export function resolveMatchingPublicOrigin(input: {
  readonly configuredOrigins: readonly string[]
  readonly requestHost?: string | undefined
  readonly forwardedHost?: string | string[] | undefined
  readonly forwardedProto?: string | string[] | undefined
}): string | undefined {
  const candidateHost = firstHeaderToken(input.forwardedHost) ?? input.requestHost?.trim().toLowerCase()
  if (!candidateHost) return undefined
  const protoHint = firstHeaderToken(input.forwardedProto)
  const preferredProtocol = protoHint === 'http' || protoHint === 'https' ? `${protoHint}:` : undefined

  const matches: { readonly origin: string; readonly protocol: string }[] = []
  for (const entry of input.configuredOrigins) {
    let parsed: URL
    try {
      parsed = new URL(entry)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    if (parsed.host.toLowerCase() === candidateHost) {
      matches.push({ origin: parsed.origin, protocol: parsed.protocol })
    }
  }
  if (matches.length === 0) return undefined
  if (matches.length === 1) return matches[0]!.origin
  if (preferredProtocol) {
    const exactProto = matches.find(item => item.protocol === preferredProtocol)
    if (exactProto) return exactProto.origin
  }
  return matches[0]!.origin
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

export function parseHomeConfigAuthInstance(
  value: unknown,
  label: string,
): HomeConfigAuthInstance {
  const input = record(value, label)
  rejectUnknownKeys(
    input,
    ['id', 'type', 'displayName', 'enabled', 'allowRegistration', 'defaultRoleId', 'config'],
    label,
  )
  const id = nonEmptyString(input.id, `${label}.id`)
  if (!PROVIDER_ID_PATTERN.test(id)) {
    throw new Error(`${label}.id is invalid: ${id}`)
  }
  const type = nonEmptyString(input.type, `${label}.type`)
  if (!PROVIDER_ID_PATTERN.test(type)) {
    throw new Error(`${label}.type is invalid: ${type}`)
  }
  const displayName = nonEmptyString(input.displayName, `${label}.displayName`)
  if (displayName.length > 64) {
    throw new Error(`${label}.displayName must be at most 64 characters`)
  }
  if (typeof input.enabled !== 'boolean') {
    throw new Error(`${label}.enabled must be a boolean`)
  }
  const allowRegistration = parseOptionalBoolean(input.allowRegistration, `${label}.allowRegistration`)
  let defaultRoleId: string | undefined
  if (input.defaultRoleId !== undefined) {
    const rawRole = nonEmptyString(input.defaultRoleId, `${label}.defaultRoleId`)
    if (!ROLE_ID_PATTERN.test(rawRole) || rawRole === 'admin') {
      throw new Error(`${label}.defaultRoleId is invalid: ${rawRole}`)
    }
    defaultRoleId = rawRole
  }
  const config = input.config === undefined
    ? undefined
    : parseHomeConfigAuthProviderConfig(input.config, `${label}.config`)
  return {
    id,
    type,
    displayName,
    enabled: input.enabled,
    ...(allowRegistration === undefined ? {} : { allowRegistration }),
    ...(defaultRoleId === undefined ? {} : { defaultRoleId }),
    ...(config === undefined ? {} : { config }),
  }
}

export function parseHomeConfigAuthOnboardingPolicy(
  value: unknown,
  label = 'config.auth.onboardingPolicy',
): HomeConfigAuthOnboardingPolicy {
  const input = record(value, label)
  rejectUnknownKeys(
    input,
    ['allowLogin', 'allowRegistration', 'approvalMode', 'mode', 'defaultRoleId', 'requireApplicationNote'],
    label,
  )
  const allowLogin = parseOptionalBoolean(input.allowLogin, `${label}.allowLogin`)
    ?? DEFAULT_AUTH_ONBOARDING_POLICY.allowLogin
  let legacyMode: HomeConfigAuthOnboardingMode | undefined
  if (input.mode !== undefined) {
    if (typeof input.mode !== 'string' || !VALID_ONBOARDING_MODES.has(input.mode as HomeConfigAuthOnboardingMode)) {
      throw new Error(`${label}.mode must be approval, auto-approve, or invite-only`)
    }
    legacyMode = input.mode as HomeConfigAuthOnboardingMode
  }
  const explicitAllowRegistration = parseOptionalBoolean(input.allowRegistration, `${label}.allowRegistration`)
  const allowRegistration = explicitAllowRegistration ?? (legacyMode === 'invite-only' ? false : true)
  let approvalMode: HomeConfigAuthOnboardingApprovalMode = legacyMode === 'auto-approve' ? 'auto-approve' : 'approval'
  if (input.approvalMode !== undefined) {
    if (
      typeof input.approvalMode !== 'string'
      || !VALID_APPROVAL_MODES.has(input.approvalMode as HomeConfigAuthOnboardingApprovalMode)
    ) {
      throw new Error(`${label}.approvalMode must be approval or auto-approve`)
    }
    approvalMode = input.approvalMode as HomeConfigAuthOnboardingApprovalMode
  }
  const mode: HomeConfigAuthOnboardingMode = !allowRegistration ? 'invite-only' : approvalMode
  let defaultRoleId = DEFAULT_AUTH_ONBOARDING_POLICY.defaultRoleId
  if (input.defaultRoleId !== undefined) {
    const rawRole = nonEmptyString(input.defaultRoleId, `${label}.defaultRoleId`).trim()
    if (!ROLE_ID_PATTERN.test(rawRole) || rawRole === 'admin') {
      throw new Error(`${label}.defaultRoleId must be a valid non-admin role id`)
    }
    defaultRoleId = rawRole
  }
  const requireApplicationNote = parseOptionalBoolean(
    input.requireApplicationNote,
    `${label}.requireApplicationNote`,
  ) ?? DEFAULT_AUTH_ONBOARDING_POLICY.requireApplicationNote
  return { allowLogin, allowRegistration, approvalMode, mode, defaultRoleId, requireApplicationNote }
}

export function parseHomeConfigAuth(value: unknown, label = 'config.auth'): HomeConfigAuth {
  const input = record(value, label)
  rejectUnknownKeys(input, ['instances', 'providers', 'onboardingPolicy'], label)
  let instances: HomeConfigAuthInstance[] | undefined
  if (input.instances !== undefined) {
    if (!Array.isArray(input.instances)) {
      throw new Error(`${label}.instances must be an array`)
    }
    if (input.instances.length > 64) {
      throw new Error(`${label}.instances has too many entries`)
    }
    const seen = new Set<string>()
    instances = []
    for (let index = 0; index < input.instances.length; index += 1) {
      const parsed = parseHomeConfigAuthInstance(input.instances[index], `${label}.instances[${index}]`)
      if (seen.has(parsed.id)) {
        throw new Error(`${label}.instances contains duplicate id: ${parsed.id}`)
      }
      seen.add(parsed.id)
      instances.push(parsed)
    }
  }
  let providers: Record<string, HomeConfigAuthProviderConfig> | undefined
  if (input.providers !== undefined) {
    const rawProviders = record(input.providers, `${label}.providers`)
    providers = Object.create(null) as Record<string, HomeConfigAuthProviderConfig>
    for (const [providerId, rawConfig] of Object.entries(rawProviders)) {
      if (!PROVIDER_ID_PATTERN.test(providerId)) {
        throw new Error(`${label}.providers.${providerId} has an invalid provider id`)
      }
      providers[providerId] = parseHomeConfigAuthProviderConfig(rawConfig, `${label}.providers.${providerId}`)
    }
  }
  const onboardingPolicy = input.onboardingPolicy === undefined
    ? undefined
    : parseHomeConfigAuthOnboardingPolicy(input.onboardingPolicy, `${label}.onboardingPolicy`)
  return {
    ...(instances === undefined ? {} : { instances }),
    ...(providers === undefined ? {} : { providers }),
    ...(onboardingPolicy === undefined ? {} : { onboardingPolicy }),
  }
}
