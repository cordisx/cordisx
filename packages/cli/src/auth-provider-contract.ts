import type { IncomingMessage } from 'node:http'
import type { CordisXConfigFormIcon } from './contracts.js'

/** Formal versioned contract identifier for pluggable CordisX Web Auth Providers. */
export const CORDISX_AUTH_PROVIDER_CONTRACT_V1 = 'cordisx.auth-provider/v1' as const

export type AuthProviderContractVersion = typeof CORDISX_AUTH_PROVIDER_CONTRACT_V1

/** Supported authentication protocols for external auth provider plugins. */
export type AuthProviderProtocolV1 = 'oauth2' | 'oidc' | 'custom'

/** Legacy + modern provider kind union used across Host APIs and UI badges. */
export type AuthProviderKind = AuthProviderProtocolV1 | 'local'

/** Generic per-provider auth configuration stored under `HomeConfig.auth.providers[providerId]`. */
export type AuthProviderConfigV1 = Readonly<Record<string, unknown>>

/** Verified external identity returned by an auth provider callback or profile refresh. */
export interface VerifiedExternalIdentityV1 {
  readonly providerId: string
  readonly subject: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly meta?: Readonly<Record<string, string>>
}

/** Option item for `enum` / `select` / `radio` auth provider configuration fields. */
export interface AuthProviderConfigFieldOptionV1 {
  readonly value: string | number | boolean
  readonly label: string
  readonly labelEn?: string
}

/**
 * Declarative conditional visibility predicate for `SchemaForm` fields.
 * Evaluated against sibling keys within the same provider config object (or dotted path in general forms).
 */
export interface AuthProviderConfigFieldVisibilityV1 {
  readonly field: string
  readonly equals?: string | number | boolean
  readonly notEquals?: string | number | boolean
  readonly in?: readonly (string | number | boolean)[]
  readonly truthy?: boolean
}

/** Declarative configuration field descriptor compatible with Host's unified `SchemaForm`. */
export interface AuthProviderConfigFieldDescriptorV1 {
  readonly key: string
  readonly label: string
  readonly labelEn?: string
  readonly type: 'boolean' | 'string' | 'number' | 'integer' | 'enum' | 'select' | 'radio'
  readonly placeholder?: string
  readonly description?: string
  readonly descriptionEn?: string
  readonly required?: boolean
  readonly secret?: boolean
  readonly readOnly?: boolean
  readonly copyable?: boolean
  readonly defaultValue?: unknown
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly options?: readonly AuthProviderConfigFieldOptionV1[]
  readonly icon?: CordisXConfigFormIcon
  readonly visibleWhen?: AuthProviderConfigFieldVisibilityV1
}

/** Server-side channel adapter credentials resolved through the Host context (never exposed to browsers). */
export interface AuthProviderChannelAppCredentialsV1 {
  readonly adapterId: string
  readonly appId: string
  readonly appSecret: string
}

/**
 * Host runtime context passed to auth provider plugin lifecycle hooks.
 * Isolates plugins from Host filesystem internals and keeps all secrets server-side.
 */
export interface AuthProviderHostContextV1 {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly publicOrigin: string
  readonly callbackUrl: string
  readonly secure: boolean
  /** Concrete configured instance slug (defaults to provider type `id` for legacy singleton usage). */
  readonly instanceId?: string
  /** Optional instance-scoped cookie suffix (aligned with multi-instance host isolation). */
  readonly cookieSuffix?: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
  /** Resolve server-side credentials for any configured channel adapter matching `adapterIds`. */
  readonly resolveChannelAppCredentials?: (
    adapterIds: readonly string[],
  ) => Promise<AuthProviderChannelAppCredentialsV1 | undefined>
  /** Resolve a server-side secret environment variable from process env or Host config. */
  readonly resolveSecretEnv?: (envName: string) => string | undefined
}

/** Status & effective SchemaForm configuration descriptor returned by `getStatus`. */
export interface AuthProviderStatusV1 {
  readonly configured: boolean
  readonly callbackUrl?: string
  /** Optional dynamic display name override (e.g. admin-customized OIDC / SSO label). */
  readonly displayName?: string
  readonly displayNameEn?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly configFields?: readonly AuthProviderConfigFieldDescriptorV1[]
}

export interface AuthProviderAuthorizationInputV1 {
  readonly request: IncomingMessage
  readonly config: AuthProviderConfigV1 | undefined
  readonly hostCtx: AuthProviderHostContextV1
}

export interface AuthProviderAuthorizationResultV1 {
  readonly redirectUrl: string
  readonly stateCookie?: string
  readonly cookies?: readonly string[]
}

export interface AuthProviderCallbackInputV1 {
  readonly request: IncomingMessage
  readonly url: URL
  readonly config: AuthProviderConfigV1 | undefined
  readonly hostCtx: AuthProviderHostContextV1
}

export type AuthProviderCallbackResultV1 =
  | {
    readonly ok: true
    readonly identity: VerifiedExternalIdentityV1
    readonly clearCookies?: readonly string[]
  }
  | {
    readonly ok: false
    readonly errorCode: string
    readonly clearCookies?: readonly string[]
  }

export interface AuthProviderRefreshProfileInputV1 {
  readonly subject: string
  readonly config: AuthProviderConfigV1 | undefined
  readonly hostCtx: AuthProviderHostContextV1
  readonly currentMeta?: Readonly<Record<string, string>>
}

