import {
  normalizeUsageFilterList,
  type UsageOverviewFilterNode,
  type UsageOverviewNodeStatus,
  type UsageOverviewQuery,
  type UsageOverviewResponse,
} from '../../../../usage-overview-contracts.js'
import { mergeUsageOverviewResponses, type NodeUsageContribution } from '../../../../usage-overview-merge.js'

export type LoadUsageNodeFn = (
  query: UsageOverviewQuery,
  signal: AbortSignal,
) => Promise<UsageOverviewResponse>

export interface ProgressiveUsageUpdate {
  readonly data: UsageOverviewResponse
  readonly completedNodes: number
  readonly totalNodes: number
  readonly done: boolean
}

export function buildUsageFilterCacheKey(input: {
  readonly nodeIds: readonly string[]
  readonly runtimes: readonly string[]
  readonly providerIds: readonly string[]
  readonly models: readonly string[]
}): string {
  const nodes = [...normalizeUsageFilterList(undefined, input.nodeIds)].sort().join('\u001f')
  const rts = [...normalizeUsageFilterList(undefined, input.runtimes)].sort().join('\u001f')
  const provs = [...normalizeUsageFilterList(undefined, input.providerIds)].sort().join('\u001f')
  const mods = [...normalizeUsageFilterList(undefined, input.models)].sort().join('\u001f')
  return `${nodes}|${rts}|${provs}|${mods}`
}

function resolveNodeStatusFromResponse(
  node: UsageOverviewFilterNode,
  response: UsageOverviewResponse,
): UsageOverviewNodeStatus {
  const matched = response.nodeStatuses?.find(
    entry => entry.nodeId === node.nodeId || (node.isSelf && entry.isSelf),
  )
  if (matched) return matched
  if (response.nodeStatuses && response.nodeStatuses.length === 1) {
    return response.nodeStatuses[0]!
  }
  return {
    nodeId: node.nodeId,
    displayName: node.displayName,
    isSelf: node.isSelf,
    status: 'ok',
  }
}

function buildBaseNodeQuery(query: UsageOverviewQuery, nodeId: string): UsageOverviewQuery {
  const runtimes = normalizeUsageFilterList(query.runtime, query.runtimes)
  const providerIds = normalizeUsageFilterList(query.providerId, query.providerIds)
  const models = normalizeUsageFilterList(query.model, query.models)
  return {
    range: query.range,
    ...(runtimes.length > 0 ? { runtimes } : {}),
    ...(providerIds.length > 0 ? { providerIds } : {}),
    ...(models.length > 0 ? { models } : {}),
    nodeIds: [nodeId],
    ...(query.tzOffsetMinutes !== undefined ? { tzOffsetMinutes: query.tzOffsetMinutes } : {}),
    ...(query.refresh ? { refresh: true } : {}),
  }
}

function resolveTargetNodes(
  allNodes: readonly UsageOverviewFilterNode[],
  requestedNodeIds: readonly string[],
): readonly UsageOverviewFilterNode[] {
  if (requestedNodeIds.length === 0) return allNodes
  const selfNode = allNodes.find(node => node.isSelf)
  const normalizedIds = new Set(
    requestedNodeIds.map(id => (id === 'self' || id === 'local' ? (selfNode?.nodeId ?? id) : id)),
  )
  const matched: UsageOverviewFilterNode[] = []
  const byId = new Map(allNodes.map(node => [node.nodeId, node]))
  for (const id of normalizedIds) {
    const existing = byId.get(id)
    if (existing) {
      matched.push(existing)
    } else {
      matched.push({ nodeId: id, displayName: id, isSelf: false, online: true })
    }
  }
  return matched
}

/**
 * Progressive per-node usage loader:
 * 1. Fetches the local node (`nodeId=self`) first so Time-to-First-Data is fast and unblocked by remote peers.
 * 2. Discovers paired Mesh nodes from the response (or reuses `knownNodes` to eliminate waterfall on filter updates).
 * 3. Fans out online remote peers in parallel, deterministically merging each node as it arrives via
 *    `mergeUsageOverviewResponses` without double-counting, while tolerating slow/offline/failed peers gracefully.
 */
