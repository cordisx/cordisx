import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ChannelConversationJob, ChannelConversationState } from './channel-conversation-store.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const itemTypes = new Set([
  'userMessage',
  'reasoning',
  'plan',
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'webSearch',
  'imageView',
  'enteredReviewMode',
  'exitedReviewMode',
  'contextCompaction',
])

/** Only a complete, structurally valid turn with one user input can be silent. */
export function isSilentReactionTurn(items: readonly Record<string, unknown>[]): boolean {
  return items.every(item => typeof item.type === 'string' && itemTypes.has(item.type))
    && items.filter(item => item.type === 'userMessage').length === 1
    && items.some(item => item.type === 'userMessage' && Array.isArray(item.content))
}

/** Recheck the attributed adapter reaction and its independent turn before committing. */
export function isIndependentChannelReaction(
  state: ChannelConversationState,
  job: ChannelConversationJob,
  source: ChannelEventRef,
): boolean {
  const record = state.inputs[job.recordId], input = record?.input, event = input?.source.event
  if (
    !record?.persisted || !record.accepted || !record.routed || !input || !event?.actor
    || input.contract !== 'cordisx.channel-user-input/v1' || input.schemaVersion !== 1 || input.role !== 'user'
    || input.source.kind !== 'channel' || event.adapterId !== 'feishu' || !isDeepStrictEqual(event, source)
    || job.steeredInto || job.steerParent
  ) return false
  if (Object.values(state.jobs).some(other => other.steerParent === job.id && other.steeredInto === job.turnId)) {
    return false
  }
  if (
    input.content.length !== 1 || input.content[0]?.type !== 'text'
    || event.actor.adapterId !== event.adapterId || event.actor.accountId !== event.accountId
    || event.actor.tenantId !== event.tenantId || !event.actor.userId || !event.messageId
  ) return false
  try {
    const value = object(JSON.parse(input.content[0].text)), message = object(value.botMessage)
    const target = object(message.target), time = Date.parse(input.receivedAt)
    if (
      value.kind !== 'human-reaction' || !['added', 'removed'].includes(String(value.action))
      || typeof value.emojiType !== 'string' || !/^[A-Za-z0-9_]{1,64}$/u.test(value.emojiType)
      || message.messageId !== event.messageId || typeof message.text !== 'string' || !Number.isFinite(time)
      || ['adapterId', 'accountId', 'tenantId', 'conversationId', 'threadId', 'kind', 'semantics']
        .some(key => target[key] !== event[key as keyof typeof event])
    ) return false
    const digest = createHash('sha256').update(JSON.stringify([
      event.messageId,
      event.actor.userId,
      value.emojiType,
      value.action,
      time,
    ])).digest('hex')
    return event.eventId === `reaction:${digest}`
  } catch {
    return false
  }
}
