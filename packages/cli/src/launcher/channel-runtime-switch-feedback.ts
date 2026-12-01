import { isDeepStrictEqual } from 'node:util'
import { channelDispatchAllowed } from './channel-group-access.js'
import { channelPolicyAllows } from './channel-conversation-policy.js'
import type { ChannelConversationAccess } from './channel-conversation-access.js'
import type { ChannelConversationStore } from './channel-conversation-store.js'
import type { ChannelRuntimeSwitchReactionPhase, ChannelRuntimeSwitchState } from './channel-runtime-switch-records.js'

const phaseFor = (state: ChannelRuntimeSwitchState): ChannelRuntimeSwitchReactionPhase =>
  state === 'queued' ? 'received' : state === 'dispatching' ? 'switching' : state
const emoji: Record<ChannelRuntimeSwitchReactionPhase, string> = {
  received: 'Get',
  switching: 'OnIt',
  applied: 'DONE',
  failed: 'CrossMark',
  unknown: 'OneSecond',
}

/** Switch feedback is advisory and never decides or retries a runtime effect. */
export class ChannelRuntimeSwitchFeedback {
  private readonly pending = new Map<string, Promise<void>>()
  constructor(
    private readonly input: {
      store: Pick<ChannelConversationStore, 'snapshot' | 'mutate'>
      access: () => ChannelConversationAccess | undefined
      signal: AbortSignal
      report?: (code: string) => void
      reactionFor?: (phase: ChannelRuntimeSwitchReactionPhase) => Promise<string | undefined>
    },
  ) {}

  update(id: string): Promise<void> {
    const existing = this.pending.get(id)
    // A state transition can arrive while the preceding reaction is in flight. Re-read
    // after that attempt settles instead of losing the update or repeating its effect.
    if (existing) return existing.then(() => this.update(id))
    const running = this.run(id).catch(() => {
      try {
        this.input.report?.('CHANNEL_RUNTIME_SWITCH_REACTION_UNAVAILABLE')
      } catch { /* Diagnostics cannot alter the switch. */ }
    }).finally(() => {
      if (this.pending.get(id) === running) this.pending.delete(id)
    })
    this.pending.set(id, running)
    return running
  }

  /** A malformed or unauthorized command has no switch record, but still gets one failure indication. */
  async reject(recordId: string) {
    const snapshot = this.input.store.snapshot(), record = snapshot.inputs[recordId], event = record?.input.source.event
    const access = this.input.access(),
      mapped = this.input.reactionFor ? await this.input.reactionFor('failed') : emoji.failed
    if (
      !record?.persisted || !record.accepted || !record.routed || !event?.messageId || !mapped || !access?.feedbackReact
      || !['feishu', 'lark'].includes(event.adapterId) || !snapshot.policy.enabled
      || !channelDispatchAllowed(snapshot, event) || !channelPolicyAllows(snapshot.policy, 'send', event)
    ) return
    const claimed = await this.input.store.mutate(state => {
      const current = state.inputs[recordId], source = current?.input.source.event
      if (
        !current?.persisted || !current.accepted || !current.routed || !source || !isDeepStrictEqual(source, event)
        || !state.policy.enabled || !channelDispatchAllowed(state, source)
        || !channelPolicyAllows(state.policy, 'send', source)
        || this.input.signal.aborted || this.input.access()?.generation !== access.generation
      ) return false
      current.feedback ??= { since: Date.now(), reactionAttempted: false, waitAttempted: false, replyObserved: false }
      if (current.feedback.completionAttempted) return false
      current.feedback.completionAttempted = true
      return true
    })
    if (!claimed || this.input.signal.aborted || this.input.access()?.generation !== access.generation) return
    const latest = this.input.store.snapshot(), latestEvent = latest.inputs[recordId]?.input.source.event
    if (
      !isDeepStrictEqual(latestEvent, event) || !latest.policy.enabled || !channelDispatchAllowed(latest, event)
      || !channelPolicyAllows(latest.policy, 'send', event)
    ) return
    try {
      await access.feedbackReact(event, mapped)
    } catch { /* The result may be unknown; never repeat it. */ }
  }

