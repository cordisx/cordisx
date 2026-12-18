import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { CordisXTokenUsage } from '../platform-contracts.js'
import { formatUsageProviderLabel } from '../usage-overview-contracts.js'
import { scanJsonLinesForward } from './jsonl-tail-scanner.js'
import {
  CodexTokenDeltaTracker,
  type CodexTokenDeltaTrackerState,
  extractAntigravityUsage,
  extractClaudeMessageUsage,
  extractNormalizedUsage,
  mergeClaudeMessageUsage,
  normalizeIsoTimestamp,
} from './transcript-telemetry.js'
import { type LocalIndexedSession, type LocalTranscriptFormat, workspaceBasename } from './types.js'

export interface SessionUsageBucket {
  readonly date: string
  readonly hourKey: string
  readonly minTimestampMs: number
  readonly maxTimestampMs: number
  readonly model: string
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly turns: number
  readonly toolCalls: number
}

export interface SessionUsageObservation {
  readonly sessionId: string
  readonly canonicalKey: string
  readonly providerId: string
  readonly providerLabel: string
  readonly runtime?: string
  readonly title: string
  readonly defaultModel: string
  readonly project: string
  readonly cwd: string
  readonly updatedAt: string
  readonly updatedAtMs: number
  readonly estimatedFromIndex?: boolean
  readonly sourceKind?: 'rollout' | 'sqlite-fallback'
  readonly buckets: readonly SessionUsageBucket[]
}

export interface CodexRolloutIncrementalState {
  readonly ownerId: string | null
  readonly metadataSeen: boolean
  readonly ownership: 'root' | 'fork' | 'unknown'
  readonly forkBoundary: number | null
  readonly lastOwnedOrdinal: number | null
  readonly activeModel: string
  readonly detectedCwd: string
  readonly detectedProviderId: string
  readonly detectedTitle?: string
  readonly taskStartedTurns: number
  readonly fallbackUserTurns: number
  readonly trackerState: CodexTokenDeltaTrackerState
}

export interface TranscriptScanResult {
  readonly observation: SessionUsageObservation | undefined
  readonly byteOffset: number
  readonly trackerState?: CodexRolloutIncrementalState
}

export interface TranscriptTargetStat {
  readonly sig: string
  readonly size: number
  readonly mtimeMs: number
  readonly ino: number
  readonly resolvedPath: string
  readonly compressed: boolean
}

/** Generous streaming ceiling (16 GiB) so multi-GB JSONL / JSONL.ZST rollouts are never skipped. */
export const MAX_USAGE_SCAN_FILE_BYTES = 16 * 1024 * 1024 * 1024

/** Safety limit for non-streaming in-memory JSON reads (e.g. Aiden `prompts.json`). */
const MAX_IN_MEMORY_JSON_BYTES = 64 * 1024 * 1024

const CODEX_INCLUDE_MARKERS = [
  Buffer.from('"session_meta"'),
  Buffer.from('"turn_context"'),
  Buffer.from('"token_count"'),
  Buffer.from('"token_usage_record"'),
  Buffer.from('"task_started"'),
  Buffer.from('"thread_settings_applied"'),
  Buffer.from('"user_message"'),
  Buffer.from('"UserMessage"'),
  Buffer.from('"function_call"'),
  Buffer.from('"custom_tool_call"'),
]

const CODEX_SKIP_MARKERS = [
  Buffer.from('"world_state"'),
  Buffer.from('"additional_tools"'),
  Buffer.from('"function_call_output"'),
  Buffer.from('"custom_tool_call_output"'),
]

const CLAUDE_INCLUDE_MARKERS = [
  Buffer.from('"assistant"'),
  Buffer.from('"user"'),
  Buffer.from('"custom-title"'),
  Buffer.from('"attachment"'),
]

const CLAUDE_SKIP_MARKERS = [
  Buffer.from('"api-request-blob"'),
  Buffer.from('"api-request-shape"'),
  Buffer.from('"file-history-snapshot"'),
]

