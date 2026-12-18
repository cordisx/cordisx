import type { ChannelEventRef, ChannelTenantRef } from '@cordisx/channel-runtime'
import { ChannelChatOperationError } from '../launcher/channel-chat-operations.js'
import type { ChannelConversationAccess } from '../launcher/channel-conversation-access.js'
import type {
  MeshChannelChatCapabilities,
  MeshChannelConversationKind,
  MeshChannelMessageItem,
  MeshChannelMessageReaction,
  MeshChannelMessageReactionRequest,
  MeshChannelMessageReactionResponse,
} from '../mesh/channel-chat-types.js'
import { bounded, sameTenant } from './local-mesh-channel-chat-helpers.js'

const MAX_TRACKED_MESSAGES = 500
const MAX_REMOTE_REACTION_ENRICH = 8
const REMOTE_REACTION_TIMEOUT_MS = 1_200
const REMOTE_REACTION_CACHE_TTL_MS = 15_000
const FEISHU_MESSAGE_ID_RE = /^om_[A-Za-z0-9_]+$/u
const FEISHU_ADAPTERS = new Set(['feishu', 'lark'])

interface LocalReactionEntry {
  readonly emojiType: string
  readonly reactionId: string
}

interface CachedRemoteReactions {
  readonly expiresAt: number
  readonly reactions: readonly MeshChannelMessageReaction[]
}

/**
 * Bounded per-bridge reaction tracker + short-TTL remote reaction cache.
 * Ensures added/removed reactions appear immediately even when remote reaction-list
 * permission is absent, while keeping `GET .../messages` fast and non-fatal.
 */
export class LocalChannelReactionStore {
  private readonly localByKey = new Map<string, Map<string, LocalReactionEntry>>()
  private readonly remoteCache = new Map<string, CachedRemoteReactions>()

  private key(ref: ChannelTenantRef, conversationId: string, messageId: string): string {
    return JSON.stringify([ref.adapterId, ref.accountId, ref.tenantId, conversationId, messageId])
  }

  recordAdd(ref: ChannelTenantRef, conversationId: string, messageId: string, emojiType: string, reactionId: string) {
    const k = this.key(ref, conversationId, messageId)
    let byReactionId = this.localByKey.get(k)
    if (!byReactionId) {
      byReactionId = new Map()
      this.localByKey.set(k, byReactionId)
      if (this.localByKey.size > MAX_TRACKED_MESSAGES) {
        const oldest = this.localByKey.keys().next().value
        if (oldest !== undefined) this.localByKey.delete(oldest)
      }
    }
    byReactionId.set(reactionId, { emojiType, reactionId })
    this.remoteCache.delete(k)
  }

  recordRemove(ref: ChannelTenantRef, conversationId: string, messageId: string, reactionId: string) {
    const k = this.key(ref, conversationId, messageId)
    const byReactionId = this.localByKey.get(k)
    if (byReactionId) {
      byReactionId.delete(reactionId)
      if (byReactionId.size === 0) this.localByKey.delete(k)
    }
    this.remoteCache.delete(k)
  }

  getLocal(ref: ChannelTenantRef, conversationId: string, messageId: string): readonly LocalReactionEntry[] {
    const byReactionId = this.localByKey.get(this.key(ref, conversationId, messageId))
    return byReactionId ? [...byReactionId.values()] : []
  }

  getCachedRemote(
    ref: ChannelTenantRef,
    conversationId: string,
    messageId: string,
  ): readonly MeshChannelMessageReaction[] | undefined {
    const k = this.key(ref, conversationId, messageId)
    const cached = this.remoteCache.get(k)
    if (!cached) return undefined
    if (Date.now() > cached.expiresAt) {
      this.remoteCache.delete(k)
      return undefined
    }
    return cached.reactions
  }

  setCachedRemote(
    ref: ChannelTenantRef,
    conversationId: string,
    messageId: string,
    reactions: readonly MeshChannelMessageReaction[],
  ): void {
    const k = this.key(ref, conversationId, messageId)
    this.remoteCache.set(k, { expiresAt: Date.now() + REMOTE_REACTION_CACHE_TTL_MS, reactions })
    if (this.remoteCache.size > MAX_TRACKED_MESSAGES) {
      const oldest = this.remoteCache.keys().next().value
      if (oldest !== undefined) this.remoteCache.delete(oldest)
    }
  }
}

