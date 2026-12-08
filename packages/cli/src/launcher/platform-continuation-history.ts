import { createHash } from 'node:crypto'
import type { CordisXSessionProjection } from '../platform-contracts.js'
import {
  canonicalContinuationCategories,
  canonicalContinuationOmissions,
  type CordisXContinuationHistoryCategoryV1,
  type CordisXPlatformContinuationModelRefV1,
  type CordisXPlatformContinuationOmissionV1,
  type CordisXPlatformContinuationSessionRefV1,
} from '../platform-continuation.js'
import { projectLogicalHistory } from './logical-continuation-history.js'
import {
  LogicalContinuationReader,
  type LogicalHistoryAuthority,
  type LogicalHistoryCaller,
  type LogicalHistoryRelation,
  type LogicalSessionRef,
} from './logical-continuation-reader.js'
import { platformContinuationSessionKey, type PlatformContinuationStore } from './platform-continuation-store.js'

const MAX_ITEMS_PER_NATIVE_PAGE = 32
const PLATFORM_HISTORY_HOST_ID = 'cordisx-platform'
const PLATFORM_HISTORY_APP_ID = 'platform-continuation'
const PLATFORM_HISTORY_PROFILE_ID = 'default'

export interface PlatformContinuationNativeTurn {
  readonly id?: string
  readonly status?: string
  readonly items: readonly unknown[]
}

