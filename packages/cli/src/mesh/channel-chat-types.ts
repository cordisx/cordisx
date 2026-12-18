import { cloneBrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import type { RasterImageSnapshotV1 } from '@cordisx/protocol/raster-image/v1'

export type MeshChannelConversationKind = 'group' | 'direct' | 'broadcast'
export type MeshChannelMessageSourceMode = 'auto' | 'remote-history' | 'activity'
export type MeshChannelMessageResolvedSource = 'remote-history' | 'activity' | 'merged'
export type MeshChannelMessageOrigin = 'cli' | 'binding' | 'manual'
export type MeshChannelMessageSenderRole = 'user' | 'bot' | 'system'

export interface MeshChannelConversationItem {
  readonly conversationId: string
  readonly externalConversationId: string
  readonly kind: MeshChannelConversationKind
  readonly title: string
  readonly avatarUrl?: string
  readonly avatar?: RasterImageSnapshotV1
  readonly bindingCount: number
  readonly receivedCount: number
  readonly sentCount: number
  readonly lastActivityAt?: string
  readonly lastMessagePreview?: string
}

export interface MeshChannelConversationsResponse {
  readonly ok: boolean
  readonly items: readonly MeshChannelConversationItem[]
  readonly nextCursor?: string
  readonly code?: string
  readonly error?: string
}

export interface MeshChannelMessageSourceSession {
  readonly sessionId: string
  readonly providerId?: string
  readonly nodeId?: string
  readonly title?: string
  readonly turnId?: string
  readonly messageId?: string
  readonly bindingToken?: string
  readonly origin?: MeshChannelMessageOrigin
}

export interface MeshChannelChatCapabilities {
  readonly reactions: boolean
  readonly mediaUpload: boolean
  readonly reply: boolean
}

export interface MeshChannelMessageReaction {
  readonly emojiType: string
  readonly count: number
  readonly reactionId?: string
  readonly bySelf?: boolean
}

export type MeshChannelAttachmentKind = 'image' | 'file'

export interface MeshChannelSendAttachmentInput {
  readonly name: string
  readonly mimeType: string
  readonly dataBase64: string
  readonly kind?: MeshChannelAttachmentKind
}

export interface MeshChannelSentAttachment {
  readonly name: string
  readonly kind: MeshChannelAttachmentKind
  readonly messageId?: string
}

export interface MeshChannelMessageItem {
  readonly messageId: string
  readonly direction: 'inbound' | 'outbound'
  readonly isBot: boolean
  readonly senderName?: string
  readonly senderId?: string
  readonly senderAvatar?: string
  readonly senderRole?: MeshChannelMessageSenderRole
  readonly text: string
  readonly occurredAt: string
  readonly state?: string
  readonly replyToMessageId?: string
  readonly sessionName?: string
  readonly code?: string
  readonly sourceSession?: MeshChannelMessageSourceSession
  readonly reactions?: readonly MeshChannelMessageReaction[]
}

export interface MeshChannelMessagesResponse {
  readonly ok: boolean
  readonly items: readonly MeshChannelMessageItem[]
  readonly nextCursor?: string
  readonly source: MeshChannelMessageResolvedSource
  readonly capabilities?: MeshChannelChatCapabilities
  readonly code?: string
  readonly error?: string
}

export interface MeshChannelBindingItem {
  readonly bindingToken: string
  readonly sessionId?: string
  readonly providerId?: string
  readonly nodeId?: string
  readonly title?: string
  readonly state?: 'active' | 'archived' | 'unavailable'
  readonly updatedAt?: string
}

export interface MeshChannelBindingsResponse {
  readonly ok: boolean
  readonly items: readonly MeshChannelBindingItem[]
  readonly code?: string
  readonly error?: string
}

export interface MeshChannelSendMessageRequest {
  readonly kind: MeshChannelConversationKind
  readonly text: string
  readonly replyToMessageId?: string
  readonly attachments?: readonly MeshChannelSendAttachmentInput[]
}

export interface MeshChannelSendMessageResponse {
  readonly ok: boolean
  readonly messageId?: string
  readonly deliveryId?: string
  readonly state?: string
  readonly occurredAt?: string
  readonly text?: string
  readonly replyToMessageId?: string
  readonly sentAttachments?: readonly MeshChannelSentAttachment[]
  readonly code?: string
  readonly error?: string
}

export type MeshChannelMessageReactionRequest =
  | {
    readonly action: 'add'
    readonly emojiType: string
    readonly kind?: MeshChannelConversationKind
  }
  | {
    readonly action: 'remove'
    readonly reactionId: string
    readonly kind?: MeshChannelConversationKind
  }

export interface MeshChannelMessageReactionResponse {
  readonly ok: boolean
  readonly action?: 'add' | 'remove'
  readonly emojiType?: string
  readonly reactionId?: string
  readonly code?: string
  readonly error?: string
}

export const MAX_CHANNEL_SEND_TEXT_CHARS = 16_000
export const MAX_CHANNEL_ATTACHMENTS_PER_REQUEST = 5
export const MAX_CHANNEL_ATTACHMENT_BYTES = 15 * 1024 * 1024
export const MAX_CHANNEL_ATTACHMENT_NAME_CHARS = 200
export const MAX_CHANNEL_MEDIA_HTTP_BODY_BYTES = 105 * 1024 * 1024

const VALID_KINDS = new Set<MeshChannelConversationKind>(['group', 'direct', 'broadcast'])
const VALID_SOURCE_MODES = new Set<MeshChannelMessageSourceMode>(['auto', 'remote-history', 'activity'])
const VALID_RESOLVED_SOURCES = new Set<MeshChannelMessageResolvedSource>(['remote-history', 'activity', 'merged'])
const VALID_ORIGINS = new Set<MeshChannelMessageOrigin>(['cli', 'binding', 'manual'])
const VALID_SENDER_ROLES = new Set<MeshChannelMessageSenderRole>(['user', 'bot', 'system'])
const SAFE_DATA_IMAGE_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/u
const MAX_SENDER_AVATAR_DATA_URL_CHARS = 350_000
const VALID_BINDING_STATES = new Set<NonNullable<MeshChannelBindingItem['state']>>([
  'active',
  'archived',
  'unavailable',
])
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const CONVERSATION_ID_RE = /^[^\u0000-\u001f\u007f/\\]{1,256}$/u
const EMOJI_TYPE_RE = /^[A-Za-z0-9_-]{1,64}$/u
const REACTION_ID_RE = /^[^\u0000-\u001f\u007f/\\]{1,256}$/u
const SAFE_MIME_TYPE_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:\s*;[^;\u0000-\u001f]{0,64})?$/iu
const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/]+={0,2}$/u

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function boundedLine(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return undefined
  return trimmed
}

