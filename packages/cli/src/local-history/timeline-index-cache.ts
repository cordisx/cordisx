import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveHomeConfigPath } from '../config/home-config.js'
import type { CordisXSessionTimelineIndex } from '../platform-contracts.js'
import type { CodexLastUserRecord } from './transcript-codex-user-images.js'
import { asObj } from './transcript-parser-common.js'
import type { LocalTranscriptFormat } from './types.js'

export const MAX_TIMELINE_INDEX_CACHE_SIZE = 64
export const TIMELINE_INDEX_DISK_CACHE_VERSION = 2

export interface WorkingIndexTurn {
  id: string
  startOffset: number
  messageId?: string
  preview: string
  fallbackPreview: string
  timestamp?: string
  hasContent: boolean
  activeContextTokens?: number
  contextWindow?: number
  isCompaction?: boolean
  compactionCount: number
  pendingCompaction: boolean
  seenCompactionIds?: Set<string>
  lastUserRecord?: CodexLastUserRecord | undefined
}

export interface CodexWorkingState {
  turns: WorkingIndexTurn[]
  turnsById: Map<string, WorkingIndexTurn>
  currentTurn?: WorkingIndexTurn
  droppedPrefixCount: number
}

export interface PersistedTrailingTurn {
  readonly id: string
  readonly startOffset: number
  readonly timestamp?: string
  readonly activeContextTokens?: number
  readonly contextWindow?: number
}

export interface PersistedTimelineIndex {
  readonly version: typeof TIMELINE_INDEX_DISK_CACHE_VERSION
  readonly format: LocalTranscriptFormat
  readonly filePath: string
  readonly dev: number
  readonly ino: number
  readonly mtimeMs: number
  readonly fileSize: number
  readonly scannedBytes: number
  readonly index: CordisXSessionTimelineIndex
  readonly trailingTurn?: PersistedTrailingTurn
}

export interface TimelineIndexCacheEntry {
  readonly format: LocalTranscriptFormat
  readonly filePath: string
  readonly dev: number
  readonly ino: number
  mtimeMs: number
  readonly fileSize: number
  readonly scannedBytes: number
  codexState?: CodexWorkingState
  readonly index: CordisXSessionTimelineIndex
}

export interface TimelineIndexCacheStats {
  readonly memoryHits: number
  readonly diskHits: number
  readonly incrementalScans: number
  readonly fullScans: number
  readonly lastStartOffset: number
  readonly lastBytesScanned: number
}

const timelineIndexCache = new Map<string, TimelineIndexCacheEntry>()

let cacheStats = {
  memoryHits: 0,
  diskHits: 0,
  incrementalScans: 0,
  fullScans: 0,
  lastStartOffset: 0,
  lastBytesScanned: 0,
}

export function readTimelineIndexMemoryCache(cacheKey: string): TimelineIndexCacheEntry | undefined {
  const hit = timelineIndexCache.get(cacheKey)
  if (!hit) return undefined
  timelineIndexCache.delete(cacheKey)
  timelineIndexCache.set(cacheKey, hit)
  return hit
}

export function writeTimelineIndexMemoryCache(cacheKey: string, value: TimelineIndexCacheEntry): void {
  timelineIndexCache.delete(cacheKey)
  timelineIndexCache.set(cacheKey, value)
  while (timelineIndexCache.size > MAX_TIMELINE_INDEX_CACHE_SIZE) {
    const oldest = timelineIndexCache.keys().next().value
    if (oldest === undefined) break
    timelineIndexCache.delete(oldest)
  }
}

export function recordTimelineIndexCacheStat(
  kind: 'memory-hit' | 'disk-hit' | 'incremental-scan' | 'full-scan',
  detail?: { readonly startOffset: number; readonly bytesScanned: number },
): void {
  if (kind === 'memory-hit') {
    cacheStats.memoryHits += 1
  } else if (kind === 'disk-hit') {
    cacheStats.diskHits += 1
  } else if (kind === 'incremental-scan') {
    cacheStats.incrementalScans += 1
  } else {
    cacheStats.fullScans += 1
  }
  if (detail) {
    cacheStats.lastStartOffset = detail.startOffset
    cacheStats.lastBytesScanned = detail.bytesScanned
  }
}

export function clearTimelineIndexCacheForTests(): void {
  timelineIndexCache.clear()
}

export function resetTimelineIndexCacheStatsForTests(): void {
  cacheStats = {
    memoryHits: 0,
    diskHits: 0,
    incrementalScans: 0,
    fullScans: 0,
    lastStartOffset: 0,
    lastBytesScanned: 0,
  }
}

export function getTimelineIndexCacheStatsForTests(): TimelineIndexCacheStats {
  return { ...cacheStats }
}

function resolveDiskCacheDir(): string | undefined {
  try {
    const configuredHome = process.env.CORDISX_HOME?.trim()
    if (!configuredHome && (process.env.VITEST || process.env.NODE_ENV === 'test')) {
      return undefined
    }
    return path.join(path.dirname(resolveHomeConfigPath()), 'cache', 'timeline-index')
  } catch {
    return undefined
  }
}

