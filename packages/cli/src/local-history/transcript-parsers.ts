import type { Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { CordisXTaskContentItem, CordisXTokenUsage, CordisXTurnProjection } from '../platform-contracts.js'
import { extractMcpAppToolHint } from '../platform-mcp-apps.js'
import { appendToolCallOutput, formatToolCallText } from '../providers/tool-call-projection.js'
import { type JsonLineWithOffsets, scanJsonLinesBackward } from './jsonl-tail-scanner.js'
import { readAidenSessionTail } from './transcript-aiden-parser.js'
import { readCodexRolloutTail } from './transcript-codex-parser.js'
import {
  type AnchoredTurn,
  asObj,
  asStr,
  DEFAULT_MAX_SERIALIZED_BYTES,
  DEFAULT_TURN_LIMIT,
  fitAnchoredTurnsToBudget,
  makeToolActivity,
  MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
  MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
  MAX_TURN_LIMIT,
  parseBeforeCursorIndex,
  parseBeforeCursorOffset,
} from './transcript-parser-common.js'
import {
  buildTimingFields,
  type ClaudeToolResultTiming,
  extractAntigravityUsage,
  extractClaudeMessageUsage,
  extractClaudeToolResults,
  extractRecordTiming,
  mergeClaudeMessageUsage,
  normalizeIsoTimestamp,
  TokenUsageAccumulator,
  TurnTimingTracker,
} from './transcript-telemetry.js'
import type { LocalTranscriptFormat, TailReadOptions, TailReadResult } from './types.js'

export { parseBeforeCursorIndex, parseBeforeCursorOffset, readAidenSessionTail, readCodexRolloutTail }

export function cleanAntigravityUserContent(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(raw)
  if (match && match[1]!.trim()) return match[1]!.trim()
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gu, '')
    .trim()
}

function cleanAntigravitySystemFallback(raw: string): string {
  const match = /<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/u.exec(raw)
  const inner = match ? match[1]!.trim() : raw.trim()
  return inner.replace(/^\[Message\][^\n]*content=/u, '').trim()
}