function boundedMultiline(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.includes('\0')) return undefined
  return value.length > maxLen ? value.slice(0, maxLen) : value
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
}

export function isValidMeshConversationId(value: string): boolean {
  return CONVERSATION_ID_RE.test(value)
}

export function isValidMeshMessageId(value: string): boolean {
  return CONVERSATION_ID_RE.test(value)
}

export function isValidMeshEmojiType(value: string): boolean {
  return EMOJI_TYPE_RE.test(value)
}

export function sanitizeMeshChannelAttachmentName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const base = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/^.*[\\/]/u, '')
    .replace(/[\\/]/gu, '_')
    .trim()
  if (!base || base === '.' || base === '..') return undefined
  if (base.length <= MAX_CHANNEL_ATTACHMENT_NAME_CHARS) return base
  const dot = base.lastIndexOf('.')
  if (dot > 0 && base.length - dot <= 16) {
    const ext = base.slice(dot)
    return `${base.slice(0, MAX_CHANNEL_ATTACHMENT_NAME_CHARS - ext.length)}${ext}`
  }
  return base.slice(0, MAX_CHANNEL_ATTACHMENT_NAME_CHARS)
}

/** Validate and deep-clone a `RasterImageSnapshotV1` via `cloneBrandIconV1`; returns `undefined` on invalid input. */
export function sanitizeMeshChannelAvatar(raw: unknown): RasterImageSnapshotV1 | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  try {
    const icon = cloneBrandIconV1({ kind: 'raster-image', image: raw as RasterImageSnapshotV1 })
    return typeof icon === 'object' && icon !== null && icon.kind === 'raster-image' ? icon.image : undefined
  } catch {
    return undefined
  }
}

