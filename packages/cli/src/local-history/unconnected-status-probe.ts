import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { CordisXSessionRunState, CordisXTurnProjection } from '../platform-contracts.js'
import type { LocalIndexedSession } from './types.js'

export const UNCONNECTED_ACTIVE_MTIME_WINDOW_MS = 3 * 60_000
export const CODEX_HOT_SET_WINDOW_MS = 10 * 60_000
export const CODEX_HOT_SET_LIMIT = 20
export const DEFAULT_TAIL_PROBE_MAX_BYTES = 128 * 1024
const MAX_AIDEN_TASK_FILES = 20
const MAX_AIDEN_TASK_BYTES = 64 * 1024
const MAX_PROBE_CACHE_ENTRIES = 512

export interface UnconnectedStatusProbeResult {
  readonly runState: CordisXSessionRunState
  readonly activeTurn: boolean
  readonly lastTurnState?: CordisXTurnProjection['state']
  readonly pendingApproval: boolean
  readonly statusExpiresAtMs?: number
}

type RawTailKind = 'running-raw' | 'awaiting-approval-raw' | 'interrupted' | 'completed' | 'error' | 'unknown'

export interface CachedTailProbeEntry {
  readonly sig: string
  readonly mtimeMs: number
  readonly kind: RawTailKind
}

export interface TailProbeOptions {
  readonly nowMs?: number
  readonly activeWindowMs?: number
  readonly maxBytes?: number
  readonly cache?: Map<string, CachedTailProbeEntry>
  readonly fileStat?: { readonly size: number; readonly mtimeMs: number }
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function setBoundedCache(cache: Map<string, CachedTailProbeEntry>, key: string, value: CachedTailProbeEntry): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > MAX_PROBE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function stripSessionLiveStatus(session: LocalIndexedSession): LocalIndexedSession {
  if (
    session.runState === undefined
    && session.activeTurn === undefined
    && session.lastTurnState === undefined
    && session.pendingApproval === undefined
    && session.statusExpiresAtMs === undefined
  ) {
    return session
  }
  const {
    runState: _rs,
    activeTurn: _at,
    lastTurnState: _lt,
    pendingApproval: _pa,
    statusExpiresAtMs: _exp,
    ...rest
  } = session
  return rest
}

export function applySessionLiveStatus(
  session: LocalIndexedSession,
  status: UnconnectedStatusProbeResult | undefined,
): LocalIndexedSession {
  const base = stripSessionLiveStatus(session)
  if (!status) return base
  return {
    ...base,
    runState: status.runState,
    activeTurn: status.activeTurn,
    ...(status.lastTurnState ? { lastTurnState: status.lastTurnState } : {}),
    pendingApproval: status.pendingApproval,
    ...(status.statusExpiresAtMs !== undefined ? { statusExpiresAtMs: status.statusExpiresAtMs } : {}),
  }
}

export function hasExpiredActiveTurn(sessions: readonly LocalIndexedSession[], nowMs: number): boolean {
  for (const s of sessions) {
    if (s.activeTurn === true && s.statusExpiresAtMs !== undefined && s.statusExpiresAtMs <= nowMs) {
      return true
    }
  }
  return false
}

export function promoteRunningLastTurn(
  turns: readonly CordisXTurnProjection[],
  input: {
    readonly runState?: CordisXSessionRunState
    readonly activeTurn?: boolean
    readonly isLatestPage: boolean
  },
): readonly CordisXTurnProjection[] {
  if (
    !input.isLatestPage
    || turns.length === 0
    || (input.activeTurn !== true && input.runState !== 'running' && input.runState !== 'awaiting-approval')
  ) {
    return turns
  }
  const last = turns.at(-1)!
  if (last.state === 'in-progress') return turns
  return [...turns.slice(0, -1), { ...last, state: 'in-progress' }]
}

/** Maps Antigravity `conversation_summaries` columns (`status`, `not_fully_idle`, `killed`) to live status. */
export function mapAntigravityDbStatus(
  status: unknown,
  notFullyIdle?: unknown,
  killed?: unknown,
): UnconnectedStatusProbeResult {
  if (killed === 1 || killed === true) {
    return { runState: 'interrupted', activeTurn: false, lastTurnState: 'interrupted', pendingApproval: false }
  }
  const normalized = typeof status === 'string' ? status.trim().toUpperCase() : ''
  const isNotFullyIdle = notFullyIdle === 1 || notFullyIdle === true
  if (
    normalized.includes('WAITING')
    || normalized.includes('APPROVAL')
    || normalized.includes('PENDING_INPUT')
    || normalized.includes('NEEDS_INPUT')
  ) {
    return { runState: 'awaiting-approval', activeTurn: true, lastTurnState: 'in-progress', pendingApproval: true }
  }
  if (normalized.includes('ERROR') || normalized.includes('FAILED') || normalized.includes('CRASHED')) {
    return { runState: 'error', activeTurn: false, lastTurnState: 'failed', pendingApproval: false }
  }
  if (
    normalized.includes('INTERRUPT')
    || normalized.includes('CANCEL')
    || normalized.includes('ABORT')
    || normalized.includes('STOPPED')
  ) {
    return { runState: 'interrupted', activeTurn: false, lastTurnState: 'interrupted', pendingApproval: false }
  }
  if (
    normalized.includes('RUNNING')
    || normalized.includes('IN_PROGRESS')
    || normalized.includes('EXECUTING')
    || normalized.includes('BUSY')
  ) {
    return { runState: 'running', activeTurn: true, lastTurnState: 'in-progress', pendingApproval: false }
  }
  if (normalized.includes('IDLE')) {
    return { runState: 'idle', activeTurn: false, pendingApproval: false }
  }
  if (isNotFullyIdle) {
    return { runState: 'running', activeTurn: true, lastTurnState: 'in-progress', pendingApproval: false }
  }
  return { runState: 'idle', activeTurn: false, pendingApproval: false }
}

async function readBoundedTailRecords(
  filePath: string,
  fileSize: number,
  maxBytes: number,
): Promise<readonly Record<string, unknown>[]> {
  if (fileSize <= 0) return []
  const toRead = Math.min(fileSize, maxBytes)
  const startOffset = fileSize - toRead
  const buf = Buffer.allocUnsafe(toRead)
  const fh = await open(filePath, 'r')
  try {
    const { bytesRead } = await fh.read(buf, 0, toRead, startOffset)
    if (bytesRead <= 0) return []
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const rawLines = text.split(/\r?\n/u)
    // Drop the leading partial line when we started mid-file.
    if (startOffset > 0 && rawLines.length > 0) rawLines.shift()
    const records: Record<string, unknown>[] = []
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      const line = rawLines[i]!.trim()
      if (!line || !line.startsWith('{')) continue
      try {
        const parsed = asObj(JSON.parse(line))
        if (parsed) records.push(parsed)
      } catch {
        // Ignore truncated/corrupt trailing line.
      }
    }
    return records
  } finally {
    await fh.close()
  }
}

