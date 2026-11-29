import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export interface StoredManagerResume {
  readonly id: string
  readonly verifier: string
  readonly expiresAt: number
}

interface RecoveryState {
  readonly version: 1
  readonly scope: string
  readonly port?: number
  readonly grants: readonly StoredManagerResume[]
}

/** The caller holds the profile owner lock. Cookie secrets and session tokens never enter this file. */
export class ManagerRecoveryStore {
  private readonly file: string
  private state: RecoveryState

  constructor(directory: string, appId: string, publicOrigin?: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    this.file = path.join(directory, 'web-recovery.json')
    const scope = JSON.stringify({ appId, publicOrigin: publicOrigin ?? null })
    let value: unknown
    try {
      const stat = lstatSync(this.file)
      if (!stat.isFile() || stat.size > 65_536) throw new Error('MANAGER_RECOVERY_INVALID')
      value = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('MANAGER_RECOVERY_INVALID', { cause: error })
      }
    }
    if (value === undefined) {
      this.state = { version: 1, scope, grants: [] }
      return
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MANAGER_RECOVERY_INVALID')
    const item = value as Record<string, unknown>
    if (
      item.version !== 1 || typeof item.scope !== 'string' || item.scope.length > 4096
      || item.port !== undefined
        && (!Number.isInteger(item.port) || Number(item.port) < 1 || Number(item.port) > 65_535)
      || !Array.isArray(item.grants) || item.grants.length > 64
      || item.grants.some(grant =>
        !grant || typeof grant !== 'object' || Array.isArray(grant)
        || Object.keys(grant).length !== 3 || !/^[a-f0-9]{64}$/u.test(grant.id)
        || !/^[a-f0-9]{64}$/u.test(grant.verifier) || !Number.isSafeInteger(grant.expiresAt)
      )
      || new Set(item.grants.map(grant => grant.id)).size !== item.grants.length
    ) throw new Error('MANAGER_RECOVERY_INVALID')
    this.state = item.scope === scope
      ? { version: 1, scope, ...(item.port === undefined ? {} : { port: item.port as number }), grants: item.grants }
      : { version: 1, scope, grants: [] }
    if (item.scope !== scope) this.save(this.state)
  }

  get port(): number | undefined {
    return this.state.port
  }

  grants(): readonly StoredManagerResume[] {
    return this.state.grants.map(grant => ({ ...grant }))
  }

  setPort(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('MANAGER_RECOVERY_INVALID')
    this.save({ ...this.state, port })
  }

  replace(grants: readonly StoredManagerResume[]): void {
    if (grants.length > 64) throw new Error('MANAGER_RECOVERY_INVALID')
    this.save({ ...this.state, grants: grants.map(grant => ({ ...grant })) })
  }

  private save(state: RecoveryState): void {
    const temporary = `${this.file}.${randomBytes(12).toString('hex')}.tmp`
    let descriptor: number | undefined
    let created = false
    try {
      descriptor = openSync(temporary, 'wx', 0o600)
      created = true
      writeFileSync(descriptor, `${JSON.stringify(state)}\n`)
      fsyncSync(descriptor)
      closeSync(descriptor)
      descriptor = undefined
      renameSync(temporary, this.file)
      created = false
      this.state = state
    } finally {
      if (descriptor !== undefined) closeSync(descriptor)
      if (created) {
        try {
          unlinkSync(temporary)
        } catch { /* retain the original write failure */ }
      }
    }
  }
}