  private async run(id: string) {
    while (!this.input.signal.aborted) {
      const snapshot = this.input.store.snapshot(), intent = snapshot.runtimeSwitches?.[id]
      const event = intent && snapshot.inputs[intent.recordId]?.input.source.event
      const access = this.input.access()
      if (
        !intent || !event?.messageId || !access?.feedbackReact || !['feishu', 'lark'].includes(event.adapterId)
        || !snapshot.policy.enabled || !channelDispatchAllowed(snapshot, event)
        || !channelPolicyAllows(snapshot.policy, 'send', event)
      ) return
      const phase = phaseFor(intent.state)
      if (intent.reactions?.[phase]?.attempted) {
        if (intent.reactions[phase]?.receipt) await this.retire(id, phase, access.generation)
        return
      }
      const mapped = this.input.reactionFor ? await this.input.reactionFor(phase) : emoji[phase]
      if (!mapped) return
      const generation = access.generation
      const claimed = await this.input.store.mutate(state => {
        const current = state.runtimeSwitches?.[id],
          source = current && state.inputs[current.recordId]?.input.source.event
        if (
          !current || phaseFor(current.state) !== phase || current.reactions?.[phase]?.attempted || !source
          || !isDeepStrictEqual(source, event)
          || !state.policy.enabled || !channelDispatchAllowed(state, source)
          || !channelPolicyAllows(state.policy, 'send', source)
          || this.input.signal.aborted || this.input.access()?.generation !== generation
        ) return undefined
        current.reactions ??= {}
        const feedback = state.inputs[current.recordId]?.feedback
        const prior = [
          ...Object.values(current.reactions).filter(item => item?.generation === generation && !item.removalAttempted)
            .map(item => item?.receipt),
          feedback?.reaction,
          feedback?.receivedRemovalAttempted ? undefined : feedback?.receivedReaction,
        ].find(item =>
          item && !item.removed && item.emojiType === mapped && access.feedbackOwns?.(event, item.reactionId)
        )
        current.reactions[phase] = { attempted: true, generation, ...(prior ? { receipt: prior } : {}) }
        return { prior }
      })
      if (!claimed) continue
      const latest = this.input.store.snapshot(), current = latest.runtimeSwitches?.[id]
      const latestEvent = current && latest.inputs[current.recordId]?.input.source.event
      if (
        !current || !isDeepStrictEqual(latestEvent, event) || phaseFor(current.state) !== phase
        || !latest.policy.enabled || !channelDispatchAllowed(latest, event)
        || !channelPolicyAllows(latest.policy, 'send', event) || this.input.signal.aborted
        || this.input.access()?.generation !== generation
      ) continue
      let receipt: Awaited<ReturnType<NonNullable<ChannelConversationAccess['feedbackReact']>>> | undefined =
        claimed.prior
      if (!receipt) {
        try {
          receipt = await access.feedbackReact(event, mapped)
        } catch {
          // The platform may have accepted the effect; never retry this phase.
        }
      }
      if (receipt && !this.input.signal.aborted && this.input.access()?.generation === generation) {
        await this.input.store.mutate(state => {
          const saved = state.runtimeSwitches?.[id]?.reactions?.[phase]
          if (saved?.generation === generation) saved.receipt = receipt
        })
        await this.retire(id, phase, generation)
      }
      if (this.input.store.snapshot().runtimeSwitches?.[id]?.state === intent.state) return
    }
  }

  private async retire(id: string, keep: ChannelRuntimeSwitchReactionPhase, generation: string) {
    const access = this.input.access()
    if (!access?.feedbackRemove || access.generation !== generation || this.input.signal.aborted) return
    const snapshot = this.input.store.snapshot(), intent = snapshot.runtimeSwitches?.[id]
    const event = intent && snapshot.inputs[intent.recordId]?.input.source.event
    if (!event || !intent?.reactions?.[keep]?.receipt) return
    const removalAttempted = new Set(
      Object.values(intent.reactions).filter(entry => entry?.removalAttempted)
        .map(entry => entry?.receipt?.reactionId).filter(Boolean),
    )
    for (const [phase, entry] of Object.entries(intent.reactions)) {
      if (
        phase === keep || !entry?.receipt || entry.removalAttempted || entry.generation !== generation
        || entry.receipt.reactionId === intent.reactions[keep]?.receipt?.reactionId
        || removalAttempted.has(entry.receipt.reactionId)
      ) continue
      const reactionId = entry.receipt.reactionId
      const claimed = await this.input.store.mutate(state => {
        const current = state.runtimeSwitches?.[id],
          old = current?.reactions?.[phase as ChannelRuntimeSwitchReactionPhase]
        const source = current && state.inputs[current.recordId]?.input.source.event
        if (
          !old?.receipt || old.receipt.reactionId !== reactionId || old.removalAttempted || !source
          || Object.values(current?.reactions ?? {}).some(item =>
            item?.receipt?.reactionId === reactionId && item.removalAttempted
          )
          || !isDeepStrictEqual(source, event)
          || !state.policy.enabled || !channelDispatchAllowed(state, source)
          || !channelPolicyAllows(state.policy, 'send', source)
          || this.input.signal.aborted || this.input.access()?.generation !== generation
        ) return false
        old.removalAttempted = true
        return true
      })
      if (!claimed) continue
      removalAttempted.add(reactionId)
      try {
        await access.feedbackRemove(event, reactionId)
      } catch { /* An unconfirmed removal is never repeated. */ }
    }
    const feedback = snapshot.inputs[intent.recordId]?.feedback
    const switchIds = new Set(Object.values(intent.reactions).map(entry => entry?.receipt?.reactionId).filter(Boolean))
    for (const receipt of [feedback?.receivedReaction, feedback?.reaction]) {
      if (
        !receipt || receipt.removed || receipt.reactionId === intent.reactions[keep]?.receipt?.reactionId
        || switchIds.has(receipt.reactionId)
        || feedback?.receivedRemovalAttempted && receipt.reactionId === feedback.receivedReaction?.reactionId
        || !access.feedbackOwns?.(event, receipt.reactionId)
      ) continue
      const claimed = await this.input.store.mutate(state => {
        const current = state.runtimeSwitches?.[id],
          source = current && state.inputs[current.recordId]?.input.source.event
        if (
          !current || !source || !isDeepStrictEqual(source, event)
          || current.feedbackRemovals?.includes(receipt.reactionId)
          || !current.reactions?.[keep]?.receipt || !state.policy.enabled || !channelDispatchAllowed(state, source)
          || !channelPolicyAllows(state.policy, 'send', source) || !access.feedbackOwns?.(event, receipt.reactionId)
          || this.input.signal.aborted || this.input.access()?.generation !== generation
        ) return false
        current.feedbackRemovals ??= []
        current.feedbackRemovals.push(receipt.reactionId)
        return true
      })
      if (claimed) {
        try {
          await access.feedbackRemove(event, receipt.reactionId)
        } catch { /* Do not repeat an uncertain removal. */ }
      }
    }
  }
}
