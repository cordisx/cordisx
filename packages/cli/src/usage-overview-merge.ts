import {
  canonicalUsageModelName,
  formatUsageRuntimeLabel,
  mergeUsageCosts,
  type UsageCostEstimate,
  type UsageOverviewCoverage,
  type UsageOverviewDayBucket,
  type UsageOverviewFilterNode,
  type UsageOverviewFilterProvider,
  type UsageOverviewFilterRuntime,
  type UsageOverviewModelRow,
  type UsageOverviewNodeStatus,
  type UsageOverviewProjectRow,
  type UsageOverviewProviderRow,
  type UsageOverviewRange,
  type UsageOverviewResponse,
  type UsageOverviewSessionRow,
  type UsageOverviewSummary,
} from './usage-overview-contracts.js'

const TOP_SESSIONS_LIMIT = 20

export interface NodeUsageContribution {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly response: UsageOverviewResponse
}

function safeRate(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0
  return Math.min(1, numerator / denominator)
}

function projectBucketKey(project: string, cwd: string): string {
  if (project) return `name:${project.toLowerCase()}`
  if (cwd && cwd !== '/') return `cwd:${cwd}`
  return 'unassigned'
}

export function isValidUsageOverviewResponse(value: unknown): value is UsageOverviewResponse {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.range === 'string'
    && typeof candidate.generatedAt === 'string'
    && candidate.coverage !== null && typeof candidate.coverage === 'object'
    && candidate.summary !== null && typeof candidate.summary === 'object'
    && Array.isArray(candidate.byDay)
    && Array.isArray(candidate.byModel)
    && Array.isArray(candidate.byProvider)
    && Array.isArray(candidate.byProject)
    && Array.isArray(candidate.topSessions)
    && candidate.availableFilters !== null && typeof candidate.availableFilters === 'object'
}

/**
 * Pure merge of daily usage buckets across multiple nodes (e.g. for progressive
 * 365-day activity calendar hydration) without double-counting or corrupting costs.
 */
export function mergeUsageDayBuckets(
  bucketLists: readonly (readonly UsageOverviewDayBucket[])[],
): UsageOverviewDayBucket[] {
  interface DayAcc {
    totalTokens: number
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    turns: number
    sessions: number
    officialItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
    platformItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
  }
  const byDayMap = new Map<string, DayAcc>()
  for (const list of bucketLists) {
    for (const day of list) {
      let acc = byDayMap.get(day.date)
      if (!acc) {
        acc = {
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          turns: 0,
          sessions: 0,
          officialItems: [],
          platformItems: [],
        }
        byDayMap.set(day.date, acc)
      }
      acc.totalTokens += day.totalTokens
      acc.inputTokens += day.inputTokens
      acc.cachedInputTokens += day.cachedInputTokens
      acc.outputTokens += day.outputTokens
      acc.turns += day.turns
      acc.sessions += day.sessions
      if (day.totalTokens > 0 || day.officialCost) {
        acc.officialItems.push({ estimate: day.officialCost, totalTokens: day.totalTokens })
      }
      if (day.totalTokens > 0 || day.platformCost) {
        acc.platformItems.push({ estimate: day.platformCost, totalTokens: day.totalTokens })
      }
    }
  }
  return [...byDayMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, acc]) => ({
      date,
      totalTokens: acc.totalTokens,
      inputTokens: acc.inputTokens,
      cachedInputTokens: acc.cachedInputTokens,
      outputTokens: acc.outputTokens,
      turns: acc.turns,
      sessions: acc.sessions,
      officialCost: mergeUsageCosts(acc.officialItems),
      platformCost: mergeUsageCosts(acc.platformItems),
    }))
}

/**
 * Pure multi-node merge for `UsageOverviewResponse` payloads gathered from the local node
 * and any reachable Mesh peers. Re-aggregates summaries, daily buckets, model/provider/project
 * breakdowns, top sessions (tagged with originating node), available filter unions, and partial status.
 */
