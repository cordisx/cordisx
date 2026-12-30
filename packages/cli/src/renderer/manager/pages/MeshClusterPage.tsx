import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Select } from 'tdesign-react/es/select/index.js'
import type { MeshZoneId } from '../../../mesh/protocol-v1.js'
import type {
  MeshFleetBatchNodeEntry,
  MeshFleetUpdateBatch,
  MeshFleetUpdateStatusResponse,
  MeshNodeUpdateStatus,
} from '../../../mesh/system-update-types.js'
import { isNewerSemver } from '../../../mesh/system-update-types.js'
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
import {
  MeshBatchUpdateBar,
  MeshNodeUpdateProgressPill,
  meshUpdateUnsupportedCopyKey,
} from '../components/MeshBatchUpdateBar.js'
import { DeviceGlyphSvg } from '../components/MeshTopologyGraph.js'
import { transportKindLabel } from '../components/MeshTopologyInspector.js'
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
  readonly onAddNode?: () => void
  readonly notifications?: NotificationCenter | undefined
}

/**
 * Dedicated `连接 / 节点与设备` (`/manager/mesh`) entity-list page.
 * Follows the unified `1000px` browse standard (`模型服务` / `已安装`):
 * 1. Top `SearchToolbar` with search input, compact zone filter, and compact `+` `IconButton`;
 * 2. Clean list of connected nodes & devices navigating into `← 节点与设备 / <节点名>`.
 */
