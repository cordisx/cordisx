import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Checkbox } from 'tdesign-react/es/checkbox/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Radio } from 'tdesign-react/es/radio/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type { MeshControlDirection, MeshZoneId } from '../../../mesh/protocol-v1.js'
import {
  MESH_BUILTIN_TRANSPORT_KINDS,
  MESH_DEVICE_KINDS,
  type MeshDeviceKind,
  type MeshTopologyEdge,
  type MeshTopologyGraphResponse,
  type MeshTopologyNode,
  type MeshTransportKind,
} from '../../../mesh/topology-types.js'
import { HostDialog } from '../../host-ui/HostDialog.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { writeTextToClipboard } from '../clipboard.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'
import type { MeshTopologySelection } from './MeshTopologyGraph.js'

const EXPORT_CAPABILITY_SCOPES = ['model-proxy', 'tasks', 'sync', 'sessions'] as const

function deviceKindCopyKey(kind: MeshDeviceKind): MeshCopyKey {
  if (kind === 'desktop') return 'mesh.device.desktop'
  if (kind === 'laptop') return 'mesh.device.laptop'
  if (kind === 'server') return 'mesh.device.server'
  if (kind === 'mobile') return 'mesh.device.mobile'
  if (kind === 'browser') return 'mesh.device.browser'
  if (kind === 'remote-desktop') return 'mesh.device.remote-desktop'
  if (kind === 'desktop-session') return 'mesh.device.desktop-session'
  if (kind === 'container') return 'mesh.device.container'
  if (kind === 'sandbox') return 'mesh.device.sandbox'
  if (kind === 'terminal') return 'mesh.device.terminal'
  if (kind === 'simulator') return 'mesh.device.simulator'
  if (kind === 'gateway') return 'mesh.device.gateway'
  return 'mesh.device.other'
}

export function transportKindLabel(kind: MeshTransportKind, locale: string): string {
  if (kind === 'internet') return meshCopy(locale, 'mesh.transport.internet')
  if (kind === 'http') return meshCopy(locale, 'mesh.transport.http')
  if (kind === 'lan') return meshCopy(locale, 'mesh.transport.lan')
  if (kind === 'ssh') return meshCopy(locale, 'mesh.transport.ssh')
  if (kind === 'usb') return meshCopy(locale, 'mesh.transport.usb')
  if (kind === 'bluetooth') return meshCopy(locale, 'mesh.transport.bluetooth')
  if (kind === 'relay') return meshCopy(locale, 'mesh.transport.relay')
  if (kind === 'cdp') return meshCopy(locale, 'mesh.transport.cdp')
  if (kind === 'cua-driver') return meshCopy(locale, 'mesh.transport.cua-driver')
  if (kind === 'adb') return meshCopy(locale, 'mesh.transport.adb')
  if (kind === 'local') return meshCopy(locale, 'mesh.transport.local')
  if (kind === 'channel') return meshCopy(locale, 'mesh.transport.channel')
  return kind
}

export interface MeshTopologyInspectorProps {
  readonly locale: string
  readonly graph: MeshTopologyGraphResponse
  readonly selection: NonNullable<MeshTopologySelection>
  readonly canManage: boolean
  readonly onClose: () => void
  readonly onUpdated: (nextGraph: MeshTopologyGraphResponse) => void
  readonly onNotify: (type: 'success' | 'error' | 'info', message: string) => void
}

