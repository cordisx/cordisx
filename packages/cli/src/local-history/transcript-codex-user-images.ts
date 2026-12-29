import path from 'node:path'
import { extractStagedAttachmentRefFromPath } from '../launcher/attachment-preview.js'
import type { CordisXTaskContentItem, CordisXTaskImagePreviewRef } from '../platform-contracts.js'
import { asObj, asStr } from './transcript-parser-common.js'
import { normalizeIsoTimestamp } from './transcript-telemetry.js'

const INLINE_CODEX_IMAGE_TAG_RE = /<image\b([^>]*)>(?:[ \t\r\n]*<\/image>)?/giu
const STRAY_CODEX_IMAGE_CLOSE_RE = /(?:^|\n)[ \t]*<\/image>[ \t]*(?=\n|$)/giu
const CODEX_IMAGE_ATTR_RE = /\b(?:name|path|url|src)\s*=/iu
const PATH_ATTR_RE = /\bpath\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/iu
const CODE_SEGMENT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/gu
const ROLLOUT_FILENAME_SESSION_ID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/iu
const SAFE_USER_IMAGE_KEY_EMPTY_PREFIX = '__images_only__'
const SYNTHETIC_USER_ID_RE = /^(?:msg|user)-\d+$/u

export const CODEX_USER_MESSAGE_ECHO_WINDOW_MS = 5_000

export type CodexUserMessageSource = 'response_item' | 'item_completed' | 'user_message'

export interface CodexLastUserRecord {
  readonly normalizedKey: string
  readonly sources: Set<CodexUserMessageSource>
  readonly timestampMs?: number
}

export function parseIsoTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

export function isCodexUserMessageEcho(
  lastUser: CodexLastUserRecord | undefined,
  incoming: {
    readonly source: CodexUserMessageSource
    readonly normalizedKey: string
    readonly timestampMs?: number
  },
): boolean {
  if (!lastUser || !incoming.normalizedKey) return false
  if (lastUser.normalizedKey !== incoming.normalizedKey) return false
  if (lastUser.sources.has(incoming.source)) return false
  if (
    lastUser.timestampMs !== undefined
    && incoming.timestampMs !== undefined
    && Math.abs(incoming.timestampMs - lastUser.timestampMs) > CODEX_USER_MESSAGE_ECHO_WINDOW_MS
  ) {
    return false
  }
  return true
}

export function recordCodexUserMessageEcho(
  prev: CodexLastUserRecord | undefined,
  incoming: {
    readonly source: CodexUserMessageSource
    readonly normalizedKey: string
    readonly timestampMs?: number
  },
): CodexLastUserRecord | undefined {
  if (!incoming.normalizedKey) return undefined
  if (isCodexUserMessageEcho(prev, incoming) && prev) {
    const sources = new Set(prev.sources)
    sources.add(incoming.source)
    return {
      normalizedKey: prev.normalizedKey,
      sources,
      ...(incoming.timestampMs !== undefined
        ? { timestampMs: incoming.timestampMs }
        : prev.timestampMs !== undefined
        ? { timestampMs: prev.timestampMs }
        : {}),
    }
  }
  return {
    normalizedKey: incoming.normalizedKey,
    sources: new Set([incoming.source]),
    ...(incoming.timestampMs !== undefined ? { timestampMs: incoming.timestampMs } : {}),
  }
}

export function cloneCodexLastUserRecord(record: CodexLastUserRecord | undefined): CodexLastUserRecord | undefined {
  if (!record) return undefined
  return {
    normalizedKey: record.normalizedKey,
    sources: new Set(record.sources),
    ...(record.timestampMs !== undefined ? { timestampMs: record.timestampMs } : {}),
  }
}

const CODEX_INJECTED_USER_PREFIXES = [
  '# AGENTS.md instructions',
  '<INSTRUCTIONS>',
  '<environment_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<skills_instructions>',
  '<subagent_notification>',
]

export function isInjectedCodexUserText(text: string): boolean {
  const trimmed = text.trimStart()
  return CODEX_INJECTED_USER_PREFIXES.some(prefix => trimmed.startsWith(prefix))
}

export function extractCodexContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() ? content : undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const raw of content) {
    const item = asObj(raw)
    if (!item) continue
    const t = asStr(item.type)?.toLowerCase()
    if (
      (t === 'text' || t === 'input_text' || t === 'output_text' || t === 'summary_text')
      && typeof item.text === 'string'
    ) {
      parts.push(item.text)
    }
  }
  const joined = parts.join('\n')
  return joined.trim() ? joined : undefined
}

