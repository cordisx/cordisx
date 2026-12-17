import { channelDispatchAllowed } from './channel-group-access.js'
import { sameChannelConversationSender, sameChannelPrincipal } from './channel-source-principal.js'
import { channelMessageContext } from './channel-message-context.js'
import { channelReplyDefaults } from './channel-reply-routing.js'
import { channelRuntimeSwitchBlocksJob } from './channel-runtime-switch-authority.js'
import { attachCreatedChannelBinding } from './channel-binding-action.js'
import type { ChannelConversationConsumerInput } from './channel-conversation-consumer-contract.js'
import {
  type ChannelConversationInput,
  type ChannelConversationJob,
  type ChannelConversationState,
  ChannelConversationStore,
} from './channel-conversation-store.js'

type Native = NonNullable<ReturnType<ChannelConversationConsumerInput['native']>>

/** Select the next input from the same sender and bound Channel conversation. */
export function channelSteerParent(state: ChannelConversationState, jobId: string) {
  const job = state.jobs[jobId], sessionId = job?.sessionId
  const record = job && state.inputs[job.recordId]
  const binding = job?.bindingId ? state.bindings[job.bindingId] : undefined
  const event = record?.input.source.event
  if (
    !job || job.state !== 'queued' || !sessionId || !record?.accepted || !record.routed || !event?.actor?.userId?.trim()
    || !state.policy.enabled || !channelDispatchAllowed(state, event)
    || !binding || binding.state !== 'active' || binding.mode !== 'deliver' || binding.sessionId !== sessionId
    || ChannelConversationStore.logicalSourceFenced(state, sessionId)
    || ['dispatching', 'unknown'].includes(state.continuations[sessionId]?.intent?.state ?? '')
  ) return undefined
  const takeover = state.liveTakeovers[sessionId]
  if (takeover && !['finished', 'abandoned'].includes(takeover.state)) return undefined
  const siblings = Object.values(state.jobs).filter(other => other.sessionId === sessionId && other.id !== jobId)
  if (
    siblings.some(other =>
      other.state === 'dispatching' || other.state === 'reconciliation-required'
        && channelJobBlocks(state, other)
    )
  ) {
    return undefined
  }
  const earlier = siblings.some(other => {
    if (other.state !== 'queued') return false
    const otherRecord = state.inputs[other.recordId]
    if (
      !otherRecord || otherRecord.sequence > record.sequence
      || otherRecord.sequence === record.sequence && other.id >= jobId
    ) return false
    const otherEvent = otherRecord.input?.source?.event
    // Only block steering behind earlier queued inputs from the same sender (or an unknown sender).
    return !otherEvent?.actor?.userId?.trim() || sameChannelConversationSender(otherEvent, event)
  })
  if (earlier) return undefined
  const active = siblings.filter(other => other.state === 'running' && !other.steeredInto && !!other.turnId)
  if (active.length !== 1 || siblings.some(other => other.state === 'replying')) return undefined
  const parent = active[0]!, original = state.inputs[parent.recordId]?.input.source.event
  // Once the turn has reserved its final reply, later inputs belong to a new turn.
  if (parent.terminalDelivery || job.steerRejectedTurn === parent.turnId) return undefined
  if (
    !original || parent.bindingId !== job.bindingId || !sameChannelConversationSender(original, event)
  ) return undefined
  return parent
}

/** Persist before submitting; crash recovery must never resubmit an uncertain steer. */
export function claimChannelSteer(state: ChannelConversationState, jobId: string): ChannelConversationJob | undefined {
  const parent = channelSteerParent(state, jobId), job = state.jobs[jobId]
  if (!parent?.turnId || !job) return undefined
  job.state = 'dispatching'
  job.turnId = parent.turnId
  job.steeredInto = parent.turnId
  job.steerParent = parent.id
  delete job.steerRejectedTurn
  job.finalDeliveryEnabled = false
  job.replyDefaults ??= channelReplyDefaults(
    state.policy,
    state.inputs[job.recordId]!.input.source.event,
    state.bindings[job.bindingId!],
  )
  return structuredClone(parent)
}

