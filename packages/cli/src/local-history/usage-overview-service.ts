import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { updateHomeConfigAtomic } from '../config/home-config.js'
import {
  canonicalUsageModelName,
  formatUsageRuntimeLabel,
  normalizeUsageFilterList,
  type UsageOfficialPricingOverride,
  type UsageOverviewCoverage,
  type UsageOverviewDayBucket,
  type UsageOverviewModelRow,
  type UsageOverviewProjectRow,
  type UsageOverviewProviderRow,
  type UsageOverviewQuery,
  type UsageOverviewRange,
  type UsageOverviewResponse,
  type UsageOverviewSessionRow,
  type UsageOverviewSummary,
  type UsagePlatformPricingRule,
  type UsagePricingApiResponse,
  type UsagePricingSettings,
} from '../usage-overview-contracts.js'
import { LocalMultiRuntimeHistoryCatalog } from './multi-runtime-catalog.js'
import type { LocalIndexedSession, LocalTranscriptFormat } from './types.js'
import {
  indexedSessionToScanMeta,
  MAX_USAGE_SCAN_FILE_BYTES,
  scanTranscriptUsage,
  type SessionUsageBucket,
  type SessionUsageObservation,
  statTranscriptTarget,
} from './usage-overview-scanner.js'
import {
  CostEstimateAccumulator,
  GLOBAL_PLATFORM_PRICING_REGISTRY,
  HomeUsagePricingLoader,
  lookupOfficialModelPricing,
  OFFICIAL_MODEL_PRICING_CATALOG,
  type PlatformPricingRegistry,
  resolvePlatformModelPricing,
} from './usage-pricing.js'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const DEFAULT_RESPONSE_TTL_MS = 15_000
const DEFAULT_MAX_SCAN_MS = 4_000
const DEFAULT_MAX_FILES = 5_000
const DEFAULT_MAX_CACHE_ENTRIES = 5_000
const TOP_SESSIONS_LIMIT = 20
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu

