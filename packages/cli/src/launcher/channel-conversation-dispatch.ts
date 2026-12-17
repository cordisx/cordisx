import { channelDispatchAllowed } from './channel-group-access.js'
import { channelRuntimeSwitchBlocksJob } from './channel-runtime-switch-authority.js'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ChannelContinuationManager, ContinuationReservation } from './channel-continuation-manager.js'
import type { ContinuationConfiguration } from './channel-continuation-config.js'
import {
  type ChannelConversationInput,
  type ChannelConversationJob,
  type ChannelConversationState,
  ChannelConversationStore,
} from './channel-conversation-store.js'
import { channelReplyDefaults } from './channel-reply-routing.js'
import { channelLogicalHandoffForJob, reserveChannelLogicalHandoff } from './channel-logical-handoff.js'
import { type ChannelConversationPolicy, channelWakePrefix } from './channel-conversation-policy.js'

export function classifyChannelInput(record: ChannelConversationInput, policy: ChannelConversationPolicy) {
  const event = record.input.source.event
  const text = record.input.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  const prefix = channelWakePrefix(policy, event, text)
  return {
    received: event.kind === 'direct' || policy.groupReception === 'all' || record.mentionedBot,
    addressed: event.kind === 'direct' || record.mentionedBot || prefix !== undefined,
    command: /^\/([a-z-]+)(?:\s+(.*))?$/u.exec(prefix === undefined ? text : text.slice(prefix.length).trim()),
  }
}

/** No native effect occurred, so release this job's checkpoint reservation. */
export function failChannelLogicalPersona(state: ChannelConversationState, jobId: string) {
  const job = state.jobs[jobId]
  if (!job || job.state !== 'dispatching') return
  job.state = 'failed'
  job.code = 'CONTINUATION_PERSONA_UNAVAILABLE'
  job.failureNotice ??= 'pending'
  for (const intent of Object.values(state.logicalContinuations?.intents ?? {})) {
    if (intent.handoffJobId === jobId && !intent.handoffTurnId) delete intent.handoffJobId
  }
}

export async function channelDispatchHandoff(store: ChannelConversationStore, jobId: string, event: ChannelEventRef) {
  const handoff = channelLogicalHandoffForJob(store.snapshot(), jobId, event)
  if (handoff === false) {
    await store.mutate(state => {
      if (state.jobs[jobId]?.state === 'dispatching') state.jobs[jobId]!.state = 'queued'
    })
  }
  return handoff
}

export function channelContinuationArguments(
  continuation: ContinuationReservation | undefined,
  manager: ChannelContinuationManager,
  logicalHistory: boolean,
  handoff?: string,
): [
  { operationId: string; brief: string; configuration: ContinuationConfiguration } | undefined,
  boolean | undefined,
  string | undefined,
] {
  return [
    continuation
      ? {
        operationId: continuation.operationId,
        brief: manager.brief(continuation),
        configuration: continuation.configuration,
      }
      : undefined,
    logicalHistory || undefined,
    handoff,
  ]
}

/** Preserve FIFO dispatch order among runnable queued siblings on the same session. */
export function hasEarlierQueuedChannelDispatch(
  state: ChannelConversationState,
  job: ChannelConversationJob,
): boolean {
  if (!job.sessionId) return false
  const record = state.inputs[job.recordId]
  if (!record) return false
  return Object.values(state.jobs).some(other => {
    if (other.id === job.id || other.sessionId !== job.sessionId || other.state !== 'queued') return false
    const otherRecord = state.inputs[other.recordId]
    if (
      !otherRecord || otherRecord.sequence > record.sequence
      || otherRecord.sequence === record.sequence && other.id >= job.id
    ) return false
    if (channelRuntimeSwitchBlocksJob(state, other)) return false
    const otherBinding = other.bindingId === undefined ? undefined : state.bindings[other.bindingId]
    if (other.bindingId && (otherBinding?.state !== 'active' || otherBinding.sessionId !== job.sessionId)) {
      return false
    }
    const otherEvent = otherRecord.input?.source?.event
    if (otherEvent && !channelDispatchAllowed(state, otherEvent)) return false
    return true
  })
}

/** Revalidate the queued job and claim it in the same transaction as the migration fence. */
export function claimChannelDispatch(
  state: ChannelConversationState,
  job: ChannelConversationJob,
  event: ChannelEventRef,
  continuation: ContinuationReservation | undefined,
): boolean {
  const current = state.jobs[job.id]
  const binding = current?.bindingId === undefined ? undefined : state.bindings[current.bindingId]
  const isCoordinatorCallback = current?.coordinatorCallbackId !== undefined
  if (
    !current || current.state !== 'queued' || current.sessionId !== job.sessionId
    || current.bindingId !== job.bindingId || !state.policy.enabled
    || (!isCoordinatorCallback && !channelDispatchAllowed(state, event))
    || current.sessionId && ChannelConversationStore.logicalSourceFenced(state, current.sessionId)
    || current.bindingId && (binding?.state !== 'active' || binding.sessionId !== current.sessionId)
    || hasEarlierQueuedChannelDispatch(state, current)
  ) {
    // This reservation has not started a native effect; release only our own intent.
    const intent = continuation && state.continuations[continuation.source]?.intent
    if (continuation && intent?.operationId === continuation.operationId && intent.state === 'dispatching') {
      delete state.continuations[continuation.source]!.intent
    }
    return false
  }
  if (!reserveChannelLogicalHandoff(state, job.id, event)) {
    const intent = continuation && state.continuations[continuation.source]?.intent
    if (continuation && intent?.operationId === continuation.operationId && intent.state === 'dispatching') {
      delete state.continuations[continuation.source]!.intent
    }
    return false
  }
  current.state = 'dispatching'
  if (current.coordinatorCallbackId && state.coordinatorCallbacks?.[current.coordinatorCallbackId]) {
    state.coordinatorCallbacks[current.coordinatorCallbackId]!.state = 'dispatched'
  }
  current.finalDeliveryEnabled = !isCoordinatorCallback && state.policy.autoReply
    && (binding?.autoReply ?? current.autoCreate)
  current.replyDefaults ??= channelReplyDefaults(state.policy, event, binding)
  return true
}
