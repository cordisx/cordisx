import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import type { ManagerAccountStore } from '../cli/manager-account-store.js'
import type { ManagerPrincipal } from '../cli/manager-auth-principal.js'
import {
  type EffectivePermissionsSnapshot,
  type EvaluatedPermissionPolicy,
  evaluateEffectivePermissions,
  HOST_SYSTEM_CAPABILITIES,
  sanitizePermissionScopeList,
} from '../rbac-policy.js'
import {
  API_KEY_HEADER_NAME,
  API_KEY_PREFIX_ADMIN,
  API_KEY_PREFIX_USER,
  type ApiKeyAuthErrorCode,
  type ApiKeyKind,
  isApiKeyExpiredAt,
  isExcludedUserApiKeyScope,
  type MaskedApiKeyRecord,
  USER_API_KEY_DENY_PATTERNS,
  USER_API_KEY_EXCLUDED_ADMIN_SCOPES,
} from './api-key-contracts.js'

export {
  API_KEY_HEADER_NAME,
  API_KEY_PREFIX_ADMIN,
  API_KEY_PREFIX_USER,
  type ApiKeyAuthErrorCode,
  type ApiKeyKind,
  isApiKeyExpiredAt,
  isExcludedUserApiKeyScope,
  type MaskedApiKeyRecord,
  USER_API_KEY_DENY_PATTERNS,
  USER_API_KEY_EXCLUDED_ADMIN_SCOPES,
}

export interface StoredApiKeyRecord extends MaskedApiKeyRecord {
  readonly keyHash: string
}

interface ApiKeyStoreDocument {
  readonly version: 1
  readonly keys: readonly StoredApiKeyRecord[]
}

const API_KEY_ID_PATTERN = /^ak_[A-Za-z0-9_-]{8,64}$/u
const RAW_API_KEY_PATTERN = /^cxk_(?:usr|adm)_[A-Za-z0-9_-]{32,128}$/u
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u
const MAX_KEY_NAME_LENGTH = 100
const MAX_EXPIRES_IN_DAYS = 3650
const DEFAULT_LAST_USED_THROTTLE_MS = 60_000
const MAX_STORED_KEYS = 2000

export function generateRawApiKey(kind: ApiKeyKind): string {
  const prefix = kind === 'admin' ? API_KEY_PREFIX_ADMIN : API_KEY_PREFIX_USER
  return `${prefix}${randomBytes(32).toString('base64url')}`
}

export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex')
}

export function verifyApiKeyHash(rawKey: string, expectedHashHex: string): boolean {
  if (!SHA256_HEX_PATTERN.test(expectedHashHex)) return false
  const actual = createHash('sha256').update(rawKey, 'utf8').digest()
  const expected = Buffer.from(expectedHashHex, 'hex')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

export function formatMaskedApiKeyPrefix(rawKey: string): string {
  const prefixLen = rawKey.startsWith(API_KEY_PREFIX_ADMIN)
    ? API_KEY_PREFIX_ADMIN.length
    : rawKey.startsWith(API_KEY_PREFIX_USER)
    ? API_KEY_PREFIX_USER.length
    : 8
  return `${rawKey.slice(0, prefixLen + 6)}…`
}

export function isPlausibleApiKey(value: string): boolean {
  return RAW_API_KEY_PATTERN.test(value)
}

export function toMaskedApiKeyRecord(record: StoredApiKeyRecord): MaskedApiKeyRecord {
  return Object.freeze({
    id: record.id,
    kind: record.kind,
    name: record.name,
    prefix: record.prefix,
    accountId: record.accountId,
    createdByAccountId: record.createdByAccountId,
    scopes: Object.freeze([...record.scopes]),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    lastUsedAt: record.lastUsedAt,
    lastUsedIp: record.lastUsedIp,
    revokedAt: record.revokedAt,
    enabled: record.enabled,
  })
}

function isValidStoredApiKeyRecord(value: unknown): value is StoredApiKeyRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.id === 'string' && API_KEY_ID_PATTERN.test(rec.id)
    && (rec.kind === 'user' || rec.kind === 'admin')
    && typeof rec.name === 'string' && rec.name.length > 0 && rec.name.length <= MAX_KEY_NAME_LENGTH
    && typeof rec.prefix === 'string' && rec.prefix.length > 0 && rec.prefix.length <= 32
    && typeof rec.keyHash === 'string' && SHA256_HEX_PATTERN.test(rec.keyHash)
    && typeof rec.accountId === 'string' && rec.accountId.length > 0
    && typeof rec.createdByAccountId === 'string' && rec.createdByAccountId.length > 0
    && Array.isArray(rec.scopes) && rec.scopes.every(item => typeof item === 'string')
    && typeof rec.createdAt === 'string'
    && (rec.expiresAt === null || typeof rec.expiresAt === 'string')
    && (rec.lastUsedAt === null || typeof rec.lastUsedAt === 'string')
    && (rec.lastUsedIp === null || typeof rec.lastUsedIp === 'string')
    && (rec.revokedAt === null || typeof rec.revokedAt === 'string')
    && typeof rec.enabled === 'boolean'
}

