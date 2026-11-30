import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { PluginManagementOperation, PluginManagementResult } from '../management/contracts.js'
import type { PluginManagementService } from '../management/service.js'

const ownerOperation = new AsyncLocalStorage<boolean>()

/** Only a detached service-owned operation may retire its originating Web cohort. */
export function isServiceOwnedPluginOperation(): boolean {
  return ownerOperation.getStore() === true
}

const idPattern = /^plugin-operation-[a-f0-9-]{36}$/u
const tokenPattern = /^management-execution-[a-f0-9-]{36}$/u
type StoredOperation = PluginManagementOperation & {
  readonly generation: string
  readonly fingerprint: string
}

/**
 * The owner records intent before scheduling an already planned switch. No
 * execution token or user data is persisted. Unfinished records from another
 * owner generation are never replayed and are reported as interrupted.
 */
export class ServicePluginOperations {
  private readonly directory: string
  private readonly scope = new AsyncResource('cordisx-service-plugin-operations')
  private readonly volatile = new Map<string, StoredOperation>()
  private readonly submissions = new Map<string, Promise<PluginManagementOperation>>()
  private readonly reviews = new Map<
    string,
    Extract<PluginManagementResult, { readonly status: 'permission-review-required' }>
  >()
  private readonly reviewSubmissions = new Set<string>()
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  constructor(
    private readonly input: {
      readonly homeDir: string
      readonly profileId: string
      readonly generation: string
      readonly service: PluginManagementService
    },
  ) {
    this.directory = path.join(input.homeDir, 'state', 'profiles', input.profileId, 'plugin-operations')
  }

  private file(operationId: string): string {
    if (!idPattern.test(operationId)) throw new Error('invalid plugin operation id')
    return path.join(this.directory, `${operationId}.json`)
  }

  private async load(operationId: string): Promise<StoredOperation | undefined> {
    const file = this.file(operationId)
    const memory = this.volatile.get(operationId)
    if (memory) return memory
    try {
      const value = JSON.parse(await readFile(file, 'utf8')) as StoredOperation
      if (
        value.operationId !== operationId || !/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(value.pluginId)
        || !['enable', 'disable'].includes(value.action) || !['web', 'cli'].includes(value.source)
        || !['accepted', 'running', 'applied', 'conflict', 'rejected', 'permission-review-required', 'unknown']
          .includes(value.status)
        || typeof value.generation !== 'string' || !/^[a-f0-9]{64}$/u.test(value.fingerprint)
      ) throw new Error('invalid plugin operation record')
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async save(record: StoredOperation): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const temporary = path.join(this.directory, `.operation-${randomBytes(12).toString('hex')}.tmp`)
    await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, this.file(record.operationId))
  }

  private async project(record: StoredOperation): Promise<PluginManagementOperation> {
    const { generation, fingerprint: _fingerprint, ...operation } = record
    const status = generation !== this.input.generation
        && ['accepted', 'running', 'permission-review-required'].includes(operation.status)
      ? 'interrupted' as const
      : operation.status
    const snapshot = await this.input.service.query().catch(() => undefined)
    const plugin = snapshot?.plugins.find(item => item.id === operation.pluginId)
    return {
      ...operation,
      status,
      ...(snapshot && plugin
        ? {
          current: { enabled: plugin.enabled, status: plugin.status, activationRevision: snapshot.activationRevision },
        }
        : {}),
    }
  }

  async query(operationId: string): Promise<PluginManagementOperation | undefined> {
    const record = await this.load(operationId)
    return record === undefined ? undefined : await this.project(record)
  }

  async queryReview(operationId: string) {
    const record = await this.load(operationId)
    if (record?.generation !== this.input.generation || record.status !== 'permission-review-required') return undefined
    const review = this.reviews.get(operationId)
    return review === undefined ? undefined : structuredClone(review)
  }