const AGY_INCLUDE_MARKERS = [
  Buffer.from('"PLANNER_RESPONSE"'),
  Buffer.from('"USER_INPUT"'),
]

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function nonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  const iso = normalizeIsoTimestamp(raw)
  if (!iso) return fallbackMs
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs
}

function toUtcDateAndHour(ms: number): { readonly date: string; readonly hourKey: string } {
  const iso = new Date(ms).toISOString()
  return { date: iso.slice(0, 10), hourKey: iso.slice(0, 13) }
}

/**
 * Clamp subset counters so cached input never exceeds total input and
 * reasoning output never exceeds total output, matching `usage-reducer.ts`.
 */
function normalizeTokenCounts(usage: CordisXTokenUsage): {
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
} | undefined {
  const input = nonNegInt(usage.inputTokens)
  const output = nonNegInt(usage.outputTokens)
  if (input === 0 && output === 0) return undefined
  const cached = Math.min(input, nonNegInt(usage.cachedInputTokens))
  const reasoning = Math.min(output, nonNegInt(usage.reasoningTokens))
  return {
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    reasoningTokens: reasoning,
  }
}

interface MutableBucket {
  date: string
  hourKey: string
  minTimestampMs: number
  maxTimestampMs: number
  model: string
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningTokens: number
  turns: number
  toolCalls: number
}

class SessionBucketAccumulator {
  private readonly buckets = new Map<string, MutableBucket>()
  maxTimestampMs: number

  constructor(initialMs: number, seedBuckets?: readonly SessionUsageBucket[]) {
    this.maxTimestampMs = initialMs
    if (seedBuckets) {
      for (const b of seedBuckets) {
        const key = `${b.hourKey}\0${b.model}`
        this.buckets.set(key, { ...b })
        if (b.maxTimestampMs > this.maxTimestampMs) {
          this.maxTimestampMs = b.maxTimestampMs
        }
      }
    }
  }

  private getOrCreate(timestampMs: number, model: string): MutableBucket {
    const safeMs = Number.isFinite(timestampMs) && timestampMs > 0 ? timestampMs : this.maxTimestampMs
    if (safeMs > this.maxTimestampMs) this.maxTimestampMs = safeMs
    const cleanModel = model.trim() || 'unknown'
    const { date, hourKey } = toUtcDateAndHour(safeMs)
    const key = `${hourKey}\0${cleanModel}`
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = {
        date,
        hourKey,
        minTimestampMs: safeMs,
        maxTimestampMs: safeMs,
        model: cleanModel,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        turns: 0,
        toolCalls: 0,
      }
      this.buckets.set(key, bucket)
    } else {
      if (safeMs < bucket.minTimestampMs) bucket.minTimestampMs = safeMs
      if (safeMs > bucket.maxTimestampMs) bucket.maxTimestampMs = safeMs
    }
    return bucket
  }

  addUsage(timestampMs: number, model: string, usage: CordisXTokenUsage | undefined): void {
    if (!usage) return
    const normalized = normalizeTokenCounts(usage)
    if (!normalized) return
    const bucket = this.getOrCreate(timestampMs, model)
    bucket.inputTokens += normalized.inputTokens
    bucket.cachedInputTokens += normalized.cachedInputTokens
    bucket.outputTokens += normalized.outputTokens
    bucket.reasoningTokens += normalized.reasoningTokens
  }

  addTurn(timestampMs: number, model: string, count = 1): void {
    if (count <= 0) return
    const bucket = this.getOrCreate(timestampMs, model)
    bucket.turns += count
  }

  addToolCalls(timestampMs: number, model: string, count: number): void {
    if (count <= 0) return
    const bucket = this.getOrCreate(timestampMs, model)
    bucket.toolCalls += count
  }

  finalize(): readonly SessionUsageBucket[] {
    return [...this.buckets.values()].filter(b =>
      b.inputTokens > 0 || b.outputTokens > 0 || b.turns > 0 || b.toolCalls > 0
    )
  }
}

function resolveProjectLabel(projectName: string | undefined, cwd: string): string {
  const clean = projectName?.trim()
  if (clean) return clean
  if (cwd && cwd !== '/') {
    const base = workspaceBasename(cwd)
    if (base) return base
  }
  return ''
}

