import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { MESSAGE_ENVELOPE_PREFIX, MESSAGE_ORIGIN_PREFIX, parseMessageEnvelope } from '../launcher/message-envelope.js'
import type {
  CordisXSessionTimelineIndex,
  CordisXTimelineTurnIndexEntry,
  CordisXTurnProjection,
} from '../platform-contracts.js'
import { scanJsonLinesForward } from './jsonl-tail-scanner.js'
import {
  asObj,
  asStr,
  DEFAULT_TURN_LIMIT,
  isCodexCompactedRawLine,
  MAX_TURN_LIMIT,
  parseBeforeCursorIndex,
  sanitizeTurn,
} from './transcript-parser-common.js'
import { extractRecordTiming, normalizeIsoTimestamp } from './transcript-telemetry.js'
import type { LocalTranscriptFormat, TailReadOptions } from './types.js'

const MAX_TIMELINE_PREVIEW_CHARS = 88
const MAX_TIMELINE_INDEX_ENTRIES = 2000
const MAX_TIMELINE_INDEX_CACHE_SIZE = 64

const CODEX_INDEX_MARKERS = [
  Buffer.from('"task_started"'),
  Buffer.from('"task_complete"'),
  Buffer.from('"user_message"'),
  Buffer.from('"UserMessage"'),
  Buffer.from('"ContextCompaction"'),
  Buffer.from('"contextCompaction"'),
  Buffer.from('"context_compacted"'),
  Buffer.from('"type":"compacted"'),
  Buffer.from('"type": "compacted"'),
  Buffer.from('"role":"user"'),
  Buffer.from('"role": "user"'),
]

const CODEX_INDEX_SKIP_MARKERS = [
  Buffer.from('"world_state"'),
  Buffer.from('"additional_tools"'),
  Buffer.from('"function_call_output"'),
  Buffer.from('"custom_tool_call_output"'),
]

const CODEX_INJECTED_USER_PREFIXES = [
  '# AGENTS.md instructions',
  '<INSTRUCTIONS>',
  '<environment_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<skills_instructions>',
  '<subagent_notification>',
]

const AGY_INDEX_MARKERS = [
  Buffer.from('"USER_INPUT"'),
  Buffer.from('"SYSTEM_MESSAGE"'),
]

const CLAUDE_INDEX_MARKERS = [
  Buffer.from('"type":"user"'),
  Buffer.from('"type": "user"'),
]

const CLAUDE_INDEX_SKIP_MARKERS = [
  Buffer.from('"api-request-blob"'),
  Buffer.from('"api-request-shape"'),
  Buffer.from('"file-history-snapshot"'),
]

const timelineIndexCache = new Map<string, CordisXSessionTimelineIndex>()

function sliceWellFormed(value: string, maxUnits: number): string {
  let end = Math.min(value.length, maxUnits)
  while (end > 0) {
    const code = value.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1
      continue
    }
    break
  }
  return value.slice(0, end)
}

function stripEnvelopeAndWrappers(raw: string): string {
  let text = raw.replace(/\r\n/gu, '\n')
  // Unwrap canonical @cordisx/message/2 and @cordisx/message/1 envelopes when present.
  if (text.startsWith(MESSAGE_ENVELOPE_PREFIX) || text.startsWith(MESSAGE_ORIGIN_PREFIX)) {
    const parsed = parseMessageEnvelope(text)
    if (parsed.version === 2 || parsed.version === 1) {
      text = parsed.body
    }
  }
  // Unwrap @cordisx/message/2 YAML frontmatter envelope when present.
  if (text.startsWith('---\n')) {
    const closeIdx = text.indexOf('\n---\n', 4)
    if (closeIdx > 0) {
      const header = text.slice(4, closeIdx)
      if (header.includes('@cordisx/message/')) {
        text = text.slice(closeIdx + 5)
      }
    }
  }
  // Unwrap Antigravity <USER_REQUEST> blocks or strip metadata wrappers.
  const userReq = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(text)
  if (userReq?.[1]?.trim()) {
    text = userReq[1]
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu, '')
      .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gu, '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '')
  }
  return text
}

