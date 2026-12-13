import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface ShareRecordStored {
  readonly shareId: string
  readonly tokenHash: string
  readonly providerId: string
  readonly remoteSessionId: string
  readonly title?: string
  readonly createdAt: string
  readonly expiresAt: string | null
  readonly revokedAt: string | null
  readonly allowLiveStream: boolean
  readonly createdByAccountId: string
}

export interface ShareRecordPublic {
  readonly shareId: string
  readonly providerId: string
  readonly remoteSessionId: string
  readonly title?: string
  readonly createdAt: string
  readonly expiresAt: string | null
  readonly revokedAt: string | null
  readonly allowLiveStream: boolean
  readonly createdByAccountId: string
}

interface ShareStoreDocument {
  readonly version: 1
  readonly shares: readonly ShareRecordStored[]
}

export type RedeemShareResult =
  | { readonly status: 'ok'; readonly share: ShareRecordPublic }
  | { readonly status: 'not-found' | 'revoked' | 'expired' }

const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{16,32}$/u
const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/u
const MAX_SHARES = 2_048

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  const bufA = Buffer.from(a, 'hex')
  const bufB = Buffer.from(b, 'hex')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return timingSafeEqual(bufA, bufB)
}

function toPublicShare(record: ShareRecordStored): ShareRecordPublic {
  return {
    shareId: record.shareId,
    providerId: record.providerId,
    remoteSessionId: record.remoteSessionId,
    ...(record.title === undefined ? {} : { title: record.title }),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    allowLiveStream: record.allowLiveStream,
    createdByAccountId: record.createdByAccountId,
  }
}

function isValidStoredRecord(value: unknown): value is ShareRecordStored {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.shareId === 'string' && SHARE_ID_PATTERN.test(record.shareId)
    && typeof record.tokenHash === 'string' && /^[a-f0-9]{64}$/u.test(record.tokenHash)
    && typeof record.providerId === 'string' && record.providerId.length > 0 && record.providerId.length <= 128
    && typeof record.remoteSessionId === 'string' && record.remoteSessionId.length > 0
    && record.remoteSessionId.length <= 256
    && (record.title === undefined || typeof record.title === 'string')
    && typeof record.createdAt === 'string'
    && (record.expiresAt === null || typeof record.expiresAt === 'string')
    && (record.revokedAt === null || typeof record.revokedAt === 'string')
    && typeof record.allowLiveStream === 'boolean'
    && typeof record.createdByAccountId === 'string' && record.createdByAccountId.length > 0
}

export function isShareExpired(record: Pick<ShareRecordPublic, 'expiresAt'>, now = Date.now()): boolean {
  if (!record.expiresAt) return false
  const ms = Date.parse(record.expiresAt)
  return Number.isFinite(ms) && now >= ms
}

export function isShareActive(record: Pick<ShareRecordPublic, 'expiresAt' | 'revokedAt'>, now = Date.now()): boolean {
  return record.revokedAt === null && !isShareExpired(record, now)
}

/** Atomic 0600 JSON store for anonymous session share tokens (`<CORDISX_HOME>/shares.json`). */
export class ManagerShareStore {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, 'shares.json')
  }

  private async readAll(): Promise<ShareRecordStored[]> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
      const doc = parsed as Partial<ShareStoreDocument>
      if (doc.version !== 1 || !Array.isArray(doc.shares)) return []
      return doc.shares.filter(isValidStoredRecord)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw error
    }
  }

  private async writeAll(shares: readonly ShareRecordStored[]): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const payload: ShareStoreDocument = { version: 1, shares }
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

  async createShare(input: {
    readonly providerId: string
    readonly remoteSessionId: string
    readonly title?: string
    readonly ttlSeconds?: number | null
    readonly allowLiveStream?: boolean
    readonly createdByAccountId: string
  }): Promise<{ readonly share: ShareRecordPublic; readonly token: string }> {
    return await this.serialized(async () => {
      const existing = await this.readAll()
      if (existing.length >= MAX_SHARES) {
        throw new Error('SHARE_LIMIT_REACHED')
      }
      const shareId = randomBytes(16).toString('base64url') // 22 chars
      const token = randomBytes(32).toString('base64url') // 43 chars
      const tokenHash = sha256Hex(token)
      const now = Date.now()
      const createdAt = new Date(now).toISOString()
      const expiresAt = typeof input.ttlSeconds === 'number' && Number.isFinite(input.ttlSeconds)
          && input.ttlSeconds > 0
        ? new Date(now + Math.round(input.ttlSeconds * 1000)).toISOString()
        : null
      const trimmedTitle = input.title?.trim()
      const record: ShareRecordStored = {
        shareId,
        tokenHash,
        providerId: input.providerId,
        remoteSessionId: input.remoteSessionId,
        ...(trimmedTitle ? { title: trimmedTitle.slice(0, 200) } : {}),
        createdAt,
        expiresAt,
        revokedAt: null,
        allowLiveStream: input.allowLiveStream ?? true,
        createdByAccountId: input.createdByAccountId,
      }
      await this.writeAll([...existing, record])
      return { share: toPublicShare(record), token }
    })
  }

  async listShares(filters: {
    readonly providerId?: string
    readonly remoteSessionId?: string
    readonly includeInactive?: boolean
  } = {}): Promise<readonly ShareRecordPublic[]> {
    const all = await this.readAll()
    const now = Date.now()
    return all
      .filter(record => {
        if (filters.providerId !== undefined && record.providerId !== filters.providerId) return false
        if (filters.remoteSessionId !== undefined && record.remoteSessionId !== filters.remoteSessionId) return false
        if (!filters.includeInactive && !isShareActive(record, now)) return false
        return true
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(toPublicShare)
  }

  async revokeShare(shareId: string): Promise<{ readonly revoked: boolean; readonly share?: ShareRecordPublic }> {
    if (!SHARE_ID_PATTERN.test(shareId)) return { revoked: false }
    return await this.serialized(async () => {
      const all = await this.readAll()
      let updated: ShareRecordStored | undefined
      const next = all.map(record => {
        if (record.shareId !== shareId) return record
        updated = record.revokedAt !== null
          ? record
          : { ...record, revokedAt: new Date().toISOString() }
        return updated
      })
      if (!updated) return { revoked: false }
      await this.writeAll(next)
      return { revoked: true, share: toPublicShare(updated) }
    })
  }

  async redeemShareToken(token: string): Promise<RedeemShareResult> {
    if (!SHARE_TOKEN_PATTERN.test(token)) return { status: 'not-found' }
    const candidateHash = sha256Hex(token)
    const all = await this.readAll()
    let matched: ShareRecordStored | undefined
    for (const record of all) {
      if (timingSafeHexEqual(record.tokenHash, candidateHash)) {
        matched = record
      }
    }
    if (!matched) return { status: 'not-found' }
    if (matched.revokedAt !== null) return { status: 'revoked' }
    if (isShareExpired(matched)) return { status: 'expired' }
    return { status: 'ok', share: toPublicShare(matched) }
  }

  async getActiveShareById(shareId: string): Promise<ShareRecordPublic | undefined> {
    if (!SHARE_ID_PATTERN.test(shareId)) return undefined
    const all = await this.readAll()
    const matched = all.find(record => record.shareId === shareId)
    if (!matched || !isShareActive(matched)) return undefined
    return toPublicShare(matched)
  }
}
