import type { ChannelRichtextBlockV3, ChannelRichtextInlineV3 } from './outbound-richtext-v3.js'
import type { ChannelStoreState, StoredOutboxRecord } from './store.js'
import type {
  ChannelContentBlock,
  ChannelConversationRef,
  ChannelOutboundSourceSession,
  ChannelTenantRef,
} from './types.js'
import { sanitizedThread } from './runtime-validation.js'

export interface ChannelTransportActivity {
  readonly conversation: ChannelConversationRef
  readonly id: string
  readonly direction: 'incoming' | 'outgoing'
  readonly state:
    | 'received'
    | 'queued'
    | 'processing'
    | 'retrying'
    | 'permission-pending'
    | 'denied'
    | 'sent'
    | 'failed'
    | 'cancelled'
    | 'unknown'
  readonly occurredAt: string
  readonly text: string
  readonly actorId?: string
  readonly eventId?: string
  readonly externalMessageId?: string
  readonly replyToMessageId?: string
  readonly sessionId?: string
  readonly sourceSession?: ChannelOutboundSourceSession
  readonly code?: string
}

const same = (left: ChannelConversationRef, right: ChannelTenantRef & { readonly conversationId?: string }) =>
  left.adapterId === right.adapterId && left.accountId === right.accountId && left.tenantId === right.tenantId
  && (right.conversationId === undefined || left.conversationId === right.conversationId)

function mediaLabel(type: string): string {
  switch (type) {
    case 'image':
      return '[图片]'
    case 'file':
      return '[文件]'
    case 'audio':
      return '[语音]'
    case 'video':
      return '[视频]'
    default:
      return '[附件]'
  }
}

function inboxAttachmentLabel(mediaType: string): string {
  const lower = mediaType.toLowerCase()
  if (lower.startsWith('image/')) return '[图片]'
  if (lower.startsWith('audio/')) return '[语音]'
  if (lower.startsWith('video/')) return '[视频]'
  return '[文件]'
}

function formatInlineCode(text: string): string {
  const runs = text.match(/`+/gu) ?? []
  const delimiter = '`'.repeat(Math.max(0, ...runs.map(run => run.length)) + 1)
  const pad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' '))
  return `${delimiter}${pad ? ' ' : ''}${text}${pad ? ' ' : ''}${delimiter}`
}