export function channelJobBlocks(state: ChannelConversationState, job: ChannelConversationJob): boolean {
  if (
    job.state === 'reconciliation-required'
    && ['CHANNEL_TERMINAL_DELIVERY_UNRESOLVED', 'CHANNEL_STEER_FINAL_UNRESOLVED'].includes(job.code ?? '')
  ) return false
  if (!['dispatching', 'running', 'replying', 'reconciliation-required'].includes(job.state)) return false
  const parent = job.steerParent && state.jobs[job.steerParent]
  return !(job.steeredInto && job.state === 'reconciliation-required' && parent
    && (['completed', 'failed', 'cancelled'].includes(parent.state)
      || parent.state === 'reconciliation-required' && parent.code === 'CHANNEL_STEER_FINAL_UNRESOLVED'))
}

/** Find the latest Channel owner without guessing from a display name or a different conversation. */
export function channelGoalSource(state: ChannelConversationState, jobId: string) {
  const job = state.jobs[jobId], record = job && state.inputs[job.recordId]
  const event = record?.input.source.event
  const binding = job?.bindingId && state.bindings[job.bindingId]
  if (
    !job || job.state !== 'queued' || !job.sessionId || !record?.accepted || !record.routed
    || !event?.actor?.userId?.trim()
    || !binding || binding.state !== 'active' || binding.mode !== 'deliver' || binding.sessionId !== job.sessionId
    || !state.policy.enabled || !channelDispatchAllowed(state, event)
    || channelRuntimeSwitchBlocksJob(state, job)
    || ChannelConversationStore.logicalSourceFenced(state, job.sessionId)
    || ['dispatching', 'unknown'].includes(state.continuations[job.sessionId]?.intent?.state ?? '')
  ) return undefined
  const takeover = state.liveTakeovers[job.sessionId]
  if (takeover && !['finished', 'abandoned'].includes(takeover.state)) return undefined
  const siblings = Object.values(state.jobs).filter(other => other.id !== jobId && other.sessionId === job.sessionId)
  if (siblings.some(other => channelJobBlocks(state, other))) return undefined
  if (
    siblings.some(other =>
      other.state === 'queued' && state.inputs[other.recordId]
      && (state.inputs[other.recordId]!.sequence < record.sequence
        || state.inputs[other.recordId]!.sequence === record.sequence && other.id < jobId)
    )
  ) return undefined
  const prior = siblings.filter(other =>
    !other.id.startsWith('goal-turn:')
    && state.inputs[other.recordId] && state.inputs[other.recordId]!.sequence < record.sequence
  )
    .sort((a, b) => state.inputs[b.recordId]!.sequence - state.inputs[a.recordId]!.sequence)[0]
  const previous = prior && state.inputs[prior.recordId]
  return prior?.state === 'completed' && prior.turnId && prior.bindingId === job.bindingId
      && previous?.accepted && previous.routed && sameChannelConversationSender(previous.input.source.event, event)
    ? prior
    : undefined
}

/** Reserve the existing native goal turn and the incoming input together before dispatch. */
export function claimChannelGoalSteer(
  state: ChannelConversationState,
  jobId: string,
  turnId: string,
  priorId?: string,
) {
  const prior = channelGoalSource(state, jobId), job = state.jobs[jobId]
  if (
    !prior || priorId !== undefined && prior.id !== priorId || !job?.sessionId || !job.bindingId
    || job.steerRejectedTurn === turnId
  ) return undefined
  const parentId = `goal-turn:${turnId}`
  if (state.jobs[parentId]) return undefined
  state.jobs[parentId] = {
    id: parentId,
    recordId: job.recordId,
    bindingId: job.bindingId,
    autoCreate: false,
    sessionId: job.sessionId,
    turnId,
    state: 'running',
    finalDeliveryEnabled: false,
  }
  const parent = claimChannelSteer(state, jobId)
  if (!parent) delete state.jobs[parentId]
  return parent
}

