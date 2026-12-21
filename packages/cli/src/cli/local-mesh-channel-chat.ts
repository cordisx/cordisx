import { randomBytes } from 'node:crypto'
import type {
  ChannelConversationRef,
  ChannelEventRef,
  ChannelTenantRef,
  ChannelThreadRef,
  ChannelTransportActivity,
} from '@cordisx/channel-runtime'
import type { ChannelRemoteHistoryResultV1 } from '@cordisx/protocol/channel-remote-history/v1'
import { ChannelChatOperationError } from '../launcher/channel-chat-operations.js'
import type { ChannelConversationConsumer } from '../launcher/channel-conversation-consumer.js'
import type { ChannelConversationIdentity } from '../launcher/channel-conversation-directory.js'
import type { LocalChannelService } from '../launcher/channel-service.js'
import {
  type MeshChannelBindingItem,
  type MeshChannelBindingsResponse,
  type MeshChannelConversationItem,
  type MeshChannelConversationKind,
  type MeshChannelConversationsResponse,
  type MeshChannelMessageItem,
  type MeshChannelMessageReactionRequest,
  type MeshChannelMessageReactionResponse,
  type MeshChannelMessageResolvedSource,
  type MeshChannelMessageSenderRole,
  type MeshChannelMessageSourceMode,
  type MeshChannelMessageSourceSession,
  type MeshChannelMessagesResponse,
  type MeshChannelSendMessageRequest,
  type MeshChannelSendMessageResponse,
  type MeshChannelSentAttachment,
  sanitizeMeshChannelAvatar,
} from '../mesh/channel-chat-types.js'
import {
  enrichLocalMeshChannelMessageReactions,
  executeLocalMeshChannelReaction,
  LocalChannelReactionStore,
  resolveLocalMeshChannelCapabilities,
} from './local-mesh-channel-chat-reactions.js'
import type {
  MeshChannelConversationSettingsPatchRequest,
  MeshChannelConversationSettingsResponse,
} from '../mesh/channel-settings-types.js'
import type { MeshLocalTaskBridge } from '../mesh/http-routes.js'
import {
  getLocalMeshChannelConversationSettings,
  patchLocalMeshChannelConversationSettings,
} from './local-mesh-channel-settings.js'
import {
  bounded,
  cleanDisplaySenderName,
  decodeConversationCursor,
  decodeMessagesCursor,
  encodeConversationCursor,
  encodeMessagesCursor,
  extractRemoteMessageText,
  inferProviderId,
  parseEpochToIso,
  previewText,
  rasterImageToDataUrl,
  safeName,
  sameTenant,
} from './local-mesh-channel-chat-helpers.js'

const DIRECTORY_TIMEOUT_MS = 3_000
const DECORATE_TIMEOUT_MS = 1_800
const LABELS_TIMEOUT_MS = 1_500
const SENDER_ENRICH_TIMEOUT_MS = 1_500
const MAX_ENRICHED_SENDERS = 12
const REMOTE_HISTORY_TIMEOUT_MS = 8_000
const REMOTE_HISTORY_WINDOW_SECONDS = 30 * 24 * 3600
const MANUAL_CHAT_CALLER = {
  source: 'cordisx:mesh-channel-chat',
  pluginId: 'host-mesh-channel-chat',
  generation: 'manual',
} as const

export interface LocalMeshChannelChatContext {
  readonly service: LocalChannelService
  readonly ref: ChannelTenantRef
  readonly consumer?: ChannelConversationConsumer | undefined
  readonly nodeId?: string | undefined
  readonly reactionStore?: LocalChannelReactionStore | undefined
}