function isPlaceholderModel(model: string): boolean {
  const lower = model.trim().toLowerCase()
  return lower === '' || lower === 'default' || lower === 'gpt-5' || lower === 'gemini' || lower === 'claude'
    || lower === 'aiden'
}

export interface CodexRolloutScanMeta {
  readonly sessionId: string
  readonly providerId: string
  readonly title?: string
  readonly modelId: string
  readonly cwd: string
  readonly projectName?: string
  readonly fallbackTimestampMs: number
}

export interface CodexRolloutResumeOptions {
  readonly startOffset: number
  readonly baseObservation?: SessionUsageObservation
  readonly resumeState: CodexRolloutIncrementalState
}

export async function scanCodexRolloutUsageDetailed(
  filePath: string,
  meta: CodexRolloutScanMeta,
  resume?: CodexRolloutResumeOptions,
): Promise<TranscriptScanResult> {
  const prevState = resume?.resumeState
  const tracker = new CodexTokenDeltaTracker(prevState?.trackerState)
  const acc = new SessionBucketAccumulator(
    resume?.baseObservation?.updatedAtMs ?? meta.fallbackTimestampMs,
    resume?.baseObservation?.buckets,
  )

  let ownerId: string | null = prevState?.ownerId ?? null
  let metadataSeen = prevState?.metadataSeen ?? false
  let ownership: 'root' | 'fork' | 'unknown' = prevState?.ownership ?? 'unknown'
  let forkBoundary: number | null = prevState?.forkBoundary ?? null
  let lastOwnedOrdinal: number | null = prevState?.lastOwnedOrdinal ?? null

  let activeModel = prevState?.activeModel || meta.modelId || 'gpt-5'
  let detectedCwd = prevState?.detectedCwd ?? meta.cwd
  let detectedProviderId = prevState?.detectedProviderId ?? meta.providerId
  let detectedTitle = prevState?.detectedTitle ?? meta.title
  let taskStartedTurns = prevState?.taskStartedTurns ?? 0
  let fallbackUserTurns = prevState?.fallbackUserTurns ?? 0
  const fallbackUserTurnEvents: { readonly ms: number; readonly model: string }[] = []

  const scan = await scanJsonLinesForward(filePath, {
    ...(resume && resume.startOffset > 0 ? { startOffset: resume.startOffset } : {}),
    maxScannedBytes: MAX_USAGE_SCAN_FILE_BYTES,
    shouldIncludeRawLine: buf => {
      if (buf.length > 4096 && CODEX_SKIP_MARKERS.some(marker => buf.includes(marker))) return false
      return CODEX_INCLUDE_MARKERS.some(marker => buf.includes(marker))
    },
    onRecord({ record }) {
      const type = record.type
      const payload = asObj(record.payload)
      if (!payload) return 'continue'
      const tsMs = parseTimestampMs(record.timestamp, meta.fallbackTimestampMs)

      if (type === 'session_meta') {
        if (metadataSeen) return 'continue'
        metadataSeen = true
        const candidateOwner = asStr(payload.id) ?? asStr(payload.session_id)
        if (
          candidateOwner
          && (payload.id === undefined || payload.session_id === undefined || payload.id === payload.session_id)
        ) {
          ownerId = candidateOwner
        }
        const source = payload.source
        const forked = payload.forked_from_id != null || payload.parent_thread_id != null
          || source === 'subagent' || (asObj(source)?.subagent !== undefined)
        if (!forked) {
          ownership = 'root'
        } else if (
          typeof payload.subagent_history_start_ordinal === 'number'
          && Number.isSafeInteger(payload.subagent_history_start_ordinal)
          && payload.subagent_history_start_ordinal >= 0
        ) {
          ownership = 'fork'
          forkBoundary = payload.subagent_history_start_ordinal
        } else {
          ownership = 'unknown'
        }
        if (detectedCwd === '/' && typeof payload.cwd === 'string' && payload.cwd.startsWith('/')) {
          detectedCwd = payload.cwd
        }
        if (detectedProviderId === 'openai' && typeof payload.model_provider === 'string' && payload.model_provider) {
          detectedProviderId = payload.model_provider
        }
        return 'continue'
      }

      if (type === 'turn_context') {
        const model = asStr(payload.model)
        if (model) activeModel = model
        if (detectedCwd === '/' && typeof payload.cwd === 'string' && payload.cwd.startsWith('/')) {
          detectedCwd = payload.cwd
        }
        return 'continue'
      }

      if (type === 'token_usage_record') {
        const model = asStr(payload.model)
        if (model) activeModel = model
        return 'continue'
      }

      if (type === 'response_item') {
        if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
          acc.addToolCalls(tsMs, activeModel, 1)
        }
        return 'continue'
      }

      if (type !== 'event_msg') return 'continue'
      const pt = payload.type

      if (pt === 'thread_settings_applied') {
        const model = asStr(asObj(payload.thread_settings)?.model)
        if (model) activeModel = model
        return 'continue'
      }

      if (pt === 'task_started') {
        taskStartedTurns += 1
        acc.addTurn(tsMs, activeModel, 1)
        return 'continue'
      }

      if (pt === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
        if (!detectedTitle) detectedTitle = payload.message.trim().slice(0, 100)
        fallbackUserTurns += 1
        fallbackUserTurnEvents.push({ ms: tsMs, model: activeModel })
        return 'continue'
      }

      if (pt === 'item_completed') {
        const item = asObj(payload.item)
        if (item?.type === 'UserMessage') {
          fallbackUserTurns += 1
          fallbackUserTurnEvents.push({ ms: tsMs, model: activeModel })
        }
        return 'continue'
      }

      if (pt !== 'token_count') return 'continue'

      // Enforce `usage-reducer.ts` ownership & fork boundary accounting rules.
      if (metadataSeen && ownership === 'unknown') return 'continue'
      const ordinal = typeof record.ordinal === 'number' && Number.isSafeInteger(record.ordinal) && record.ordinal >= 0
        ? record.ordinal
        : null
      if (ownership === 'fork' && (ordinal === null || forkBoundary === null || ordinal <= forkBoundary)) {
        return 'continue'
      }
      if (ordinal !== null && lastOwnedOrdinal !== null && ordinal <= lastOwnedOrdinal) {
        return 'continue'
      }
      if (ordinal !== null) lastOwnedOrdinal = ordinal

      const delta = tracker.consume(payload)
      if (delta) {
        acc.addUsage(tsMs, activeModel, delta)
      }
      return 'continue'
    },
  })

  if (taskStartedTurns === 0 && fallbackUserTurnEvents.length > 0) {
    for (const evt of fallbackUserTurnEvents) {
      acc.addTurn(evt.ms, evt.model, 1)
    }
  }

  const nextState: CodexRolloutIncrementalState = {
    ownerId,
    metadataSeen,
    ownership,
    forkBoundary,
    lastOwnedOrdinal,
    activeModel,
    detectedCwd,
    detectedProviderId,
    ...(detectedTitle ? { detectedTitle } : {}),
    taskStartedTurns,
    fallbackUserTurns,
    trackerState: tracker.exportState(),
  }

  const byteOffset = scan.lastNewlineOffset ?? 0
  const buckets = acc.finalize()
  if (buckets.length === 0) {
    return { observation: undefined, byteOffset, trackerState: nextState }
  }

  const resolvedSessionId = ownerId ?? meta.sessionId
  const updatedMs = Math.max(acc.maxTimestampMs, scan.mtimeMs || meta.fallbackTimestampMs)
  const resolvedDefaultModel = isPlaceholderModel(meta.modelId) ? activeModel : meta.modelId
  return {
    observation: {
      sessionId: resolvedSessionId,
      canonicalKey: `codex:${resolvedSessionId}`,
      providerId: detectedProviderId,
      providerLabel: formatUsageProviderLabel(detectedProviderId, 'codex'),
      runtime: 'codex',
      title: detectedTitle || resolvedSessionId.slice(0, 8),
      defaultModel: resolvedDefaultModel,
      project: resolveProjectLabel(meta.projectName, detectedCwd),
      cwd: detectedCwd || '/',
      updatedAt: new Date(updatedMs).toISOString(),
      updatedAtMs: updatedMs,
      sourceKind: 'rollout',
      buckets,
    },
    byteOffset,
    trackerState: nextState,
  }
}