export function mergeUsageOverviewResponses(input: {
  readonly range: UsageOverviewRange
  readonly contributions: readonly NodeUsageContribution[]
  readonly allNodes: readonly UsageOverviewFilterNode[]
  readonly nodeStatuses: readonly UsageOverviewNodeStatus[]
  readonly nowIso?: string
}): UsageOverviewResponse {
  const { range, contributions, allNodes, nodeStatuses } = input

  let latestGeneratedAt = input.nowIso ?? new Date().toISOString()
  let observedSources = 0
  let scannedFiles = 0
  let skippedSources = 0
  let sqliteFallbackSources = 0
  let anyIndexingInProgress = false
  const hasFailedNode = nodeStatuses.some(entry => entry.status !== 'ok')
  let anyPartial = hasFailedNode
  const runtimeSet = new Set<string>()

  let totalInput = 0
  let totalCached = 0
  let totalOutput = 0
  let totalReasoning = 0
  let totalTokens = 0
  let sessionCount = 0
  let turnCount = 0
  let toolCallCount = 0
  const summaryOfficialItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[] = []
  const summaryPlatformItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[] = []

  interface ModelAcc {
    canonicalModel: string
    providerIds: Set<string>
    totalTokens: number
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    reasoningTokens: number
    turns: number
    sessions: number
    officialItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
    platformItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
  }
  const byModelMap = new Map<string, ModelAcc>()

  interface ProviderAcc {
    label: string
    runtime?: string
    totalTokens: number
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    reasoningTokens: number
    turns: number
    sessions: number
    officialItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
    platformItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
  }
  const byProviderMap = new Map<string, ProviderAcc>()

  interface ProjectAcc {
    project: string
    cwd: string
    totalTokens: number
    inputTokens: number
    cachedInputTokens: number
    outputTokens: number
    turns: number
    sessions: number
    officialItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
    platformItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[]
  }
  const byProjectMap = new Map<string, ProjectAcc>()

  const allSessions: UsageOverviewSessionRow[] = []
  const filterProviders = new Map<string, string>()
  const filterModels = new Set<string>()
  const filterRuntimes = new Map<string, string>()
  const runtimeTokens = new Map<string, number>()

  for (const contrib of contributions) {
    const res = contrib.response
    if (res.generatedAt && res.generatedAt > latestGeneratedAt) {
      latestGeneratedAt = res.generatedAt
    }
    observedSources += res.coverage.observedSources
    scannedFiles += res.coverage.scannedFiles
    skippedSources += res.coverage.skippedSources
    sqliteFallbackSources += res.coverage.sqliteFallbackSources ?? 0
    if (res.coverage.indexingInProgress) anyIndexingInProgress = true
    if (res.coverage.partial) anyPartial = true
    for (const rt of res.coverage.runtimes) runtimeSet.add(rt)

    totalTokens += res.summary.totalTokens
    totalInput += res.summary.inputTokens
    totalCached += res.summary.cachedInputTokens
    totalOutput += res.summary.outputTokens
    totalReasoning += res.summary.reasoningTokens
    sessionCount += res.summary.sessionCount
    turnCount += res.summary.turnCount
    toolCallCount += res.summary.toolCallCount
    if (res.summary.totalTokens > 0 || res.summary.officialCost) {
      summaryOfficialItems.push({ estimate: res.summary.officialCost, totalTokens: res.summary.totalTokens })
    }
    if (res.summary.totalTokens > 0 || res.summary.platformCost) {
      summaryPlatformItems.push({ estimate: res.summary.platformCost, totalTokens: res.summary.totalTokens })
    }

    for (const row of res.byModel) {
      let acc = byModelMap.get(row.model)
      if (!acc) {
        acc = {
          canonicalModel: row.canonicalModel || canonicalUsageModelName(row.model).name,
          providerIds: new Set(),
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          turns: 0,
          sessions: 0,
          officialItems: [],
          platformItems: [],
        }
        byModelMap.set(row.model, acc)
      }
      for (const pid of row.providerIds) acc.providerIds.add(pid)
      acc.totalTokens += row.totalTokens
      acc.inputTokens += row.inputTokens
      acc.cachedInputTokens += row.cachedInputTokens
      acc.outputTokens += row.outputTokens
      acc.reasoningTokens += row.reasoningTokens
      acc.turns += row.turns
      acc.sessions += row.sessions
      if (row.totalTokens > 0 || row.officialCost) {
        acc.officialItems.push({ estimate: row.officialCost, totalTokens: row.totalTokens })
      }
      if (row.totalTokens > 0 || row.platformCost) {
        acc.platformItems.push({ estimate: row.platformCost, totalTokens: row.totalTokens })
      }
    }

    for (const row of res.byProvider) {
      let acc = byProviderMap.get(row.providerId)
      if (!acc) {
        acc = {
          label: row.label,
          ...(row.runtime ? { runtime: row.runtime } : {}),
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          turns: 0,
          sessions: 0,
          officialItems: [],
          platformItems: [],
        }
        byProviderMap.set(row.providerId, acc)
      } else if (!acc.runtime && row.runtime) {
        acc.runtime = row.runtime
      }
      acc.totalTokens += row.totalTokens
      acc.inputTokens += row.inputTokens
      acc.cachedInputTokens += row.cachedInputTokens
      acc.outputTokens += row.outputTokens
      acc.reasoningTokens += row.reasoningTokens
      acc.turns += row.turns
      acc.sessions += row.sessions
      if (row.totalTokens > 0 || row.officialCost) {
        acc.officialItems.push({ estimate: row.officialCost, totalTokens: row.totalTokens })
      }
      if (row.totalTokens > 0 || row.platformCost) {
        acc.platformItems.push({ estimate: row.platformCost, totalTokens: row.totalTokens })
      }
    }

    for (const row of res.byProject) {
      const key = projectBucketKey(row.project, row.cwd)
      let acc = byProjectMap.get(key)
      if (!acc) {
        acc = {
          project: row.project,
          cwd: row.cwd,
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          turns: 0,
          sessions: 0,
          officialItems: [],
          platformItems: [],
        }
        byProjectMap.set(key, acc)
      }
      acc.totalTokens += row.totalTokens
      acc.inputTokens += row.inputTokens
      acc.cachedInputTokens += row.cachedInputTokens
      acc.outputTokens += row.outputTokens
      acc.turns += row.turns
      acc.sessions += row.sessions
      if (row.totalTokens > 0 || row.officialCost) {
        acc.officialItems.push({ estimate: row.officialCost, totalTokens: row.totalTokens })
      }
      if (row.totalTokens > 0 || row.platformCost) {
        acc.platformItems.push({ estimate: row.platformCost, totalTokens: row.totalTokens })
      }
    }

    for (const sess of res.topSessions) {
      allSessions.push({
        ...sess,
        nodeId: sess.nodeId ?? contrib.nodeId,
        nodeDisplayName: sess.nodeDisplayName ?? contrib.displayName,
      })
    }

    for (const prov of res.availableFilters.providers ?? []) {
      if (!filterProviders.has(prov.id)) {
        filterProviders.set(prov.id, prov.label)
      }
    }
    for (const model of res.availableFilters.models ?? []) {
      filterModels.add(model)
    }
    for (const rt of res.availableFilters.runtimes ?? []) {
      if (!filterRuntimes.has(rt.id)) {
        filterRuntimes.set(rt.id, rt.label)
      }
    }
    for (const row of res.byProvider) {
      if (row.runtime) {
        runtimeTokens.set(row.runtime, (runtimeTokens.get(row.runtime) ?? 0) + row.totalTokens)
        if (!filterRuntimes.has(row.runtime)) {
          filterRuntimes.set(row.runtime, formatUsageRuntimeLabel(row.runtime))
        }
      }
    }
  }

  const coverage: UsageOverviewCoverage = {
    observedSources,
    scannedFiles,
    skippedSources,
    partial: anyPartial || anyIndexingInProgress,
    ...(anyIndexingInProgress ? { indexingInProgress: true } : {}),
    ...(sqliteFallbackSources > 0 ? { sqliteFallbackSources } : {}),
    runtimes: [...runtimeSet].sort(),
  }

  const summary: UsageOverviewSummary = {
    totalTokens,
    inputTokens: totalInput,
    cachedInputTokens: totalCached,
    outputTokens: totalOutput,
    reasoningTokens: totalReasoning,
    cacheHitRate: safeRate(totalCached, totalInput),
    sessionCount,
    turnCount,
    toolCallCount,
    avgTokensPerTurn: turnCount > 0 ? Math.round(totalTokens / turnCount) : 0,
    officialCost: mergeUsageCosts(summaryOfficialItems),
    platformCost: mergeUsageCosts(summaryPlatformItems),
  }

  const byDay = mergeUsageDayBuckets(contributions.map(contrib => contrib.response.byDay))

  const byModel: UsageOverviewModelRow[] = [...byModelMap.entries()]
    .map(([model, acc]) => ({
      model,
      canonicalModel: acc.canonicalModel,
      providerIds: [...acc.providerIds].sort(),
      totalTokens: acc.totalTokens,
      inputTokens: acc.inputTokens,
      cachedInputTokens: acc.cachedInputTokens,
      outputTokens: acc.outputTokens,
      reasoningTokens: acc.reasoningTokens,
      cacheHitRate: safeRate(acc.cachedInputTokens, acc.inputTokens),
      turns: acc.turns,
      sessions: acc.sessions,
      share: safeRate(acc.totalTokens, totalTokens),
      officialCost: mergeUsageCosts(acc.officialItems),
      platformCost: mergeUsageCosts(acc.platformItems),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.model.localeCompare(b.model))

  const byProvider: UsageOverviewProviderRow[] = [...byProviderMap.entries()]
    .map(([providerId, acc]) => ({
      providerId,
      label: acc.label,
      ...(acc.runtime ? { runtime: acc.runtime } : {}),
      totalTokens: acc.totalTokens,
      inputTokens: acc.inputTokens,
      cachedInputTokens: acc.cachedInputTokens,
      outputTokens: acc.outputTokens,
      reasoningTokens: acc.reasoningTokens,
      cacheHitRate: safeRate(acc.cachedInputTokens, acc.inputTokens),
      turns: acc.turns,
      sessions: acc.sessions,
      share: safeRate(acc.totalTokens, totalTokens),
      officialCost: mergeUsageCosts(acc.officialItems),
      platformCost: mergeUsageCosts(acc.platformItems),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.providerId.localeCompare(b.providerId))

  const byProject: UsageOverviewProjectRow[] = [...byProjectMap.entries()]
    .map(([, acc]) => ({
      project: acc.project,
      cwd: acc.cwd,
      totalTokens: acc.totalTokens,
      inputTokens: acc.inputTokens,
      cachedInputTokens: acc.cachedInputTokens,
      outputTokens: acc.outputTokens,
      cacheHitRate: safeRate(acc.cachedInputTokens, acc.inputTokens),
      turns: acc.turns,
      sessions: acc.sessions,
      share: safeRate(acc.totalTokens, totalTokens),
      officialCost: mergeUsageCosts(acc.officialItems),
      platformCost: mergeUsageCosts(acc.platformItems),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.project.localeCompare(b.project))

  const topSessions = allSessions
    .sort((a, b) => b.totalTokens - a.totalTokens || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, TOP_SESSIONS_LIMIT)

  const providers: UsageOverviewFilterProvider[] = [...filterProviders.entries()]
    .sort((a, b) => {
      const aTokens = byProviderMap.get(a[0])?.totalTokens ?? 0
      const bTokens = byProviderMap.get(b[0])?.totalTokens ?? 0
      return bTokens - aTokens || a[0].localeCompare(b[0])
    })
    .map(([id, label]) => ({ id, label }))

  const models: string[] = [...filterModels]
    .sort((a, b) => {
      const aTokens = byModelMap.get(a)?.totalTokens ?? 0
      const bTokens = byModelMap.get(b)?.totalTokens ?? 0
      return bTokens - aTokens || a.localeCompare(b)
    })

  const runtimes: UsageOverviewFilterRuntime[] = [...filterRuntimes.entries()]
    .sort((a, b) => {
      const aTokens = runtimeTokens.get(a[0]) ?? 0
      const bTokens = runtimeTokens.get(b[0]) ?? 0
      return bTokens - aTokens || a[0].localeCompare(b[0])
    })
    .map(([id, label]) => ({ id, label }))

  return {
    range,
    generatedAt: latestGeneratedAt,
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
      ...(runtimes.length > 0 ? { runtimes } : {}),
      nodes: allNodes,
    },
    nodeStatuses,
    partial: hasFailedNode,
  }
}
