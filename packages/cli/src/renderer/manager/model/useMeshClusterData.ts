import { useCallback, useEffect, useMemo, useState } from 'react'
import type { MeshSharedModelServiceDescriptor } from '../../../mesh/model-proxy.js'
import type { MeshStatusResponse, MeshZoneId } from '../../../mesh/protocol-v1.js'
import type { MeshTopologyEdge, MeshTopologyGraphResponse, MeshTopologyNode } from '../../../mesh/topology-types.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { buildFallbackTopologyGraph } from '../components/MeshTopologyGraph.js'

interface MeshModelProxyListApiResponse {
  readonly ok: boolean
  readonly localExports?: readonly (MeshSharedModelServiceDescriptor & {
    readonly allowedZones?: readonly MeshZoneId[]
  })[]
  readonly remoteServices?: readonly MeshSharedModelServiceDescriptor[]
}

interface MeshClusterSwrSnapshot {
  status: MeshStatusResponse | null
  topologyGraph: MeshTopologyGraphResponse | null
  canManage: boolean
  localExports: readonly (MeshSharedModelServiceDescriptor & { readonly allowedZones?: readonly MeshZoneId[] })[]
  remoteServices: readonly MeshSharedModelServiceDescriptor[]
}

let meshClusterSwrCache: MeshClusterSwrSnapshot | null = null

export function resetMeshClusterSwrCacheForTests(): void {
  meshClusterSwrCache = null
}

export function matchesMeshNodeQuery(
  node: MeshTopologyNode,
  edge: MeshTopologyEdge | undefined,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true
  const haystack = [
    node.displayName,
    node.nodeId,
    node.deviceKind,
    node.platform,
    node.health,
    ...node.zoneIds,
    edge?.transportKind ?? '',
    edge?.controlDirection ?? '',
    ...(edge?.exportScopes ?? []),
    ...node.sharedModelIds,
  ].join(' ').toLocaleLowerCase()
  return haystack.includes(normalizedQuery)
}

/**
 * Shared SWR data hook for `节点与设备` (`MeshClusterPage`) and `拓扑概览` (`MeshTopologyPage`).
 * Displays cached data immediately across sibling tabs without flicker and revalidates automatically
 * on mount, window `focus`, `visibilitychange`, and post-mutation.
 */
export function useMeshClusterData(notifications?: NotificationCenter) {
  const [loading, setLoading] = useState(() => meshClusterSwrCache === null)
  const [status, setStatus] = useState<MeshStatusResponse | null>(() => meshClusterSwrCache?.status ?? null)
  const [topologyGraph, setTopologyGraph] = useState<MeshTopologyGraphResponse | null>(
    () => meshClusterSwrCache?.topologyGraph ?? null,
  )
  const [canManage, setCanManage] = useState(() => meshClusterSwrCache?.canManage ?? true)
  const [localExports, setLocalExports] = useState<
    readonly (MeshSharedModelServiceDescriptor & { readonly allowedZones?: readonly MeshZoneId[] })[]
  >(() => meshClusterSwrCache?.localExports ?? [])
  const [remoteServices, setRemoteServices] = useState<readonly MeshSharedModelServiceDescriptor[]>(
    () => meshClusterSwrCache?.remoteServices ?? [],
  )

  const notify = useCallback((type: 'success' | 'error' | 'info', message: string) => {
    const bound = notifications?.bind({
      key: 'host:mesh-cluster',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.mesh-cluster', type, message })
    bound?.dispose()
  }, [notifications])

  const loadAll = useCallback(async (background = false) => {
    if (!background) setLoading(true)
    try {
      const [statusRes, proxyRes, topoRes] = await Promise.all([
        fetch('/api/mesh/status', { credentials: 'same-origin' }),
        fetch('/api/mesh/model-proxy/services', { credentials: 'same-origin' }),
        fetch('/api/mesh/topology', { credentials: 'same-origin' }),
      ])
      const nextStatus = statusRes.ok ? await statusRes.json() as MeshStatusResponse : null
      let nextLocalExports = meshClusterSwrCache?.localExports ?? []
      let nextRemoteServices = meshClusterSwrCache?.remoteServices ?? []
      if (proxyRes.ok) {
        const data = await proxyRes.json() as MeshModelProxyListApiResponse
        nextLocalExports = data.localExports ?? []
        nextRemoteServices = data.remoteServices ?? []
      }
      let nextTopo: MeshTopologyGraphResponse | null = null
      let nextCanManage = true
      if (topoRes.ok) {
        const data = await topoRes.json() as MeshTopologyGraphResponse
        if (data && data.ok && Array.isArray(data.nodes)) {
          nextTopo = data
          nextCanManage = true
        }
      } else if (topoRes.status === 403) {
        nextTopo = null
        nextCanManage = false
      }
      setStatus(nextStatus)
      setLocalExports(nextLocalExports)
      setRemoteServices(nextRemoteServices)
      setTopologyGraph(nextTopo)
      setCanManage(nextCanManage)
      meshClusterSwrCache = nextStatus || nextTopo
        ? {
          status: nextStatus,
          topologyGraph: nextTopo,
          canManage: nextCanManage,
          localExports: nextLocalExports,
          remoteServices: nextRemoteServices,
        }
        : null
    } catch {
      setStatus(null)
      setTopologyGraph(null)
      meshClusterSwrCache = null
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll(meshClusterSwrCache !== null)
    const revalidate = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void loadAll(true)
    }
    window.addEventListener('focus', revalidate)
    document.addEventListener('visibilitychange', revalidate)
    return () => {
      window.removeEventListener('focus', revalidate)
      document.removeEventListener('visibilitychange', revalidate)
    }
  }, [loadAll])

  const effectiveTopology = useMemo<MeshTopologyGraphResponse | null>(() => {
    if (topologyGraph) return topologyGraph
    if (!status) return null
    return buildFallbackTopologyGraph(status, localExports, remoteServices)
  }, [localExports, remoteServices, status, topologyGraph])

  const allZoneIds = useMemo(() => {
    const set = new Set<string>()
    for (const z of effectiveTopology?.zones ?? []) set.add(z.zoneId)
    for (const z of status?.zones ?? []) set.add(z.zoneId)
    for (const z of status?.self.zoneIds ?? []) set.add(z)
    return [...set].sort()
  }, [effectiveTopology, status])

  const edgeByTarget = useMemo(
    () => new Map((effectiveTopology?.edges ?? []).map(edge => [edge.targetNodeId, edge])),
    [effectiveTopology],
  )

  return {
    loading,
    canManage,
    effectiveTopology,
    allZoneIds,
    edgeByTarget,
    loadAll,
    setTopologyGraph,
    notify,
  }
}
