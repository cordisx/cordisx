import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  buildQuotaWindow,
  parseIsoTimestamp,
  type QuotaHistoryPoint,
  type QuotaHistoryWindowPoint,
  type QuotaWindow,
} from './types.js'

const MAX_SESSION_SCAN_FILES = 16
const MAX_HISTORY_SCAN_FILES = 240
const MAX_HISTORY_AGE_MS = 45 * 86_400_000
const MAX_SESSION_TAIL_BYTES = 256 * 1024
const HISTORY_TAIL_BYTES = 128 * 1024
const HISTORY_SAMPLE_BYTES = 64 * 1024
const HISTORY_SAMPLE_THRESHOLD_BYTES = 256 * 1024
const HISTORY_DEDUP_INTERVAL_MS = 15 * 60_000
export const QUOTA_HISTORY_MAX_POINTS = 480

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export function deriveCodexWindowLabel(windowSeconds: number | undefined, fallbackLabel: string): string {
  if (windowSeconds === undefined || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    return fallbackLabel
  }
  if (windowSeconds <= 21_600) return `${Math.max(1, Math.round(windowSeconds / 3_600))}h`
  if (windowSeconds <= 86_400) return `${Math.round(windowSeconds / 3_600)}h`
  if (windowSeconds >= 518_400 && windowSeconds <= 691_200) return '7d'
  if (windowSeconds >= 86_400) return `${Math.round(windowSeconds / 86_400)}d`
  return `${Math.max(1, Math.round(windowSeconds / 3_600))}h`
}

export function parseCodexWindow(
  raw: unknown,
  slot: string,
  fallbackLabel: string,
  defaultWindowSeconds?: number,
): QuotaWindow | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const used = asNumber(obj.used_percent) ?? asNumber(obj.usedPercent)
  if (used === undefined) return undefined
  const windowSeconds = asNumber(obj.limit_window_seconds)
    ?? asNumber(obj.limitWindowSeconds)
    ?? defaultWindowSeconds
  const resetAfterSeconds = asNumber(obj.reset_after_seconds) ?? asNumber(obj.resetAfterSeconds)
  const label = deriveCodexWindowLabel(windowSeconds, fallbackLabel)
  const id = `${slot}-${label}`
  const resetAt = parseIsoTimestamp(obj.reset_at ?? obj.resets_at ?? obj.resetAt)
  return buildQuotaWindow({
    id,
    label,
    usedPercent: used,
    ...(windowSeconds !== undefined && windowSeconds > 0 ? { windowSeconds } : {}),
    ...(resetAfterSeconds !== undefined && resetAfterSeconds >= 0 ? { resetAfterSeconds } : {}),
    ...(resetAt ? { resetAt } : {}),
  })
}

/**
 * Bounded file chunk reader using `fs.open()` + `fh.read()`.
 * Safe on multi-GB JSONL session files — never reads the entire file into memory.
 */
export async function readBoundedFileChunk(
  filePath: string,
  offset: number,
  length: number,
): Promise<string> {
  if (length <= 0) return ''
  const fh = await open(filePath, 'r')
  try {
    const safeOffset = Math.max(0, Math.floor(offset))
    const safeLength = Math.floor(length)
    const buffer = Buffer.allocUnsafe(safeLength)
    const { bytesRead } = await fh.read(buffer, 0, safeLength, safeOffset)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

export async function collectRecentJsonlFiles(
  rootDir: string,
  limit: number,
  maxAgeMs?: number,
): Promise<string[]> {
  const results: Array<{ path: string; mtimeMs: number }> = []
  const cutoffMs = maxAgeMs !== undefined && maxAgeMs > 0 ? Date.now() - maxAgeMs : undefined
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const info = await stat(fullPath)
          if (cutoffMs !== undefined && info.mtimeMs < cutoffMs) continue
          results.push({ path: fullPath, mtimeMs: info.mtimeMs })
        } catch {
          // Ignore unreadable files.
        }
      }
    }
  }
  await walk(rootDir, 0)
  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results.slice(0, limit).map(item => item.path)
}

