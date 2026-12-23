import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ATTACHMENT_MAX_FILE_BYTES } from '../platform-attachments.js'
import type { CordisXTaskImageRolloutRef } from '../platform-contracts.js'
import { readZstdLineAtOffset } from '../local-history/zstd-jsonl-scanner.js'
import {
  attachmentStagingRoot,
  PROFILE_ID_PATTERN,
  SAFE_ATTACHMENT_ID_PATTERN,
  sniffImageMediaType,
} from './attachment-staging.js'

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u
const SAFE_DATA_IMAGE_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/iu
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-(.+)$/iu
const MAX_ROLLOUT_IMAGE_LINE_BYTES = 32 * 1024 * 1024
const MAX_ROLLOUT_IMAGE_INDEX = 32
const MAX_WALK_ENTRIES = 10_000
const MAX_WALK_DEPTH = 6

export interface ResolvedImagePreviewBytes {
  readonly bytes: Buffer
  readonly mediaType: string
}

export interface StagedAttachmentRefFromPath {
  readonly stagedProfileId: string
  readonly stagedId: string
  readonly alt: string
}

export function deriveAttachmentAltFromId(stagedId: string): string {
  const match = UUID_PREFIX_RE.exec(stagedId)
  const label = match?.[1] ?? stagedId
  return label.slice(0, 128) || 'image'
}

/**
 * Parse a Host-staged attachment path (`.../attachments/<profileId>/<attachmentId>`) into a
 * safe opaque reference without ever exposing host filesystem paths to the renderer.
 */
export function extractStagedAttachmentRefFromPath(
  rawPath: string | undefined,
): StagedAttachmentRefFromPath | undefined {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) return undefined
  const normalized = rawPath.trim().replaceAll('\\', '/')
  if (!normalized) return undefined
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length < 3 || segments.includes('..') || segments.includes('.')) return undefined
  const lastIdx = segments.length - 1
  const attachmentsIdx = lastIdx - 2
  if (segments[attachmentsIdx] !== 'attachments') return undefined
  const profileId = segments[lastIdx - 1]!
  const attachmentId = segments[lastIdx]!
  if (!PROFILE_ID_PATTERN.test(profileId) || profileId === '.' || profileId === '..' || profileId.includes('..')) {
    return undefined
  }
  if (!SAFE_ATTACHMENT_ID_PATTERN.test(attachmentId) || attachmentId.includes('..')) {
    return undefined
  }
  return {
    stagedProfileId: profileId,
    stagedId: attachmentId,
    alt: deriveAttachmentAltFromId(attachmentId),
  }
}

export function isValidStagedAttachmentPreviewId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ATTACHMENT_ID_PATTERN.test(value) && !value.includes('..')
}

export function isValidStagedProfileId(value: unknown): value is string {
  return typeof value === 'string'
    && PROFILE_ID_PATTERN.test(value)
    && value !== '.'
    && value !== '..'
    && !value.includes('..')
}

export function isValidRolloutImageRef(value: unknown): value is CordisXTaskImageRolloutRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  const allowedKeys = new Set(['sessionId', 'lineOffset', 'imageIndex'])
  if (!Object.keys(rec).every(key => allowedKeys.has(key))) return false
  if (typeof rec.sessionId !== 'string' || !SAFE_SESSION_ID_PATTERN.test(rec.sessionId)) return false
  if (typeof rec.lineOffset !== 'number' || !Number.isSafeInteger(rec.lineOffset) || rec.lineOffset < 0) return false
  if (
    typeof rec.imageIndex !== 'number'
    || !Number.isInteger(rec.imageIndex)
    || rec.imageIndex < 0
    || rec.imageIndex >= MAX_ROLLOUT_IMAGE_INDEX
  ) {
    return false
  }
  return true
}

/**
 * Safely read raster image bytes from `<homeDir>/attachments/<profileId>/<id>`.
 * Rejects path traversal, symlinks, non-regular files, oversize files, and non-raster bytes (e.g. SVG/HTML).
 */
