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
import { MeshTopologyGraph, type MeshTopologySelection } from '../components/MeshTopologyGraph.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'
import { matchesMeshNodeQuery, useMeshClusterData } from '../model/useMeshClusterData.js'

export interface MeshTopologyPageProps {
  readonly locale: string
  readonly onOpenNode?: (nodeId: string, displayName?: string, tab?: 'overview' | 'sync') => void
  readonly onAddNode?: () => void
  readonly notifications?: NotificationCenter | undefined
}

/**
 * Dedicated `连接 / 拓扑概览` (`/manager/mesh/topology`) interactive topology canvas page.
 * Gives `PanZoomCanvas` generous full-height viewport space with compact top search/highlight,
 * isolation-zone filter, and `+` navigation into the dedicated Add/Pair Node secondary page;
 * clicking any node or link navigates cleanly into its secondary detail page with back breadcrumb
 * returning to `拓扑概览`.
 */
export function MeshTopologyPage({ locale, onOpenNode, onAddNode, notifications }: MeshTopologyPageProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const {
    loading,
    canManage,
    effectiveTopology,
    allZoneIds,
    edgeByTarget,
  } = useMeshClusterData(notifications)

  const [query, setQuery] = useState('')
  const [selectedZone, setSelectedZone] = useState<string>('all')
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
  const matchedNodeIds = useMemo<ReadonlySet<string> | null>(() => {
    if (!normalizedQuery || !effectiveTopology) return null
    const matches = new Set<string>()
    for (const node of effectiveTopology.nodes) {
      if (selectedZone !== 'all' && !node.zoneIds.includes(selectedZone as MeshZoneId)) continue
      if (matchesMeshNodeQuery(node, edgeByTarget.get(node.nodeId), normalizedQuery)) {
        matches.add(node.nodeId)
      }
    }
    return matches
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

  return (
    <section
      ref={pageRef}
      className="cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse cxh-tdesign-root cxm-page cxm-topology-page"
      aria-label={t('mesh.topology.collectionLabel')}
      data-settings-layout="browse"
      data-mesh-topology-page="true"
    >
      <SearchToolbar
        value={query}
        onChange={setQuery}
        aria-label={t('mesh.search-label')}
        placeholder={t('mesh.topology.searchPlaceholder')}
        toolbarLabel={t('mesh.topology.collectionLabel')}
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
                    prefixIcon={<HostIcon token="host:nodes" surfaceToken="host:nodes" size={14} />}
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
                    onClick={() => onAddNode?.()}
                  />
                </ActionGroup>
              )
              : null}
          </div>
        }
      />

      <div className="cxm-topology-viewport" data-mesh-topology-results="true">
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
            <MeshTopologyGraph
              locale={locale}
              graph={effectiveTopology}
              selectedZone={selectedZone}
              selection={null}
              onSelect={handleTopologySelect}
              canManage={false}
              fullHeight
              matchedNodeIds={matchedNodeIds}
            />
          )}
      </div>
    </section>
  )
}
