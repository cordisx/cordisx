import {
  platformContinuationSessionKey,
  samePlatformContinuationSession,
} from '../launcher/platform-continuation-store.js'
import type {
  PlatformContinuationRelationRecord,
  PlatformContinuationStoreState,
} from '../launcher/platform-continuation-store.js'
import type {
  CordisXPlatformContinuationEventsV1,
  CordisXPlatformContinuationSessionRefV1,
} from '../platform-continuation.js'

type Session = CordisXPlatformContinuationSessionRefV1
interface Origin {
  readonly profileId: string
  readonly pluginId: string
  readonly sourceLocator: string
}

type Committed = {
  relation: PlatformContinuationRelationRecord
  target: { providerId: string; modelId: string }
  at: number
}
const byState = new WeakMap<PlatformContinuationStoreState, Map<string, Committed[]>>()

function webOrigin(actor: string): string | undefined {
  try {
    const envelope: unknown = JSON.parse(actor)
    if (
      !Array.isArray(envelope) || envelope.length !== 3 || typeof envelope[0] !== 'string'
      || !envelope.every(x => typeof x === 'string')
    ) return
    const origin: unknown = JSON.parse(envelope[0])
    if (
      !Array.isArray(origin) || origin.length !== 2 || typeof origin[0] !== 'string'
      || !/^[0-9a-f]{64}$/u.test(origin[0]) || typeof origin[1] !== 'string'
      || !/^sha256:[0-9a-f]{64}$/u.test(origin[1])
    ) return
    return JSON.stringify([envelope[2], envelope[1], origin[0]])
  } catch {
    return
  }
}

function committedIndex(state: PlatformContinuationStoreState) {
  const existing = byState.get(state)
  if (existing) return existing
  const index = new Map<string, Committed[]>()
  for (const [key, relation] of Object.entries(state.relations)) {
    const op = state.operations[relation.operationId]
    const at = Date.parse(relation.createdAt)
    if (
      !op || op.state !== 'applied' || !op.destination || op.actor !== relation.actor
      || op.operationId !== relation.operationId || op.mode !== relation.mode
      || op.sourceVersion !== relation.sourceVersion
      || op.logicalConversationId !== relation.logicalConversationId || op.expectedRevision + 1 !== relation.revision
      || !samePlatformContinuationSession(op.source, relation.source)
      || !samePlatformContinuationSession(op.destination, relation.destination)
      || op.target.providerId !== relation.destination.providerId
      || key !== platformContinuationSessionKey(relation.destination)
      || relation.mode === 'linked' && (!relation.historyCategories?.length
          || !relation.historyCategories.every(category => op.historyCategories?.includes(category)))
      || samePlatformContinuationSession(relation.source, relation.destination) || !Number.isFinite(at)
      || relation.createdAt !== new Date(at).toISOString()
    ) continue
    const origin = webOrigin(op.actor)
    if (!origin) continue
    for (const side of [relation.source, relation.destination]) {
      const id = JSON.stringify([origin, platformContinuationSessionKey(side)])
      const list = index.get(id) ?? []
      list.push({ relation, target: op.target, at })
      index.set(id, list)
    }
  }
  for (const list of index.values()) {
    list.sort((a, b) => a.at - b.at || a.relation.operationId.localeCompare(b.relation.operationId))
  }
  byState.set(state, index)
  return index
}

/** Metadata of the exact session the originating application can already read. It conveys no history authority. */
export function continuationEvents(
  state: PlatformContinuationStoreState | undefined,
  origin: Origin,
  session: Session,
  peerVisible: (ref: Session) => boolean,
): CordisXPlatformContinuationEventsV1 {
  const key = JSON.stringify([
    JSON.stringify([origin.profileId, origin.pluginId, origin.sourceLocator]),
    platformContinuationSessionKey(session),
  ])
  const values = state && committedIndex(state).get(key) || []
  return {
    contract: 'cordisx.platform-continuation-events/v1',
    schemaVersion: 1,
    truncated: values.length > 64,
    events: values.slice(-64).map(({ relation, target, at }) => {
      const outgoing = samePlatformContinuationSession(session, relation.source)
      const peer = outgoing ? relation.destination : relation.source
      const show = peerVisible(peer)
      return {
        operationId: relation.operationId,
        occurredAt: new Date(at).toISOString(),
        mode: relation.mode,
        direction: outgoing ? 'outgoing' : 'incoming',
        ...(show ? { peer } : {}),
        ...(!outgoing || show ? { targetModel: target } : {}),
      }
    }),
  }
}

/** Batch projection for `listTasks` summaries: returns entries only for sessions participating in a committed edge. */
export function continuationEventsForSessions(
  state: PlatformContinuationStoreState | undefined,
  origin: Origin,
  sessions: readonly Session[],
  peerVisible: (ref: Session) => boolean,
): Map<string, CordisXPlatformContinuationEventsV1> {
  const result = new Map<string, CordisXPlatformContinuationEventsV1>()
  if (!state || !sessions.length) return result
  const index = committedIndex(state)
  const originKey = JSON.stringify([origin.profileId, origin.pluginId, origin.sourceLocator])
  for (const session of sessions) {
    const sessionKey = platformContinuationSessionKey(session)
    if (result.has(sessionKey)) continue
    if (!index.has(JSON.stringify([originKey, sessionKey]))) continue
    const projected = continuationEvents(state, origin, session, peerVisible)
    if (projected.events.length > 0) result.set(sessionKey, projected)
  }
  return result
}

/** Only identities previously returned to this same live renderer principal may become navigable links. */
export class VisibleContinuationSessions {
  private readonly renderers = new WeakMap<AbortSignal, Map<string, Map<string, () => boolean>>>()
  remember(signal: AbortSignal, principal: string, sessions: readonly Session[], current: () => boolean) {
    if (signal.aborted || !sessions.length || !current()) return
    const principals = this.renderers.get(signal) ?? new Map<string, Map<string, () => boolean>>()
    this.renderers.set(signal, principals)
    const seen = principals.get(principal) ?? new Map<string, () => boolean>()
    principals.set(principal, seen)
    if (principals.size > 64) principals.delete(principals.keys().next().value!)
    for (const session of sessions) {
      const key = platformContinuationSessionKey(session)
      seen.delete(key)
      seen.set(key, current)
      if (seen.size > 2048) seen.delete(seen.keys().next().value!)
    }
  }
  rememberResult(
    signal: AbortSignal,
    principal: string,
    kind: 'list' | 'read',
    result: unknown,
    current: () => boolean,
  ) {
    if (
      !result || typeof result !== 'object' || !('ok' in result) || result.ok !== true
      || !('value' in result) || !result.value || typeof result.value !== 'object'
    ) return
    const value = result.value
    const list = kind === 'read' ? [value] : 'sessions' in value && Array.isArray(value.sessions) ? value.sessions : []
    const refs: Session[] = []
    for (const item of list) {
      const ref = item?.ref
      if (ref && typeof ref.providerId === 'string' && typeof ref.remoteSessionId === 'string') refs.push(ref)
    }
    this.remember(signal, principal, refs, current)
  }

  visible(signal: AbortSignal, principal: string, session: Session) {
    if (signal.aborted) return false
    try {
      return this.renderers.get(signal)?.get(principal)?.get(platformContinuationSessionKey(session))?.() === true
    } catch {
      return false
    }
  }
}
