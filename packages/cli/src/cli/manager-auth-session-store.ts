import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const AUTH_GRANT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
export const AUTH_GRANT_LIFETIME_MS = AUTH_GRANT_MAX_AGE_SECONDS * 1000

export interface PersistedAuthGrantRecord {
  readonly tokenHash: string
  readonly accountId: string
  readonly providerId?: string
  readonly subject?: string
  readonly createdAt: string
  readonly expiresAt: number
}

export interface PersistedAuthKeyringRecord {
  readonly keyringIdHash: string
  readonly tokenHashes: readonly string[]
  readonly expiresAt: number
}

interface AuthSessionStoreDocument {
  readonly version: 1
  readonly grants: readonly PersistedAuthGrantRecord[]
  readonly keyrings: readonly PersistedAuthKeyringRecord[]
}

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u

export function hashAuthToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function isValidGrantRecord(value: unknown): value is PersistedAuthGrantRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.tokenHash === 'string' && SHA256_HEX_PATTERN.test(rec.tokenHash)
    && typeof rec.accountId === 'string' && rec.accountId.length > 0
    && (rec.providerId === undefined || typeof rec.providerId === 'string')
    && (rec.subject === undefined || typeof rec.subject === 'string')
    && typeof rec.createdAt === 'string'
    && typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt)
}

function isValidKeyringRecord(value: unknown): value is PersistedAuthKeyringRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.keyringIdHash === 'string' && SHA256_HEX_PATTERN.test(rec.keyringIdHash)
    && Array.isArray(rec.tokenHashes)
    && rec.tokenHashes.every(h => typeof h === 'string' && SHA256_HEX_PATTERN.test(h))
    && typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt)
}

/** Atomic 0600 JSON store for hashed persistent Web Manager login grants (`<CORDISX_HOME>/auth-sessions.json`). */
export class ManagerAuthSessionStore {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, 'auth-sessions.json')
  }

  loadSync(now = Date.now()): {
    readonly grants: readonly PersistedAuthGrantRecord[]
    readonly keyrings: readonly PersistedAuthKeyringRecord[]
  } {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { grants: [], keyrings: [] }
      }
      const doc = parsed as Partial<AuthSessionStoreDocument>
      if (doc.version !== 1) return { grants: [], keyrings: [] }
      const grants = Array.isArray(doc.grants)
        ? doc.grants.filter(isValidGrantRecord).filter(g => g.expiresAt > now)
        : []
      const validHashes = new Set(grants.map(g => g.tokenHash))
      const keyrings = Array.isArray(doc.keyrings)
        ? doc.keyrings
          .filter(isValidKeyringRecord)
          .filter(k => k.expiresAt > now)
          .map(k => ({
            ...k,
            tokenHashes: k.tokenHashes.filter(h => validHashes.has(h)),
          }))
          .filter(k => k.tokenHashes.length > 0)
        : []
      return { grants, keyrings }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { grants: [], keyrings: [] }
      }
      return { grants: [], keyrings: [] }
    }
  }

  save(input: {
    readonly grants: readonly PersistedAuthGrantRecord[]
    readonly keyrings: readonly PersistedAuthKeyringRecord[]
  }): Promise<void> {
    const next = this.writeQueue.then(
      () => this.writeAll(input),
      () => this.writeAll(input),
    )
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async writeAll(input: {
    readonly grants: readonly PersistedAuthGrantRecord[]
    readonly keyrings: readonly PersistedAuthKeyringRecord[]
  }): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const payload: AuthSessionStoreDocument = {
      version: 1,
      grants: input.grants,
      keyrings: input.keyrings,
    }
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, this.filePath)
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined)
      throw error
    }
  }
}