function splitCompleteLines(chunk: string, dropFirst: boolean, dropLast: boolean): string[] {
  const lines = chunk.split(/\r?\n/)
  if (dropFirst && lines.length > 0) lines.shift()
  if (dropLast && lines.length > 0) lines.pop()
  return lines
}

export async function readCodexSessionRateLimits(codexHome: string): Promise<readonly QuotaWindow[] | undefined> {
  const sessionsDir = path.join(codexHome, 'sessions')
  const files = await collectRecentJsonlFiles(sessionsDir, MAX_SESSION_SCAN_FILES)
  for (const filePath of files) {
    try {
      const info = await stat(filePath)
      const offset = Math.max(0, info.size - MAX_SESSION_TAIL_BYTES)
      const length = Math.min(info.size, MAX_SESSION_TAIL_BYTES)
      const slice = await readBoundedFileChunk(filePath, offset, length)
      const lines = splitCompleteLines(slice, offset > 0, false).reverse()
      for (const line of lines) {
        if (!line.includes('rate_limits')) continue
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        const payload = asRecord(parsed.payload)
        const rateLimits = asRecord(payload?.rate_limits) ?? asRecord(parsed.rate_limits)
        if (!rateLimits) continue
        const windows: QuotaWindow[] = []
        const primary = parseCodexWindow(rateLimits.primary, 'primary', '5h')
        const secondary = parseCodexWindow(rateLimits.secondary, 'secondary', '7d')
        if (primary) windows.push(primary)
        if (secondary) windows.push(secondary)
        if (windows.length > 0) return windows
      }
    } catch {
      // Try older session file.
    }
  }
  return undefined
}

function historyPointsSimilar(a: QuotaHistoryPoint, b: QuotaHistoryPoint): boolean {
  if (a.balanceAmount !== b.balanceAmount) return false
  if (a.windows.length !== b.windows.length) return false
  for (let i = 0; i < a.windows.length; i += 1) {
    const wa = a.windows[i]!
    const wb = b.windows[i]!
    if (wa.id !== wb.id) return false
    if (Math.abs(wa.usedPercent - wb.usedPercent) >= 1) return false
  }
  return true
}

export function mergeQuotaHistoryPoints(
  existing: readonly QuotaHistoryPoint[],
  incoming: readonly QuotaHistoryPoint[],
  options: { readonly dedupIntervalMs?: number; readonly maxPoints?: number } = {},
): QuotaHistoryPoint[] {
  const dedupMs = options.dedupIntervalMs ?? HISTORY_DEDUP_INTERVAL_MS
  const maxPoints = options.maxPoints ?? QUOTA_HISTORY_MAX_POINTS
  const combined = [...existing, ...incoming]
    .filter(p => Number.isFinite(Date.parse(p.fetchedAt)))
    .sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt))

  const deduped: QuotaHistoryPoint[] = []
  for (const point of combined) {
    const last = deduped.at(-1)
    if (last) {
      const gap = Date.parse(point.fetchedAt) - Date.parse(last.fetchedAt)
      if (gap < dedupMs && historyPointsSimilar(last, point)) {
        // Keep the fresher reading within the same bucket.
        deduped[deduped.length - 1] = point
        continue
      }
    }
    deduped.push(point)
  }
  return deduped.slice(-maxPoints)
}

function extractPointsFromLines(lines: readonly string[], out: QuotaHistoryPoint[]): void {
  for (const line of lines) {
    if (!line.includes('rate_limits')) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const payload = asRecord(parsed.payload)
    const rateLimits = asRecord(payload?.rate_limits) ?? asRecord(parsed.rate_limits)
    if (!rateLimits) continue
    const fetchedAt = parseIsoTimestamp(parsed.timestamp ?? payload?.timestamp)
    if (!fetchedAt) continue
    const windows: QuotaHistoryWindowPoint[] = []
    const primary = parseCodexWindow(rateLimits.primary, 'primary', '5h')
    const secondary = parseCodexWindow(rateLimits.secondary, 'secondary', '7d')
    if (primary) {
      windows.push({
        id: primary.id,
        label: primary.label,
        usedPercent: primary.usedPercent,
        ...(primary.windowSeconds !== undefined ? { windowSeconds: primary.windowSeconds } : {}),
        ...(primary.resetAt ? { resetAt: primary.resetAt } : {}),
      })
    }
    if (secondary) {
      windows.push({
        id: secondary.id,
        label: secondary.label,
        usedPercent: secondary.usedPercent,
        ...(secondary.windowSeconds !== undefined ? { windowSeconds: secondary.windowSeconds } : {}),
        ...(secondary.resetAt ? { resetAt: secondary.resetAt } : {}),
      })
    }
    if (windows.length > 0) {
      out.push({ fetchedAt, windows })
    }
  }
}

