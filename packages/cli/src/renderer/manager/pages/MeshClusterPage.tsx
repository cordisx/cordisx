import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Select } from 'tdesign-react/es/select/index.js'
import type { MeshSharedModelServiceDescriptor } from '../../../mesh/model-proxy.js'
import type { MeshNodeDescriptor, MeshStatusResponse, MeshZoneId } from '../../../mesh/protocol-v1.js'
import type { MeshDeviceKind, MeshTopologyGraphResponse } from '../../../mesh/topology-types.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { managerCopy } from '../../ui-copy.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import {
  buildFallbackTopologyGraph,
  DeviceGlyphSvg,
  MeshTopologyGraph,
  type MeshTopologySelection,
} from '../components/MeshTopologyGraph.js'
import { MeshTopologyAddDialog, transportKindLabel } from '../components/MeshTopologyInspector.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'

interface MeshModelProxyListApiResponse {
  readonly ok: boolean
  readonly localExports?: readonly (MeshSharedModelServiceDescriptor & {
    readonly allowedZones?: readonly MeshZoneId[]
  })[]
  readonly remoteServices?: readonly MeshSharedModelServiceDescriptor[]
}

function healthTone(health: MeshNodeDescriptor['health']): 'success' | 'warning' | 'danger' | 'primary' {
  if (health === 'healthy') return 'success'
  if (health === 'offline') return 'danger'
  if (health === 'reconciling') return 'primary'
  return 'warning'
}

function healthDotColor(health: MeshNodeDescriptor['health']): string {
  if (health === 'healthy') return 'var(--cx-success, #2ba471)'
  if (health === 'offline') return 'var(--cx-danger, #e34d59)'
  if (health === 'reconciling') return 'var(--cx-primary, #4c8dff)'
  return 'var(--cx-warning, #ed7b2f)'
}

function healthCopyKey(health: MeshNodeDescriptor['health']): MeshCopyKey {
  if (health === 'healthy') return 'mesh.peers.online'
  if (health === 'offline') return 'mesh.peers.offline'
  if (health === 'degraded') return 'mesh.peers.degraded'
  if (health === 'draining') return 'mesh.peers.draining'
  return 'mesh.peers.reconciling'
}

function deviceKindCopyKey(kind: MeshDeviceKind): MeshCopyKey {
  if (kind === 'desktop') return 'mesh.device.desktop'
  if (kind === 'server') return 'mesh.device.server'
  if (kind === 'mobile') return 'mesh.device.mobile'
  if (kind === 'remote-desktop') return 'mesh.device.remote-desktop'
  if (kind === 'gateway') return 'mesh.device.gateway'
  return 'mesh.device.other'
}

interface MeshClusterSwrSnapshot {
  status: MeshStatusResponse | null
  topologyGraph: MeshTopologyGraphResponse | null
  canManage: boolean
  localExports: readonly (MeshSharedModelServiceDescriptor & { readonly allowedZones?: readonly MeshZoneId[] })[]
  remoteServices: readonly MeshSharedModelServiceDescriptor[]
}

let meshClusterSwrCache: MeshClusterSwrSnapshot | null = null

export interface MeshClusterPageProps {
  readonly locale: string
  readonly onOpenNode?: (nodeId: string, displayName?: string, tab?: 'overview' | 'sync') => void
  readonly notifications?: NotificationCenter | undefined
}

/**
 * Primary `连接 / 节点集群` (`/manager/mesh`) page.
 * Clean Overview + Entity List layout:
 * 1. Top `SearchToolbar` with zone filter, `+ 添加 / 配对节点` modal trigger, and refresh;
 * 2. Interactive `MeshTopologyGraph` (`PanZoomCanvas`);
 * 3. Unified `1000px` Nodes List (`模型服务`/`已安装` row grammar) navigating into
 *    the dedicated lazy secondary page `← 节点集群 / <节点名>` (`MeshNodeDetailPage`).
 */
