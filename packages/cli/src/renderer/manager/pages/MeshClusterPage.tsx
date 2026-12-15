import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Select } from 'tdesign-react/es/select/index.js'
import type { MeshZoneId } from '../../../mesh/protocol-v1.js'
import { HostThemeProjection } from '../../host-theme.js'
import { ActionGroup } from '../../host-ui/ActionGroup.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { managerCopy } from '../../ui-copy.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import { DeviceGlyphSvg } from '../components/MeshTopologyGraph.js'
import { MeshTopologyAddDialog, transportKindLabel } from '../components/MeshTopologyInspector.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'
import {
  meshDeviceKindCopyKey as deviceKindCopyKey,
  meshHealthCopyKey as healthCopyKey,
  meshHealthDotColor as healthDotColor,
  meshHealthTone as healthTone,
} from '../model/mesh-display.js'
import { matchesMeshNodeQuery, useMeshClusterData } from '../model/useMeshClusterData.js'

export interface MeshClusterPageProps {
  readonly locale: string
  readonly onOpenNode?: (nodeId: string, displayName?: string, tab?: 'overview' | 'sync') => void
  readonly notifications?: NotificationCenter | undefined
}

/**
 * Dedicated `连接 / 节点与设备` (`/manager/mesh`) entity-list page.
 * Follows the unified `1000px` browse standard (`模型服务` / `已安装`):
 * 1. Top `SearchToolbar` with search input, compact zone filter, and compact `+` `IconButton`;
 * 2. Clean list of connected nodes & devices navigating into `← 节点与设备 / <节点名>`.
 */
export function MeshClusterPage({ locale, onOpenNode, notifications }: MeshClusterPageProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const {
    loading,
    canManage,
    effectiveTopology,
    allZoneIds,
    edgeByTarget,
    loadAll,
    setTopologyGraph,
    notify,
  } = useMeshClusterData(notifications)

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

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredNodes = useMemo(() => {
    const nodes = effectiveTopology?.nodes ?? []
    return nodes.filter(node => {
      if (selectedZone !== 'all' && !node.zoneIds.includes(selectedZone as MeshZoneId)) return false
      return matchesMeshNodeQuery(node, edgeByTarget.get(node.nodeId), normalizedQuery)
    })
  }, [edgeByTarget, effectiveTopology, normalizedQuery, selectedZone])

  const defaultInviteZone: MeshZoneId = selectedZone !== 'all'
    ? (selectedZone as MeshZoneId)
    : (allZoneIds[0] as MeshZoneId | undefined) ?? 'zone:default'

  return (
    <section
      ref={pageRef}
      className="cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse cxh-tdesign-root cxm-page"
      aria-label={t('mesh.collection-label')}
      data-settings-layout="browse"
      data-mesh-cluster-page="true"
    >
      <SearchToolbar
        value={query}
        onChange={setQuery}
        aria-label={t('mesh.search-label')}
        placeholder={t('mesh.search-placeholder')}
        toolbarLabel={t('mesh.collection-label')}
        trailing={
          <div className="cxm-toolbar-controls">
            {allZoneIds.length > 0
              ? (
                <span ref={zoneSelectRef} className="cxm-zone-select-seat" data-mesh-zone-filter="true">
                  <Select
                    className="cxh-select-field cxr-ui-filter-control cxm-zone-select"
                    size="small"
                    autoWidth
                    value={selectedZone}
                    options={zoneOptions}
                    prefixIcon={<HostIcon token="host:cluster" surfaceToken="host:cluster" size={14} />}
                    onChange={next => setSelectedZone(String(next ?? 'all'))}
                  />
                </span>
              )
              : null}
            {canManage
              ? (
                <ActionGroup className="cxm-toolbar-actions">
                  <IconButton
                    tag="button"
                    icon="add"
                    label={t('mesh.topology.addNode')}
                    data-mesh-topology-add-btn="true"
                    onClick={() => setAddDialogOpen(true)}
                  />
                </ActionGroup>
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
          : filteredNodes.length === 0
          ? (
            <EmptyState
              family="plugins"
              icon="routes"
              state="search"
              title={t('mesh.peers.noMatches')}
              description={t('mesh.nodes.subtitle')}
            />
          )
          : (
            <div className="cxm-column" data-mesh-nodes-section="true">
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
