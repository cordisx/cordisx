import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { ChannelConversationState, ChannelConversationStore } from './channel-conversation-store.js'
import { type ChannelExternalSession, isChannelExternalSession } from './channel-external-records.js'
import type { PlatformContinuationStore } from './platform-continuation-store.js'

export interface PlatformAcpSourceFence {
  readonly providerId: string
  readonly operationId: string
  readonly fingerprint: string
  readonly journalId: string
  readonly effectPossible?: true
}

const observationKey = randomBytes(32)
export function observedAcpSourceRoute(serviceId: string, model: string, base: string, key: string) {
  return createHmac('sha256', observationKey).update(JSON.stringify([serviceId, model, base, key])).digest('hex')
}

function fingerprint(session: ChannelExternalSession): string {
  return createHash('sha256').update(JSON.stringify([
    session.id,
    session.nativeId,
    session.runtime,
    session.providerId,
    session.model,
    session.effort ?? null,
    session.cwd,
    session.creationOperationId,
    session.projectId ?? null,
    session.agentOwner ?? null,
    session.agentChannel ?? null,
    session.continuationPolicy ?? null,
    session.pendingSelection ?? null,
  ])).digest('hex')
}

export function validatePlatformAcpSourceFences(state: ChannelConversationState, platform: boolean) {
  const holds = state.platformContinuationSourceFencesV1
  if (holds === undefined) return
  if (!platform || !holds || typeof holds !== 'object' || Array.isArray(holds) || Object.keys(holds).length > 10_000) {
    throw Error('PLATFORM_ACP_SOURCE_FENCE_INVALID')
  }
  for (const [id, hold] of Object.entries(holds)) {
    const session = state.externalSessions?.[id]
    if (
      !isChannelExternalSession(id) || !session || session.state !== 'unknown' || !session.nativeId
      || session.runtime !== 'claude-code' || session.projectId || session.agentOwner || session.continuationPolicy
      || !hold || typeof hold !== 'object' || Object.keys(hold).length !== (hold.effectPossible === true ? 5 : 4)
      || hold.effectPossible !== undefined && hold.effectPossible !== true || !/^[a-f0-9]{64}$/u.test(hold.journalId)
      || hold.providerId !== 'acp-claude-code-' + session.providerId || typeof hold.operationId !== 'string'
      || !hold.operationId || hold.operationId.length > 512 || hold.fingerprint !== fingerprint(session)
    ) {
      throw Error('PLATFORM_ACP_SOURCE_FENCE_INVALID')
    }
  }
}

export async function notePlatformAcpTargetDispatch(
  store: ChannelConversationStore,
  id: string,
  operationId: string,
  current: () => boolean,
) {
  await store.mutate(state => {
    const hold = state.platformContinuationSourceFencesV1?.[id], session = state.externalSessions?.[id]
    if (
      !current() || !hold || !session || session.state !== 'unknown' || fingerprint(session) !== hold.fingerprint
      || operationId !== hold.operationId || hold.effectPossible
    ) throw Error('PLATFORM_ACP_SOURCE_FENCE_CHANGED')
    state.platformContinuationSourceFencesV1![id] = { ...hold, effectPossible: true }
  })
}

/** The legacy unknown state and its recovery proof are committed in one source-store transaction. */
export async function holdPlatformAcpSource(
  store: ChannelConversationStore,
  id: string,
  providerId: string,
  operationId: string,
  expectedNativeId: string,
  ledger: PlatformContinuationStore,
  current: () => boolean,
) {
  const journalId = createHash('sha256').update((await ledger.load()).secret).digest('hex')
  await store.mutate(state => {
    const session = state.externalSessions?.[id]
    if (
      !current() || !session || session.state !== 'ready' || session.runtime !== 'claude-code'
      || session.nativeId !== expectedNativeId || !session.creationOperationId || session.projectId
      || session.agentOwner
      || session.continuationPolicy || session.pendingSelection
      || 'acp-claude-code-' + session.providerId !== providerId
      || state.platformContinuationSourceFencesV1?.[id]
      || Object.values(state.externalTurns ?? {}).some(turn =>
        turn.sessionId === id && turn.state !== 'completed' && turn.state !== 'failed'
      )
    ) throw Error('PLATFORM_ACP_SOURCE_BUSY')
    state.platformContinuationSourceFencesV1 ??= {}
    state.platformContinuationSourceFencesV1[id] = {
      providerId,
      operationId,
      fingerprint: fingerprint(session),
      journalId,
    }
    session.state = 'unknown'
  })
}

/** Call only under the source owner's exclusive lease, after local dispatch has settled or on a new owner. */
export async function recoverPlatformAcpSource(
  store: ChannelConversationStore,
  ledger: PlatformContinuationStore,
  id: string,
  current: () => boolean,
) {
  const hold = store.snapshot().platformContinuationSourceFencesV1?.[id]
  if (!hold) return
  await ledger.runExclusive(async () => {
    const state = await ledger.load()
    if (createHash('sha256').update(state.secret).digest('hex') !== hold.journalId) return
    const record = state.operations[hold.operationId]
    if (
      hold.effectPossible
      && (!record || record.source.remoteSessionId !== id || record.source.providerId !== hold.providerId
        || record.state !== 'applied' && record.state !== 'rejected')
    ) return
    if (ledger.hasInFlightOrUncertainForSource(state, { providerId: hold.providerId, remoteSessionId: id })) return
    await store.mutate(state => {
      const session = state.externalSessions?.[id], existing = state.platformContinuationSourceFencesV1?.[id]
      if (
        !current() || !session || session.state !== 'unknown' || !existing || existing.operationId !== hold.operationId
        || existing.providerId !== hold.providerId || existing.fingerprint !== hold.fingerprint
        || existing.journalId !== hold.journalId
        || existing.effectPossible !== hold.effectPossible
        || fingerprint(session) !== hold.fingerprint
      ) return
      session.state = 'ready'
      delete state.platformContinuationSourceFencesV1![id]
      if (!Object.keys(state.platformContinuationSourceFencesV1!).length) {
        delete state.platformContinuationSourceFencesV1
      }
    })
  })
}