function diskCacheFilePath(dir: string, format: LocalTranscriptFormat, transcriptPath: string): string {
  const hash = createHash('sha256').update(`${format}\0${transcriptPath}`).digest('hex').slice(0, 32)
  return path.join(dir, `${hash}.json`)
}

function isValidPersistedEntry(
  value: unknown,
  format: LocalTranscriptFormat,
  transcriptPath: string,
): value is PersistedTimelineIndex {
  const obj = asObj(value)
  if (!obj) return false
  if (obj.version !== TIMELINE_INDEX_DISK_CACHE_VERSION || obj.format !== format || obj.filePath !== transcriptPath) {
    return false
  }
  if (
    typeof obj.dev !== 'number' || !Number.isFinite(obj.dev)
    || typeof obj.ino !== 'number' || !Number.isFinite(obj.ino)
    || typeof obj.mtimeMs !== 'number' || !Number.isFinite(obj.mtimeMs)
    || typeof obj.fileSize !== 'number' || !Number.isFinite(obj.fileSize) || obj.fileSize < 0
    || typeof obj.scannedBytes !== 'number' || !Number.isFinite(obj.scannedBytes) || obj.scannedBytes < 0
  ) {
    return false
  }
  const index = asObj(obj.index)
  if (!index || typeof index.totalTurns !== 'number' || !Number.isInteger(index.totalTurns) || index.totalTurns < 0) {
    return false
  }
  return Array.isArray(index.turns)
    && index.turns.every(item => {
      const entry = asObj(item)
      return entry !== undefined
        && typeof entry.index === 'number'
        && Number.isInteger(entry.index)
        && entry.index >= 1
        && typeof entry.preview === 'string'
    })
}

export async function readTimelineIndexDiskCache(
  format: LocalTranscriptFormat,
  transcriptPath: string,
): Promise<PersistedTimelineIndex | undefined> {
  const dir = resolveDiskCacheDir()
  if (!dir) return undefined
  try {
    const raw = await readFile(diskCacheFilePath(dir, format, transcriptPath), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isValidPersistedEntry(parsed, format, transcriptPath) ? parsed : undefined
  } catch {
    return undefined
  }
}

async function pruneDiskCache(dir: string): Promise<void> {
  try {
    const names = (await readdir(dir)).filter(name => name.endsWith('.json'))
    if (names.length <= MAX_TIMELINE_INDEX_CACHE_SIZE) return
    const entries: { readonly filePath: string; readonly mtimeMs: number }[] = []
    for (const name of names) {
      const filePath = path.join(dir, name)
      try {
        const s = await stat(filePath)
        entries.push({ filePath, mtimeMs: s.mtimeMs })
      } catch {
        // Ignore concurrent removals.
      }
    }
    if (entries.length <= MAX_TIMELINE_INDEX_CACHE_SIZE) return
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const removeCount = entries.length - MAX_TIMELINE_INDEX_CACHE_SIZE
    for (let i = 0; i < removeCount; i += 1) {
      await unlink(entries[i]!.filePath).catch(() => undefined)
    }
  } catch {
    // Best-effort pruning.
  }
}

export async function writeTimelineIndexDiskCache(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  entry: TimelineIndexCacheEntry,
): Promise<void> {
  const dir = resolveDiskCacheDir()
  if (!dir) return
  const cachePath = diskCacheFilePath(dir, format, transcriptPath)
  const tmpPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await mkdir(dir, { recursive: true })
    const lastTurn = entry.codexState?.turns.at(-1)
    const payload: PersistedTimelineIndex = {
      version: TIMELINE_INDEX_DISK_CACHE_VERSION,
      format,
      filePath: transcriptPath,
      dev: entry.dev,
      ino: entry.ino,
      mtimeMs: entry.mtimeMs,
      fileSize: entry.fileSize,
      scannedBytes: entry.scannedBytes,
      index: entry.index,
      ...(lastTurn && !lastTurn.hasContent
        ? {
          trailingTurn: {
            id: lastTurn.id,
            startOffset: lastTurn.startOffset,
            ...(lastTurn.timestamp ? { timestamp: lastTurn.timestamp } : {}),
            ...(lastTurn.activeContextTokens !== undefined
              ? { activeContextTokens: lastTurn.activeContextTokens }
              : {}),
            ...(lastTurn.contextWindow !== undefined ? { contextWindow: lastTurn.contextWindow } : {}),
          },
        }
        : {}),
    }
    await writeFile(tmpPath, JSON.stringify(payload), 'utf8')
    await rename(tmpPath, cachePath)
    await pruneDiskCache(dir)
  } catch {
    await unlink(tmpPath).catch(() => undefined)
  }
}

export function canResumeTimelineIndexIncrementally(
  format: LocalTranscriptFormat,
  transcriptPath: string,
  targetStat: Stats,
  prev: { readonly dev: number; readonly ino: number; readonly scannedBytes: number },
): boolean {
  return format === 'codex-rollout'
    && !transcriptPath.toLowerCase().endsWith('.zst')
    && prev.dev === targetStat.dev
    && prev.ino === targetStat.ino
    && targetStat.size >= prev.scannedBytes
}
