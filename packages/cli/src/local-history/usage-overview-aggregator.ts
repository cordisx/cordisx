import type { ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { resolvePeerTarget } from '../mesh/http-routes-capabilities-helpers.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import { canMeshEdgeControl } from '../mesh/protocol-v1.js'
import {
  canonicalUsageModelName,
  mergeUsageCosts,
  normalizeUsageFilterList,
  type UsageCostEstimate,
  type UsageOverviewCoverage,
  type UsageOverviewDayBucket,
  type UsageOverviewFilterNode,
  type UsageOverviewFilterProvider,
  type UsageOverviewModelRow,
  type UsageOverviewNodeStatus,
  type UsageOverviewProjectRow,
  type UsageOverviewProviderRow,
  type UsageOverviewQuery,
  type UsageOverviewRange,
  type UsageOverviewResponse,
  type UsageOverviewSessionRow,
  type UsageOverviewSummary,
} from '../usage-overview-contracts.js'
import type { UsageOverviewService } from './usage-overview-service.js'

const DEFAULT_PEER_USAGE_TIMEOUT_MS = 4_000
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

  for (const contrib of contributions) {
    const res = contrib.response
    if (res.generatedAt && res.generatedAt > latestGeneratedAt) {
      latestGeneratedAt = res.generatedAt
    }
    observedSources += res.coverage.observedSources
    scannedFiles += res.coverage.scannedFiles
    skippedSources += res.coverage.skippedSources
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

    for (const day of res.byDay) {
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
  }

  const coverage: UsageOverviewCoverage = {
    observedSources,
    scannedFiles,
    skippedSources,
    partial: anyPartial,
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

  const byDay: UsageOverviewDayBucket[] = [...byDayMap.entries()]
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
      nodes: allNodes,
    },
    nodeStatuses,
    partial: hasFailedNode,
  }
}

function buildPeerUsagePathAndQuery(
  query: UsageOverviewQuery,
  extra: { readonly zoneId?: string; readonly targetNodeId?: string },
): string {
  const params = new URLSearchParams({ range: query.range })
  if (query.tzOffsetMinutes !== undefined) {
    params.set('tzOffsetMinutes', String(query.tzOffsetMinutes))
  }
  for (const pid of normalizeUsageFilterList(query.providerId, query.providerIds)) {
    params.append('providerId', pid)
  }
  for (const model of normalizeUsageFilterList(query.model, query.models)) {
    params.append('model', model)
  }
  if (query.refresh) params.set('refresh', '1')
  if (extra.zoneId) params.set('zoneId', extra.zoneId)
  if (extra.targetNodeId) params.set('targetNodeId', extra.targetNodeId)
  return `/mesh/v1/usage/overview?${params.toString()}`
}

/**
 * Fetches and aggregates usage overview across the local node and selected paired Mesh peers.
 * Falls back cleanly to zero-overhead single-device local mode when Mesh is uninitialized or has
 * zero paired peers. Never fails the whole page when a remote peer is offline or on an older version.
 */