export async function scanCodexRolloutUsage(
  filePath: string,
  meta: CodexRolloutScanMeta,
): Promise<SessionUsageObservation | undefined> {
  const result = await scanCodexRolloutUsageDetailed(filePath, meta)
  return result.observation
}

export async function scanClaudeTranscriptUsage(
  filePath: string,
  meta: {
    readonly sessionId: string
    readonly providerId: string
    readonly title?: string
    readonly modelId: string
    readonly cwd: string
    readonly projectName?: string
    readonly fallbackTimestampMs: number
  },
): Promise<SessionUsageObservation | undefined> {
  const acc = new SessionBucketAccumulator(meta.fallbackTimestampMs)
  const usageByMessageId = new Map<
    string,
    { usage: CordisXTokenUsage; model: string; timestampMs: number }
  >()
  let activeModel = meta.modelId || 'claude'
  let detectedCwd = meta.cwd
  let detectedTitle = meta.title
  const pendingTurns: { readonly ms: number; readonly explicitModel?: string }[] = []

  const scan = await scanJsonLinesForward(filePath, {
    maxScannedBytes: MAX_USAGE_SCAN_FILE_BYTES,
    shouldIncludeRawLine: buf => {
      if (buf.length > 4096 && CLAUDE_SKIP_MARKERS.some(marker => buf.includes(marker))) return false
      return CLAUDE_INCLUDE_MARKERS.some(marker => buf.includes(marker))
    },
    onRecord({ record, startOffset }) {
      if (record.isSidechain === true) return 'continue'
      if (detectedCwd === '/' && typeof record.cwd === 'string' && record.cwd.startsWith('/')) {
        detectedCwd = record.cwd
      }
      if (record.type === 'custom-title') {
        const custom = asStr(record.customTitle)
        if (custom) detectedTitle = custom
        return 'continue'
      }
      if (record.type === 'attachment') {
        const att = asObj(record.attachment)
        const model = asStr(asObj(att?.identity)?.modelId)
        if (att?.type === 'model' && model) activeModel = model
        return 'continue'
      }
      const tsMs = parseTimestampMs(record.timestamp, meta.fallbackTimestampMs)
      if (record.type === 'user') {
        const msg = asObj(record.message)
        const content = msg?.content
        const isRealUserText = typeof content === 'string' && content.trim().length > 0
          || (Array.isArray(content) && content.some(part => {
            const block = asObj(part)
            return block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0
          }))
        if (isRealUserText) {
          pendingTurns.push({
            ms: tsMs,
            ...(!isPlaceholderModel(activeModel) ? { explicitModel: activeModel } : {}),
          })
        }
        return 'continue'
      }
      if (record.type === 'assistant') {
        const msg = asObj(record.message)
        if (!msg) return 'continue'
        const model = asStr(msg.model) ?? activeModel
        if (model) activeModel = model
        const content = msg.content
        if (Array.isArray(content)) {
          let toolCount = 0
          for (const part of content) {
            if (asObj(part)?.type === 'tool_use') toolCount += 1
          }
          if (toolCount > 0) acc.addToolCalls(tsMs, model, toolCount)
        }
        const usage = extractClaudeMessageUsage(msg.usage)
        if (usage) {
          const msgKey = asStr(msg.id) ?? asStr(record.uuid) ?? `offset:${startOffset}`
          const prev = usageByMessageId.get(msgKey)
          if (prev) {
            usageByMessageId.set(msgKey, {
              usage: mergeClaudeMessageUsage(prev.usage, usage),
              model,
              timestampMs: Math.max(prev.timestampMs, tsMs),
            })
          } else {
            usageByMessageId.set(msgKey, { usage, model, timestampMs: tsMs })
          }
        }
      }
      return 'continue'
    },
  })

  for (const turn of pendingTurns) {
    acc.addTurn(turn.ms, turn.explicitModel ?? activeModel, 1)
  }
  for (const entry of usageByMessageId.values()) {
    acc.addUsage(entry.timestampMs, entry.model, entry.usage)
  }

  const buckets = acc.finalize()
  if (buckets.length === 0) return undefined

  const updatedMs = Math.max(acc.maxTimestampMs, scan.mtimeMs || meta.fallbackTimestampMs)
  const resolvedDefaultModel = isPlaceholderModel(meta.modelId) ? activeModel : meta.modelId
  return {
    sessionId: meta.sessionId,
    canonicalKey: `claude:${meta.sessionId}`,
    providerId: meta.providerId,
    providerLabel: formatUsageProviderLabel(meta.providerId, 'claude-code'),
    runtime: 'claude-code',
    title: detectedTitle || meta.sessionId.slice(0, 8),
    defaultModel: resolvedDefaultModel,
    project: resolveProjectLabel(meta.projectName, detectedCwd),
    cwd: detectedCwd || '/',
    updatedAt: new Date(updatedMs).toISOString(),
    updatedAtMs: updatedMs,
    buckets,
  }
}