export interface PlatformContinuationHistorySummary {
  readonly categories:
    | readonly [
      CordisXContinuationHistoryCategoryV1,
      ...CordisXContinuationHistoryCategoryV1[],
    ]
    | undefined
  readonly omitted: readonly CordisXPlatformContinuationOmissionV1[]
  readonly items: readonly unknown[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Converts a Platform session projection (such as AGY ACP readSession output) into the native
 * item shape accepted by `projectLogicalHistory`, without inventing unsupported categories.
 */
export function projectionToNativeTurns(
  projection: CordisXSessionProjection,
): {
  readonly turns: readonly PlatformContinuationNativeTurn[]
  readonly extraOmissions: readonly CordisXPlatformContinuationOmissionV1[]
} {
  const extraOmissions = new Set<CordisXPlatformContinuationOmissionV1>()
  const turns: PlatformContinuationNativeTurn[] = []

  for (const turn of projection.turns) {
    const items: unknown[] = []
    for (const item of turn.items) {
      if (item.kind === 'user-message') {
        if (typeof item.text === 'string') {
          items.push({
            type: 'userMessage',
            content: item.text.length > 0 ? [{ type: 'text', text: item.text }] : [],
          })
        } else {
          extraOmissions.add('unsupported')
        }
      } else if (item.kind === 'assistant-message') {
        if (typeof item.text === 'string') {
          items.push({
            type: 'agentMessage',
            text: item.text,
          })
        } else {
          extraOmissions.add('unsupported')
        }
      } else if (item.kind === 'reasoning') {
        // Record native reasoning shape so summarizeNativeTurns/projectLogicalHistory disclose
        // raw-reasoning and encrypted-reasoning omissions without exposing reasoning text.
        items.push({ type: 'reasoning' })
      } else {
        // Platform projections flatten tool/unknown items to plain summary strings without
        // structured tool/command fields; disclose them honestly as unsupported.
        extraOmissions.add('unsupported')
      }
    }
    turns.push({
      id: turn.id,
      status: turn.state,
      items,
    })
  }

  return {
    turns,
    extraOmissions: canonicalContinuationOmissions(extraOmissions),
  }
}

/**
 * Inspects native turns to determine which continuation history categories actually exist
 * and which omissions apply. Reuses the exact item classification rules of `projectLogicalHistory`.
 */
export function summarizeNativeTurns(
  turns: readonly PlatformContinuationNativeTurn[],
  options: {
    readonly authorizedCategories?: readonly CordisXContinuationHistoryCategoryV1[]
    readonly extraOmissions?: readonly CordisXPlatformContinuationOmissionV1[]
  } = {},
): PlatformContinuationHistorySummary {
  const items: unknown[] = []
  const presentCategories = new Set<CordisXContinuationHistoryCategoryV1>()
  const omissions = new Set<CordisXPlatformContinuationOmissionV1>(options.extraOmissions ?? [])
  const authorized = options.authorizedCategories ? new Set(options.authorizedCategories) : undefined

  const markCategory = (category: CordisXContinuationHistoryCategoryV1) => {
    if (authorized && !authorized.has(category)) {
      omissions.add('not-authorized')
      return
    }
    presentCategories.add(category)
  }

  for (const turn of turns) {
    for (const rawItem of turn.items) {
      const item = isRecord(rawItem) ? rawItem : undefined
      if (!item || typeof item.type !== 'string') {
        omissions.add('unsupported')
        continue
      }
      items.push(item)
      if (item.type === 'userMessage' && Array.isArray(item.content)) {
        let hasText = false
        for (const rawPart of item.content) {
          const part = isRecord(rawPart) ? rawPart : undefined
          if (!part || typeof part.type !== 'string') {
            omissions.add('unsupported')
            continue
          }
          if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
            hasText = true
          } else if (['image', 'localImage', 'audio', 'localAudio'].includes(part.type)) {
            omissions.add('attachment')
          } else {
            omissions.add('unsupported')
          }
        }
        if (hasText) markCategory('user-text')
      } else if (item.type === 'agentMessage' && typeof item.text === 'string') {
        markCategory('assistant-text')
      } else if (item.type === 'plan' && typeof item.text === 'string') {
        markCategory('plan')
      } else if (item.type === 'reasoning') {
        omissions.add('raw-reasoning')
        omissions.add('encrypted-reasoning')
      } else if (item.type === 'commandExecution' && typeof item.command === 'string') {
        markCategory('command')
      } else if (['mcpToolCall', 'dynamicToolCall', 'fileChange'].includes(item.type)) {
        markCategory('tool')
      } else {
        omissions.add('unsupported')
      }
    }
  }

  // Validate chunk projection compatibility on a bounded sample to fail closed on malformed items.
  if (items.length > 0 && presentCategories.size > 0) {
    const sample = items.slice(0, MAX_ITEMS_PER_NATIVE_PAGE)
    const cats = canonicalContinuationCategories([...presentCategories])!
    projectLogicalHistory(sample, cats, { limit: MAX_ITEMS_PER_NATIVE_PAGE })
  }

  return {
    categories: canonicalContinuationCategories([...presentCategories]),
    omitted: canonicalContinuationOmissions(omissions),
    items,
  }
}

export function computeSourceVersion(input: {
  readonly session: CordisXPlatformContinuationSessionRefV1
  readonly status: string
  readonly cwd: string
  readonly modelId?: string
  readonly configFingerprint: string
  readonly turns: readonly PlatformContinuationNativeTurn[]
}): string {
  const hash = createHash('sha256')
  hash.update(JSON.stringify({
    session: input.session,
    status: input.status,
    cwd: input.cwd,
    modelId: input.modelId ?? null,
    configFingerprint: input.configFingerprint,
    turns: input.turns.map((turn) => ({
      id: turn.id ?? null,
      status: turn.status ?? null,
      items: turn.items,
    })),
  }))
  return hash.digest('hex')
}

export function toLogicalSessionRef(session: CordisXPlatformContinuationSessionRefV1): LogicalSessionRef {
  return {
    hostId: PLATFORM_HISTORY_HOST_ID,
    appId: PLATFORM_HISTORY_APP_ID,
    profileId: PLATFORM_HISTORY_PROFILE_ID,
    sessionId: platformContinuationSessionKey(session),
  }
}

export function fromLogicalSessionRef(ref: LogicalSessionRef): CordisXPlatformContinuationSessionRefV1 | undefined {
  if (
    ref.hostId !== PLATFORM_HISTORY_HOST_ID
    || ref.appId !== PLATFORM_HISTORY_APP_ID
    || ref.profileId !== PLATFORM_HISTORY_PROFILE_ID
  ) {
    return undefined
  }
  const slash = ref.sessionId.indexOf('/')
  if (slash <= 0 || slash === ref.sessionId.length - 1 || ref.sessionId.indexOf('/', slash + 1) !== -1) {
    return undefined
  }
  try {
    const providerId = decodeURIComponent(ref.sessionId.slice(0, slash))
    const remoteSessionId = decodeURIComponent(ref.sessionId.slice(slash + 1))
    if (!providerId || !remoteSessionId) return undefined
    return { providerId, remoteSessionId }
  } catch {
    return undefined
  }
}

export interface PlatformContinuationHistorySourceSnapshot {
  readonly items: readonly unknown[]
  readonly extraOmissions?: readonly CordisXPlatformContinuationOmissionV1[]
  readonly sourceVersion: string
  readonly isChannelOwned: boolean
}

export interface PlatformHistoryReadAuthorityRequest {
  readonly actor: string
  readonly source: CordisXPlatformContinuationSessionRefV1
  readonly destination: CordisXPlatformContinuationSessionRefV1
  readonly target: CordisXPlatformContinuationModelRefV1
  readonly historyCategories: readonly CordisXContinuationHistoryCategoryV1[]
}

export interface PlatformContinuationHistoryReaderOptions {
  /** Authorize this source and these categories for the final receiving session and model. */
  readonly authorizeRead: (request: PlatformHistoryReadAuthorityRequest) => Promise<boolean>
  readonly store: PlatformContinuationStore
  readonly readSourceSnapshot: (
    session: CordisXPlatformContinuationSessionRefV1,
  ) => Promise<PlatformContinuationHistorySourceSnapshot | undefined>
  readonly isTurnActive: (
    session: CordisXPlatformContinuationSessionRefV1,
    turnId: string,
  ) => Promise<boolean>
}

interface ParsedPageCursor {
  readonly hopIndex: number
  readonly itemOffset: number
}

function encodePageCursor(cursor: ParsedPageCursor): string {
  return `${cursor.hopIndex}:${cursor.itemOffset}`
}

function decodePageCursor(raw: string | undefined): ParsedPageCursor {
  if (raw === undefined) return { hopIndex: 0, itemOffset: 0 }
  const match = /^(\d+):(\d+)$/u.exec(raw)
  if (!match) throw new Error('INVALID_CONTINUATION_CURSOR')
  const hopIndex = Number(match[1])
  const itemOffset = Number(match[2])
  if (!Number.isSafeInteger(hopIndex) || !Number.isSafeInteger(itemOffset)) {
    throw new Error('INVALID_CONTINUATION_CURSOR')
  }
  return { hopIndex, itemOffset }
}

/**
 * Host-private scoped history reader built on top of `LogicalContinuationReader`.
 * Enforces active-turn verification, applied-relation checks, per-hop category intersection,
 * Channel exclusion, and source-version integrity on every on-demand page read.
 */
export class PlatformContinuationHistoryReader {
  private readonly reader: LogicalContinuationReader