export interface UsageOverviewServiceOptions {
  readonly localHistory?: LocalMultiRuntimeHistoryCatalog
  readonly codexHome?: string
  readonly claudeHome?: string
  readonly antigravityHome?: string
  readonly aidenHome?: string
  readonly homeDir?: string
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

function cutoffMsForRange(range: UsageOverviewRange, nowMs: number): number | undefined {
  if (range === '24h') return nowMs - DAY_MS
  if (range === '7d') return nowMs - 7 * DAY_MS
  if (range === '30d') return nowMs - 30 * DAY_MS
  return undefined
}

function shiftedDateKey(ms: number, tzOffsetMinutes: number): string {
  return new Date(ms - tzOffsetMinutes * 60_000).toISOString().slice(0, 10)
}

function buildDateSequence(startDate: string, endDate: string): string[] {
  const startMs = Date.parse(`${startDate}T00:00:00.000Z`)
  const endMs = Date.parse(`${endDate}T00:00:00.000Z`)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return []
  const days = Math.floor((endMs - startMs) / DAY_MS)
  if (days > 90) return []
  const dates: string[] = []
  for (let offset = 0; offset <= days; offset += 1) {
    dates.push(new Date(startMs + offset * DAY_MS).toISOString().slice(0, 10))
  }
  return dates
}

function bucketMatchesRange(bucket: SessionUsageBucket, cutoffMs: number | undefined): boolean {
  if (cutoffMs === undefined) return true
  return bucket.maxTimestampMs >= cutoffMs
}

function safeRate(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0
  return Math.min(1, numerator / denominator)
}

/**
 * Pure multi-dimensional usage aggregation over deduplicated session observations.
 * Guarantees `totalTokens === inputTokens + outputTokens` without double-counting
 * cached input or reasoning output subsets.
 */
export function aggregateUsageOverview(input: {
  readonly observations: readonly SessionUsageObservation[]
  readonly query: UsageOverviewQuery
  readonly coverage: UsageOverviewCoverage
  readonly nowMs: number
  readonly officialPricingOverrides?: readonly UsageOfficialPricingOverride[]
  readonly platformPricingRules?: readonly UsagePlatformPricingRule[]
}): UsageOverviewResponse {
  const { observations, query, coverage, nowMs, officialPricingOverrides = [], platformPricingRules = [] } = input
  const cutoffMs = cutoffMsForRange(query.range, nowMs)
  const tzOffsetMinutes = query.tzOffsetMinutes ?? 0
  const runtimeFilter = new Set(normalizeUsageFilterList(query.runtime, query.runtimes))
  const providerFilter = new Set(normalizeUsageFilterList(query.providerId, query.providerIds))
  const modelFilter = new Set(normalizeUsageFilterList(query.model, query.models))

  // Deduplicate observations by canonical key, preferring the entry with higher total tokens or newer timestamp.
  const dedupedByKey = new Map<string, SessionUsageObservation>()
  const totalTokensOf = (obs: SessionUsageObservation) =>
    obs.buckets.reduce((sum, b) => sum + b.inputTokens + b.outputTokens, 0)
  for (const obs of observations) {
    const existing = dedupedByKey.get(obs.canonicalKey)
    if (!existing) {
      dedupedByKey.set(obs.canonicalKey, obs)
    } else {
      const nextTokens = totalTokensOf(obs)
      const prevTokens = totalTokensOf(existing)
      if (nextTokens > prevTokens || (nextTokens === prevTokens && obs.updatedAtMs > existing.updatedAtMs)) {
        dedupedByKey.set(obs.canonicalKey, obs)
      }
    }
  }

  // Track available filters from the full time-range pool (before runtime/provider/model cross-filtering).
  const filterRuntimes = new Map<string, number>()
  const filterProviders = new Map<string, { readonly label: string; tokens: number }>()
  const filterModels = new Map<string, number>()

  let totalInput = 0
  let totalCached = 0
  let totalOutput = 0
  let totalReasoning = 0
  let totalTurns = 0
  let totalToolCalls = 0
  let sessionCount = 0
  const summaryOfficialCost = new CostEstimateAccumulator()
  const summaryPlatformCost = new CostEstimateAccumulator()

  interface DayAcc {
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    turns: number
    sessions: Set<string>
    officialCost: CostEstimateAccumulator
    platformCost: CostEstimateAccumulator
  }
  const byDayMap = new Map<string, DayAcc>()

  interface ModelAcc {
    providerIds: Set<string>
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    reasoningTokens: number
    turns: number
    sessions: Set<string>
    officialCost: CostEstimateAccumulator
    platformCost: CostEstimateAccumulator
  }
  const byModelMap = new Map<string, ModelAcc>()

  interface ProviderAcc {
    label: string
    runtime?: string
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    reasoningTokens: number
    turns: number
    sessions: Set<string>
    officialCost: CostEstimateAccumulator
    platformCost: CostEstimateAccumulator
  }
  const byProviderMap = new Map<string, ProviderAcc>()

  interface ProjectAcc {
    project: string
    cwd: string
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    turns: number
    sessions: Set<string>
    officialCost: CostEstimateAccumulator
    platformCost: CostEstimateAccumulator
  }
  const byProjectMap = new Map<string, ProjectAcc>()

  const sessionRows: UsageOverviewSessionRow[] = []

  for (const obs of dedupedByKey.values()) {
    const inRangeBuckets = obs.buckets.filter(b => bucketMatchesRange(b, cutoffMs))
    if (inRangeBuckets.length === 0) continue

    for (const b of inRangeBuckets) {
      const bTotal = b.inputTokens + b.outputTokens
      if (obs.runtime) {
        filterRuntimes.set(obs.runtime, (filterRuntimes.get(obs.runtime) ?? 0) + bTotal)
      }
      const existingProv = filterProviders.get(obs.providerId)
      if (existingProv) {
        existingProv.tokens += bTotal
      } else {
        filterProviders.set(obs.providerId, { label: obs.providerLabel, tokens: bTotal })
      }
      filterModels.set(b.model, (filterModels.get(b.model) ?? 0) + bTotal)
    }

    if (runtimeFilter.size > 0 && (!obs.runtime || !runtimeFilter.has(obs.runtime))) continue
    if (providerFilter.size > 0 && !providerFilter.has(obs.providerId)) continue
    const matchingBuckets = modelFilter.size > 0
      ? inRangeBuckets.filter(b => modelFilter.has(b.model))
      : inRangeBuckets
    if (matchingBuckets.length === 0) continue

    sessionCount += 1
    let sessInput = 0
    let sessCached = 0
    let sessOutput = 0
    let sessReasoning = 0
    let sessTurns = 0
    let sessTools = 0
    let sessMaxMs = 0
    const sessModelTokens = new Map<string, number>()
    const sessOfficialCost = new CostEstimateAccumulator()
    const sessPlatformCost = new CostEstimateAccumulator()

    let provAcc = byProviderMap.get(obs.providerId)
    if (!provAcc) {
      provAcc = {
        label: obs.providerLabel,
        ...(obs.runtime ? { runtime: obs.runtime } : {}),
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        turns: 0,
        sessions: new Set(),
        officialCost: new CostEstimateAccumulator(),
        platformCost: new CostEstimateAccumulator(),
      }
      byProviderMap.set(obs.providerId, provAcc)
    }

    const projectKey = obs.project
      ? `name:${obs.project.toLowerCase()}`
      : obs.cwd && obs.cwd !== '/'
      ? `cwd:${obs.cwd}`
      : 'unassigned'
    let projAcc = byProjectMap.get(projectKey)
    if (!projAcc) {
      projAcc = {
        project: obs.project,
        cwd: obs.cwd,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        turns: 0,
        sessions: new Set(),
        officialCost: new CostEstimateAccumulator(),
        platformCost: new CostEstimateAccumulator(),
      }
      byProjectMap.set(projectKey, projAcc)
    }

    for (const b of matchingBuckets) {
      const bTotal = b.inputTokens + b.outputTokens
      const officialRate = lookupOfficialModelPricing(b.model, officialPricingOverrides)
      const platformRate = resolvePlatformModelPricing(obs.providerId, b.model, platformPricingRules, officialRate)

      sessInput += b.inputTokens
      sessCached += b.cachedInputTokens
      sessOutput += b.outputTokens
      sessReasoning += b.reasoningTokens
      sessTurns += b.turns
      sessTools += b.toolCalls
      if (b.maxTimestampMs > sessMaxMs) sessMaxMs = b.maxTimestampMs
      sessModelTokens.set(b.model, (sessModelTokens.get(b.model) ?? 0) + bTotal)

      summaryOfficialCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, officialRate)
      summaryPlatformCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, platformRate)
      sessOfficialCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, officialRate)
      sessPlatformCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, platformRate)
      provAcc.officialCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, officialRate)
      provAcc.platformCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, platformRate)
      projAcc.officialCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, officialRate)
      projAcc.platformCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, platformRate)

      const bucketDate = shiftedDateKey(b.maxTimestampMs, tzOffsetMinutes)
      let day = byDayMap.get(bucketDate)
      if (!day) {
        day = {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          turns: 0,
          sessions: new Set(),
          officialCost: new CostEstimateAccumulator(),
          platformCost: new CostEstimateAccumulator(),
        }
        byDayMap.set(bucketDate, day)
      }
      day.inputTokens += b.inputTokens
      day.cachedInputTokens += b.cachedInputTokens
      day.outputTokens += b.outputTokens
      day.turns += b.turns
      day.sessions.add(obs.canonicalKey)
      day.officialCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, officialRate)
      day.platformCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, platformRate)

      let modelAcc = byModelMap.get(b.model)
      if (!modelAcc) {
        modelAcc = {
          providerIds: new Set(),
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          turns: 0,
          sessions: new Set(),
          officialCost: new CostEstimateAccumulator(),
          platformCost: new CostEstimateAccumulator(),
        }
        byModelMap.set(b.model, modelAcc)
      }
      modelAcc.providerIds.add(obs.providerId)
      modelAcc.inputTokens += b.inputTokens
      modelAcc.cachedInputTokens += b.cachedInputTokens
      modelAcc.outputTokens += b.outputTokens
      modelAcc.reasoningTokens += b.reasoningTokens
      modelAcc.turns += b.turns
      modelAcc.sessions.add(obs.canonicalKey)
      modelAcc.officialCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, officialRate)
      modelAcc.platformCost.add(b.inputTokens, b.cachedInputTokens, b.outputTokens, platformRate)
    }

    totalInput += sessInput
    totalCached += sessCached
    totalOutput += sessOutput
    totalReasoning += sessReasoning
    totalTurns += sessTurns
    totalToolCalls += sessTools

    provAcc.inputTokens += sessInput
    provAcc.cachedInputTokens += sessCached
    provAcc.outputTokens += sessOutput
    provAcc.reasoningTokens += sessReasoning
    provAcc.turns += sessTurns
    provAcc.sessions.add(obs.canonicalKey)

    projAcc.inputTokens += sessInput
    projAcc.cachedInputTokens += sessCached
    projAcc.outputTokens += sessOutput
    projAcc.turns += sessTurns
    projAcc.sessions.add(obs.canonicalKey)

    let dominantModel = obs.defaultModel
    let dominantTokens = -1
    for (const [m, toks] of sessModelTokens) {
      if (toks > dominantTokens) {
        dominantTokens = toks
        dominantModel = m
      }
    }

    sessionRows.push({
      sessionId: obs.sessionId,
      providerId: obs.providerId,
      providerLabel: obs.providerLabel,
      ...(obs.runtime ? { runtime: obs.runtime } : {}),
      title: obs.title,
      model: dominantModel,
      canonicalModel: canonicalUsageModelName(dominantModel).name,
      project: obs.project,
      cwd: obs.cwd,
      totalTokens: sessInput + sessOutput,
      inputTokens: sessInput,
      cachedInputTokens: sessCached,
      outputTokens: sessOutput,
      reasoningTokens: sessReasoning,
      turns: sessTurns,
      toolCalls: sessTools,
      updatedAt: new Date(sessMaxMs || obs.updatedAtMs).toISOString(),
      officialCost: sessOfficialCost.finalize(),
      platformCost: sessPlatformCost.finalize(),
    })
  }

  const totalTokens = totalInput + totalOutput
  const summary: UsageOverviewSummary = {
    totalTokens,
    inputTokens: totalInput,
    cachedInputTokens: totalCached,
    outputTokens: totalOutput,
    reasoningTokens: totalReasoning,
    cacheHitRate: safeRate(totalCached, totalInput),
    sessionCount,
    turnCount: totalTurns,
    toolCallCount: totalToolCalls,
    avgTokensPerTurn: totalTurns > 0 ? Math.round(totalTokens / totalTurns) : 0,
    officialCost: summaryOfficialCost.finalize(),
    platformCost: summaryPlatformCost.finalize(),
  }

  // Build chronological day buckets (filled continuously for bounded windows).
  const observedDates = [...byDayMap.keys()].sort()
  let orderedDates: string[]
  if (cutoffMs !== undefined) {
    const startDate = shiftedDateKey(cutoffMs, tzOffsetMinutes)
    const endDate = shiftedDateKey(nowMs, tzOffsetMinutes)
    const seq = buildDateSequence(startDate, endDate)
    const union = new Set([...seq, ...observedDates])
    orderedDates = [...union].sort()
  } else if (observedDates.length >= 2) {
    const seq = buildDateSequence(observedDates[0]!, observedDates.at(-1)!)
    orderedDates = seq.length > 0 ? seq : observedDates
  } else {
    orderedDates = observedDates
  }

  const byDay: UsageOverviewDayBucket[] = orderedDates.map(date => {
    const acc = byDayMap.get(date)
    if (!acc) {
      return {
        date,
        totalTokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        turns: 0,
        sessions: 0,
        officialCost: null,
        platformCost: null,
      }
    }
    return {
      date,
      totalTokens: acc.inputTokens + acc.outputTokens,
      inputTokens: acc.inputTokens,
      cachedInputTokens: acc.cachedInputTokens,
      outputTokens: acc.outputTokens,
      turns: acc.turns,
      sessions: acc.sessions.size,
      officialCost: acc.officialCost.finalize(),
      platformCost: acc.platformCost.finalize(),
    }
  })

  const byModel: UsageOverviewModelRow[] = [...byModelMap.entries()]
    .map(([model, acc]) => {
      const rowTotal = acc.inputTokens + acc.outputTokens
      return {
        model,
        canonicalModel: canonicalUsageModelName(model).name,
        providerIds: [...acc.providerIds].sort(),
        totalTokens: rowTotal,
        inputTokens: acc.inputTokens,
        cachedInputTokens: acc.cachedInputTokens,
        outputTokens: acc.outputTokens,
        reasoningTokens: acc.reasoningTokens,
        cacheHitRate: safeRate(acc.cachedInputTokens, acc.inputTokens),
        turns: acc.turns,
        sessions: acc.sessions.size,
        share: safeRate(rowTotal, totalTokens),
        officialCost: acc.officialCost.finalize(),
        platformCost: acc.platformCost.finalize(),
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.model.localeCompare(b.model))

  const byProvider: UsageOverviewProviderRow[] = [...byProviderMap.entries()]
    .map(([providerId, acc]) => {
      const rowTotal = acc.inputTokens + acc.outputTokens
      return {
        providerId,
        label: acc.label,
        ...(acc.runtime ? { runtime: acc.runtime } : {}),
        totalTokens: rowTotal,
        inputTokens: acc.inputTokens,
        cachedInputTokens: acc.cachedInputTokens,
        outputTokens: acc.outputTokens,
        reasoningTokens: acc.reasoningTokens,
        cacheHitRate: safeRate(acc.cachedInputTokens, acc.inputTokens),
        turns: acc.turns,
        sessions: acc.sessions.size,
        share: safeRate(rowTotal, totalTokens),
        officialCost: acc.officialCost.finalize(),
        platformCost: acc.platformCost.finalize(),
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.providerId.localeCompare(b.providerId))

  const byProject: UsageOverviewProjectRow[] = [...byProjectMap.entries()]
    .map(([, acc]) => {
      const rowTotal = acc.inputTokens + acc.outputTokens
      return {
        project: acc.project,
        cwd: acc.cwd,
        totalTokens: rowTotal,
        inputTokens: acc.inputTokens,
        cachedInputTokens: acc.cachedInputTokens,
        outputTokens: acc.outputTokens,
        cacheHitRate: safeRate(acc.cachedInputTokens, acc.inputTokens),
        turns: acc.turns,
        sessions: acc.sessions.size,
        share: safeRate(rowTotal, totalTokens),
        officialCost: acc.officialCost.finalize(),
        platformCost: acc.platformCost.finalize(),
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.project.localeCompare(b.project))

  const topSessions = sessionRows
    .sort((a, b) => b.totalTokens - a.totalTokens || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, TOP_SESSIONS_LIMIT)

  const availableRuntimes = [...filterRuntimes.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id]) => ({ id, label: formatUsageRuntimeLabel(id) }))

  const providers = [...filterProviders.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]))
    .map(([id, info]) => ({ id, label: info.label }))

  const models = [...filterModels.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([m]) => m)

  return {
    range: query.range,
    generatedAt: new Date(nowMs).toISOString(),
    coverage,
    summary,
    byDay,
    byModel,
    byProvider,
    byProject,
    topSessions,
    availableFilters: {
      providers,
      models,
      ...(availableRuntimes.length > 0 ? { runtimes: availableRuntimes } : {}),
    },
  }
}

async function walkJsonlFiles(dir: string, limit: number, maxDepth = 4): Promise<string[]> {
  if (maxDepth < 0 || limit <= 0 || !existsSync(dir)) return []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const results: string[] = []
  for (const entry of entries) {
    if (results.length >= limit) break
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = await walkJsonlFiles(full, limit - results.length, maxDepth - 1)
      results.push(...nested)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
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
  }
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

  private readonly fileCache = new Map<
    string,
    { readonly sig: string; readonly observation: SessionUsageObservation | undefined }
  >()
  private readonly responseCache = new Map<
    string,
    { readonly expiresAt: number; readonly response: UsageOverviewResponse }
  >()
  private readonly inFlight = new Map<string, Promise<UsageOverviewResponse>>()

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

    if (options.localHistory) {
      this.history = options.localHistory
    } else {
      this.ownedHistory = new LocalMultiRuntimeHistoryCatalog({
        ...homes,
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
    this.responseCache.set(cacheKey, {
      expiresAt: this.now() + this.responseTtlMs,
      response: result,
    })
    if (this.responseCache.size > 64) {
      const oldestKey = this.responseCache.keys().next().value
      if (oldestKey !== undefined) this.responseCache.delete(oldestKey)
    }
    return result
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

    // Also include unindexed Codex rollouts in `sessions/` and `archived_sessions/`,
    // deduplicating against already-indexed sessions so archive copies are never double-counted.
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
        const uuidMatch = ROLLOUT_UUID_RE.exec(file)
        const sessionId = uuidMatch?.[1] ?? path.basename(file, '.jsonl')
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

  private async computeOverview(query: UsageOverviewQuery): Promise<UsageOverviewResponse> {
    const startMs = this.now()
    const deadline = startMs + this.maxScanMs
    const cutoffMs = cutoffMsForRange(query.range, startMs)
    const { targets, runtimes } = await this.collectCandidates()

    const observations: SessionUsageObservation[] = []
    let scannedFiles = 0
    let skippedSources = 0
    let budgetExceeded = false

    for (let index = 0; index < targets.length; index += 1) {
      if (index >= this.maxFiles || (index > 0 && this.now() > deadline)) {
        skippedSources += targets.length - index
        budgetExceeded = true
        break
      }
      const target = targets[index]!
      const fileInfo = await statTranscriptTarget(target.format, target.transcriptPath)
      if (!fileInfo) {
        skippedSources += 1
        continue
      }
      if (fileInfo.size > MAX_USAGE_SCAN_FILE_BYTES) {
        skippedSources += 1
        continue
      }
      // Fast-skip untouched historical files older than the requested window (with 1h clock-skew margin).
      if (cutoffMs !== undefined && fileInfo.mtimeMs > 0 && fileInfo.mtimeMs < cutoffMs - HOUR_MS) {
        continue
      }

      const cacheKey = `${target.format}:${target.transcriptPath}`
      const cached = this.fileCache.get(cacheKey)
      let observation: SessionUsageObservation | undefined
      if (cached && cached.sig === fileInfo.sig) {
        observation = cached.observation
      } else {
        scannedFiles += 1
        try {
          observation = await scanTranscriptUsage(target.format, target.transcriptPath, target.meta)
          this.fileCache.set(cacheKey, { sig: fileInfo.sig, observation })
          if (this.fileCache.size > DEFAULT_MAX_CACHE_ENTRIES) {
            const oldestKey = this.fileCache.keys().next().value
            if (oldestKey !== undefined) this.fileCache.delete(oldestKey)
          }
        } catch {
          skippedSources += 1
          continue
        }
      }

      if (observation) {
        observations.push(observation)
      }
    }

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
        partial: true || budgetExceeded || skippedSources > 0,
        runtimes,
      },
    })
  }

  invalidateCache(): void {
    this.responseCache.clear()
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
    this.fileCache.clear()
    this.responseCache.clear()
    this.inFlight.clear()
    this.ownedHistory?.close()
  }
}
