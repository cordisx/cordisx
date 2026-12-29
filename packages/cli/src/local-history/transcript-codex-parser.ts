import type { CordisXTaskContentItem, CordisXTokenUsage, CordisXTurnProjection } from '../platform-contracts.js'
import { extractMcpAppToolHint } from '../platform-mcp-apps.js'
import { appendToolCallOutput, formatToolCallText } from '../providers/tool-call-projection.js'
import { type JsonLineWithOffsets, scanJsonLinesBackward } from './jsonl-tail-scanner.js'
import {
  buildCodexContextSources,
  type CodexContextObservation,
  extractCodexCompactionInlineSummary,
  extractCodexContextObservation,
} from './transcript-codex-context-sources.js'
import {
  buildCodexInputAssociation,
  type CodexLastUserRecord,
  type CodexUserMessageSource,
  extractCodexContentText,
  extractCodexFallbackUserEchoCandidate,
  extractCodexSessionIdFromPath,
  extractCodexUserMessageMedia,
  isCodexRealUserRecord,
  isCodexUserMessageEcho,
  mergeCodexUserItems,
  normalizeCodexUserPromptKey,
  parseIsoTimestampMs,
  recordCodexUserMessageEcho,
} from './transcript-codex-user-images.js'
import {
  type Activity,
  type AnchoredTurn,
  asObj,
  asStr,
  DEFAULT_MAX_SERIALIZED_BYTES,
  DEFAULT_TURN_LIMIT,
  fitAnchoredTurnsToBudget,
  isCodexCompactedRawLine,
  makeCompactionActivity,
  makeToolActivity,
  MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
  MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
  MAX_TURN_LIMIT,
  parseBeforeCursorOffset,
} from './transcript-parser-common.js'
import {
  buildTimingFields,
  CodexTokenDeltaTracker,
  extractFastCodexToolOutputTiming,
  extractNormalizedUsage,
  extractRecordTiming,
  normalizeIsoTimestamp,
  type TimingFields,
  TokenUsageAccumulator,
  TurnTimingTracker,
} from './transcript-telemetry.js'
import type { TailReadOptions, TailReadResult } from './types.js'

const MAX_CODEX_TOOL_OUTPUT_LINE_BYTES = 256 * 1024

const CODEX_WORLD_STATE_MARKER = Buffer.from('"world_state"')
const CODEX_ADDITIONAL_TOOLS_MARKER = Buffer.from('"additional_tools"')

const CODEX_TOOL_OUTPUT_MARKERS = [
  Buffer.from('"custom_tool_call_output"'),
  Buffer.from('"function_call_output"'),
]

function createCodexRawLineSkipper(
  skippedToolOutputTimes: Map<string, string>,
  includeContextSources: boolean,
): (buf: Buffer) => boolean {
  const skipMarkers = includeContextSources
    ? [CODEX_WORLD_STATE_MARKER]
    : [CODEX_WORLD_STATE_MARKER, CODEX_ADDITIONAL_TOOLS_MARKER]
  return buf => {
    if (buf.length < 8192) return false
    if (isCodexCompactedRawLine(buf)) return false
    const slices = buf.length > 512 ? [buf.subarray(0, 512), buf] : [buf]
    for (const slice of slices) {
      if (skipMarkers.some(marker => slice.includes(marker))) return true
      if (
        buf.length >= MAX_CODEX_TOOL_OUTPUT_LINE_BYTES
        && CODEX_TOOL_OUTPUT_MARKERS.some(marker => slice.includes(marker))
      ) {
        const timing = extractFastCodexToolOutputTiming(buf)
        if (timing) skippedToolOutputTimes.set(timing.callId, timing.timestamp)
        return true
      }
    }
    return false
  }
}

function slimCodexCompactedRecord(record: Record<string, unknown>): Record<string, unknown> {
  const payload = asObj(record.payload)
  if (!payload) return record
  const {
    replacement_history: _rh,
    replacement_history_metadata: _rhm,
    retained_context: _rc,
    encrypted_content: _ec,
    ...slimPayload
  } = payload
  return { ...record, payload: slimPayload }
}

