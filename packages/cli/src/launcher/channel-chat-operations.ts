import { randomBytes } from 'node:crypto'
import type { ChannelEventRef, ChannelTenantRef, ChannelThreadRef } from '@cordisx/channel-runtime'
import type { FeishuSdkChannel } from './feishu-adapter.js'

export interface ChannelChatCapabilities {
  readonly reactions: boolean
  readonly mediaUpload: boolean
  readonly reply: boolean
}

export interface ChannelChatReactionSummary {
  readonly emojiType: string
  readonly count: number
  readonly reactionId?: string
  readonly bySelf?: boolean
}

export type ChannelChatReactionInput =
  | { readonly action: 'add'; readonly emojiType: string }
  | { readonly action: 'remove'; readonly reactionId: string }

export interface ChannelChatReactionResult {
  readonly action: 'add' | 'remove'
  readonly emojiType?: string
  readonly reactionId: string
}

export interface ChannelChatMediaAttachment {
  readonly name: string
  readonly mimeType: string
  readonly bytes: Buffer
  readonly kind: 'image' | 'file'
}

export interface ChannelChatSentAttachment {
  readonly name: string
  readonly kind: 'image' | 'file'
  readonly messageId?: string
}

export class ChannelChatOperationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ChannelChatOperationError'
  }
}

type FeishuUploadFileType = 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream'

const FEISHU_ADAPTERS = new Set(['feishu', 'lark'])

export function resolveFeishuFileType(name: string, mimeType: string): FeishuUploadFileType {
  const lowerName = name.toLowerCase()
  const lowerMime = mimeType.toLowerCase().split(';')[0]?.trim() ?? ''
  if (lowerMime === 'application/pdf' || lowerName.endsWith('.pdf')) return 'pdf'
  if (
    lowerMime === 'application/msword'
    || lowerMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    || lowerName.endsWith('.doc')
    || lowerName.endsWith('.docx')
  ) return 'doc'
  if (
    lowerMime === 'application/vnd.ms-excel'
    || lowerMime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    || lowerName.endsWith('.xls')
    || lowerName.endsWith('.xlsx')
  ) return 'xls'
  if (
    lowerMime === 'application/vnd.ms-powerpoint'
    || lowerMime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    || lowerName.endsWith('.ppt')
    || lowerName.endsWith('.pptx')
  ) return 'ppt'
  if (lowerMime === 'video/mp4' || lowerName.endsWith('.mp4')) return 'mp4'
  if (lowerMime === 'audio/opus' || lowerName.endsWith('.opus')) return 'opus'
  return 'stream'
}

function extractUploadKey(raw: unknown, keyField: 'image_key' | 'file_key'): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec[keyField] === 'string' && rec[keyField]) return rec[keyField] as string
  const nested = rec.data
  if (nested && typeof nested === 'object') {
    const nestedKey = (nested as Record<string, unknown>)[keyField]
    if (typeof nestedKey === 'string' && nestedKey) return nestedKey
  }
  return undefined
}

/**
 * Channel Chat operations (capabilities, reactions, and media attachment uploads)
 * bound strictly to the active account's live SDK channel.
 */
