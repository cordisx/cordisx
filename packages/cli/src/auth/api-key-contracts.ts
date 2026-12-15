/**
 * Pure, browser-safe contracts and security boundary constants for CordisX API Keys.
 * Shared between Host HTTP auth/storage (`api-keys.ts`) and Web Manager UI.
 */

export type ApiKeyKind = 'user' | 'admin'

export const API_KEY_PREFIX_USER = 'cxk_usr_'
export const API_KEY_PREFIX_ADMIN = 'cxk_adm_'
export const API_KEY_HEADER_NAME = 'x-cordisx-api-key'

/**
 * Platform-admin management scopes that are ALWAYS excluded from `user` (`cxk_usr_...`)
 * personal API keys — even when the owning account holds the `admin` role.
 */
export const USER_API_KEY_EXCLUDED_ADMIN_SCOPES: readonly string[] = Object.freeze([
  'host.accounts.manage',
  'host.plugins.manage',
  'host.plugins.config',
  'host.plugins.permissions',
  'host.models.manage',
  'host.channels.manage',
  'host.mesh.manage',
  'host.settings.platform',
])

/**
 * Deny patterns applied to every `user` API key during policy evaluation so personal keys
 * can never mutate platform-admin or plugin-admin management surfaces.
 */
export const USER_API_KEY_DENY_PATTERNS: readonly string[] = Object.freeze([
  ...USER_API_KEY_EXCLUDED_ADMIN_SCOPES,
  'plugin:*:config:*',
  'plugin:*:permissions:*',
])

const EXCLUDED_USER_SCOPE_SET: ReadonlySet<string> = new Set(USER_API_KEY_EXCLUDED_ADMIN_SCOPES)

export type ApiKeyAuthErrorCode = 'API_KEY_INVALID' | 'API_KEY_EXPIRED' | 'API_KEY_REVOKED'

/** Public/UI-safe API key representation; NEVER carries `keyHash` or plaintext `rawKey`. */
export interface MaskedApiKeyRecord {
  readonly id: string
  readonly kind: ApiKeyKind
  readonly name: string
  readonly prefix: string
  readonly accountId: string
  readonly createdByAccountId: string
  readonly scopes: readonly string[]
  readonly createdAt: string
  readonly expiresAt: string | null
  readonly lastUsedAt: string | null
  readonly lastUsedIp: string | null
  readonly revokedAt: string | null
  readonly enabled: boolean
}

export interface CreateApiKeyRequest {
  readonly kind: ApiKeyKind
  readonly name: string
  readonly scopes?: readonly string[]
  readonly expiresInDays?: number | null
}

export interface CreateApiKeyResponse {
  readonly key: MaskedApiKeyRecord
  /** One-time plaintext reveal returned strictly on creation. */
  readonly rawKey: string
}

export interface ListApiKeysResponse {
  readonly keys: readonly MaskedApiKeyRecord[]
  readonly canManageAdminKeys: boolean
}

export function isExcludedUserApiKeyScope(scope: string): boolean {
  if (EXCLUDED_USER_SCOPE_SET.has(scope)) return true
  if (/^plugin:[^:]+:(?:config|permissions)(?::.*)?$/u.test(scope)) return true
  return false
}

export function isApiKeyExpiredAt(expiresAt: string | null, nowMs = Date.now()): boolean {
  if (!expiresAt) return false
  const parsed = Date.parse(expiresAt)
  return Number.isFinite(parsed) && nowMs >= parsed
}
