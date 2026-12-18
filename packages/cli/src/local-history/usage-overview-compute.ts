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
} from '../usage-overview-contracts.js'
import type { SessionUsageBucket, SessionUsageObservation } from './usage-overview-scanner.js'
import { CostEstimateAccumulator, lookupOfficialModelPricing, resolvePlatformModelPricing } from './usage-pricing.js'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const TOP_SESSIONS_LIMIT = 20

export function cutoffMsForRange(range: UsageOverviewRange, nowMs: number): number | undefined {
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
 * cached input or reasoning output subsets, and always prefers exact rollout
 * observations over SQLite index fallbacks for the same `canonicalKey`.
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

  // Deduplicate observations by canonical key: exact rollout observations ALWAYS win over SQLite fallbacks;
  // among equal source kinds, prefer the entry with higher total tokens or newer timestamp.
  const dedupedByKey = new Map<string, SessionUsageObservation>()
  const totalTokensOf = (obs: SessionUsageObservation) =>
    obs.buckets.reduce((sum, b) => sum + b.inputTokens + b.outputTokens, 0)
  for (const obs of observations) {
    const existing = dedupedByKey.get(obs.canonicalKey)
    if (!existing) {
      dedupedByKey.set(obs.canonicalKey, obs)
      continue
    }
    const existingIsFallback = existing.sourceKind === 'sqlite-fallback'
    const nextIsFallback = obs.sourceKind === 'sqlite-fallback'
    if (existingIsFallback && !nextIsFallback) {
      dedupedByKey.set(obs.canonicalKey, obs)
      continue
    }
    if (!existingIsFallback && nextIsFallback) {
      continue
    }
    const nextTokens = totalTokensOf(obs)
    const prevTokens = totalTokensOf(existing)
    if (nextTokens > prevTokens || (nextTokens === prevTokens && obs.updatedAtMs > existing.updatedAtMs)) {
      dedupedByKey.set(obs.canonicalKey, obs)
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
