import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type AccountRole = 'admin' | 'member' | 'viewer'
export type AccountStatus = 'active' | 'pending' | 'disabled'

/** Provider-agnostic external identity linked to a Host account. */
export interface AccountExternalIdentity {
  readonly providerId: string
  readonly subject: string
  readonly displayName?: string
  readonly avatarUrl?: string
  readonly meta?: Readonly<Record<string, string>>
}

export interface ManagerAccountRecord {
  readonly accountId: string
  readonly role: AccountRole
  readonly status: AccountStatus
  readonly displayName: string
  readonly avatarUrl?: string
  readonly identities: readonly AccountExternalIdentity[]
  readonly createdAt: string
  readonly lastLoginAt?: string
}

interface AccountStoreDocument {
  readonly version: 1
  readonly accounts: readonly ManagerAccountRecord[]
}

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const VALID_ROLES = new Set<AccountRole>(['admin', 'member', 'viewer'])
const VALID_STATUSES = new Set<AccountStatus>(['active', 'pending', 'disabled'])

function isValidIdentity(value: unknown): value is AccountExternalIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const identity = value as Record<string, unknown>
  if (
    typeof identity.providerId !== 'string' || !PROVIDER_ID_PATTERN.test(identity.providerId)
    || typeof identity.subject !== 'string' || identity.subject.length === 0 || identity.subject.length > 256
    || (identity.displayName !== undefined && typeof identity.displayName !== 'string')
    || (identity.avatarUrl !== undefined && typeof identity.avatarUrl !== 'string')
  ) return false
  if (identity.meta !== undefined) {
    if (!identity.meta || typeof identity.meta !== 'object' || Array.isArray(identity.meta)) return false
    for (const [k, v] of Object.entries(identity.meta as Record<string, unknown>)) {
      if (typeof k !== 'string' || typeof v !== 'string') return false
    }
  }
  return true
}

function isValidAccountRecord(value: unknown): value is ManagerAccountRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.accountId === 'string' && ACCOUNT_ID_PATTERN.test(record.accountId)
    && VALID_ROLES.has(record.role as AccountRole)
    && VALID_STATUSES.has(record.status as AccountStatus)
    && typeof record.displayName === 'string' && record.displayName.length > 0
    && (record.avatarUrl === undefined || typeof record.avatarUrl === 'string')
    && Array.isArray(record.identities) && record.identities.every(isValidIdentity)
    && typeof record.createdAt === 'string'
    && (record.lastLoginAt === undefined || typeof record.lastLoginAt === 'string')
}