export function parseMeshChannelConversationsQuery(searchParams: URLSearchParams | undefined): {
  readonly ok: true
  readonly limit?: number
  readonly cursor?: string
} | { readonly ok: false; readonly message: string } {
  const limitRaw = searchParams?.get('limit')
  let limit: number | undefined
  if (limitRaw !== null && limitRaw !== undefined && limitRaw !== '') {
    const parsed = Number.parseInt(limitRaw, 10)
    if (!Number.isFinite(parsed) || String(parsed) !== limitRaw.trim() || parsed < 1 || parsed > 100) {
      return { ok: false, message: 'limit must be an integer between 1 and 100' }
    }
    limit = parsed
  }
  const cursorRaw = searchParams?.get('cursor') ?? searchParams?.get('afterCursor') ?? undefined
  const cursor = cursorRaw?.trim() || undefined
  if (cursor && (cursor.length > 512 || CONTROL_CHAR_RE.test(cursor))) {
    return { ok: false, message: 'cursor is invalid' }
  }
  return {
    ok: true,
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

export function parseMeshChannelMessagesQuery(searchParams: URLSearchParams | undefined): {
  readonly ok: true
  readonly kind: MeshChannelConversationKind
  readonly limit?: number
  readonly cursor?: string
  readonly source: MeshChannelMessageSourceMode
} | { readonly ok: false; readonly message: string } {
  const rawKind = searchParams?.get('kind')?.trim()
  const kind: MeshChannelConversationKind = rawKind ? (rawKind as MeshChannelConversationKind) : 'group'
  if (!VALID_KINDS.has(kind)) {
    return { ok: false, message: 'kind must be group, direct, or broadcast' }
  }
  const limitRaw = searchParams?.get('limit')
  let limit: number | undefined
  if (limitRaw !== null && limitRaw !== undefined && limitRaw !== '') {
    const parsed = Number.parseInt(limitRaw, 10)
    if (!Number.isFinite(parsed) || String(parsed) !== limitRaw.trim() || parsed < 1 || parsed > 100) {
      return { ok: false, message: 'limit must be an integer between 1 and 100' }
    }
    limit = parsed
  }
  const cursorRaw = searchParams?.get('cursor') ?? searchParams?.get('afterCursor') ?? undefined
  const cursor = cursorRaw?.trim() || undefined
  if (cursor && (cursor.length > 2_048 || CONTROL_CHAR_RE.test(cursor))) {
    return { ok: false, message: 'cursor is invalid' }
  }
  const rawSource = searchParams?.get('source')?.trim()
  const source: MeshChannelMessageSourceMode = rawSource ? (rawSource as MeshChannelMessageSourceMode) : 'auto'
  if (!VALID_SOURCE_MODES.has(source)) {
    return { ok: false, message: 'source must be auto, remote-history, or activity' }
  }
  return {
    ok: true,
    kind,
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    source,
  }
}

export function parseMeshChannelBindingsQuery(searchParams: URLSearchParams | undefined): {
  readonly ok: true
  readonly kind: MeshChannelConversationKind
} | { readonly ok: false; readonly message: string } {
  const rawKind = searchParams?.get('kind')?.trim()
  const kind: MeshChannelConversationKind = rawKind ? (rawKind as MeshChannelConversationKind) : 'group'
  if (!VALID_KINDS.has(kind)) {
    return { ok: false, message: 'kind must be group, direct, or broadcast' }
  }
  return { ok: true, kind }
}

export function parseMeshChannelSendMessageBody(body: Record<string, unknown>): {
  readonly ok: true
  readonly data: MeshChannelSendMessageRequest
} | { readonly ok: false; readonly status?: 400 | 413; readonly code: string; readonly message: string } {
  const rawKind = typeof body.kind === 'string' ? body.kind.trim() : ''
  if (!VALID_KINDS.has(rawKind as MeshChannelConversationKind)) {
    return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'kind must be group, direct, or broadcast' }
  }
  let trimmed = ''
  if (body.text !== undefined && body.text !== null) {
    if (typeof body.text !== 'string' || body.text.includes('\0')) {
      return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'text must be a valid string' }
    }
    trimmed = body.text.trim()
    if (trimmed.length > MAX_CHANNEL_SEND_TEXT_CHARS) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_REQUEST',
        message: `text must be at most ${MAX_CHANNEL_SEND_TEXT_CHARS} characters`,
      }
    }
  }
  let attachments: MeshChannelSendAttachmentInput[] | undefined
  if (body.attachments !== undefined && body.attachments !== null) {
    if (!Array.isArray(body.attachments)) {
      return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'attachments must be an array' }
    }
    if (body.attachments.length > MAX_CHANNEL_ATTACHMENTS_PER_REQUEST) {
      return {
        ok: false,
        status: 400,
        code: 'TOO_MANY_ATTACHMENTS',
        message: `At most ${MAX_CHANNEL_ATTACHMENTS_PER_REQUEST} attachments are allowed per message`,
      }
    }
    if (body.attachments.length > 0) {
      attachments = []
      for (const rawItem of body.attachments) {
        const rec = asObject(rawItem)
        if (!rec) {
          return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'Each attachment must be an object' }
        }
        const name = sanitizeMeshChannelAttachmentName(rec.name)
        if (!name) {
          return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'Attachment name is invalid' }
        }
        const rawMime = typeof rec.mimeType === 'string' ? rec.mimeType.trim() : ''
        if (!rawMime || rawMime.length > 128 || !SAFE_MIME_TYPE_RE.test(rawMime)) {
          return { ok: false, status: 400, code: 'INVALID_REQUEST', message: `Invalid mimeType for "${name}"` }
        }
        const normalizedMime = rawMime.split(';')[0]!.trim().toLowerCase()
        let kind: MeshChannelAttachmentKind
        if (rec.kind !== undefined && rec.kind !== null && rec.kind !== '') {
          if (rec.kind !== 'image' && rec.kind !== 'file') {
            return { ok: false, status: 400, code: 'INVALID_REQUEST', message: `Invalid kind for "${name}"` }
          }
          kind = rec.kind
        } else {
          kind = normalizedMime.startsWith('image/') ? 'image' : 'file'
        }
        if (typeof rec.dataBase64 !== 'string') {
          return { ok: false, status: 400, code: 'INVALID_REQUEST', message: `dataBase64 is required for "${name}"` }
        }
        const cleanedBase64 = rec.dataBase64.replace(/[\r\n\s]+/gu, '')
        if (
          !cleanedBase64
          || cleanedBase64.length % 4 !== 0
          || !BASE64_PAYLOAD_RE.test(cleanedBase64)
        ) {
          return { ok: false, status: 400, code: 'INVALID_REQUEST', message: `Invalid base64 payload for "${name}"` }
        }
        const padding = cleanedBase64.endsWith('==') ? 2 : cleanedBase64.endsWith('=') ? 1 : 0
        const decodedBytes = Math.floor((cleanedBase64.length * 3) / 4) - padding
        if (decodedBytes <= 0) {
          return { ok: false, status: 400, code: 'INVALID_REQUEST', message: `Attachment "${name}" is empty` }
        }
        if (decodedBytes > MAX_CHANNEL_ATTACHMENT_BYTES) {
          return {
            ok: false,
            status: 413,
            code: 'ATTACHMENT_TOO_LARGE',
            message: `Attachment "${name}" exceeds the ${
              Math.round(MAX_CHANNEL_ATTACHMENT_BYTES / (1024 * 1024))
            }MB limit`,
          }
        }
        attachments.push({
          name,
          mimeType: normalizedMime,
          dataBase64: cleanedBase64,
          kind,
        })
      }
    }
  }
  if (!trimmed && (!attachments || attachments.length === 0)) {
    return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'text or at least one attachment is required' }
  }
  let replyToMessageId: string | undefined
  if (body.replyToMessageId !== undefined && body.replyToMessageId !== null && body.replyToMessageId !== '') {
    const parsedReply = boundedLine(body.replyToMessageId, 512)
    if (!parsedReply) {
      return { ok: false, status: 400, code: 'INVALID_REQUEST', message: 'replyToMessageId is invalid' }
    }
    replyToMessageId = parsedReply
  }
  return {
    ok: true,
    data: {
      kind: rawKind as MeshChannelConversationKind,
      text: trimmed,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
    },
  }
}