export async function listLocalMeshChannelConversations(
  ctx: LocalMeshChannelChatContext,
  query: { readonly limit?: number; readonly cursor?: string },
): Promise<MeshChannelConversationsResponse> {
  const offset = decodeConversationCursor(query.cursor)
  if (offset === null) {
    return { ok: false, items: [], code: 'STALE_CURSOR', error: 'Invalid conversation cursor' }
  }
  const limit = query.limit !== undefined && Number.isInteger(query.limit)
    ? Math.max(1, Math.min(100, query.limit))
    : 30
  const access = ctx.service.conversationAccess()
  if (!access) {
    return { ok: false, items: [], code: 'CHANNEL_UNAVAILABLE', error: 'Channel runtime is not active' }
  }

  const consumer = ctx.consumer?.managementReadback()
  const transport = access.runtime.accountConversationReadback(ctx.ref)
  const bindings = (consumer?.bindings ?? []).filter(binding => sameTenant(binding.channel, ctx.ref))

  const refs = new Map<string, ChannelConversationRef>()
  for (const ref of access.runtime.localConversationRefs(ctx.ref)) {
    refs.set(ref.conversationId, ref)
  }
  for (const binding of bindings) {
    refs.set(binding.channel.conversationId, binding.channel)
  }

  const directory = await bounded(
    access.displayConversations?.(ctx.ref) ?? access.conversations(ctx.ref),
    { conversations: [], complete: false },
    DIRECTORY_TIMEOUT_MS,
  )
  const directoryNames = new Map(directory.conversations.map(item => [item.id, item.name]))
  for (const item of directory.conversations) {
    refs.set(item.id, { ...ctx.ref, conversationId: item.id, kind: item.kind })
  }

  const stats = new Map<
    string,
    {
      receivedCount: number
      sentCount: number
      lastActivityAt?: string
      lastMessagePreview?: string
      lastIncomingUserId?: string
      lastIncomingAt?: string
    }
  >()
  for (const entry of transport.entries) {
    const cid = entry.conversation.conversationId
    const cur = stats.get(cid) ?? { receivedCount: 0, sentCount: 0 }
    if (entry.direction === 'incoming') {
      cur.receivedCount += 1
      if (entry.actorId && (!cur.lastIncomingAt || entry.occurredAt > cur.lastIncomingAt)) {
        cur.lastIncomingAt = entry.occurredAt
        cur.lastIncomingUserId = entry.actorId
      }
    } else if (entry.state === 'sent') cur.sentCount += 1
    if (!cur.lastActivityAt || entry.occurredAt > cur.lastActivityAt) {
      cur.lastActivityAt = entry.occurredAt
    }
    if (cur.lastMessagePreview === undefined) {
      const preview = previewText(entry.text)
      if (preview !== undefined) cur.lastMessagePreview = preview
    }
    stats.set(cid, cur)
  }

  const all = [...refs.values()].sort((left, right) =>
    (stats.get(right.conversationId)?.lastActivityAt ?? '').localeCompare(
      stats.get(left.conversationId)?.lastActivityAt ?? '',
    ) || left.conversationId.localeCompare(right.conversationId)
  )
  if (offset > all.length) {
    return { ok: false, items: [], code: 'STALE_CURSOR', error: 'Conversation cursor is out of range' }
  }
  const selected = all.slice(offset, offset + limit)

  const items: MeshChannelConversationItem[] = await Promise.all(selected.map(async (ref, index) => {
    const stat = stats.get(ref.conversationId) ?? { receivedCount: 0, sentCount: 0 }
    const lastIncomingUserId = ref.kind === 'direct' ? stat.lastIncomingUserId : undefined
    const event: ChannelEventRef = {
      ...ref,
      threadId: ref.conversationId,
      semantics: 'conversation',
      eventId: 'mesh-chat-list',
      ...(lastIncomingUserId !== undefined
        ? {
          actor: {
            adapterId: ref.adapterId,
            accountId: ref.accountId,
            tenantId: ref.tenantId,
            userId: lastIncomingUserId,
          },
        }
        : {}),
    }
    const cached: ChannelConversationIdentity = access.conversationDisplay?.(ref) ?? {}
    let identity: ChannelConversationIdentity = index < 8
      ? await bounded(access.conversationIdentity?.(event) ?? Promise.resolve(cached), cached, DECORATE_TIMEOUT_MS)
      : cached
    if (identity.avatar === undefined && ref.kind === 'direct' && lastIncomingUserId !== undefined) {
      const fallbackAvatar = index < 8
        ? await bounded(
          access.senderAvatar?.({
            adapterId: ref.adapterId,
            accountId: ref.accountId,
            tenantId: ref.tenantId,
            userId: lastIncomingUserId,
          }) ?? Promise.resolve(undefined),
          undefined,
          DECORATE_TIMEOUT_MS,
        )
        : access.cachedSenderAvatar?.({
          adapterId: ref.adapterId,
          accountId: ref.accountId,
          tenantId: ref.tenantId,
          userId: lastIncomingUserId,
        })
      if (fallbackAvatar !== undefined) {
        identity = { ...identity, avatar: fallbackAvatar }
      }
    }
    const dirName = directoryNames.get(ref.conversationId)
    const rawName = identity.name && identity.name !== ref.conversationId ? identity.name : dirName
    const title = safeName(
      rawName === ref.conversationId ? undefined : rawName,
      ref.kind === 'direct' ? '私聊' : '群聊',
    )
    const avatar = sanitizeMeshChannelAvatar(identity.avatar)
    const relatedBindings = bindings.filter(binding => binding.channel.conversationId === ref.conversationId)
    return {
      conversationId: ref.conversationId,
      externalConversationId: ref.conversationId,
      kind: ref.kind,
      title,
      ...(avatar !== undefined ? { avatar } : {}),
      bindingCount: relatedBindings.length,
      receivedCount: stat.receivedCount,
      sentCount: stat.sentCount,
      ...(stat.lastActivityAt !== undefined ? { lastActivityAt: stat.lastActivityAt } : {}),
      ...(stat.lastMessagePreview !== undefined ? { lastMessagePreview: stat.lastMessagePreview } : {}),
    }
  }))

  const nextCursor = offset + items.length < all.length
    ? encodeConversationCursor(offset + items.length)
    : undefined
  return {
    ok: true,
    items,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  }
}