export async function readStagedImageAttachment(input: {
  readonly homeDirs: readonly string[]
  readonly profileId: string
  readonly id: string
}): Promise<ResolvedImagePreviewBytes | undefined> {
  if (!isValidStagedProfileId(input.profileId) || !isValidStagedAttachmentPreviewId(input.id)) {
    return undefined
  }
  const seenRoots = new Set<string>()
  for (const rawHomeDir of input.homeDirs) {
    if (!rawHomeDir || !path.isAbsolute(rawHomeDir)) continue
    let stagingDir: string
    try {
      stagingDir = attachmentStagingRoot(rawHomeDir, input.profileId)
    } catch {
      continue
    }
    let canonicalRoot: string
    try {
      canonicalRoot = await realpath(stagingDir)
    } catch {
      continue
    }
    if (seenRoots.has(canonicalRoot)) continue
    seenRoots.add(canonicalRoot)

    const candidate = path.join(canonicalRoot, input.id)
    let linkStat
    try {
      linkStat = await lstat(candidate)
    } catch {
      continue
    }
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) continue

    let canonicalFile: string
    try {
      canonicalFile = await realpath(candidate)
    } catch {
      continue
    }
    if (!canonicalFile.startsWith(`${canonicalRoot}${path.sep}`)) continue

    let fileInfo
    try {
      fileInfo = await stat(canonicalFile)
    } catch {
      continue
    }
    if (!fileInfo.isFile() || fileInfo.size < 1 || fileInfo.size > ATTACHMENT_MAX_FILE_BYTES) continue

    let bytes: Buffer
    try {
      bytes = await readFile(canonicalFile)
    } catch {
      continue
    }
    if (bytes.byteLength < 1 || bytes.byteLength > ATTACHMENT_MAX_FILE_BYTES) continue
    const mediaType = sniffImageMediaType(bytes)
    if (!mediaType) continue
    return { bytes, mediaType }
  }
  return undefined
}

async function findCodexRolloutFile(
  rootDir: string,
  sessionId: string,
): Promise<{ readonly canonicalRoot: string; readonly canonicalFile: string } | undefined> {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(rootDir)
  } catch {
    return undefined
  }
  const exactSuffixDash = `-${sessionId}.jsonl`
  const exactName = `${sessionId}.jsonl`
  const exactSuffixDashZst = `-${sessionId}.jsonl.zst`
  const exactNameZst = `${sessionId}.jsonl.zst`
  const stack: { dir: string; depth: number }[] = [{ dir: canonicalRoot, depth: 0 }]
  let visited = 0
  let zstFallback: { readonly canonicalRoot: string; readonly canonicalFile: string } | undefined

  while (stack.length > 0 && visited < MAX_WALK_ENTRIES) {
    const current = stack.pop()!
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      visited += 1
      if (visited > MAX_WALK_ENTRIES) return zstFallback
      const fullPath = path.join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (current.depth < MAX_WALK_DEPTH) {
          stack.push({ dir: fullPath, depth: current.depth + 1 })
        }
        continue
      }
      if (!entry.isFile()) continue
      const isPlain = entry.name.endsWith(exactSuffixDash) || entry.name === exactName
      const isZst = !isPlain && (entry.name.endsWith(exactSuffixDashZst) || entry.name === exactNameZst)
      if (!isPlain && !isZst) continue
      let linkStat
      try {
        linkStat = await lstat(fullPath)
      } catch {
        continue
      }
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) continue
      let canonicalFile: string
      try {
        canonicalFile = await realpath(fullPath)
      } catch {
        continue
      }
      if (!canonicalFile.startsWith(`${canonicalRoot}${path.sep}`)) continue
      if (isPlain) return { canonicalRoot, canonicalFile }
      if (!zstFallback) zstFallback = { canonicalRoot, canonicalFile }
    }
  }
  return zstFallback
}