export function parseMeshChannelReactionBody(body: Record<string, unknown>): {
  readonly ok: true
  readonly data: MeshChannelMessageReactionRequest
} | { readonly ok: false; readonly code: string; readonly message: string } {
  const action = typeof body.action === 'string' ? body.action.trim() : ''
  let kind: MeshChannelConversationKind | undefined
  if (body.kind !== undefined && body.kind !== null && body.kind !== '') {
    const rawKind = typeof body.kind === 'string' ? body.kind.trim() : ''
    if (!VALID_KINDS.has(rawKind as MeshChannelConversationKind)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'kind must be group, direct, or broadcast' }
    }
    kind = rawKind as MeshChannelConversationKind
  }
  if (action === 'add') {
    const emojiType = typeof body.emojiType === 'string' ? body.emojiType.trim() : ''
    if (!isValidMeshEmojiType(emojiType)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'emojiType must be a valid non-empty emoji token' }
    }
    return {
      ok: true,
      data: {
        action: 'add',
        emojiType,
        ...(kind !== undefined ? { kind } : {}),
      },
    }
  }
  if (action === 'remove') {
    const reactionId = typeof body.reactionId === 'string' ? body.reactionId.trim() : ''
    if (!REACTION_ID_RE.test(reactionId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'reactionId must be a valid non-empty identifier' }
    }
    return {
      ok: true,
      data: {
        action: 'remove',
        reactionId,
        ...(kind !== undefined ? { kind } : {}),
      },
    }
  }
  return { ok: false, code: 'INVALID_REQUEST', message: 'action must be add or remove' }
}