export async function getAggregatedUsageOverview(input: {
  readonly usageOverview: UsageOverviewService
  readonly meshService?: MeshNodeService
  readonly principal: ManagerPrincipal
  readonly query: UsageOverviewQuery
  readonly peerTimeoutMs?: number
}): Promise<UsageOverviewResponse> {
  const { usageOverview, meshService, principal, query } = input
  const peerTimeoutMs = input.peerTimeoutMs ?? DEFAULT_PEER_USAGE_TIMEOUT_MS
  const providerIds = normalizeUsageFilterList(query.providerId, query.providerIds)
  const models = normalizeUsageFilterList(query.model, query.models)
  const localQuery: UsageOverviewQuery = {
    range: query.range,
    ...(providerIds.length > 0 ? { providerIds } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(query.tzOffsetMinutes !== undefined ? { tzOffsetMinutes: query.tzOffsetMinutes } : {}),
    ...(query.refresh ? { refresh: true } : {}),
  }

  // Zero-overhead fast path when Mesh is not active or uninitialized.
  if (!meshService || !meshService.getAuth()) {
    return await usageOverview.getOverview(localQuery)
  }

  let status
  try {
    status = await meshService.getStatus()
  } catch {
    return await usageOverview.getOverview(localQuery)
  }

  // Zero peers paired -> behave 100% identically to single-device local mode with zero overhead.
  if (status.peers.length === 0) {
    return await usageOverview.getOverview(localQuery)
  }

  const selfNode: UsageOverviewFilterNode = {
    nodeId: status.self.nodeId,
    displayName: status.self.displayName,
    isSelf: true,
    online: true,
  }
  const peerNodes: UsageOverviewFilterNode[] = status.peers
    .map(peer => ({
      nodeId: peer.nodeId,
      displayName: peer.displayName,
      isSelf: false,
      online: peer.health !== 'offline',
    }))
    .sort((a, b) =>
      Number(b.online) - Number(a.online)
      || a.displayName.localeCompare(b.displayName)
      || a.nodeId.localeCompare(b.nodeId)
    )
  const allNodes: readonly UsageOverviewFilterNode[] = [selfNode, ...peerNodes]
  const nodeById = new Map(allNodes.map(node => [node.nodeId, node]))

  const rawRequested = normalizeUsageFilterList(undefined, query.nodeIds)
  const explicitSelection = rawRequested.length > 0
  const requestedNodeIds: readonly string[] = explicitSelection
    ? [
      ...new Set(
        rawRequested.map(id => (id === 'self' || id === 'local' ? selfNode.nodeId : id)),
      ),
    ]
    : allNodes.map(node => node.nodeId)

  const results = await Promise.all(
    requestedNodeIds.map(async (nodeId): Promise<{
      readonly status: UsageOverviewNodeStatus
      readonly contribution?: NodeUsageContribution
    }> => {
      const descriptor = nodeById.get(nodeId)
      if (nodeId === selfNode.nodeId) {
        try {
          const response = await usageOverview.getOverview(localQuery)
          return {
            status: { nodeId: selfNode.nodeId, displayName: selfNode.displayName, isSelf: true, status: 'ok' },
            contribution: { nodeId: selfNode.nodeId, displayName: selfNode.displayName, isSelf: true, response },
          }
        } catch (error) {
          return {
            status: {
              nodeId: selfNode.nodeId,
              displayName: selfNode.displayName,
              isSelf: true,
              status: 'error',
              reason: error instanceof Error ? error.message : String(error),
            },
          }
        }
      }

      if (!descriptor) {
        return {
          status: {
            nodeId,
            displayName: nodeId,
            isSelf: false,
            status: 'offline',
            reason: 'PEER_NOT_FOUND',
          },
        }
      }

      if (!descriptor.online) {
        return {
          status: {
            nodeId: descriptor.nodeId,
            displayName: descriptor.displayName,
            isSelf: false,
            status: 'offline',
            reason: 'PEER_OFFLINE',
          },
        }
      }

      const resolved = resolvePeerTarget(meshService, descriptor.nodeId)
      if ('error' in resolved) {
        return {
          status: {
            nodeId: descriptor.nodeId,
            displayName: descriptor.displayName,
            isSelf: false,
            status: 'offline',
            reason: resolved.code,
          },
        }
      }

      if (
        resolved.transportPeer.linkPolicy
        && !canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, 'outbound.observe')
      ) {
        return {
          status: {
            nodeId: descriptor.nodeId,
            displayName: descriptor.displayName,
            isSelf: false,
            status: 'error',
            reason: 'edge-control-denied:outbound.observe',
          },
        }
      }

      const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
      const assertion = resolved.runtime.auth.signPrincipalAssertion(
        principal,
        ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
      )
      const pathAndQuery = buildPeerUsagePathAndQuery(localQuery, {
        ...(effectiveZone ? { zoneId: effectiveZone } : {}),
        ...(resolved.delegated ? { targetNodeId: descriptor.nodeId } : {}),
      })

      const res = await meshService.httpClient.requestPeerJson<UsageOverviewResponse>({
        peer: resolved.transportPeer.descriptor,
        method: 'GET',
        pathAndQuery,
        principalAssertion: assertion,
        authOverride: resolved.runtime.auth,
        timeoutMs: peerTimeoutMs,
      })

      if (res.ok && isValidUsageOverviewResponse(res.data)) {
        return {
          status: {
            nodeId: descriptor.nodeId,
            displayName: descriptor.displayName,
            isSelf: false,
            status: 'ok',
          },
          contribution: {
            nodeId: descriptor.nodeId,
            displayName: descriptor.displayName,
            isSelf: false,
            response: res.data,
          },
        }
      }

      if (res.status === 404 || res.status === 501) {
        return {
          status: {
            nodeId: descriptor.nodeId,
            displayName: descriptor.displayName,
            isSelf: false,
            status: 'unsupported',
            reason: res.errorCode ?? `HTTP_${res.status}`,
          },
        }
      }

      if (
        res.status === 0
        || res.status === 503
        || res.status === 504
        || res.errorCode === 'PEER_UNREACHABLE'
        || res.errorCode === 'NO_HTTP_ENDPOINT'
      ) {
        return {
          status: {
            nodeId: descriptor.nodeId,
            displayName: descriptor.displayName,
            isSelf: false,
            status: 'offline',
            reason: res.errorMessage ?? res.errorCode ?? 'PEER_UNREACHABLE',
          },
        }
      }

      return {
        status: {
          nodeId: descriptor.nodeId,
          displayName: descriptor.displayName,
          isSelf: false,
          status: 'error',
          reason: res.errorMessage ?? res.errorCode ?? `HTTP_${res.status}`,
        },
      }
    }),
  )

  const nodeStatuses = results.map(r => r.status)
  const contributions = results
    .map(r => r.contribution)
    .filter((item): item is NodeUsageContribution => item !== undefined)

  return mergeUsageOverviewResponses({
    range: query.range,
    contributions,
    allNodes,
    nodeStatuses,
  })
}