/** Steer a native goal turn without creating a second business turn. */
export async function steerChannelGoalQueued(
  owner: {
    store: ChannelConversationStore
    access: ChannelConversationConsumerInput['access']
    signal: AbortSignal
    claims: Set<string>
    ready(sessionId: string): boolean
    memoryContext?(
      record: ChannelConversationInput,
      sessionId: string,
      context: ReturnType<typeof channelMessageContext>,
    ): Promise<ReturnType<typeof channelMessageContext>>
  },
  job: ChannelConversationJob,
  record: ChannelConversationInput,
  native: Native,
): Promise<boolean> {
  const sessionId = job.sessionId
  if (
    !sessionId || !native.activeGoalTurn || !native.steerGoal || owner.claims.has(sessionId) || !owner.ready(sessionId)
  ) {
    return false
  }
  owner.claims.add(sessionId)
  try {
    const prior = channelGoalSource(owner.store.snapshot(), job.id)
    if (!prior?.turnId) return false
    const turn = await native.activeGoalTurn(sessionId, prior.turnId)
    if (!turn) return false
    const parent = await owner.store.mutate(state => claimChannelGoalSteer(state, job.id, turn, prior.id))
    if (!parent) return false
    const source = owner.store.snapshot().inputs[prior.recordId]?.input.source.event
    if (!source) return true
    const message = record.input, event = message.source.event
    const base = await owner.access()?.messageContext?.(message, record.addressing)
      .catch(() => undefined) ?? channelMessageContext(message, record.addressing)
    const enriched = await owner.memoryContext?.(record, sessionId, base) ?? base
    const context = { ...enriched, mentionedBot: record.mentionedBot === true }
    const captured = owner.store.snapshot(), binding = job.bindingId ? captured.bindings[job.bindingId] : undefined
    const defaults = channelReplyDefaults(captured.policy, event, binding)
    const result = await native.steerGoal(
      source,
      prior.turnId,
      async () => {
        const state = owner.store.snapshot(), current = state.jobs[job.id]
        const b = job.bindingId ? state.bindings[job.bindingId] : undefined
        const input = current && state.inputs[current.recordId]
        const takeover = state.liveTakeovers[sessionId]
        const previous = state.jobs[prior.id]
        const previousEvent = previous && state.inputs[previous.recordId]?.input.source.event
        return current?.state === 'dispatching' && current.steeredInto === turn && current.steerParent === parent.id
          && state.jobs[parent.id]?.state === 'running' && state.jobs[parent.id]?.turnId === turn
          && previous?.state === 'completed' && previous.turnId === prior.turnId && previous.bindingId === job.bindingId
          && !!previousEvent && previousEvent.messageId === source.messageId
          && sameChannelPrincipal(previousEvent, source)
          && b?.state === 'active' && b.mode === 'deliver' && b.sessionId === sessionId
          && !!input?.accepted && !!input.routed && state.policy.enabled && channelDispatchAllowed(state, event)
          && !channelRuntimeSwitchBlocksJob(state, current)
          && (!takeover || ['finished', 'abandoned'].includes(takeover.state))
          && !['dispatching', 'unknown'].includes(state.continuations[sessionId]?.intent?.state ?? '')
          && !Object.values(state.jobs).some(other =>
            other.sessionId === sessionId && other.id !== current.id
            && other.id !== parent.id && channelJobBlocks(state, other)
          )
          && sameChannelConversationSender(source, event)
          && !ChannelConversationStore.logicalSourceFenced(state, sessionId)
      },
      job.id,
      message,
      sessionId,
      turn,
      owner.signal,
      { ...defaults, enabled: false },
      context,
    )
    await owner.store.mutate(state => {
      const current = state.jobs[job.id]
      if (!current || current.state !== 'dispatching' || current.steeredInto !== turn) return
      if (result.state === 'rejected') {
        current.state = 'queued'
        current.steerRejectedTurn = turn
        delete current.turnId
        delete current.steeredInto
        delete current.steerParent
        delete current.finalDeliveryEnabled
        delete state.jobs[parent.id]
      } else {
        current.state = result.state === 'accepted' ? 'running' : result.state
        if (result.state === 'failed' || result.state === 'reconciliation-required') current.failureNotice ??= 'pending'
        if (result.code) current.code = result.code
      }
    })
    return true
  } finally {
    owner.claims.delete(sessionId)
  }
}