export function sanitizeMeshChannelConversationItem(raw: unknown): MeshChannelConversationItem | null {
  const rec = asObject(raw)
  if (!rec) return null
  const conversationId = boundedLine(rec.conversationId, 256)
  const externalConversationId = boundedLine(rec.externalConversationId, 256) ?? conversationId
  const kind = typeof rec.kind === 'string' && VALID_KINDS.has(rec.kind as MeshChannelConversationKind)
    ? (rec.kind as MeshChannelConversationKind)
    : undefined
  if (!conversationId || !externalConversationId || !kind) return null
  const title = boundedLine(rec.title, 240) ?? (kind === 'direct' ? '私聊' : '群聊')
  const avatarUrl = typeof rec.avatarUrl === 'string' && /^https:\/\//u.test(rec.avatarUrl)
      && rec.avatarUrl.length <= 2_048 && !CONTROL_CHAR_RE.test(rec.avatarUrl)
    ? rec.avatarUrl
    : undefined
  const avatar = sanitizeMeshChannelAvatar(rec.avatar)
  const lastActivityAt = boundedLine(rec.lastActivityAt, 128)
  const lastMessagePreview = boundedLine(rec.lastMessagePreview, 240)
  return {
    conversationId,
    externalConversationId,
    kind,
    title,
    ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    ...(avatar !== undefined ? { avatar } : {}),
    bindingCount: nonNegInt(rec.bindingCount),
    receivedCount: nonNegInt(rec.receivedCount),
    sentCount: nonNegInt(rec.sentCount),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    ...(lastMessagePreview !== undefined ? { lastMessagePreview } : {}),
  }
}