export async function listLocalMeshChannelMessages(
  ctx: LocalMeshChannelChatContext,
  conversationId: string,
  query: {
    readonly kind: MeshChannelConversationKind
    readonly limit?: number
    readonly cursor?: string
    readonly source?: MeshChannelMessageSourceMode
  },
): Promise<MeshChannelMessagesResponse> {
  const parsedCursor = decodeMessagesCursor(query.cursor)
  if (parsedCursor === null) {
    return { ok: false, items: [], source: 'activity', code: 'STALE_CURSOR', error: 'Invalid messages cursor' }
  }
  const limit = query.limit !== undefined && Number.isInteger(query.limit)
    ? Math.max(1, Math.min(100, query.limit))
    : 40
  const sourceMode: MeshChannelMessageSourceMode = query.source ?? 'auto'
  const access = ctx.service.conversationAccess()
  if (!access) {
    return {
      ok: false,
      items: [],
      source: 'activity',
      code: 'CHANNEL_UNAVAILABLE',
      error: 'Channel runtime is not active',
    }
  }

  const consumer = ctx.consumer?.managementReadback()
  const externalSessions = consumer?.externalSessions ?? {}
  const bindings = (consumer?.bindings ?? []).filter(
    binding => sameTenant(binding.channel, ctx.ref) && binding.channel.conversationId === conversationId,
  )
  const deliveries = (consumer?.deliveries ?? []).filter(
    delivery => sameTenant(delivery.event, ctx.ref) && delivery.event.conversationId === conversationId,
  )
  const deliveryById = new Map(deliveries.map(item => [item.deliveryId, item]))
  const senders = (consumer?.senders ?? []).filter(
    sender => sameTenant(sender.event, ctx.ref) && sender.event.conversationId === conversationId,
  )
  const senderByEventId = new Map(senders.map(item => [item.event.eventId, item.name]))

  const transport = access.runtime.accountConversationReadback(ctx.ref)
  const conversationEntries = transport.entries.filter(
    entry => entry.conversation.conversationId === conversationId,
  )

  const bindingLabels = bindings.length > 0
    ? await bounded(
      ctx.consumer?.bindingLabels(bindings.map(binding => binding.id)) ?? Promise.resolve([]),
      [],
      LABELS_TIMEOUT_MS,
    )
    : []
  const labelByBindingId = new Map(bindingLabels.map(item => [item.bindingId, item.sessionName]))

  const botIdentity = ctx.service.identity(ctx.ref)
  const botAvatar = rasterImageToDataUrl(botIdentity?.accountAvatar)

  const buildLocalMessageItem = (entry: ChannelTransportActivity): MeshChannelMessageItem => {
    const isOutbound = entry.direction === 'outgoing'
    const canonicalId = entry.externalMessageId ?? entry.eventId ?? entry.id
    const delivery = isOutbound ? deliveryById.get(entry.id) : undefined
    const rawSessionId = entry.sourceSession?.sessionId ?? delivery?.sessionId ?? entry.sessionId
    const matchedBinding = rawSessionId
      ? bindings.find(b =>
        b.id === (entry.sourceSession?.bindingId ?? delivery?.bindingId) || b.sessionId === rawSessionId
      )
      : undefined
    const ext = rawSessionId ? externalSessions[rawSessionId] : undefined
    const sessionName = matchedBinding ? labelByBindingId.get(matchedBinding.id) : undefined

    let sourceSession: MeshChannelMessageSourceSession | undefined
    if (isOutbound && rawSessionId) {
      const resolvedSessionId = ext?.nativeId ?? delivery?.nativeSessionId ?? rawSessionId
      const resolvedProviderId = inferProviderId(
        rawSessionId,
        entry.sourceSession?.providerId ?? delivery?.providerId,
        externalSessions,
      )
      const resolvedTurnId = entry.sourceSession?.turnId ?? delivery?.turnId
      const resolvedOrigin = entry.sourceSession?.origin ?? delivery?.origin ?? 'binding'
      sourceSession = {
        sessionId: resolvedSessionId,
        ...(resolvedProviderId !== undefined ? { providerId: resolvedProviderId } : {}),
        ...(ctx.nodeId !== undefined ? { nodeId: ctx.nodeId } : {}),
        ...(sessionName !== undefined ? { title: safeName(sessionName, 'AI 对话') } : {}),
        ...(resolvedTurnId !== undefined ? { turnId: resolvedTurnId } : {}),
        ...(entry.sourceSession?.messageId !== undefined ? { messageId: entry.sourceSession.messageId } : {}),
        ...(matchedBinding?.id !== undefined ? { bindingToken: matchedBinding.id } : {}),
        origin: resolvedOrigin,
      }
    }

    let senderName: string | undefined
    if (!isOutbound) {
      const fromConsumer = entry.eventId ? senderByEventId.get(entry.eventId) : undefined
      const fromDirectory = entry.actorId
        ? access.senderName?.({
          ...entry.conversation,
          threadId: entry.conversation.conversationId,
          semantics: 'conversation',
          eventId: entry.eventId ?? canonicalId,
          actor: { ...ctx.ref, userId: entry.actorId },
        })
        : undefined
      senderName = cleanDisplaySenderName(fromConsumer) ?? cleanDisplaySenderName(fromDirectory)
    } else {
      senderName = cleanDisplaySenderName(botIdentity?.accountName)
    }
    const senderRole: MeshChannelMessageSenderRole = isOutbound ? 'bot' : 'user'
    const senderAvatar = isOutbound ? botAvatar : undefined

    return {
      messageId: canonicalId,
      direction: isOutbound ? 'outbound' : 'inbound',
      isBot: isOutbound,
      ...(senderName !== undefined ? { senderName: safeName(senderName, isOutbound ? '机器人' : '用户') } : {}),
      ...(entry.actorId !== undefined ? { senderId: entry.actorId } : {}),
      ...(senderAvatar !== undefined ? { senderAvatar } : {}),
      senderRole,
      text: entry.text.replace(/\0/gu, '').slice(0, 16_000),
      occurredAt: entry.occurredAt,
      state: entry.state,
      ...(entry.replyToMessageId !== undefined ? { replyToMessageId: entry.replyToMessageId } : {}),
      ...(sessionName !== undefined ? { sessionName: safeName(sessionName, 'AI 对话') } : {}),
      ...(entry.code !== undefined ? { code: entry.code } : {}),
      ...(sourceSession !== undefined ? { sourceSession } : {}),
    }
  }

  const localByMessageId = new Map<string, MeshChannelMessageItem>()
  const allLocalItems = conversationEntries.map(buildLocalMessageItem)
  for (const item of allLocalItems) {
    if (!localByMessageId.has(item.messageId)) {
      localByMessageId.set(item.messageId, item)
    }
  }

  let remoteSucceeded = false
  let remoteHasMore = false
  let remoteNextPageToken: string | undefined
  let remoteStartTime = parsedCursor.remoteStartTime
  let remoteEndTime = parsedCursor.remoteEndTime
  const remoteItems: MeshChannelMessageItem[] = []

  const canQueryRemote = sourceMode !== 'activity'
    && access.remoteHistory !== undefined
    && query.kind !== 'broadcast'
    && /^oc_[A-Za-z0-9_]+$/u.test(conversationId)
    && (query.cursor === undefined || parsedCursor.remotePageToken !== undefined)

  if (canQueryRemote) {
    const nowSec = Math.floor(Date.now() / 1000) + 60
    remoteEndTime ??= String(nowSec)
    remoteStartTime ??= String(Math.max(0, Number(remoteEndTime) - REMOTE_HISTORY_WINDOW_SECONDS))
    const rawResult = await bounded(
      access.remoteHistory!(ctx.ref, {
        conversationId,
        kind: query.kind === 'direct' ? 'direct' : 'group',
        startTime: remoteStartTime,
        endTime: remoteEndTime,
        pageSize: Math.min(limit, 50),
        order: 'desc',
        ...(parsedCursor.remotePageToken ? { pageToken: parsedCursor.remotePageToken } : {}),
      }) as Promise<ChannelRemoteHistoryResultV1 | undefined>,
      undefined,
      REMOTE_HISTORY_TIMEOUT_MS,
    )
    if (rawResult && rawResult.status === 'ok') {
      remoteSucceeded = true
      remoteHasMore = rawResult.hasMore === true
      remoteNextPageToken = rawResult.pageToken
      const botName = cleanDisplaySenderName(botIdentity?.accountName)
      for (const msg of rawResult.messages) {
        if (!msg.messageId) continue
        const localMatch = localByMessageId.get(msg.messageId)
        const isSystem = msg.sender?.type === 'system' || msg.type === 'system'
        const isBot = !isSystem && (msg.sender?.type === 'app' || localMatch?.isBot === true)
        const direction: 'inbound' | 'outbound' = isBot ? 'outbound' : 'inbound'
        const senderRole: MeshChannelMessageSenderRole = isSystem ? 'system' : isBot ? 'bot' : 'user'
        const resolvedSenderId = msg.sender?.id ?? localMatch?.senderId
        const fromDirectory = !isBot && !isSystem && resolvedSenderId
          ? access.senderName?.({
            ...ctx.ref,
            conversationId,
            kind: query.kind,
            threadId: conversationId,
            semantics: 'conversation',
            eventId: msg.messageId,
            messageId: msg.messageId,
            actor: { ...ctx.ref, userId: resolvedSenderId },
          })
          : undefined
        const senderName = cleanDisplaySenderName(msg.sender?.name)
          ?? cleanDisplaySenderName(localMatch?.senderName)
          ?? cleanDisplaySenderName(fromDirectory)
          ?? (isBot ? botName : undefined)
        const senderAvatar = isBot ? (localMatch?.senderAvatar ?? botAvatar) : localMatch?.senderAvatar
        const replyToMessageId = (msg.parentId && msg.parentId !== msg.messageId ? msg.parentId : undefined)
          ?? (msg.rootId && msg.rootId !== msg.messageId ? msg.rootId : undefined)
          ?? localMatch?.replyToMessageId
        const extractedText = extractRemoteMessageText(msg.type, msg.content, msg.deleted, msg.mentions)
        remoteItems.push({
          messageId: msg.messageId,
          direction,
          isBot,
          ...(senderName !== undefined ? { senderName: safeName(senderName, isBot ? '机器人' : '用户') } : {}),
          ...(resolvedSenderId !== undefined ? { senderId: resolvedSenderId } : {}),
          ...(senderAvatar !== undefined ? { senderAvatar } : {}),
          senderRole,
          text: extractedText || localMatch?.text || '',
          occurredAt: parseEpochToIso(msg.createTime),
          ...(localMatch?.state !== undefined ? { state: localMatch.state } : { state: isBot ? 'sent' : 'received' }),
          ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
          ...(localMatch?.sessionName !== undefined ? { sessionName: localMatch.sessionName } : {}),
          ...(localMatch?.code !== undefined ? { code: localMatch.code } : {}),
          ...(localMatch?.sourceSession !== undefined ? { sourceSession: localMatch.sourceSession } : {}),
        })
      }
    }
  }

  const mergedById = new Map<string, MeshChannelMessageItem>()
  for (const item of remoteItems) {
    mergedById.set(item.messageId, item)
  }

  let localContributed = false
  const activityOffset = parsedCursor.activityOffset ?? 0
  let activityHasMore = false
  let nextActivityOffset: number | undefined

  if (sourceMode !== 'remote-history') {
    const includeActivitySlice = !remoteSucceeded || query.cursor === undefined
    if (includeActivitySlice) {
      if (activityOffset > allLocalItems.length) {
        return { ok: false, items: [], source: 'activity', code: 'STALE_CURSOR', error: 'Messages cursor out of range' }
      }
      const slice = allLocalItems.slice(activityOffset, activityOffset + limit)
      for (const item of slice) {
        if (!mergedById.has(item.messageId)) {
          mergedById.set(item.messageId, item)
          localContributed = true
        } else {
          localContributed = true
        }
      }
      if (activityOffset + slice.length < allLocalItems.length) {
        activityHasMore = true
        nextActivityOffset = activityOffset + slice.length
      }
    }
  }

  const rawSortedItems = [...mergedById.values()].sort((left, right) =>
    left.occurredAt.localeCompare(right.occurredAt) || left.messageId.localeCompare(right.messageId)
  )

  // Bounded best-effort enrichment for inbound user senderName + senderAvatar (24h cached in ChannelSenderDirectory).
  const senderNeeds = new Map<string, { messageId: string; needsName: boolean; needsAvatar: boolean }>()
  for (const item of rawSortedItems) {
    if (item.isBot || item.senderRole === 'system' || !item.senderId) continue
    const needsName = !cleanDisplaySenderName(item.senderName)
    const needsAvatar = !item.senderAvatar && access.senderAvatar !== undefined
    if (!needsName && !needsAvatar) continue
    const prior = senderNeeds.get(item.senderId)
    if (!prior && senderNeeds.size < MAX_ENRICHED_SENDERS) {
      senderNeeds.set(item.senderId, { messageId: item.messageId, needsName, needsAvatar })
    } else if (prior) {
      prior.needsName = prior.needsName || needsName
      prior.needsAvatar = prior.needsAvatar || needsAvatar
    }
  }

  const enrichedSenders = new Map<string, { readonly name?: string; readonly avatar?: string }>()
  if (senderNeeds.size > 0 && (access.senderAvatar || access.resolveSenderName || access.senderName)) {
    await bounded(
      Promise.all([...senderNeeds.entries()].map(async ([userId, need]) => {
        const event: ChannelEventRef = {
          ...ctx.ref,
          conversationId,
          kind: query.kind,
          threadId: conversationId,
          semantics: 'conversation',
          eventId: need.messageId,
          messageId: need.messageId,
          actor: { ...ctx.ref, userId },
        }
        let avatarDataUrl: string | undefined
        if (need.needsAvatar && access.senderAvatar) {
          const avatarSnapshot = await access.senderAvatar({
            adapterId: ctx.ref.adapterId,
            accountId: ctx.ref.accountId,
            tenantId: ctx.ref.tenantId,
            userId,
          }).catch(() => undefined)
          avatarDataUrl = rasterImageToDataUrl(avatarSnapshot)
        }
        let resolvedName: string | undefined
        if (need.needsName) {
          resolvedName = cleanDisplaySenderName(access.senderName?.(event))
          if (!resolvedName && access.resolveSenderName) {
            resolvedName = cleanDisplaySenderName(await access.resolveSenderName(event).catch(() => undefined))
          }
        }
        if (resolvedName !== undefined || avatarDataUrl !== undefined) {
          enrichedSenders.set(userId, {
            ...(resolvedName !== undefined ? { name: resolvedName } : {}),
            ...(avatarDataUrl !== undefined ? { avatar: avatarDataUrl } : {}),
          })
        }
      })),
      undefined,
      SENDER_ENRICH_TIMEOUT_MS,
    )
  }

  const items: MeshChannelMessageItem[] = enrichedSenders.size === 0
    ? rawSortedItems
    : rawSortedItems.map(item => {
      if (item.isBot || item.senderRole === 'system' || !item.senderId) return item
      const extra = enrichedSenders.get(item.senderId)
      if (!extra) return item
      const nextName = cleanDisplaySenderName(item.senderName) ?? extra.name
      const nextAvatar = item.senderAvatar ?? extra.avatar
      if (nextName === item.senderName && nextAvatar === item.senderAvatar) return item
      return {
        ...item,
        ...(nextName !== undefined ? { senderName: safeName(nextName, '用户') } : {}),
        ...(nextAvatar !== undefined ? { senderAvatar: nextAvatar } : {}),
      }
    })

  let nextCursor: string | undefined
  if (remoteSucceeded && remoteHasMore && remoteNextPageToken) {
    nextCursor = encodeMessagesCursor({
      remotePageToken: remoteNextPageToken,
      ...(remoteStartTime ? { remoteStartTime } : {}),
      ...(remoteEndTime ? { remoteEndTime } : {}),
      ...(nextActivityOffset !== undefined ? { activityOffset: nextActivityOffset } : {}),
    })
  } else if (!remoteSucceeded && activityHasMore && nextActivityOffset !== undefined) {
    nextCursor = encodeMessagesCursor({ activityOffset: nextActivityOffset })
  }

  const resolvedSource: MeshChannelMessageResolvedSource = remoteSucceeded
    ? (localContributed && sourceMode === 'auto' ? 'merged' : 'remote-history')
    : 'activity'
  const capabilities = resolveLocalMeshChannelCapabilities(access, ctx.ref)
  const itemsWithReactions = await enrichLocalMeshChannelMessageReactions({
    access,
    ref: ctx.ref,
    conversationId,
    kind: query.kind,
    items,
    store: ctx.reactionStore,
    capabilities,
  })

  return {
    ok: true,
    items: itemsWithReactions,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    source: resolvedSource,
    capabilities,
  }
}

