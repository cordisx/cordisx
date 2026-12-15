import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type {
  MeshDesiredStateDiffEntry,
  MeshDesiredStatePlan,
  MeshDesiredStateZoneStatus,
} from '../../../mesh/desired-state-types.js'
import type { MeshSharedModelServiceDescriptor } from '../../../mesh/model-proxy.js'
import type {
  MeshControlDirection,
  MeshNodeDescriptor,
  MeshStatusResponse,
  MeshZoneId,
} from '../../../mesh/protocol-v1.js'
import {
  MESH_BUILTIN_TRANSPORT_KINDS,
  MESH_DEVICE_KINDS,
  type MeshDeviceKind,
  type MeshTopologyEdge,
  type MeshTopologyGraphResponse,
  type MeshTopologyNode,
  type MeshTransportKind,
} from '../../../mesh/topology-types.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostDialog } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { managerCopy, productLocale } from '../../ui-copy.js'
import { writeTextToClipboard } from '../clipboard.js'
import { type ManagerTab, ManagerTabs } from '../components/ManagerTabs.js'
import { buildFallbackTopologyGraph, DeviceGlyphSvg } from '../components/MeshTopologyGraph.js'
import { transportKindLabel } from '../components/MeshTopologyInspector.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'

type NodeDetailTab = 'overview' | 'sync'

interface MeshSyncStatusApiResponse {
  readonly ok: boolean
  readonly zones?: readonly MeshDesiredStateZoneStatus[]
}

interface MeshModelProxyListApiResponse {
  readonly ok: boolean
  readonly localExports?: readonly (MeshSharedModelServiceDescriptor & {
    readonly allowedZones?: readonly MeshZoneId[]
  })[]
  readonly remoteServices?: readonly MeshSharedModelServiceDescriptor[]
}

interface MeshPlanApiResponse {
  readonly ok: boolean
  readonly plans?: readonly MeshDesiredStatePlan[]
  readonly message?: string
}

function parseHlcTimestampMs(hlc: string | undefined): number | undefined {
  if (!hlc) return undefined
  const prefix = hlc.split(':', 1)[0]
  if (!prefix || !/^\d{13}$/u.test(prefix)) return undefined
  const ms = Number.parseInt(prefix, 10)
  return Number.isFinite(ms) ? ms : undefined
}

function formatRelativeTime(ms: number | undefined, zh: boolean): string {
  if (!ms || !Number.isFinite(ms)) return zh ? '未知' : 'Unknown'
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1_000))
  if (diffSec < 15) return zh ? '刚刚' : 'Just now'
  if (diffSec < 60) return zh ? `${diffSec} 秒前` : `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return zh ? `${diffHr} 小时前` : `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return zh ? `${diffDay} 天前` : `${diffDay}d ago`
}