function resolveCodexRawKind(recordsNewestFirst: readonly Record<string, unknown>[]): RawTailKind {
  let sawActiveItem = false
  for (const record of recordsNewestFirst) {
    const type = typeof record.type === 'string' ? record.type : ''
    const payload = asObj(record.payload)
    if (type === 'event_msg' && payload) {
      const pt = typeof payload.type === 'string' ? payload.type : ''
      if (pt === 'task_complete') return 'completed'
      if (pt === 'turn_aborted') return 'interrupted'
      if (pt === 'error' || pt === 'turn_failed' || pt === 'stream_error') return 'error'
      if (pt === 'approval_required' || pt === 'request_user_input') return 'awaiting-approval-raw'
      if (pt === 'task_started') return 'running-raw'
      if (
        pt === 'item_started'
        || pt === 'item_completed'
        || pt === 'agent_message'
        || pt === 'agent_reasoning'
        || pt === 'token_count'
      ) {
        sawActiveItem = true
      }
    } else if (type === 'response_item') {
      sawActiveItem = true
    } else if (type === 'turn_context' || type === 'error') {
      if (type === 'error') return 'error'
      sawActiveItem = true
    }
  }
  return sawActiveItem ? 'running-raw' : 'unknown'
}

function materializeCodexKind(
  kind: RawTailKind,
  mtimeMs: number,
  nowMs: number,
  activeWindowMs: number,
): UnconnectedStatusProbeResult | undefined {
  const isFresh = nowMs - mtimeMs <= activeWindowMs
  switch (kind) {
    case 'running-raw':
      return isFresh
        ? {
          runState: 'running',
          activeTurn: true,
          lastTurnState: 'in-progress',
          pendingApproval: false,
          statusExpiresAtMs: mtimeMs + activeWindowMs,
        }
        : { runState: 'interrupted', activeTurn: false, lastTurnState: 'interrupted', pendingApproval: false }
    case 'awaiting-approval-raw':
      return isFresh
        ? {
          runState: 'awaiting-approval',
          activeTurn: true,
          lastTurnState: 'in-progress',
          pendingApproval: true,
          statusExpiresAtMs: mtimeMs + activeWindowMs,
        }
        : { runState: 'interrupted', activeTurn: false, lastTurnState: 'interrupted', pendingApproval: false }
    case 'interrupted':
      return { runState: 'interrupted', activeTurn: false, lastTurnState: 'interrupted', pendingApproval: false }
    case 'error':
      return { runState: 'error', activeTurn: false, lastTurnState: 'failed', pendingApproval: false }
    case 'completed':
      return { runState: 'idle', activeTurn: false, lastTurnState: 'completed', pendingApproval: false }
    case 'unknown':
      return undefined
  }
}