export function MeshTopologyInspector({
  locale,
  graph,
  selection,
  canManage,
  onClose,
  onUpdated,
  onNotify,
}: MeshTopologyInspectorProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])

  const selectedEdge: MeshTopologyEdge | undefined = selection.kind === 'edge'
    ? graph.edges.find(e => e.id === selection.edgeId)
    : graph.edges.find(e => e.targetNodeId === selection.nodeId)

  const selectedNode: MeshTopologyNode | undefined = selection.kind === 'node'
    ? graph.nodes.find(n => n.nodeId === selection.nodeId)
    : selectedEdge
    ? graph.nodes.find(n => n.nodeId === selectedEdge.targetNodeId)
    : undefined

  const isPeer = Boolean(selectedNode && !selectedNode.isSelf)
  const reachability = selectedNode
    ? graph.reachability.find(r => r.toNodeId === selectedNode.nodeId)
    : undefined

  const [deviceKind, setDeviceKind] = useState<MeshDeviceKind>(selectedNode?.deviceKind ?? 'other')
  const [transportKind, setTransportKind] = useState<MeshTransportKind>(selectedEdge?.transportKind ?? 'http')
  const [direction, setDirection] = useState<MeshControlDirection>(
    selectedEdge?.controlDirection ?? selectedNode?.linkPolicy?.controlDirection ?? 'mutual',
  )
  const [relayMembership, setRelayMembership] = useState<boolean>(
    selectedEdge?.relayMembership ?? selectedNode?.linkPolicy?.relayMembership ?? true,
  )
  const [capabilityScopes, setCapabilityScopes] = useState<string[]>(() => {
    const raw = selectedEdge?.exportScopes ?? selectedNode?.linkPolicy?.exportScopes ?? []
    return raw.filter(scope => (EXPORT_CAPABILITY_SCOPES as readonly string[]).includes(scope))
  })
  const [saving, setSaving] = useState(false)
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)

  useEffect(() => {
    setDeviceKind(selectedNode?.deviceKind ?? 'other')
    setTransportKind(selectedEdge?.transportKind ?? 'http')
    setDirection(selectedEdge?.controlDirection ?? selectedNode?.linkPolicy?.controlDirection ?? 'mutual')
    setRelayMembership(selectedEdge?.relayMembership ?? selectedNode?.linkPolicy?.relayMembership ?? true)
    const raw = selectedEdge?.exportScopes ?? selectedNode?.linkPolicy?.exportScopes ?? []
    setCapabilityScopes(raw.filter(scope => (EXPORT_CAPABILITY_SCOPES as readonly string[]).includes(scope)))
  }, [selectedEdge, selectedNode])

  const deviceOptions = useMemo(
    () => MESH_DEVICE_KINDS.map(kind => ({ value: kind, label: t(deviceKindCopyKey(kind)) })),
    [t],
  )

  const transportOptions = useMemo(() => {
    const base = MESH_BUILTIN_TRANSPORT_KINDS.map(kind => ({
      value: kind as string,
      label: transportKindLabel(kind, locale),
    }))
    if (transportKind && !base.some(opt => opt.value === transportKind)) {
      base.push({ value: transportKind, label: transportKind })
    }
    return base
  }, [locale, transportKind])

  const directionOptions = useMemo(
    () => [
      { value: 'mutual', label: t('mesh.direction.mutual') },
      { value: 'manage-outbound', label: t('mesh.direction.manage-outbound') },
      { value: 'managed-inbound', label: t('mesh.direction.managed-inbound') },
      { value: 'observe-only', label: t('mesh.direction.observe-only') },
    ],
    [t],
  )

  const nodeNameById = useMemo(
    () => new Map(graph.nodes.map(n => [n.nodeId, n.displayName])),
    [graph.nodes],
  )

  if (!selectedNode) return null

  const zoneId: MeshZoneId = selectedEdge?.zoneId ?? selectedNode.primaryZoneId

  const handleSave = async () => {
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        nodeId: selectedNode.nodeId,
        deviceKind,
        ...(isPeer
          ? {
            zoneId,
            transportKind,
            controlDirection: direction,
            relayMembership,
            exportScopes: [...new Set([zoneId, ...capabilityScopes])],
          }
          : {}),
      }
      const res = await fetch('/api/mesh/topology/link', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => ({ ok: false })) as {
        ok?: boolean
        message?: string
        topology?: MeshTopologyGraphResponse
      }
      if (!res.ok || !data.ok) {
        onNotify('error', data.message ?? t('mesh.topology.policyFailed'))
        return
      }
      onNotify('success', t('mesh.topology.policySaved'))
      if (data.topology) onUpdated(data.topology)
    } catch {
      onNotify('error', t('mesh.topology.policyFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleDisconnect = async () => {
    setDisconnecting(true)
    try {
      const res = await fetch(
        `/api/mesh/topology/peer/${encodeURIComponent(selectedNode.nodeId)}?zoneId=${encodeURIComponent(zoneId)}`,
        {
          method: 'DELETE',
          credentials: 'same-origin',
        },
      )
      const data = await res.json().catch(() => ({ ok: false })) as {
        ok?: boolean
        message?: string
        topology?: MeshTopologyGraphResponse
      }
      if (!res.ok || !data.ok) {
        onNotify('error', data.message ?? t('mesh.topology.disconnectFailed'))
        return
      }
      setConfirmDisconnectOpen(false)
      onNotify('info', t('mesh.topology.disconnected'))
      if (data.topology) onUpdated(data.topology)
      onClose()
    } catch {
      onNotify('error', t('mesh.topology.disconnectFailed'))
    } finally {
      setDisconnecting(false)
    }
  }

  const hopSummary = reachability
    ? reachability.hops.map(id => nodeNameById.get(id) ?? id.slice(0, 12)).join(' → ')
    : selectedNode.displayName

  return (
    <article
      className="cxm-card cxm-inspector-card"
      data-mesh-topology-inspector="true"
      data-inspector-node={selectedNode.nodeId}
    >
      <div className="cxm-card-head">
        <div className="cxm-card-title-row">
          <span className="cxm-card-title">
            {selection.kind === 'edge'
              ? t('mesh.topology.inspectorTitleEdge')
              : t('mesh.topology.inspectorTitleNode')}
            {' · '}
            {selectedNode.displayName}
          </span>
          <span className="cxm-tag">{zoneId}</span>
          {selectedEdge
            ? <span className="cxm-tag">{transportKindLabel(selectedEdge.transportKind, locale)}</span>
            : null}
          {selectedEdge?.isolationWall
            ? <span className="cxm-pill" data-tone="warning">{t('mesh.peers.topologyWall')}</span>
            : null}
        </div>
        <div className="cxm-section-actions">
          <IconButton
            tag="button"
            icon="close"
            label={t('mesh.topology.closeInspector')}
            onClick={onClose}
          />
        </div>
      </div>

      <div className="cxm-inspector-meta">
        <div className="cxm-meta-item">
          <span className="cxm-meta-label">{t('mesh.topology.reachability')}</span>
          <span className="cxm-meta-value" data-mesh-inspector-hops="true">{hopSummary}</span>
        </div>
        <div className="cxm-meta-item">
          <span className="cxm-meta-label">{t('mesh.identity.endpoints')}</span>
          <span className="cxm-meta-value">{selectedNode.endpointUrl ?? '—'}</span>
        </div>
      </div>

      <div className="cxm-inspector-form">
        <div className="cxm-inspector-row">
          <span className="cxm-meta-label">{t('mesh.topology.deviceKind')}</span>
          <Select
            size="small"
            className="cxm-inspector-select"
            disabled={!canManage}
            value={deviceKind}
            options={deviceOptions}
            onChange={next => setDeviceKind(String(next) as MeshDeviceKind)}
          />
        </div>

        {isPeer
          ? (
            <>
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.transportKind')}</span>
                <Select
                  size="small"
                  className="cxm-inspector-select"
                  disabled={!canManage}
                  creatable
                  filterable
                  value={transportKind}
                  options={transportOptions}
                  onChange={next => setTransportKind(String(next) as MeshTransportKind)}
                />
              </div>

              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.controlDirection')}</span>
                <Select
                  size="small"
                  className="cxm-inspector-select"
                  disabled={!canManage}
                  value={direction}
                  options={directionOptions}
                  onChange={next => setDirection(String(next) as MeshControlDirection)}
                />
              </div>

              <div className="cxm-inspector-row">
                <div className="cxm-meta-item">
                  <span className="cxm-meta-label">{t('mesh.topology.relayMembership')}</span>
                  <span className="cxm-section-subtitle">{t('mesh.topology.relayHint')}</span>
                </div>
                <Switch
                  size="small"
                  disabled={!canManage}
                  value={relayMembership}
                  onChange={checked => setRelayMembership(Boolean(checked))}
                />
              </div>

              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.exportScopes')}</span>
                <div className="cxm-checkbox-group">
                  {EXPORT_CAPABILITY_SCOPES.map(scope => (
                    <Checkbox
                      key={scope}
                      disabled={!canManage}
                      checked={capabilityScopes.includes(scope)}
                      onChange={checked => {
                        setCapabilityScopes(prev =>
                          checked
                            ? [...new Set([...prev, scope])]
                            : prev.filter(item => item !== scope)
                        )
                      }}
                    >
                      {scope}
                    </Checkbox>
                  ))}
                </div>
              </div>
            </>
          )
          : null}
      </div>

      <div className="cxm-inspector-footer">
        {canManage
          ? (
            <>
              {isPeer
                ? (
                  <Button
                    size="small"
                    theme="danger"
                    variant="outline"
                    data-mesh-inspector-disconnect-btn="true"
                    onClick={() => setConfirmDisconnectOpen(true)}
                  >
                    {t('mesh.topology.disconnect')}
                  </Button>
                )
                : <span />}
              <Button
                size="small"
                theme="primary"
                loading={saving}
                data-mesh-inspector-save-btn="true"
                onClick={() => void handleSave()}
              >
                {saving ? t('mesh.topology.savingPolicy') : t('mesh.topology.savePolicy')}
              </Button>
            </>
          )
          : <span className="cxm-section-subtitle">{t('mesh.topology.adminRequired')}</span>}
      </div>

      <HostDialog
        open={confirmDisconnectOpen}
        tone="danger"
        width="small"
        title={t('mesh.topology.disconnectConfirmTitle')}
        description={t('mesh.topology.disconnectConfirmDesc')}
        onClose={() => setConfirmDisconnectOpen(false)}
        actions={
          <>
            <Button size="small" variant="outline" onClick={() => setConfirmDisconnectOpen(false)}>
              {t('mesh.topology.closeInspector')}
            </Button>
            <Button
              size="small"
              theme="danger"
              loading={disconnecting}
              data-mesh-confirm-disconnect-btn="true"
              onClick={() => void handleDisconnect()}
            >
              {t('mesh.topology.disconnect')}
            </Button>
          </>
        }
      />
    </article>
  )
}

export interface MeshTopologyAddDialogProps {
  readonly open: boolean
  readonly locale: string
  readonly defaultZoneId: MeshZoneId
  readonly onClose: () => void
  readonly onUpdated: (nextGraph: MeshTopologyGraphResponse) => void
  readonly onNotify: (type: 'success' | 'error' | 'info', message: string) => void
}

export function MeshTopologyAddDialog({
  open,
  locale,
  defaultZoneId,
  onClose,
  onUpdated,
  onNotify,
}: MeshTopologyAddDialogProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const [mode, setMode] = useState<'invite' | 'join'>('invite')
  const [zoneInput, setZoneInput] = useState<string>(defaultZoneId)
  const [direction, setDirection] = useState<MeshControlDirection>('mutual')
  const [relayMembership, setRelayMembership] = useState<boolean>(true)
  const [deviceKind, setDeviceKind] = useState<MeshDeviceKind>('server')
  const [transportKind, setTransportKind] = useState<MeshTransportKind>('http')
  const [joinToken, setJoinToken] = useState<string>('')
  const [generatedToken, setGeneratedToken] = useState<string | null>(null)
  const [copiedToken, setCopiedToken] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (open) {
      setZoneInput(defaultZoneId)
      setGeneratedToken(null)
      setJoinToken('')
    }
  }, [defaultZoneId, open])

  const deviceOptions = useMemo(
    () => MESH_DEVICE_KINDS.map(kind => ({ value: kind, label: t(deviceKindCopyKey(kind)) })),
    [t],
  )

  const transportOptions = useMemo(() => {
    const base = MESH_BUILTIN_TRANSPORT_KINDS.map(kind => ({
      value: kind as string,
      label: transportKindLabel(kind, locale),
    }))
    if (transportKind && !base.some(opt => opt.value === transportKind)) {
      base.push({ value: transportKind, label: transportKind })
    }
    return base
  }, [locale, transportKind])
  const directionOptions = useMemo(
    () => [
      { value: 'mutual', label: t('mesh.direction.mutual') },
      { value: 'manage-outbound', label: t('mesh.direction.manage-outbound') },
      { value: 'managed-inbound', label: t('mesh.direction.managed-inbound') },
      { value: 'observe-only', label: t('mesh.direction.observe-only') },
    ],
    [t],
  )

  const handleGenerateInvite = async () => {
    setBusy(true)
    try {
      const res = await fetch('/api/mesh/topology/invite', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          zoneId: zoneInput.trim() || defaultZoneId,
          controlDirection: direction,
          relayMembership,
        }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as {
        ok?: boolean
        token?: string
        message?: string
      }
      if (!res.ok || !data.ok || !data.token) {
        onNotify('error', data.message ?? t('mesh.topology.inviteFailed'))
        return
      }
      setGeneratedToken(data.token)
    } catch {
      onNotify('error', t('mesh.topology.inviteFailed'))
    } finally {
      setBusy(false)
    }
  }

  const handleJoinPeer = async () => {
    if (!joinToken.trim()) return
    setBusy(true)
    try {
      const res = await fetch('/api/mesh/topology/join', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: joinToken.trim(),
          deviceKind,
          transportKind,
          controlDirection: direction,
          relayMembership,
        }),
      })
      const data = await res.json().catch(() => ({ ok: false })) as {
        ok?: boolean
        message?: string
        topology?: MeshTopologyGraphResponse
      }
      if (!res.ok || !data.ok) {
        onNotify('error', data.message ?? t('mesh.topology.joinFailed'))
        return
      }
      onNotify('success', t('mesh.topology.joinSuccess'))
      if (data.topology) onUpdated(data.topology)
      onClose()
    } catch {
      onNotify('error', t('mesh.topology.joinFailed'))
    } finally {
      setBusy(false)
    }
  }

  const handleCopyToken = async () => {
    if (!generatedToken) return
    await writeTextToClipboard(generatedToken)
    setCopiedToken(true)
    setTimeout(() => setCopiedToken(false), 1_600)
  }

  return (
    <HostDialog
      open={open}
      width="medium"
      title={t('mesh.topology.addDialogTitle')}
      description={t('mesh.topology.addDialogDesc')}
      onClose={onClose}
      actions={
        <>
          <Button size="small" variant="outline" onClick={onClose}>
            {t('mesh.topology.closeInspector')}
          </Button>
          {mode === 'invite'
            ? (
              <Button
                size="small"
                theme="primary"
                loading={busy}
                data-mesh-dialog-invite-submit="true"
                onClick={() => void handleGenerateInvite()}
              >
                {t('mesh.topology.generateInvite')}
              </Button>
            )
            : (
              <Button
                size="small"
                theme="primary"
                loading={busy}
                disabled={!joinToken.trim()}
                data-mesh-dialog-join-submit="true"
                onClick={() => void handleJoinPeer()}
              >
                {t('mesh.topology.joinSubmit')}
              </Button>
            )}
        </>
      }
    >
      <div className="cxm-dialog-stack" data-mesh-add-dialog="true">
        <Radio.Group
          theme="button"
          variant="primary-filled"
          size="small"
          value={mode}
          onChange={value => setMode(value === 'join' ? 'join' : 'invite')}
        >
          <Radio.Button value="invite">{t('mesh.topology.modeInvite')}</Radio.Button>
          <Radio.Button value="join">{t('mesh.topology.modeJoin')}</Radio.Button>
        </Radio.Group>

        {mode === 'invite'
          ? (
            <div className="cxm-inspector-form">
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.zoneLabel')}</span>
                <Input
                  size="small"
                  value={zoneInput}
                  placeholder={t('mesh.topology.zonePlaceholder')}
                  onChange={value => setZoneInput(String(value))}
                />
              </div>
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.controlDirection')}</span>
                <Select
                  size="small"
                  value={direction}
                  options={directionOptions}
                  onChange={next => setDirection(String(next) as MeshControlDirection)}
                />
              </div>
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.relayMembership')}</span>
                <Switch
                  size="small"
                  value={relayMembership}
                  onChange={checked => setRelayMembership(Boolean(checked))}
                />
              </div>
              {generatedToken
                ? (
                  <div className="cxm-diff-panel" data-mesh-generated-invite="true">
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
          )
          : (
            <div className="cxm-inspector-form">
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.inviteToken')}</span>
                <Input
                  size="small"
                  value={joinToken}
                  placeholder={t('mesh.topology.inviteTokenPlaceholder')}
                  onChange={value => setJoinToken(String(value))}
                />
              </div>
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.deviceKind')}</span>
                <Select
                  size="small"
                  value={deviceKind}
                  options={deviceOptions}
                  onChange={next => setDeviceKind(String(next) as MeshDeviceKind)}
                />
              </div>
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.transportKind')}</span>
                <Select
                  size="small"
                  creatable
                  filterable
                  value={transportKind}
                  options={transportOptions}
                  onChange={next => setTransportKind(String(next) as MeshTransportKind)}
                />
              </div>

              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.controlDirection')}</span>
                <Select
                  size="small"
                  value={direction}
                  options={directionOptions}
                  onChange={next => setDirection(String(next) as MeshControlDirection)}
                />
              </div>
              <div className="cxm-inspector-row">
                <span className="cxm-meta-label">{t('mesh.topology.relayMembership')}</span>
                <Switch
                  size="small"
                  value={relayMembership}
                  onChange={checked => setRelayMembership(Boolean(checked))}
                />
              </div>
            </div>
          )}
      </div>
    </HostDialog>
  )
}