function formatDiffValue(value: unknown): string {
  if (value === undefined) return '∅'
  if (typeof value === 'string') return value.length > 48 ? `"${value.slice(0, 45)}…"` : `"${value}"`
  const serialized = JSON.stringify(value)
  return serialized.length > 64 ? `${serialized.slice(0, 61)}…` : serialized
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

function diffActionTone(action: MeshDesiredStateDiffEntry['action']): 'success' | 'warning' | 'danger' | 'primary' {
  if (action === 'add') return 'success'
  if (action === 'remove') return 'danger'
  if (action === 'update') return 'primary'
  return 'warning'
}

export interface MeshNodeDetailPageProps {
  readonly nodeId: string
  readonly initialDisplayName?: string
  readonly initialTab?: NodeDetailTab
  readonly locale: string
  readonly onBack: () => void
  readonly notifications?: NotificationCenter | undefined
}

/**
 * Secondary Node Detail page (`← 节点集群 / <节点名>`).
 * Uses real-time auto-save `SchemaForm` for device metadata, link carrier, isolation policy,
 * and exported scopes, plus Desired-State Sync, shared proxied models, and peer revocation.
 */
export function MeshNodeDetailPage({
  nodeId,
  initialTab = 'overview',
  locale,
  onBack,
  notifications,
}: MeshNodeDetailPageProps) {
  const zh = productLocale(locale) === 'zh-CN'
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])

  const [tab, setTab] = useState<NodeDetailTab>(initialTab)
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<MeshStatusResponse | null>(null)
  const [topologyGraph, setTopologyGraph] = useState<MeshTopologyGraphResponse | null>(null)
  const [canManage, setCanManage] = useState(true)
  const [syncZones, setSyncZones] = useState<readonly MeshDesiredStateZoneStatus[]>([])
  const [syncAdminDenied, setSyncAdminDenied] = useState(false)
  const [localExports, setLocalExports] = useState<
    readonly (MeshSharedModelServiceDescriptor & { readonly allowedZones?: readonly MeshZoneId[] })[]
  >([])
  const [remoteServices, setRemoteServices] = useState<readonly MeshSharedModelServiceDescriptor[]>([])
  const [plansByZone, setPlansByZone] = useState<Readonly<Record<string, MeshDesiredStatePlan>>>({})
  const [planningZone, setPlanningZone] = useState<string | null>(null)
  const [applyingZone, setApplyingZone] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState(false)
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false)
  const [revoking, setRevoking] = useState(false)

  // Local optimistic form drafts for instant real-time auto-save
  const [draftLink, setDraftLink] = useState<Record<string, unknown>>({})
  const [draftScopes, setDraftScopes] = useState<Record<string, unknown>>({})
  const pageRef = useRef<HTMLElement>(null)
  const saveSeqRef = useRef(0)

  useLayoutEffect(() => {
    const el = pageRef.current
    if (!el) return
    const theme = new HostThemeProjection(el.ownerDocument)
    const detach = theme.attach(el)
    return () => {
      detach()
      theme.dispose()
    }
  }, [loading, nodeId])

  const notify = useCallback((type: 'success' | 'error' | 'info', message: string) => {
    const bound = notifications?.bind({
      key: 'host:mesh-node-detail',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.mesh-node-detail', type, message })
    bound?.dispose()
  }, [notifications])

  const loadAll = useCallback(async (isRefresh = false) => {
    if (!isRefresh) setLoading(true)
    try {
      const [statusRes, syncRes, proxyRes, topoRes] = await Promise.all([
        fetch('/api/mesh/status', { credentials: 'same-origin' }),
        fetch('/api/mesh/sync/status', { credentials: 'same-origin' }),
        fetch('/api/mesh/model-proxy/services', { credentials: 'same-origin' }),
        fetch('/api/mesh/topology', { credentials: 'same-origin' }),
      ])
      if (statusRes.ok) {
        setStatus(await statusRes.json() as MeshStatusResponse)
      } else {
        setStatus(null)
      }
      if (syncRes.ok) {
        const data = await syncRes.json() as MeshSyncStatusApiResponse
        setSyncZones(data.zones ?? [])
        setSyncAdminDenied(false)
      } else if (syncRes.status === 403) {
        setSyncZones([])
        setSyncAdminDenied(true)
      }
      if (proxyRes.ok) {
        const data = await proxyRes.json() as MeshModelProxyListApiResponse
        setLocalExports(data.localExports ?? [])
        setRemoteServices(data.remoteServices ?? [])
      }
      if (topoRes.ok) {
        const data = await topoRes.json() as MeshTopologyGraphResponse
        if (data && data.ok && Array.isArray(data.nodes)) {
          setTopologyGraph(data)
          setCanManage(true)
        }
      } else if (topoRes.status === 403) {
        setTopologyGraph(null)
        setCanManage(false)
      } else {
        setTopologyGraph(null)
      }
    } catch {
      setStatus(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab, nodeId])

  useEffect(() => {
    void loadAll(false)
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
  }, [loadAll, nodeId])

  const effectiveGraph = useMemo<MeshTopologyGraphResponse | null>(() => {
    if (topologyGraph) return topologyGraph
    if (!status) return null
    return buildFallbackTopologyGraph(status, localExports, remoteServices)
  }, [localExports, remoteServices, status, topologyGraph])

  const node: MeshTopologyNode | undefined = useMemo(
    () => effectiveGraph?.nodes.find(item => item.nodeId === nodeId),
    [effectiveGraph, nodeId],
  )
  const edge: MeshTopologyEdge | undefined = useMemo(
    () => effectiveGraph?.edges.find(item => item.targetNodeId === nodeId),
    [effectiveGraph, nodeId],
  )
  const reachability = useMemo(
    () => effectiveGraph?.reachability.find(item => item.toNodeId === nodeId),
    [effectiveGraph, nodeId],
  )
  const nodeNameById = useMemo(
    () => new Map((effectiveGraph?.nodes ?? []).map(n => [n.nodeId, n.displayName])),
    [effectiveGraph],
  )

  useEffect(() => {
    if (!node) return
    const scopes = new Set(edge?.exportScopes ?? node.linkPolicy?.exportScopes ?? [])
    setDraftLink({
      deviceKind: node.deviceKind,
      transportKind: edge?.transportKind ?? 'http',
      controlDirection: edge?.controlDirection ?? node.linkPolicy?.controlDirection ?? 'mutual',
      relayMembership: edge?.relayMembership ?? node.linkPolicy?.relayMembership ?? true,
    })
    setDraftScopes({
      'model-proxy': scopes.has('model-proxy'),
      tasks: scopes.has('tasks'),
      sync: scopes.has('sync'),
      sessions: scopes.has('sessions'),
    })
  }, [edge, node])

  const persistTopologyPatch = useCallback(async (
    nextLink: Record<string, unknown>,
    nextScopes: Record<string, unknown>,
  ) => {
    if (!node || !canManage) return
    const seq = ++saveSeqRef.current
    const zoneId: MeshZoneId = edge?.zoneId ?? node.primaryZoneId
    const enabledScopes = (['model-proxy', 'tasks', 'sync', 'sessions'] as const).filter(
      key => Boolean(nextScopes[key]),
    )
    const payload: Record<string, unknown> = {
      nodeId: node.nodeId,
      deviceKind: String(nextLink.deviceKind ?? node.deviceKind) as MeshDeviceKind,
      ...(!node.isSelf
        ? {
          zoneId,
          transportKind: String(nextLink.transportKind ?? edge?.transportKind ?? 'http') as MeshTransportKind,
          controlDirection: String(nextLink.controlDirection ?? 'mutual') as MeshControlDirection,
          relayMembership: Boolean(nextLink.relayMembership),
          exportScopes: [...new Set([zoneId, ...enabledScopes])],
        }
        : {}),
    }
    try {
      const res = await fetch('/api/mesh/topology/link', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (seq !== saveSeqRef.current) return
      const data = await res.json().catch(() => ({ ok: false })) as {
        ok?: boolean
        message?: string
        topology?: MeshTopologyGraphResponse
      }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.topology.policyFailed'))
        return
      }
      if (data.topology) setTopologyGraph(data.topology)
      notify('success', t('mesh.topology.policySaved'))
    } catch {
      if (seq === saveSeqRef.current) notify('error', t('mesh.topology.policyFailed'))
    }
  }, [canManage, edge, node, notify, t])

  const linkFormFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    if (!node) return []
    const transportList: string[] = [...MESH_BUILTIN_TRANSPORT_KINDS]
    const currentCarrier = String(draftLink.transportKind ?? edge?.transportKind ?? 'http')
    if (currentCarrier && !transportList.includes(currentCarrier)) {
      transportList.push(currentCarrier)
    }
    const connectionGroup = {
      id: 'connection',
      title: t('mesh.detail.connectionTitle'),
      description: t('mesh.detail.connectionSubtitle'),
    }
    const base: SchemaFormFieldV1[] = [
      {
        key: 'deviceKind',
        type: 'select',
        label: t('mesh.topology.deviceKind'),
        icon: 'host:tags',
        group: connectionGroup,
        disabled: !canManage,
        options: MESH_DEVICE_KINDS.map(kind => ({ value: kind, label: t(deviceKindCopyKey(kind)) })),
      },
    ]
    if (!node.isSelf) {
      base.push(
        {
          key: 'transportKind',
          type: 'select',
          label: t('mesh.topology.transportKind'),
          icon: 'host:info',
          group: connectionGroup,
          disabled: !canManage,
          options: transportList.map(kind => ({
            value: kind,
            label: transportKindLabel(kind as MeshTransportKind, locale),
          })),
        },
        {
          key: 'controlDirection',
          type: 'select',
          label: t('mesh.topology.controlDirection'),
          icon: 'host:settings',
          group: connectionGroup,
          disabled: !canManage,
          options: [
            { value: 'mutual', label: t('mesh.direction.mutual') },
            { value: 'manage-outbound', label: t('mesh.direction.manage-outbound') },
            { value: 'managed-inbound', label: t('mesh.direction.managed-inbound') },
            { value: 'observe-only', label: t('mesh.direction.observe-only') },
          ],
        },
        {
          key: 'relayMembership',
          type: 'boolean',
          label: t('mesh.topology.relayMembership'),
          description: t('mesh.topology.relayHint'),
          icon: 'host:key',
          group: connectionGroup,
          disabled: !canManage,
        },
      )
    }
    return base
  }, [canManage, draftLink.transportKind, edge?.transportKind, locale, node, t])

  const scopeFormFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    if (!node || node.isSelf) return []
    const scopesGroup = {
      id: 'scopes',
      title: t('mesh.detail.exportTitle'),
      description: t('mesh.detail.exportSubtitle'),
    }
    return [
      {
        key: 'model-proxy',
        type: 'boolean',
        label: t('mesh.detail.scopeModelProxy'),
        icon: 'host:key',
        group: scopesGroup,
        disabled: !canManage,
      },
      {
        key: 'tasks',
        type: 'boolean',
        label: t('mesh.detail.scopeTasks'),
        icon: 'host:settings',
        group: scopesGroup,
        disabled: !canManage,
      },
      {
        key: 'sync',
        type: 'boolean',
        label: t('mesh.detail.scopeSync'),
        icon: 'host:reset',
        group: scopesGroup,
        disabled: !canManage,
      },
      {
        key: 'sessions',
        type: 'boolean',
        label: t('mesh.detail.scopeSessions'),
        icon: 'host:files',
        group: scopesGroup,
        disabled: !canManage,
      },
    ]
  }, [canManage, node, t])

  const nodeModels = useMemo(() => {
    const all = [
      ...localExports.map(svc => ({ svc, originKind: 'local' as const })),
      ...remoteServices.map(svc => ({ svc, originKind: 'remote' as const })),
    ]
    return all.filter(item => item.svc.originNodeId === nodeId)
  }, [localExports, nodeId, remoteServices])

  const nodeSyncZones = useMemo(() => {
    if (!node) return []
    const zoneSet = new Set(node.zoneIds)
    return syncZones.filter(z => zoneSet.has(z.zoneId))
  }, [node, syncZones])

  const handlePlan = useCallback(async (zoneId: MeshZoneId) => {
    setPlanningZone(zoneId)
    try {
      const res = await fetch('/api/mesh/sync/plan', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ zoneId }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as MeshPlanApiResponse
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.sync.planFailed'))
        return
      }
      setPlansByZone(prev => {
        const next = { ...prev }
        for (const plan of data.plans ?? []) next[plan.zoneId] = plan
        return next
      })
    } catch {
      notify('error', t('mesh.sync.planFailed'))
    } finally {
      setPlanningZone(null)
    }
  }, [notify, t])

  const handleApply = useCallback(async (zoneId: MeshZoneId) => {
    setApplyingZone(zoneId)
    try {
      const res = await fetch('/api/mesh/sync/apply', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ zoneId }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as { ok?: boolean; message?: string }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.sync.applyFailed'))
        return
      }
      notify('success', t('mesh.sync.applySuccess'))
      await loadAll(true)
      await handlePlan(zoneId)
    } catch {
      notify('error', t('mesh.sync.applyFailed'))
    } finally {
      setApplyingZone(null)
    }
  }, [handlePlan, loadAll, notify, t])

  const handleRollback = useCallback(async (zoneId: MeshZoneId) => {
    setApplyingZone(zoneId)
    try {
      const res = await fetch('/api/mesh/sync/rollback', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ zoneId }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as { ok?: boolean; message?: string }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.sync.applyFailed'))
        return
      }
      notify('info', t('mesh.sync.rollbackSuccess'))
      await loadAll(true)
    } catch {
      notify('error', t('mesh.sync.applyFailed'))
    } finally {
      setApplyingZone(null)
    }
  }, [loadAll, notify, t])

  const handleRevoke = useCallback(async () => {
    if (!node || node.isSelf) return
    setRevoking(true)
    const zoneId = edge?.zoneId ?? node.primaryZoneId
    try {
      const res = await fetch(
        `/api/mesh/topology/peer/${encodeURIComponent(node.nodeId)}?zoneId=${encodeURIComponent(zoneId)}`,
        {
          method: 'DELETE',
          credentials: 'same-origin',
        },
      )
      const data = await res.json().catch(() => ({ ok: false })) as { ok?: boolean; message?: string }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.topology.disconnectFailed'))
        return
      }
      setConfirmRevokeOpen(false)
      notify('info', t('mesh.topology.disconnected'))
      onBack()
    } catch {
      notify('error', t('mesh.topology.disconnectFailed'))
    } finally {
      setRevoking(false)
    }
  }, [edge?.zoneId, node, notify, onBack, t])

  const handleCopyNodeId = useCallback(async () => {
    if (!node) return
    await writeTextToClipboard(node.nodeId)
    setCopiedId(true)
    setTimeout(() => setCopiedId(false), 1_600)
  }, [node])

  const tabs = useMemo<readonly ManagerTab<NodeDetailTab>[]>(() => [
    { id: 'overview', label: t('mesh.detail.tabOverview'), icon: 'overview' },
    { id: 'sync', label: t('mesh.detail.tabSync'), icon: 'configuration' },
  ], [t])

  const hopSummary = reachability
    ? reachability.hops.map(id => nodeNameById.get(id) ?? id.slice(0, 12)).join(' → ')
    : (node?.displayName ?? '')
  const lastHbMs = parseHlcTimestampMs(node?.lastSeenHlc)

  return (
    <section
      ref={pageRef}
      className="cxr-page cxr-settings-column--form cxh-tdesign-root cxm-detail-page"
      aria-label={node?.displayName}
      data-mesh-node-detail-page="true"
      data-mesh-detail-node-id={node?.nodeId}
    >
      {loading
        ? <LoadingState variant="page" delayed label={managerCopy(locale, 'manager.content.loading')} />
        : !node
        ? (
          <EmptyState
            family="plugins"
            icon="routes"
            state="empty"
            title={t('mesh.detail.notFoundTitle')}
            description={t('mesh.detail.notFoundDesc')}
            action={{ label: t('mesh.detail.backToCluster'), onClick: onBack, variant: 'primary' }}
          />
        )
        : (
          <>
            {/* Compact Node Summary Header */}
            <header className="cxm-detail-summary" data-mesh-detail-summary="true">
              <div className="cxm-detail-summary-lead">
                <div className="cxm-detail-summary-icon">
                  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                    <DeviceGlyphSvg kind={node.deviceKind} />
                  </svg>
                  <span
                    className="cxm-node-row-status-dot"
                    style={{ backgroundColor: healthDotColor(node.health) }}
                  />
                </div>
                <div className="cxm-detail-summary-copy">
                  <div className="cxm-detail-summary-title">
                    <span>{node.displayName}</span>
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
                  </div>
                  <div className="cxm-code-row">
                    <code className="cxm-code" data-mesh-detail-node-code="true">{node.nodeId}</code>
                    <IconButton
                      tag="button"
                      icon="copy"
                      label={copiedId ? t('mesh.action.copied') : t('mesh.action.copyNodeId')}
                      onClick={() => void handleCopyNodeId()}
                    />
                    {node.zoneIds.map(zId => (
                      <span key={zId} className="cxm-tag">
                        {zId}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            </header>

            <ManagerTabs label={t('mesh.detail.tabsLabel')} tabs={tabs} value={tab} onChange={setTab} />

            {tab === 'overview'
              ? (
                <div className="cxm-detail-body" data-mesh-detail-tab="overview">
                  {/* Real-time auto-save SchemaForm for device & connection settings */}
                  <SchemaForm
                    identity={`mesh-node-link-${node.nodeId}`}
                    locale={locale}
                    fields={linkFormFields}
                    value={draftLink}
                    hideFooter
                    onChange={snapshot => {
                      const next = snapshot.value as Record<string, unknown>
                      setDraftLink(next)
                      void persistTopologyPatch(next, draftScopes)
                    }}
                  />

                  {/* Runtime & Reachability Info */}
                  <section className="cxm-section">
                    <header className="cxm-section-head">
                      <div className="cxm-section-heading">
                        <h3 className="cxm-section-title">{t('mesh.detail.runtimeInfoTitle')}</h3>
                      </div>
                    </header>
                    <article className="cxm-card">
                      <div className="cxm-meta-grid">
                        <div className="cxm-meta-item">
                          <span className="cxm-meta-label">{t('mesh.topology.reachability')}</span>
                          <span className="cxm-meta-value" data-mesh-detail-hops="true">{hopSummary}</span>
                        </div>
                        <div className="cxm-meta-item">
                          <span className="cxm-meta-label">{t('mesh.identity.platform')}</span>
                          <span className="cxm-meta-value">{`${node.platform} · v${node.cordisxVersion}`}</span>
                        </div>
                        <div className="cxm-meta-item">
                          <span className="cxm-meta-label">{t('mesh.identity.endpoints')}</span>
                          <span className="cxm-meta-value">{node.endpointUrl ?? '—'}</span>
                        </div>
                        <div className="cxm-meta-item">
                          <span className="cxm-meta-label">{t('mesh.peers.lastHeartbeat')}</span>
                          <span className="cxm-meta-value">{formatRelativeTime(lastHbMs, zh)}</span>
                        </div>
                        <div className="cxm-meta-item">
                          <span className="cxm-meta-label">{t('mesh.peers.sessions')}</span>
                          <span className="cxm-meta-value">{String(node.activeSessionCount)}</span>
                        </div>
                        <div className="cxm-meta-item">
                          <span className="cxm-meta-label">{t('mesh.identity.meshId')}</span>
                          <code className="cxm-code">{effectiveGraph?.meshId ?? '—'}</code>
                        </div>
                      </div>
                    </article>
                  </section>

                  {/* Exposed Zero-Secret Proxied Models */}
                  <section className="cxm-section" data-mesh-detail-models="true">
                    <header className="cxm-section-head">
                      <div className="cxm-section-heading">
                        <h3 className="cxm-section-title">{t('mesh.proxy.title')}</h3>
                        <p className="cxm-section-subtitle">{t('mesh.proxy.subtitle')}</p>
                      </div>
                    </header>
                    {nodeModels.length === 0
                      ? (
                        <div className="cxm-empty-inline">
                          <HostIcon token="models-read" size={16} />
                          <span>{t('mesh.proxy.empty')}</span>
                        </div>
                      )
                      : (
                        <div className="cxm-card-grid">
                          {nodeModels.map(({ svc, originKind }) => (
                            <article
                              key={`${originKind}:${svc.serviceId}`}
                              className="cxm-card"
                              data-mesh-proxy-card={svc.serviceId}
                            >
                              <div className="cxm-card-head">
                                <div className="cxm-card-title-row">
                                  <span className="cxm-card-title">{svc.displayName}</span>
                                  <span className="cxm-pill" data-tone="success">
                                    {t('mesh.proxy.badgeZeroSecret')}
                                  </span>
                                  <span
                                    className="cxm-pill"
                                    data-tone={originKind === 'remote' ? 'primary' : undefined}
                                  >
                                    {originKind === 'remote'
                                      ? t('mesh.proxy.badgeRemote')
                                      : t('mesh.proxy.badgeLocalExport')}
                                  </span>
                                </div>
                                <code className="cxm-code">{svc.serviceId}</code>
                              </div>
                              <div className="cxm-meta-grid">
                                <div className="cxm-meta-item">
                                  <span className="cxm-meta-label">{t('mesh.proxy.protocols')}</span>
                                  <div className="cxm-tags">
                                    {svc.protocols.map(proto => <span key={proto} className="cxm-tag">{proto}</span>)}
                                  </div>
                                </div>
                                <div className="cxm-meta-item">
                                  <span className="cxm-meta-label">{t('mesh.proxy.models')}</span>
                                  <div className="cxm-tags">
                                    {svc.models.map(modelId => <span key={modelId} className="cxm-tag">{modelId}
                                    </span>)}
                                  </div>
                                </div>
                              </div>
                            </article>
                          ))}
                        </div>
                      )}
                  </section>

                  {/* Danger Zone (peer nodes only) */}
                  {!node.isSelf && canManage
                    ? (
                      <section className="cxm-section" data-mesh-detail-danger="true">
                        <div className="cxm-danger-card">
                          <div className="cxm-section-heading">
                            <h3 className="cxm-section-title">{t('mesh.detail.dangerTitle')}</h3>
                            <p className="cxm-section-subtitle">{t('mesh.detail.dangerDesc')}</p>
                          </div>
                          <Button
                            size="small"
                            theme="danger"
                            variant="outline"
                            data-mesh-detail-revoke-btn="true"
                            onClick={() => setConfirmRevokeOpen(true)}
                          >
                            {t('mesh.topology.disconnect')}
                          </Button>
                        </div>
                      </section>
                    )
                    : null}
                </div>
              )
              : (
                <div className="cxm-detail-body" data-mesh-detail-tab="sync">
                  {/* Exported Capability Scopes (peer nodes only, real-time auto-save SchemaForm) */}
                  {!node.isSelf
                    ? (
                      <SchemaForm
                        identity={`mesh-node-scopes-${node.nodeId}`}
                        locale={locale}
                        fields={scopeFormFields}
                        value={draftScopes}
                        hideFooter
                        onChange={snapshot => {
                          const next = snapshot.value as Record<string, unknown>
                          setDraftScopes(next)
                          void persistTopologyPatch(draftLink, next)
                        }}
                      />
                    )
                    : null}

                  {/* Desired-State Sync for this node's zone(s) */}
                  <section className="cxm-section" data-mesh-detail-sync="true">
                    <header className="cxm-section-head">
                      <div className="cxm-section-heading">
                        <h3 className="cxm-section-title">{t('mesh.sync.title')}</h3>
                        <p className="cxm-section-subtitle">{t('mesh.sync.subtitle')}</p>
                      </div>
                    </header>

                    {syncAdminDenied
                      ? (
                        <div className="cxm-empty-inline">
                          <HostIcon token="permissions" size={16} />
                          <span>{t('mesh.sync.adminOnly')}</span>
                        </div>
                      )
                      : nodeSyncZones.length === 0
                      ? (
                        <div className="cxm-empty-inline">
                          <HostIcon token="configuration" size={16} />
                          <span>{t('mesh.sync.notConfigured')}</span>
                        </div>
                      )
                      : (
                        <div className="cxm-card-grid">
                          {nodeSyncZones.map(zone => {
                            const plan = plansByZone[zone.zoneId]
                            const tone = zone.status === 'in-sync'
                              ? 'success'
                              : zone.status === 'drifted'
                              ? 'warning'
                              : 'primary'
                            const labelKey: MeshCopyKey = zone.status === 'in-sync'
                              ? 'mesh.sync.inSync'
                              : zone.status === 'drifted'
                              ? 'mesh.sync.drifted'
                              : 'mesh.sync.notConfigured'
                            return (
                              <article key={zone.zoneId} className="cxm-card" data-mesh-sync-zone={zone.zoneId}>
                                <div className="cxm-card-head">
                                  <div className="cxm-card-title-row">
                                    <span className="cxm-card-title">{zone.zoneId}</span>
                                    <span className="cxm-pill" data-tone={tone}>{t(labelKey)}</span>
                                    {zone.hasRollbackSnapshot
                                      ? <span className="cxm-pill">{t('mesh.sync.rollbackReady')}</span>
                                      : null}
                                  </div>
                                  <div className="cxm-section-actions">
                                    <Button
                                      size="small"
                                      variant="outline"
                                      data-mesh-sync-plan-btn="true"
                                      loading={planningZone === zone.zoneId}
                                      disabled={planningZone !== null || applyingZone !== null}
                                      onClick={() => void handlePlan(zone.zoneId)}
                                    >
                                      {planningZone === zone.zoneId ? t('mesh.action.planning') : t('mesh.action.plan')}
                                    </Button>
                                    {zone.hasRollbackSnapshot
                                      ? (
                                        <Button
                                          size="small"
                                          variant="outline"
                                          disabled={applyingZone !== null}
                                          onClick={() => void handleRollback(zone.zoneId)}
                                        >
                                          {t('mesh.action.rollback')}
                                        </Button>
                                      )
                                      : null}
                                    <Button
                                      size="small"
                                      theme="primary"
                                      data-mesh-sync-apply-btn="true"
                                      loading={applyingZone === zone.zoneId}
                                      disabled={zone.latestRevision === 0 || applyingZone !== null}
                                      onClick={() => void handleApply(zone.zoneId)}
                                    >
                                      {applyingZone === zone.zoneId
                                        ? t('mesh.action.applying')
                                        : t('mesh.action.apply')}
                                    </Button>
                                  </div>
                                </div>

                                <div className="cxm-meta-grid">
                                  <div className="cxm-meta-item">
                                    <span className="cxm-meta-label">{t('mesh.sync.revision')}</span>
                                    <span className="cxm-meta-value">
                                      {zone.latestRevision > 0 ? `#${zone.latestRevision}` : '—'}
                                    </span>
                                  </div>
                                  <div className="cxm-meta-item">
                                    <span className="cxm-meta-label">{t('mesh.sync.appliedRevision')}</span>
                                    <span className="cxm-meta-value">
                                      {zone.appliedRevision > 0 ? `#${zone.appliedRevision}` : '—'}
                                    </span>
                                  </div>
                                  <div className="cxm-meta-item">
                                    <span className="cxm-meta-label">{t('mesh.sync.signer')}</span>
                                    <code className="cxm-code">{zone.signerNodeId ?? '—'}</code>
                                  </div>
                                </div>

                                {zone.lockedKeys.length > 0
                                  ? (
                                    <div className="cxm-meta-item">
                                      <span className="cxm-meta-label">{t('mesh.sync.lockedKeys')}</span>
                                      <div className="cxm-tags">
                                        {zone.lockedKeys.map(key => <span key={key} className="cxm-tag">{key}</span>)}
                                      </div>
                                    </div>
                                  )
                                  : null}

                                {plan
                                  ? (
                                    <div className="cxm-diff-panel" data-mesh-plan-preview={zone.zoneId}>
                                      <span className="cxm-card-title">{t('mesh.sync.planResultTitle')}</span>
                                      {plan.diffs.length === 0
                                        ? <span className="cxm-section-subtitle">{t('mesh.sync.noDiffs')}</span>
                                        : (
                                          <div className="cxm-diff-list">
                                            {plan.diffs.map(diff => (
                                              <div key={`${diff.action}:${diff.path}`} className="cxm-diff-row">
                                                <span className="cxm-diff-path">
                                                  <span className="cxm-pill" data-tone={diffActionTone(diff.action)}>
                                                    {diff.action}
                                                  </span>
                                                  <span>{diff.path}</span>
                                                  <span className="cxm-tag">{diff.sourceLayer}</span>
                                                </span>
                                                <span className="cxm-diff-values">
                                                  {diff.reason
                                                    ? diff.reason
                                                    : `${formatDiffValue(diff.currentValue)} → ${
                                                      formatDiffValue(diff.desiredValue)
                                                    }`}
                                                </span>
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                    </div>
                                  )
                                  : null}
                              </article>
                            )
                          })}
                        </div>
                      )}
                  </section>
                </div>
              )}

            <HostDialog
              open={confirmRevokeOpen}
              tone="danger"
              width="small"
              title={t('mesh.topology.disconnectConfirmTitle')}
              description={t('mesh.topology.disconnectConfirmDesc')}
              onClose={() => setConfirmRevokeOpen(false)}
              actions={
                <>
                  <Button size="small" variant="outline" onClick={() => setConfirmRevokeOpen(false)}>
                    {t('mesh.topology.closeInspector')}
                  </Button>
                  <Button
                    size="small"
                    theme="danger"
                    loading={revoking}
                    data-mesh-confirm-revoke-btn="true"
                    onClick={() => void handleRevoke()}
                  >
                    {t('mesh.topology.disconnect')}
                  </Button>
                </>
              }
            />
          </>
        )}
    </section>
  )
}