export function MeshClusterPage({ locale, onOpenNode, notifications }: MeshClusterPageProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])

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
  const [query, setQuery] = useState('')
  const [selectedZone, setSelectedZone] = useState<string>('all')
  const [addDialogOpen, setAddDialogOpen] = useState(false)
  const pageRef = useRef<HTMLElement>(null)
  const zoneSelectRef = useRef<HTMLSpanElement>(null)
  const zoneFilterLabel = t('mesh.filter.allZones')

  useLayoutEffect(() => {
    const el = pageRef.current
    if (!el) return
    const theme = new HostThemeProjection(el.ownerDocument)
    const detach = theme.attach(el)
    return () => {
      detach()
      theme.dispose()
    }
  }, [])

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

  const zoneOptions = useMemo(
    () => [
      { value: 'all', label: zoneFilterLabel },
      ...allZoneIds.map(zoneId => ({ value: zoneId, label: zoneId })),
    ],
    [allZoneIds, zoneFilterLabel],
  )

  useLayoutEffect(() => {
    zoneSelectRef.current?.querySelector('input')?.setAttribute('aria-label', zoneFilterLabel)
  }, [zoneFilterLabel, allZoneIds.length])

  const edgeByTarget = useMemo(
    () => new Map((effectiveTopology?.edges ?? []).map(edge => [edge.targetNodeId, edge])),
    [effectiveTopology],
  )

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredNodes = useMemo(() => {
    const nodes = effectiveTopology?.nodes ?? []
    return nodes.filter(node => {
      if (selectedZone !== 'all' && !node.zoneIds.includes(selectedZone as MeshZoneId)) return false
      if (!normalizedQuery) return true
      const edge = edgeByTarget.get(node.nodeId)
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
    })
  }, [edgeByTarget, effectiveTopology, normalizedQuery, selectedZone])

  const handleTopologySelect = useCallback((selection: MeshTopologySelection) => {
    if (!selection || !effectiveTopology || !onOpenNode) return
    if (selection.kind === 'node') {
      const target = effectiveTopology.nodes.find(n => n.nodeId === selection.nodeId)
      onOpenNode(selection.nodeId, target?.displayName, 'overview')
      return
    }
    const edge = effectiveTopology.edges.find(e => e.id === selection.edgeId)
    if (!edge) return
    const target = effectiveTopology.nodes.find(n => n.nodeId === edge.targetNodeId)
    onOpenNode(edge.targetNodeId, target?.displayName, 'sync')
  }, [effectiveTopology, onOpenNode])

  const defaultInviteZone: MeshZoneId = selectedZone !== 'all'
    ? (selectedZone as MeshZoneId)
    : (allZoneIds[0] as MeshZoneId | undefined) ?? 'zone:default'

  return (
    <section
      ref={pageRef}
      className="cxr-page cxr-browse-page cxr-settings-column--browse cxh-tdesign-root cxm-page"
      aria-label={t('mesh.collection-label')}
      data-mesh-cluster-page="true"
    >
      <SearchToolbar
        value={query}
        onChange={setQuery}
        aria-label={t('mesh.search-label')}
        placeholder={t('mesh.search-placeholder')}
        toolbarLabel={t('mesh.collection-label')}
        trailing={
          <div className="cxm-section-actions">
            {allZoneIds.length > 0
              ? (
                <span ref={zoneSelectRef} className="cxm-zone-select-seat" data-mesh-zone-filter="true">
                  <Select
                    className="cxh-select-field cxr-ui-filter-control cxm-zone-select"
                    size="small"
                    autoWidth
                    value={selectedZone}
                    options={zoneOptions}
                    prefixIcon={<HostIcon token="host:nodes" surfaceToken="host:nodes" size={14} />}
                    onChange={next => setSelectedZone(String(next ?? 'all'))}
                  />
                </span>
              )
              : null}
            {canManage
              ? (
                <IconButton
                  tag="button"
                  icon="add"
                  label={t('mesh.topology.addNode')}
                  data-mesh-topology-add-btn="true"
                  onClick={() => setAddDialogOpen(true)}
                />
              )
              : null}
          </div>
        }
      />

      <ManagerBrowseResults className="cxm-results" data-mesh-cluster-results="true">
        {loading
          ? (
            <LoadingState
              variant="page"
              delayed
              label={managerCopy(locale, 'manager.content.loading')}
            />
          )
          : !effectiveTopology
          ? (
            <EmptyState
              family="plugins"
              icon="routes"
              state="empty"
              title={t('mesh.uninitialized.title')}
              description={t('mesh.uninitialized.description')}
            />
          )
          : (
            <div className="cxm-column">
              {/* 1. Interactive Network Topology Overview Graph */}
              <MeshTopologyGraph
                locale={locale}
                graph={effectiveTopology}
                selectedZone={selectedZone}
                selection={null}
                onSelect={handleTopologySelect}
                canManage={false}
              />

              {/* 2. Unified Nodes List (clicking any node opens `← 节点集群 / <节点名>`) */}
              <section className="cxm-section" aria-labelledby="cxm-nodes-heading" data-mesh-nodes-section="true">
                <header className="cxm-section-head">
                  <div className="cxm-section-heading">
                    <h3 id="cxm-nodes-heading" className="cxm-section-title">
                      {t('mesh.nodes.title')}
                    </h3>
                    <p className="cxm-section-subtitle">{t('mesh.nodes.subtitle')}</p>
                  </div>
                </header>

                {filteredNodes.length === 0
                  ? (
                    <div className="cxm-empty-inline" data-mesh-peers-empty="true">
                      <HostIcon token="host:nodes" surfaceToken="host:nodes" size={16} />
                      <span>{t('mesh.peers.noMatches')}</span>
                    </div>
                  )
                  : (
                    <div className="cxm-node-list" role="list" data-mesh-node-list="true">
                      {filteredNodes.map(node => {
                        const edge = edgeByTarget.get(node.nodeId)
                        return (
                          <button
                            key={node.nodeId}
                            type="button"
                            className="cxm-node-row"
                            role="listitem"
                            data-mesh-node-row={node.nodeId}
                            data-mesh-self-row={node.isSelf ? 'true' : undefined}
                            aria-label={`${node.displayName} · ${t('mesh.detail.openNode')}`}
                            onClick={() => onOpenNode?.(node.nodeId, node.displayName, 'overview')}
                          >
                            <div className="cxm-node-row-icon">
                              <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
                                <DeviceGlyphSvg kind={node.deviceKind} />
                              </svg>
                              <span
                                className="cxm-node-row-status-dot"
                                style={{ backgroundColor: healthDotColor(node.health) }}
                              />
                            </div>
                            <div className="cxm-node-row-main">
                              <div className="cxm-card-title-row">
                                <span className="cxm-card-title">{node.displayName}</span>
                                <span className="cxm-pill" data-tone={healthTone(node.health)}>
                                  {t(healthCopyKey(node.health))}
                                </span>
                                {node.isSelf
                                  ? <span className="cxm-pill" data-tone="primary">{t('mesh.topology.selfBadge')}</span>
                                  : null}
                                {edge
                                  ? <span className="cxm-tag">{transportKindLabel(edge.transportKind, locale)}</span>
                                  : null}
                                {edge?.isolationWall
                                  ? <span className="cxm-pill" data-tone="warning">{t('mesh.peers.topologyWall')}</span>
                                  : null}
                                {node.sharedModelCount > 0
                                  ? (
                                    <span className="cxm-pill" data-tone="success">
                                      {`${t('mesh.topology.modelsBadge')} ×${node.sharedModelCount}`}
                                    </span>
                                  )
                                  : null}
                              </div>
                              <div className="cxm-node-row-sub">
                                <span>{t(deviceKindCopyKey(node.deviceKind))}</span>
                                <span>{node.platform}</span>
                                {node.zoneIds.map(zId => (
                                  <span key={zId} className="cxm-tag" data-mesh-zone-badge={zId}>
                                    {zId}
                                  </span>
                                ))}
                                <code className="cxm-code">{node.nodeId}</code>
                              </div>
                            </div>
                            <span className="cxm-node-row-chevron" aria-hidden="true">
                              <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                                <path
                                  d="M7.5 5L12.5 10L7.5 15"
                                  stroke="currentColor"
                                  strokeWidth="1.6"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
              </section>
            </div>
          )}
      </ManagerBrowseResults>

      <MeshTopologyAddDialog
        open={addDialogOpen}
        locale={locale}
        defaultZoneId={defaultInviteZone}
        onClose={() => setAddDialogOpen(false)}
        onUpdated={nextGraph => {
          setTopologyGraph(nextGraph)
          void loadAll(true)
        }}
        onNotify={notify}
      />
    </section>
  )
}