export async function scanAntigravityTranscriptUsage(
  filePath: string,
  meta: {
    readonly sessionId: string
    readonly providerId: string
    readonly title?: string
    readonly modelId: string
    readonly cwd: string
    readonly projectName?: string
    readonly fallbackTimestampMs: number
  },
): Promise<SessionUsageObservation | undefined> {
  const acc = new SessionBucketAccumulator(meta.fallbackTimestampMs)
  let activeModel = meta.modelId || 'gemini'
  const pendingTurns: { readonly ms: number; readonly explicitModel?: string }[] = []

  const scan = await scanJsonLinesForward(filePath, {
    maxScannedBytes: MAX_USAGE_SCAN_FILE_BYTES,
    shouldIncludeRawLine: buf => AGY_INCLUDE_MARKERS.some(marker => buf.includes(marker)),
    onRecord({ record }) {
      const stepType = asStr(record.type)
      const tsMs = parseTimestampMs(record.timestamp ?? record.created_at, meta.fallbackTimestampMs)
      const model = asStr(record.model)
      if (model) activeModel = model

      if (stepType === 'USER_INPUT') {
        pendingTurns.push({
          ms: tsMs,
          ...(!isPlaceholderModel(activeModel) ? { explicitModel: activeModel } : {}),
        })
      } else if (stepType === 'PLANNER_RESPONSE') {
        const usage = extractAntigravityUsage(record)
        if (usage) acc.addUsage(tsMs, activeModel, usage)
        if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
          acc.addToolCalls(tsMs, activeModel, record.tool_calls.length)
        }
      }
      return 'continue'
    },
  })

  for (const turn of pendingTurns) {
    acc.addTurn(turn.ms, turn.explicitModel ?? activeModel, 1)
  }

  const buckets = acc.finalize()
  if (buckets.length === 0) return undefined

  const updatedMs = Math.max(acc.maxTimestampMs, scan.mtimeMs || meta.fallbackTimestampMs)
  const resolvedDefaultModel = isPlaceholderModel(meta.modelId) ? activeModel : meta.modelId
  return {
    sessionId: meta.sessionId,
    canonicalKey: `agy:${meta.sessionId}`,
    providerId: meta.providerId,
    providerLabel: formatUsageProviderLabel(meta.providerId, 'agy'),
    runtime: 'agy',
    title: meta.title || meta.sessionId.slice(0, 8),
    defaultModel: resolvedDefaultModel,
    project: resolveProjectLabel(meta.projectName, meta.cwd),
    cwd: meta.cwd || '/',
    updatedAt: new Date(updatedMs).toISOString(),
    updatedAtMs: updatedMs,
    buckets,
  }
}

