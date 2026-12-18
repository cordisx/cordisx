import type { ChannelChatBinding, ChannelConversationState } from './channel-conversation-store.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'
import { channelExact, channelRecord, parseChannelConversationPolicy } from './channel-conversation-policy.js'
import { isThread } from './channel-conversation-consumer-contract.js'
import type { ChannelConversationAccess } from './channel-conversation-tools.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import { isChannelExternalSession } from './channel-external-records.js'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { sameConversation } from './channel-conversation-refs.js'
import { channelDispatchAllowed } from './channel-group-access.js'

export function channelCommandStatus(state: ChannelConversationState, event: ChannelEventRef) {
  return JSON.stringify({
    bindings: Object.values(state.bindings).filter(binding => sameConversation(binding.channel, event))
      .map(({ sessionId, state, mode }) => ({ sessionId, state, mode })),
    enabled: state.policy.enabled,
    messagesAllowed: channelDispatchAllowed(state, event),
  })
}

export async function channelPolicySet(store: ChannelConversationStore, value: unknown, expectedRevision: number) {
  const policy = parseChannelConversationPolicy(value)
  await store.mutate(state => {
    if (state.policyRevision !== expectedRevision) throw new Error('REVISION_CONFLICT')
    state.policy = policy
    state.policyRevision += 1
  })
  return store.policySnapshot()
}
export function channelPolicyReadback(state: ChannelConversationState) {
  return { revision: state.policyRevision, policy: state.policy }
}

export function channelStatusReadback(state: ChannelConversationState, sessionId?: string) {
  return {
    status: 'ok',
    revision: state.revision,
    enabled: state.policy.enabled,
    bindings: Object.values(state.bindings).filter(binding =>
      sessionId === undefined || binding.sessionId === sessionId
    ),
    jobs: Object.values(state.jobs).filter(job => sessionId === undefined || job.sessionId === sessionId)
      .map(({ id, state, sessionId, turnId, code, replyDefaults, replyMode, terminalDelivery, steerParent }) => ({
        id,
        state,
        sessionId,
        turnId,
        code,
        replyDefaults,
        replyMode,
        ...(steerParent ? { replyOwnerOperationId: steerParent } : {}),
        ...(terminalDelivery
          ? {
            terminalDelivery: {
              operationId: terminalDelivery.sendOperationId,
              deliveryId: terminalDelivery.deliveryId,
            },
          }
          : {}),
      })),
  }
}

export function channelManagementReadback(state: ChannelConversationState) {
  const externalSessions = state.externalSessions ?? {}
  return {
    revision: state.revision,
    bindings: Object.values(state.bindings),
    externalSessions,
    senders: Object.values(state.inputs).flatMap(record =>
      record.addressing?.senderName ? [{ event: record.input.source.event, name: record.addressing.senderName }] : []
    ),
    deliveries: Object.values(state.jobs).flatMap(job => {
      const inputRecord = state.inputs[job.recordId]
      if (!job.sessionId || !inputRecord) return []
      const deliveryIds = [
        ...(job.deliveryId ? [job.deliveryId] : []),
        ...(job.terminalDelivery?.deliveryId && job.terminalDelivery.deliveryId !== job.deliveryId
          ? [job.terminalDelivery.deliveryId]
          : []),
      ]
      if (deliveryIds.length === 0) return []
      const ext = externalSessions[job.sessionId]
      return deliveryIds.map(deliveryId => ({
        deliveryId,
        sessionId: job.sessionId!,
        ...(ext?.nativeId ? { nativeSessionId: ext.nativeId } : {}),
        ...(ext?.providerId ? { providerId: ext.providerId } : {}),
        ...(job.turnId ? { turnId: job.turnId } : {}),
        ...(job.bindingId ? { bindingId: job.bindingId } : {}),
        origin: (job.terminalDelivery?.deliveryId === deliveryId ? 'cli' : 'binding') as 'cli' | 'binding',
        event: inputRecord.input.source.event,
      }))
    }),
  }
}
export async function channelBindingNavigation(
  bindings: () => readonly ChannelChatBinding[],
  native: ChannelNativeSessions | undefined,
  signal: AbortSignal,
  id: string,
) {
  const binding = bindings().find(item => item.id === id)
  // The Desktop navigator opens Codex threads only; an external task ID is
  // not a Codex thread and must be opened by a task-capable client instead.
  if (binding && isChannelExternalSession(binding.sessionId)) return undefined
  if (!binding || !native || signal.aborted || !await native.exists(binding.sessionId)) return undefined
  if (signal.aborted || bindings().find(item => item.id === id)?.sessionId !== binding.sessionId) return undefined
  return binding.sessionId
}

export function channelHistoryReadback(
  state: ChannelConversationState,
  access: ChannelConversationAccess | undefined,
  value: unknown,
  sessionId: string,
) {
  const args = channelRecord(value)
  channelExact(args, ['afterSequence', 'limit'])
  const afterSequence = args.afterSequence ?? 0, limit = args.limit ?? 50
  if (!isThread(sessionId) && !isChannelExternalSession(sessionId)) throw new Error('INVALID_REQUEST')
  if (
    !Number.isSafeInteger(afterSequence) || Number(afterSequence) < 0 || !Number.isInteger(limit)
    || Number(limit) < 1 || Number(limit) > 100
  ) throw new Error('INVALID_CURSOR')
  const bindings = Object.values(state.bindings).filter(binding =>
    binding.sessionId === sessionId && binding.state === 'active'
  )
  const messages = Object.values(state.inputs).filter(record =>
    record.accepted && record.sequence > Number(afterSequence)
    && bindings.some(binding =>
      record.sequence >= binding.fromSequence && sameConversation(binding.channel, record.input.source.event)
    )
  )
    .sort((left, right) => left.sequence - right.sequence).slice(0, Number(limit))
  return {
    status: 'ok',
    afterSequence: messages.at(-1)?.sequence ?? Number(afterSequence),
    messages: messages.map(record => {
      const name = record.addressing?.senderName ?? access?.senderName?.(record.input.source.event)
      return name
        ? { ...record, addressing: { mentions: record.addressing?.mentions ?? [], senderName: name } }
        : record
    }),
  }
}
