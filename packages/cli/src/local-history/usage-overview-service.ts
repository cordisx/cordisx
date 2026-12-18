import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { updateHomeConfigAtomic } from '../config/home-config.js'
import {
  normalizeUsageFilterList,
  type UsageOfficialPricingOverride,
  type UsageOverviewQuery,
  type UsageOverviewResponse,
  type UsagePlatformPricingRule,
  type UsagePricingApiResponse,
  type UsagePricingSettings,
} from '../usage-overview-contracts.js'
import { CodexSqliteUsageFallbackReader } from './codex-sqlite-usage-fallback.js'
import { LocalMultiRuntimeHistoryCatalog } from './multi-runtime-catalog.js'
import type { LocalIndexedSession, LocalTranscriptFormat } from './types.js'
import { aggregateUsageOverview, cutoffMsForRange } from './usage-overview-compute.js'
import { type UsageDiskCacheEntry, UsageOverviewDiskCache } from './usage-overview-disk-cache.js'
import {
  indexedSessionToScanMeta,
  MAX_USAGE_SCAN_FILE_BYTES,
  scanTranscriptUsageDetailed,
  type SessionUsageObservation,
  statTranscriptTarget,
  type TranscriptTargetStat,
} from './usage-overview-scanner.js'
import {
  GLOBAL_PLATFORM_PRICING_REGISTRY,
  HomeUsagePricingLoader,
  OFFICIAL_MODEL_PRICING_CATALOG,
  type PlatformPricingRegistry,
} from './usage-pricing.js'

export { aggregateUsageOverview } from './usage-overview-compute.js'

const HOUR_MS = 3_600_000
const DEFAULT_RESPONSE_TTL_MS = 15_000
const DEFAULT_MAX_SCAN_MS = 4_000
const DEFAULT_MAX_FILES = 50_000
const DEFAULT_MAX_CACHE_ENTRIES = 50_000
const BACKGROUND_FLUSH_INTERVAL = 100
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/iu

export interface UsageOverviewServiceOptions {
  readonly localHistory?: LocalMultiRuntimeHistoryCatalog
  readonly codexHome?: string
  readonly claudeHome?: string
  readonly antigravityHome?: string
  readonly aidenHome?: string
  readonly homeDir?: string
  /** Optional explicit persistent index cache file path (overrides default derived from `homeDir`). */
  readonly cachePath?: string
  readonly officialPricingOverrides?: readonly UsageOfficialPricingOverride[]
  readonly platformPricingRules?: readonly UsagePlatformPricingRule[]
  readonly pricingRegistry?: PlatformPricingRegistry
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly responseTtlMs?: number
  readonly maxScanMs?: number
  readonly maxFiles?: number
}

interface CandidateTarget {
  readonly canonicalKey: string
  readonly format: LocalTranscriptFormat
  readonly transcriptPath: string
  readonly meta: ReturnType<typeof indexedSessionToScanMeta>
  readonly sortTimestampMs: number
}

function stripRolloutSuffix(filename: string): string {
  if (filename.toLowerCase().endsWith('.jsonl.zst')) return filename.slice(0, -'.jsonl.zst'.length)
  if (filename.toLowerCase().endsWith('.jsonl')) return filename.slice(0, -'.jsonl'.length)
  return filename
}

function isRolloutFilename(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.jsonl') || lower.endsWith('.jsonl.zst')
}

async function walkJsonlFiles(dir: string, limit: number, maxDepth = 4): Promise<string[]> {
  if (maxDepth < 0 || limit <= 0 || !existsSync(dir)) return []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }

  // Deduplicate coexisting `.jsonl` and `.jsonl.zst` in the same directory — always prefer `.jsonl`.
  const plainBasenames = new Set<string>()
  for (const entry of entries) {
    if (!entry.isSymbolicLink() && entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
      plainBasenames.add(entry.name.toLowerCase())
    }
  }

  const results: string[] = []
  for (const entry of entries) {
    if (results.length >= limit) break
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = await walkJsonlFiles(full, limit - results.length, maxDepth - 1)
      results.push(...nested)
    } else if (entry.isFile() && isRolloutFilename(entry.name)) {
      const lower = entry.name.toLowerCase()
      if (lower.endsWith('.jsonl.zst') && plainBasenames.has(lower.slice(0, -'.zst'.length))) {
        continue
      }
      results.push(full)
    }
  }
  return results
}

