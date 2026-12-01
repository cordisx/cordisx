import { isDeepStrictEqual } from 'node:util'
import { bindingIdentity, sameConversation, thread } from './channel-conversation-refs.js'
import { type ChannelConversationConsumerInput, isThread } from './channel-conversation-consumer-contract.js'
import { clearChannelIdlePriorityOffers, removeChannelIdlePriorityGrant } from './channel-idle-priority-revoke.js'
import { type ChannelReplyMode, channelReplyMode } from './channel-reply-routing.js'
import { channelExact, channelRecord } from './channel-conversation-policy.js'
import { type ChannelChatBinding, ChannelConversationStore } from './channel-conversation-store.js'
import type { ProfileLogicalConversationOwner } from './profile-logical-conversation-owner.js'
import { channelRuntimeSwitchPending } from './channel-runtime-switch-authority.js'

type BindingContext = {
  readonly store: ChannelConversationStore
  readonly profileId: string
  readonly native: ChannelConversationConsumerInput['native']
  readonly access: ChannelConversationConsumerInput['access']
  readonly signal: AbortSignal
  readonly sourceFence: ProfileLogicalConversationOwner['fence']
  readonly logicalOwner: ProfileLogicalConversationOwner
}

export async function channelBind(
  input: BindingContext,
  value: unknown,
  sessionId: string,
): Promise<ChannelChatBinding> {
  const args = channelRecord(value)
  channelExact(args, ['channel', 'mode', 'autoReply', 'replyMode', 'replyFallbackMode'])
  const channel = thread(args.channel)
  const mode = args.mode ?? 'listen'
  if (
    !['listen', 'deliver'].includes(String(mode))
    || args.autoReply !== undefined && typeof args.autoReply !== 'boolean'
    || !isThread(sessionId)
  ) throw new Error('INVALID_REQUEST')
  const replyOptions = {
    ...(args.replyMode == null ? {} : { replyMode: channelReplyMode(args.replyMode, true) }),
    ...(args.replyFallbackMode == null
      ? {}
      : { replyFallbackMode: channelReplyMode(args.replyFallbackMode) as ChannelReplyMode }),
  }
  const access = input.access()
  if (
    !access?.accounts().some(account =>
      sameConversation({
        ...account.ref,
        conversationId: channel.conversationId,
        kind: channel.kind,
        threadId: channel.threadId,
        semantics: channel.semantics,
      }, channel) && account.state === 'ready'
    )
  ) {
    throw new Error('CONNECTION_NOT_READY')
  }
  if (!await input.native()?.exists(sessionId)) throw new Error('SESSION_UNAVAILABLE')
  if (input.signal.aborted) throw new Error('CHANNEL_UNAVAILABLE')
  return input.store.mutate(state => {
    if (input.sourceFence.isMigrating(sessionId)) throw new Error('CONTINUATION_PENDING')
    if (ChannelConversationStore.logicalSessionFenced(state, sessionId)) throw new Error('CONTINUATION_PENDING')
    const id = Object.values(state.bindings).find(binding =>
      binding.sessionId === sessionId
      && sameConversation(binding.channel, channel)
    )?.id ?? bindingIdentity(input.profileId, channel, sessionId)
    const prior = state.bindings[id]
    if (prior && channelRuntimeSwitchPending(state, id)) throw new Error('RUNTIME_SWITCH_PENDING')
    if (prior?.state === 'active') {
      const updated = {
        ...prior,
        ...replyOptions,
        mode: mode as 'listen' | 'deliver',
        autoReply: args.autoReply === true,
      }
      if (args.replyMode === null) delete updated.replyMode
      if (args.replyFallbackMode === null) delete updated.replyFallbackMode
      if (!isDeepStrictEqual(prior, updated)) {
        removeChannelIdlePriorityGrant(state.logicalContinuations, id)
        clearChannelIdlePriorityOffers(input.logicalOwner.idlePriorityOffers, id)
      }
      state.bindings[id] = updated
      return updated
    }
    const binding: ChannelChatBinding = {
      id,
      channel,
      sessionId,
      hostId: 'local',
      profileId: input.profileId,
      createdAt: new Date().toISOString(),
      fromSequence: state.nextSequence,
      mode: mode as 'listen' | 'deliver',
      autoReply: args.autoReply === true,
      ...replyOptions,
      state: 'active',
    }
    removeChannelIdlePriorityGrant(state.logicalContinuations, id)
    clearChannelIdlePriorityOffers(input.logicalOwner.idlePriorityOffers, id)
    state.bindings[id] = binding
    return binding
  })
}
export async function channelUnbind(input: BindingContext, value: unknown, sessionId: string): Promise<number> {
  const args = channelRecord(value)
  channelExact(args, ['bindingId', 'channel'])
  const selected = args.channel === undefined ? undefined : thread(args.channel)
  return input.store.mutate(state => {
    let count = 0
    if (
      Object.entries(state.bindings).some(([id, binding]) =>
        binding.sessionId === sessionId && (args.bindingId === undefined || id === args.bindingId)
        && (selected === undefined || sameConversation(binding.channel, selected))
        && channelRuntimeSwitchPending(state, id)
      )
    ) throw new Error('RUNTIME_SWITCH_PENDING')
    for (const [id, binding] of Object.entries(state.bindings)) {
      if (
        binding.sessionId !== sessionId || args.bindingId !== undefined && id !== args.bindingId
        || selected !== undefined && !sameConversation(binding.channel, selected)
      ) continue
      removeChannelIdlePriorityGrant(state.logicalContinuations, id)
      clearChannelIdlePriorityOffers(input.logicalOwner.idlePriorityOffers, id)
      delete state.bindings[id]
      count += 1
      for (const job of Object.values(state.jobs)) {
        if (job.bindingId === id && job.state === 'queued') job.state = 'cancelled'
      }
    }
    return count
  })
}