export function resolveLocalMeshChannelCapabilities(
  access: ChannelConversationAccess,
  ref: ChannelTenantRef,
): MeshChannelChatCapabilities {
  if (access.chatCapabilities) {
    return access.chatCapabilities(ref)
  }
  const isFeishuLike = FEISHU_ADAPTERS.has(ref.adapterId)
  return {
    reactions: Boolean(isFeishuLike && (access.chatReaction || (access.feedbackReact && access.feedbackRemove))),
    mediaUpload: Boolean(isFeishuLike && access.chatSendMedia),
    reply: true,
  }
}

function mergeReactions(
  remote: readonly MeshChannelMessageReaction[] | undefined,
  local: readonly LocalReactionEntry[],
): readonly MeshChannelMessageReaction[] | undefined {
  if ((!remote || remote.length === 0) && local.length === 0) return undefined
  const byEmoji = new Map<string, { count: number; reactionId?: string; bySelf?: boolean }>()
  const seenReactionIds = new Set<string>()
  for (const item of remote ?? []) {
    byEmoji.set(item.emojiType, {
      count: item.count,
      ...(item.reactionId !== undefined ? { reactionId: item.reactionId } : {}),
      ...(item.bySelf ? { bySelf: true } : {}),
    })
    if (item.reactionId) seenReactionIds.add(item.reactionId)
  }
  for (const item of local) {
    if (seenReactionIds.has(item.reactionId)) continue
    const existing = byEmoji.get(item.emojiType)
    if (existing) {
      if (!existing.bySelf) {
        existing.count += 1
        existing.bySelf = true
        existing.reactionId = item.reactionId
      } else if (!existing.reactionId) {
        existing.reactionId = item.reactionId
      }
    } else {
      byEmoji.set(item.emojiType, { count: 1, reactionId: item.reactionId, bySelf: true })
    }
  }
  const merged: MeshChannelMessageReaction[] = [...byEmoji.entries()].map(([emojiType, entry]) => ({
    emojiType,
    count: entry.count,
    ...(entry.reactionId !== undefined ? { reactionId: entry.reactionId } : {}),
    ...(entry.bySelf ? { bySelf: true } : {}),
  }))
  return merged.length > 0 ? merged : undefined
}

export async function enrichLocalMeshChannelMessageReactions(input: {
  readonly access: ChannelConversationAccess
  readonly ref: ChannelTenantRef
  readonly conversationId: string
  readonly kind: MeshChannelConversationKind
  readonly items: readonly MeshChannelMessageItem[]
  readonly store?: LocalChannelReactionStore | undefined
  readonly capabilities: MeshChannelChatCapabilities
}): Promise<readonly MeshChannelMessageItem[]> {
  const { access, ref, conversationId, kind, items, store, capabilities } = input
  if (items.length === 0) return items

  const remoteByMessageId = new Map<string, readonly MeshChannelMessageReaction[]>()
  if (capabilities.reactions && access.chatListReactions) {
    const candidates = items
      .filter(item => FEISHU_MESSAGE_ID_RE.test(item.messageId))
      .slice(-MAX_REMOTE_REACTION_ENRICH)
    const toFetch: MeshChannelMessageItem[] = []
    for (const item of candidates) {
      const cached = store?.getCachedRemote(ref, conversationId, item.messageId)
      if (cached !== undefined) {
        remoteByMessageId.set(item.messageId, cached)
      } else {
        toFetch.push(item)
      }
    }
    if (toFetch.length > 0) {
      await bounded(
        Promise.all(toFetch.map(async item => {
          const event: ChannelEventRef = {
            ...ref,
            conversationId,
            kind,
            threadId: conversationId,
            semantics: 'conversation',
            eventId: item.messageId,
            messageId: item.messageId,
          }
          const fetched = await access.chatListReactions!(event, item.messageId).catch(() => undefined)
          if (fetched !== undefined) {
            remoteByMessageId.set(item.messageId, fetched)
            store?.setCachedRemote(ref, conversationId, item.messageId, fetched)
          }
        })),
        undefined,
        REMOTE_REACTION_TIMEOUT_MS,
      )
    }
  }

  let changed = false
  const out = items.map(item => {
    const merged = mergeReactions(
      remoteByMessageId.get(item.messageId) ?? item.reactions,
      store?.getLocal(ref, conversationId, item.messageId) ?? [],
    )
    if (!merged) return item
    changed = true
    return { ...item, reactions: merged }
  })
  return changed ? out : items
}