  constructor(private readonly options: PlatformContinuationHistoryReaderOptions) {
    const authority: LogicalHistoryAuthority = {
      relation: async (caller) => this.resolveRelation(caller),
      authorized: async (caller, relation) => this.isAuthorized(caller, relation),
      page: async (_source, cursor, caller) => this.readPage(cursor, caller),
    }
    this.reader = new LogicalContinuationReader(authority)
  }

  async readForActiveSession(input: {
    readonly session: CordisXPlatformContinuationSessionRefV1
    readonly turnId: string
    readonly limit?: number
    readonly cursor?: string
  }) {
    const state = await this.options.store.load()
    const relation = this.options.store.relationFor(state, input.session)
    if (!relation || relation.mode !== 'linked') {
      throw new Error('CONTINUATION_RELATION_NOT_FOUND')
    }
    const caller: LogicalHistoryCaller = {
      session: toLogicalSessionRef(input.session),
      turnId: input.turnId,
      actorKey: relation.actor,
    }
    return this.reader.read(caller, {
      contract: 'cordisx.continuation-history-request/v1',
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    })
  }

  private async resolveRelation(caller: LogicalHistoryCaller): Promise<LogicalHistoryRelation | undefined> {
    const session = fromLogicalSessionRef(caller.session)
    if (!session) return undefined
    const state = await this.options.store.load()
    const relation = this.options.store.relationFor(state, session)
    if (!relation || relation.mode !== 'linked' || !relation.historyCategories) return undefined
    if (relation.actor !== caller.actorKey) return undefined
    const operation = state.operations[relation.operationId]
    if (!operation || operation.state !== 'applied') return undefined
    return {
      operationId: relation.operationId,
      logicalConversationId: relation.logicalConversationId,
      revision: relation.revision,
      mode: 'linked',
      source: toLogicalSessionRef(relation.source),
      destination: toLogicalSessionRef(relation.destination),
      historyCategories: relation.historyCategories,
    }
  }