export async function reconcileChannelJob(
  store: ChannelConversationStore,
  native: Native,
  job: ChannelConversationJob,
  record: ChannelConversationInput,
  profileId: string,
): Promise<void> {
  if (job.steeredInto) {
    const reserved = job.sessionId && native.steerObserved && await store.mutate(state => {
      const current = state.jobs[job.id]
      if (
        current?.state !== 'reconciliation-required' || current.steeredInto !== job.steeredInto
        || current.steerReadbackAt !== undefined && Date.now() - current.steerReadbackAt < 30_000
      ) return false
      current.steerReadbackAt = Date.now()
      return true
    })
    if (reserved && await native.steerObserved!(job.id, job.sessionId!, job.steeredInto)) {
      await store.mutate(state => {
        const current = state.jobs[job.id]
        if (
          current?.state === 'reconciliation-required' && current.steeredInto === job.steeredInto
          && current.sessionId === job.sessionId && current.steerParent === job.steerParent
        ) {
          current.state = 'running'
          delete current.code
        }
      })
    }
    return
  }
  if (
    job.code === 'CONTINUATION_EFFECT_UNCERTAIN' || job.code === 'CONTINUATION_BUSINESS_TURN_PENDING'
    || job.code === 'CONFIRMED_PROVIDER_RECOVERY_UNCERTAIN'
    || job.sessionId && store.snapshot().continuations[job.sessionId]?.intent?.state === 'unknown'
  ) return
  if (job.turnId && job.sessionId) {
    await store.mutate(state => {
      state.jobs[job.id]!.state = 'running'
    })
  } else if (job.code !== 'NATIVE_OPERATION_UNAVAILABLE_AFTER_RESTART') {
    const recovered = await native.reconcile(job.id)
    await store.mutate(state => {
      const current = state.jobs[job.id]!
      current.state = recovered.state
      if (recovered.sessionId) current.sessionId = recovered.sessionId
      if (recovered.turnId) current.turnId = recovered.turnId
      if (recovered.code) current.code = recovered.code
      if (job.autoCreate && recovered.sessionId) {
        attachCreatedChannelBinding(state, current, record, recovered.sessionId, profileId)
      }
    })
  }
}

export async function steerChannelQueued(
  owner: {
    store: ChannelConversationStore
    access: ChannelConversationConsumerInput['access']
    signal: AbortSignal
    claims: Set<string>
    ready(sessionId: string): boolean
    memoryContext?(
      record: ChannelConversationInput,
      sessionId: string,
      context: ReturnType<typeof channelMessageContext>,
    ): Promise<ReturnType<typeof channelMessageContext>>
  },
  job: ChannelConversationJob,
  record: ChannelConversationInput,
  native: Native,
): Promise<void> {
  const sessionId = job.sessionId
  if (
    !sessionId || !native.steer || owner.claims.has(sessionId) || !owner.ready(sessionId)
    || !channelSteerParent(owner.store.snapshot(), job.id)
  ) return
  owner.claims.add(sessionId)
  try {
    const message = record.input, event = message.source.event
    const baseContext = await owner.access()?.messageContext?.(message, record.addressing)
      .catch(() => undefined) ?? channelMessageContext(message, record.addressing)
    const parent = await owner.store.mutate(state => claimChannelSteer(state, job.id))
    if (!parent?.turnId) return
    const enrichedContext = await owner.memoryContext?.(record, sessionId, baseContext) ?? baseContext
    const context = { ...enrichedContext, mentionedBot: record.mentionedBot === true }
    const targetTurn = parent.turnId
    const captured = owner.store.snapshot(), binding = job.bindingId ? captured.bindings[job.bindingId] : undefined
    const defaults = channelReplyDefaults(captured.policy, event, binding)
    const result = await native.steer(job.id, message, sessionId, targetTurn, owner.signal, {
      ...defaults,
      enabled: parent.finalDeliveryEnabled === true && captured.policy.enabled && captured.policy.autoReply
        && binding?.state === 'active' && binding.autoReply,
    }, context)
    await owner.store.mutate(state => {
      const current = state.jobs[job.id]
      if (!current || current.state !== 'dispatching' || current.steeredInto !== targetTurn) return
      if (result.state === 'rejected') {
        current.state = 'queued'
        current.steerRejectedTurn = targetTurn
        delete current.turnId
        delete current.steeredInto
        delete current.steerParent
        delete current.finalDeliveryEnabled
        delete current.code
      } else {
        current.state = result.state === 'accepted' ? 'running' : result.state
        if (result.state === 'failed' || result.state === 'reconciliation-required') current.failureNotice ??= 'pending'
        if (result.code) current.code = result.code
        else delete current.code
      }
    })
  } finally {
    owner.claims.delete(sessionId)
  }
}