function extractCodexStepUsage(payload: Record<string, unknown>): CordisXTaskContentItem['usage'] | undefined {
  const info = asObj(payload.info)
  const last = asObj(info?.last_token_usage)
  if (!last) return undefined
  const input = typeof last.input_tokens === 'number' && Number.isFinite(last.input_tokens) && last.input_tokens >= 0
    ? Math.round(last.input_tokens)
    : undefined
  const cached = typeof last.cached_input_tokens === 'number'
      && Number.isFinite(last.cached_input_tokens)
      && last.cached_input_tokens >= 0
    ? Math.round(last.cached_input_tokens)
    : undefined
  const output =
    typeof last.output_tokens === 'number' && Number.isFinite(last.output_tokens) && last.output_tokens >= 0
      ? Math.round(last.output_tokens)
      : undefined
  const total = typeof last.total_tokens === 'number' && Number.isFinite(last.total_tokens) && last.total_tokens >= 0
    ? Math.round(last.total_tokens)
    : undefined
  if (input === undefined && cached === undefined && output === undefined && total === undefined) {
    return undefined
  }
  // Skip zero-only reset events (e.g. post-compaction baseline resets with last_in=0 && last_out=0).
  if ((input ?? 0) === 0 && (output ?? 0) === 0) {
    return undefined
  }
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
  }
}

function extractCodexCompactedTurnId(payload: Record<string, unknown>): string | undefined {
  const latestUsage = asObj(payload.latest_token_usage_record)
  const resumeMeta = asObj(payload.resume_metadata)
  const turnAttribution = asObj(resumeMeta?.turn_attribution)
  return asStr(payload.turn_id)
    ?? asStr(payload.root_turn_id)
    ?? asStr(latestUsage?.turn_id)
    ?? asStr(latestUsage?.root_turn_id)
    ?? asStr(resumeMeta?.last_started_turn_id)
    ?? asStr(turnAttribution?.turn_id)
}

function extractCodexBaselineFallback(payload: Record<string, unknown>): CordisXTokenUsage | undefined {
  const info = asObj(payload.info)
  if (!info) return undefined
  const last = asObj(info.last_token_usage)
  const rawWindow = info.model_context_window ?? info.context_window
  const contextWindow = typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
    ? Math.round(rawWindow)
    : undefined
  const input = typeof last?.input_tokens === 'number' ? last.input_tokens : undefined
  const output = typeof last?.output_tokens === 'number' ? last.output_tokens : undefined
  const total = typeof last?.total_tokens === 'number' && Number.isFinite(last.total_tokens) && last.total_tokens > 0
    ? Math.round(last.total_tokens)
    : undefined
  if (input === 0 && output === 0 && total !== undefined) {
    return {
      totalTokens: total,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    }
  }
  return undefined
}