async function readSingleJsonlLineAtOffset(filePath: string, lineOffset: number): Promise<string | undefined> {
  if (filePath.toLowerCase().endsWith('.zst')) {
    return await readZstdLineAtOffset(filePath, lineOffset, MAX_ROLLOUT_IMAGE_LINE_BYTES)
  }
  const fileInfo = await stat(filePath).catch(() => undefined)
  if (!fileInfo || !fileInfo.isFile() || lineOffset < 0 || lineOffset >= fileInfo.size) return undefined
  const handle = await open(filePath, 'r').catch(() => undefined)
  if (!handle) return undefined
  try {
    const chunks: Buffer[] = []
    let total = 0
    let pos = lineOffset
    const chunkSize = 64 * 1024
    while (pos < fileInfo.size && total < MAX_ROLLOUT_IMAGE_LINE_BYTES) {
      const toRead = Math.min(chunkSize, fileInfo.size - pos, MAX_ROLLOUT_IMAGE_LINE_BYTES - total)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, pos)
      if (bytesRead <= 0) break
      const slice = bytesRead < toRead ? buf.subarray(0, bytesRead) : buf
      const newlineIdx = slice.indexOf(0x0a)
      if (newlineIdx >= 0) {
        chunks.push(slice.subarray(0, newlineIdx))
        total += newlineIdx
        return Buffer.concat(chunks, total).toString('utf8')
      }
      chunks.push(slice)
      total += slice.byteLength
      pos += bytesRead
      if (total >= MAX_ROLLOUT_IMAGE_LINE_BYTES) return undefined
    }
    if (total === 0) return undefined
    return Buffer.concat(chunks, total).toString('utf8')
  } finally {
    await handle.close().catch(() => undefined)
  }
}

function extractImageDataUrlFromRolloutRecord(record: unknown, imageIndex: number): string | undefined {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined
  const rec = record as Record<string, unknown>
  const payload = rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
    ? rec.payload as Record<string, unknown>
    : undefined
  if (!payload) return undefined
  let content: unknown
  if (rec.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    content = payload.content
  } else if (rec.type === 'event_msg' && payload.type === 'item_completed') {
    const item = payload.item && typeof payload.item === 'object' && !Array.isArray(payload.item)
      ? payload.item as Record<string, unknown>
      : undefined
    if (item?.type === 'UserMessage') content = item.content
  }
  if (!Array.isArray(content)) return undefined
  let seen = 0
  for (const rawEntry of content) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = rawEntry as Record<string, unknown>
    const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : ''
    if (type !== 'input_image' && type !== 'image') continue
    if (seen === imageIndex) {
      const candidate = typeof entry.image_url === 'string'
        ? entry.image_url
        : typeof entry.url === 'string'
        ? entry.url
        : undefined
      return candidate?.trim() || undefined
    }
    seen += 1
  }
  return undefined
}

/**
 * Fallback preview loader reading a raster `data:image/*;base64,...` image directly from a Codex
 * rollout JSONL line at `lineOffset`. Strictly confined to `<codexHome>/sessions` and `archived_sessions`.
 */
export async function readCodexRolloutInputImage(input: {
  readonly ref: CordisXTaskImageRolloutRef
  readonly codexHome?: string
  readonly userHomeDir?: string
}): Promise<ResolvedImagePreviewBytes | undefined> {
  if (!isValidRolloutImageRef(input.ref)) return undefined
  const userHome = input.userHomeDir && path.isAbsolute(input.userHomeDir) ? input.userHomeDir : os.homedir()
  const codexHome = input.codexHome && path.isAbsolute(input.codexHome)
    ? input.codexHome
    : (process.env.CODEX_HOME && path.isAbsolute(process.env.CODEX_HOME)
      ? process.env.CODEX_HOME
      : path.join(userHome, '.codex'))
  const searchRoots = [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')]
  let located: { readonly canonicalRoot: string; readonly canonicalFile: string } | undefined
  for (const root of searchRoots) {
    located = await findCodexRolloutFile(root, input.ref.sessionId)
    if (located) break
  }
  if (!located) return undefined

  const rawLine = await readSingleJsonlLineAtOffset(located.canonicalFile, input.ref.lineOffset)
  if (!rawLine) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    return undefined
  }
  const dataUrl = extractImageDataUrlFromRolloutRecord(parsed, input.ref.imageIndex)
  if (!dataUrl) return undefined
  const match = SAFE_DATA_IMAGE_URL_RE.exec(dataUrl)
  if (!match?.[2]) return undefined
  const cleanBase64 = match[2].replace(/\s+/gu, '')
  const bytes = Buffer.from(cleanBase64, 'base64')
  if (bytes.byteLength < 1 || bytes.byteLength > ATTACHMENT_MAX_FILE_BYTES) return undefined
  const mediaType = sniffImageMediaType(bytes)
  if (!mediaType) return undefined
  return { bytes, mediaType }
}