/**
 * Extract historical Codex `rate_limits` points from up to 48 recent session JSONL files
 * using strictly bounded `fs.open()` chunk reads (last 128 KB; plus head 64 KB & mid 64 KB if >256 KB).
 */
export async function extractCodexRateLimitHistory(
  codexHome: string,
  options: { readonly maxFiles?: number } = {},
): Promise<readonly QuotaHistoryPoint[]> {
  const sessionsDir = path.join(codexHome, 'sessions')
  const files = await collectRecentJsonlFiles(
    sessionsDir,
    options.maxFiles ?? MAX_HISTORY_SCAN_FILES,
    MAX_HISTORY_AGE_MS,
  )
  const rawPoints: QuotaHistoryPoint[] = []
  for (const filePath of files) {
    try {
      const info = await stat(filePath)
      if (info.size <= 0) continue
      const ranges: Array<{ offset: number; length: number; dropFirst: boolean; dropLast: boolean }> = []
      if (info.size > HISTORY_SAMPLE_THRESHOLD_BYTES) {
        ranges.push({
          offset: 0,
          length: HISTORY_SAMPLE_BYTES,
          dropFirst: false,
          dropLast: true,
        })
        const midOffset = Math.max(0, Math.floor(info.size / 2) - Math.floor(HISTORY_SAMPLE_BYTES / 2))
        if (midOffset > HISTORY_SAMPLE_BYTES && midOffset + HISTORY_SAMPLE_BYTES < info.size - HISTORY_TAIL_BYTES) {
          ranges.push({
            offset: midOffset,
            length: HISTORY_SAMPLE_BYTES,
            dropFirst: true,
            dropLast: true,
          })
        }
      }
      const tailOffset = Math.max(0, info.size - HISTORY_TAIL_BYTES)
      ranges.push({
        offset: tailOffset,
        length: Math.min(info.size, HISTORY_TAIL_BYTES),
        dropFirst: tailOffset > 0,
        dropLast: false,
      })

      for (const range of ranges) {
        const chunk = await readBoundedFileChunk(filePath, range.offset, range.length)
        const lines = splitCompleteLines(chunk, range.dropFirst, range.dropLast)
        extractPointsFromLines(lines, rawPoints)
      }
    } catch {
      // Skip unreadable session files.
    }
  }
  return mergeQuotaHistoryPoints([], rawPoints)
}

/**
 * Parse OpenCode Go `/console/api/v2/usage/export?range=7d` CSV into daily history points.
 * Stores strictly numeric non-sensitive usage metrics (`cost_usd` in `balanceAmount`).
 */
export function parseOpenCodeUsageCsvHistory(csvText: string): readonly QuotaHistoryPoint[] {
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  if (lines.length < 2) return []
  const headers = lines[0]!.split(',').map(h => h.trim().replace(/^"|"$/g, '').toLowerCase())
  const dayIdx = headers.findIndex(h => h === 'day' || h === 'date')
  const costIdx = headers.findIndex(h => h === 'cost_usd' || h === 'cost' || h === 'total_cost')
  if (dayIdx < 0 || costIdx < 0) return []
  const points: QuotaHistoryPoint[] = []
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i]!.split(',').map(c => c.trim().replace(/^"|"$/g, ''))
    const rawDay = cols[dayIdx]
    const rawCost = cols[costIdx]
    if (!rawDay || rawCost === undefined) continue
    const fetchedAt = parseIsoTimestamp(rawDay)
    const cost = Number(rawCost)
    if (!fetchedAt || !Number.isFinite(cost)) continue
    points.push({
      fetchedAt,
      windows: [],
      balanceAmount: Math.round(cost * 10_000) / 10_000,
    })
  }
  return points.sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt))
}