function normalizeClientIp(remoteAddress: string | undefined): string | null {
  if (!remoteAddress) return null
  const trimmed = remoteAddress.trim()
  if (!trimmed) return null
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed
}

/**
 * Extract an explicit API key credential from `X-CordisX-Api-Key` or `Authorization: Bearer cxk_...`.
 * Returns `undefined` when the request does not carry an API key credential (allowing cookie/session auth).
 */
export function extractApiKeyFromRequest(request: IncomingMessage): string | undefined {
  const headerRaw = request.headers[API_KEY_HEADER_NAME]
  if (typeof headerRaw === 'string') {
    const trimmed = headerRaw.trim()
    if (trimmed.length > 0) return trimmed
  } else if (Array.isArray(headerRaw)) {
    const first = headerRaw.find(value => typeof value === 'string' && value.trim().length > 0)?.trim()
    if (first) return first
  }
  const auth = request.headers.authorization
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)$/iu.exec(auth.trim())
    if (match) {
      const token = match[1]!
      if (token.startsWith('cxk_')) return token
    }
  }
  return undefined
}

/**
 * Intersect an owner account's effective RBAC policy with an API key's declared kind & scopes.
 *
 * Security invariants:
 * - `user` (`cxk_usr_...`) keys ALWAYS have `isAdmin = false` and ALWAYS exclude all
 *   `USER_API_KEY_EXCLUDED_ADMIN_SCOPES` + plugin config/permission admin scopes, even when the
 *   owning account is an `admin`.
 * - `admin` (`cxk_adm_...`) keys with `scopes` containing `'*'` resolve to full `isAdmin = true`
 *   only when the owning account itself has `ownerPolicy.isAdmin === true`; otherwise they are
 *   strictly bounded to `ownerPolicy ∩ key.scopes`.
 */
export function evaluateApiKeyEffectivePolicy(
  ownerPolicy: EvaluatedPermissionPolicy,
  key: Pick<MaskedApiKeyRecord, 'kind' | 'scopes'>,
): EvaluatedPermissionPolicy {
  if (key.kind === 'admin' && key.scopes.includes('*') && ownerPolicy.isAdmin) {
    return evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
  }

  const keyAllow = key.kind === 'user'
    ? (key.scopes.length > 0 ? key.scopes : ['*'])
    : key.scopes
  const keyDeny = key.kind === 'user' ? USER_API_KEY_DENY_PATTERNS : []
  const roleId = key.kind === 'admin' ? 'api-key-admin' : 'api-key-user'
  const keyPolicy = evaluateEffectivePermissions({
    isAdmin: false,
    roleId,
    role: { allow: keyAllow, deny: keyDeny },
  })

  const can = (scope: string): boolean => ownerPolicy.can(scope) && keyPolicy.can(scope)
  const canAccessPlugin = (pluginId: string): boolean =>
    ownerPolicy.canAccessPlugin(pluginId) && keyPolicy.canAccessPlugin(pluginId)
  const canAccessPluginPage = (pluginId: string, pageId: string): boolean =>
    ownerPolicy.canAccessPluginPage(pluginId, pageId) && keyPolicy.canAccessPluginPage(pluginId, pageId)
  const canReadPluginConfig = (pluginId: string): boolean =>
    ownerPolicy.canReadPluginConfig(pluginId) && keyPolicy.canReadPluginConfig(pluginId)
  const canWritePluginConfig = (pluginId: string): boolean =>
    ownerPolicy.canWritePluginConfig(pluginId) && keyPolicy.canWritePluginConfig(pluginId)
  const canManagePluginPermissions = (pluginId: string): boolean =>
    ownerPolicy.canManagePluginPermissions(pluginId) && keyPolicy.canManagePluginPermissions(pluginId)
  const hasAnyPluginConfigAccess = (): boolean =>
    ownerPolicy.hasAnyPluginConfigAccess() && keyPolicy.hasAnyPluginConfigAccess()
  const hasAnyPluginPermissionAccess = (): boolean =>
    ownerPolicy.hasAnyPluginPermissionAccess() && keyPolicy.hasAnyPluginPermissionAccess()
  const isUnrestrictedPluginAccess = (): boolean =>
    ownerPolicy.isUnrestrictedPluginAccess() && keyPolicy.isUnrestrictedPluginAccess()

  const allow = Object.freeze([...keyPolicy.allow])
  const deny = Object.freeze([...new Set([...ownerPolicy.deny, ...keyPolicy.deny])])
  const capabilities = Object.freeze(
    HOST_SYSTEM_CAPABILITIES.map(item => item.scope).filter(scope => can(scope)),
  )

  const snapshot: EffectivePermissionsSnapshot = Object.freeze({
    isAdmin: false,
    roleId,
    allow,
    deny,
    capabilities,
  })

  return {
    isAdmin: false,
    roleId,
    allow,
    deny,
    can,
    canAccessPlugin,
    canAccessPluginPage,
    canReadPluginConfig,
    canWritePluginConfig,
    canManagePluginPermissions,
    hasAnyPluginConfigAccess,
    hasAnyPluginPermissionAccess,
    isUnrestrictedPluginAccess,
    toSnapshot: () => snapshot,
  }
}