function resolveDefaultHomes(options: UsageOverviewServiceOptions): {
  readonly codexHome?: string
  readonly claudeHome?: string
  readonly antigravityHome?: string
  readonly aidenHome?: string
  readonly isolatedExplicitHomes: boolean
} {
  const isolatedExplicitHomes = options.env === undefined
    && (options.codexHome !== undefined || options.claudeHome !== undefined
      || options.antigravityHome !== undefined || options.aidenHome !== undefined)
  if (isolatedExplicitHomes) {
    return {
      ...(options.codexHome ? { codexHome: options.codexHome } : {}),
      ...(options.claudeHome ? { claudeHome: options.claudeHome } : {}),
      ...(options.antigravityHome ? { antigravityHome: options.antigravityHome } : {}),
      ...(options.aidenHome ? { aidenHome: options.aidenHome } : {}),
      isolatedExplicitHomes: true,
    }
  }
  const env = options.env ?? process.env
  const userHome = env.HOME || env.USERPROFILE || os.homedir()
  const codexHome = options.codexHome ?? env.CODEX_HOME ?? path.join(userHome, '.codex')
  const isDefaultCodex = path.resolve(codexHome) === path.resolve(userHome, '.codex')
  const claudeHome = options.claudeHome
    ?? env.CLAUDE_CONFIG_DIR
    ?? (isDefaultCodex ? path.join(userHome, '.claude') : undefined)
  const antigravityHome = options.antigravityHome
    ?? env.ANTIGRAVITY_APP_DATA_DIR
    ?? (isDefaultCodex ? path.join(userHome, '.gemini', 'antigravity') : undefined)
  const aidenHome = options.aidenHome
    ?? env.AIDEN_HOME
    ?? (isDefaultCodex ? path.join(userHome, '.aiden') : undefined)
  return {
    ...(codexHome ? { codexHome } : {}),
    ...(claudeHome ? { claudeHome } : {}),
    ...(antigravityHome ? { antigravityHome } : {}),
    ...(aidenHome ? { aidenHome } : {}),
    isolatedExplicitHomes: false,
  }
}

function resolveDiskCachePath(
  options: UsageOverviewServiceOptions,
  isolatedExplicitHomes: boolean,
): string | undefined {
  if (options.cachePath) return options.cachePath
  if (options.homeDir) {
    return path.join(options.homeDir, 'cache', 'usage-overview-index-v1.json')
  }
  if (options.env?.CORDISX_HOME) {
    return path.join(options.env.CORDISX_HOME, 'cache', 'usage-overview-index-v1.json')
  }
  if (isolatedExplicitHomes) {
    // Keep isolated test instances strictly in-memory so they NEVER touch real `~/.cordisx`.
    return undefined
  }
  const env = options.env ?? process.env
  const userHome = env.HOME || env.USERPROFILE || os.homedir()
  return path.join(userHome, '.cordisx', 'cache', 'usage-overview-index-v1.json')
}

function canResumeCodexIncrementally(
  format: LocalTranscriptFormat,
  fileInfo: TranscriptTargetStat,
  cached: UsageDiskCacheEntry | undefined,
): cached is UsageDiskCacheEntry & { readonly trackerState: NonNullable<UsageDiskCacheEntry['trackerState']> } {
  if (format !== 'codex-rollout' || fileInfo.compressed) return false
  if (!cached || !cached.trackerState) return false
  if (fileInfo.size <= cached.size) return false
  if (cached.byteOffset <= 0 || cached.byteOffset !== cached.size) return false
  if (cached.ino !== undefined && cached.ino > 0 && fileInfo.ino > 0 && cached.ino !== fileInfo.ino) {
    return false
  }
  return true
}

function yieldEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export class UsageOverviewService {
  private readonly ownedHistory?: LocalMultiRuntimeHistoryCatalog | undefined
  private readonly history: LocalMultiRuntimeHistoryCatalog
  private readonly codexHome: string | undefined
  private readonly homeDir: string | undefined
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly homePricingLoader: HomeUsagePricingLoader
  private readonly staticOfficialOverrides: readonly UsageOfficialPricingOverride[]
  private readonly staticPlatformRules: readonly UsagePlatformPricingRule[]
  private readonly pricingRegistry: PlatformPricingRegistry
  private readonly now: () => number
  private readonly responseTtlMs: number
  private readonly maxScanMs: number
  private readonly maxFiles: number

  private readonly diskCache: UsageOverviewDiskCache
  private readonly sqliteFallback: CodexSqliteUsageFallbackReader
  private readonly responseCache = new Map<
    string,
    { readonly expiresAt: number; readonly response: UsageOverviewResponse }
  >()
  private readonly inFlight = new Map<string, Promise<UsageOverviewResponse>>()
  private backgroundIndexTask: Promise<void> | undefined
  private closed = false

  constructor(options: UsageOverviewServiceOptions = {}) {
    this.now = options.now ?? Date.now
    this.responseTtlMs = options.responseTtlMs ?? DEFAULT_RESPONSE_TTL_MS
    this.maxScanMs = options.maxScanMs ?? DEFAULT_MAX_SCAN_MS
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
    const homes = resolveDefaultHomes(options)
    this.codexHome = homes.codexHome
    this.homeDir = options.homeDir
    this.env = options.env
    this.homePricingLoader = new HomeUsagePricingLoader(options.homeDir)
    this.staticOfficialOverrides = options.officialPricingOverrides ? [...options.officialPricingOverrides] : []
    this.staticPlatformRules = options.platformPricingRules ? [...options.platformPricingRules] : []
    this.pricingRegistry = options.pricingRegistry ?? GLOBAL_PLATFORM_PRICING_REGISTRY

    const cachePath = resolveDiskCachePath(options, homes.isolatedExplicitHomes)
    this.diskCache = new UsageOverviewDiskCache(cachePath, {
      maxEntries: Math.max(DEFAULT_MAX_CACHE_ENTRIES, this.maxFiles),
    })
    this.sqliteFallback = new CodexSqliteUsageFallbackReader(this.codexHome)

    if (options.localHistory) {
      this.history = options.localHistory
    } else {
      this.ownedHistory = new LocalMultiRuntimeHistoryCatalog({
        ...(homes.codexHome ? { codexHome: homes.codexHome } : {}),
        ...(homes.claudeHome ? { claudeHome: homes.claudeHome } : {}),
        ...(homes.antigravityHome ? { antigravityHome: homes.antigravityHome } : {}),
        ...(homes.aidenHome ? { aidenHome: homes.aidenHome } : {}),
        prewarm: false,
        now: this.now,
      })
      this.history = this.ownedHistory
    }
  }

  async getOverview(query: UsageOverviewQuery): Promise<UsageOverviewResponse> {
    const runtimeKey = [...normalizeUsageFilterList(query.runtime, query.runtimes)].sort().join('\u001f')
    const providerKey = [...normalizeUsageFilterList(query.providerId, query.providerIds)].sort().join('\u001f')
    const modelKey = [...normalizeUsageFilterList(query.model, query.models)].sort().join('\u001f')
    const cacheKey = `${query.range}|${runtimeKey}|${providerKey}|${modelKey}|${query.tzOffsetMinutes ?? 0}`
    const nowMs = this.now()
    if (!query.refresh) {
      const cached = this.responseCache.get(cacheKey)
      if (cached && cached.expiresAt > nowMs) {
        return cached.response
      }
    }
    const existingFlight = this.inFlight.get(cacheKey)
    if (existingFlight && !query.refresh) {
      return await existingFlight
    }

    const promise = this.computeOverview(query).finally(() => {
      if (this.inFlight.get(cacheKey) === promise) this.inFlight.delete(cacheKey)
    })
    this.inFlight.set(cacheKey, promise)
    const result = await promise
    if (!result.coverage.indexingInProgress) {
      this.responseCache.set(cacheKey, {
        expiresAt: this.now() + this.responseTtlMs,
        response: result,
      })
      if (this.responseCache.size > 64) {
        const oldestKey = this.responseCache.keys().next().value
        if (oldestKey !== undefined) this.responseCache.delete(oldestKey)
      }
    }
    return result
  }

  /** Resolves when any in-flight background indexing pass finishes (no-op if idle). */
  async waitForBackgroundIndexing(): Promise<void> {
    if (this.backgroundIndexTask) {
      await this.backgroundIndexTask
    }
  }

  private async collectCandidates(): Promise<{
    readonly targets: readonly CandidateTarget[]
    readonly runtimes: readonly string[]
  }> {
    const indexedSessions: readonly LocalIndexedSession[] = await this.history.listIndexedSessions()
    const targetsByPath = new Map<string, CandidateTarget>()
    const seenCodexIds = new Set<string>()
    const runtimeSet = new Set<string>()

    for (const session of indexedSessions) {
      runtimeSet.add(session.runtime)
      if (!session.transcriptPath || !session.transcriptFormat) continue
      const canonicalKey = `${
        session.runtime === 'claude-code' ? 'claude' : session.runtime
      }:${session.remoteSessionId}`
      if (session.runtime === 'codex') seenCodexIds.add(session.remoteSessionId)
      targetsByPath.set(session.transcriptPath, {
        canonicalKey,
        format: session.transcriptFormat,
        transcriptPath: session.transcriptPath,
        meta: indexedSessionToScanMeta(session),
        sortTimestampMs: session.sortTimestampMs,
      })
    }

    // Also include unindexed Codex rollouts (`.jsonl` and `.jsonl.zst`) in `sessions/` and
    // `archived_sessions/`, deduplicating against already-indexed sessions.
    if (this.codexHome && existsSync(this.codexHome)) {
      const extraFiles: string[] = []
      for (const subdir of ['sessions', 'archived_sessions']) {
        const root = path.join(this.codexHome, subdir)
        const found = await walkJsonlFiles(root, Math.max(0, this.maxFiles - targetsByPath.size))
        extraFiles.push(...found)
      }
      if (extraFiles.length > 0) runtimeSet.add('codex')
      for (const file of extraFiles) {
        if (targetsByPath.has(file)) continue
        const plainTwin = file.toLowerCase().endsWith('.zst') ? file.slice(0, -'.zst'.length) : undefined
        if (plainTwin && targetsByPath.has(plainTwin)) continue
        const uuidMatch = ROLLOUT_UUID_RE.exec(file)
        const sessionId = uuidMatch?.[1] ?? stripRolloutSuffix(path.basename(file))
        if (seenCodexIds.has(sessionId)) continue
        seenCodexIds.add(sessionId)
        const st = await stat(file).catch(() => undefined)
        if (!st || !st.isFile()) continue
        targetsByPath.set(file, {
          canonicalKey: `codex:${sessionId}`,
          format: 'codex-rollout',
          transcriptPath: file,
          meta: {
            sessionId,
            providerId: 'openai',
            modelId: 'gpt-5',
            cwd: '/',
            fallbackTimestampMs: st.mtimeMs,
          },
          sortTimestampMs: st.mtimeMs,
        })
      }
    }

    const targets = [...targetsByPath.values()].sort((a, b) => b.sortTimestampMs - a.sortTimestampMs)
    return { targets, runtimes: [...runtimeSet].sort() }
  }

  private async scanAndCacheTarget(
    target: CandidateTarget,
    fileInfo: TranscriptTargetStat,
    cached: UsageDiskCacheEntry | undefined,
  ): Promise<SessionUsageObservation | undefined> {
    const resume = canResumeCodexIncrementally(target.format, fileInfo, cached)
      ? {
        startOffset: cached.byteOffset,
        ...(cached.observation ? { baseObservation: cached.observation } : {}),
        resumeState: cached.trackerState,
      }
      : undefined

    const scanned = await scanTranscriptUsageDetailed(
      target.format,
      fileInfo.resolvedPath,
      target.meta,
      resume,
    )
    const cacheKey = `${target.format}:${fileInfo.resolvedPath}`
    this.diskCache.set(cacheKey, {
      sig: fileInfo.sig,
      size: fileInfo.size,
      mtimeMs: fileInfo.mtimeMs,
      ino: fileInfo.ino,
      byteOffset: scanned.byteOffset,
      ...(scanned.observation ? { observation: scanned.observation } : {}),
      ...(scanned.trackerState ? { trackerState: scanned.trackerState } : {}),
    })
    return scanned.observation
  }

  private startBackgroundIndexing(targets: readonly CandidateTarget[]): void {
    if (this.closed || this.backgroundIndexTask) return
    const snapshot = targets.slice(0, this.maxFiles)
    const task = (async () => {
      await yieldEventLoop()
      let scannedInBg = 0
      for (const target of snapshot) {
        if (this.closed) return
        const fileInfo = await statTranscriptTarget(target.format, target.transcriptPath)
        if (!fileInfo || fileInfo.size > MAX_USAGE_SCAN_FILE_BYTES) continue
        const cacheKey = `${target.format}:${fileInfo.resolvedPath}`
        const cached = this.diskCache.get(cacheKey)
        if (cached && cached.sig === fileInfo.sig) continue
        try {
          await this.scanAndCacheTarget(target, fileInfo, cached)
          scannedInBg += 1
          if (scannedInBg % BACKGROUND_FLUSH_INTERVAL === 0) {
            this.responseCache.clear()
            await this.diskCache.flush()
          }
        } catch {
          // Skip unreadable or corrupt file without aborting background indexing.
        }
        await yieldEventLoop()
      }
      if (!this.closed) {
        await this.diskCache.flush()
        this.responseCache.clear()
      }
    })().finally(() => {
      if (this.backgroundIndexTask === task) {
        this.backgroundIndexTask = undefined
      }
    })
    this.backgroundIndexTask = task
  }

  private async computeOverview(query: UsageOverviewQuery): Promise<UsageOverviewResponse> {
    await this.diskCache.ensureLoaded()
    const startMs = this.now()
    const deadline = startMs + this.maxScanMs
    const cutoffMs = cutoffMsForRange(query.range, startMs)
    const [{ targets, runtimes }, sqliteIndex] = await Promise.all([
      this.collectCandidates(),
      this.sqliteFallback.load(),
    ])

    const observations: SessionUsageObservation[] = []
    const observedCodexIds = new Set<string>()
    const emittedFallbackIds = new Set<string>()
    let scannedFiles = 0
    let skippedSources = 0
    let sqliteFallbackSources = 0
    let budgetExceeded = false
    const limit = Math.min(targets.length, this.maxFiles)
    if (targets.length > this.maxFiles) {
      skippedSources += targets.length - this.maxFiles
    }

    for (let index = 0; index < limit; index += 1) {
      const target = targets[index]!
      const fileInfo = await statTranscriptTarget(target.format, target.transcriptPath)
      if (!fileInfo) {
        if (target.format === 'codex-rollout') {
          const fallback = sqliteIndex.fallbacksById.get(target.meta.sessionId)
          if (
            fallback
            && !observedCodexIds.has(target.meta.sessionId)
            && !emittedFallbackIds.has(target.meta.sessionId)
          ) {
            emittedFallbackIds.add(target.meta.sessionId)
            if (cutoffMs === undefined || fallback.observation.updatedAtMs >= cutoffMs) {
              observations.push(fallback.observation)
              sqliteFallbackSources += 1
            }
          } else if (!sqliteIndex.allThreadIds.has(target.meta.sessionId)) {
            skippedSources += 1
          }
        } else {
          skippedSources += 1
        }
        continue
      }

      if (target.format === 'codex-rollout') {
        observedCodexIds.add(target.meta.sessionId)
      }
      if (fileInfo.size > MAX_USAGE_SCAN_FILE_BYTES) {
        skippedSources += 1
        continue
      }
      // Fast-skip untouched historical files older than the requested window (with 1h clock-skew margin).
      if (cutoffMs !== undefined && fileInfo.mtimeMs > 0 && fileInfo.mtimeMs < cutoffMs - HOUR_MS) {
        continue
      }

      const cacheKey = `${target.format}:${fileInfo.resolvedPath}`
      const cached = this.diskCache.get(cacheKey)
      let observation: SessionUsageObservation | undefined
      if (cached && cached.sig === fileInfo.sig) {
        observation = cached.observation
      } else {
        const overBudget = (scannedFiles > 0 && (this.now() > deadline || this.maxScanMs <= 0))
          || (this.backgroundIndexTask !== undefined && scannedFiles >= 1)
        if (overBudget) {
          budgetExceeded = true
          break
        }
        scannedFiles += 1
        try {
          observation = await this.scanAndCacheTarget(target, fileInfo, cached)
        } catch {
          skippedSources += 1
          continue
        }
      }

      if (observation) {
        observations.push(observation)
      }
    }

    // Include root SQLite threads that had no `rollout_path` at all (strictly deduped).
    if (!budgetExceeded) {
      for (const [sessionId, fallback] of sqliteIndex.fallbacksById) {
        if (fallback.rolloutPath) continue
        if (observedCodexIds.has(sessionId) || emittedFallbackIds.has(sessionId)) continue
        emittedFallbackIds.add(sessionId)
        if (cutoffMs === undefined || fallback.observation.updatedAtMs >= cutoffMs) {
          observations.push(fallback.observation)
          sqliteFallbackSources += 1
        }
      }
    }

    if (budgetExceeded) {
      this.startBackgroundIndexing(targets)
    }

    if (scannedFiles > 0) {
      await this.diskCache.flush()
    }

    const indexingInProgress = budgetExceeded || this.backgroundIndexTask !== undefined
    const loadedPricing = await this.homePricingLoader.load()
    const officialPricingOverrides: readonly UsageOfficialPricingOverride[] = [
      ...loadedPricing.officialOverrides,
      ...this.staticOfficialOverrides,
    ]
    const platformPricingRules: readonly UsagePlatformPricingRule[] = [
      ...this.pricingRegistry.rules(),
      ...loadedPricing.platformRules,
      ...this.staticPlatformRules,
    ]
    const finalRuntimes = sqliteFallbackSources > 0 && !runtimes.includes('codex')
      ? [...runtimes, 'codex'].sort()
      : runtimes

    return aggregateUsageOverview({
      observations,
      query,
      nowMs: this.now(),
      officialPricingOverrides,
      platformPricingRules,
      coverage: {
        observedSources: observations.length,
        scannedFiles,
        skippedSources,
        partial: budgetExceeded || skippedSources > 0 || indexingInProgress,
        indexingInProgress,
        ...(sqliteFallbackSources > 0 ? { sqliteFallbackSources } : {}),
        runtimes: finalRuntimes,
      },
    })
  }

  invalidateCache(): void {
    this.responseCache.clear()
    this.sqliteFallback.clear()
    this.homePricingLoader.invalidate()
  }

  async getPricingSnapshot(canEdit: boolean): Promise<UsagePricingApiResponse> {
    const loaded = await this.homePricingLoader.load()
    return {
      officialCatalog: OFFICIAL_MODEL_PRICING_CATALOG,
      officialOverrides: [...loaded.officialOverrides, ...this.staticOfficialOverrides],
      platformRules: [...loaded.platformRules, ...this.staticPlatformRules],
      canEdit: canEdit && this.homeDir !== undefined,
    }
  }

  async savePricingSettings(next: UsagePricingSettings): Promise<UsagePricingApiResponse> {
    if (!this.homeDir) {
      throw new Error('USAGE_PRICING_STORE_UNAVAILABLE')
    }
    const configEnv = { ...(this.env ?? process.env), CORDISX_HOME: this.homeDir }
    await updateHomeConfigAtomic(current => {
      const hasAny = next.officialOverrides.length > 0 || next.platformRules.length > 0
      if (!hasAny) {
        const rest = { ...current }
        delete (rest as { usagePricing?: unknown }).usagePricing
        return rest
      }
      return {
        ...current,
        usagePricing: {
          ...(next.officialOverrides.length > 0 ? { officialOverrides: next.officialOverrides } : {}),
          ...(next.platformRules.length > 0 ? { platformRules: next.platformRules } : {}),
        },
      }
    }, { env: configEnv })
    this.invalidateCache()
    return await this.getPricingSnapshot(true)
  }

  close(): void {
    this.closed = true
    this.diskCache.close()
    this.sqliteFallback.clear()
    this.responseCache.clear()
    this.inFlight.clear()
    this.ownedHistory?.close()
  }
}