export async function runProgressiveUsageOverview(input: {
  readonly query: UsageOverviewQuery
  readonly knownNodes?: readonly UsageOverviewFilterNode[]
  readonly loadNode: LoadUsageNodeFn
  readonly signal: AbortSignal
  readonly onUpdate: (update: ProgressiveUsageUpdate) => void
}): Promise<UsageOverviewResponse> {
  const { query, loadNode, signal, onUpdate } = input
  const requestedNodeIds = normalizeUsageFilterList(undefined, query.nodeIds)
  const knownNodes = input.knownNodes ?? []
  const knownSelf = knownNodes.find(node => node.isSelf)

  // Determine if we already know the full Mesh topology and can start local + online remotes immediately.
  const canFanOutImmediately = knownNodes.length > 1
  const initialTargets = canFanOutImmediately
    ? resolveTargetNodes(knownNodes, requestedNodeIds)
    : []
  const explicitRemoteOnly = requestedNodeIds.length > 0
    && !requestedNodeIds.includes('self')
    && !requestedNodeIds.includes('local')
    && (!knownSelf || !requestedNodeIds.includes(knownSelf.nodeId))

  // Case A: Cold start (or single-device) where we either want all nodes or local is included.
  if (!canFanOutImmediately && !explicitRemoteOnly) {
    const selfRes = await loadNode(buildBaseNodeQuery(query, 'self'), signal)
    if (signal.aborted) return selfRes

    const discoveredNodes = selfRes.availableFilters.nodes ?? []
    // Single-device mode (no paired Mesh peers): immediately done in 1 round-trip!
    if (discoveredNodes.length <= 1) {
      onUpdate({ data: selfRes, completedNodes: 1, totalNodes: 1, done: true })
      return selfRes
    }

    const selfNode = discoveredNodes.find(node => node.isSelf) ?? discoveredNodes[0]!
    const targetNodes = resolveTargetNodes(discoveredNodes, requestedNodeIds)
    const contributionsByNode = new Map<string, NodeUsageContribution>()
    const statusesByNode = new Map<string, UsageOverviewNodeStatus>()

    const selfIncluded = targetNodes.some(node => node.nodeId === selfNode.nodeId)
    if (selfIncluded) {
      const selfStatus = resolveNodeStatusFromResponse(selfNode, selfRes)
      statusesByNode.set(selfNode.nodeId, selfStatus)
      if (selfStatus.status === 'ok') {
        contributionsByNode.set(selfNode.nodeId, {
          nodeId: selfNode.nodeId,
          displayName: selfNode.displayName,
          isSelf: true,
          response: selfRes,
        })
      }
    }

    const onlineRemotes: UsageOverviewFilterNode[] = []
    for (const node of targetNodes) {
      if (node.nodeId === selfNode.nodeId) continue
      if (!node.online) {
        statusesByNode.set(node.nodeId, {
          nodeId: node.nodeId,
          displayName: node.displayName,
          isSelf: false,
          status: 'offline',
          reason: 'PEER_OFFLINE',
        })
      } else {
        onlineRemotes.push(node)
      }
    }

    const totalNodes = (selfIncluded ? 1 : 0) + onlineRemotes.length
    let completedNodes = selfIncluded ? 1 : 0

    const buildMerged = (): UsageOverviewResponse => {
      const orderedContributions: NodeUsageContribution[] = []
      const orderedStatuses: UsageOverviewNodeStatus[] = []
      for (const node of targetNodes) {
        const contrib = contributionsByNode.get(node.nodeId)
        if (contrib) orderedContributions.push(contrib)
        const status = statusesByNode.get(node.nodeId)
        if (status) orderedStatuses.push(status)
      }
      return mergeUsageOverviewResponses({
        range: query.range,
        contributions: orderedContributions,
        allNodes: discoveredNodes,
        nodeStatuses: orderedStatuses,
      })
    }

    let latest = buildMerged()
    onUpdate({
      data: latest,
      completedNodes,
      totalNodes: Math.max(1, totalNodes),
      done: onlineRemotes.length === 0,
    })

    if (onlineRemotes.length === 0) return latest

    await Promise.all(
      onlineRemotes.map(async peer => {
        try {
          const peerRes = await loadNode(buildBaseNodeQuery(query, peer.nodeId), signal)
          if (signal.aborted) return
          const status = resolveNodeStatusFromResponse(peer, peerRes)
          statusesByNode.set(peer.nodeId, status)
          if (status.status === 'ok') {
            contributionsByNode.set(peer.nodeId, {
              nodeId: peer.nodeId,
              displayName: peer.displayName,
              isSelf: false,
              response: peerRes,
            })
          }
        } catch (error) {
          if (signal.aborted) return
          statusesByNode.set(peer.nodeId, {
            nodeId: peer.nodeId,
            displayName: peer.displayName,
            isSelf: false,
            status: 'error',
            reason: error instanceof Error ? error.message : String(error),
          })
        }
        if (signal.aborted) return
        completedNodes += 1
        latest = buildMerged()
        onUpdate({
          data: latest,
          completedNodes,
          totalNodes,
          done: completedNodes >= totalNodes,
        })
      }),
    )

    return latest
  }

  // Case B: Known Mesh topology (warm filter/range change) OR explicit remote-only selection.
  let allNodes: readonly UsageOverviewFilterNode[] = canFanOutImmediately
    ? knownNodes
    : requestedNodeIds.map(id => ({ nodeId: id, displayName: id, isSelf: false, online: true }))
  const targetNodes = canFanOutImmediately ? initialTargets : allNodes

  const contributionsByNode = new Map<string, NodeUsageContribution>()
  const statusesByNode = new Map<string, UsageOverviewNodeStatus>()
  const activeTargets: UsageOverviewFilterNode[] = []

  for (const node of targetNodes) {
    if (!node.isSelf && !node.online) {
      statusesByNode.set(node.nodeId, {
        nodeId: node.nodeId,
        displayName: node.displayName,
        isSelf: false,
        status: 'offline',
        reason: 'PEER_OFFLINE',
      })
    } else {
      activeTargets.push(node)
    }
  }

  const buildMerged = (): UsageOverviewResponse => {
    const orderedContributions: NodeUsageContribution[] = []
    const orderedStatuses: UsageOverviewNodeStatus[] = []
    for (const node of targetNodes) {
      const contrib = contributionsByNode.get(node.nodeId)
      if (contrib) orderedContributions.push(contrib)
      const status = statusesByNode.get(node.nodeId)
      if (status) orderedStatuses.push(status)
    }
    return mergeUsageOverviewResponses({
      range: query.range,
      contributions: orderedContributions,
      allNodes,
      nodeStatuses: orderedStatuses,
    })
  }

  if (activeTargets.length === 0) {
    const merged = buildMerged()
    onUpdate({ data: merged, completedNodes: 0, totalNodes: 0, done: true })
    return merged
  }

  let completedNodes = 0
  const totalNodes = activeTargets.length
  let latest: UsageOverviewResponse | null = null
  let firstError: unknown = null

  await Promise.all(
    activeTargets.map(async node => {
      try {
        const res = await loadNode(buildBaseNodeQuery(query, node.isSelf ? 'self' : node.nodeId), signal)
        if (signal.aborted) return
        if (res.availableFilters.nodes && res.availableFilters.nodes.length > 0) {
          allNodes = res.availableFilters.nodes
        }
        const status = resolveNodeStatusFromResponse(node, res)
        statusesByNode.set(node.nodeId, status)
        if (status.status === 'ok') {
          contributionsByNode.set(node.nodeId, {
            nodeId: node.nodeId,
            displayName: node.displayName,
            isSelf: node.isSelf,
            response: res,
          })
        }
      } catch (error) {
        if (signal.aborted) return
        if (firstError === null) firstError = error
        statusesByNode.set(node.nodeId, {
          nodeId: node.nodeId,
          displayName: node.displayName,
          isSelf: node.isSelf,
          status: 'error',
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      if (signal.aborted) return
      completedNodes += 1
      if (contributionsByNode.size > 0 || statusesByNode.size > 0) {
        latest = buildMerged()
        onUpdate({
          data: latest,
          completedNodes,
          totalNodes,
          done: completedNodes >= totalNodes,
        })
      }
    }),
  )

  if (signal.aborted) {
    return latest ?? buildMerged()
  }
  if (contributionsByNode.size === 0 && firstError !== null) {
    const allErrored = [...statusesByNode.values()].every(entry => entry.status === 'error')
    if (allErrored) throw firstError
  }
  return latest ?? buildMerged()
}