export function MeshClusterPage({ locale, onOpenNode, onAddNode, notifications }: MeshClusterPageProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const {
    loading,
    canManage,
    effectiveTopology,
    allZoneIds,
    edgeByTarget,
    loadAll,
    notify,
  } = useMeshClusterData(notifications)

  const [query, setQuery] = useState('')
  const [selectedZone, setSelectedZone] = useState<string>('all')
  const [batchMode, setBatchMode] = useState(false)
  const [probingUpdates, setProbingUpdates] = useState(false)
  const [fleetUpdateStatus, setFleetUpdateStatus] = useState<MeshFleetUpdateStatusResponse | null>(null)
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(() => new Set())
  const [updateHost, setUpdateHost] = useState(true)
  const [updatePlugins, setUpdatePlugins] = useState(true)
  const [activeBatch, setActiveBatch] = useState<MeshFleetUpdateBatch | null>(null)
  const [startingBatch, setStartingBatch] = useState(false)
  const pageRef = useRef<HTMLElement>(null)
  const zoneSelectRef = useRef<HTMLSpanElement>(null)
  const zoneFilterLabel = t('mesh.filter.allZones')

  const probeFleetUpdates = useCallback(async () => {
    setProbingUpdates(true)
    try {
      const res = await fetch('/api/mesh/updates/status', { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as MeshFleetUpdateStatusResponse
        if (data?.ok && Array.isArray(data.nodes)) setFleetUpdateStatus(data)
      }
    } catch {
      // Best-effort probe; UI still renders current node versions from topology.
    } finally {
      setProbingUpdates(false)
    }
  }, [])

  const updateStatusByNode = useMemo(() => {
    const map = new Map<string, MeshNodeUpdateStatus>()
    for (const item of fleetUpdateStatus?.nodes ?? []) map.set(item.nodeId, item)
    return map
  }, [fleetUpdateStatus])

  const batchEntryByNode = useMemo(() => {
    const map = new Map<string, MeshFleetBatchNodeEntry>()
    for (const item of activeBatch?.nodes ?? []) map.set(item.nodeId, item)
    return map
  }, [activeBatch])

  const batchRunning = startingBatch || activeBatch?.status === 'running'

  useEffect(() => {
    if (!activeBatch || activeBatch.status !== 'running') return
    let cancelled = false
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch(`/api/mesh/updates/batches/${encodeURIComponent(activeBatch.batchId)}`, {
          credentials: 'same-origin',
        })
        if (!res.ok || cancelled) return
        const data = await res.json() as { readonly ok: boolean; readonly batch?: MeshFleetUpdateBatch }
        if (!data.ok || !data.batch || cancelled) return
        setActiveBatch(data.batch)
        if (data.batch.status !== 'running') {
          window.clearInterval(timer)
          void loadAll(true)
          void probeFleetUpdates()
          if (data.batch.status === 'completed') notify('success', t('mesh.update.batchCompleted'))
          else if (data.batch.status === 'partial-failure') notify('info', t('mesh.update.batchPartialFailure'))
          else notify('error', t('mesh.update.batchFailed'))
        }
      } catch {
        // Ignore transient poll drop while local/peer restarts.
      }
    }, 2_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeBatch, loadAll, notify, probeFleetUpdates, t])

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

  const updatableNodeIds = useMemo(() => {
    return filteredNodes
      .filter(node => {
        if (node.health === 'offline') return false
        const status = updateStatusByNode.get(node.nodeId)
        return status ? status.updateSupported : true
      })
      .map(n => n.nodeId)
  }, [filteredNodes, updateStatusByNode])

  const handleToggleBatchMode = useCallback(() => {
    setBatchMode(prev => {
      const next = !prev
      if (next) void probeFleetUpdates()
      else setSelectedNodeIds(new Set())
      return next
    })
  }, [probeFleetUpdates])

  const handleToggleSelectNode = useCallback((nodeId: string) => {
    setSelectedNodeIds(prev => {
      const next = new Set(prev)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }, [])

  const handleRunUpdate = useCallback(async (nodeIds: readonly string[]) => {
    if (nodeIds.length === 0 || (!updateHost && !updatePlugins)) return
    setStartingBatch(true)
    try {
      const res = await fetch('/api/mesh/updates/run', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          nodeIds,
          updateHost,
          updatePlugins,
          restartService: true,
        }),
      })
      if (!res.ok) {
        notify('error', t('mesh.update.requestFailed'))
        return
      }
      const data = await res.json() as { readonly ok: boolean; readonly batch?: MeshFleetUpdateBatch }
      if (data.ok && data.batch) {
        setActiveBatch(data.batch)
      }
    } catch {
      notify('error', t('mesh.update.requestFailed'))
    } finally {
      setStartingBatch(false)
    }
  }, [notify, t, updateHost, updatePlugins])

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
                  <button
                    type="button"
                    className="cxm-batch-toggle-btn"
                    aria-pressed={batchMode}
                    data-mesh-batch-update-toggle="true"
                    onClick={handleToggleBatchMode}
                  >
                    {t('mesh.update.toggleBatch')}
                  </button>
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
              {batchMode
                ? (
                  <MeshBatchUpdateBar
                    t={t}
                    selectedCount={selectedNodeIds.size}
                    updatableCount={updatableNodeIds.length}
                    latestHostVersion={fleetUpdateStatus?.latestHostVersion ?? null}
                    probing={probingUpdates}
                    updateHost={updateHost}
                    updatePlugins={updatePlugins}
                    running={batchRunning}
                    onChangeUpdateHost={setUpdateHost}
                    onChangeUpdatePlugins={setUpdatePlugins}
                    onSelectAll={() => setSelectedNodeIds(new Set(updatableNodeIds))}
                    onClearSelection={() => setSelectedNodeIds(new Set())}
                    onRun={() => void handleRunUpdate([...selectedNodeIds])}
                    onClose={() => {
                      setBatchMode(false)
                      setSelectedNodeIds(new Set())
                    }}
                  />
                )
                : null}
              <div className="cxm-node-list" role="list" data-mesh-node-list="true">
                {filteredNodes.map(node => {
                  const edge = edgeByTarget.get(node.nodeId)
                  const updateStatus = updateStatusByNode.get(node.nodeId)
                  const batchEntry = batchEntryByNode.get(node.nodeId)
                  const latestVer = fleetUpdateStatus?.latestHostVersion
                  const hasUpgrade = Boolean(latestVer && isNewerSemver(latestVer, node.cordisxVersion))
                  const isOffline = node.health === 'offline'
                  const selectable = !isOffline && (updateStatus ? updateStatus.updateSupported : true)
                  const selected = selectedNodeIds.has(node.nodeId)
                  const rowContent = (
                    <>
                      {batchMode
                        ? (
                          <span className="cxm-node-checkbox">
                            <input
                              type="checkbox"
                              checked={selected}
                              disabled={!selectable || batchRunning}
                              aria-label={node.displayName}
                              onClick={e => e.stopPropagation()}
                              onChange={() => handleToggleSelectNode(node.nodeId)}
                            />
                          </span>
                        )
                        : null}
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
                          {node.cordisxVersion
                            ? (
                              <span
                                className="cxm-pill"
                                data-tone={hasUpgrade ? 'warning' : undefined}
                                title={hasUpgrade ? t('mesh.update.upgradeAvailable') : undefined}
                                data-mesh-node-version={node.cordisxVersion}
                              >
                                {`v${node.cordisxVersion}`}
                              </span>
                            )
                            : null}
                          {batchMode && !selectable
                            ? (
                              <span className="cxm-tag">
                                {t(meshUpdateUnsupportedCopyKey(
                                  isOffline ? 'peer-offline' : updateStatus?.unsupportedReason,
                                ))}
                              </span>
                            )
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
                      {batchEntry
                        ? (
                          <MeshNodeUpdateProgressPill
                            entry={batchEntry}
                            t={t}
                            {...(canManage && !batchRunning
                              ? { onRetry: (id: string) => void handleRunUpdate([id]) }
                              : {})}
                          />
                        )
                        : null}
                      {!batchMode
                        ? (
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
                        )
                        : null}
                    </>
                  )
                  return batchMode
                    ? (
                      <div
                        key={node.nodeId}
                        role="listitem"
                        className={`cxm-node-row cxm-node-row--selectable${selected ? ' cxm-node-row--selected' : ''}${
                          selectable ? '' : ' cxm-node-row--disabled'
                        }`}
                        data-mesh-node-row={node.nodeId}
                        data-mesh-self-row={node.isSelf ? 'true' : undefined}
                        aria-disabled={!selectable}
                        onClick={() => {
                          if (selectable && !batchRunning) handleToggleSelectNode(node.nodeId)
                        }}
                      >
                        {rowContent}
                      </div>
                    )
                    : (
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
                        {rowContent}
                      </button>
                    )
                })}
              </div>
            </div>
          )}
      </ManagerBrowseResults>
    </section>
  )
}