export async function listLocalMeshChannelBindings(
  ctx: LocalMeshChannelChatContext,
  conversationId: string,
  query: { readonly kind: MeshChannelConversationKind },
): Promise<MeshChannelBindingsResponse> {
  const consumer = ctx.consumer?.managementReadback()
  if (!consumer) {
    return { ok: true, items: [] }
  }
  const externalSessions = consumer.externalSessions ?? {}
  const matching = consumer.bindings.filter(
    binding =>
      sameTenant(binding.channel, ctx.ref)
      && binding.channel.conversationId === conversationId
      && (binding.channel.kind === query.kind || !consumer.bindings.some(
        other =>
          sameTenant(other.channel, ctx.ref)
          && other.channel.conversationId === conversationId
          && other.channel.kind === query.kind,
      )),
  )
  const labels = matching.length > 0
    ? await bounded(
      ctx.consumer?.bindingLabels(matching.map(binding => binding.id)) ?? Promise.resolve([]),
      [],
      LABELS_TIMEOUT_MS,
    )
    : []
  const labelMap = new Map(labels.map(item => [item.bindingId, item.sessionName]))

  const items: MeshChannelBindingItem[] = matching.map(binding => {
    const ext = externalSessions[binding.sessionId]
    const resolvedSessionId = ext?.nativeId ?? binding.sessionId
    const resolvedProviderId = inferProviderId(binding.sessionId, ext?.providerId, externalSessions)
    const label = labelMap.get(binding.id)
    return {
      bindingToken: binding.id,
      sessionId: resolvedSessionId,
      ...(resolvedProviderId !== undefined ? { providerId: resolvedProviderId } : {}),
      ...(ctx.nodeId !== undefined ? { nodeId: ctx.nodeId } : {}),
      ...(label !== undefined ? { title: safeName(label, 'AI 对话') } : {}),
      state: binding.state,
      updatedAt: binding.createdAt,
    }
  })
  return { ok: true, items }
}