/**
 * Probes a Codex rollout JSONL tail without connecting or trusting zombie SQLite `inProgress` rows.
 * Skips `.zst` archives, caches raw classification by `size:mtimeMs`, and auto-downgrades stale
 * unclosed `task_started` (> 3 min mtime) to `interrupted`.
 */
export async function probeCodexRolloutTailStatus(
  filePath: string | undefined,
  options: TailProbeOptions = {},
): Promise<UnconnectedStatusProbeResult | undefined> {
  if (!filePath || filePath.toLowerCase().endsWith('.zst')) return undefined
  const nowMs = options.nowMs ?? Date.now()
  const activeWindowMs = options.activeWindowMs ?? UNCONNECTED_ACTIVE_MTIME_WINDOW_MS
  const maxBytes = options.maxBytes ?? DEFAULT_TAIL_PROBE_MAX_BYTES

  let fileStat = options.fileStat
  if (!fileStat) {
    try {
      const s = await stat(filePath)
      fileStat = { size: s.size, mtimeMs: s.mtimeMs }
    } catch {
      return undefined
    }
  }
  if (fileStat.size <= 0) return undefined

  const sig = `${fileStat.size}:${Math.floor(fileStat.mtimeMs)}`
  const cached = options.cache?.get(filePath)
  if (cached && cached.sig === sig) {
    return materializeCodexKind(cached.kind, cached.mtimeMs, nowMs, activeWindowMs)
  }

  let kind: RawTailKind = 'unknown'
  try {
    const records = await readBoundedTailRecords(filePath, fileStat.size, maxBytes)
    kind = resolveCodexRawKind(records)
  } catch {
    return undefined
  }
  if (options.cache) {
    setBoundedCache(options.cache, filePath, { sig, mtimeMs: fileStat.mtimeMs, kind })
  }
  return materializeCodexKind(kind, fileStat.mtimeMs, nowMs, activeWindowMs)
}

const CLAUDE_IGNORED_TYPES = new Set([
  'file-history-snapshot',
  'api-request-blob',
  'api-request-shape',
  'custom-title',
  'attachment',
  'progress',
  'queue-operation',
])

function resolveClaudeRawKind(recordsNewestFirst: readonly Record<string, unknown>[]): RawTailKind {
  const seenToolResultIds = new Set<string>()
  for (const record of recordsNewestFirst) {
    if (record.isSidechain === true) continue
    const type = typeof record.type === 'string' ? record.type : ''
    if (!type || CLAUDE_IGNORED_TYPES.has(type)) continue
    if (type === 'error') return 'error'
    if (type === 'user') {
      const msg = asObj(record.message)
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          const obj = asObj(block)
          if (obj?.type === 'tool_result' && typeof obj.tool_use_id === 'string') {
            seenToolResultIds.add(obj.tool_use_id)
          }
        }
      }
      return 'running-raw'
    }
    if (type === 'assistant') {
      const msg = asObj(record.message)
      if (msg?.stop_reason === 'tool_use') return 'running-raw'
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          const obj = asObj(block)
          if (obj?.type === 'tool_use') {
            const toolId = typeof obj.id === 'string' ? obj.id : undefined
            if (!toolId || !seenToolResultIds.has(toolId)) return 'running-raw'
          }
        }
      }
      return 'completed'
    }
  }
  return 'unknown'
}