export async function scanAidenSessionUsage(
  dirOrFilePath: string,
  meta: {
    readonly sessionId: string
    readonly providerId: string
    readonly title?: string
    readonly modelId: string
    readonly cwd: string
    readonly projectName?: string
    readonly fallbackTimestampMs: number
  },
): Promise<SessionUsageObservation | undefined> {
  const acc = new SessionBucketAccumulator(meta.fallbackTimestampMs)
  let activeModel = meta.modelId || 'aiden'
  let latestMtimeMs = meta.fallbackTimestampMs
  const promptsPath = dirOrFilePath.endsWith('.json') ? dirOrFilePath : path.join(dirOrFilePath, 'prompts.json')

  let loadedPrompts = false
  try {
    const fileStat = await stat(promptsPath)
    if (fileStat.size <= MAX_IN_MEMORY_JSON_BYTES) {
      latestMtimeMs = Math.max(latestMtimeMs, fileStat.mtimeMs)
      const raw = JSON.parse(await readFile(promptsPath, 'utf8')) as unknown
      const groups = Array.isArray(raw) ? raw : []
      loadedPrompts = true
      for (const group of groups) {
        const g = asObj(group)
        if (!g) continue
        const groupModel = asStr(g.model_name) ?? activeModel
        activeModel = groupModel
        const groupUsage = extractNormalizedUsage(g.usage ?? g.token_usage)
        const prompts = Array.isArray(g.prompts) ? g.prompts : []
        let groupHadMessageUsage = false
        let groupLatestMs = meta.fallbackTimestampMs

        for (const p of prompts) {
          const msg = asObj(p)
          if (!msg) continue
          const role = asStr(msg.role)
          const tsMs = parseTimestampMs(msg.completedAt ?? msg.createdAt ?? msg.timestamp, latestMtimeMs)
          groupLatestMs = Math.max(groupLatestMs, tsMs)
          const msgUsage = extractNormalizedUsage(msg.usage ?? msg.token_usage)
          if (msgUsage) {
            groupHadMessageUsage = true
            acc.addUsage(tsMs, groupModel, msgUsage)
          }
          if (role === 'human' || role === 'user') {
            acc.addTurn(tsMs, groupModel, 1)
          } else if (role === 'ai' || role === 'assistant') {
            if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
              acc.addToolCalls(tsMs, groupModel, msg.tool_calls.length)
            }
          }
        }
        if (groupUsage && !groupHadMessageUsage) {
          acc.addUsage(groupLatestMs, groupModel, groupUsage)
        }
      }
    }
  } catch {
    // Fall back to task-*.json files if prompts.json is absent.
  }

  if (!loadedPrompts) {
    try {
      const files = (await readdir(dirOrFilePath)).filter(name => /^task-\d+\.json$/u.test(name)).sort()
      for (const file of files) {
        const full = path.join(dirOrFilePath, file)
        const fileStat = await stat(full).catch(() => undefined)
        if (!fileStat || fileStat.size > 4 * 1024 * 1024) continue
        latestMtimeMs = Math.max(latestMtimeMs, fileStat.mtimeMs)
        const task = asObj(JSON.parse(await readFile(full, 'utf8')))
        if (!task) continue
        const tsMs = parseTimestampMs(task.completedAt ?? task.createdAt ?? task.timestamp, fileStat.mtimeMs)
        const model = asStr(task.model_name) ?? asStr(task.model) ?? activeModel
        activeModel = model
        acc.addTurn(tsMs, model, 1)
        const usage = extractNormalizedUsage(task.usage ?? task.token_usage)
        if (usage) acc.addUsage(tsMs, model, usage)
      }
    } catch {
      // Empty / unreadable Aiden directory.
    }
  }

  const buckets = acc.finalize()
  if (buckets.length === 0) return undefined

  const updatedMs = Math.max(acc.maxTimestampMs, latestMtimeMs)
  const resolvedDefaultModel = isPlaceholderModel(meta.modelId) ? activeModel : meta.modelId
  return {
    sessionId: meta.sessionId,
    canonicalKey: `aiden:${meta.sessionId}`,
    providerId: meta.providerId,
    providerLabel: formatUsageProviderLabel(meta.providerId, 'aiden'),
    runtime: 'aiden',
    title: meta.title || meta.sessionId.slice(0, 8),
    defaultModel: resolvedDefaultModel,
    project: resolveProjectLabel(meta.projectName, meta.cwd),
    cwd: meta.cwd || '/',
    updatedAt: new Date(updatedMs).toISOString(),
    updatedAtMs: updatedMs,
    buckets,
  }
}