/**
 * Normalize raw prompt/message text into a compact single-line timeline preview (<= 88 chars),
 * stripping protocol envelopes, injected wrappers, and control characters.
 */
export function sanitizeTimelinePreview(raw: string | undefined, maxChars = MAX_TIMELINE_PREVIEW_CHARS): string {
  if (!raw) return ''
  const unwrapped = stripEnvelopeAndWrappers(raw)
  const compact = unwrapped
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!compact) return ''
  if (compact.length <= maxChars) return compact
  const budget = Math.max(1, maxChars - 1)
  return `${sliceWellFormed(compact, budget).trimEnd()}…`
}

function isInjectedCodexUserText(text: string): boolean {
  const trimmed = text.trimStart()
  return CODEX_INJECTED_USER_PREFIXES.some(prefix => trimmed.startsWith(prefix))
}

function extractCodexContentText(content: unknown): string | undefined {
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

function isCodexRealUserRecord(record: Record<string, unknown>): boolean {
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
    const text = extractCodexContentText(payload.content)
    return Boolean(text && !isInjectedCodexUserText(text))
  }
  return false
}

function extractClaudeUserText(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'user' || record.isSidechain === true) return undefined
  const message = asObj(record.message)
  if (!message) return undefined
  const content = message.content
  let raw: string | undefined
  if (typeof content === 'string') {
    raw = content
  } else if (Array.isArray(content)) {
    const texts: string[] = []
    for (const part of content) {
      const obj = asObj(part)
      if (obj?.type === 'text' && typeof obj.text === 'string') texts.push(obj.text)
    }
    if (texts.length > 0) raw = texts.join('\n')
  }
  if (!raw) return undefined
  const stripped = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '').trim()
  return stripped || undefined
}

function boundTimelineEntries(
  entries: readonly CordisXTimelineTurnIndexEntry[],
): CordisXSessionTimelineIndex {
  const totalTurns = entries.length
  const turns = totalTurns > MAX_TIMELINE_INDEX_ENTRIES
    ? entries.slice(totalTurns - MAX_TIMELINE_INDEX_ENTRIES)
    : entries
  return { totalTurns, turns }
}

function readCache(cacheKey: string): CordisXSessionTimelineIndex | undefined {
  const hit = timelineIndexCache.get(cacheKey)
  if (!hit) return undefined
  timelineIndexCache.delete(cacheKey)
  timelineIndexCache.set(cacheKey, hit)
  return hit
}

function writeCache(cacheKey: string, value: CordisXSessionTimelineIndex): void {
  timelineIndexCache.delete(cacheKey)
  timelineIndexCache.set(cacheKey, value)
  while (timelineIndexCache.size > MAX_TIMELINE_INDEX_CACHE_SIZE) {
    const oldest = timelineIndexCache.keys().next().value
    if (oldest === undefined) break
    timelineIndexCache.delete(oldest)
  }
}

export function clearTimelineIndexCacheForTests(): void {
  timelineIndexCache.clear()
}

/**
 * Build a lightweight full-session timeline index directly from an in-memory array of projected turns
 * (used for live Codex App Server, ACP, AGY, Claude, and mock/remote adapters).
 */
export function buildTimelineIndexFromTurns(
  turns: readonly CordisXTurnProjection[],
  options?: { readonly includeCursors?: boolean },
): CordisXSessionTimelineIndex {
  const includeCursors = options?.includeCursors === true
  const entries: CordisXTimelineTurnIndexEntry[] = turns.map((turn, idx) => {
    const userItem = turn.items.find(item => item.kind === 'user-message' && item.text?.trim())
      ?? turn.items.find(item => item.kind === 'user-message')
    const assistantItem = turn.items.find(item => item.kind === 'assistant-message' && item.text?.trim())
    const fallbackItem = turn.items.find(item => item.text?.trim())
    const preview = sanitizeTimelinePreview(userItem?.text ?? assistantItem?.text ?? fallbackItem?.text)
    const timestamp = normalizeIsoTimestamp(
      turn.startedAt ?? userItem?.startedAt ?? assistantItem?.startedAt ?? turn.completedAt,
    )
    const messageId = userItem?.id
    return {
      index: idx + 1,
      ...(turn.id ? { turnId: turn.id } : {}),
      ...(messageId ? { messageId } : {}),
      preview,
      ...(timestamp ? { timestamp } : {}),
      ...(includeCursors && idx > 0 ? { cursor: `v1:turn:${idx}` } : {}),
    }
  })
  return boundTimelineEntries(entries)
}