/**
 * Formal public CordisX Auth Provider Plugin Contract (`cordisx.auth-provider/v1`).
 *
 * External packages implement this interface and export `cordisxAuthProvider`
 * (either an instance or a zero-arg factory returning one) alongside a `cordisx.plugin.json` manifest.
 */
export interface AuthProviderPluginV1 {
  readonly contract: AuthProviderContractVersion
  readonly id: string
  readonly displayName: string
  readonly displayNameEn?: string
  readonly defaultDisplayName?: string
  readonly defaultDisplayNameEn?: string
  readonly description?: string
  readonly descriptionEn?: string
  readonly protocol: AuthProviderProtocolV1
  /** Optional provider icon (`data:image/*` URL, `https:` URL, or `host:*` icon token). */
  readonly icon?: string
  /** Optional accent color token (e.g. `#3370ff`) for login button / badge theming. */
  readonly badgeColor?: string
  /** Static declarative `SchemaForm` fields descriptor (may also be overridden per-request in `getStatus`). */
  readonly configFields?: readonly AuthProviderConfigFieldDescriptorV1[]
  /** Optional enablement check; defaults to `config?.enabled === true` when omitted. */
  readonly isEnabled?: (config: AuthProviderConfigV1 | undefined) => boolean
  /** Compute readiness status, callback URL, localized summary, and optional dynamic config fields. */
  getStatus(
    config: AuthProviderConfigV1 | undefined,
    hostCtx: AuthProviderHostContextV1,
  ): Promise<AuthProviderStatusV1> | AuthProviderStatusV1
  /** Build an authorization redirect URL and optional CSRF state cookie(s). */
  createAuthorizationRequest(
    input: AuthProviderAuthorizationInputV1,
  ): Promise<AuthProviderAuthorizationResultV1> | AuthProviderAuthorizationResultV1
  /** Verify callback request, exchange credentials/code, and return a normalized external identity. */
  handleCallback(
    input: AuthProviderCallbackInputV1,
  ): Promise<AuthProviderCallbackResultV1> | AuthProviderCallbackResultV1
  /** Optional hook to refresh a linked user's display name, avatar, or metadata. */
  refreshProfile?(
    input: AuthProviderRefreshProfileInputV1,
  ): Promise<VerifiedExternalIdentityV1 | undefined>
}

/** Factory or direct instance accepted as a plugin module's `cordisxAuthProvider` export. */
export type AuthProviderPluginExportV1 = AuthProviderPluginV1 | (() => AuthProviderPluginV1)

/** Declarative `cordisx.plugin.json` manifest shape for standalone auth provider plugins. */
export interface AuthProviderPluginManifestV1 {
  readonly schemaVersion?: number
  readonly id: string
  readonly name?: string
  readonly version?: string
  readonly kind: 'auth-provider'
  readonly authProvider: {
    readonly contract: AuthProviderContractVersion
    readonly providerId: string
    readonly entry: string
  }
}

export const AUTH_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u

const COOKIE_SUFFIX_PATTERN = /^[a-z0-9_-]{1,24}$/u

/** Build an instance-scoped cookie name when `cookieSuffix` is provided (matches multi-instance cookie isolation). */
export function scopedAuthCookieName(baseName: string, cookieSuffix?: string): string {
  const clean = cookieSuffix?.trim().toLowerCase() ?? ''
  if (!clean || !COOKIE_SUFFIX_PATTERN.test(clean)) return baseName
  return `${baseName}_${clean}`
}

/** Type guard validating a runtime object conforms to `cordisx.auth-provider/v1`. */
export function isAuthProviderPluginV1(value: unknown): value is AuthProviderPluginV1 {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return candidate.contract === CORDISX_AUTH_PROVIDER_CONTRACT_V1
    && typeof candidate.id === 'string'
    && AUTH_PROVIDER_ID_PATTERN.test(candidate.id)
    && typeof candidate.displayName === 'string'
    && candidate.displayName.trim().length > 0
    && (candidate.protocol === 'oauth2' || candidate.protocol === 'oidc' || candidate.protocol === 'custom')
    && typeof candidate.getStatus === 'function'
    && typeof candidate.createAuthorizationRequest === 'function'
    && typeof candidate.handleCallback === 'function'
}

/** Helper identity function for strongly-typed auth provider plugin authoring. */
export function defineAuthProviderPlugin(provider: AuthProviderPluginV1): AuthProviderPluginV1 {
  if (!isAuthProviderPluginV1(provider)) {
    throw new Error('Invalid cordisx.auth-provider/v1 plugin definition')
  }
  return provider
}

/** Evaluate a `visibleWhen` condition against a resolved target field value. */
export function evaluateFieldVisibility(
  rule: AuthProviderConfigFieldVisibilityV1,
  targetValue: unknown,
): boolean {
  if (Object.hasOwn(rule, 'equals')) {
    return targetValue === rule.equals
  }
  if (Object.hasOwn(rule, 'notEquals')) {
    return targetValue !== rule.notEquals
  }
  if (Array.isArray(rule.in)) {
    return rule.in.includes(targetValue as string | number | boolean)
  }
  if (rule.truthy !== undefined) {
    return Boolean(targetValue) === rule.truthy
  }
  return true
}

export {
  AuthProviderRegistry,
  defaultAuthProviderRegistry,
  ManagerAuthProviderRegistry,
  registerAuthProvider,
} from './cli/manager-auth-providers.js'