export interface ApiKeyStoreOptions {
  /** Minimum interval between persisting `lastUsedAt` updates for the same key (default: 60s). */
  readonly lastUsedThrottleMs?: number
}

export interface CreateApiKeyStoreInput {
  readonly kind: ApiKeyKind
  readonly name: string
  readonly accountId: string
  readonly createdByAccountId: string
  readonly scopes?: readonly string[]
  readonly expiresInDays?: number | null
  readonly nowMs?: number
}

export type CreateApiKeyStoreResult =
  | { readonly ok: true; readonly key: MaskedApiKeyRecord; readonly rawKey: string }
  | { readonly ok: false; readonly error: 'invalid-name' | 'invalid-scopes' | 'invalid-expiry' | 'limit-reached' }

/**
 * Atomic `0600` JSON store for CordisX Platform Admin & User Personal API Keys
 * (`<CORDISX_HOME>/auth/api-keys.json`).
 * Persists ONLY SHA-256 hashes — never plaintext keys.
 */
export class ApiKeyStore {
  readonly filePath: string
  private readonly lastUsedThrottleMs: number
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly lastUsagePersistedAt = new Map<string, number>()

  constructor(homeDir: string, options: ApiKeyStoreOptions = {}) {
    this.filePath = path.join(homeDir, 'auth', 'api-keys.json')
    this.lastUsedThrottleMs = options.lastUsedThrottleMs ?? DEFAULT_LAST_USED_THROTTLE_MS
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async readAll(): Promise<StoredApiKeyRecord[]> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const doc = parsed as Partial<ApiKeyStoreDocument>
      if (doc.version !== 1 || !Array.isArray(doc.keys)) return []
      return doc.keys.filter(isValidStoredApiKeyRecord)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw error
    }
  }

  private async writeAll(keys: readonly StoredApiKeyRecord[]): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const payload: ApiKeyStoreDocument = { version: 1, keys }
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, this.filePath)
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined)
      throw error
    }
  }

  async createKey(input: CreateApiKeyStoreInput): Promise<CreateApiKeyStoreResult> {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (name.length === 0 || name.length > MAX_KEY_NAME_LENGTH) {
      return { ok: false, error: 'invalid-name' }
    }

    let expiresAt: string | null = null
    const nowMs = input.nowMs ?? Date.now()
    if (input.expiresInDays !== undefined && input.expiresInDays !== null) {
      if (
        typeof input.expiresInDays !== 'number'
        || !Number.isFinite(input.expiresInDays)
        || input.expiresInDays <= 0
        || input.expiresInDays > MAX_EXPIRES_IN_DAYS
      ) {
        return { ok: false, error: 'invalid-expiry' }
      }
      expiresAt = new Date(nowMs + Math.round(input.expiresInDays * 86_400_000)).toISOString()
    }

    let scopes: readonly string[]
    if (input.scopes === undefined) {
      scopes = Object.freeze(['*'])
    } else {
      const sanitized = sanitizePermissionScopeList(input.scopes)
      if (input.kind === 'user') {
        const filtered = sanitized.filter(scope => !isExcludedUserApiKeyScope(scope))
        if (input.scopes.length > 0 && filtered.length === 0) {
          return { ok: false, error: 'invalid-scopes' }
        }
        scopes = Object.freeze(filtered.length > 0 ? filtered : ['*'])
      } else {
        if (sanitized.length === 0) {
          return { ok: false, error: 'invalid-scopes' }
        }
        scopes = sanitized
      }
    }

    return await this.serialized(async () => {
      const existing = await this.readAll()
      const activeCount = existing.filter(record => record.revokedAt === null).length
      if (activeCount >= MAX_STORED_KEYS) {
        return { ok: false, error: 'limit-reached' }
      }
      const rawKey = generateRawApiKey(input.kind)
      const record: StoredApiKeyRecord = {
        id: `ak_${randomBytes(12).toString('base64url')}`,
        kind: input.kind,
        name,
        prefix: formatMaskedApiKeyPrefix(rawKey),
        keyHash: hashApiKey(rawKey),
        accountId: input.accountId,
        createdByAccountId: input.createdByAccountId,
        scopes,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt,
        lastUsedAt: null,
        lastUsedIp: null,
        revokedAt: null,
        enabled: true,
      }
      await this.writeAll([...existing, record])
      return { ok: true, key: toMaskedApiKeyRecord(record), rawKey }
    })
  }

  async listKeys(filter?: {
    readonly accountId?: string
    readonly kind?: ApiKeyKind
    readonly includeRevoked?: boolean
  }): Promise<readonly MaskedApiKeyRecord[]> {
    const keys = await this.readAll()
    return keys
      .filter(record => {
        if (!filter?.includeRevoked && record.revokedAt !== null) return false
        if (filter?.accountId !== undefined && record.accountId !== filter.accountId) return false
        if (filter?.kind !== undefined && record.kind !== filter.kind) return false
        return true
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(toMaskedApiKeyRecord)
  }

  async getKey(id: string, options?: { readonly includeRevoked?: boolean }): Promise<MaskedApiKeyRecord | undefined> {
    if (!API_KEY_ID_PATTERN.test(id)) return undefined
    const keys = await this.readAll()
    const match = keys.find(record => record.id === id)
    if (!match) return undefined
    if (!options?.includeRevoked && match.revokedAt !== null) return undefined
    return toMaskedApiKeyRecord(match)
  }

  async updateKey(
    id: string,
    patch: { readonly name?: string; readonly enabled?: boolean },
  ): Promise<MaskedApiKeyRecord | undefined> {
    if (!API_KEY_ID_PATTERN.test(id)) return undefined
    return await this.serialized(async () => {
      const keys = await this.readAll()
      const index = keys.findIndex(record => record.id === id)
      if (index < 0) return undefined
      const current = keys[index]!
      if (current.revokedAt !== null) return undefined
      let nextName = current.name
      if (patch.name !== undefined) {
        const trimmed = patch.name.trim()
        if (trimmed.length === 0 || trimmed.length > MAX_KEY_NAME_LENGTH) return undefined
        nextName = trimmed
      }
      const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled
      const updated: StoredApiKeyRecord = {
        ...current,
        name: nextName,
        enabled: nextEnabled,
      }
      const next = [...keys]
      next[index] = updated
      await this.writeAll(next)
      return toMaskedApiKeyRecord(updated)
    })
  }

  /** Permanently revokes a key (`revokedAt = ISO timestamp, enabled = false`). Non-reversible. */
  async revokeKey(id: string, nowMs = Date.now()): Promise<boolean> {
    if (!API_KEY_ID_PATTERN.test(id)) return false
    return await this.serialized(async () => {
      const keys = await this.readAll()
      const index = keys.findIndex(record => record.id === id)
      if (index < 0) return false
      const current = keys[index]!
      if (current.revokedAt !== null) return false
      const updated: StoredApiKeyRecord = {
        ...current,
        enabled: false,
        revokedAt: new Date(nowMs).toISOString(),
      }
      const next = [...keys]
      next[index] = updated
      await this.writeAll(next)
      this.lastUsagePersistedAt.delete(id)
      return true
    })
  }

  /** Constant-time lookup by plaintext API key (never caches or persists plaintext). */
  async findByRawKey(rawKey: string): Promise<StoredApiKeyRecord | undefined> {
    if (!isPlausibleApiKey(rawKey)) return undefined
    const keys = await this.readAll()
    let matched: StoredApiKeyRecord | undefined
    for (const record of keys) {
      if (verifyApiKeyHash(rawKey, record.keyHash)) {
        matched = record
      }
    }
    return matched
  }

  /**
   * Persist `lastUsedAt` and `lastUsedIp` with per-key throttling (default ≥60s)
   * so high-frequency CLI/skill API requests never thrash disk.
   */
  async recordUsage(id: string, ip: string | null, nowMs = Date.now()): Promise<boolean> {
    if (!API_KEY_ID_PATTERN.test(id)) return false
    const lastPersisted = this.lastUsagePersistedAt.get(id)
    if (lastPersisted !== undefined && nowMs - lastPersisted < this.lastUsedThrottleMs) {
      return false
    }
    this.lastUsagePersistedAt.set(id, nowMs)
    return await this.serialized(async () => {
      const keys = await this.readAll()
      const index = keys.findIndex(record => record.id === id)
      if (index < 0) return false
      const current = keys[index]!
      if (current.revokedAt !== null) return false
      const updated: StoredApiKeyRecord = {
        ...current,
        lastUsedAt: new Date(nowMs).toISOString(),
        lastUsedIp: ip,
      }
      const next = [...keys]
      next[index] = updated
      await this.writeAll(next)
      return true
    })
  }
}

export type ApiKeyAuthResult =
  | {
    readonly ok: true
    readonly key: MaskedApiKeyRecord
    readonly principal: ManagerPrincipal
    readonly policy: EvaluatedPermissionPolicy
  }
  | {
    readonly ok: false
    readonly error: ApiKeyAuthErrorCode
  }

/**
 * Verify an HTTP request carrying `Authorization: Bearer cxk_...` or `X-CordisX-Api-Key: cxk_...`.
 * Returns `undefined` when no API key header is present on the request.
 */
export async function authenticateApiKeyRequest(input: {
  readonly request: IncomingMessage
  readonly apiKeyStore: ApiKeyStore | undefined
  readonly accountStore?: ManagerAccountStore | undefined
  readonly resolveOwnerPolicy: (principal: ManagerPrincipal) => Promise<EvaluatedPermissionPolicy>
  readonly nowMs?: number
}): Promise<ApiKeyAuthResult | undefined> {
  const rawKey = extractApiKeyFromRequest(input.request)
  if (rawKey === undefined) return undefined
  if (!input.apiKeyStore) {
    return { ok: false, error: 'API_KEY_INVALID' }
  }
  if (!isPlausibleApiKey(rawKey)) {
    return { ok: false, error: 'API_KEY_INVALID' }
  }
  const record = await input.apiKeyStore.findByRawKey(rawKey)
  if (!record) {
    return { ok: false, error: 'API_KEY_INVALID' }
  }
  if (record.revokedAt !== null || !record.enabled) {
    return { ok: false, error: 'API_KEY_REVOKED' }
  }
  const nowMs = input.nowMs ?? Date.now()
  if (isApiKeyExpiredAt(record.expiresAt, nowMs)) {
    return { ok: false, error: 'API_KEY_EXPIRED' }
  }

  let ownerPrincipal: ManagerPrincipal
  if (record.accountId === 'local-owner') {
    ownerPrincipal = {
      kind: 'owner',
      accountId: 'local-owner',
      role: 'admin',
      displayName: 'Owner',
    }
  } else {
    const account = input.accountStore ? await input.accountStore.getAccount(record.accountId) : undefined
    if (!account || account.status !== 'active') {
      return { ok: false, error: 'API_KEY_REVOKED' }
    }
    ownerPrincipal = account.role === 'admin'
      ? {
        kind: 'owner',
        accountId: account.accountId,
        role: 'admin',
        displayName: account.displayName,
        ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
      }
      : {
        kind: 'member',
        accountId: account.accountId,
        role: account.role,
        displayName: account.displayName,
        ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
      }
  }

  const ownerPolicy = await input.resolveOwnerPolicy(ownerPrincipal)
  const effectivePolicy = evaluateApiKeyEffectivePolicy(ownerPolicy, record)
  const effectivePrincipal: ManagerPrincipal = effectivePolicy.isAdmin
    ? ownerPrincipal
    : ownerPrincipal.kind === 'owner'
    ? {
      kind: 'member',
      accountId: ownerPrincipal.accountId,
      role: effectivePolicy.roleId,
      displayName: ownerPrincipal.displayName ?? 'Owner',
      ...(ownerPrincipal.avatarUrl ? { avatarUrl: ownerPrincipal.avatarUrl } : {}),
    }
    : ownerPrincipal

  const clientIp = normalizeClientIp(input.request.socket?.remoteAddress)
  void input.apiKeyStore.recordUsage(record.id, clientIp, nowMs).catch(() => undefined)

  return {
    ok: true,
    key: toMaskedApiKeyRecord(record),
    principal: effectivePrincipal,
    policy: effectivePolicy,
  }
}