export function isCodexRealUserRecord(record: Record<string, unknown>): boolean {
  const type = record.type
  const payload = asObj(record.payload)
  if (!payload) return false
  if (type === 'event_msg') {
    if (payload.type === 'user_message') return true
    if (payload.type === 'item_completed' && asObj(payload.item)?.type === 'UserMessage') return true
    return false
  }
  if (type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    const meta = asObj(payload.internal_chat_message_metadata_passthrough)
    const kinds = Array.isArray(meta?.content_item_kinds) ? meta.content_item_kinds : undefined
    if (kinds?.includes('user.text')) return true
    if (Array.isArray(payload.content)) {
      const hasImage = payload.content.some(raw => {
        const t = asStr(asObj(raw)?.type)?.toLowerCase()
        return t === 'input_image' || t === 'image' || t === 'local_image' || t === 'localimage'
      })
      if (hasImage) return true
    }
    const text = extractCodexContentText(payload.content)
    return Boolean(text && !isInjectedCodexUserText(text))
  }
  return false
}

export function buildCodexInputAssociation(
  clientId: string | undefined,
): CordisXTaskContentItem['inputAssociation'] | undefined {
  if (!clientId || !/^[A-Za-z0-9._:-]{1,160}$/u.test(clientId)) return undefined
  return {
    contract: 'cordisx.platform-history-input-association/v1',
    schemaVersion: 1,
    inputId: clientId,
  }
}

export function extractCodexFallbackUserEchoCandidate(record: Record<string, unknown>): {
  readonly source: CodexUserMessageSource
  readonly normalizedKey: string
  readonly timestampMs?: number
  readonly turnId?: string
} | undefined {
  const type = record.type
  const payload = asObj(record.payload)
  if (!payload) return undefined
  const timestampMs = parseIsoTimestampMs(normalizeIsoTimestamp(record.timestamp))
  if (type === 'event_msg') {
    const turnId = asStr(payload.turn_id) ?? asStr(payload.root_turn_id)
    if (payload.type === 'user_message' && typeof payload.message === 'string') {
      return {
        source: 'user_message',
        normalizedKey: normalizeCodexUserPromptKey(payload.message),
        ...(timestampMs !== undefined ? { timestampMs } : {}),
        ...(turnId ? { turnId } : {}),
      }
    }
    if (payload.type === 'item_completed') {
      const item = asObj(payload.item)
      if (item?.type === 'UserMessage') {
        return {
          source: 'item_completed',
          normalizedKey: normalizeCodexUserPromptKey(extractCodexContentText(item.content)),
          ...(timestampMs !== undefined ? { timestampMs } : {}),
          ...(turnId ? { turnId } : {}),
        }
      }
    }
    return undefined
  }
  if (type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    const meta = asObj(payload.internal_chat_message_metadata_passthrough)
    const turnId = asStr(meta?.turn_id)
    return {
      source: 'response_item',
      normalizedKey: normalizeCodexUserPromptKey(extractCodexContentText(payload.content)),
      ...(timestampMs !== undefined ? { timestampMs } : {}),
      ...(turnId ? { turnId } : {}),
    }
  }
  return undefined
}

export interface StrippedInlineCodexImages {
  readonly text: string
  readonly imagePaths: readonly string[]
  readonly imageCount: number
}

/**
 * Strip Codex-injected `<image name=[Image #1] path="..."> </image>`, unclosed `<image ...>`,
 * and standalone closing `</image>` tags outside Markdown code fences and inline code spans,
 * returning cleaned text and any embedded `path` attribute values.
 */