export async function sendLocalMeshChannelMessage(
  ctx: LocalMeshChannelChatContext,
  conversationId: string,
  input: MeshChannelSendMessageRequest,
): Promise<MeshChannelSendMessageResponse> {
  const access = ctx.service.conversationAccess()
  if (!access) {
    return { ok: false, code: 'CHANNEL_UNAVAILABLE', error: 'Channel runtime is not active' }
  }
  const account = access.accounts().find(item => sameTenant(item.ref, ctx.ref))
  if (!account) {
    return { ok: false, code: 'TARGET_UNAVAILABLE', error: 'Channel connection not found in active runtime' }
  }
  if (account.state !== 'ready') {
    return {
      ok: false,
      code: 'CONNECTION_NOT_READY',
      error: `Channel connection is ${account.state}; enable or reconnect it before sending`,
    }
  }

  const target: ChannelThreadRef = input.replyToMessageId
    ? {
      ...ctx.ref,
      conversationId,
      kind: input.kind,
      threadId: input.replyToMessageId,
      semantics: 'reply-chain',
    }
    : {
      ...ctx.ref,
      conversationId,
      kind: input.kind,
      threadId: conversationId,
      semantics: 'conversation',
    }

  const occurredAt = new Date().toISOString()
  let sentAttachments: readonly MeshChannelSentAttachment[] | undefined

  if (input.attachments && input.attachments.length > 0) {
    const capabilities = resolveLocalMeshChannelCapabilities(access, ctx.ref)
    if (!capabilities.mediaUpload || !access.chatSendMedia) {
      return {
        ok: false,
        code: 'CHANNEL_UNSUPPORTED',
        error: 'Media attachment upload is not supported for this channel connection',
      }
    }
    try {
      const decoded = input.attachments.map(att => ({
        name: att.name,
        mimeType: att.mimeType,
        bytes: Buffer.from(att.dataBase64, 'base64'),
        kind: att.kind ?? (att.mimeType.startsWith('image/') ? 'image' : 'file'),
      }))
      sentAttachments = await access.chatSendMedia(target, decoded)
    } catch (error) {
      if (error instanceof ChannelChatOperationError) {
        return { ok: false, code: error.code, error: error.message }
      }
      return {
        ok: false,
        code: error instanceof Error && /^[A-Z0-9_]{3,80}$/u.test(error.message)
          ? error.message
          : 'MEDIA_UPLOAD_FAILED',
        error: error instanceof Error ? error.message : 'Failed to upload channel attachment',
      }
    }
  }

  if (!input.text) {
    return {
      ok: true,
      ...(sentAttachments?.[0]?.messageId ? { messageId: sentAttachments[0].messageId } : {}),
      state: 'sent',
      occurredAt,
      ...(input.replyToMessageId !== undefined ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(sentAttachments !== undefined ? { sentAttachments } : {}),
    }
  }

  const deliveryId = `delivery:${randomBytes(16).toString('hex')}`

  try {
    await access.runtime.notifyOnce(
      {
        target,
        kind: 'reply',
        text: input.text,
      },
      MANUAL_CHAT_CALLER,
      deliveryId,
    )
    await access.drain(ctx.ref)
  } catch (error) {
    return {
      ok: false,
      code: error instanceof Error && /^[A-Z0-9_]{3,80}$/u.test(error.message)
        ? error.message
        : 'CHANNEL_SEND_FAILED',
      error: error instanceof Error ? error.message : 'Failed to send channel message',
    }
  }

  const receipt = access.runtime.deliverySnapshot(deliveryId, MANUAL_CHAT_CALLER)
  if (receipt && (receipt.state === 'dead-letter' || receipt.state === 'cancelled')) {
    return {
      ok: false,
      code: receipt.code ?? 'CHANNEL_SEND_FAILED',
      error: `Channel delivery ${receipt.state}${receipt.code ? ` (${receipt.code})` : ''}`,
    }
  }

  return {
    ok: true,
    messageId: receipt?.externalMessageId ?? deliveryId,
    deliveryId,
    state: receipt?.state ?? 'queued',
    occurredAt,
    text: input.text,
    ...(input.replyToMessageId !== undefined ? { replyToMessageId: input.replyToMessageId } : {}),
    ...(sentAttachments !== undefined ? { sentAttachments } : {}),
  }
}

export async function reactToLocalMeshChannelMessage(
  ctx: LocalMeshChannelChatContext,
  conversationId: string,
  messageId: string,
  input: MeshChannelMessageReactionRequest,
): Promise<MeshChannelMessageReactionResponse> {
  return await executeLocalMeshChannelReaction({
    access: ctx.service.conversationAccess(),
    ref: ctx.ref,
    conversationId,
    messageId,
    request: input,
    store: ctx.reactionStore,
  })
}

export function createLocalMeshChannelChatMethods(input: {
  readonly getOwner: () =>
    | { readonly plugin: { readonly enabled: boolean }; readonly service: LocalChannelService }
    | undefined
  readonly resolveConnectionRef: (
    owner: { readonly plugin: { readonly enabled: boolean }; readonly service: LocalChannelService },
    connectionToken: string,
  ) => Promise<ChannelTenantRef | undefined>
  readonly getConsumer?: (() => ChannelConversationConsumer | undefined) | undefined
  readonly getNodeId?: (() => string | undefined) | undefined
  readonly getTaskBridge?: (() => MeshLocalTaskBridge | undefined) | undefined
}) {
  const reactionStore = new LocalChannelReactionStore()
  const resolveContext = async (
    connectionToken: string,
  ): Promise<
    | { readonly ok: true; readonly ctx: LocalMeshChannelChatContext }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > => {
    const owner = input.getOwner()
    if (!owner || !owner.plugin.enabled) {
      return { ok: false, code: 'CHANNEL_UNAVAILABLE', error: 'Channel service is not running' }
    }
    const targetRef = await input.resolveConnectionRef(owner, connectionToken)
    if (!targetRef) {
      return { ok: false, code: 'TARGET_UNAVAILABLE', error: 'Channel connection not found' }
    }
    return {
      ok: true,
      ctx: {
        service: owner.service,
        ref: targetRef,
        consumer: input.getConsumer?.(),
        nodeId: input.getNodeId?.(),
        reactionStore,
      },
    }
  }

  return {
    async listConversations(
      connectionToken: string,
      query: { readonly limit?: number; readonly cursor?: string },
    ): Promise<MeshChannelConversationsResponse> {
      const resolved = await resolveContext(connectionToken)
      if (!resolved.ok) return { ok: false, items: [], code: resolved.code, error: resolved.error }
      return await listLocalMeshChannelConversations(resolved.ctx, query)
    },

    async listMessages(
      connectionToken: string,
      conversationId: string,
      query: {
        readonly kind: MeshChannelConversationKind
        readonly limit?: number
        readonly cursor?: string
        readonly source?: MeshChannelMessageSourceMode
      },
    ): Promise<MeshChannelMessagesResponse> {
      const resolved = await resolveContext(connectionToken)
      if (!resolved.ok) {
        return { ok: false, items: [], source: 'activity', code: resolved.code, error: resolved.error }
      }
      return await listLocalMeshChannelMessages(resolved.ctx, conversationId, query)
    },

    async listBindings(
      connectionToken: string,
      conversationId: string,
      query: { readonly kind: MeshChannelConversationKind },
    ): Promise<MeshChannelBindingsResponse> {
      const resolved = await resolveContext(connectionToken)
      if (!resolved.ok) return { ok: false, items: [], code: resolved.code, error: resolved.error }
      return await listLocalMeshChannelBindings(resolved.ctx, conversationId, query)
    },

    async sendMessage(
      connectionToken: string,
      conversationId: string,
      req: MeshChannelSendMessageRequest,
    ): Promise<MeshChannelSendMessageResponse> {
      const resolved = await resolveContext(connectionToken)
      if (!resolved.ok) return { ok: false, code: resolved.code, error: resolved.error }
      return await sendLocalMeshChannelMessage(resolved.ctx, conversationId, req)
    },

    async reactToMessage(
      connectionToken: string,
      conversationId: string,
      messageId: string,
      req: MeshChannelMessageReactionRequest,
    ): Promise<MeshChannelMessageReactionResponse> {
      const resolved = await resolveContext(connectionToken)
      if (!resolved.ok) return { ok: false, code: resolved.code, error: resolved.error }
      return await reactToLocalMeshChannelMessage(resolved.ctx, conversationId, messageId, req)
    },

    async getConversationSettings(
      connectionToken: string,
      conversationId: string,
      query?: { readonly kind?: MeshChannelConversationKind },
    ): Promise<MeshChannelConversationSettingsResponse> {
      const resolved = await resolveContext(connectionToken)
      if (!resolved.ok) return { ok: false, code: resolved.code, error: resolved.error }
      return await getLocalMeshChannelConversationSettings(
        {
          ...resolved.ctx,
          connectionToken,
          nodeId: resolved.ctx.nodeId ?? 'local',
          taskBridge: input.getTaskBridge?.(),
        },
        conversationId,
        query ?? {},
      )
    },

    async patchConversationSettings(
      connectionToken: string,
      conversationId: string,
      patch: MeshChannelConversationSettingsPatchRequest,
    ): Promise<MeshChannelConversationSettingsResponse> {
      const resolved = await resolveContext(connectionToken)
      if (!resolved.ok) return { ok: false, code: resolved.code, error: resolved.error }
      return await patchLocalMeshChannelConversationSettings(
        {
          ...resolved.ctx,
          connectionToken,
          nodeId: resolved.ctx.nodeId ?? 'local',
          taskBridge: input.getTaskBridge?.(),
        },
        conversationId,
        patch,
      )
    },
  }
}