/**
 * Paginate an in-memory turn list using `limit` and `beforeCursor` (`v1:turn:<index>`),
 * enabling fast initial windows and O(1) turn jumps for live/ACP adapters without disk transcripts.
 */
export function paginateInMemoryTurns(
  turns: readonly CordisXTurnProjection[],
  options: Pick<TailReadOptions, 'limit' | 'beforeCursor'>,
): {
  readonly turns: readonly CordisXTurnProjection[]
  readonly hasOlderTurns: boolean
  readonly nextBeforeCursor?: string
  readonly totalTurnCount: number
} {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const endIdx = parseBeforeCursorIndex(options.beforeCursor) ?? turns.length
  const clampedEnd = Math.max(0, Math.min(turns.length, endIdx))
  const startIdx = Math.max(0, clampedEnd - limit)
  const slice = turns.slice(startIdx, clampedEnd).map(sanitizeTurn)
  const hasOlderTurns = startIdx > 0
  return {
    turns: slice,
    hasOlderTurns,
    ...(hasOlderTurns ? { nextBeforeCursor: `v1:turn:${startIdx}` } : {}),
    totalTurnCount: turns.length,
  }
}

async function scanCodexRolloutTimelineIndex(filePath: string): Promise<CordisXSessionTimelineIndex> {
  interface WorkingIndexTurn {
    id: string
    startOffset: number
    messageId?: string
    preview: string
    fallbackPreview: string
    timestamp?: string
    hasContent: boolean
  }

  const turns: WorkingIndexTurn[] = []
  const turnsById = new Map<string, WorkingIndexTurn>()
  let currentTurn: WorkingIndexTurn | undefined

  const ensureTurn = (turnId: string | undefined, offset: number): WorkingIndexTurn => {
    if (turnId && turnsById.has(turnId)) {
      currentTurn = turnsById.get(turnId)!
      return currentTurn
    }
    if (!turnId && currentTurn) return currentTurn
    const id = turnId ?? `turn-${offset}`
    const created: WorkingIndexTurn = {
      id,
      startOffset: offset,
      preview: '',
      fallbackPreview: '',
      hasContent: false,
    }
    turns.push(created)
    turnsById.set(id, created)
    currentTurn = created
    return created
  }

  await scanJsonLinesForward(filePath, {
    maxLineBytes: 32 * 1024 * 1024,
    shouldSkipLinePrefix: prefix => {
      const head = prefix.length > 512 ? prefix.subarray(0, 512) : prefix
      if (isCodexCompactedRawLine(head)) return false
      return CODEX_INDEX_SKIP_MARKERS.some(m => head.includes(m))
    },
    shouldIncludeRawLine: buf => {
      if (isCodexCompactedRawLine(buf)) return true
      if (buf.length >= 8192 && CODEX_INDEX_SKIP_MARKERS.some(m => buf.includes(m))) return false
      return CODEX_INDEX_MARKERS.some(marker => buf.includes(marker))
    },
    onRecord({ record, startOffset }) {
      const type = record.type
      const payload = asObj(record.payload)
      if (!payload) return
      const recordTs = normalizeIsoTimestamp(record.timestamp)

      if (type === 'compacted') {
        const latestUsage = asObj(payload.latest_token_usage_record)
        const resumeMeta = asObj(payload.resume_metadata)
        const turnAttribution = asObj(resumeMeta?.turn_attribution)
        const turnId = asStr(payload.turn_id)
          ?? asStr(payload.root_turn_id)
          ?? asStr(latestUsage?.turn_id)
          ?? asStr(latestUsage?.root_turn_id)
          ?? asStr(resumeMeta?.last_started_turn_id)
          ?? asStr(turnAttribution?.turn_id)
        const t = ensureTurn(turnId, startOffset)
        t.hasContent = true
        if (!t.timestamp && recordTs) t.timestamp = recordTs
        const summary = typeof payload.message === 'string' ? sanitizeTimelinePreview(payload.message) : ''
        if (!t.fallbackPreview) t.fallbackPreview = summary || 'Context compacted'
        return
      }

      if (type === 'event_msg') {
        const pt = payload.type
        const turnId = asStr(payload.turn_id) ?? asStr(payload.root_turn_id)
        if (pt === 'task_started') {
          const t = ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
          if (!t.timestamp && recordTs) t.timestamp = recordTs
        } else if (pt === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
          const t = currentTurn && !currentTurn.hasContent
            ? currentTurn
            : ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
          t.hasContent = true
          if (!t.timestamp && recordTs) t.timestamp = recordTs
          if (!t.messageId) t.messageId = `user-${startOffset}`
          if (!t.preview) t.preview = sanitizeTimelinePreview(payload.message)
        } else if (pt === 'context_compacted' || pt === 'compacted') {
          const t = ensureTurn(turnId, startOffset)
          t.hasContent = true
          if (!t.timestamp && recordTs) t.timestamp = recordTs
          const summary = sanitizeTimelinePreview(asStr(payload.summary) ?? asStr(payload.message))
          if (!t.fallbackPreview) t.fallbackPreview = summary || 'Context compacted'
        } else if (pt === 'item_completed') {
          const item = asObj(payload.item)
          if (item?.type === 'UserMessage') {
            const text = extractCodexContentText(item.content)
            if (text) {
              const t = ensureTurn(turnId, startOffset)
              t.hasContent = true
              if (!t.timestamp && recordTs) t.timestamp = recordTs
              if (!t.messageId) t.messageId = asStr(item.id) ?? `item-${startOffset}`
              if (!t.preview) t.preview = sanitizeTimelinePreview(text)
            }
          } else if (item?.type === 'ContextCompaction' || item?.type === 'contextCompaction') {
            const t = ensureTurn(turnId, startOffset)
            t.hasContent = true
            if (!t.timestamp && recordTs) t.timestamp = recordTs
            const summary = sanitizeTimelinePreview(
              extractCodexContentText(item.content) ?? asStr(item.summary) ?? asStr(item.text) ?? asStr(item.message),
            )
            if (!t.fallbackPreview) t.fallbackPreview = summary || 'Context compacted'
          }
        } else if (pt === 'task_complete') {
          const t = ensureTurn(turnId, startOffset)
          const lastMsg = asStr(payload.last_agent_message)
          if (lastMsg) {
            t.hasContent = true
            if (!t.timestamp && recordTs) t.timestamp = recordTs
            if (!t.fallbackPreview) t.fallbackPreview = sanitizeTimelinePreview(lastMsg)
          }
        }
        return
      }

      if (type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
        if (!isCodexRealUserRecord(record)) return
        const text = extractCodexContentText(payload.content)
        if (!text) return
        const meta = asObj(payload.internal_chat_message_metadata_passthrough)
        const metaTurnId = asStr(meta?.turn_id)
        const t = metaTurnId
          ? ensureTurn(metaTurnId, startOffset)
          : currentTurn && !currentTurn.hasContent
          ? currentTurn
          : ensureTurn(`turn-${startOffset}`, startOffset)
        t.hasContent = true
        if (!t.timestamp && recordTs) t.timestamp = recordTs
        if (!t.messageId) t.messageId = asStr(payload.id) ?? `msg-${startOffset}`
        if (!t.preview) t.preview = sanitizeTimelinePreview(text)
      }
    },
  })

  const nonEmpty = turns.filter(t => t.hasContent)
  const entries: CordisXTimelineTurnIndexEntry[] = nonEmpty.map((t, idx) => ({
    index: idx + 1,
    turnId: t.id,
    ...(t.messageId ? { messageId: t.messageId } : {}),
    preview: t.preview || t.fallbackPreview,
    ...(t.timestamp ? { timestamp: t.timestamp } : {}),
    ...(t.startOffset > 0 ? { cursor: `v1:${t.startOffset}` } : {}),
  }))
  return boundTimelineEntries(entries)
}