export function channelChatOperations(
  channelFor: (ref: ChannelTenantRef) => FeishuSdkChannel | undefined,
  current: () => boolean,
) {
  const liveFeishuChannel = (ref: ChannelTenantRef): FeishuSdkChannel | undefined => {
    if (!current() || !FEISHU_ADAPTERS.has(ref.adapterId)) return undefined
    const channel = channelFor(ref)
    return channel?.rawClient ? channel : undefined
  }

  return {
    chatCapabilities(ref: ChannelTenantRef): ChannelChatCapabilities {
      const channel = liveFeishuChannel(ref)
      const imV1 = channel?.rawClient?.im?.v1
      return {
        reactions: typeof imV1?.messageReaction?.create === 'function'
          && typeof imV1?.messageReaction?.delete === 'function',
        mediaUpload: typeof imV1?.image?.create === 'function'
          && typeof imV1?.file?.create === 'function'
          && typeof imV1?.message?.create === 'function',
        reply: true,
      }
    },

    async chatReaction(
      event: ChannelEventRef,
      input: ChannelChatReactionInput,
    ): Promise<ChannelChatReactionResult> {
      const channel = liveFeishuChannel(event)
      const reactionApi = channel?.rawClient?.im?.v1?.messageReaction
      if (typeof reactionApi?.create !== 'function' || typeof reactionApi?.delete !== 'function') {
        throw new ChannelChatOperationError(
          'CHANNEL_UNSUPPORTED',
          'Reactions are not supported for this channel connection',
        )
      }
      if (!event.messageId) {
        throw new ChannelChatOperationError('INVALID_REQUEST', 'messageId is required')
      }
      if (input.action === 'add') {
        const result = await reactionApi.create({
          path: { message_id: event.messageId },
          data: { reaction_type: { emoji_type: input.emojiType } },
        })
        if (result.code !== 0) {
          throw new ChannelChatOperationError(
            'CHANNEL_REACTION_FAILED',
            result.msg || `Failed to add reaction (code ${result.code ?? 'unknown'})`,
          )
        }
        const reactionId = result.data?.reaction_id
        if (!reactionId) {
          throw new ChannelChatOperationError('CHANNEL_REACTION_FAILED', 'Channel did not return reactionId')
        }
        return { action: 'add', emojiType: input.emojiType, reactionId }
      }
      const result = await reactionApi.delete({
        path: { message_id: event.messageId, reaction_id: input.reactionId },
      })
      if (result.code !== 0) {
        throw new ChannelChatOperationError(
          'CHANNEL_REACTION_FAILED',
          result.msg || `Failed to remove reaction (code ${result.code ?? 'unknown'})`,
        )
      }
      return { action: 'remove', reactionId: input.reactionId }
    },

    async chatListReactions(
      event: ChannelEventRef,
      messageId: string,
    ): Promise<readonly ChannelChatReactionSummary[] | undefined> {
      const channel = liveFeishuChannel(event)
      const listApi = channel?.rawClient?.im?.v1?.messageReaction?.list
      if (typeof listApi !== 'function' || !messageId) return undefined
      try {
        const response = await listApi({
          path: { message_id: messageId },
          params: { page_size: 50, user_id_type: 'open_id' },
        })
        if (response.code !== 0 || !Array.isArray(response.data?.items)) return undefined
        const grouped = new Map<string, { count: number; reactionId?: string; bySelf?: boolean }>()
        const botOpenId = channel?.botIdentity?.openId
        for (const item of response.data.items) {
          const emojiType = item.reaction_type?.emoji_type
          if (typeof emojiType !== 'string' || !emojiType) continue
          const entry = grouped.get(emojiType) ?? { count: 0 }
          entry.count += 1
          const op = item.operator
          const isSelf = op?.operator_type === 'app'
            && (op.operator_id === event.accountId || (botOpenId !== undefined && op.operator_id === botOpenId))
          if (isSelf && typeof item.reaction_id === 'string' && item.reaction_id) {
            entry.bySelf = true
            entry.reactionId = item.reaction_id
          }
          grouped.set(emojiType, entry)
        }
        return [...grouped.entries()].map(([emojiType, entry]) => ({
          emojiType,
          count: entry.count,
          ...(entry.reactionId !== undefined ? { reactionId: entry.reactionId } : {}),
          ...(entry.bySelf ? { bySelf: true } : {}),
        }))
      } catch {
        return undefined
      }
    },

    async chatSendMedia(
      target: ChannelThreadRef,
      attachments: readonly ChannelChatMediaAttachment[],
    ): Promise<readonly ChannelChatSentAttachment[]> {
      const channel = liveFeishuChannel(target)
      const imV1 = channel?.rawClient?.im?.v1
      if (
        typeof imV1?.image?.create !== 'function'
        || typeof imV1?.file?.create !== 'function'
        || typeof imV1?.message?.create !== 'function'
        || typeof imV1?.message?.reply !== 'function'
      ) {
        throw new ChannelChatOperationError(
          'CHANNEL_UNSUPPORTED',
          'Media attachment upload is not supported for this channel connection',
        )
      }
      const sent: ChannelChatSentAttachment[] = []
      const receiveIdType = target.conversationId.startsWith('ou_') ? 'open_id' : 'chat_id'
      for (const attachment of attachments) {
        let msgType: 'image' | 'file'
        let content: string
        if (attachment.kind === 'image') {
          const uploaded = await imV1.image.create({
            data: { image_type: 'message', image: attachment.bytes },
          })
          const imageKey = extractUploadKey(uploaded, 'image_key')
          if (!imageKey) {
            throw new ChannelChatOperationError(
              'MEDIA_UPLOAD_FAILED',
              `Failed to upload image "${attachment.name}"`,
            )
          }
          msgType = 'image'
          content = JSON.stringify({ image_key: imageKey })
        } else {
          const fileType = resolveFeishuFileType(attachment.name, attachment.mimeType)
          const uploaded = await imV1.file.create({
            data: { file_type: fileType, file_name: attachment.name, file: attachment.bytes },
          })
          const fileKey = extractUploadKey(uploaded, 'file_key')
          if (!fileKey) {
            throw new ChannelChatOperationError(
              'MEDIA_UPLOAD_FAILED',
              `Failed to upload file "${attachment.name}"`,
            )
          }
          msgType = 'file'
          content = JSON.stringify({ file_key: fileKey })
        }
        const uuid = randomBytes(16).toString('hex')
        const response = target.semantics !== 'conversation'
          ? await imV1.message.reply({
            path: { message_id: target.threadId },
            data: { msg_type: msgType, content, uuid, reply_in_thread: target.semantics === 'topic' },
          })
          : await imV1.message.create({
            params: { receive_id_type: receiveIdType },
            data: { receive_id: target.conversationId, msg_type: msgType, content, uuid },
          })
        if (response.code !== 0) {
          throw new ChannelChatOperationError(
            'CHANNEL_SEND_FAILED',
            response.msg
              || `Failed to send ${attachment.kind} "${attachment.name}" (code ${response.code ?? 'unknown'})`,
          )
        }
        const messageId = response.data?.message_id
        sent.push({
          name: attachment.name,
          kind: attachment.kind,
          ...(messageId ? { messageId } : {}),
        })
      }
      return sent
    },
  }
}