export async function scanTranscriptUsageDetailed(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  meta: CodexRolloutScanMeta,
  resume?: CodexRolloutResumeOptions,
): Promise<TranscriptScanResult> {
  switch (format) {
    case 'codex-rollout':
      return await scanCodexRolloutUsageDetailed(transcriptPath, meta, resume)
    case 'claude-jsonl':
      return { observation: await scanClaudeTranscriptUsage(transcriptPath, meta), byteOffset: 0 }
    case 'agy-transcript':
      return { observation: await scanAntigravityTranscriptUsage(transcriptPath, meta), byteOffset: 0 }
    case 'aiden-dir':
      return { observation: await scanAidenSessionUsage(transcriptPath, meta), byteOffset: 0 }
  }
}

export async function scanTranscriptUsage(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  meta: CodexRolloutScanMeta,
): Promise<SessionUsageObservation | undefined> {
  const result = await scanTranscriptUsageDetailed(format, transcriptPath, meta)
  return result.observation
}

/**
 * Stat a transcript file (or Aiden prompts.json/directory) for fast cache invalidation and cutoff pruning.
 * When a plain `.jsonl` rollout is missing (`ENOENT`), automatically probes `${transcriptPath}.zst`
 * so Codex auto-compressed cold rollouts are discovered seamlessly.
 */