export function sanitizeMeshChannelSourceSession(raw: unknown): MeshChannelMessageSourceSession | undefined {
  const rec = asObject(raw)
  if (!rec) return undefined
  const sessionId = boundedLine(rec.sessionId, 512)
  if (!sessionId) return undefined
  const providerId = boundedLine(rec.providerId, 128)
  const nodeId = boundedLine(rec.nodeId, 128)
  const title = boundedLine(rec.title, 240)
  const turnId = boundedLine(rec.turnId, 512)
  const messageId = boundedLine(rec.messageId, 512)
  const bindingToken = boundedLine(rec.bindingToken, 256)
  const origin = typeof rec.origin === 'string' && VALID_ORIGINS.has(rec.origin as MeshChannelMessageOrigin)
    ? (rec.origin as MeshChannelMessageOrigin)
    : undefined
  return {
    sessionId,
    ...(providerId !== undefined ? { providerId } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(bindingToken !== undefined ? { bindingToken } : {}),
    ...(origin !== undefined ? { origin } : {}),
  }
}

export function sanitizeMeshChannelSenderAvatar(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return undefined
  if (/^https:\/\//u.test(trimmed) && trimmed.length <= 2_048) return trimmed
  if (trimmed.length <= MAX_SENDER_AVATAR_DATA_URL_CHARS && SAFE_DATA_IMAGE_URL_RE.test(trimmed)) return trimmed
  return undefined
}

export function sanitizeMeshChannelCapabilities(raw: unknown): MeshChannelChatCapabilities | undefined {
  const rec = asObject(raw)
  if (!rec) return undefined
  if (
    typeof rec.reactions !== 'boolean'
    && typeof rec.mediaUpload !== 'boolean'
    && typeof rec.reply !== 'boolean'
  ) return undefined
  return {
    reactions: rec.reactions === true,
    mediaUpload: rec.mediaUpload === true,
    reply: rec.reply !== false,
  }
}

export function sanitizeMeshChannelMessageReactions(raw: unknown): readonly MeshChannelMessageReaction[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: MeshChannelMessageReaction[] = []
  for (const item of raw.slice(0, 50)) {
    const rec = asObject(item)
    if (!rec) continue
    const emojiType = typeof rec.emojiType === 'string' ? rec.emojiType.trim() : ''
    if (!isValidMeshEmojiType(emojiType)) continue
    const count = typeof rec.count === 'number' && Number.isFinite(rec.count) && rec.count >= 1
      ? Math.trunc(rec.count)
      : 0
    if (count < 1) continue
    const reactionId = boundedLine(rec.reactionId, 256)
    const bySelf = typeof rec.bySelf === 'boolean' ? rec.bySelf : undefined
    out.push({
      emojiType,
      count,
      ...(reactionId !== undefined ? { reactionId } : {}),
      ...(bySelf !== undefined ? { bySelf } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

export function sanitizeMeshChannelMessageItem(raw: unknown): MeshChannelMessageItem | null {
  const rec = asObject(raw)
  if (!rec) return null
  const messageId = boundedLine(rec.messageId, 512)
  const direction = rec.direction === 'inbound' || rec.direction === 'outbound' ? rec.direction : undefined
  const occurredAt = boundedLine(rec.occurredAt, 128)
  if (!messageId || !direction || !occurredAt) return null
  const isBot = typeof rec.isBot === 'boolean' ? rec.isBot : direction === 'outbound'
  const text = boundedMultiline(rec.text, MAX_CHANNEL_SEND_TEXT_CHARS) ?? ''
  const senderName = boundedLine(rec.senderName, 240)
  const senderId = boundedLine(rec.senderId, 256)
  const senderAvatar = sanitizeMeshChannelSenderAvatar(rec.senderAvatar)
  const senderRole: MeshChannelMessageSenderRole =
    typeof rec.senderRole === 'string' && VALID_SENDER_ROLES.has(rec.senderRole as MeshChannelMessageSenderRole)
      ? (rec.senderRole as MeshChannelMessageSenderRole)
      : isBot
      ? 'bot'
      : 'user'
  const state = boundedLine(rec.state, 64)
  const replyToMessageId = boundedLine(rec.replyToMessageId, 512)
  const sessionName = boundedLine(rec.sessionName, 240)
  const code = boundedLine(rec.code, 128)
  const sourceSession = sanitizeMeshChannelSourceSession(rec.sourceSession)
  const reactions = sanitizeMeshChannelMessageReactions(rec.reactions)
  return {
    messageId,
    direction,
    isBot,
    ...(senderName !== undefined ? { senderName } : {}),
    ...(senderId !== undefined ? { senderId } : {}),
    ...(senderAvatar !== undefined ? { senderAvatar } : {}),
    senderRole,
    text,
    occurredAt,
    ...(state !== undefined ? { state } : {}),
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    ...(sessionName !== undefined ? { sessionName } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(sourceSession !== undefined ? { sourceSession } : {}),
    ...(reactions !== undefined ? { reactions } : {}),
  }
}

export function sanitizeMeshChannelBindingItem(raw: unknown): MeshChannelBindingItem | null {
  const rec = asObject(raw)
  if (!rec) return null
  const bindingToken = boundedLine(rec.bindingToken, 256)
  if (!bindingToken) return null
  const sessionId = boundedLine(rec.sessionId, 512)
  const providerId = boundedLine(rec.providerId, 128)
  const nodeId = boundedLine(rec.nodeId, 128)
  const title = boundedLine(rec.title, 240)
  const state = typeof rec.state === 'string'
      && VALID_BINDING_STATES.has(rec.state as NonNullable<MeshChannelBindingItem['state']>)
    ? (rec.state as NonNullable<MeshChannelBindingItem['state']>)
    : undefined
  const updatedAt = boundedLine(rec.updatedAt, 128)
  return {
    bindingToken,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

export function sanitizeMeshChannelResolvedSource(raw: unknown): MeshChannelMessageResolvedSource {
  return typeof raw === 'string' && VALID_RESOLVED_SOURCES.has(raw as MeshChannelMessageResolvedSource)
    ? (raw as MeshChannelMessageResolvedSource)
    : 'activity'
}