export async function readCodexRolloutTail(filePath: string, options: TailReadOptions = {}): Promise<TailReadResult> {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const beforeOffset = parseBeforeCursorOffset(options.beforeCursor)
  const maxBytes = options.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES

  const includeContextSources = beforeOffset === undefined
  const collected: JsonLineWithOffsets[] = []
  const tailContextObservations: CodexContextObservation[] = []
  const inlineCompactionSummaries = new Map<number, string>()
  let seenCompactedContext = false
  const skippedToolOutputTimes = new Map<string, string>()
  let taskStartedSeen = 0
  let fallbackUserMessagesSeen = 0
  let hasModernTurnIdBeforeStart = false
  let lastFallbackUser: CodexLastUserRecord | undefined
  const seenFallbackTurnIds = new Set<string>()
  let detectedModelId: string | undefined
  let detectedCwd: string | undefined
  let detectedSessionId: string | undefined = extractCodexSessionIdFromPath(filePath)

  const scan = await scanJsonLinesBackward(filePath, {
    ...(beforeOffset !== undefined ? { beforeOffset } : {}),
    maxLineBytes: 32 * 1024 * 1024,
    shouldSkipRawLine: createCodexRawLineSkipper(skippedToolOutputTimes, includeContextSources),
    onRecord(entry) {
      const { record } = entry
      const type = record.type
      const payload = asObj(record.payload)

      let inlineSummary: string | undefined
      if (includeContextSources) {
        const ctxObs = extractCodexContextObservation(record, entry.startOffset, {
          skipCompactedPayload: seenCompactedContext,
        })
        if (ctxObs) {
          if (ctxObs.compacted) {
            seenCompactedContext = true
            inlineSummary = ctxObs.compacted.compactionItem.content
          }
          tailContextObservations.push(ctxObs)
        }
        if (type === 'response_item' && payload?.type === 'additional_tools') {
          return 'continue'
        }
      }
      if (type === 'compacted' && payload) {
        const summary = inlineSummary ?? extractCodexCompactionInlineSummary(payload)
        if (summary) inlineCompactionSummaries.set(entry.startOffset, summary)
      }

      if (!detectedCwd && (type === 'session_meta' || type === 'turn_context') && typeof payload?.cwd === 'string') {
        detectedCwd = payload.cwd
      }
      if (!detectedSessionId && type === 'session_meta' && typeof payload?.id === 'string' && payload.id.trim()) {
        detectedSessionId = payload.id.trim()
      }
      if (!detectedModelId && payload) {
        if (type === 'token_usage_record' && typeof payload.model === 'string') detectedModelId = payload.model
        else if (type === 'compacted') {
          const ltrModel = asStr(asObj(payload.latest_token_usage_record)?.model)
          if (ltrModel) detectedModelId = ltrModel
        } else if (type === 'event_msg' && payload.type === 'thread_settings_applied') {
          const model = asStr(asObj(payload.thread_settings)?.model)
          if (model) detectedModelId = model
        }
      }

      collected.push(
        type === 'compacted'
          ? { ...entry, record: slimCodexCompactedRecord(record) }
          : entry,
      )

      if (type === 'event_msg' && payload?.type === 'task_started') {
        taskStartedSeen += 1
        // Collect `limit + 1` turn starts so we know with certainty whether an older turn exists.
        if (taskStartedSeen >= limit + 1) return 'stop'
      } else if (taskStartedSeen === 0) {
        if (
          (type === 'event_msg'
            && (payload?.type === 'task_complete' || payload?.type === 'turn_aborted')
            && (asStr(payload.turn_id) ?? asStr(payload.root_turn_id)))
          || (type === 'turn_context' && asStr(payload?.turn_id))
        ) {
          hasModernTurnIdBeforeStart = true
        }
        if (isCodexRealUserRecord(record)) {
          const candidate = extractCodexFallbackUserEchoCandidate(record)
          const isEchoPair = candidate !== undefined && isCodexUserMessageEcho(lastFallbackUser, candidate)
          const isSameTurn = candidate?.turnId !== undefined && seenFallbackTurnIds.has(candidate.turnId)
          if (candidate?.turnId) {
            hasModernTurnIdBeforeStart = true
            seenFallbackTurnIds.add(candidate.turnId)
          }
          if (candidate) {
            lastFallbackUser = recordCodexUserMessageEcho(lastFallbackUser, candidate)
          }
          if (!isEchoPair && !isSameTurn) {
            fallbackUserMessagesSeen += 1
          }
          const fallbackStopThreshold = hasModernTurnIdBeforeStart ? Math.max(limit + 1, 64) : limit + 1
          if (fallbackUserMessagesSeen >= fallbackStopThreshold) return 'stop'
        }
      }
      return 'continue'
    },
  })

  collected.reverse()

  interface WorkingCodexTurn {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
    seenItemIds: Set<string>
    seenUserTexts: Set<string>
    userItemIndexByKey: Map<string, number>
    seenAssistantTexts: Set<string>
    timing: TurnTimingTracker
    usage: TokenUsageAccumulator
    pendingCompactionIndex?: number | undefined
    lastStepItemIndex?: number | undefined
    compactionFallbackUsage?: CordisXTokenUsage | undefined
    lastUserRecord?: CodexLastUserRecord | undefined
  }

  const turns: WorkingCodexTurn[] = []
  const turnsById = new Map<string, WorkingCodexTurn>()
  const toolItemsByCallId = new Map<string, { turn: WorkingCodexTurn; itemIndex: number; rawName: string }>()
  const tokenTracker = new CodexTokenDeltaTracker()
  let currentTurn: WorkingCodexTurn | undefined

  const pushTurnItem = (turn: WorkingCodexTurn, item: CordisXTaskContentItem): number => {
    turn.pendingCompactionIndex = undefined
    if (item.kind !== 'user-message') {
      turn.lastUserRecord = undefined
    }
    turn.items.push(item)
    const idx = turn.items.length - 1
    if (item.kind === 'tool' || item.kind === 'assistant-message' || item.activity?.kind === 'compaction') {
      turn.lastStepItemIndex = idx
    }
    return idx
  }

  const recordCompaction = (
    turn: WorkingCodexTurn,
    input: {
      readonly id: string
      readonly state: Activity['state']
      readonly text?: string
      readonly timing: TimingFields
      readonly trackSeenId?: boolean
      readonly pairCandidate?: boolean
    },
  ): void => {
    turn.lastUserRecord = undefined
    if (input.timing.startedAt) turn.timing.record(input.timing.startedAt)
    if (input.timing.completedAt) turn.timing.record(input.timing.completedAt)

    if (input.trackSeenId && turn.seenItemIds.has(input.id)) {
      const existingIdx = turn.items.findIndex(item => item.id === input.id)
      const existing = existingIdx >= 0 ? turn.items[existingIdx] : undefined
      if (existing) {
        const nextState = input.state === 'in-progress' && existing.activity?.state === 'completed'
          ? 'completed'
          : input.state
        const mergedText = existing.text ?? input.text
        const mergedTiming = buildTimingFields(
          existing.startedAt ?? input.timing.startedAt,
          input.timing.completedAt ?? existing.completedAt,
          input.timing.durationMs ?? existing.durationMs,
        )
        turn.items[existingIdx] = {
          ...existing,
          activity: makeCompactionActivity(nextState),
          ...(mergedText !== undefined ? { text: mergedText } : {}),
          ...mergedTiming,
        }
      }
      if (input.state !== 'in-progress') turn.pendingCompactionIndex = undefined
      return
    }

    if (turn.pendingCompactionIndex !== undefined) {
      const existing = turn.items[turn.pendingCompactionIndex]
      if (existing) {
        if (input.trackSeenId) turn.seenItemIds.add(input.id)
        const nextState = input.state === 'in-progress' && existing.activity?.state === 'completed'
          ? 'completed'
          : input.state
        const mergedText = input.text ?? existing.text
        const mergedTiming = buildTimingFields(
          input.timing.startedAt ?? existing.startedAt,
          input.timing.completedAt ?? existing.completedAt,
          input.timing.durationMs ?? existing.durationMs,
        )
        turn.items[turn.pendingCompactionIndex] = {
          ...existing,
          ...(input.trackSeenId ? { id: input.id } : {}),
          activity: makeCompactionActivity(nextState),
          ...(mergedText !== undefined ? { text: mergedText } : {}),
          ...mergedTiming,
        }
        if (input.state !== 'in-progress') turn.pendingCompactionIndex = undefined
        return
      }
    }

    if (input.trackSeenId) turn.seenItemIds.add(input.id)
    const idx = turn.items.length
    turn.items.push({
      id: input.id,
      kind: 'unknown',
      activity: makeCompactionActivity(input.state),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...input.timing,
    })
    turn.lastStepItemIndex = idx
    turn.pendingCompactionIndex = input.pairCandidate || input.state === 'in-progress' ? idx : undefined
  }

  const upsertUserMessage = (
    turn: WorkingCodexTurn,
    input: {
      readonly id: string
      readonly source: CodexUserMessageSource
      readonly text?: string
      readonly normalizedKey: string
      readonly startedAt?: string
      readonly timestampMs?: number
      readonly inputAssociation?: CordisXTaskContentItem['inputAssociation']
      readonly imageCount: number
      readonly imageAttachments: NonNullable<CordisXTaskContentItem['imageAttachments']>
    },
  ): void => {
    const hasContent = (input.text && input.text.trim().length > 0) || input.imageCount > 0
    if (!hasContent) return
    const key = input.normalizedKey
    const existingIdx = key ? turn.userItemIndexByKey.get(key) : undefined
    if (existingIdx !== undefined) {
      const existing = turn.items[existingIdx]
      if (existing && existing.kind === 'user-message') {
        turn.items[existingIdx] = mergeCodexUserItems(existing, {
          id: input.id,
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
          ...(input.inputAssociation !== undefined ? { inputAssociation: input.inputAssociation } : {}),
          imageCount: input.imageCount,
          imageAttachments: input.imageAttachments,
        })
        turn.seenItemIds.add(input.id)
        turn.lastUserRecord = recordCodexUserMessageEcho(turn.lastUserRecord, {
          source: input.source,
          normalizedKey: key,
          ...(input.timestampMs !== undefined ? { timestampMs: input.timestampMs } : {}),
        })
        return
      }
    }
    if (!input.text && input.imageCount > 0) {
      // Collapse duplicate image-only echoes (`response_item` + `UserMessage`) when adjacent in the same turn.
      const lastItem = turn.items.at(-1)
      if (
        lastItem?.kind === 'user-message'
        && (!lastItem.text || !lastItem.text.trim())
        && (lastItem.attachmentSummary?.images ?? 0) === input.imageCount
      ) {
        turn.items[turn.items.length - 1] = mergeCodexUserItems(lastItem, {
          id: input.id,
          ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
          ...(input.inputAssociation !== undefined ? { inputAssociation: input.inputAssociation } : {}),
          imageCount: input.imageCount,
          imageAttachments: input.imageAttachments,
        })
        turn.seenItemIds.add(input.id)
        return
      }
    }
    if (turn.seenItemIds.has(input.id)) return
    turn.seenItemIds.add(input.id)
    if (input.text) turn.seenUserTexts.add(input.text.trim())
    const idx = pushTurnItem(turn, {
      id: input.id,
      kind: 'user-message',
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
      ...(input.inputAssociation !== undefined ? { inputAssociation: input.inputAssociation } : {}),
      ...(input.imageCount > 0 ? { attachmentSummary: { images: input.imageCount } } : {}),
      ...(input.imageAttachments.length > 0 ? { imageAttachments: input.imageAttachments } : {}),
    })
    if (key) {
      turn.userItemIndexByKey.set(key, idx)
      turn.lastUserRecord = recordCodexUserMessageEcho(turn.lastUserRecord, {
        source: input.source,
        normalizedKey: key,
        ...(input.timestampMs !== undefined ? { timestampMs: input.timestampMs } : {}),
      })
    }
  }

  const ensureTurn = (turnId: string | undefined, offset: number): WorkingCodexTurn => {
    if (turnId && turnsById.has(turnId)) {
      currentTurn = turnsById.get(turnId)!
      return currentTurn
    }
    if (!turnId && currentTurn) return currentTurn
    const id = turnId ?? `turn-${offset}`
    const created: WorkingCodexTurn = {
      id,
      startOffset: offset,
      state: 'completed',
      items: [],
      seenItemIds: new Set(),
      seenUserTexts: new Set(),
      userItemIndexByKey: new Map(),
      seenAssistantTexts: new Set(),
      timing: new TurnTimingTracker(),
      usage: new TokenUsageAccumulator(),
    }
    turns.push(created)
    turnsById.set(id, created)
    currentTurn = created
    return created
  }

  for (const { record, startOffset } of collected) {
    const type = record.type
    const payload = asObj(record.payload)
    if (!payload) continue
    const recordTs = normalizeIsoTimestamp(record.timestamp)
    const recordTsMs = parseIsoTimestampMs(recordTs)

    if (type === 'compacted') {
      const turnId = extractCodexCompactedTurnId(payload)
      const t = ensureTurn(turnId, startOffset)
      const timing = extractRecordTiming(payload, recordTs)
      const rawMsg = typeof payload.message === 'string' ? payload.message.trim() : ''
      const summary = inlineCompactionSummaries.get(startOffset) || rawMsg || undefined
      const itemId = asStr(payload.window_id) ?? asStr(payload.compaction_response_id) ?? `compact-${startOffset}`
      const latestUsage = asObj(payload.latest_token_usage_record)
      const fallbackUsage = extractNormalizedUsage(latestUsage?.usage)
      if (fallbackUsage) {
        t.compactionFallbackUsage ??= fallbackUsage
      }
      recordCompaction(t, {
        id: itemId,
        state: 'completed',
        ...(summary ? { text: summary } : {}),
        timing,
        pairCandidate: true,
      })
      continue
    }

    if (type === 'event_msg') {
      const pt = payload.type
      const turnId = asStr(payload.turn_id) ?? asStr(payload.root_turn_id)
      if (pt === 'token_count') {
        const delta = tokenTracker.consume(payload)
        const target = turnId ? ensureTurn(turnId, startOffset) : currentTurn
        if (delta && target) {
          target.usage.add(delta)
          target.timing.record(recordTs)
          const stepUsage = extractCodexStepUsage(payload)
          if (stepUsage && target.lastStepItemIndex !== undefined) {
            const existing = target.items[target.lastStepItemIndex]
            if (existing && !existing.usage) {
              target.items[target.lastStepItemIndex] = { ...existing, usage: stepUsage }
            }
          }
        } else if (target) {
          const baselineFallback = extractCodexBaselineFallback(payload)
          if (baselineFallback) {
            target.compactionFallbackUsage = baselineFallback
            target.timing.record(recordTs)
          }
        }
      } else if (pt === 'task_started') {
        const t = ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
        t.state = 'in-progress'
        t.timing.record(recordTs)
      } else if (pt === 'task_complete') {
        const t = ensureTurn(turnId, startOffset)
        t.state = 'completed'
        t.lastUserRecord = undefined
        t.timing.record(recordTs)
        const lastMsg = asStr(payload.last_agent_message)
        if (lastMsg && !t.items.some(i => i.kind === 'assistant-message')) {
          pushTurnItem(t, {
            id: `${t.id}-final`,
            kind: 'assistant-message',
            text: lastMsg,
            ...(recordTs ? { startedAt: recordTs } : {}),
          })
          t.seenAssistantTexts.add(lastMsg.trim())
        }
      } else if (pt === 'turn_aborted') {
        const t = ensureTurn(turnId, startOffset)
        t.state = 'interrupted'
        t.lastUserRecord = undefined
        t.timing.record(recordTs)
      } else if (pt === 'context_compacted' || pt === 'compacted') {
        const t = ensureTurn(turnId, startOffset)
        const timing = extractRecordTiming(payload, recordTs)
        const rawSummary = asStr(payload.summary) ?? asStr(payload.message)
        const summary = rawSummary?.trim() || undefined
        const itemId = asStr(payload.id) ?? asStr(payload.item_id) ?? `compact-${startOffset}`
        recordCompaction(t, {
          id: itemId,
          state: 'completed',
          ...(summary ? { text: summary } : {}),
          timing,
        })
      } else if (pt === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
        const media = extractCodexUserMessageMedia(payload.message, {
          sessionId: detectedSessionId,
          lineOffset: startOffset,
          itemIdPrefix: `user-${startOffset}`,
        })
        const normalizedKey = normalizeCodexUserPromptKey(media.text)
        const isEcho = !turnId
          && isCodexUserMessageEcho(currentTurn?.lastUserRecord, {
            source: 'user_message',
            normalizedKey,
            ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
          })
        const t = currentTurn && (currentTurn.items.length === 0 || isEcho)
          ? currentTurn
          : ensureTurn(turnId ?? `turn-${startOffset}`, startOffset)
        t.timing.record(recordTs)
        const inputAssociation = buildCodexInputAssociation(asStr(payload.client_id))
        upsertUserMessage(t, {
          id: `user-${startOffset}`,
          source: 'user_message',
          ...(media.text !== undefined ? { text: media.text } : {}),
          normalizedKey,
          ...(recordTs ? { startedAt: recordTs } : {}),
          ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
          ...(inputAssociation ? { inputAssociation } : {}),
          imageCount: media.imageCount,
          imageAttachments: media.imageAttachments,
        })
      } else if (pt === 'agent_message' && typeof payload.message === 'string' && payload.message.trim()) {
        const t = ensureTurn(turnId, startOffset)
        t.lastUserRecord = undefined
        t.timing.record(recordTs)
        const text = payload.message
        if (!t.seenAssistantTexts.has(text.trim())) {
          t.seenAssistantTexts.add(text.trim())
          pushTurnItem(t, {
            id: `agent-${startOffset}`,
            kind: 'assistant-message',
            text,
            ...(recordTs ? { startedAt: recordTs } : {}),
          })
        }
      } else if (pt === 'item_completed' || pt === 'item_started') {
        const item = asObj(payload.item)
        if (!item) continue
        const t = ensureTurn(turnId, startOffset)
        t.timing.record(recordTs)
        const itemId = asStr(item.id) ?? `item-${startOffset}`
        if (item.type === 'ContextCompaction' || item.type === 'contextCompaction') {
          const isStarted = pt === 'item_started'
          const itemTiming = extractRecordTiming(item)
          const payloadTiming = extractRecordTiming(payload, recordTs)
          const timing = buildTimingFields(
            itemTiming.startedAt ?? payloadTiming.startedAt ?? recordTs,
            isStarted ? undefined : (itemTiming.completedAt ?? payloadTiming.completedAt),
            isStarted ? undefined : (itemTiming.durationMs ?? payloadTiming.durationMs),
          )
          const rawSummary = extractCodexContentText(item.content)
            ?? asStr(item.summary)
            ?? asStr(item.text)
            ?? asStr(item.message)
          const summary = rawSummary?.trim() || undefined
          recordCompaction(t, {
            id: asStr(item.id) ?? `compact-${startOffset}`,
            state: isStarted ? 'in-progress' : 'completed',
            ...(summary ? { text: summary } : {}),
            timing,
            trackSeenId: asStr(item.id) !== undefined,
          })
          continue
        }
        if (pt === 'item_started') continue
        if (item.type === 'UserMessage') {
          const media = extractCodexUserMessageMedia(item.content, {
            sessionId: detectedSessionId,
            lineOffset: startOffset,
            itemIdPrefix: itemId,
          })
          const inputAssociation = buildCodexInputAssociation(asStr(item.client_id))
          upsertUserMessage(t, {
            id: itemId,
            source: 'item_completed',
            ...(media.text !== undefined ? { text: media.text } : {}),
            normalizedKey: normalizeCodexUserPromptKey(media.text),
            ...(recordTs ? { startedAt: recordTs } : {}),
            ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
            ...(inputAssociation ? { inputAssociation } : {}),
            imageCount: media.imageCount,
            imageAttachments: media.imageAttachments,
          })
        } else if (item.type === 'AgentMessage') {
          t.lastUserRecord = undefined
          const text = extractCodexContentText(item.content) ?? asStr(item.text)
          if (text && !t.seenItemIds.has(itemId) && !t.seenAssistantTexts.has(text.trim())) {
            t.seenItemIds.add(itemId)
            t.seenAssistantTexts.add(text.trim())
            pushTurnItem(t, {
              id: itemId,
              kind: 'assistant-message',
              text,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          }
        }
      }
      continue
    }

    if (type === 'response_item') {
      const pt = payload.type
      const meta = asObj(payload.internal_chat_message_metadata_passthrough)
      const metaTurnId = asStr(meta?.turn_id)
      if (pt === 'compaction' || pt === 'context_compaction' || pt === 'contextCompaction') {
        const t = ensureTurn(metaTurnId, startOffset)
        const timing = extractRecordTiming(payload, recordTs)
        const rawSummary = extractCodexContentText(payload.content)
          ?? asStr(payload.summary)
          ?? asStr(payload.text)
          ?? asStr(payload.message)
        const summary = rawSummary?.trim() || undefined
        const rawId = asStr(payload.id)
        recordCompaction(t, {
          id: rawId ?? `compact-${startOffset}`,
          state: 'completed',
          ...(summary ? { text: summary } : {}),
          timing,
          trackSeenId: rawId !== undefined,
        })
      } else if (pt === 'message') {
        const role = payload.role
        const itemId = asStr(payload.id) ?? `msg-${startOffset}`
        if (role === 'user' && isCodexRealUserRecord(record)) {
          const media = extractCodexUserMessageMedia(payload.content, {
            sessionId: detectedSessionId,
            lineOffset: startOffset,
            itemIdPrefix: itemId,
          })
          if (!media.text && media.imageCount === 0) continue
          const normalizedKey = normalizeCodexUserPromptKey(media.text)
          const isEcho = !metaTurnId
            && isCodexUserMessageEcho(currentTurn?.lastUserRecord, {
              source: 'response_item',
              normalizedKey,
              ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
            })
          const isImageOnlyEcho = !metaTurnId
            && !media.text
            && media.imageCount > 0
            && currentTurn?.items.at(-1)?.kind === 'user-message'
            && !currentTurn.items.at(-1)?.text?.trim()
            && (currentTurn.items.at(-1)?.attachmentSummary?.images ?? 0) === media.imageCount
          const t = metaTurnId
            ? ensureTurn(metaTurnId, startOffset)
            : currentTurn && (currentTurn.items.length === 0 || isEcho || isImageOnlyEcho)
            ? currentTurn
            : ensureTurn(`turn-${startOffset}`, startOffset)
          t.timing.record(recordTs)
          upsertUserMessage(t, {
            id: itemId,
            source: 'response_item',
            ...(media.text !== undefined ? { text: media.text } : {}),
            normalizedKey,
            ...(recordTs ? { startedAt: recordTs } : {}),
            ...(recordTsMs !== undefined ? { timestampMs: recordTsMs } : {}),
            imageCount: media.imageCount,
            imageAttachments: media.imageAttachments,
          })
        } else if (role === 'assistant') {
          const text = extractCodexContentText(payload.content)
          if (!text) continue
          const t = ensureTurn(metaTurnId, startOffset)
          t.lastUserRecord = undefined
          t.timing.record(recordTs)
          if (!t.seenItemIds.has(itemId) && !t.seenAssistantTexts.has(text.trim())) {
            t.seenItemIds.add(itemId)
            t.seenAssistantTexts.add(text.trim())
            pushTurnItem(t, {
              id: itemId,
              kind: 'assistant-message',
              text,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          }
        }
      } else if (pt === 'reasoning') {
        const summaryText = extractCodexContentText(payload.summary)
        if (!summaryText) continue
        const t = ensureTurn(metaTurnId, startOffset)
        t.timing.record(recordTs)
        const itemId = asStr(payload.id) ?? `rs-${startOffset}`
        if (!t.seenItemIds.has(itemId)) {
          t.seenItemIds.add(itemId)
          pushTurnItem(t, {
            id: itemId,
            kind: 'reasoning',
            text: summaryText,
            ...(recordTs ? { startedAt: recordTs } : {}),
          })
        }
      } else if (pt === 'function_call' || pt === 'custom_tool_call') {
        const t = ensureTurn(metaTurnId, startOffset)
        t.timing.record(recordTs)
        const callId = asStr(payload.call_id)
        const itemId = asStr(payload.id) ?? callId ?? `tool-${startOffset}`
        if (!t.seenItemIds.has(itemId)) {
          t.seenItemIds.add(itemId)
          const rawName = [asStr(payload.namespace), asStr(payload.name)].filter(Boolean).join(' / ') || String(pt)
          const rawStatus = asStr(payload.status)
          const state: Activity['state'] = rawStatus === 'completed'
            ? 'completed'
            : rawStatus === 'in_progress' || rawStatus === 'inProgress'
            ? 'in-progress'
            : rawStatus === 'failed'
            ? 'failed'
            : 'completed'
          const rawArgs = payload.arguments ?? payload.input
          const mcpApp = extractMcpAppToolHint({
            serverName: payload.namespace,
            toolName: payload.name,
            rawName: payload.name,
            arguments: rawArgs,
          })
          const detailText = formatToolCallText({
            arguments: rawArgs,
            maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
          })
          const skippedCompletedAt = callId ? skippedToolOutputTimes.get(callId) : undefined
          if (skippedCompletedAt) t.timing.record(skippedCompletedAt)
          const timingFields = buildTimingFields(recordTs, skippedCompletedAt)
          const itemIndex = pushTurnItem(t, {
            id: itemId,
            kind: 'tool',
            text: detailText ?? rawName,
            activity: makeToolActivity(rawName, skippedCompletedAt && state === 'in-progress' ? 'completed' : state),
            ...(mcpApp ? { mcpApp } : {}),
            ...timingFields,
          })
          if (callId) {
            toolItemsByCallId.set(callId, { turn: t, itemIndex, rawName })
          }
        }
      } else if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
        const callId = asStr(payload.call_id)
        const linked = callId ? toolItemsByCallId.get(callId) : undefined
        if (linked) {
          const existing = linked.turn.items[linked.itemIndex]
          if (existing) {
            const updatedText = appendToolCallOutput(
              existing.text,
              linked.rawName,
              payload.output,
              MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
            )
            const updatedTiming = recordTs ? buildTimingFields(existing.startedAt, recordTs) : {}
            if (recordTs) linked.turn.timing.record(recordTs)
            linked.turn.items[linked.itemIndex] = {
              ...existing,
              ...(updatedText !== undefined ? { text: updatedText } : {}),
              ...updatedTiming,
              ...(recordTs && existing.activity?.state === 'in-progress'
                ? { activity: { ...existing.activity, state: 'completed' } }
                : {}),
            }
          }
        } else if (currentTurn && recordTs) {
          currentTurn.timing.record(recordTs)
        }
      }
    }
  }

  const nonEmptyAnchored: AnchoredTurn[] = turns
    .filter(t => t.items.length > 0)
    .map(t => {
      const timing = t.timing.finalize()
      const usage = t.usage.finalize() ?? t.compactionFallbackUsage
      return {
        startOffset: t.startOffset,
        turn: {
          id: t.id,
          state: t.state,
          items: t.items,
          ...timing,
          ...(usage ? { usage } : {}),
        },
      }
    })

  const fitted = fitAnchoredTurnsToBudget(
    nonEmptyAnchored,
    limit,
    !scan.reachedBeginning,
    maxBytes,
  )

  const contextSources = includeContextSources
    ? await buildCodexContextSources({
      filePath,
      reachedBeginning: scan.reachedBeginning,
      tailObservations: tailContextObservations,
    })
    : undefined

  return {
    ...fitted,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedCwd ? { detectedCwd } : {}),
    ...(contextSources && contextSources.length > 0 ? { contextSources } : {}),
  }
}