  private async isAuthorized(caller: LogicalHistoryCaller, relation: LogicalHistoryRelation): Promise<boolean> {
    const session = fromLogicalSessionRef(caller.session)
    if (!session) return false
    if (caller.session.sessionId !== relation.destination.sessionId) return false
    const state = await this.options.store.load()
    const stored = this.options.store.relationFor(state, session)
    if (!stored || stored.operationId !== relation.operationId || stored.actor !== caller.actorKey) {
      return false
    }
    return this.options.isTurnActive(session, caller.turnId)
  }

  private async readPage(cursor: string | undefined, caller?: LogicalHistoryCaller) {
    if (!caller) throw new Error('HISTORY_ACCESS_DENIED')
    const session = fromLogicalSessionRef(caller.session)
    if (!session) throw new Error('HISTORY_ACCESS_DENIED')
    const state = await this.options.store.load()
    const chain = this.options.store.linkedHistoryChainFor(state, session)
    if (chain.length === 0) throw new Error('CONTINUATION_RELATION_NOT_FOUND')

    const parsed = decodePageCursor(cursor)
    const hop = chain[parsed.hopIndex]
    if (!hop) {
      return { items: [], pagination: 'native-items' as const }
    }
    const leaf = chain[0]!.relation
    const target = state.operations[leaf.operationId]!.target
    const authorityCurrent = async () => {
      for (const boundary of chain.slice(0, parsed.hopIndex + 1)) {
        if (
          boundary.relation.actor !== caller.actorKey || !await this.options.authorizeRead({
            actor: caller.actorKey,
            source: boundary.source,
            destination: session,
            target,
            historyCategories: hop.historyCategories,
          })
        ) return false
      }
      return await this.options.isTurnActive(session, caller.turnId)
    }
    if (!await authorityCurrent()) throw new Error('HISTORY_ACCESS_DENIED')
    const snapshot = await this.options.readSourceSnapshot(hop.source)
    if (!await authorityCurrent()) throw new Error('HISTORY_ACCESS_DENIED')
    if (!snapshot || snapshot.isChannelOwned) {
      throw new Error('CONTINUATION_SOURCE_UNAVAILABLE')
    }
    if (snapshot.sourceVersion !== hop.relation.sourceVersion) {
      throw new Error('CONTINUATION_SOURCE_DRIFT')
    }

    const slice = snapshot.items.slice(parsed.itemOffset, parsed.itemOffset + MAX_ITEMS_PER_NATIVE_PAGE)
    const nextOffset = parsed.itemOffset + slice.length
    let nextCursor: string | undefined
    if (nextOffset < snapshot.items.length) {
      nextCursor = encodePageCursor({ hopIndex: parsed.hopIndex, itemOffset: nextOffset })
    } else if (parsed.hopIndex + 1 < chain.length) {
      nextCursor = encodePageCursor({ hopIndex: parsed.hopIndex + 1, itemOffset: 0 })
    }

    return {
      items: slice,
      ...(snapshot.extraOmissions && snapshot.extraOmissions.length > 0
        ? { omitted: snapshot.extraOmissions }
        : {}),
      ...(nextCursor ? { nextCursor } : {}),
      pagination: 'native-items' as const,
      source: toLogicalSessionRef(hop.source),
      historyCategories: hop.historyCategories,
    }
  }
}
