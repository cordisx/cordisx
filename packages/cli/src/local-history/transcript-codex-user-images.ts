import path from 'node:path'
import { extractStagedAttachmentRefFromPath } from '../launcher/attachment-preview.js'
import type { CordisXTaskContentItem, CordisXTaskImagePreviewRef } from '../platform-contracts.js'
import { asObj, asStr } from './transcript-parser-common.js'

const INLINE_CODEX_IMAGE_TAG_RE = /<image\b([^>]*)>(?:[ \t\r\n]*<\/image>)?/giu
const STRAY_CODEX_IMAGE_CLOSE_RE = /(?:^|\n)[ \t]*<\/image>[ \t]*(?=\n|$)/giu
const CODEX_IMAGE_ATTR_RE = /\b(?:name|path|url|src)\s*=/iu
const PATH_ATTR_RE = /\bpath\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/iu
const CODE_SEGMENT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/gu
const ROLLOUT_FILENAME_SESSION_ID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/iu
const SAFE_USER_IMAGE_KEY_EMPTY_PREFIX = '__images_only__'
const SYNTHETIC_USER_ID_RE = /^(?:msg|user)-\d+$/u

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