  /** Resume only the exact owner-held review after the Web choice was authenticated. */
  async resumeReview(
    operationId: string,
    apply: () => Promise<'applied' | 'rejected' | 'conflict'>,
  ): Promise<PluginManagementOperation> {
    if (this.closed || this.reviewSubmissions.has(operationId)) throw new Error('plugin review is unavailable')
    this.reviewSubmissions.add(operationId)
    try {
      const record = await this.load(operationId)
      if (
        record?.generation !== this.input.generation || record.status !== 'permission-review-required'
        || !this.reviews.has(operationId)
      ) throw new Error('plugin review is unavailable')
      const accepted = { ...record, status: 'accepted' as const }
      await this.save(accepted)
      this.reviews.delete(operationId)
      this.scope.runInAsyncScope(() => {
        this.tail = this.tail.then(async () => {
          if (this.closed) return
          const running = { ...accepted, status: 'running' as const }
          try {
            await this.save(running)
          } catch {
            this.volatile.set(operationId, { ...accepted, status: 'unknown' })
            return
          }
          let status: 'applied' | 'rejected' | 'conflict' | 'unknown'
          try {
            status = await ownerOperation.run(true, apply)
          } catch {
            status = 'unknown'
          }
          try {
            await this.save({ ...accepted, status })
          } catch {
            this.volatile.set(operationId, { ...accepted, status: 'unknown' })
          }
        }).catch(() => {})
      })
      return await this.project(accepted)
    } finally {
      this.reviewSubmissions.delete(operationId)
    }
  }

  async submit(
    request: { readonly operationId: string; readonly executionToken: string; readonly expectedRevision: number },
    source: 'web' | 'cli',
  ): Promise<PluginManagementOperation> {
    if (
      this.closed || !idPattern.test(request.operationId) || !tokenPattern.test(request.executionToken)
      || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0
    ) throw new Error('invalid plugin operation')
    const fingerprint = createHash('sha256')
      .update(`${request.executionToken}\n${request.expectedRevision}\n${source}`).digest('hex')
    const pending = this.submissions.get(request.operationId)
    if (pending) {
      await pending
      const existing = await this.load(request.operationId)
      if (!existing || existing.fingerprint !== fingerprint) throw new Error('plugin operation id is already in use')
      return await this.project(existing)
    }
    const work = (async () => {
      const existing = await this.load(request.operationId)
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error('plugin operation id is already in use')
        return await this.project(existing)
      }
      const plan = this.input.service.inspectExecutionPlan?.(request.executionToken)
      const snapshot = await this.input.service.query()
      if (
        !plan || (plan.request.kind !== 'plugin-enable' && plan.request.kind !== 'plugin-disable')
        || snapshot.revision !== request.expectedRevision || snapshot.activationRevision !== plan.activationRevision
      ) throw new Error('plugin operation plan is unavailable or stale')
      const record: StoredOperation = {
        operationId: request.operationId,
        pluginId: plan.request.pluginId,
        action: plan.request.kind === 'plugin-enable' ? 'enable' : 'disable',
        source,
        status: 'accepted',
        generation: this.input.generation,
        fingerprint,
      }
      await this.save(record)
      // The resource was created by the owner, not inside the caller's async
      // context. The worker must not inherit a Web or native write lifetime.
      this.scope.runInAsyncScope(() => {
        this.tail = this.tail.then(async () => {
          if (this.closed) return
          await ownerOperation.run(true, async () => await this.execute(record, request))
        }).catch(() => {})
      })
      return await this.project(record)
    })()
    this.submissions.set(request.operationId, work)
    try {
      return await work
    } finally {
      this.submissions.delete(request.operationId)
    }
  }

  private async execute(
    record: StoredOperation,
    request: { readonly executionToken: string; readonly expectedRevision: number },
  ): Promise<void> {
    const running = { ...record, status: 'running' as const }
    try {
      await this.save(running)
    } catch {
      this.volatile.set(record.operationId, { ...record, status: 'unknown' })
      return
    }
    let finished: StoredOperation
    try {
      const result = await this.input.service.execute({
        kind: 'plugin-execute-plan',
        executionToken: request.executionToken,
      }, request.expectedRevision)
      if (result.status === 'applied' && !result.pendingActivation) {
        finished = { ...record, status: 'applied' }
      } else if (result.status === 'permission-review-required') {
        if (this.reviews.size >= 32) this.reviews.delete(this.reviews.keys().next().value!)
        this.reviews.set(record.operationId, structuredClone(result))
        finished = { ...record, status: 'permission-review-required' }
      } else if (result.status === 'rejected' || result.status === 'conflict') {
        finished = {
          ...record,
          status: result.status,
          error: {
            code: /^[a-z0-9-]{1,80}$/u.test(result.error.code) ? result.error.code : 'operation-unavailable',
            message: 'The plugin operation could not be completed. Check the current state.',
          },
        }
      } else {
        finished = { ...record, status: 'unknown' }
      }
    } catch {
      finished = { ...record, status: 'unknown' }
    }
    try {
      await this.save(finished)
    } catch {
      this.volatile.set(record.operationId, { ...record, status: 'unknown' })
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled([...this.submissions.values()])
    await this.tail
    this.scope.emitDestroy()
  }
}