export async function readAntigravityTranscriptTail(
  filePath: string,
  options: TailReadOptions = {},
): Promise<TailReadResult> {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const beforeOffset = parseBeforeCursorOffset(options.beforeCursor)
  const maxBytes = options.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES

  const collected: JsonLineWithOffsets[] = []
  let userTurnsSeen = 0
  let detectedModelId: string | undefined

  const scan = await scanJsonLinesBackward(filePath, {
    ...(beforeOffset !== undefined ? { beforeOffset } : {}),
    shouldSkipRawLine: buf => buf.length > 8192 && buf.includes(Buffer.from('"type": "GENERIC"')),
    onRecord(entry) {
      const { record } = entry
      const stepType = asStr(record.type)
      if (!detectedModelId && typeof record.model === 'string' && record.model.trim()) {
        detectedModelId = record.model.trim()
      }
      if (stepType === 'GENERIC') return 'continue'
      collected.push(entry)
      if (stepType === 'USER_INPUT') {
        userTurnsSeen += 1
        if (userTurnsSeen >= limit + 1) return 'stop'
      }
      return 'continue'
    },
  })

  collected.reverse()

  interface WorkingAgyTurn {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
    timing: TurnTimingTracker
    usage: TokenUsageAccumulator
  }

  const workingTurns: WorkingAgyTurn[] = []
  let current: WorkingAgyTurn | undefined
  let detectedTitle: string | undefined

  const startAgyTurn = (id: string, startOffset: number): WorkingAgyTurn => {
    const turn: WorkingAgyTurn = {
      id,
      startOffset,
      state: 'completed',
      items: [],
      timing: new TurnTimingTracker(),
      usage: new TokenUsageAccumulator(),
    }
    workingTurns.push(turn)
    current = turn
    return turn
  }

  for (const { record, startOffset } of collected) {
    const stepType = asStr(record.type)
    const stepIdx = typeof record.step_index === 'number' ? record.step_index : startOffset
    const stepTs = normalizeIsoTimestamp(record.created_at ?? record.timestamp)
    if (stepType === 'USER_INPUT') {
      const text = cleanAntigravityUserContent(asStr(record.content) ?? '')
      if (!text) continue
      if (!detectedTitle) detectedTitle = text.split('\n')[0]?.slice(0, 100)
      const turn = startAgyTurn(`agy-turn-${stepIdx}`, startOffset)
      turn.timing.record(stepTs)
      turn.items.push({
        id: `agy-user-${stepIdx}`,
        kind: 'user-message',
        text,
        ...(stepTs ? { startedAt: stepTs } : {}),
      })
    } else if (stepType === 'SYSTEM_MESSAGE' && userTurnsSeen === 0 && !current) {
      const text = cleanAntigravitySystemFallback(asStr(record.content) ?? '')
      if (!text) continue
      const turn = startAgyTurn(`agy-turn-${stepIdx}`, startOffset)
      turn.timing.record(stepTs)
      turn.items.push({
        id: `agy-sys-${stepIdx}`,
        kind: 'user-message',
        text,
        ...(stepTs ? { startedAt: stepTs } : {}),
      })
    } else if (stepType === 'PLANNER_RESPONSE') {
      const turn = current ?? startAgyTurn(`agy-turn-${stepIdx}`, startOffset)
      turn.timing.record(stepTs)
      turn.usage.add(extractAntigravityUsage(record))
      const thinking = asStr(record.thinking)
      if (thinking) {
        turn.items.push({
          id: `agy-think-${stepIdx}`,
          kind: 'reasoning',
          text: thinking,
          ...(stepTs ? { startedAt: stepTs } : {}),
        })
      }
      if (Array.isArray(record.tool_calls)) {
        record.tool_calls.forEach((tc, idx) => {
          const tcObj = asObj(tc)
          const name = asStr(tcObj?.name) ?? 'tool'
          const rawArgs = tcObj?.arguments ?? tcObj?.args ?? tcObj?.input
          const rawOutput = tcObj?.output ?? tcObj?.result
          const mcpApp = extractMcpAppToolHint({
            serverName: tcObj?.server,
            rawName: name,
            arguments: rawArgs,
          })
          const detailText = formatToolCallText({
            arguments: rawArgs,
            output: rawOutput,
            maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
            maxOutputChars: MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
          })
          const tcTiming = extractRecordTiming(tcObj, stepTs)
          turn.timing.record(tcTiming.completedAt)
          turn.items.push({
            id: `agy-tool-${stepIdx}-${idx}`,
            kind: 'tool',
            text: detailText ?? name,
            activity: makeToolActivity(name, 'completed'),
            ...(mcpApp ? { mcpApp } : {}),
            ...tcTiming,
          })
        })
      }
      const content = asStr(record.content)
      if (content && content.trim()) {
        turn.items.push({
          id: `agy-msg-${stepIdx}`,
          kind: 'assistant-message',
          text: content,
          ...(stepTs ? { startedAt: stepTs } : {}),
        })
      }
      if (record.status && record.status !== 'DONE') {
        turn.state = 'in-progress'
      }
    } else if (stepType === 'ERROR_MESSAGE' && current) {
      current.timing.record(stepTs)
      const errText = asStr(record.error) ?? asStr(record.content)
      if (errText) {
        current.items.push({
          id: `agy-err-${stepIdx}`,
          kind: 'assistant-message',
          text: `⚠️ ${errText}`,
          ...(stepTs ? { startedAt: stepTs } : {}),
        })
      }
    }
  }

  const nonEmpty: AnchoredTurn[] = workingTurns
    .filter(t => t.items.length > 0)
    .map(t => {
      const timing = t.timing.finalize()
      const usage = t.usage.finalize()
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
  const fitted = fitAnchoredTurnsToBudget(nonEmpty, limit, !scan.reachedBeginning, maxBytes)
  return {
    ...fitted,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedTitle ? { detectedTitle } : {}),
  }
}

const CLAUDE_SKIP_MARKERS = [
  Buffer.from('"api-request-blob"'),
  Buffer.from('"api-request-shape"'),
  Buffer.from('"file-history-snapshot"'),
]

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

interface ClaudeToolResultBlock {
  readonly toolUseId: string
  readonly content: unknown
  readonly isError: boolean
}

function extractClaudeToolResultBlocks(record: Record<string, unknown>): readonly ClaudeToolResultBlock[] {
  if (record.type !== 'user' || record.isSidechain === true) return []
  const message = asObj(record.message)
  if (!message || !Array.isArray(message.content)) return []
  const out: ClaudeToolResultBlock[] = []
  for (const part of message.content) {
    const obj = asObj(part)
    if (obj?.type !== 'tool_result') continue
    const toolUseId = asStr(obj.tool_use_id)
    if (!toolUseId) continue
    out.push({ toolUseId, content: obj.content, isError: obj.is_error === true })
  }
  return out
}

export async function readClaudeTranscriptTail(
  filePath: string,
  options: TailReadOptions = {},
): Promise<TailReadResult> {
  const limit = Math.max(1, Math.min(MAX_TURN_LIMIT, options.limit ?? DEFAULT_TURN_LIMIT))
  const beforeOffset = parseBeforeCursorOffset(options.beforeCursor)
  const maxBytes = options.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES

  const collected: JsonLineWithOffsets[] = []
  const toolResults = new Map<string, ClaudeToolResultTiming>()
  let userTurnsSeen = 0
  let detectedModelId: string | undefined
  let detectedCwd: string | undefined
  let detectedTitle: string | undefined

  const scan = await scanJsonLinesBackward(filePath, {
    ...(beforeOffset !== undefined ? { beforeOffset } : {}),
    shouldSkipRawLine: buf => buf.length > 4096 && CLAUDE_SKIP_MARKERS.some(m => buf.includes(m)),
    onRecord(entry) {
      const { record } = entry
      if (record.isSidechain === true) return 'continue'
      if (!detectedCwd && typeof record.cwd === 'string' && record.cwd.startsWith('/')) {
        detectedCwd = record.cwd
      }
      if (!detectedTitle && record.type === 'custom-title' && typeof record.customTitle === 'string') {
        detectedTitle = record.customTitle.trim() || undefined
      }
      const type = record.type
      if (type === 'assistant') {
        const msg = asObj(record.message)
        if (!detectedModelId && typeof msg?.model === 'string') detectedModelId = msg.model
        collected.push(entry)
      } else if (type === 'user') {
        const resTimings = extractClaudeToolResults(record)
        for (const res of resTimings) {
          if (!toolResults.has(res.toolUseId)) toolResults.set(res.toolUseId, res)
        }
        if (extractClaudeUserText(record)) {
          collected.push(entry)
          userTurnsSeen += 1
          if (userTurnsSeen >= limit + 1) return 'stop'
        } else if (resTimings.length > 0) {
          collected.push(entry)
        }
      }
      return 'continue'
    },
  })

  collected.reverse()
  interface WorkingClaudeTurn {
    id: string
    startOffset: number
    state: CordisXTurnProjection['state']
    items: CordisXTaskContentItem[]
    timing: TurnTimingTracker
    usageByMessageId: Map<string, CordisXTokenUsage>
  }

  const workingTurns: WorkingClaudeTurn[] = []
  let current: WorkingClaudeTurn | undefined
  const claudeToolItemsById = new Map<
    string,
    { turn: WorkingClaudeTurn; itemIndex: number; rawName: string }
  >()

  const startClaudeTurn = (id: string, startOffset: number): WorkingClaudeTurn => {
    const turn: WorkingClaudeTurn = {
      id,
      startOffset,
      state: 'completed',
      items: [],
      timing: new TurnTimingTracker(),
      usageByMessageId: new Map(),
    }
    workingTurns.push(turn)
    current = turn
    return turn
  }

  for (const { record, startOffset } of collected) {
    const uuid = asStr(record.uuid) ?? String(startOffset)
    const recordTs = normalizeIsoTimestamp(record.timestamp)
    if (record.type === 'user') {
      const resultBlocks = extractClaudeToolResultBlocks(record)
      for (const result of resultBlocks) {
        const linked = claudeToolItemsById.get(result.toolUseId)
        if (!linked) continue
        const existing = linked.turn.items[linked.itemIndex]
        if (!existing) continue
        const updatedText = appendToolCallOutput(
          existing.text,
          linked.rawName,
          result.content,
          MAX_TRANSCRIPT_TOOL_OUTPUT_CHARS,
        )
        const updatedTiming = recordTs ? buildTimingFields(existing.startedAt, recordTs) : {}
        if (recordTs) linked.turn.timing.record(recordTs)
        linked.turn.items[linked.itemIndex] = {
          ...existing,
          ...(updatedText !== undefined ? { text: updatedText } : {}),
          ...updatedTiming,
          ...(result.isError ? { activity: makeToolActivity(linked.rawName, 'failed') } : {}),
        }
      }
      const text = extractClaudeUserText(record)
      if (!text) continue
      const turn = startClaudeTurn(`claude-turn-${uuid}`, startOffset)
      turn.timing.record(recordTs)
      turn.items.push({
        id: `claude-user-${uuid}`,
        kind: 'user-message',
        text,
        ...(recordTs ? { startedAt: recordTs } : {}),
      })
    } else if (record.type === 'assistant') {
      const turn = current ?? startClaudeTurn(`claude-turn-${uuid}`, startOffset)
      turn.timing.record(recordTs)
      const msg = asObj(record.message)
      const msgUsage = extractClaudeMessageUsage(msg?.usage)
      if (msgUsage) {
        const msgKey = asStr(msg?.id) ?? uuid
        const prev = turn.usageByMessageId.get(msgKey)
        turn.usageByMessageId.set(msgKey, prev ? mergeClaudeMessageUsage(prev, msgUsage) : msgUsage)
      }
      const content = msg?.content
      if (Array.isArray(content)) {
        content.forEach((part, idx) => {
          const block = asObj(part)
          if (!block) return
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            turn.items.push({
              id: `claude-think-${uuid}-${idx}`,
              kind: 'reasoning',
              text: block.thinking,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          } else if (block.type === 'tool_use') {
            const name = asStr(block.name) ?? 'tool'
            const blockId = asStr(block.id)
            const toolId = blockId ?? `claude-tool-${uuid}-${idx}`
            const mcpApp = extractMcpAppToolHint({ rawName: name, arguments: block.input })
            const detailText = formatToolCallText({
              arguments: block.input,
              maxArgsChars: MAX_TRANSCRIPT_TOOL_ARGS_CHARS,
            })
            const res = blockId ? toolResults.get(blockId) : undefined
            const toolTiming = buildTimingFields(recordTs, res?.completedAt)
            if (res?.completedAt) turn.timing.record(res.completedAt)
            const itemIndex = turn.items.length
            turn.items.push({
              id: toolId,
              kind: 'tool',
              text: detailText ?? name,
              activity: makeToolActivity(name, res?.isError ? 'failed' : 'completed'),
              ...(mcpApp ? { mcpApp } : {}),
              ...toolTiming,
            })
            claudeToolItemsById.set(toolId, { turn, itemIndex, rawName: name })
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            turn.items.push({
              id: `claude-msg-${uuid}-${idx}`,
              kind: 'assistant-message',
              text: block.text,
              ...(recordTs ? { startedAt: recordTs } : {}),
            })
          }
        })
      }
    }
  }

  const nonEmpty: AnchoredTurn[] = workingTurns
    .filter(t => t.items.length > 0)
    .map(t => {
      const usageAcc = new TokenUsageAccumulator()
      for (const entry of t.usageByMessageId.values()) usageAcc.add(entry)
      const timing = t.timing.finalize()
      const usage = usageAcc.finalize()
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
  const fitted = fitAnchoredTurnsToBudget(nonEmpty, limit, !scan.reachedBeginning, maxBytes)
  return {
    ...fitted,
    ...(detectedModelId ? { detectedModelId } : {}),
    ...(detectedCwd ? { detectedCwd } : {}),
    ...(detectedTitle ? { detectedTitle } : {}),
  }
}

const MAX_TAIL_CACHE_ENTRIES = 32

interface TailFileFingerprint {
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly ino: number
}

interface TailCacheEntry {
  readonly fingerprint: TailFileFingerprint
  readonly result: TailReadResult
}

const tailReadCache = new Map<string, TailCacheEntry>()
let tailReadCacheStats = { hits: 0, misses: 0 }

function fingerprintFromStats(stats: Stats): TailFileFingerprint {
  return {
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    ino: stats.ino,
  }
}

function fingerprintsMatch(a: TailFileFingerprint, b: TailFileFingerprint): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino
}

function buildTailCacheKey(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  options: TailReadOptions,
): string {
  return `${format}\0${transcriptPath}\0${options.limit ?? ''}\0${options.beforeCursor ?? ''}\0${
    options.maxSerializedBytes ?? ''
  }`
}

async function readTranscriptTailUncached(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  options: TailReadOptions,
): Promise<TailReadResult> {
  switch (format) {
    case 'codex-rollout':
      return await readCodexRolloutTail(transcriptPath, options)
    case 'agy-transcript':
      return await readAntigravityTranscriptTail(transcriptPath, options)
    case 'claude-jsonl':
      return await readClaudeTranscriptTail(transcriptPath, options)
    case 'aiden-dir':
      return await readAidenSessionTail(transcriptPath, options)
  }
}

export function clearTailReadCacheForTests(): void {
  tailReadCache.clear()
  tailReadCacheStats = { hits: 0, misses: 0 }
}

export function resetTailReadCacheStatsForTests(): void {
  tailReadCacheStats = { hits: 0, misses: 0 }
}

export function getTailReadCacheStatsForTests(): {
  readonly hits: number
  readonly misses: number
  readonly size: number
} {
  return { ...tailReadCacheStats, size: tailReadCache.size }
}

export async function readTranscriptTail(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  options: TailReadOptions = {},
): Promise<TailReadResult> {
  if (format === 'aiden-dir') {
    return await readAidenSessionTail(transcriptPath, options)
  }

  let preFingerprint: TailFileFingerprint | undefined
  try {
    preFingerprint = fingerprintFromStats(await stat(transcriptPath))
  } catch {
    return await readTranscriptTailUncached(format, transcriptPath, options)
  }

  const key = buildTailCacheKey(format, transcriptPath, options)
  const cached = tailReadCache.get(key)
  if (cached && fingerprintsMatch(cached.fingerprint, preFingerprint)) {
    tailReadCache.delete(key)
    tailReadCache.set(key, cached)
    tailReadCacheStats.hits += 1
    return structuredClone(cached.result)
  }

  tailReadCacheStats.misses += 1
  const result = await readTranscriptTailUncached(format, transcriptPath, options)

  try {
    const postFingerprint = fingerprintFromStats(await stat(transcriptPath))
    if (fingerprintsMatch(preFingerprint, postFingerprint)) {
      tailReadCache.delete(key)
      tailReadCache.set(key, { fingerprint: postFingerprint, result: structuredClone(result) })
      while (tailReadCache.size > MAX_TAIL_CACHE_ENTRIES) {
        const oldestKey = tailReadCache.keys().next().value
        if (oldestKey === undefined) break
        tailReadCache.delete(oldestKey)
      }
    }
  } catch {
    // Skip caching if post-read stat fails.
  }

  return result
}
