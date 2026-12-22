import type { ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { resolvePeerTarget } from '../mesh/http-routes-capabilities-helpers.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import { effectivePeerDescriptor } from '../mesh/peer-registry.js'
import { canMeshEdgeControl } from '../mesh/protocol-v1.js'
import {
  normalizeUsageFilterList,
  type UsageOverviewFilterNode,
  type UsageOverviewNodeStatus,
  type UsageOverviewQuery,
  type UsageOverviewResponse,
} from '../usage-overview-contracts.js'
import {
  isValidUsageOverviewResponse,
  mergeUsageOverviewResponses,
  type NodeUsageContribution,
} from '../usage-overview-merge.js'
import type { UsageOverviewService } from './usage-overview-service.js'

export { isValidUsageOverviewResponse, mergeUsageOverviewResponses, type NodeUsageContribution }

const DEFAULT_PEER_USAGE_TIMEOUT_MS = 4_000

function buildPeerUsagePathAndQuery(
  query: UsageOverviewQuery,
  extra: { readonly zoneId?: string; readonly targetNodeId?: string },
): string {
  const params = new URLSearchParams({ range: query.range })
  if (query.tzOffsetMinutes !== undefined) {
    params.set('tzOffsetMinutes', String(query.tzOffsetMinutes))
  }
  for (const rt of normalizeUsageFilterList(query.runtime, query.runtimes)) {
    params.append('runtime', rt)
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
  const runtimes = normalizeUsageFilterList(query.runtime, query.runtimes)
  const providerIds = normalizeUsageFilterList(query.providerId, query.providerIds)
  const models = normalizeUsageFilterList(query.model, query.models)
  const localQuery: UsageOverviewQuery = {
    range: query.range,
    ...(runtimes.length > 0 ? { runtimes } : {}),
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
        peer: effectivePeerDescriptor(resolved.transportPeer),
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
