import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CodexRolloutIncrementalState, SessionUsageObservation } from './usage-overview-scanner.js'

const CACHE_SCHEMA_VERSION = 1
const DEFAULT_MAX_ENTRIES = 50_000
const DEFAULT_FLUSH_DEBOUNCE_MS = 500

export interface UsageDiskCacheEntry {
  readonly sig: string
  readonly size: number
  readonly mtimeMs: number
  readonly ino?: number
  readonly byteOffset: number
  readonly observation?: SessionUsageObservation
  readonly trackerState?: CodexRolloutIncrementalState
}

interface PersistedUsageIndexV1 {
  readonly version: number
  readonly entries: Record<string, UsageDiskCacheEntry>
}

function isValidEntry(raw: unknown): raw is UsageDiskCacheEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  return typeof obj.sig === 'string'
    && typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size >= 0
    && typeof obj.mtimeMs === 'number' && Number.isFinite(obj.mtimeMs) && obj.mtimeMs >= 0
    && typeof obj.byteOffset === 'number' && Number.isFinite(obj.byteOffset) && obj.byteOffset >= 0
}

/**
 * Persistent, crash-safe per-source usage index cache.
 * - Keyed by canonical source path (`<format>:<resolvedPath>`).
 * - Writes atomically via temp-file + rename with coalesced debouncing.
 * - Operates in-memory only when `cachePath` is `undefined` (isolated unit tests without `homeDir`).
 */
export class UsageOverviewDiskCache {
  private readonly entries = new Map<string, UsageDiskCacheEntry>()
  private readonly maxEntries: number
  private readonly flushDebounceMs: number
  private loaded = false
  private loadPromise: Promise<void> | undefined
  private dirty = false
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private flushChain: Promise<void> = Promise.resolve()
  private closed = false

  constructor(
    private readonly cachePath: string | undefined,
    options?: { readonly maxEntries?: number; readonly flushDebounceMs?: number },
  ) {
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.flushDebounceMs = options?.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (!this.cachePath) {
      this.loaded = true
      return
    }
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk().finally(() => {
        this.loaded = true
      })
    }
    await this.loadPromise
  }

  private async loadFromDisk(): Promise<void> {
    if (!this.cachePath) return
    try {
      const text = await readFile(this.cachePath, 'utf8')
      const parsed = JSON.parse(text) as Partial<PersistedUsageIndexV1>
      if (
        !parsed
        || typeof parsed !== 'object'
        || parsed.version !== CACHE_SCHEMA_VERSION
        || !parsed.entries
        || typeof parsed.entries !== 'object'
      ) {
        return
      }
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (!key || !isValidEntry(value)) continue
        if (!this.entries.has(key)) {
          this.entries.set(key, value)
        }
        if (this.entries.size >= this.maxEntries) break
      }
    } catch {
      // Missing or corrupted cache file -> rebuild cleanly without blocking scans.
    }
  }

  get(key: string): UsageDiskCacheEntry | undefined {
    const existing = this.entries.get(key)
    if (!existing) return undefined
    // Refresh insertion order for LRU eviction.
    this.entries.delete(key)
    this.entries.set(key, existing)
    return existing
  }

  set(key: string, entry: UsageDiskCacheEntry): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
    if (this.cachePath && !this.closed) {
      this.dirty = true
      this.scheduleFlush()
    }
  }

  get size(): number {
    return this.entries.size
  }

  get isDirty(): boolean {
    return this.dirty
  }

  scheduleFlush(): void {
    if (!this.cachePath || this.closed || !this.dirty) return
    if (this.flushTimer !== undefined) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flush()
    }, this.flushDebounceMs)
    this.flushTimer.unref?.()
  }

  async flush(): Promise<void> {
    if (!this.cachePath || this.closed || !this.dirty) return
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.flushChain = this.flushChain.then(() => this.writeSnapshotAtomic()).catch(() => undefined)
    await this.flushChain
  }

  private async writeSnapshotAtomic(): Promise<void> {
    if (!this.cachePath || !this.dirty) return
    this.dirty = false
    const snapshot: PersistedUsageIndexV1 = {
      version: CACHE_SCHEMA_VERSION,
      entries: Object.fromEntries(this.entries),
    }
    const dir = path.dirname(this.cachePath)
    const tmpPath = `${this.cachePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(tmpPath, JSON.stringify(snapshot), 'utf8')
      await rename(tmpPath, this.cachePath)
    } catch {
      await rm(tmpPath, { force: true }).catch(() => undefined)
    }
  }

  close(): void {
    this.closed = true
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.entries.clear()
  }
}