export async function executeLocalMeshChannelReaction(input: {
  readonly access: ChannelConversationAccess | undefined
  readonly ref: ChannelTenantRef
  readonly conversationId: string
  readonly messageId: string
  readonly request: MeshChannelMessageReactionRequest
  readonly store?: LocalChannelReactionStore | undefined
}): Promise<MeshChannelMessageReactionResponse> {
  const { access, ref, conversationId, messageId, request, store } = input
  if (!access) {
    return { ok: false, code: 'CHANNEL_UNAVAILABLE', error: 'Channel runtime is not active' }
  }
  const account = access.accounts().find(item => sameTenant(item.ref, ref))
  if (!account) {
    return { ok: false, code: 'TARGET_UNAVAILABLE', error: 'Channel connection not found in active runtime' }
  }
  if (account.state !== 'ready') {
    return {
      ok: false,
      code: 'CONNECTION_NOT_READY',
      error: `Channel connection is ${account.state}; enable or reconnect it before reacting`,
    }
  }

  const capabilities = resolveLocalMeshChannelCapabilities(access, ref)
  if (!capabilities.reactions) {
    return {
      ok: false,
      code: 'CHANNEL_UNSUPPORTED',
      error: 'Reactions are not supported for this channel connection',
    }
  }

  const event: ChannelEventRef = {
    ...ref,
    conversationId,
    kind: request.kind ?? 'group',
    threadId: conversationId,
    semantics: 'conversation',
    eventId: messageId,
    messageId,
  }

  try {
    if (access.chatReaction) {
      const result = await access.chatReaction(
        event,
        request.action === 'add'
          ? { action: 'add', emojiType: request.emojiType }
          : { action: 'remove', reactionId: request.reactionId },
      )
      if (result.action === 'add' && result.emojiType) {
        store?.recordAdd(ref, conversationId, messageId, result.emojiType, result.reactionId)
      } else if (result.action === 'remove') {
        store?.recordRemove(ref, conversationId, messageId, result.reactionId)
      }
      return {
        ok: true,
        action: result.action,
        ...(result.emojiType !== undefined ? { emojiType: result.emojiType } : {}),
        reactionId: result.reactionId,
      }
    }
    if (request.action === 'add' && access.feedbackReact) {
      const receipt = await access.feedbackReact(event, request.emojiType)
      store?.recordAdd(ref, conversationId, messageId, request.emojiType, receipt.reactionId)
      return { ok: true, action: 'add', emojiType: request.emojiType, reactionId: receipt.reactionId }
    }
    if (request.action === 'remove' && access.feedbackRemove) {
      const receipt = await access.feedbackRemove(event, request.reactionId)
      store?.recordRemove(ref, conversationId, messageId, receipt.reactionId)
      return { ok: true, action: 'remove', reactionId: receipt.reactionId }
    }
    return {
      ok: false,
      code: 'CHANNEL_UNSUPPORTED',
      error: 'Reactions are not supported for this channel connection',
    }
  } catch (error) {
    if (error instanceof ChannelChatOperationError) {
      return { ok: false, code: error.code, error: error.message }
    }
    const code = error instanceof Error && /^[A-Z0-9_]{3,80}$/u.test(error.message)
      ? error.message
      : 'CHANNEL_REACTION_FAILED'
    return {
      ok: false,
      code: code === 'CHANNEL_FEEDBACK_UNAVAILABLE' ? 'CHANNEL_UNSUPPORTED' : code,
      error: error instanceof Error ? error.message : 'Failed to update message reaction',
    }
  }
}