/** Provider-agnostic atomic 0600 JSON store for Host Web accounts (`<CORDISX_HOME>/accounts.json`). */
export class ManagerAccountStore {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, 'accounts.json')
  }

  private async readAll(): Promise<ManagerAccountRecord[]> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const doc = parsed as Partial<AccountStoreDocument>
      if (doc.version !== 1 || !Array.isArray(doc.accounts)) return []
      return doc.accounts.filter(isValidAccountRecord)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw error
    }
  }

  private async writeAll(accounts: readonly ManagerAccountRecord[]): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const payload: AccountStoreDocument = { version: 1, accounts }
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, this.filePath)
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined)
      throw error
    }
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  async listAccounts(): Promise<readonly ManagerAccountRecord[]> {
    const accounts = await this.readAll()
    return [...accounts].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  }

  readAllSync(): readonly ManagerAccountRecord[] {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const doc = parsed as Partial<AccountStoreDocument>
      if (doc.version !== 1 || !Array.isArray(doc.accounts)) return []
      return doc.accounts.filter(isValidAccountRecord)
    } catch {
      return []
    }
  }

  async getAccount(accountId: string): Promise<ManagerAccountRecord | undefined> {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) return undefined
    const accounts = await this.readAll()
    return accounts.find(account => account.accountId === accountId)
  }

  async findByIdentity(providerId: string, subject: string): Promise<ManagerAccountRecord | undefined> {
    if (!PROVIDER_ID_PATTERN.test(providerId) || !subject) return undefined
    const accounts = await this.readAll()
    return accounts.find(account =>
      account.identities.some(identity => identity.providerId === providerId && identity.subject === subject)
    )
  }

  async upsertExternalLogin(input: {
    readonly providerId: string
    readonly subject: string
    readonly displayName: string
    readonly avatarUrl?: string
    readonly meta?: Readonly<Record<string, string>>
    readonly autoApproveAdminSubjects?: readonly string[]
    readonly bootstrapFirstAdmin?: boolean
    readonly allowSelfRegistration?: boolean
    readonly defaultRole?: AccountRole
  }): Promise<{
    readonly account: ManagerAccountRecord
    readonly created: boolean
    readonly rejected?: 'registration-disabled'
  }> {
    return await this.serialized(async () => {
      const accounts = await this.readAll()
      const nowIso = new Date().toISOString()
      const existingIndex = accounts.findIndex(account =>
        account.identities.some(identity =>
          identity.providerId === input.providerId && identity.subject === input.subject
        )
      )
      const nextIdentity: AccountExternalIdentity = {
        providerId: input.providerId,
        subject: input.subject,
        ...(input.displayName.trim() ? { displayName: input.displayName.trim() } : {}),
        ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
        ...(input.meta && Object.keys(input.meta).length > 0 ? { meta: { ...input.meta } } : {}),
      }

      if (existingIndex >= 0) {
        const existing = accounts[existingIndex]!
        const updatedIdentities = existing.identities.map(identity =>
          identity.providerId === input.providerId && identity.subject === input.subject ? nextIdentity : identity
        )
        const updated: ManagerAccountRecord = {
          ...existing,
          displayName: input.displayName.trim() || existing.displayName,
          ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
          identities: updatedIdentities,
          ...(existing.status === 'active' ? { lastLoginAt: nowIso } : {}),
        }
        const next = [...accounts]
        next[existingIndex] = updated
        await this.writeAll(next)
        return { account: updated, created: false }
      }

      const isAllowlistedAdmin = input.autoApproveAdminSubjects?.includes(input.subject) === true
      const isBootstrapAdmin = accounts.length === 0 && input.bootstrapFirstAdmin === true
      const shouldGrantAdmin = isAllowlistedAdmin || isBootstrapAdmin

      if (!shouldGrantAdmin && input.allowSelfRegistration === false) {
        return {
          account: {
            accountId: 'rejected',
            role: 'viewer',
            status: 'disabled',
            displayName: input.displayName.trim() || input.subject,
            identities: [],
            createdAt: nowIso,
          },
          created: false,
          rejected: 'registration-disabled',
        }
      }

      const createdRole: AccountRole = shouldGrantAdmin
        ? 'admin'
        : input.defaultRole && VALID_ROLES.has(input.defaultRole)
        ? input.defaultRole
        : 'viewer'
      const created: ManagerAccountRecord = {
        accountId: `acc_${randomBytes(12).toString('base64url')}`,
        role: createdRole,
        status: shouldGrantAdmin ? 'active' : 'pending',
        displayName: input.displayName.trim() || input.subject,
        ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
        identities: [nextIdentity],
        createdAt: nowIso,
        ...(shouldGrantAdmin ? { lastLoginAt: nowIso } : {}),
      }
      await this.writeAll([...accounts, created])
      return { account: created, created: true }
    })
  }

  async updateAccount(
    accountId: string,
    patch: {
      readonly role?: AccountRole
      readonly status?: AccountStatus
      readonly displayName?: string
    },
  ): Promise<ManagerAccountRecord | undefined> {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) return undefined
    return await this.serialized(async () => {
      const accounts = await this.readAll()
      const index = accounts.findIndex(account => account.accountId === accountId)
      if (index < 0) return undefined
      const current = accounts[index]!
      const nextRecord: ManagerAccountRecord = {
        ...current,
        ...(patch.role !== undefined && VALID_ROLES.has(patch.role) ? { role: patch.role } : {}),
        ...(patch.status !== undefined && VALID_STATUSES.has(patch.status) ? { status: patch.status } : {}),
        ...(patch.displayName !== undefined && patch.displayName.trim() !== ''
          ? { displayName: patch.displayName.trim().slice(0, 128) }
          : {}),
      }
      const next = [...accounts]
      next[index] = nextRecord
      await this.writeAll(next)
      return nextRecord
    })
  }

  async deleteAccount(accountId: string): Promise<boolean> {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) return false
    return await this.serialized(async () => {
      const accounts = await this.readAll()
      const next = accounts.filter(account => account.accountId !== accountId)
      if (next.length === accounts.length) return false
      await this.writeAll(next)
      return true
    })
  }

  async linkIdentity(
    accountId: string,
    input: {
      readonly providerId: string
      readonly subject: string
      readonly displayName?: string
    },
  ): Promise<
    | { readonly ok: true; readonly account: ManagerAccountRecord }
    | { readonly ok: false; readonly error: 'invalid-request' | 'not-found' | 'conflict' }
  > {
    const providerId = input.providerId.trim().toLowerCase()
    const subject = input.subject.trim()
    const displayName = input.displayName?.trim()
    if (
      !ACCOUNT_ID_PATTERN.test(accountId) || !PROVIDER_ID_PATTERN.test(providerId)
      || subject.length === 0 || subject.length > 256
      || (displayName !== undefined && displayName.length > 128)
    ) {
      return { ok: false, error: 'invalid-request' }
    }
    return await this.serialized(async () => {
      const accounts = await this.readAll()
      const index = accounts.findIndex(account => account.accountId === accountId)
      if (index < 0) return { ok: false, error: 'not-found' }
      const conflict = accounts.some(account =>
        account.accountId !== accountId
        && account.identities.some(identity => identity.providerId === providerId && identity.subject === subject)
      )
      if (conflict) return { ok: false, error: 'conflict' }
      const current = accounts[index]!
      const existingIdentity = current.identities.find(
        identity => identity.providerId === providerId && identity.subject === subject,
      )
      const nextIdentity: AccountExternalIdentity = {
        ...(existingIdentity ?? {}),
        providerId,
        subject,
        ...(displayName ? { displayName } : {}),
      }
      const nextIdentities = existingIdentity
        ? current.identities.map(identity =>
          identity.providerId === providerId && identity.subject === subject ? nextIdentity : identity
        )
        : [...current.identities, nextIdentity]
      const updated: ManagerAccountRecord = { ...current, identities: nextIdentities }
      const next = [...accounts]
      next[index] = updated
      await this.writeAll(next)
      return { ok: true, account: updated }
    })
  }

  async unlinkIdentity(
    accountId: string,
    input: { readonly providerId: string; readonly subject: string },
  ): Promise<
    | { readonly ok: true; readonly account: ManagerAccountRecord }
    | { readonly ok: false; readonly error: 'invalid-request' | 'not-found' | 'identity-not-found' | 'last-identity' }
  > {
    const providerId = input.providerId.trim().toLowerCase()
    const subject = input.subject.trim()
    if (
      !ACCOUNT_ID_PATTERN.test(accountId) || !PROVIDER_ID_PATTERN.test(providerId)
      || subject.length === 0 || subject.length > 256
    ) {
      return { ok: false, error: 'invalid-request' }
    }
    return await this.serialized(async () => {
      const accounts = await this.readAll()
      const index = accounts.findIndex(account => account.accountId === accountId)
      if (index < 0) return { ok: false, error: 'not-found' }
      const current = accounts[index]!
      const hasIdentity = current.identities.some(
        identity => identity.providerId === providerId && identity.subject === subject,
      )
      if (!hasIdentity) return { ok: false, error: 'identity-not-found' }
      if (current.identities.length <= 1) return { ok: false, error: 'last-identity' }
      const nextIdentities = current.identities.filter(
        identity => !(identity.providerId === providerId && identity.subject === subject),
      )
      const updated: ManagerAccountRecord = { ...current, identities: nextIdentities }
      const next = [...accounts]
      next[index] = updated
      await this.writeAll(next)
      return { ok: true, account: updated }
    })
  }
}