export async function statTranscriptTarget(
  format: LocalTranscriptFormat,
  transcriptPath: string,
): Promise<TranscriptTargetStat | undefined> {
  try {
    if (format === 'aiden-dir') {
      const promptsPath = transcriptPath.endsWith('.json')
        ? transcriptPath
        : path.join(transcriptPath, 'prompts.json')
      const promptStat = await stat(promptsPath).catch(() => undefined)
      if (promptStat && promptStat.isFile()) {
        return {
          sig: `${promptStat.size}:${Math.floor(promptStat.mtimeMs)}`,
          size: promptStat.size,
          mtimeMs: promptStat.mtimeMs,
          ino: promptStat.ino,
          resolvedPath: promptsPath,
          compressed: false,
        }
      }
      const dirStat = await stat(transcriptPath)
      return {
        sig: `dir:${Math.floor(dirStat.mtimeMs)}`,
        size: 0,
        mtimeMs: dirStat.mtimeMs,
        ino: dirStat.ino,
        resolvedPath: transcriptPath,
        compressed: false,
      }
    }

    const directStat = await stat(transcriptPath).catch(() => undefined)
    if (directStat && directStat.isFile()) {
      const compressed = transcriptPath.toLowerCase().endsWith('.zst')
      return {
        sig: `${compressed ? 'zst:' : ''}${directStat.size}:${Math.floor(directStat.mtimeMs)}`,
        size: directStat.size,
        mtimeMs: directStat.mtimeMs,
        ino: directStat.ino,
        resolvedPath: transcriptPath,
        compressed,
      }
    }

    if (!transcriptPath.toLowerCase().endsWith('.zst')) {
      const zstPath = `${transcriptPath}.zst`
      const zstStat = await stat(zstPath).catch(() => undefined)
      if (zstStat && zstStat.isFile()) {
        return {
          sig: `zst:${zstStat.size}:${Math.floor(zstStat.mtimeMs)}`,
          size: zstStat.size,
          mtimeMs: zstStat.mtimeMs,
          ino: zstStat.ino,
          resolvedPath: zstPath,
          compressed: true,
        }
      }
    }

    return undefined
  } catch {
    return undefined
  }
}

export function indexedSessionToScanMeta(session: LocalIndexedSession) {
  return {
    sessionId: session.remoteSessionId,
    providerId: session.providerId,
    ...(session.title ? { title: session.title } : {}),
    modelId: session.modelId,
    cwd: session.cwd,
    ...(session.projectName ? { projectName: session.projectName } : {}),
    fallbackTimestampMs: session.sortTimestampMs || Date.now(),
  }
}