async function scanAntigravityTimelineIndex(filePath: string): Promise<CordisXSessionTimelineIndex> {
  const entries: CordisXTimelineTurnIndexEntry[] = []
  let sawUserInput = false

  await scanJsonLinesForward(filePath, {
    shouldIncludeRawLine: buf => AGY_INDEX_MARKERS.some(marker => buf.includes(marker)),
    onRecord({ record, startOffset }) {
      const stepType = asStr(record.type)
      const stepIdx = typeof record.step_index === 'number' ? record.step_index : startOffset
      const stepTs = normalizeIsoTimestamp(record.created_at ?? record.timestamp)
      if (stepType === 'USER_INPUT') {
        const preview = sanitizeTimelinePreview(asStr(record.content))
        if (!preview) return
        sawUserInput = true
        entries.push({
          index: entries.length + 1,
          turnId: `agy-turn-${stepIdx}`,
          messageId: `agy-user-${stepIdx}`,
          preview,
          ...(stepTs ? { timestamp: stepTs } : {}),
          ...(startOffset > 0 ? { cursor: `v1:${startOffset}` } : {}),
        })
      } else if (stepType === 'SYSTEM_MESSAGE' && !sawUserInput && entries.length === 0) {
        const raw = asStr(record.content) ?? ''
        const match = /<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/u.exec(raw)
        const inner = (match ? match[1]!.trim() : raw.trim()).replace(/^\[Message\][^\n]*content=/u, '').trim()
        const preview = sanitizeTimelinePreview(inner)
        if (!preview) return
        entries.push({
          index: 1,
          turnId: `agy-turn-${stepIdx}`,
          messageId: `agy-sys-${stepIdx}`,
          preview,
          ...(stepTs ? { timestamp: stepTs } : {}),
          ...(startOffset > 0 ? { cursor: `v1:${startOffset}` } : {}),
        })
      }
    },
  })

  return boundTimelineEntries(entries)
}

