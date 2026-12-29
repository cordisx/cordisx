import type { Stats } from 'node:fs'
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
  canResumeTimelineIndexIncrementally,
  clearTimelineIndexCacheForTests,
  type CodexWorkingState,
  getTimelineIndexCacheStatsForTests,
  type PersistedTrailingTurn,
  readTimelineIndexDiskCache,
  readTimelineIndexMemoryCache,
  recordTimelineIndexCacheStat,
  resetTimelineIndexCacheStatsForTests,
  type TimelineIndexCacheEntry,
  type TimelineIndexCacheStats,
  type WorkingIndexTurn,
  writeTimelineIndexDiskCache,
  writeTimelineIndexMemoryCache,
} from './timeline-index-cache.js'
import {
  cloneCodexLastUserRecord,
  extractCodexContentText,
  isCodexRealUserRecord,
  isCodexUserMessageEcho,
  normalizeCodexUserPromptKey,
  parseIsoTimestampMs,
  recordCodexUserMessageEcho,
} from './transcript-codex-user-images.js'
import {
  asObj,
  asStr,
  DEFAULT_TURN_LIMIT,
  isCodexCompactedRawLine,
  MAX_TURN_LIMIT,
  parseBeforeCursorIndex,
  parseBeforeCursorOffset,
  sanitizeTurn,
} from './transcript-parser-common.js'
import { extractRecordTiming, normalizeIsoTimestamp } from './transcript-telemetry.js'
import type { LocalTranscriptFormat, TailReadOptions } from './types.js'

export {
  clearTimelineIndexCacheForTests,
  getTimelineIndexCacheStatsForTests,
  resetTimelineIndexCacheStatsForTests,
  type TimelineIndexCacheStats,
}

const MAX_TIMELINE_PREVIEW_CHARS = 88
const MAX_TIMELINE_INDEX_ENTRIES = 2000

const CODEX_INDEX_MARKERS = [
  Buffer.from('"task_started"'),
  Buffer.from('"task_complete"'),
  Buffer.from('"turn_aborted"'),
  Buffer.from('"token_count"'),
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

function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
}

function posInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined
}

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
    const activeContextTokens = nonNegInt(turn.usage?.inputTokens)
    const contextWindow = posInt(turn.usage?.contextWindow)
    const compactionCount = turn.items.filter(item => item.activity?.kind === 'compaction').length
    const isCompaction = compactionCount > 0
    return {
      index: idx + 1,
      ...(turn.id ? { turnId: turn.id } : {}),
      ...(messageId ? { messageId } : {}),
      preview,
      ...(timestamp ? { timestamp } : {}),
      ...(includeCursors && idx > 0 ? { cursor: `v1:turn:${idx}` } : {}),
      ...(activeContextTokens !== undefined ? { activeContextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(isCompaction ? { isCompaction: true, compactionCount } : {}),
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

function createEmptyCodexWorkingState(): CodexWorkingState {
  return {
    turns: [],
    turnsById: new Map(),
    droppedPrefixCount: 0,
  }
}

function cloneWorkingTurn(turn: WorkingIndexTurn): WorkingIndexTurn {
  return {
    ...turn,
    ...(turn.seenCompactionIds ? { seenCompactionIds: new Set(turn.seenCompactionIds) } : {}),
    ...(turn.lastUserRecord ? { lastUserRecord: cloneCodexLastUserRecord(turn.lastUserRecord) } : {}),
  }
}

function cloneCodexWorkingState(state: CodexWorkingState): CodexWorkingState {
  const turns = state.turns.map(cloneWorkingTurn)
  const turnsById = new Map<string, WorkingIndexTurn>()
  for (const t of turns) turnsById.set(t.id, t)
  const currentTurn = state.currentTurn ? turnsById.get(state.currentTurn.id) : undefined
  return {
    turns,
    turnsById,
    ...(currentTurn ? { currentTurn } : {}),
    droppedPrefixCount: state.droppedPrefixCount,
  }
}

function reconstructCodexWorkingState(
  index: CordisXSessionTimelineIndex,
  trailingTurn?: PersistedTrailingTurn,
): CodexWorkingState {
  const state = createEmptyCodexWorkingState()
  state.droppedPrefixCount = Math.max(0, index.totalTurns - index.turns.length)
  for (const entry of index.turns) {
    const id = entry.turnId ?? `turn-${entry.index}`
    const turn: WorkingIndexTurn = {
      id,
      startOffset: parseBeforeCursorOffset(entry.cursor) ?? 0,
      ...(entry.messageId ? { messageId: entry.messageId } : {}),
      preview: entry.preview,
      fallbackPreview: '',
      ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      hasContent: true,
      ...(entry.activeContextTokens !== undefined ? { activeContextTokens: entry.activeContextTokens } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.isCompaction ? { isCompaction: true } : {}),
      compactionCount: entry.compactionCount ?? (entry.isCompaction ? 1 : 0),
      pendingCompaction: false,
    }
    state.turns.push(turn)
    state.turnsById.set(turn.id, turn)
    state.currentTurn = turn
  }
  if (trailingTurn && !state.turnsById.has(trailingTurn.id)) {
    const turn: WorkingIndexTurn = {
      id: trailingTurn.id,
      startOffset: trailingTurn.startOffset,
      preview: '',
      fallbackPreview: '',
      ...(trailingTurn.timestamp ? { timestamp: trailingTurn.timestamp } : {}),
      hasContent: false,
      ...(trailingTurn.activeContextTokens !== undefined
        ? { activeContextTokens: trailingTurn.activeContextTokens }
        : {}),
      ...(trailingTurn.contextWindow !== undefined ? { contextWindow: trailingTurn.contextWindow } : {}),
      compactionCount: 0,
      pendingCompaction: false,
    }
    state.turns.push(turn)
    state.turnsById.set(turn.id, turn)
    state.currentTurn = turn
  }
  return state
}

function finalizeCodexWorkingState(state: CodexWorkingState): CordisXSessionTimelineIndex {
  const nonEmpty = state.turns.filter(t => t.hasContent)
  const totalTurns = state.droppedPrefixCount + nonEmpty.length
  const sliceStart = nonEmpty.length > MAX_TIMELINE_INDEX_ENTRIES
    ? nonEmpty.length - MAX_TIMELINE_INDEX_ENTRIES
    : 0
  const slice = sliceStart > 0 ? nonEmpty.slice(sliceStart) : nonEmpty
  const turns: CordisXTimelineTurnIndexEntry[] = slice.map((t, idx) => ({
    index: state.droppedPrefixCount + sliceStart + idx + 1,
    turnId: t.id,
    ...(t.messageId ? { messageId: t.messageId } : {}),
    preview: t.preview || t.fallbackPreview,
    ...(t.timestamp ? { timestamp: t.timestamp } : {}),
    ...(t.startOffset > 0 ? { cursor: `v1:${t.startOffset}` } : {}),
    ...(t.activeContextTokens !== undefined ? { activeContextTokens: t.activeContextTokens } : {}),
    ...(t.contextWindow !== undefined ? { contextWindow: t.contextWindow } : {}),
    ...(t.isCompaction ? { isCompaction: true, compactionCount: t.compactionCount } : {}),
  }))
  return { totalTurns, turns }
}

function ensureCodexTurn(state: CodexWorkingState, turnId: string | undefined, offset: number): WorkingIndexTurn {
  if (turnId && state.turnsById.has(turnId)) {
    state.currentTurn = state.turnsById.get(turnId)!
    return state.currentTurn
  }
  if (!turnId && state.currentTurn) return state.currentTurn
  const id = turnId ?? `turn-${offset}`
  const created: WorkingIndexTurn = {
    id,
    startOffset: offset,
    preview: '',
    fallbackPreview: '',
    hasContent: false,
    compactionCount: 0,
    pendingCompaction: false,
  }
  state.turns.push(created)
  state.turnsById.set(id, created)
  state.currentTurn = created
  return created
}

function markCodexCompaction(
  turn: WorkingIndexTurn,
  options: { readonly id?: string | undefined; readonly pairCandidate: boolean },
): void {
  turn.isCompaction = true
  if (options.id) {
    if (turn.seenCompactionIds?.has(options.id)) return
    turn.seenCompactionIds ??= new Set()
    turn.seenCompactionIds.add(options.id)
  }
  if (!options.pairCandidate && turn.pendingCompaction) {
    turn.pendingCompaction = false
    return
  }
  turn.compactionCount += 1
  turn.pendingCompaction = options.pairCandidate
}

function applyCodexCompactionMetrics(turn: WorkingIndexTurn, payload: Record<string, unknown>): void {
  const latestUsage = asObj(payload.latest_token_usage_record)
  const usage = asObj(latestUsage?.usage) ?? latestUsage
  const inputTokens = nonNegInt(usage?.input_tokens ?? usage?.inputTokens)
  const ctxWindow = posInt(
    usage?.model_context_window ?? usage?.context_window
      ?? latestUsage?.model_context_window ?? latestUsage?.context_window
      ?? payload.model_context_window ?? payload.context_window,
  )
  if (inputTokens !== undefined) turn.activeContextTokens = inputTokens
  if (ctxWindow !== undefined) turn.contextWindow = ctxWindow
}

function applyCodexRecord(state: CodexWorkingState, record: Record<string, unknown>, startOffset: number): void {
  const type = record.type
  const payload = asObj(record.payload)
  if (!payload) return
  const recordTs = normalizeIsoTimestamp(record.timestamp)
  const recordTsMs = parseIsoTimestampMs(recordTs)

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
    const t = ensureCodexTurn(state, turnId, startOffset)
    t.hasContent = true
    t.lastUserRecord = undefined
    if (!t.timestamp && recordTs) t.timestamp = recordTs
    const summary = typeof payload.message === 'string' ? sanitizeTimelinePreview(payload.message) : ''
    if (!t.fallbackPreview) t.fallbackPreview = summary || 'Context compacted'
    applyCodexCompactionMetrics(t, payload)
    markCodexCompaction(t, {
      id: asStr(payload.window_id) ?? asStr(payload.compaction_response_id),
      pairCandidate: true,
    })
    return
  }

  if (type === 'event_msg') {
    const pt = payload.type
    const turnId = asStr(payload.turn_id) ?? asStr(payload.root_turn_id)
    if (pt === 'task_started') {
      const t = ensureCodexTurn(state, turnId ?? `turn-${startOffset}`, startOffset)
      if (!t.timestamp && recordTs) t.timestamp = recordTs
    } else if (pt === 'token_count') {
      const info = asObj(payload.info)
      if (!info) return
      const lastUsage = asObj(info.last_token_usage)
      const rawInput = nonNegInt(lastUsage?.input_tokens)
      const rawOutput = nonNegInt(lastUsage?.output_tokens)
      const rawTotal = nonNegInt(lastUsage?.total_tokens)
      const isBaselineReset = rawInput === 0 && rawOutput === 0 && (rawTotal ?? 0) > 0
      const ctxWindow = posInt(info.model_context_window ?? info.context_window)
      const target = turnId ? ensureCodexTurn(state, turnId, startOffset) : state.currentTurn
      if (!target) return
      if (rawInput !== undefined && !isBaselineReset) target.activeContextTokens = rawInput
      if (ctxWindow !== undefined) target.contextWindow = ctxWindow
    } else if (pt === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
      const normalizedKey = normalizeCodexUserPromptKey(payload.message)
      const isEcho = !turnId
        && isCodexUserMessageEcho(state.currentTurn?.lastUserRecord, {
          source: 'user_message',
          normalizedKey,
          ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
        })
      const t = state.currentTurn && (!state.currentTurn.hasContent || isEcho)
        ? state.currentTurn
        : ensureCodexTurn(state, turnId ?? `turn-${startOffset}`, startOffset)
      t.hasContent = true
      t.pendingCompaction = false
      t.lastUserRecord = recordCodexUserMessageEcho(t.lastUserRecord, {
        source: 'user_message',
        normalizedKey,
        ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
      })
      if (!t.timestamp && recordTs) t.timestamp = recordTs
      if (!t.messageId) t.messageId = `user-${startOffset}`
      if (!t.preview) t.preview = sanitizeTimelinePreview(normalizedKey || payload.message)
    } else if (pt === 'context_compacted' || pt === 'compacted') {
      const t = ensureCodexTurn(state, turnId, startOffset)
      t.hasContent = true
      t.lastUserRecord = undefined
      if (!t.timestamp && recordTs) t.timestamp = recordTs
      const summary = sanitizeTimelinePreview(asStr(payload.summary) ?? asStr(payload.message))
      if (!t.fallbackPreview) t.fallbackPreview = summary || 'Context compacted'
      applyCodexCompactionMetrics(t, payload)
      markCodexCompaction(t, {
        id: asStr(payload.id) ?? asStr(payload.item_id),
        pairCandidate: false,
      })
    } else if (pt === 'item_completed') {
      const item = asObj(payload.item)
      if (item?.type === 'UserMessage') {
        const text = extractCodexContentText(item.content)
        if (text) {
          const normalizedKey = normalizeCodexUserPromptKey(text)
          const t = ensureCodexTurn(state, turnId, startOffset)
          t.hasContent = true
          t.pendingCompaction = false
          t.lastUserRecord = recordCodexUserMessageEcho(t.lastUserRecord, {
            source: 'item_completed',
            normalizedKey,
            ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
          })
          if (!t.timestamp && recordTs) t.timestamp = recordTs
          if (!t.messageId) t.messageId = asStr(item.id) ?? `item-${startOffset}`
          if (!t.preview) t.preview = sanitizeTimelinePreview(normalizedKey || text)
        }
      } else if (item?.type === 'ContextCompaction' || item?.type === 'contextCompaction') {
        const t = ensureCodexTurn(state, turnId, startOffset)
        t.hasContent = true
        t.lastUserRecord = undefined
        if (!t.timestamp && recordTs) t.timestamp = recordTs
        const summary = sanitizeTimelinePreview(
          extractCodexContentText(item.content) ?? asStr(item.summary) ?? asStr(item.text) ?? asStr(item.message),
        )
        if (!t.fallbackPreview) t.fallbackPreview = summary || 'Context compacted'
        markCodexCompaction(t, {
          id: asStr(item.id),
          pairCandidate: false,
        })
      }
    } else if (pt === 'task_complete') {
      const t = ensureCodexTurn(state, turnId, startOffset)
      t.pendingCompaction = false
      t.lastUserRecord = undefined
      const lastMsg = asStr(payload.last_agent_message)
      if (lastMsg) {
        t.hasContent = true
        if (!t.timestamp && recordTs) t.timestamp = recordTs
        if (!t.fallbackPreview) t.fallbackPreview = sanitizeTimelinePreview(lastMsg)
      }
    } else if (pt === 'turn_aborted') {
      const target = turnId ? state.turnsById.get(turnId) : state.currentTurn
      if (target) target.lastUserRecord = undefined
    }
    return
  }

  if (type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    if (!isCodexRealUserRecord(record)) return
    const text = extractCodexContentText(payload.content)
    if (!text) return
    const normalizedKey = normalizeCodexUserPromptKey(text)
    const meta = asObj(payload.internal_chat_message_metadata_passthrough)
    const metaTurnId = asStr(meta?.turn_id)
    const isEcho = !metaTurnId
      && isCodexUserMessageEcho(state.currentTurn?.lastUserRecord, {
        source: 'response_item',
        normalizedKey,
        ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
      })
    const t = metaTurnId
      ? ensureCodexTurn(state, metaTurnId, startOffset)
      : state.currentTurn && (!state.currentTurn.hasContent || isEcho)
      ? state.currentTurn
      : ensureCodexTurn(state, `turn-${startOffset}`, startOffset)
    t.hasContent = true
    t.pendingCompaction = false
    t.lastUserRecord = recordCodexUserMessageEcho(t.lastUserRecord, {
      source: 'response_item',
      normalizedKey,
      ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
    })
    if (!t.timestamp && recordTs) t.timestamp = recordTs
    if (!t.messageId) t.messageId = asStr(payload.id) ?? `msg-${startOffset}`
    if (!t.preview) t.preview = sanitizeTimelinePreview(normalizedKey || text)
  }
}

async function scanCodexRolloutTimelineIndex(
  filePath: string,
  options?: { readonly startOffset?: number; readonly initialState?: CodexWorkingState },
): Promise<{
  readonly index: CordisXSessionTimelineIndex
  readonly state: CodexWorkingState
  readonly fileSize: number
  readonly mtimeMs: number
  readonly ino?: number
  readonly scannedBytes: number
  readonly deltaBytes: number
}> {
  const startOffset = options?.startOffset ?? 0
  const state = options?.initialState ? cloneCodexWorkingState(options.initialState) : createEmptyCodexWorkingState()
  // Buffer the single most recent record so an unterminated trailing EOF line (still being
  // flushed without `\n`) is reflected in the returned index without corrupting `state`.
  let pendingRecord: {
    readonly record: Record<string, unknown>
    readonly startOffset: number
    readonly endOffset: number
  } | undefined

  const summary = await scanJsonLinesForward(filePath, {
    ...(startOffset > 0 ? { startOffset } : {}),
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
    onRecord(item) {
      if (pendingRecord) {
        applyCodexRecord(state, pendingRecord.record, pendingRecord.startOffset)
      }
      pendingRecord = item
    },
  })

  const committedOffset = summary.lastNewlineOffset ?? (startOffset + summary.scannedBytes)
  let index: CordisXSessionTimelineIndex
  if (pendingRecord) {
    if (pendingRecord.endOffset <= committedOffset) {
      applyCodexRecord(state, pendingRecord.record, pendingRecord.startOffset)
      index = finalizeCodexWorkingState(state)
    } else {
      const ephemeral = cloneCodexWorkingState(state)
      applyCodexRecord(ephemeral, pendingRecord.record, pendingRecord.startOffset)
      index = finalizeCodexWorkingState(ephemeral)
    }
  } else {
    index = finalizeCodexWorkingState(state)
  }

  return {
    index,
    state,
    fileSize: summary.fileSize,
    mtimeMs: summary.mtimeMs,
    ...(summary.ino !== undefined ? { ino: summary.ino } : {}),
    scannedBytes: committedOffset,
    deltaBytes: summary.scannedBytes,
  }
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

async function resolveTargetStat(format: LocalTranscriptFormat, transcriptPath: string): Promise<Stats | undefined> {
  try {
    if (format === 'aiden-dir') {
      const promptsPath = transcriptPath.endsWith('.json')
        ? transcriptPath
        : path.join(transcriptPath, 'prompts.json')
      return await stat(promptsPath).catch(() => stat(transcriptPath))
    }
    return await stat(transcriptPath)
  } catch {
    return undefined
  }
}

/**
 * Extract a fast, lightweight full-session turn outline across all local transcript formats
 * with an incremental append-only in-memory LRU cache and best-effort disk persistence under
 * `<CORDISX_HOME>/cache/timeline-index/`.
 */
export async function readTranscriptTimelineIndex(
  format: LocalTranscriptFormat,
  transcriptPath: string,
): Promise<CordisXSessionTimelineIndex> {
  const cacheKey = `${format}\0${transcriptPath}`
  const targetStat = await resolveTargetStat(format, transcriptPath)

  if (targetStat) {
    const mem = readTimelineIndexMemoryCache(cacheKey)
    if (mem) {
      if (
        mem.dev === targetStat.dev
        && mem.ino === targetStat.ino
        && mem.fileSize === targetStat.size
        && mem.mtimeMs === targetStat.mtimeMs
      ) {
        recordTimelineIndexCacheStat('memory-hit')
        return mem.index
      }
      if (mem.codexState && canResumeTimelineIndexIncrementally(format, transcriptPath, targetStat, mem)) {
        if (targetStat.size === mem.scannedBytes) {
          mem.mtimeMs = targetStat.mtimeMs
          recordTimelineIndexCacheStat('memory-hit')
          return mem.index
        }
        const resumed = await scanCodexRolloutTimelineIndex(transcriptPath, {
          startOffset: mem.scannedBytes,
          initialState: mem.codexState,
        })
        recordTimelineIndexCacheStat('incremental-scan', {
          startOffset: mem.scannedBytes,
          bytesScanned: resumed.deltaBytes,
        })
        const updated: TimelineIndexCacheEntry = {
          format,
          filePath: transcriptPath,
          dev: targetStat.dev,
          ino: resumed.ino ?? targetStat.ino,
          mtimeMs: resumed.mtimeMs,
          fileSize: resumed.fileSize,
          scannedBytes: resumed.scannedBytes,
          codexState: resumed.state,
          index: resumed.index,
        }
        writeTimelineIndexMemoryCache(cacheKey, updated)
        await writeTimelineIndexDiskCache(format, transcriptPath, updated)
        return resumed.index
      }
    }

    const disk = await readTimelineIndexDiskCache(format, transcriptPath)
    if (disk && disk.dev === targetStat.dev && disk.ino === targetStat.ino) {
      if (disk.fileSize === targetStat.size && disk.mtimeMs === targetStat.mtimeMs) {
        recordTimelineIndexCacheStat('disk-hit')
        const restored: TimelineIndexCacheEntry = {
          format,
          filePath: transcriptPath,
          dev: disk.dev,
          ino: disk.ino,
          mtimeMs: disk.mtimeMs,
          fileSize: disk.fileSize,
          scannedBytes: disk.scannedBytes,
          ...(format === 'codex-rollout' && !transcriptPath.toLowerCase().endsWith('.zst')
            ? { codexState: reconstructCodexWorkingState(disk.index, disk.trailingTurn) }
            : {}),
          index: disk.index,
        }
        writeTimelineIndexMemoryCache(cacheKey, restored)
        return disk.index
      }
      if (canResumeTimelineIndexIncrementally(format, transcriptPath, targetStat, disk)) {
        recordTimelineIndexCacheStat('disk-hit')
        const initialState = reconstructCodexWorkingState(disk.index, disk.trailingTurn)
        if (targetStat.size === disk.scannedBytes) {
          const restored: TimelineIndexCacheEntry = {
            format,
            filePath: transcriptPath,
            dev: disk.dev,
            ino: disk.ino,
            mtimeMs: targetStat.mtimeMs,
            fileSize: targetStat.size,
            scannedBytes: disk.scannedBytes,
            codexState: initialState,
            index: disk.index,
          }
          writeTimelineIndexMemoryCache(cacheKey, restored)
          return disk.index
        }
        const resumed = await scanCodexRolloutTimelineIndex(transcriptPath, {
          startOffset: disk.scannedBytes,
          initialState,
        })
        recordTimelineIndexCacheStat('incremental-scan', {
          startOffset: disk.scannedBytes,
          bytesScanned: resumed.deltaBytes,
        })
        const updated: TimelineIndexCacheEntry = {
          format,
          filePath: transcriptPath,
          dev: targetStat.dev,
          ino: resumed.ino ?? targetStat.ino,
          mtimeMs: resumed.mtimeMs,
          fileSize: resumed.fileSize,
          scannedBytes: resumed.scannedBytes,
          codexState: resumed.state,
          index: resumed.index,
        }
        writeTimelineIndexMemoryCache(cacheKey, updated)
        await writeTimelineIndexDiskCache(format, transcriptPath, updated)
        return resumed.index
      }
    }
  }

  if (format === 'codex-rollout') {
    const scanned = await scanCodexRolloutTimelineIndex(transcriptPath)
    recordTimelineIndexCacheStat('full-scan', { startOffset: 0, bytesScanned: scanned.deltaBytes })
    if (targetStat) {
      const entry: TimelineIndexCacheEntry = {
        format,
        filePath: transcriptPath,
        dev: targetStat.dev,
        ino: scanned.ino ?? targetStat.ino,
        mtimeMs: scanned.mtimeMs,
        fileSize: scanned.fileSize,
        scannedBytes: scanned.scannedBytes,
        ...(!transcriptPath.toLowerCase().endsWith('.zst') ? { codexState: scanned.state } : {}),
        index: scanned.index,
      }
      writeTimelineIndexMemoryCache(cacheKey, entry)
      await writeTimelineIndexDiskCache(format, transcriptPath, entry)
    }
    return scanned.index
  }

  let index: CordisXSessionTimelineIndex
  switch (format) {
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

  recordTimelineIndexCacheStat('full-scan', { startOffset: 0, bytesScanned: targetStat?.size ?? 0 })
  if (targetStat) {
    const entry: TimelineIndexCacheEntry = {
      format,
      filePath: transcriptPath,
      dev: targetStat.dev,
      ino: targetStat.ino,
      mtimeMs: targetStat.mtimeMs,
      fileSize: targetStat.size,
      scannedBytes: targetStat.size,
      index,
    }
    writeTimelineIndexMemoryCache(cacheKey, entry)
    await writeTimelineIndexDiskCache(format, transcriptPath, entry)
  }
  return index
}