function formatCodeBlock(text: string, language?: string): string {
  const runs = text.match(/`+/gu) ?? []
  const fence = '`'.repeat(Math.max(3, ...runs.map(run => run.length + 1)))
  const lang = language ? language.toLowerCase() : ''
  return `${fence}${lang}\n${text}\n${fence}`
}

function formatStyledText(text: string, style: 'plain' | 'strong' | 'emphasis' | 'code'): string {
  if (!text) return ''
  switch (style) {
    case 'strong':
      return `**${text}**`
    case 'emphasis':
      return `*${text}*`
    case 'code':
      return formatInlineCode(text)
    default:
      return text
  }
}

function formatRichtextNode(node: ChannelRichtextInlineV3): string {
  switch (node.type) {
    case 'text':
      return formatStyledText(node.text, node.style)
    case 'mention':
      return `@${node.userId}`
    case 'link':
      return `[${node.text}](${node.url})`
    case 'image':
      return '[图片]'
  }
}

function formatRichtextBlock(block: ChannelRichtextBlockV3): string {
  if (!('type' in block)) {
    return formatStyledText(block.text, block.style)
  }
  switch (block.type) {
    case 'paragraph':
      return block.nodes.map(formatRichtextNode).join('')
    case 'code':
      return formatCodeBlock(block.text, block.language)
    case 'inline-code':
      return formatInlineCode(block.text)
  }
}

function extractInboxDisplayText(blocks: readonly ChannelContentBlock[]): string {
  const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')
  if (text.trim().length > 0) return text
  return blocks
    .filter(block => block.type !== 'text')
    .map(block => block.type === 'attachment' ? inboxAttachmentLabel(block.mediaType) : '[附件]')
    .join('\n')
}

export function extractOutboxDisplayText(record: StoredOutboxRecord): string {
  if (record.text.trim().length > 0) return record.text
  if (record.content) {
    let extracted = ''
    switch (record.content.type) {
      case 'text':
        extracted = record.content.text
        break
      case 'card':
        extracted = [record.content.title, record.content.body].filter(Boolean).join('\n\n')
        break
      case 'richtext':
        extracted = record.content.blocks
          .map(formatRichtextBlock)
          .filter(part => part.trim().length > 0)
          .join('\n\n')
        break
      case 'image':
      case 'file':
      case 'audio':
      case 'video':
        extracted = mediaLabel(record.content.type)
        break
    }
    if (extracted.trim().length > 0) return extracted
  }
  if (record.questionCard) {
    const question = record.questionCard.question.trim()
    const options = record.questionCard.options.map(option => option.trim()).filter(Boolean)
    const formatted = [question, options.length > 0 ? options.map(option => `- ${option}`).join('\n') : '']
      .filter(Boolean)
      .join('\n\n')
    if (formatted.length > 0) return formatted
  }
  if (record.fallback?.mode === 'text' && record.fallback.text.trim().length > 0) {
    return record.fallback.text
  }
  if (record.media) {
    return mediaLabel(record.media.type)
  }
  return ''
}

/** Launcher management reads actual transport facts, never task text or recalled handles. */
export function conversationReadback(
  state: ChannelStoreState,
  ref: ChannelTenantRef & { readonly conversationId?: string },
): {
  readonly revision: number
  readonly entries: readonly ChannelTransportActivity[]
} {
  if (ref.conversationId !== undefined) {
    sanitizedThread({
      ...ref,
      kind: 'group',
      conversationId: ref.conversationId,
      threadId: ref.conversationId,
      semantics: 'conversation',
    })
  }
  const entries: ChannelTransportActivity[] = []
  for (const record of Object.values(state.inbox)) {
    const event = record.envelope.input.source.event
    if (!same(event, ref)) continue
    entries.push({
      conversation: {
        adapterId: event.adapterId,
        accountId: event.accountId,
        tenantId: event.tenantId,
        conversationId: event.conversationId,
        kind: event.kind,
      },
      id: record.recordId,
      direction: 'incoming',
      state: record.status === 'applied' ? 'received' : record.status === 'dead-letter' ? 'failed' : record.status,
      occurredAt: record.receivedAt,
      text: extractInboxDisplayText(record.envelope.input.content),
      ...(event.actor === undefined ? {} : { actorId: event.actor.userId }),
      eventId: event.eventId,
      ...(event.messageId === undefined ? {} : { externalMessageId: event.messageId }),
      ...(event.semantics !== 'conversation' && event.threadId && event.threadId !== event.conversationId
        ? { replyToMessageId: event.threadId }
        : {}),
      ...(record.errorCode === undefined ? {} : { code: record.errorCode }),
    })
  }
  for (const record of Object.values(state.outbox)) {
    if (!same(record.target, ref)) continue
    entries.push({
      conversation: {
        adapterId: record.target.adapterId,
        accountId: record.target.accountId,
        tenantId: record.target.tenantId,
        conversationId: record.target.conversationId,
        kind: record.target.kind,
      },
      id: record.deliveryId,
      direction: 'outgoing',
      state: record.status === 'dead-letter'
        ? 'failed'
        : record.status === 'sent' && !record.externalMessageId
        ? 'unknown'
        : record.status,
      occurredAt: record.createdAt,
      text: extractOutboxDisplayText(record),
      ...(record.externalMessageId === undefined ? {} : { externalMessageId: record.externalMessageId }),
      ...(record.target.semantics !== 'conversation' && record.target.threadId
          && record.target.threadId !== record.target.conversationId
        ? { replyToMessageId: record.target.threadId }
        : {}),
      ...(record.sourceSession !== undefined
        ? { sessionId: record.sourceSession.sessionId, sourceSession: structuredClone(record.sourceSession) }
        : record.caller.source === 'cordisx:native-channel' && record.caller.pluginId === 'host-channel-tools'
            && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(record.caller.generation)
        ? { sessionId: record.caller.generation }
        : {}),
      ...(record.errorCode === undefined ? {} : { code: record.errorCode }),
    })
  }
  return {
    revision: state.revision,
    entries: entries.sort((left, right) =>
      right.occurredAt.localeCompare(left.occurredAt) || left.id.localeCompare(right.id)
    ),
  }
}

export function localConversationRefs(
  state: ChannelStoreState,
  ref: Omit<ChannelConversationRef, 'conversationId' | 'kind'>,
): readonly ChannelConversationRef[] {
  const result = new Map<string, ChannelConversationRef>()
  const add = (target: ChannelConversationRef) => {
    if (target.adapterId !== ref.adapterId || target.accountId !== ref.accountId || target.tenantId !== ref.tenantId) {
      return
    }
    result.set(target.conversationId, { ...ref, conversationId: target.conversationId, kind: target.kind })
  }
  for (const record of Object.values(state.inbox)) add(record.envelope.input.source.event)
  for (const record of Object.values(state.outbox)) add(record.target)
  return [...result.values()]
}