async function scanClaudeTimelineIndex(filePath: string): Promise<CordisXSessionTimelineIndex> {
  const entries: CordisXTimelineTurnIndexEntry[] = []

  await scanJsonLinesForward(filePath, {
    shouldIncludeRawLine: buf => {
      if (buf.length > 4096 && CLAUDE_INDEX_SKIP_MARKERS.some(m => buf.includes(m))) return false
      return CLAUDE_INDEX_MARKERS.some(marker => buf.includes(marker))
    },
    onRecord({ record, startOffset }) {
      if (record.isSidechain === true) return
      const text = extractClaudeUserText(record)
      if (!text) return
      const uuid = asStr(record.uuid) ?? String(startOffset)
      const ts = normalizeIsoTimestamp(record.timestamp)
      entries.push({
        index: entries.length + 1,
        turnId: `claude-turn-${uuid}`,
        messageId: `claude-user-${uuid}`,
        preview: sanitizeTimelinePreview(text),
        ...(ts ? { timestamp: ts } : {}),
        ...(startOffset > 0 ? { cursor: `v1:${startOffset}` } : {}),
      })
    },
  })

  return boundTimelineEntries(entries)
}

async function scanAidenTimelineIndex(dirOrFilePath: string): Promise<CordisXSessionTimelineIndex> {
  const entries: CordisXTimelineTurnIndexEntry[] = []
  const promptsPath = dirOrFilePath.endsWith('.json') ? dirOrFilePath : path.join(dirOrFilePath, 'prompts.json')

  try {
    const raw = JSON.parse(await readFile(promptsPath, 'utf8')) as unknown
    const groups = Array.isArray(raw) ? raw : []
    for (const group of groups) {
      const g = asObj(group)
      const prompts = Array.isArray(g?.prompts) ? g.prompts : []
      let currentIdx = -1
      for (const p of prompts) {
        const msg = asObj(p)
        const role = asStr(msg?.role)
        const id = asStr(msg?.id) ?? `aiden-${entries.length}`
        const content = (asStr(msg?.content) ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '').trim()
        const timing = extractRecordTiming(msg)
        if (role === 'human' || role === 'user') {
          if (!content) continue
          const zeroIdx = entries.length
          currentIdx = zeroIdx
          entries.push({
            index: zeroIdx + 1,
            turnId: `aiden-turn-${id}`,
            messageId: `aiden-user-${id}`,
            preview: sanitizeTimelinePreview(content),
            ...(timing.startedAt ? { timestamp: timing.startedAt } : {}),
            ...(zeroIdx > 0 ? { cursor: `v1:turn:${zeroIdx}` } : {}),
          })
        } else if ((role === 'ai' || role === 'assistant') && currentIdx < 0 && content) {
          const zeroIdx = entries.length
          currentIdx = zeroIdx
          entries.push({
            index: zeroIdx + 1,
            turnId: `aiden-turn-${id}`,
            preview: sanitizeTimelinePreview(content),
            ...(timing.startedAt ? { timestamp: timing.startedAt } : {}),
            ...(zeroIdx > 0 ? { cursor: `v1:turn:${zeroIdx}` } : {}),
          })
        }
      }
    }
    return boundTimelineEntries(entries)
  } catch {
    try {
      const files = (await readdir(dirOrFilePath)).filter(name => /^task-\d+\.json$/u.test(name)).sort()
      for (const file of files) {
        const task = asObj(JSON.parse(await readFile(path.join(dirOrFilePath, file), 'utf8')))
        if (!task) continue
        const subject = asStr(task.subject)
        const desc = asStr(task.description)
        if (!subject && !desc) continue
        const id = asStr(task.id) ?? file
        const timing = extractRecordTiming(task)
        const zeroIdx = entries.length
        entries.push({
          index: zeroIdx + 1,
          turnId: `aiden-task-${id}`,
          ...(subject ? { messageId: `aiden-subj-${id}` } : {}),
          preview: sanitizeTimelinePreview(subject ?? desc),
          ...(timing.startedAt ? { timestamp: timing.startedAt } : {}),
          ...(zeroIdx > 0 ? { cursor: `v1:turn:${zeroIdx}` } : {}),
        })
      }
    } catch {
      // Empty / unreadable Aiden directory.
    }
    return boundTimelineEntries(entries)
  }
}