export function stripInlineCodexImageTagsForHost(raw: string): StrippedInlineCodexImages {
  if (!raw || !/<\/?image\b/iu.test(raw)) return { text: raw, imagePaths: [], imageCount: 0 }
  let imageCount = 0
  let strippedClose = false
  const imagePaths: string[] = []
  const parts = raw.split(CODE_SEGMENT_RE)
  const rebuilt = parts.map((segment, index) => {
    if (index % 2 === 1) return segment
    const afterOpen = segment.replace(INLINE_CODEX_IMAGE_TAG_RE, (match, attrs: string) => {
      const hasClose = /<\/image>\s*$/iu.test(match)
      if (!CODEX_IMAGE_ATTR_RE.test(attrs)) {
        if (!hasClose) return match
        const inner = match.replace(/^<image\b[^>]*>/iu, '').replace(/<\/image>\s*$/iu, '')
        if (inner.trim().length > 0) return match
      }
      imageCount += 1
      const pathMatch = PATH_ATTR_RE.exec(attrs)
      const extractedPath = pathMatch?.[1] ?? pathMatch?.[2] ?? pathMatch?.[3]
      if (extractedPath) imagePaths.push(extractedPath)
      return '\u0000IMG\u0000'
    })
    return afterOpen.replace(STRAY_CODEX_IMAGE_CLOSE_RE, () => {
      strippedClose = true
      return '\u0000IMG\u0000'
    })
  }).join('')
  if (imageCount === 0 && !strippedClose) return { text: raw, imagePaths: [], imageCount: 0 }
  const cleaned = rebuilt
    .replace(/[ \t]+\u0000IMG\u0000[ \t]+/gu, ' ')
    .replace(/[ \t]*\u0000IMG\u0000[ \t]*/gu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  return { text: cleaned, imagePaths, imageCount }
}

export function extractCodexSessionIdFromPath(filePath: string): string | undefined {
  const base = path.basename(filePath)
  const match = ROLLOUT_FILENAME_SESSION_ID_RE.exec(base)
  return match?.[1]
}

export function normalizeCodexUserPromptKey(text: string | undefined): string {
  if (!text) return ''
  return stripInlineCodexImageTagsForHost(text.replace(/\r\n/gu, '\n')).text.trim()
}

export interface ExtractedCodexUserMedia {
  readonly text: string | undefined
  readonly normalizedKey: string
  readonly imageCount: number
  readonly imageAttachments: readonly CordisXTaskImagePreviewRef[]
}

/**
 * Extract clean user text (with inline Codex `<image ...>` tags stripped), total image count,
 * and lightweight preview refs (`stagedId`/`stagedProfileId` + `rolloutImage` fallback) from a
 * Codex `user_message`, `UserMessage`, or `response_item` user content payload.
 */
export function extractCodexUserMessageMedia(
  content: unknown,
  ctx: {
    readonly sessionId?: string | undefined
    readonly lineOffset: number
    readonly itemIdPrefix: string
  },
): ExtractedCodexUserMedia {
  const textParts: string[] = []
  const stagedRefs: { readonly stagedProfileId: string; readonly stagedId: string; readonly alt: string }[] = []
  const stagedSeen = new Set<string>()
  const rolloutRefs: { readonly sessionId: string; readonly lineOffset: number; readonly imageIndex: number }[] = []
  let inlineTagCount = 0
  let explicitImageEntryCount = 0
  let rolloutImageCursor = 0

  const addStagedPath = (rawPath: string | undefined): void => {
    const parsed = extractStagedAttachmentRefFromPath(rawPath)
    if (!parsed) return
    const key = `${parsed.stagedProfileId}/${parsed.stagedId}`
    if (stagedSeen.has(key)) return
    stagedSeen.add(key)
    stagedRefs.push(parsed)
  }

  const processText = (rawText: string): void => {
    const stripped = stripInlineCodexImageTagsForHost(rawText.replace(/\r\n/gu, '\n'))
    inlineTagCount += stripped.imageCount
    for (const p of stripped.imagePaths) addStagedPath(p)
    if (stripped.text.trim().length > 0) {
      textParts.push(stripped.text.trim())
    }
  }

  if (typeof content === 'string') {
    processText(content)
  } else if (Array.isArray(content)) {
    for (const rawEntry of content) {
      const entry = asObj(rawEntry)
      if (!entry) continue
      const t = asStr(entry.type)?.toLowerCase()
      if (
        (t === 'text' || t === 'input_text' || t === 'output_text' || t === 'summary_text')
        && typeof entry.text === 'string'
      ) {
        processText(entry.text)
        continue
      }
      if (t === 'local_image' || t === 'localimage') {
        explicitImageEntryCount += 1
        addStagedPath(asStr(entry.path))
        continue
      }
      if (t === 'input_image' || t === 'image') {
        explicitImageEntryCount += 1
        const imageIndex = rolloutImageCursor
        rolloutImageCursor += 1
        if (ctx.sessionId) {
          rolloutRefs.push({
            sessionId: ctx.sessionId,
            lineOffset: ctx.lineOffset,
            imageIndex,
          })
        }
        const rawPath = asStr(entry.path)
        if (rawPath) addStagedPath(rawPath)
      }
    }
  }

  const mergedCount = Math.max(stagedRefs.length, rolloutRefs.length)
  const imageAttachments: CordisXTaskImagePreviewRef[] = []
  for (let i = 0; i < mergedCount; i += 1) {
    const staged = stagedRefs[i]
    const rolloutImage = rolloutRefs[i]
    imageAttachments.push({
      id: staged ? `staged:${staged.stagedProfileId}/${staged.stagedId}` : `${ctx.itemIdPrefix}-img-${i + 1}`,
      ...(staged ? { stagedId: staged.stagedId, stagedProfileId: staged.stagedProfileId, alt: staged.alt } : {}),
      ...(rolloutImage ? { rolloutImage } : {}),
    })
  }

  const joinedText = textParts.join('\n').trim()
  const text = joinedText.length > 0 ? joinedText : undefined
  const imageCount = Math.max(inlineTagCount, explicitImageEntryCount, imageAttachments.length)
  const normalizedKey = text ? text : (imageCount > 0 ? `${SAFE_USER_IMAGE_KEY_EMPTY_PREFIX}:${ctx.lineOffset}` : '')
  return { text, normalizedKey, imageCount, imageAttachments }
}

function mergeImageAttachments(
  existing: readonly CordisXTaskImagePreviewRef[] | undefined,
  incoming: readonly CordisXTaskImagePreviewRef[] | undefined,
): readonly CordisXTaskImagePreviewRef[] | undefined {
  const first = existing ?? []
  const second = incoming ?? []
  if (first.length === 0 && second.length === 0) return undefined
  if (first.length === 0) return second
  if (second.length === 0) return first

  const merged = first.map(ref => ({ ...ref }))
  const indexByStagedKey = new Map<string, number>()
  const indexById = new Map<string, number>()
  for (let i = 0; i < merged.length; i += 1) {
    const ref = merged[i]!
    indexById.set(ref.id, i)
    if (ref.stagedId) {
      indexByStagedKey.set(`${ref.stagedProfileId ?? ''}/${ref.stagedId}`, i)
    }
  }

  for (const inc of second) {
    const stagedKey = inc.stagedId ? `${inc.stagedProfileId ?? ''}/${inc.stagedId}` : undefined
    let matchIdx = (stagedKey ? indexByStagedKey.get(stagedKey) : undefined) ?? indexById.get(inc.id)
    if (matchIdx === undefined) {
      // Pair a staged-only ref with a rollout-only ref at an unmatched slot (e.g. `response_item` + `UserMessage`).
      const pairCandidateIdx = merged.findIndex(cur =>
        (Boolean(cur.stagedId) && !cur.rolloutImage && !inc.stagedId && Boolean(inc.rolloutImage))
        || (!cur.stagedId && Boolean(cur.rolloutImage) && Boolean(inc.stagedId) && !inc.rolloutImage)
      )
      if (pairCandidateIdx >= 0) matchIdx = pairCandidateIdx
    }
    if (matchIdx !== undefined) {
      const target = merged[matchIdx]!
      const combined: CordisXTaskImagePreviewRef = {
        ...target,
        ...(inc.stagedId && !target.stagedId
          ? { stagedId: inc.stagedId, stagedProfileId: inc.stagedProfileId }
          : {}),
        ...(inc.rolloutImage && !target.rolloutImage ? { rolloutImage: inc.rolloutImage } : {}),
        ...(inc.alt && !target.alt ? { alt: inc.alt } : {}),
        ...(inc.mediaType && !target.mediaType ? { mediaType: inc.mediaType } : {}),
        ...(inc.dataUrl && !target.dataUrl ? { dataUrl: inc.dataUrl } : {}),
      }
      merged[matchIdx] = combined
      if (combined.stagedId) {
        indexByStagedKey.set(`${combined.stagedProfileId ?? ''}/${combined.stagedId}`, matchIdx)
      }
      continue
    }
    const nextIdx = merged.length
    merged.push({ ...inc })
    indexById.set(inc.id, nextIdx)
    if (stagedKey) indexByStagedKey.set(stagedKey, nextIdx)
  }
  return merged
}

/**
 * Merge a duplicate Codex user-message projection (e.g. `response_item` + `item_completed.UserMessage`)
 * into the existing turn item, preferring canonical IDs and preserving attachment refs and `inputAssociation`.
 */
export function mergeCodexUserItems(
  existing: CordisXTaskContentItem,
  incoming: {
    readonly id: string
    readonly text?: string
    readonly startedAt?: string
    readonly inputAssociation?: CordisXTaskContentItem['inputAssociation']
    readonly imageCount: number
    readonly imageAttachments: readonly CordisXTaskImagePreviewRef[]
  },
): CordisXTaskContentItem {
  const existingIsSynthetic = SYNTHETIC_USER_ID_RE.test(existing.id)
  const incomingIsSynthetic = SYNTHETIC_USER_ID_RE.test(incoming.id)
  const id = existingIsSynthetic && !incomingIsSynthetic ? incoming.id : existing.id
  const text = existing.text ?? incoming.text
  const startedAt = existing.startedAt ?? incoming.startedAt
  const inputAssociation = existing.inputAssociation ?? incoming.inputAssociation
  const imageAttachments = mergeImageAttachments(existing.imageAttachments, incoming.imageAttachments)
  const mergedImageCount = Math.max(
    existing.attachmentSummary?.images ?? 0,
    incoming.imageCount,
    imageAttachments?.length ?? 0,
  )
  return {
    ...existing,
    id,
    ...(text !== undefined ? { text } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(inputAssociation !== undefined ? { inputAssociation } : {}),
    ...(mergedImageCount > 0 ? { attachmentSummary: { images: mergedImageCount } } : {}),
    ...(imageAttachments && imageAttachments.length > 0 ? { imageAttachments } : {}),
  }
}
