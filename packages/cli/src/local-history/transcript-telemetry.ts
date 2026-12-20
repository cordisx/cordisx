import type { CordisXTokenUsage } from '../platform-contracts.js'

export interface TimingFields {
  readonly startedAt?: string
  readonly completedAt?: string
  readonly durationMs?: number
}

export interface FastCodexToolOutputTiming {
  readonly callId: string
  readonly timestamp: string
}

export interface ClaudeToolResultTiming {
  readonly toolUseId: string
  readonly completedAt?: string
  readonly isError: boolean
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
}

function posInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined
}

export function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length < 10 || trimmed.length > 64) return undefined
    return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 1_000_000_000) {
    const ms = value < 1e12 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
  }
  return undefined
}

export function normalizeDurationMs(value: unknown): number | undefined {
  return nonNegInt(value)
}

export function computeDurationMs(startedAt: string | undefined, completedAt: string | undefined): number | undefined {
  if (!startedAt || !completedAt) return undefined
  const startMs = Date.parse(startedAt)
  const endMs = Date.parse(completedAt)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined
  return Math.max(0, Math.round(endMs - startMs))
}

export function buildTimingFields(
  startedAt?: string,
  completedAt?: string,
  explicitDurationMs?: number,
): TimingFields {
  const durationMs = normalizeDurationMs(explicitDurationMs) ?? computeDurationMs(startedAt, completedAt)
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

export function extractRecordTiming(
  record: Record<string, unknown> | undefined,
  fallbackStartedAt?: string,
): TimingFields {
  if (!record) return fallbackStartedAt ? { startedAt: fallbackStartedAt } : {}
  const startedAt = normalizeIsoTimestamp(
    record.startedAt ?? record.started_at ?? record.started_at_ms ?? record.createdAt ?? record.created_at
      ?? record.timestamp,
  ) ?? fallbackStartedAt
  const completedAt = normalizeIsoTimestamp(
    record.completedAt ?? record.completed_at ?? record.completed_at_ms ?? record.finishedAt ?? record.finished_at
      ?? record.endedAt ?? record.ended_at,
  )
  const explicitDuration = normalizeDurationMs(record.durationMs ?? record.duration_ms)
  return buildTimingFields(startedAt, completedAt, explicitDuration)
}

export class TurnTimingTracker {
  private startMs: number | undefined
  private startedAt: string | undefined
  private endMs: number | undefined
  private completedAt: string | undefined
  private samples = 0

  record(value: unknown): void {
    const iso = normalizeIsoTimestamp(value)
    if (!iso) return
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return
    this.samples += 1
    if (this.startMs === undefined || ms < this.startMs) {
      this.startMs = ms
      this.startedAt = iso
    }
    if (this.endMs === undefined || ms > this.endMs) {
      this.endMs = ms
      this.completedAt = iso
    }
  }

  finalize(): TimingFields {
    if (this.startedAt === undefined) return {}
    if (this.samples >= 2 && this.completedAt !== undefined && this.startMs !== undefined && this.endMs !== undefined) {
      return {
        startedAt: this.startedAt,
        completedAt: this.completedAt,
        durationMs: Math.max(0, Math.round(this.endMs - this.startMs)),
      }
    }
    return { startedAt: this.startedAt }
  }
}

export class TokenUsageAccumulator {
  private inputTokens = 0
  private outputTokens = 0
  private cachedInputTokens = 0
  private cacheCreationTokens = 0
  private reasoningTokens = 0
  private totalTokens = 0
  private contextWindow: number | undefined
  private hasInput = false
  private hasOutput = false
  private hasCachedInput = false
  private hasCacheCreation = false
  private hasReasoning = false
  private hasTotal = false
  private hasAny = false

  add(delta: CordisXTokenUsage | undefined): void {
    if (!delta) return
    const input = nonNegInt(delta.inputTokens)
    const output = nonNegInt(delta.outputTokens)
    const cached = nonNegInt(delta.cachedInputTokens)
    const cacheCreate = nonNegInt(delta.cacheCreationTokens)
    const reasoning = nonNegInt(delta.reasoningTokens)
    const total = nonNegInt(delta.totalTokens)
    const ctxWin = posInt(delta.contextWindow)

    if (input !== undefined) {
      this.inputTokens += input
      this.hasInput = true
      this.hasAny = true
    }
    if (output !== undefined) {
      this.outputTokens += output
      this.hasOutput = true
      this.hasAny = true
    }
    if (cached !== undefined) {
      this.cachedInputTokens += cached
      this.hasCachedInput = true
      this.hasAny = true
    }
    if (cacheCreate !== undefined) {
      this.cacheCreationTokens += cacheCreate
      this.hasCacheCreation = true
      this.hasAny = true
    }
    if (reasoning !== undefined) {
      this.reasoningTokens += reasoning
      this.hasReasoning = true
      this.hasAny = true
    }
    if (total !== undefined) {
      this.totalTokens += total
      this.hasTotal = true
      this.hasAny = true
    }
    if (ctxWin !== undefined) {
      this.contextWindow = ctxWin
    }
  }

  finalize(): CordisXTokenUsage | undefined {
    if (!this.hasAny) return undefined
    const computedTotal = this.hasTotal
      ? this.totalTokens
      : this.hasInput || this.hasOutput
      ? this.inputTokens + this.outputTokens
      : undefined
    return {
      ...(this.hasInput ? { inputTokens: this.inputTokens } : {}),
      ...(this.hasOutput ? { outputTokens: this.outputTokens } : {}),
      ...(this.hasCachedInput ? { cachedInputTokens: this.cachedInputTokens } : {}),
      ...(this.hasCacheCreation ? { cacheCreationTokens: this.cacheCreationTokens } : {}),
      ...(this.hasReasoning ? { reasoningTokens: this.reasoningTokens } : {}),
      ...(computedTotal !== undefined ? { totalTokens: computedTotal } : {}),
      ...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
    }
  }
}

export interface RawUsageSnapshot {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedInputTokens?: number
  readonly cacheCreationTokens?: number
  readonly reasoningTokens?: number
  readonly totalTokens?: number
}

function parseCodexRawUsage(raw: unknown): RawUsageSnapshot | undefined {
  const u = asObj(raw)
  if (!u) return undefined
  const inputTokens = nonNegInt(u.input_tokens)
  const outputTokens = nonNegInt(u.output_tokens)
  const cachedInputTokens = nonNegInt(u.cached_input_tokens)
  const cacheCreationTokens = nonNegInt(u.cache_write_input_tokens ?? u.cache_creation_input_tokens)
  const reasoningTokens = nonNegInt(u.reasoning_output_tokens ?? u.reasoning_tokens)
  const totalTokens = nonNegInt(u.total_tokens)
  if (
    inputTokens === undefined && outputTokens === undefined && cachedInputTokens === undefined
    && cacheCreationTokens === undefined && reasoningTokens === undefined && totalTokens === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

function sameSnapshot(a: RawUsageSnapshot, b: RawUsageSnapshot): boolean {
  return a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens
    && a.cachedInputTokens === b.cachedInputTokens
    && a.cacheCreationTokens === b.cacheCreationTokens
    && a.reasoningTokens === b.reasoningTokens
    && a.totalTokens === b.totalTokens
}

function snapshotTotal(s: RawUsageSnapshot): number {
  return s.totalTokens ?? (s.inputTokens ?? 0) + (s.outputTokens ?? 0)
}

function isMonotonicSnapshot(next: RawUsageSnapshot, prev: RawUsageSnapshot): boolean {
  if (snapshotTotal(next) < snapshotTotal(prev)) return false
  if (next.inputTokens !== undefined && prev.inputTokens !== undefined && next.inputTokens < prev.inputTokens) {
    return false
  }
  if (next.outputTokens !== undefined && prev.outputTokens !== undefined && next.outputTokens < prev.outputTokens) {
    return false
  }
  return true
}

function diffField(next: number | undefined, prev: number | undefined): number | undefined {
  if (next === undefined) return undefined
  return Math.max(0, next - (prev ?? 0))
}

function diffSnapshots(next: RawUsageSnapshot, prev: RawUsageSnapshot): RawUsageSnapshot {
  const inputTokens = diffField(next.inputTokens, prev.inputTokens)
  const outputTokens = diffField(next.outputTokens, prev.outputTokens)
  const cachedInputTokens = diffField(next.cachedInputTokens, prev.cachedInputTokens)
  const cacheCreationTokens = diffField(next.cacheCreationTokens, prev.cacheCreationTokens)
  const reasoningTokens = diffField(next.reasoningTokens, prev.reasoningTokens)
  const totalTokens = diffField(next.totalTokens, prev.totalTokens)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

function withContextWindow(snapshot: RawUsageSnapshot, contextWindow: number | undefined): CordisXTokenUsage {
  const totalTokens = snapshot.totalTokens
    ?? (snapshot.inputTokens !== undefined || snapshot.outputTokens !== undefined
      ? (snapshot.inputTokens ?? 0) + (snapshot.outputTokens ?? 0)
      : undefined)
  return {
    ...snapshot,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}

export interface CodexTokenDeltaTrackerState {
  readonly lastTotalUsage?: RawUsageSnapshot
}

/**
 * Tracks Codex cumulative `event_msg` `token_count` snapshots across a rollout scan
 * and emits exact per-inference deltas without double-counting duplicate snapshots or
 * dumping prior cumulative totals onto the first turn of a tail-scanned window.
 */
export class CodexTokenDeltaTracker {
  private prevTotal: RawUsageSnapshot | undefined

  constructor(initialState?: CodexTokenDeltaTrackerState) {
    if (initialState?.lastTotalUsage) {
      this.prevTotal = { ...initialState.lastTotalUsage }
    }
  }

  exportState(): CodexTokenDeltaTrackerState {
    return this.prevTotal ? { lastTotalUsage: { ...this.prevTotal } } : {}
  }

  consume(payload: Record<string, unknown>): CordisXTokenUsage | undefined {
    const info = asObj(payload.info)
    if (!info) return undefined
    const tot = parseCodexRawUsage(info.total_token_usage)
    const last = parseCodexRawUsage(info.last_token_usage)
    const contextWindow = posInt(info.model_context_window ?? info.context_window)

    if (tot) {
      const isBaselineResetSnapshot = last !== undefined
        && (last.inputTokens ?? 0) === 0
        && (last.outputTokens ?? 0) === 0
        && (last.totalTokens ?? 0) > 0
      if (this.prevTotal) {
        if (sameSnapshot(tot, this.prevTotal)) return undefined
        if (isMonotonicSnapshot(tot, this.prevTotal)) {
          const delta = diffSnapshots(tot, this.prevTotal)
          this.prevTotal = tot
          return withContextWindow(delta, contextWindow)
        }
        this.prevTotal = tot
        return isBaselineResetSnapshot ? undefined : withContextWindow(last ?? tot, contextWindow)
      }
      this.prevTotal = tot
      return isBaselineResetSnapshot ? undefined : withContextWindow(last ?? tot, contextWindow)
    }

    if (last) return withContextWindow(last, contextWindow)
    return undefined
  }
}

const TIMESTAMP_PATTERN = /"timestamp"\s*:\s*"([^"]{10,64})"/u
const CALL_ID_PATTERN = /"call_id"\s*:\s*"([^"]{1,160})"/u

/**
 * Extracts `{ callId, timestamp }` from a large Codex `function_call_output` /
 * `custom_tool_call_output` JSONL line without running `JSON.parse()` on multi-MB
 * output blobs, keeping the 120 MB rollout scan under 250 ms and 30 MB heap.
 */
export function extractFastCodexToolOutputTiming(lineBuf: Buffer): FastCodexToolOutputTiming | undefined {
  const headLen = Math.min(lineBuf.length, 1024)
  const head = lineBuf.subarray(0, headLen).toString('utf8')
  let rawTs = TIMESTAMP_PATTERN.exec(head)?.[1]
  let callId = CALL_ID_PATTERN.exec(head)?.[1]

  if ((!rawTs || !callId) && lineBuf.length > headLen) {
    const tailStart = Math.max(headLen, lineBuf.length - 512)
    const tail = lineBuf.subarray(tailStart).toString('utf8')
    if (!rawTs) rawTs = TIMESTAMP_PATTERN.exec(tail)?.[1]
    if (!callId) callId = CALL_ID_PATTERN.exec(tail)?.[1]
  }

  if (!callId) return undefined
  const timestamp = normalizeIsoTimestamp(rawTs)
  if (!timestamp) return undefined
  return { callId, timestamp }
}

export function extractClaudeMessageUsage(raw: unknown): CordisXTokenUsage | undefined {
  const u = asObj(raw)
  if (!u) return undefined
  const rawInput = nonNegInt(u.input_tokens)
  const cacheRead = nonNegInt(u.cache_read_input_tokens)
  const cacheCreate = nonNegInt(u.cache_creation_input_tokens)
  const output = nonNegInt(u.output_tokens)
  const outputDetails = asObj(u.output_tokens_details)
  const reasoning = nonNegInt(outputDetails?.thinking_tokens ?? u.reasoning_tokens)
  const contextWindow = posInt(u.context_window ?? u.model_context_window)

  const hasInput = rawInput !== undefined || cacheRead !== undefined || cacheCreate !== undefined
  if (!hasInput && output === undefined && reasoning === undefined) return undefined
  const inputTokens = hasInput ? (rawInput ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0) : undefined
  const totalTokens = inputTokens !== undefined || output !== undefined
    ? (inputTokens ?? 0) + (output ?? 0)
    : undefined

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheCreate !== undefined ? { cacheCreationTokens: cacheCreate } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}

function maxOpt(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

/**
 * Merges duplicate Claude Code assistant JSONL records that share the same `message.id`
 * (emitted once per content block) without double-counting token usage.
 */
export function mergeClaudeMessageUsage(prev: CordisXTokenUsage, next: CordisXTokenUsage): CordisXTokenUsage {
  const inputTokens = maxOpt(prev.inputTokens, next.inputTokens)
  const outputTokens = maxOpt(prev.outputTokens, next.outputTokens)
  const cachedInputTokens = maxOpt(prev.cachedInputTokens, next.cachedInputTokens)
  const cacheCreationTokens = maxOpt(prev.cacheCreationTokens, next.cacheCreationTokens)
  const reasoningTokens = maxOpt(prev.reasoningTokens, next.reasoningTokens)
  const contextWindow = next.contextWindow ?? prev.contextWindow
  const totalTokens = inputTokens !== undefined || outputTokens !== undefined
    ? (inputTokens ?? 0) + (outputTokens ?? 0)
    : maxOpt(prev.totalTokens, next.totalTokens)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}

export function extractClaudeToolResults(record: Record<string, unknown>): readonly ClaudeToolResultTiming[] {
  if (record.type !== 'user' || record.isSidechain === true) return []
  const message = asObj(record.message)
  const content = message?.content
  if (!Array.isArray(content)) return []
  const completedAt = normalizeIsoTimestamp(record.timestamp)
  const results: ClaudeToolResultTiming[] = []
  for (const part of content) {
    const block = asObj(part)
    if (!block || block.type !== 'tool_result') continue
    const toolUseId = asStr(block.tool_use_id)
    if (!toolUseId) continue
    results.push({
      toolUseId,
      ...(completedAt ? { completedAt } : {}),
      isError: block.is_error === true,
    })
  }
  return results
}

export function extractAntigravityUsage(record: Record<string, unknown>): CordisXTokenUsage | undefined {
  const nested = asObj(record.usage) ?? asObj(record.token_usage)
  const src = nested ?? record
  const rawInput = nonNegInt(src.input_tokens ?? src.inputTokens)
  const cacheRead = nonNegInt(src.cache_read_tokens ?? src.cache_read_input_tokens ?? src.cachedInputTokens)
  const cacheCreate = nonNegInt(src.cache_creation_tokens ?? src.cache_creation_input_tokens ?? src.cacheCreationTokens)
  const output = nonNegInt(src.output_tokens ?? src.outputTokens)
  const reasoning = nonNegInt(src.reasoning_tokens ?? src.thinking_tokens ?? src.reasoningTokens)
  const contextWindow = posInt(src.context_window ?? src.model_context_window ?? src.contextWindow)

  const hasInput = rawInput !== undefined || cacheRead !== undefined || cacheCreate !== undefined
  if (!hasInput && output === undefined && reasoning === undefined) return undefined

  // Antigravity top-level `input_tokens` excludes `cache_read_tokens`.
  const usesSeparateCache = src.cache_read_tokens !== undefined || src.cache_read_input_tokens !== undefined
  const inputTokens = hasInput
    ? usesSeparateCache
      ? (rawInput ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0)
      : Math.max(rawInput ?? 0, (cacheRead ?? 0) + (cacheCreate ?? 0))
    : undefined
  const explicitTotal = nonNegInt(src.total_tokens ?? src.totalTokens)
  const totalTokens = usesSeparateCache
    ? (inputTokens !== undefined || output !== undefined ? (inputTokens ?? 0) + (output ?? 0) : explicitTotal)
    : (explicitTotal
      ?? (inputTokens !== undefined || output !== undefined ? (inputTokens ?? 0) + (output ?? 0) : undefined))

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheCreate !== undefined ? { cacheCreationTokens: cacheCreate } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}

/**
 * Extracts normalized `CordisXTokenUsage` from generic live-provider or Aiden payloads
 * supporting both camelCase and snake_case token usage objects.
 */
export function extractNormalizedUsage(raw: unknown): CordisXTokenUsage | undefined {
  const u = asObj(raw)
  if (!u) return undefined
  const outputDetails = asObj(u.output_tokens_details)
  const rawInput = nonNegInt(u.inputTokens ?? u.input_tokens)
  const output = nonNegInt(u.outputTokens ?? u.output_tokens)
  const cached = nonNegInt(
    u.cachedInputTokens ?? u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens,
  )
  const cacheCreate = nonNegInt(
    u.cacheCreationTokens ?? u.cache_creation_input_tokens ?? u.cache_write_input_tokens ?? u.cache_creation_tokens,
  )
  const reasoning = nonNegInt(
    u.reasoningTokens ?? u.reasoning_output_tokens ?? u.reasoning_tokens ?? outputDetails?.thinking_tokens,
  )
  const explicitTotal = nonNegInt(u.totalTokens ?? u.total_tokens)
  const contextWindow = posInt(u.contextWindow ?? u.model_context_window ?? u.context_window)

  const hasAny = rawInput !== undefined || output !== undefined || cached !== undefined
    || cacheCreate !== undefined || reasoning !== undefined || explicitTotal !== undefined
  if (!hasAny) return undefined

  const separateCacheFields = u.inputTokens === undefined
    && u.cached_input_tokens === undefined
    && u.cachedInputTokens === undefined
    && (u.cache_read_input_tokens !== undefined || u.cache_read_tokens !== undefined)
  const inputTokens = rawInput !== undefined || cached !== undefined || cacheCreate !== undefined
    ? separateCacheFields
      ? (rawInput ?? 0) + (cached ?? 0) + (cacheCreate ?? 0)
      : Math.max(rawInput ?? 0, (cached ?? 0) + (cacheCreate ?? 0))
    : undefined
  const totalTokens = separateCacheFields
    ? (inputTokens !== undefined || output !== undefined ? (inputTokens ?? 0) + (output ?? 0) : explicitTotal)
    : (explicitTotal
      ?? (inputTokens !== undefined || output !== undefined ? (inputTokens ?? 0) + (output ?? 0) : undefined))

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(cacheCreate !== undefined ? { cacheCreationTokens: cacheCreate } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}