async function resolveCacheKey(format: LocalTranscriptFormat, transcriptPath: string): Promise<string | undefined> {
  try {
    if (format === 'aiden-dir') {
      const promptsPath = transcriptPath.endsWith('.json')
        ? transcriptPath
        : path.join(transcriptPath, 'prompts.json')
      const targetStat = await stat(promptsPath).catch(() => stat(transcriptPath))
      return `${format}\0${transcriptPath}\0${targetStat.mtimeMs}\0${targetStat.size}`
    }
    const targetStat = await stat(transcriptPath)
    return `${format}\0${transcriptPath}\0${targetStat.mtimeMs}\0${targetStat.size}`
  } catch {
    return undefined
  }
}

/**
 * Extract a fast, lightweight full-session turn outline across all local transcript formats
 * with an in-memory `(path, mtimeMs, size)` LRU cache.
 */
export async function readTranscriptTimelineIndex(
  format: LocalTranscriptFormat,
  transcriptPath: string,
): Promise<CordisXSessionTimelineIndex> {
  const cacheKey = await resolveCacheKey(format, transcriptPath)
  if (cacheKey) {
    const cached = readCache(cacheKey)
    if (cached) return cached
  }

  let index: CordisXSessionTimelineIndex
  switch (format) {
    case 'codex-rollout':
      index = await scanCodexRolloutTimelineIndex(transcriptPath)
      break
    case 'agy-transcript':
      index = await scanAntigravityTimelineIndex(transcriptPath)
      break
    case 'claude-jsonl':
      index = await scanClaudeTimelineIndex(transcriptPath)
      break
    case 'aiden-dir':
      index = await scanAidenTimelineIndex(transcriptPath)
      break
  }

  if (cacheKey) writeCache(cacheKey, index)
  return index
}
