import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type { MeshControlDirection, MeshZoneId } from '../../../mesh/protocol-v1.js'
import type { SshDiscoveryCandidate, SshDiscoveryResponse, SshProbeReasonCode } from '../../../mesh/ssh-discovery.js'
import {
  MESH_BUILTIN_TRANSPORT_KINDS,
  MESH_DEVICE_KINDS,
  type MeshDeviceKind,
  type MeshTopologyGraphResponse,
  type MeshTransportKind,
} from '../../../mesh/topology-types.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { writeTextToClipboard } from '../clipboard.js'
import { DeviceGlyphSvg } from '../components/MeshTopologyGraph.js'
import { transportKindLabel } from '../components/MeshTopologyInspector.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'
import { meshDeviceKindCopyKey as deviceKindCopyKey } from '../model/mesh-display.js'
import { resetMeshClusterSwrCacheForTests } from '../model/useMeshClusterData.js'

type AddNodeMode = 'ssh' | 'manual'
type ManualActionMode = 'join' | 'invite'

interface SshDiscoverySwrSnapshot {
  readonly response: SshDiscoveryResponse
  readonly zoneIds: readonly MeshZoneId[]
}

let sshDiscoverySwrCache: SshDiscoverySwrSnapshot | null = null

export function resetMeshSshDiscoverySwrCacheForTests(): void {
  sshDiscoverySwrCache = null
}

function localizedProbeReason(reasonCode: SshProbeReasonCode, locale: string): string {
  if (reasonCode === 'cordisx-stopped') return meshCopy(locale, 'mesh.add.sshReasonStopped')
  if (reasonCode === 'cordisx-not-found') return meshCopy(locale, 'mesh.add.sshReasonMissing')
  if (reasonCode === 'ssh-timeout') return meshCopy(locale, 'mesh.add.sshReasonTimeout')
  if (reasonCode === 'ssh-auth-failed') return meshCopy(locale, 'mesh.add.sshReasonAuth')
  return meshCopy(locale, 'mesh.add.sshReasonUnreachable')
}

function localizedUnavailableBadge(candidate: SshDiscoveryCandidate, locale: string): string {
  if (candidate.probe.probeState === 'service-stopped') return meshCopy(locale, 'mesh.add.sshStoppedBadge')
  if (candidate.probe.probeState === 'not-installed') return meshCopy(locale, 'mesh.add.sshMissingBadge')
  return meshCopy(locale, 'mesh.add.sshUnreachableBadge')
}

function formatSshTarget(candidate: SshDiscoveryCandidate): string {
  const userPart = candidate.user ? `${candidate.user}@` : ''
  return `${userPart}${candidate.hostName}:${candidate.port}`
}

export interface MeshAddNodePageProps {
  readonly locale: string
  readonly from?: 'mesh' | 'mesh-topology'
  readonly onBack?: () => void
  readonly onOpenNode?: (nodeId: string, displayName?: string, tab?: 'overview' | 'sync') => void
  readonly notifications?: NotificationCenter | undefined
}

/**
 * Dedicated `← 节点与设备 / 添加与配对节点` (`/manager/mesh/add`) and
 * `← 拓扑概览 / 添加与配对节点` (`/manager/mesh/topology/add`) secondary page.
 *
 * Uses the unified `1000px` Host settings column, monochrome `HostThemeProjection`,
 * segmented mode switcher (`自动发现（SSH）` | `手动配对 / 邀请码`), SWR auto-revalidation,
 * and shared `SchemaForm` for manual pairing/invite entry.
 */
