import type { ChannelChatBinding, ChannelConversationState } from './channel-conversation-store.js'
import type { ChannelNativeSessions } from './channel-native-sessions.js'
import { parseChannelConversationPolicy } from './channel-conversation-policy.js'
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
  const state = store.snapshot()
  return { revision: state.policyRevision, policy: state.policy }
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
  return {
    revision: state.revision,
    bindings: Object.values(state.bindings),
    senders: Object.values(state.inputs).flatMap(record =>
      record.addressing?.senderName ? [{ event: record.input.source.event, name: record.addressing.senderName }] : []
    ),
    deliveries: Object.values(state.jobs).flatMap(job =>
      job.deliveryId && job.sessionId && state.inputs[job.recordId]
        ? [{
          deliveryId: job.deliveryId,
          sessionId: job.sessionId,
          event: state.inputs[job.recordId]!.input.source.event,
        }]
        : []
    ),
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
