import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type AccountRole = 'admin' | 'member' | 'viewer'
export type AccountStatus = 'active' | 'pending' | 'disabled'

export interface AccountFeishuIdentity {
  readonly openId: string
  readonly unionId?: string
  readonly tenantKey?: string
  readonly appId: string
}

export interface ManagerAccountRecord {
  readonly accountId: string
  readonly role: AccountRole
  readonly status: AccountStatus
  readonly displayName: string
  readonly avatarUrl?: string
  readonly feishu?: AccountFeishuIdentity
  readonly createdAt: string
  readonly lastLoginAt?: string
}

interface AccountStoreDocument {
  readonly version: 1
  readonly accounts: readonly ManagerAccountRecord[]
}

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u
const VALID_ROLES = new Set<AccountRole>(['admin', 'member', 'viewer'])
const VALID_STATUSES = new Set<AccountStatus>(['active', 'pending', 'disabled'])

function isValidAccountRecord(value: unknown): value is ManagerAccountRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (
    typeof record.accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(record.accountId)
    || !VALID_ROLES.has(record.role as AccountRole)
    || !VALID_STATUSES.has(record.status as AccountStatus)
    || typeof record.displayName !== 'string' || record.displayName.length === 0
    || (record.avatarUrl !== undefined && typeof record.avatarUrl !== 'string')
    || typeof record.createdAt !== 'string'
    || (record.lastLoginAt !== undefined && typeof record.lastLoginAt !== 'string')
  ) return false
  if (record.feishu !== undefined) {
    if (!record.feishu || typeof record.feishu !== 'object' || Array.isArray(record.feishu)) return false
    const feishu = record.feishu as Record<string, unknown>
    if (
      typeof feishu.openId !== 'string' || feishu.openId.length === 0
      || typeof feishu.appId !== 'string' || feishu.appId.length === 0
      || (feishu.unionId !== undefined && typeof feishu.unionId !== 'string')
      || (feishu.tenantKey !== undefined && typeof feishu.tenantKey !== 'string')
    ) return false
  }
  return true
}

/** Atomic 0600 JSON store for Host Web accounts (`<CORDISX_HOME>/accounts.json`). */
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

  async getAccount(accountId: string): Promise<ManagerAccountRecord | undefined> {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) return undefined
    const accounts = await this.readAll()
    return accounts.find(account => account.accountId === accountId)
  }

  async upsertFeishuLogin(input: {
    readonly openId: string
    readonly unionId?: string
    readonly tenantKey?: string
    readonly appId: string
    readonly displayName: string
    readonly avatarUrl?: string
    readonly autoApproveAdminOpenIds?: readonly string[]
    readonly bootstrapFirstFeishuAdmin?: boolean
    readonly allowSelfRegistration?: boolean
  }): Promise<
    { readonly account: ManagerAccountRecord; readonly created: boolean; readonly rejected?: 'registration-disabled' }
  > {
    return await this.serialized(async () => {
      const accounts = await this.readAll()
      const nowIso = new Date().toISOString()
      const existingIndex = accounts.findIndex(account =>
        account.feishu?.openId === input.openId
        && (account.feishu.appId === input.appId || (input.unionId && account.feishu.unionId === input.unionId))
      )
      if (existingIndex >= 0) {
        const existing = accounts[existingIndex]!
        const updated: ManagerAccountRecord = {
          ...existing,
          displayName: input.displayName.trim() || existing.displayName,
          ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
          feishu: {
            openId: input.openId,
            appId: input.appId,
            ...(input.unionId
              ? { unionId: input.unionId }
              : existing.feishu?.unionId
              ? { unionId: existing.feishu.unionId }
              : {}),
            ...(input.tenantKey
              ? { tenantKey: input.tenantKey }
              : existing.feishu?.tenantKey
              ? { tenantKey: existing.feishu.tenantKey }
              : {}),
          },
          ...(existing.status === 'active' ? { lastLoginAt: nowIso } : {}),
        }
        const next = [...accounts]
        next[existingIndex] = updated
        await this.writeAll(next)
        return { account: updated, created: false }
      }

      const isAllowlistedAdmin = input.autoApproveAdminOpenIds?.includes(input.openId) === true
      const isBootstrapAdmin = accounts.length === 0 && input.bootstrapFirstFeishuAdmin === true
      const shouldGrantAdmin = isAllowlistedAdmin || isBootstrapAdmin

      if (!shouldGrantAdmin && input.allowSelfRegistration === false) {
        return {
          account: {
            accountId: 'rejected',
            role: 'viewer',
            status: 'disabled',
            displayName: input.displayName.trim() || 'Feishu User',
            createdAt: nowIso,
          },
          created: false,
          rejected: 'registration-disabled',
        }
      }

      const created: ManagerAccountRecord = {
        accountId: `acc_${randomBytes(12).toString('base64url')}`,
        role: shouldGrantAdmin ? 'admin' : 'viewer',
        status: shouldGrantAdmin ? 'active' : 'pending',
        displayName: input.displayName.trim() || 'Feishu User',
        ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
        feishu: {
          openId: input.openId,
          appId: input.appId,
          ...(input.unionId ? { unionId: input.unionId } : {}),
          ...(input.tenantKey ? { tenantKey: input.tenantKey } : {}),
        },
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
}