export function MeshAddNodePage({
  locale,
  from = 'mesh',
  onOpenNode,
  notifications,
}: MeshAddNodePageProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const pageRef = useRef<HTMLElement>(null)

  const [mode, setMode] = useState<AddNodeMode>('ssh')
  const [loading, setLoading] = useState(() => sshDiscoverySwrCache === null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [discovery, setDiscovery] = useState<SshDiscoveryResponse | null>(() => sshDiscoverySwrCache?.response ?? null)
  const [zoneIds, setZoneIds] = useState<readonly MeshZoneId[]>(() => sshDiscoverySwrCache?.zoneIds ?? ['zone:default'])
  const [targetZone, setTargetZone] = useState<MeshZoneId>(
    () => sshDiscoverySwrCache?.zoneIds[0] ?? 'zone:default',
  )
  const [enablingAliases, setEnablingAliases] = useState<ReadonlySet<string>>(() => new Set())
  const [enablingAll, setEnablingAll] = useState(false)

  // Manual pairing / invite SchemaForm state
  const [manualDraft, setManualDraft] = useState<Record<string, unknown>>({
    manualAction: 'join' satisfies ManualActionMode,
    inviteToken: '',
    endpoint: '',
    zoneId: sshDiscoverySwrCache?.zoneIds[0] ?? 'zone:default',
    deviceKind: 'server' satisfies MeshDeviceKind,
    transportKind: 'http' satisfies MeshTransportKind,
    controlDirection: 'mutual' satisfies MeshControlDirection,
    relayMembership: true,
  })
  const [manualBusy, setManualBusy] = useState(false)
  const [generatedToken, setGeneratedToken] = useState<string | null>(null)
  const [copiedToken, setCopiedToken] = useState(false)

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
      key: 'host:mesh-add-node',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.mesh-add-node', type, message })
    bound?.dispose()
  }, [notifications])

  const loadDiscovery = useCallback(async (background = false, forceRefresh = false) => {
    if (!background) setLoading(true)
    try {
      const discoveryUrl = forceRefresh ? '/api/mesh/discovery/ssh?refresh=1' : '/api/mesh/discovery/ssh'
      const [sshRes, topoRes] = await Promise.all([
        fetch(discoveryUrl, { credentials: 'same-origin' }),
        fetch('/api/mesh/topology', { credentials: 'same-origin' }).catch(() => null),
      ])
      if (!sshRes.ok) {
        const errBody = await sshRes.json().catch(() => ({})) as { readonly message?: string }
        setLoadError(errBody.message ?? t('mesh.add.sshLoadError'))
        if (!sshDiscoverySwrCache) setDiscovery(null)
        return
      }
      const nextDiscovery = await sshRes.json() as SshDiscoveryResponse
      let nextZoneIds: readonly MeshZoneId[] = sshDiscoverySwrCache?.zoneIds ?? ['zone:default']
      if (topoRes && topoRes.ok) {
        const topoData = await topoRes.json().catch(() => null) as MeshTopologyGraphResponse | null
        if (topoData?.ok && Array.isArray(topoData.zones) && topoData.zones.length > 0) {
          nextZoneIds = topoData.zones.map(z => z.zoneId)
        }
      }
      setLoadError(null)
      setDiscovery(nextDiscovery)
      setZoneIds(nextZoneIds)
      setTargetZone(prev => (nextZoneIds.includes(prev) ? prev : (nextZoneIds[0] ?? 'zone:default')))
      setManualDraft(prev => ({
        ...prev,
        zoneId: typeof prev.zoneId === 'string' && prev.zoneId.trim()
          ? prev.zoneId
          : (nextZoneIds[0] ?? 'zone:default'),
      }))
      sshDiscoverySwrCache = { response: nextDiscovery, zoneIds: nextZoneIds }
    } catch {
      setLoadError(t('mesh.add.sshLoadError'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadDiscovery(sshDiscoverySwrCache !== null, false)
    const revalidate = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void loadDiscovery(true, false)
    }
    window.addEventListener('focus', revalidate)
    document.addEventListener('visibilitychange', revalidate)
    return () => {
      window.removeEventListener('focus', revalidate)
      document.removeEventListener('visibilitychange', revalidate)
    }
  }, [loadDiscovery])

  const verifiedOrConnected = useMemo(
    () => (discovery?.candidates ?? []).filter(item => item.probe.verified || item.alreadyConnected),
    [discovery],
  )
  const unavailable = useMemo(
    () => (discovery?.candidates ?? []).filter(item => !item.probe.verified && !item.alreadyConnected),
    [discovery],
  )
  const enableableHosts = useMemo(
    () => verifiedOrConnected.filter(item => item.enableable && !item.alreadyConnected),
    [verifiedOrConnected],
  )

  const handleEnableHost = useCallback(async (hostAlias: string) => {
    setEnablingAliases(prev => {
      const next = new Set(prev)
      next.add(hostAlias)
      return next
    })
    try {
      const res = await fetch('/api/mesh/discovery/ssh/enable', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostAlias, zoneId: targetZone }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as {
        readonly ok?: boolean
        readonly message?: string
        readonly node?: { readonly nodeId: string }
      }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.add.enableFailed'))
        return
      }
      resetMeshClusterSwrCacheForTests()
      setDiscovery(prev => {
        if (!prev) return prev
        const updated: SshDiscoveryResponse = {
          ...prev,
          candidates: prev.candidates.map(item =>
            item.hostAlias === hostAlias
              ? {
                ...item,
                enableable: false,
                alreadyConnected: true,
                ...(data.node?.nodeId ? { connectedNodeId: data.node.nodeId } : {}),
                connectedZoneId: targetZone,
              }
              : item
          ),
        }
        sshDiscoverySwrCache = { response: updated, zoneIds }
        return updated
      })
      notify('success', `${t('mesh.add.enableSuccess')} (${hostAlias})`)
      void loadDiscovery(true, false)
    } catch {
      notify('error', t('mesh.add.enableFailed'))
    } finally {
      setEnablingAliases(prev => {
        const next = new Set(prev)
        next.delete(hostAlias)
        return next
      })
    }
  }, [loadDiscovery, notify, t, targetZone, zoneIds])

  const handleEnableAll = useCallback(async () => {
    const aliases = enableableHosts.map(item => item.hostAlias)
    if (aliases.length === 0) return
    setEnablingAll(true)
    try {
      const res = await fetch('/api/mesh/discovery/ssh/enable', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostAliases: aliases, zoneId: targetZone }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as {
        readonly ok?: boolean
        readonly message?: string
      }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.add.enableFailed'))
        return
      }
      resetMeshClusterSwrCacheForTests()
      notify('success', t('mesh.add.enableAllSuccess'))
      await loadDiscovery(true, true)
    } catch {
      notify('error', t('mesh.add.enableFailed'))
    } finally {
      setEnablingAll(false)
    }
  }, [enableableHosts, loadDiscovery, notify, t, targetZone])

  const manualAction: ManualActionMode = manualDraft.manualAction === 'invite' ? 'invite' : 'join'

  const manualFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const directionOptions = [
      { value: 'mutual', label: t('mesh.direction.mutual') },
      { value: 'manage-outbound', label: t('mesh.direction.manage-outbound') },
      { value: 'managed-inbound', label: t('mesh.direction.managed-inbound') },
      { value: 'observe-only', label: t('mesh.direction.observe-only') },
    ]
    return [
      {
        key: 'manualAction',
        type: 'radio',
        label: t('mesh.add.manualActionLabel'),
        icon: 'host:link',
        defaultValue: 'join',
        options: [
          { value: 'join', label: t('mesh.topology.modeJoin'), icon: 'host:key' },
          { value: 'invite', label: t('mesh.topology.modeInvite'), icon: 'host:new' },
        ],
      },
      {
        key: 'inviteToken',
        type: 'string',
        label: t('mesh.topology.inviteToken'),
        placeholder: t('mesh.topology.inviteTokenPlaceholder'),
        icon: 'host:key',
        visibleWhen: { field: 'manualAction', equals: 'join' },
      },
      {
        key: 'endpoint',
        type: 'string',
        label: t('mesh.add.endpointOptional'),
        placeholder: t('mesh.add.endpointPlaceholder'),
        icon: 'host:globe',
        visibleWhen: { field: 'manualAction', equals: 'join' },
      },
      {
        key: 'deviceKind',
        type: 'select',
        label: t('mesh.topology.deviceKind'),
        icon: 'host:cluster',
        defaultValue: 'server',
        options: MESH_DEVICE_KINDS.map(kind => ({ value: kind, label: t(deviceKindCopyKey(kind)) })),
        visibleWhen: { field: 'manualAction', equals: 'join' },
      },
      {
        key: 'transportKind',
        type: 'select',
        label: t('mesh.topology.transportKind'),
        icon: 'host:link',
        defaultValue: 'http',
        options: MESH_BUILTIN_TRANSPORT_KINDS.map(kind => ({
          value: kind,
          label: transportKindLabel(kind, locale),
        })),
        visibleWhen: { field: 'manualAction', equals: 'join' },
      },
      {
        key: 'zoneId',
        type: 'string',
        label: t('mesh.topology.zoneLabel'),
        placeholder: t('mesh.topology.zonePlaceholder'),
        icon: 'host:layers',
        defaultValue: targetZone,
        visibleWhen: { field: 'manualAction', equals: 'invite' },
      },
      {
        key: 'controlDirection',
        type: 'select',
        label: t('mesh.topology.controlDirection'),
        icon: 'host:shield-check',
        defaultValue: 'mutual',
        options: directionOptions,
      },
      {
        key: 'relayMembership',
        type: 'boolean',
        label: t('mesh.topology.relayMembership'),
        description: t('mesh.topology.relayHint'),
        icon: 'host:nodes',
        defaultValue: true,
      },
    ]
  }, [locale, t, targetZone])

  const handleManualSubmit = useCallback(async () => {
    setManualBusy(true)
    try {
      const direction = String(manualDraft.controlDirection ?? 'mutual') as MeshControlDirection
      const relayMembership = Boolean(manualDraft.relayMembership ?? true)
      if (manualAction === 'invite') {
        const requestedZone = String(manualDraft.zoneId ?? targetZone).trim() || targetZone
        const res = await fetch('/api/mesh/topology/invite', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ zoneId: requestedZone, controlDirection: direction, relayMembership }),
        })
        const data = await res.json().catch(() => ({ ok: false })) as {
          readonly ok?: boolean
          readonly token?: string
          readonly message?: string
        }
        if (!res.ok || !data.ok || !data.token) {
          notify('error', data.message ?? t('mesh.topology.inviteFailed'))
          return
        }
        setGeneratedToken(data.token)
        return
      }

      const token = String(manualDraft.inviteToken ?? '').trim()
      if (!token) return
      const endpoint = String(manualDraft.endpoint ?? '').trim()
      const res = await fetch('/api/mesh/topology/join', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          ...(endpoint ? { endpoint } : {}),
          deviceKind: String(manualDraft.deviceKind ?? 'server') as MeshDeviceKind,
          transportKind: String(manualDraft.transportKind ?? 'http') as MeshTransportKind,
          controlDirection: direction,
          relayMembership,
        }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as {
        readonly ok?: boolean
        readonly message?: string
      }
      if (!res.ok || !data.ok) {
        notify('error', data.message ?? t('mesh.topology.joinFailed'))
        return
      }
      resetMeshClusterSwrCacheForTests()
      setManualDraft(prev => ({ ...prev, inviteToken: '', endpoint: '' }))
      notify('success', t('mesh.topology.joinSuccess'))
    } catch {
      notify('error', manualAction === 'invite' ? t('mesh.topology.inviteFailed') : t('mesh.topology.joinFailed'))
    } finally {
      setManualBusy(false)
    }
  }, [manualAction, manualDraft, notify, t, targetZone])

  const handleCopyToken = useCallback(async () => {
    if (!generatedToken) return
    await writeTextToClipboard(generatedToken)
    setCopiedToken(true)
    setTimeout(() => setCopiedToken(false), 1_600)
  }, [generatedToken])

  const zoneSelectOptions = useMemo(
    () => zoneIds.map(zId => ({ value: zId, label: zId })),
    [zoneIds],
  )

  return (
    <section
      ref={pageRef}
      className="cxr-page cxr-settings-column cxr-settings-column--form cxh-tdesign-root cxm-add-page"
      aria-label={t('mesh.add.pageTitle')}
      data-settings-layout="form"
      data-mesh-add-node-page="true"
      data-mesh-add-from={from}
    >
      <div className="cxm-add-bar">
        <RadioGroup
          className="cxf-segmented cxm-add-mode-switch"
          theme="button"
          variant="default-filled"
          size="small"
          value={mode}
          aria-label={t('mesh.add.modeGroupLabel')}
          data-mesh-add-mode-switch="true"
          onChange={next => setMode(next === 'manual' ? 'manual' : 'ssh')}
        >
          <Radio.Button value="ssh" data-mesh-add-mode="ssh">
            <span className="cxf-segmented-option-label">
              <HostIcon token="host:cluster" surfaceToken="host:cluster" size={14} />
              <span>{t('mesh.add.modeSsh')}</span>
            </span>
          </Radio.Button>
          <Radio.Button value="manual" data-mesh-add-mode="manual">
            <span className="cxf-segmented-option-label">
              <HostIcon token="host:key" surfaceToken="host:key" size={14} />
              <span>{t('mesh.add.modeManual')}</span>
            </span>
          </Radio.Button>
        </RadioGroup>

        {mode === 'ssh'
          ? (
            <div className="cxm-add-bar-trailing">
              {zoneIds.length > 1
                ? (
                  <Select
                    className="cxh-select-field cxr-ui-filter-control cxm-zone-select cxm-add-zone-select"
                    size="small"
                    value={targetZone}
                    options={zoneSelectOptions}
                    prefixIcon={<HostIcon token="host:layers" surfaceToken="host:layers" size={14} />}
                    onChange={next => setTargetZone(String(next) as MeshZoneId)}
                  />
                )
                : null}
              {enableableHosts.length > 1
                ? (
                  <Button
                    size="small"
                    variant="outline"
                    loading={enablingAll}
                    data-mesh-ssh-enable-all="true"
                    onClick={() => void handleEnableAll()}
                  >
                    {t('mesh.add.enableAll')}
                  </Button>
                )
                : null}
            </div>
          )
          : null}
      </div>

      {mode === 'ssh'
        ? (
          <div className="cxm-discovery-stack" data-mesh-ssh-discovery-panel="true">
            {loading
              ? <LoadingState variant="page" delayed label={t('mesh.add.probing')} />
              : loadError
              ? (
                <div className="cxm-discovery-error" role="alert" data-mesh-ssh-error="true">
                  <span>{loadError}</span>
                  <Button
                    size="small"
                    variant="outline"
                    data-mesh-ssh-retry="true"
                    onClick={() => void loadDiscovery(false, true)}
                  >
                    {t('mesh.add.retry')}
                  </Button>
                </div>
              )
              : !discovery || discovery.candidates.length === 0
              ? (
                <EmptyState
                  family="plugins"
                  icon="routes"
                  state="empty"
                  title={t('mesh.add.sshEmptyTitle')}
                  description={t('mesh.add.sshEmptyDesc')}
                />
              )
              : (
                <>
                  {verifiedOrConnected.length > 0
                    ? (
                      <div className="cxm-discovery-group" data-mesh-ssh-group="verified">
                        <div className="cxm-discovery-group-label">
                          <HostIcon token="host:success" surfaceToken="host:success" size={14} />
                          <span>{t('mesh.add.sshVerifiedGroup')}</span>
                        </div>
                        <div className="cxm-discovery-list" role="list">
                          {verifiedOrConnected.map(item => {
                            const isEnabling = enablingAliases.has(item.hostAlias)
                            const platformText = item.probe.platform && item.probe.arch
                              ? `${item.probe.platform}/${item.probe.arch}`
                              : item.probe.platform
                            return (
                              <div
                                key={item.hostAlias}
                                className="cxm-discovery-row"
                                role="listitem"
                                data-mesh-ssh-candidate={item.hostAlias}
                                data-ssh-verified="true"
                                data-ssh-connected={item.alreadyConnected ? 'true' : 'false'}
                              >
                                <div className="cxm-discovery-row-lead">
                                  <div className="cxm-node-row-icon">
                                    <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
                                      <DeviceGlyphSvg
                                        kind={item.probe.platform === 'darwin' ? 'desktop' : 'server'}
                                      />
                                    </svg>
                                    <span
                                      className="cxm-node-row-status-dot"
                                      style={{ backgroundColor: 'var(--cx-success, #2ba471)' }}
                                    />
                                  </div>
                                  <div className="cxm-node-row-main">
                                    <div className="cxm-card-title-row">
                                      <span className="cxm-card-title">{item.hostAlias}</span>
                                      {item.alreadyConnected
                                        ? (
                                          <span
                                            className="cxm-pill"
                                            data-tone="success"
                                            data-mesh-ssh-connected-badge={item.hostAlias}
                                          >
                                            {t('mesh.add.sshConnectedBadge')}
                                          </span>
                                        )
                                        : (
                                          <span className="cxm-pill" data-tone="success">
                                            {item.probe.version
                                              ? `CordisX v${item.probe.version}`
                                              : t('mesh.add.sshReadyBadge')}
                                          </span>
                                        )}
                                      <span className="cxm-tag">SSH</span>
                                      {item.probe.nodeName && item.probe.nodeName !== item.hostAlias
                                        ? <span className="cxm-tag">{item.probe.nodeName}</span>
                                        : null}
                                    </div>
                                    <div className="cxm-node-row-sub">
                                      <code className="cxm-code">{formatSshTarget(item)}</code>
                                      {platformText ? <span>{platformText}</span> : null}
                                      {item.probe.webPort !== undefined
                                        ? <span className="cxm-tag">{`Web :${item.probe.webPort}`}</span>
                                        : null}
                                      {item.proxyJump
                                        ? <span className="cxm-tag">{`via ${item.proxyJump}`}</span>
                                        : null}
                                    </div>
                                  </div>
                                </div>
                                <div className="cxm-discovery-row-control">
                                  {item.alreadyConnected
                                    ? item.connectedNodeId && onOpenNode
                                      ? (
                                        <Button
                                          size="small"
                                          variant="outline"
                                          data-mesh-ssh-open-node={item.hostAlias}
                                          onClick={() =>
                                            onOpenNode(
                                              item.connectedNodeId!,
                                              item.probe.nodeName ?? item.hostAlias,
                                              'overview',
                                            )}
                                        >
                                          {t('mesh.detail.openNode')}
                                        </Button>
                                      )
                                      : null
                                    : (
                                      <Switch
                                        size="small"
                                        value={false}
                                        loading={isEnabling}
                                        disabled={enablingAll}
                                        aria-label={`${t('mesh.add.enableSwitchLabel')} ${item.hostAlias}`}
                                        data-mesh-ssh-enable-switch={item.hostAlias}
                                        onChange={checked => {
                                          if (checked) void handleEnableHost(item.hostAlias)
                                        }}
                                      />
                                    )}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                    : null}

                  {unavailable.length > 0
                    ? (
                      <div className="cxm-discovery-group" data-mesh-ssh-group="unavailable">
                        <div className="cxm-discovery-group-label">
                          <HostIcon token="host:info" surfaceToken="host:info" size={14} />
                          <span>{t('mesh.add.sshUnavailableGroup')}</span>
                        </div>
                        <div className="cxm-discovery-list" role="list">
                          {unavailable.map(item => {
                            const reasonText = localizedProbeReason(item.probe.reasonCode, locale)
                            return (
                              <div
                                key={item.hostAlias}
                                className="cxm-discovery-row"
                                role="listitem"
                                data-state="unavailable"
                                data-mesh-ssh-candidate={item.hostAlias}
                                data-ssh-verified="false"
                              >
                                <div className="cxm-discovery-row-lead">
                                  <div className="cxm-node-row-icon">
                                    <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
                                      <DeviceGlyphSvg kind="server" />
                                    </svg>
                                    <span
                                      className="cxm-node-row-status-dot"
                                      style={{ backgroundColor: 'var(--cx-muted)' }}
                                    />
                                  </div>
                                  <div className="cxm-node-row-main">
                                    <div className="cxm-card-title-row">
                                      <span className="cxm-card-title">{item.hostAlias}</span>
                                      <span className="cxm-pill">
                                        {localizedUnavailableBadge(item, locale)}
                                      </span>
                                      <span className="cxm-tag">SSH</span>
                                    </div>
                                    <div className="cxm-node-row-sub">
                                      <code className="cxm-code">{formatSshTarget(item)}</code>
                                      <span className="cxm-discovery-reason">{reasonText}</span>
                                    </div>
                                  </div>
                                </div>
                                <div className="cxm-discovery-row-control">
                                  <Switch
                                    size="small"
                                    value={false}
                                    disabled
                                    aria-label={`${item.hostAlias}: ${reasonText}`}
                                    data-mesh-ssh-disabled-switch={item.hostAlias}
                                  />
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                    : null}
                </>
              )}
          </div>
        )
        : (
          <div className="cxm-manual-stack" data-mesh-manual-pairing-panel="true">
            <SchemaForm
              identity="mesh-add-manual-pairing"
              fields={manualFields}
              value={manualDraft}
              locale={locale}
              hideFooter
              onChange={snapshot => {
                setManualDraft(snapshot.value as Record<string, unknown>)
                if ((snapshot.value as Record<string, unknown>).manualAction !== manualAction) {
                  setGeneratedToken(null)
                }
              }}
            />

            <div className="cxm-manual-actions">
              <Button
                size="small"
                theme="primary"
                loading={manualBusy}
                disabled={manualAction === 'join' && !String(manualDraft.inviteToken ?? '').trim()}
                data-mesh-manual-submit="true"
                onClick={() => void handleManualSubmit()}
              >
                {manualAction === 'invite' ? t('mesh.topology.generateInvite') : t('mesh.topology.joinSubmit')}
              </Button>
            </div>

            {manualAction === 'invite' && generatedToken
              ? (
                <div className="cxm-invite-output" data-mesh-generated-invite="true">
                  <div className="cxm-card-head">
                    <span className="cxm-meta-label">{t('mesh.topology.inviteToken')}</span>
                    <IconButton
                      tag="button"
                      icon="copy"
                      label={copiedToken ? t('mesh.action.copied') : t('mesh.topology.copyInvite')}
                      onClick={() => void handleCopyToken()}
                    />
                  </div>
                  <code className="cxm-code">{generatedToken}</code>
                  <span className="cxm-meta-label">{t('mesh.topology.cliHint')}</span>
                  <code className="cxm-code">{`cordisx mesh topology connect "${generatedToken}"`}</code>
                </div>
              )
              : null}
          </div>
        )}
    </section>
  )
}
