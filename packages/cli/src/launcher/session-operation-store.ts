import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { processIdentityStatus, processStartIdentity } from '../cli/supervisor-state.js'
import { acquireKernelOperationLock, KernelOperationBusyError } from './kernel-operation-lock.js'

type Result = Readonly<Record<string, unknown>>
type Phase = 'prepared' | 'dispatching' | 'accepted' | 'rejected' | 'unknown'
type Entry = {
  schema: 'cordisx.session-operation/v1'
  fingerprint: string
  keyId: string
  phase: Phase
  ownerPid: number
  ownerStart?: string
  updatedAt: number
  targetId?: string
}
const retentionMs = 30 * 24 * 60 * 60 * 1_000
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function sessionOperationStorage(
  scope: { homeDir: string; profileId: string; appId?: string } | undefined,
  namespace: string,
) {
  return scope
    ? {
      root: path.join(
        scope.homeDir,
        'apps',
        scope.appId ?? 'codex',
        'profiles',
        scope.profileId,
        'session-operation-ledger',
      ),
      namespace,
    }
    : undefined
}

/** Private per-profile operation outcomes. Message bodies and attachment bytes are never retained. */
export class SessionOperationStore {
  private static readonly maintenance = new Set<Promise<void>>()
  /** Wait for already scheduled maintenance before disposing a test or profile directory. */
  static async waitForMaintenance() {
    await Promise.all([...this.maintenance])
  }
  private readonly directory: string
  private secret: Promise<Buffer> | undefined
  private ownerStart: Promise<string | undefined> | undefined
  private pruneAfter = 0
  private cursor = 0
  constructor(
    root: string,
    namespace: string,
    private readonly hooks?: {
      afterPrepared?: () => Promise<void>
      beforeDispatch?: () => Promise<void>
      afterDispatchRecord?: () => Promise<void>
    },
  ) {
    if (!/^[A-Za-z0-9._-]{1,64}$/u.test(namespace)) throw new Error('INVALID_OPERATION_NAMESPACE')
    this.directory = path.join(root, namespace)
  }
  private async prepareDirectory() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const info = await lstat(this.directory)
    if (
      !info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
      || typeof process.getuid === 'function' && info.uid !== process.getuid()
    ) throw new Error('INVALID_OPERATION_STORE')
  }
  private async locked<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const until = Date.now() + 5_000
    let release: (() => Promise<void>) | undefined
    while (!release) {
      try {
        release = await acquireKernelOperationLock(path.join(this.directory, `${name}.lock`))
      } catch (error) {
        if (!(error instanceof KernelOperationBusyError) || Date.now() >= until) throw error
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    try {
      return await fn()
    } finally {
      await release()
    }
  }
  private async syncDirectory() {
    const handle = await open(this.directory, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
  private async atomic(file: string, value: string | Buffer) {
    const temporary = path.join(this.directory, `.pending-${process.pid}-${randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(value)
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(temporary, file)
      await this.syncDirectory()
    } finally {
      await rm(temporary, { force: true })
    }
  }
  private async key(): Promise<Buffer> {
    return await (this.secret ??= this.locked('key', async () => {
      const file = path.join(this.directory, 'fingerprint.key')
      try {
        const info = await lstat(file)
        if (
          !info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
          || typeof process.getuid === 'function' && info.uid !== process.getuid()
        ) throw new Error('INVALID_OPERATION_KEY')
        const key = await readFile(file)
        if (key.length !== 32) throw new Error('INVALID_OPERATION_KEY')
        return key
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const key = randomBytes(32)
      await this.atomic(file, key)
      return key
    }).catch(error => {
      this.secret = undefined
      throw error
    }))
  }
  private async read(file: string): Promise<Entry | undefined | null> {
    try {
      const info = await lstat(file)
      if (
        !info.isFile() || info.isSymbolicLink() || info.size > 8_192 || (info.mode & 0o077) !== 0
        || typeof process.getuid === 'function' && info.uid !== process.getuid()
      ) return null
      const entry = JSON.parse(await readFile(file, 'utf8')) as Entry
      if (
        entry.schema !== 'cordisx.session-operation/v1' || !/^[a-f0-9]{64}$/u.test(entry.fingerprint)
        || !/^[a-f0-9]{64}$/u.test(entry.keyId)
        || !['prepared', 'dispatching', 'accepted', 'rejected', 'unknown'].includes(entry.phase)
        || !Number.isSafeInteger(entry.ownerPid) || entry.ownerPid < 1 || !Number.isFinite(entry.updatedAt)
        || entry.ownerStart !== undefined && typeof entry.ownerStart !== 'string'
        || entry.targetId !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/u.test(entry.targetId)
      ) return null
      return entry
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null
    }
  }
  private async ownerStatus(entry: Entry): Promise<'alive' | 'dead' | 'unknown'> {
    if (entry.ownerStart !== undefined) return await processIdentityStatus(entry.ownerPid, entry.ownerStart)
    try {
      process.kill(entry.ownerPid, 0)
      return 'unknown'
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'
    }
  }
  private summary(entry: Entry): Result {
    if (entry.phase === 'rejected') return { status: 'rejected', reason: 'operation-rejected', repeated: true }
    if (entry.phase === 'accepted') {
      return {
        status: 'reconciliation-required',
        reason: 'completed-result-not-retained',
        repeated: true,
        ...(entry.targetId ? { sessionId: entry.targetId } : {}),
      }
    }
    return { status: 'reconciliation-required', reason: 'operation-outcome-unknown', repeated: true }
  }
  async once(
    kind: string,
    args: Record<string, unknown>,
    source: string,
    effect: (markDispatch: () => Promise<void>) => Promise<Result>,
    deferDispatch = false,
  ): Promise<Result> {
    let invoked = false
    try {
      return await this.run(kind, args, source, async markDispatch => {
        invoked = true
        return await effect(markDispatch)
      }, deferDispatch)
    } catch {
      // A malformed effect result or an unexpected post-dispatch failure must
      // not be reported as a proven pre-dispatch refusal.
      if (invoked) return { status: 'reconciliation-required', reason: 'operation-outcome-unknown' }
      return { status: 'unavailable', reason: 'operation-storage-unavailable', dispatch: 'not-dispatched' }
    }
  }
  private async run(
    kind: string,
    args: Record<string, unknown>,
    source: string,
    effect: (markDispatch: () => Promise<void>) => Promise<Result>,
    deferDispatch: boolean,
  ): Promise<Result> {
    await this.prepareDirectory()
    const key = await this.key(), keyId = digest(key.toString('hex'))
    const operationKey = digest(JSON.stringify([source, args.operationId]))
    const fingerprint = createHmac('sha256', key).update(JSON.stringify({ kind, args, source })).digest('hex')
    const file = path.join(this.directory, `${operationKey}.json`), shard = `shard-${operationKey.slice(0, 2)}`
    const ownerStart = await (this.ownerStart ??= processStartIdentity(process.pid))
    const claim = await this.locked(shard, async (): Promise<{ entry?: Entry; result?: Result }> => {
      const prior = await this.read(file)
      if (prior === null) {
        return { result: { status: 'reconciliation-required', reason: 'operation-record-unavailable' } }
      }
      if (prior) {
        if (prior.keyId !== keyId) {
          return { result: { status: 'reconciliation-required', reason: 'operation-key-changed' } }
        }
        if (prior.fingerprint !== fingerprint) {
          return { result: { status: 'rejected', reason: 'operation-id-conflict' } }
        }
        if (prior.phase === 'prepared' || prior.phase === 'dispatching') {
          const status = await this.ownerStatus(prior)
          if (status !== 'dead') return { result: { status: 'unavailable', reason: 'operation-in-progress' } }
          if (prior.phase === 'dispatching') {
            await this.atomic(file, JSON.stringify({ ...prior, phase: 'unknown', updatedAt: Date.now() }))
            return { result: this.summary({ ...prior, phase: 'unknown' }) }
          }
        } else return { result: this.summary(prior) }
      }
      const entry: Entry = {
        schema: 'cordisx.session-operation/v1',
        fingerprint,
        keyId,
        phase: 'prepared',
        ownerPid: process.pid,
        ...(ownerStart === undefined ? {} : { ownerStart }),
        updatedAt: Date.now(),
      }
      await this.atomic(file, JSON.stringify(entry))
      return { entry }
    })
    if (claim.result) return claim.result
    const entry = claim.entry!
    const removeOwnClaim = async () => {
      await this.locked(shard, async () => {
        const current = await this.read(file)
        if (
          current && current.fingerprint === entry.fingerprint && current.keyId === entry.keyId
          && current.ownerPid === entry.ownerPid && current.ownerStart === entry.ownerStart
          && (current.phase === 'prepared' || current.phase === 'dispatching')
        ) {
          await rm(file, { force: true })
          await this.syncDirectory()
        }
      })
    }
    let dispatchMarked = false
    const markDispatch = async () => {
      if (dispatchMarked) throw new Error('OPERATION_ALREADY_DISPATCHING')
      await this.hooks?.beforeDispatch?.()
      await this.locked(shard, async () => {
        const current = await this.read(file)
        if (
          !current || current.phase !== 'prepared' || current.fingerprint !== entry.fingerprint
          || current.keyId !== entry.keyId || current.ownerPid !== entry.ownerPid
          || current.ownerStart !== entry.ownerStart
        ) throw new Error('OPERATION_CLAIM_CHANGED')
        await this.atomic(file, JSON.stringify({ ...entry, phase: 'dispatching', updatedAt: Date.now() }))
      })
      dispatchMarked = true
      await this.hooks?.afterDispatchRecord?.()
    }
    try {
      await this.hooks?.afterPrepared?.()
      if (!deferDispatch) await markDispatch()
    } catch (error) {
      // The effect has not run. Revoke only this process's own claim.
      await removeOwnClaim().catch(() => undefined)
      throw error
    }
    let result: Result
    try {
      result = await effect(markDispatch)
    } catch {
      if (deferDispatch && !dispatchMarked) {
        await removeOwnClaim().catch(() => undefined)
        return { status: 'unavailable', reason: 'operation-storage-unavailable', dispatch: 'not-dispatched' }
      }
      await this.locked(shard, async () =>
        await this.atomic(
          file,
          JSON.stringify({
            ...entry,
            phase: 'unknown',
            updatedAt: Date.now(),
          }),
        )).catch(() => undefined)
      return { status: 'reconciliation-required', reason: 'operation-outcome-unknown' }
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      await this.locked(
        shard,
        async () => await this.atomic(file, JSON.stringify({ ...entry, phase: 'unknown', updatedAt: Date.now() })),
      ).catch(() => undefined)
      return { status: 'reconciliation-required', reason: 'operation-outcome-unknown' }
    }
    // Only an explicit, trusted not-dispatched result can be revoked for retry.
    if (
      (kind === 'send' || kind === 'fresh-send' || kind === 'turn-control'
        || kind === 'create' && args.kind === 'native')
      && (result.status === 'rejected' || result.status === 'unavailable')
      && result.dispatch === 'not-dispatched'
    ) {
      try {
        await this.locked(shard, async () => {
          await rm(file, { force: true })
          await this.syncDirectory()
        })
        return result
      } catch {
        // If revocation cannot be persisted, retain the claim conservatively.
        return { status: 'unavailable', reason: 'operation-storage-unavailable' }
      }
    }
    if (deferDispatch && !dispatchMarked) {
      await this.locked(
        shard,
        async () => await this.atomic(file, JSON.stringify({ ...entry, phase: 'unknown', updatedAt: Date.now() })),
      )
        .catch(() => undefined)
      return { status: 'reconciliation-required', reason: 'operation-outcome-unknown' }
    }
    const status = result.status === 'rejected'
      ? 'rejected'
      : ['accepted', 'started', 'submitted', 'interrupted', 'already-completed', 'observed'].includes(
          String(result.status),
        )
      ? 'accepted'
      : 'unknown'
    const target = result.sessionId ?? object(object(result.value).thread).id
    const targetId = typeof target === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(target) ? target : undefined
    try {
      await this.locked(shard, async () =>
        await this.atomic(
          file,
          JSON.stringify({
            ...entry,
            phase: status,
            updatedAt: Date.now(),
            ...(targetId ? { targetId } : {}),
          }),
        ))
    } catch {
      return { status: 'reconciliation-required', reason: 'operation-outcome-persistence-failed' }
    }
    if (Date.now() >= this.pruneAfter) {
      this.pruneAfter = Date.now() + 10 * 60_000
      const maintenance = this.prune().catch(() => undefined)
      SessionOperationStore.maintenance.add(maintenance)
      void maintenance.finally(() => SessionOperationStore.maintenance.delete(maintenance))
    }
    return result
  }
  async prune(now = Date.now()) {
    await this.prepareDirectory()
    const currentKeyId = digest((await this.key()).toString('hex'))
    const files = (await readdir(this.directory)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).sort()
    if (!files.length) {
      this.cursor = 0
      return
    }
    const count = Math.min(files.length, 256), start = this.cursor % files.length
    for (let index = 0; index < count; index++) {
      const name = files[(start + index) % files.length]!, file = path.join(this.directory, name)
      await this.locked(`shard-${name.slice(0, 2)}`, async () => {
        const entry = await this.read(file)
        // A replaced key makes old fingerprints unverifiable, including
        // apparently terminal records. Preserve their recovery evidence.
        if (entry && entry.keyId !== currentKeyId) return
        if (
          entry && (entry.phase === 'accepted' || entry.phase === 'rejected') && now - entry.updatedAt > retentionMs
        ) {
          await rm(file, { force: true })
        } else if (
          entry?.phase === 'prepared' && now - entry.updatedAt > retentionMs
          && await this.ownerStatus(entry) === 'dead'
        ) {
          await rm(file, { force: true })
        }
      })
    }
    this.cursor = (start + count) % Math.max(1, files.length)
  }
}
