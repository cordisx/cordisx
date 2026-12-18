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
}

export interface MeshChannelMessagesResponse {
  readonly ok: boolean
  readonly items: readonly MeshChannelMessageItem[]
  readonly nextCursor?: string
  readonly source: MeshChannelMessageResolvedSource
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
}

export interface MeshChannelSendMessageResponse {
  readonly ok: boolean
  readonly messageId?: string
  readonly deliveryId?: string
  readonly state?: string
  readonly occurredAt?: string
  readonly text?: string
  readonly replyToMessageId?: string
  readonly code?: string
  readonly error?: string
}

export const MAX_CHANNEL_SEND_TEXT_CHARS = 16_000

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
} | { readonly ok: false; readonly code: string; readonly message: string } {
  const rawKind = typeof body.kind === 'string' ? body.kind.trim() : ''
  if (!VALID_KINDS.has(rawKind as MeshChannelConversationKind)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'kind must be group, direct, or broadcast' }
  }
  if (typeof body.text !== 'string' || body.text.includes('\0')) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'text must be a valid string' }
  }
  const trimmed = body.text.trim()
  if (!trimmed) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'text must be non-empty' }
  }
  if (trimmed.length > MAX_CHANNEL_SEND_TEXT_CHARS) {
    return {
      ok: false,
      code: 'INVALID_REQUEST',
      message: `text must be at most ${MAX_CHANNEL_SEND_TEXT_CHARS} characters`,
    }
  }
  let replyToMessageId: string | undefined
  if (body.replyToMessageId !== undefined && body.replyToMessageId !== null && body.replyToMessageId !== '') {
    const parsedReply = boundedLine(body.replyToMessageId, 512)
    if (!parsedReply) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'replyToMessageId is invalid' }
    }
    replyToMessageId = parsedReply
  }
  return {
    ok: true,
    data: {
      kind: rawKind as MeshChannelConversationKind,
      text: trimmed,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    },
  }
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
