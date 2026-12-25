import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ChannelConversationAccess } from './channel-conversation-access.js'
import type { ChannelConversationJob, ChannelConversationState } from './channel-conversation-store.js'
import { CALLER } from './channel-conversation-consumer-contract.js'
import { channelDispatchAllowed } from './channel-group-access.js'
import { channelExact, channelRecord } from './channel-conversation-policy.js'
import { identity, sameConversation } from './channel-conversation-refs.js'
import { channelRuntimeSwitchAuthorized } from './channel-runtime-switch-authority.js'
import { sameChannelPrincipal } from './channel-source-principal.js'

/** Read only the prior sender's acknowledged Channel exchanges, never an arbitrary native transcript. */
export function channelRuntimeSwitchHistory(
  state: ChannelConversationState,
  access: ChannelConversationAccess | undefined,
  event: ChannelEventRef,
  targetSessionId: string,
  value: unknown,
) {
  const args = channelRecord(value)
  channelExact(args, ['limit', 'beforeSequence'])
  const limit = args.limit ?? 8
  if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 20) throw new Error('INVALID_CURSOR')
  if (
    !event.actor?.userId || event.actor.adapterId !== event.adapterId || event.actor.accountId !== event.accountId
    || event.actor.tenantId !== event.tenantId || !state.policy.enabled || !channelDispatchAllowed(state, event)
  ) throw new Error('RUNTIME_SWITCH_HISTORY_UNAVAILABLE')
  const matches = Object.values(state.runtimeSwitches ?? {}).filter(intent => {
    const original = state.inputs[intent.recordId]?.input.source.event
    return intent.targetSessionId === targetSessionId && intent.bindingCommitted === true
      && ['dispatching', 'applied'].includes(intent.state) && !!original && sameChannelPrincipal(original, event)
      && channelRuntimeSwitchAuthorized(state, intent)
  })
  if (
    matches.length !== 1 || !access
    || !access.accounts().some(account =>
      account.state === 'ready' && account.ref.adapterId === event.adapterId
      && account.ref.accountId === event.accountId && account.ref.tenantId === event.tenantId
    )
  ) throw new Error('RUNTIME_SWITCH_HISTORY_UNAVAILABLE')
  const intent = matches[0]!, source = state.inputs[intent.recordId]!, binding = state.bindings[intent.sourceBindingId]!
  const before = args.beforeSequence ?? source.sequence
  if (!Number.isSafeInteger(before) || Number(before) < 1 || Number(before) > source.sequence) {
    throw new Error('INVALID_CURSOR')
  }
  const steeredParents = new Set(Object.values(state.jobs).flatMap(job => job.steerParent ? [job.steerParent] : []))
  const bySequence = new Map<number, {
    job: ChannelConversationJob
    prior: ChannelEventRef
    mode: 'auto' | 'agent'
    text: string
    inputTruncated: boolean
    attachmentsOmitted: boolean
  }[]>()
  for (const job of Object.values(state.jobs)) {
    const record = state.inputs[job.recordId], prior = record?.input.source.event, target = job.replyTarget
    if (
      job.bindingId !== intent.sourceBindingId || job.sessionId !== intent.sourceSessionId || job.state !== 'completed'
      || !job.turnId || job.steeredInto || steeredParents.has(job.id)
      || !record?.persisted || !record.accepted || !record.routed
      || record.sequence < binding.fromSequence || record.sequence >= Number(before)
      || record.input.contract !== 'cordisx.channel-user-input/v1' || record.input.schemaVersion !== 1
      || record.input.role !== 'user' || record.input.source.kind !== 'channel'
      || !prior?.actor?.userId || prior.eventId.startsWith('reaction:')
      || prior.actor.adapterId !== prior.adapterId || prior.actor.accountId !== prior.accountId
      || prior.actor.tenantId !== prior.tenantId || !sameChannelPrincipal(source.input.source.event, prior)
      || !channelDispatchAllowed(state, prior)
    ) continue
    const autoReplyMode = job.finalDeliveryEnabled === true && !job.terminalDelivery && !!target
      && sameConversation(target, prior) && target.kind === prior.kind
    const agentReplyMode = job.finalDeliveryEnabled === false && ['direct', 'group'].includes(prior.kind)
    if (!autoReplyMode && !agentReplyMode) continue
    const text = record.input.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      .replace(/\0/gu, '')
    if (!text) continue
    const rows = bySequence.get(record.sequence) ?? []
    rows.push({
      job,
      prior,
      mode: autoReplyMode ? 'auto' : 'agent',
      text: text.slice(0, 2048),
      inputTruncated: text.length > 2048,
      attachmentsOmitted: record.input.content.some(part => part.type !== 'text'),
    })
    bySequence.set(record.sequence, rows)
  }
  const candidates = [...bySequence.entries()].filter(([, rows]) => rows.length === 1)
    .map(([sequence, rows]) => ({ sequence, ...rows[0]! }))
    .sort((left, right) => right.sequence - left.sequence)
  const scanned = candidates.slice(0, 64)
  const autoItems = scanned.filter(item => item.mode === 'auto')
  const agentItems = scanned.filter(item => item.mode === 'agent')
  const autoReplies = autoItems.length
    ? access.runtime.confirmedDeliveryTexts(
      autoItems.map(({ job }) => ({
        id: `delivery:${identity([job.id, state.inputs[job.recordId]!.input.source.event])}`,
        target: job.replyTarget!,
      })),
      CALLER,
    )
    : []
  const agentReplies = agentItems.length
    ? access.runtime.confirmedSessionDeliveryTexts?.(
      agentItems.map(({ job, prior }) => ({
        sessionId: intent.sourceSessionId,
        turnId: job.turnId!,
        target: prior,
      })),
    ) ?? []
    : []
  let autoIndex = 0
  let agentIndex = 0
  const replies = scanned.map(item => item.mode === 'auto' ? autoReplies[autoIndex++] : agentReplies[agentIndex++])
  const entries: {
    sequence: number
    user: string
    assistant: string
    truncated: boolean
    attachmentsOmitted: boolean
  }[] = []
  let consumed = 0
  for (const candidate of scanned) {
    const reply = replies[consumed++]
    if (reply) {
      entries.push({
        sequence: candidate.sequence,
        user: candidate.text,
        assistant: reply.text,
        truncated: candidate.inputTruncated || reply.truncated,
        attachmentsOmitted: candidate.attachmentsOmitted,
      })
    }
    if (entries.length === Number(limit)) break
  }
  const next = consumed < candidates.length ? scanned[consumed - 1]?.sequence : undefined
  return {
    status: 'ok' as const,
    sourceSessionId: intent.sourceSessionId,
    coverage: 'confirmed-channel-exchanges' as const,
    historyComplete: false,
    entries: entries.reverse(),
    ...(next === undefined ? {} : { nextBeforeSequence: next }),
  }
}
