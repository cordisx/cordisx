import type { ChannelTenantRef } from '@cordisx/channel-runtime'
import type { RasterImageSnapshotV1 } from '@cordisx/protocol/raster-image/v1'
import { isChannelExternalSession } from '../launcher/channel-external-records.js'

export interface MessagesCursorPayload {
  readonly remotePageToken?: string
  readonly remoteStartTime?: string
  readonly remoteEndTime?: string
  readonly activityOffset?: number
}

export const sameTenant = (left: ChannelTenantRef, right: ChannelTenantRef): boolean =>
  left.adapterId === right.adapterId && left.accountId === right.accountId && left.tenantId === right.tenantId

export async function bounded<T>(task: Promise<T>, fallback: T, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task.catch(() => fallback),
      new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(fallback), ms)
        timer.unref()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function safeName(value: string | undefined, fallback: string): string {
  return value?.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 120) || fallback
}

const RAW_SENDER_ID_RE = /^(?:ou_|on_|oc_)[A-Za-z0-9_]+$/u

export function isRawSenderId(value: string | undefined): boolean {
  return typeof value === 'string' && RAW_SENDER_ID_RE.test(value.trim())
}

export function cleanDisplaySenderName(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 120)
  if (!trimmed || RAW_SENDER_ID_RE.test(trimmed)) return undefined
  return trimmed
}

export function rasterImageToDataUrl(avatar: RasterImageSnapshotV1 | undefined): string | undefined {
  if (!avatar || avatar.encoding !== 'base64' || !avatar.data) return undefined
  if (!/^image\/(?:png|jpeg|webp)$/u.test(avatar.mediaType)) return undefined
  return `data:${avatar.mediaType};base64,${avatar.data}`
}

export function previewText(value: string | undefined): string | undefined {
  if (!value) return undefined
  const flat = value.replace(/\s+/gu, ' ').trim()
  if (!flat) return undefined
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat
}

export function encodeConversationCursor(offset: number): string {
  return `chconv1_${Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url')}`
}

export function decodeConversationCursor(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return 0
  if (!raw.startsWith('chconv1_') || raw.length > 256) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice('chconv1_'.length), 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const offset = (parsed as Record<string, unknown>).offset
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) return null
    return offset
  } catch {
    return null
  }
}

