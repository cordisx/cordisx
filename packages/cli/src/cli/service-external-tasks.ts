import { randomUUID } from 'node:crypto'
import type {
  CordisXChannelTaskProjection,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlInput,
  CordisXTaskControlOutcome,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
  CordisXTurnSubmitInput,
} from '../contracts.js'
import type { CordisXPlatformMutationFence } from '../renderer/platform/platform-service.js'
import { isChannelExternalSession } from '../launcher/channel-external-records.js'
import { failure } from '../providers/fleet-results.js'

export interface ServiceExternalTasks {
  externalTaskSummaries(): readonly CordisXSessionSummary[]
  externalTaskRead(ref: CordisXPlatformSessionRef):
    | CordisXSessionProjection
    | undefined
    | Promise<
      CordisXSessionProjection | undefined
    >
  externalTaskSubmit?(
    input: CordisXTurnSubmitInput,
    fence: CordisXPlatformMutationFence,
  ): Promise<CordisXPlatformResult<CordisXTurnStart>>
  externalTaskControl?(
    input: CordisXTurnControlInput,
    fence: CordisXPlatformMutationFence,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
  externalTaskContinue?(
    input: CordisXTaskControlInput,
    fence: CordisXPlatformMutationFence,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>>
  coordinatorTaskProjections?(): ReadonlyMap<string, CordisXChannelTaskProjection>
  markTaskArchived?(ref: CordisXPlatformSessionRef): Promise<void>
}

interface Cursor {
  readonly fingerprint: string
  readonly owner: ServiceExternalTasks | undefined
  readonly query: Omit<CordisXTasksListInput, 'cursor'>
  readonly snapshotId: string
  readonly baseProviders: readonly string[]
  readonly external: readonly CordisXSessionSummary[]
  readonly expiresAt: number
  externalOffset: number
  baseCursor: string | undefined
  baseBuffer: CordisXSessionSummary[]
  baseDone: boolean
}

function compare(left: CordisXSessionSummary, right: CordisXSessionSummary): number {
  return (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '')
    || `${left.ref.providerId}\0${left.ref.remoteSessionId}`.localeCompare(
      `${right.ref.providerId}\0${right.ref.remoteSessionId}`,
    )
}

function fingerprint(input: CordisXTasksListInput): string {
  return JSON.stringify({
    providers: [...input.providerIds ?? []].sort(),
    cwd: input.cwd ?? null,
    searchTerm: input.searchTerm ?? null,
    limit: input.limit ?? 100,
  })
}

/** Combines the existing Fleet cursor with the current owner's Channel runtime snapshot. */
export class ServiceExternalTaskPages {
  private readonly cursors = new Map<string, Cursor>()
  constructor(
    private readonly input: {
      readonly owner: () => ServiceExternalTasks | undefined
      readonly baseProviders: () => Promise<readonly string[]>
      readonly listBase: (input: CordisXTasksListInput) => Promise<CordisXPlatformResult<CordisXSessionPage>>
      readonly now?: () => number
    },
  ) {}

  async list(input: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>> {
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500)) {
      return failure('invalid-request', 'Task page limit is invalid')
    }
    const now = (this.input.now ?? Date.now)()
    for (const [id, cursor] of this.cursors) if (cursor.expiresAt <= now) this.cursors.delete(id)
    const owner = this.input.owner()
    let cursor: Cursor
    if (input.cursor !== undefined) {
      const previous = this.cursors.get(input.cursor)
      this.cursors.delete(input.cursor)
      if (!previous || previous.fingerprint !== fingerprint(input) || previous.owner !== owner) {
        return failure('invalid-request', 'Task cursor is invalid, expired, or belongs to another query')
      }
      cursor = previous
    } else {
      const baseProviders = [...new Set(await this.input.baseProviders())].sort()
      if (owner !== this.input.owner()) return failure('adapter-unavailable', 'Task owner changed')
      const external = owner?.externalTaskSummaries() ?? []
      const available = [...new Set([...baseProviders, ...external.map(item => item.ref.providerId)])].sort()
      const selected = input.providerIds?.length ? [...input.providerIds].sort() : available
      if (selected.some(providerId => !available.includes(providerId))) {
        return failure('invalid-provider', 'The requested task provider is unavailable')
      }
      const search = input.searchTerm?.toLocaleLowerCase()
      const filtered = external.filter(item =>
        selected.includes(item.ref.providerId) && (input.cwd === undefined || item.cwd === input.cwd)
        && (search === undefined
          || [item.title, item.cwd, item.model.modelId].some(value => value?.toLocaleLowerCase().includes(search)))
      ).sort(compare)
      const selectedBase = baseProviders.filter(id => selected.includes(id))
      cursor = {
        fingerprint: fingerprint(input),
        owner,
        query: {
          providerIds: selected,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.searchTerm === undefined ? {} : { searchTerm: input.searchTerm }),
          limit: input.limit ?? 100,
        },
        snapshotId: randomUUID(),
        baseProviders: selectedBase,
        external: filtered,
        externalOffset: 0,
        baseCursor: undefined,
        baseBuffer: [],
        baseDone: selectedBase.length === 0,
        expiresAt: now + 10 * 60_000,
      }
    }
    const sessions: CordisXSessionSummary[] = []
    while (sessions.length < (cursor.query.limit ?? 100)) {
      if (!cursor.baseDone && cursor.baseBuffer.length === 0) {
        const page = await this.input.listBase({
          ...cursor.query,
          providerIds: cursor.baseProviders,
          ...(cursor.baseCursor === undefined ? {} : { cursor: cursor.baseCursor }),
        })
        if (!page.ok) return page
        if (owner !== this.input.owner()) return failure('adapter-unavailable', 'Task owner changed')
        cursor.baseBuffer.push(...page.value.sessions)
        cursor.baseCursor = page.value.nextCursor
        cursor.baseDone = cursor.baseCursor === undefined
        if (cursor.baseBuffer.length === 0 && !cursor.baseDone) {
          return failure('adapter-failure', 'The task provider returned an empty continuation')
        }
      }
      const base = cursor.baseBuffer[0], external = cursor.external[cursor.externalOffset]
      if (!base && !external) break
      if (base && (!external || compare(base, external) <= 0)) sessions.push(cursor.baseBuffer.shift()!)
      else {
        sessions.push(external!)
        cursor.externalOffset++
      }
    }
    if (owner !== this.input.owner()) return failure('adapter-unavailable', 'Task owner changed')
    let nextCursor: string | undefined
    if (cursor.baseBuffer.length || !cursor.baseDone || cursor.externalOffset < cursor.external.length) {
      nextCursor = randomUUID()
      this.cursors.set(nextCursor, { ...cursor, expiresAt: (this.input.now ?? Date.now)() + 10 * 60_000 })
      if (this.cursors.size > 16) this.cursors.delete(this.cursors.keys().next().value as string)
    }
    return {
      ok: true,
      value: {
        contract: 'cordisx.platform-session-page/v1',
        schemaVersion: 1,
        query: cursor.query,
        snapshotId: cursor.snapshotId,
        ...(nextCursor === undefined ? {} : { nextCursor }),
        sessions,
      },
    }
  }

  async read(ref: CordisXPlatformSessionRef): Promise<CordisXPlatformResult<CordisXSessionProjection> | undefined> {
    if (!isChannelExternalSession(ref.remoteSessionId)) return undefined
    const owner = this.input.owner()
    const task = await owner?.externalTaskRead(ref)
    if (owner !== this.input.owner()) return failure('adapter-unavailable', 'Task owner changed')
    return task ? { ok: true, value: task } : failure('task-not-found', 'The Channel task is unavailable')
  }

  close(): void {
    this.cursors.clear()
  }
}