/**
 * Probes a Claude Code JSONL tail ONLY when `mtime` is within the 3 min active window.
 * Trailing non-sidechain `user` message or unmatched `tool_use` -> `running`; trailing `assistant` end turn -> `idle`.
 */
export async function probeClaudeJsonlTailStatus(
  filePath: string | undefined,
  options: TailProbeOptions = {},
): Promise<UnconnectedStatusProbeResult | undefined> {
  if (!filePath) return undefined
  const nowMs = options.nowMs ?? Date.now()
  const activeWindowMs = options.activeWindowMs ?? UNCONNECTED_ACTIVE_MTIME_WINDOW_MS
  const maxBytes = options.maxBytes ?? DEFAULT_TAIL_PROBE_MAX_BYTES

  let fileStat = options.fileStat
  if (!fileStat) {
    try {
      const s = await stat(filePath)
      fileStat = { size: s.size, mtimeMs: s.mtimeMs }
    } catch {
      return undefined
    }
  }
  if (fileStat.size <= 0 || nowMs - fileStat.mtimeMs > activeWindowMs) {
    return undefined
  }

  const sig = `${fileStat.size}:${Math.floor(fileStat.mtimeMs)}`
  const cached = options.cache?.get(filePath)
  let kind: RawTailKind
  if (cached && cached.sig === sig) {
    kind = cached.kind
  } else {
    try {
      const records = await readBoundedTailRecords(filePath, fileStat.size, maxBytes)
      kind = resolveClaudeRawKind(records)
    } catch {
      return undefined
    }
    if (options.cache) {
      setBoundedCache(options.cache, filePath, { sig, mtimeMs: fileStat.mtimeMs, kind })
    }
  }

  if (kind === 'running-raw') {
    return {
      runState: 'running',
      activeTurn: true,
      lastTurnState: 'in-progress',
      pendingApproval: false,
      statusExpiresAtMs: fileStat.mtimeMs + activeWindowMs,
    }
  }
  if (kind === 'error') {
    return { runState: 'error', activeTurn: false, lastTurnState: 'failed', pendingApproval: false }
  }
  if (kind === 'completed') {
    return { runState: 'idle', activeTurn: false, lastTurnState: 'completed', pendingApproval: false }
  }
  return undefined
}

/**
 * Probes an Aiden session directory (`task-*.json`) ONLY when `mtime` is within the 3 min active window.
 * Any fresh `task-*.json` with `status === 'in_progress'` -> `running`.
 */