export function encodeMessagesCursor(payload: MessagesCursorPayload): string {
  return `chmsg1_${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

export function decodeMessagesCursor(raw: string | undefined): MessagesCursorPayload | null {
  if (raw === undefined || raw === '') return {}
  if (!raw.startsWith('chmsg1_') || raw.length > 2_048) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice('chmsg1_'.length), 'base64url').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const out: {
      remotePageToken?: string
      remoteStartTime?: string
      remoteEndTime?: string
      activityOffset?: number
    } = {}
    if (rec.remotePageToken !== undefined) {
      if (typeof rec.remotePageToken !== 'string' || !rec.remotePageToken || rec.remotePageToken.length > 1_024) {
        return null
      }
      out.remotePageToken = rec.remotePageToken
    }
    if (rec.remoteStartTime !== undefined) {
      if (typeof rec.remoteStartTime !== 'string' || !/^\d{1,12}$/u.test(rec.remoteStartTime)) return null
      out.remoteStartTime = rec.remoteStartTime
    }
    if (rec.remoteEndTime !== undefined) {
      if (typeof rec.remoteEndTime !== 'string' || !/^\d{1,12}$/u.test(rec.remoteEndTime)) return null
      out.remoteEndTime = rec.remoteEndTime
    }
    if (rec.activityOffset !== undefined) {
      if (
        typeof rec.activityOffset !== 'number' || !Number.isSafeInteger(rec.activityOffset)
        || rec.activityOffset < 0 || rec.activityOffset > 1_000_000
      ) return null
      out.activityOffset = rec.activityOffset
    }
    return out
  } catch {
    return null
  }
}

export function parseEpochToIso(raw: string | undefined): string {
  if (!raw) return new Date(0).toISOString()
  const numeric = Number(raw)
  if (Number.isFinite(numeric) && numeric > 0) {
    const ms = numeric < 10_000_000_000 ? numeric * 1000 : numeric
    return new Date(ms).toISOString()
  }
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(0).toISOString()
}

function extractPostText(parsed: Record<string, unknown>): string {
  const locale = (parsed.zh_cn ?? parsed.en_us ?? parsed.ja_jp ?? parsed) as Record<string, unknown> | undefined
  if (!locale || typeof locale !== 'object') return '[富文本消息]'
  const lines: string[] = []
  if (typeof locale.title === 'string' && locale.title.trim()) {
    lines.push(locale.title.trim())
  }
  if (Array.isArray(locale.content)) {
    for (const paragraph of locale.content) {
      if (!Array.isArray(paragraph)) continue
      const parts: string[] = []
      for (const node of paragraph) {
        if (!node || typeof node !== 'object') continue
        const item = node as Record<string, unknown>
        if (item.tag === 'text' && typeof item.text === 'string') parts.push(item.text)
        else if (item.tag === 'a' && typeof item.text === 'string') parts.push(item.text)
        else if (item.tag === 'at') {
          const name = typeof item.user_name === 'string' ? item.user_name : typeof item.user_id === 'string'
            ? item.user_id
            : ''
          if (name) parts.push(`@${name}`)
        } else if (item.tag === 'img') parts.push('[图片]')
        else if (item.tag === 'media') parts.push('[媒体]')
        else if (item.tag === 'emotion' && typeof item.emoji_type === 'string') parts.push(`[${item.emoji_type}]`)
      }
      if (parts.length > 0) lines.push(parts.join(''))
    }
  }
  return lines.join('\n').trim() || '[富文本消息]'
}

function extractInteractiveCardText(parsed: Record<string, unknown>): string {
  const chunks: string[] = []
  const header = parsed.header as Record<string, unknown> | undefined
  const headerTitle = header?.title as Record<string, unknown> | undefined
  if (typeof headerTitle?.content === 'string' && headerTitle.content.trim()) {
    chunks.push(headerTitle.content.trim())
  } else if (typeof parsed.title === 'string' && parsed.title.trim()) {
    chunks.push(parsed.title.trim())
  }
  const collectElements = (nodes: unknown, depth: number): void => {
    if (depth > 8 || !Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      const rec = node as Record<string, unknown>
      if (typeof rec.content === 'string' && rec.content.trim()) chunks.push(rec.content.trim())
      const textObj = rec.text as Record<string, unknown> | undefined
      if (typeof textObj?.content === 'string' && textObj.content.trim()) chunks.push(textObj.content.trim())
      if (Array.isArray(rec.elements)) collectElements(rec.elements, depth + 1)
      if (Array.isArray(rec.columns)) {
        for (const col of rec.columns) {
          if (col && typeof col === 'object' && Array.isArray((col as Record<string, unknown>).elements)) {
            collectElements((col as Record<string, unknown>).elements, depth + 1)
          }
        }
      }
    }
  }
  const body = parsed.body as Record<string, unknown> | undefined
  collectElements(body?.elements ?? parsed.elements, 0)
  return chunks.join('\n').trim() || '[卡片消息]'
}

export function extractRemoteMessageText(
  type: string | undefined,
  content: string | undefined,
  deleted: boolean | undefined,
  mentions: readonly { readonly key?: string; readonly name?: string }[] | undefined,
): string {
  if (deleted) return '[消息已撤回]'
  let rawText = ''
  if (typeof content === 'string' && content.trim()) {
    try {
      const parsed = JSON.parse(content) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if (type === 'text' && typeof rec.text === 'string') {
          rawText = rec.text
        } else if (type === 'post') {
          rawText = extractPostText(rec)
        } else if (type === 'interactive') {
          rawText = extractInteractiveCardText(rec)
        } else if (type === 'image') {
          rawText = '[图片]'
        } else if (type === 'file') {
          const name = typeof rec.file_name === 'string' ? rec.file_name.trim() : ''
          rawText = name ? `[文件: ${name}]` : '[文件]'
        } else if (type === 'audio') {
          rawText = '[语音]'
        } else if (type === 'media') {
          rawText = '[视频]'
        } else if (type === 'sticker') {
          rawText = '[表情]'
        } else if (type === 'share_chat' || type === 'share_user') {
          rawText = '[分享]'
        } else if (typeof rec.text === 'string') {
          rawText = rec.text
        }
      }
    } catch {
      rawText = content
    }
  }
  if (!rawText) {
    if (type === 'image') rawText = '[图片]'
    else if (type === 'file') rawText = '[文件]'
    else if (type === 'audio') rawText = '[语音]'
    else if (type === 'media') rawText = '[视频]'
    else if (type === 'sticker') rawText = '[表情]'
    else if (type === 'interactive') rawText = '[卡片消息]'
    else rawText = content ?? ''
  }
  if (mentions && mentions.length > 0) {
    for (const mention of mentions) {
      if (mention.key && mention.name) {
        rawText = rawText.replaceAll(mention.key, `@${mention.name}`)
      }
    }
  }
  return rawText.replace(/\0/gu, '').slice(0, 16_000)
}

export function inferProviderId(
  sessionId: string,
  explicitProviderId: string | undefined,
  externalSessions: Readonly<Record<string, { readonly providerId?: string; readonly nativeId?: string }>>,
): string | undefined {
  if (explicitProviderId) return explicitProviderId
  const external = externalSessions[sessionId]
  if (external?.providerId) return external.providerId
  if (!isChannelExternalSession(sessionId)) return 'codex'
  return undefined
}