export async function probeAidenSessionStatus(
  taskDir: string | undefined,
  options: TailProbeOptions = {},
): Promise<UnconnectedStatusProbeResult | undefined> {
  if (!taskDir) return undefined
  const nowMs = options.nowMs ?? Date.now()
  const activeWindowMs = options.activeWindowMs ?? UNCONNECTED_ACTIVE_MTIME_WINDOW_MS

  let dirFiles: { readonly name: string; readonly full: string; readonly size: number; readonly mtimeMs: number }[] = []
  let latestMtimeMs = 0
  try {
    const names = (await readdir(taskDir)).filter(f => /^task-\d+\.json$/u.test(f)).sort().slice(-MAX_AIDEN_TASK_FILES)
    if (names.length === 0) return undefined
    const stats = await Promise.all(
      names.map(async name => {
        const full = path.join(taskDir, name)
        try {
          const s = await stat(full)
          return { name, full, size: s.size, mtimeMs: s.mtimeMs }
        } catch {
          return undefined
        }
      }),
    )
    dirFiles = stats.filter((item): item is NonNullable<typeof item> => item !== undefined)
    for (const item of dirFiles) latestMtimeMs = Math.max(latestMtimeMs, item.mtimeMs)
  } catch {
    return undefined
  }
  if (dirFiles.length === 0 || nowMs - latestMtimeMs > activeWindowMs) {
    return undefined
  }

  const sig = dirFiles.map(f => `${f.name}:${f.size}:${Math.floor(f.mtimeMs)}`).join('|')
  const cached = options.cache?.get(taskDir)
  let kind: RawTailKind
  let inProgressMtimeMs = latestMtimeMs
  if (cached && cached.sig === sig) {
    kind = cached.kind
    inProgressMtimeMs = cached.mtimeMs
    if (kind === 'running-raw' && nowMs - inProgressMtimeMs > activeWindowMs) {
      return undefined
    }
  } else {
    let hasInProgress = false
    let hasFailed = false
    let maxInProgressMtime = 0
    for (const file of dirFiles) {
      if (file.size <= 0 || file.size > MAX_AIDEN_TASK_BYTES) continue
      try {
        const fh = await open(file.full, 'r')
        let raw = ''
        try {
          const buf = Buffer.allocUnsafe(file.size)
          const { bytesRead } = await fh.read(buf, 0, file.size, 0)
          raw = buf.subarray(0, bytesRead).toString('utf8')
        } finally {
          await fh.close()
        }
        const task = asObj(JSON.parse(raw))
        const status = typeof task?.status === 'string' ? task.status.trim().toLowerCase() : ''
        if (status === 'in_progress' || status === 'running') {
          if (nowMs - file.mtimeMs <= activeWindowMs) {
            hasInProgress = true
            maxInProgressMtime = Math.max(maxInProgressMtime, file.mtimeMs)
          }
        } else if (status === 'failed' || status === 'error') {
          hasFailed = true
        }
      } catch {
        // Ignore malformed task JSON.
      }
    }
    kind = hasInProgress ? 'running-raw' : hasFailed ? 'error' : 'completed'
    inProgressMtimeMs = hasInProgress ? maxInProgressMtime : latestMtimeMs
    if (options.cache) {
      setBoundedCache(options.cache, taskDir, { sig, mtimeMs: inProgressMtimeMs, kind })
    }
  }

  if (kind === 'running-raw') {
    return {
      runState: 'running',
      activeTurn: true,
      lastTurnState: 'in-progress',
      pendingApproval: false,
      statusExpiresAtMs: inProgressMtimeMs + activeWindowMs,
    }
  }
  if (kind === 'error') {
    return { runState: 'error', activeTurn: false, lastTurnState: 'failed', pendingApproval: false }
  }
  return { runState: 'idle', activeTurn: false, pendingApproval: false }
}

/** Selects the bounded Codex hot set (top <= 20 non-archived plain JSONL rollouts updated within 10 min). */
export function selectCodexHotSetCandidates(
  sessions: readonly LocalIndexedSession[],
  nowMs: number,
  windowMs = CODEX_HOT_SET_WINDOW_MS,
  limit = CODEX_HOT_SET_LIMIT,
): readonly LocalIndexedSession[] {
  return sessions
    .filter(s =>
      !s.archived
      && s.transcriptFormat === 'codex-rollout'
      && typeof s.transcriptPath === 'string'
      && s.transcriptPath.length > 0
      && !s.transcriptPath.toLowerCase().endsWith('.zst')
      && s.sortTimestampMs > 0 && nowMs - s.sortTimestampMs <= windowMs
    )
    .sort((a, b) => b.sortTimestampMs - a.sortTimestampMs)
    .slice(0, limit)
}

export function mergeSummaryLiveStatus(
  override: {
    readonly runState?: CordisXSessionRunState
    readonly activeTurn?: boolean
    readonly lastTurnState?: CordisXTurnProjection['state']
    readonly pendingApproval?: boolean
  },
  fallback: {
    readonly runState?: CordisXSessionRunState
    readonly activeTurn?: boolean
    readonly lastTurnState?: CordisXTurnProjection['state']
    readonly pendingApproval?: boolean
  },
): {
  readonly runState?: CordisXSessionRunState
  readonly activeTurn?: boolean
  readonly lastTurnState?: CordisXTurnProjection['state']
  readonly pendingApproval?: boolean
} {
  const hasOverrideStatus = override.runState !== undefined
    || override.activeTurn !== undefined
    || override.lastTurnState !== undefined
    || override.pendingApproval !== undefined
  const source = hasOverrideStatus ? override : fallback
  return {
    ...(source.runState !== undefined ? { runState: source.runState } : {}),
    ...(source.activeTurn !== undefined ? { activeTurn: source.activeTurn } : {}),
    ...(source.lastTurnState !== undefined ? { lastTurnState: source.lastTurnState } : {}),
    ...(source.pendingApproval !== undefined ? { pendingApproval: source.pendingApproval } : {}),
  }
}
