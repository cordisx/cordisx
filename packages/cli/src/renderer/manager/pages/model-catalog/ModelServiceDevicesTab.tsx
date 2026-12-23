import { useEffect, useState } from 'react'
import { Checkbox } from 'tdesign-react/es/checkbox/index.js'
import { Radio } from 'tdesign-react/es/radio/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import type {
  MeshModelServiceDeviceConfig,
  MeshModelServiceDeviceNode,
  MeshModelServiceDeviceSummary,
  ModelServiceDeviceShareMode,
} from './useMeshModelServices.js'

const defaultConfig: MeshModelServiceDeviceConfig = {
  enabled: false,
  mode: 'all-zone',
  allowedNodeIds: [],
  backing: 'assignment',
}

export function ModelServiceDevicesTab({
  serviceId,
  summary,
  allDevices,
  canManage,
  zh,
  onSave,
}: {
  readonly serviceId: string
  readonly summary: MeshModelServiceDeviceSummary | undefined
  readonly allDevices: readonly MeshModelServiceDeviceNode[]
  readonly canManage: boolean
  readonly zh: boolean
  readonly onSave: (input: {
    readonly serviceId: string
    readonly enabled: boolean
    readonly mode: ModelServiceDeviceShareMode
    readonly allowedNodeIds: readonly string[]
  }) => Promise<
    { readonly ok: true; readonly config: MeshModelServiceDeviceConfig } | {
      readonly ok: false
      readonly message: string
    }
  >
}) {
  const effectiveConfig = summary?.config ?? defaultConfig
  const [draft, setDraft] = useState<MeshModelServiceDeviceConfig>(effectiveConfig)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    setDraft(summary?.config ?? defaultConfig)
  }, [serviceId, summary?.config?.enabled, summary?.config?.mode, summary?.config?.allowedNodeIds?.join(',')])

  const remotePeers = allDevices.filter(d => !d.isSelf)
  const activeDevices = summary?.devices ?? []

  const commit = async (next: MeshModelServiceDeviceConfig) => {
    const prev = draft
    setDraft(next)
    setSaving(true)
    setError(undefined)
    const result = await onSave({
      serviceId,
      enabled: next.enabled,
      mode: next.mode,
      allowedNodeIds: next.allowedNodeIds,
    })
    setSaving(false)
    if (!result.ok) {
      setDraft(prev)
      setError(result.message)
      return
    }
    setDraft(result.config)
  }

  const togglePeer = (nodeId: string, checked: boolean) => {
    const nextIds = checked
      ? [...new Set([...draft.allowedNodeIds, nodeId])].sort()
      : draft.allowedNodeIds.filter(id => id !== nodeId)
    void commit({ ...draft, allowedNodeIds: nextIds })
  }

  return (
    <div className="cxms-devices-tab" data-detail-tabpanel="devices">
      <section className="cxmsd-section cxms-devices-card" data-service-active-devices="true">
        <div className="cxmsd-section-header">
          <h3 className="cxmsd-section-title">{zh ? '已部署 / 活跃设备' : 'Active devices'}</h3>
          <span className="cxmsd-section-count">
            {zh ? `${activeDevices.length} 台设备` : `${activeDevices.length} devices`}
          </span>
        </div>
        {activeDevices.length === 0
          ? (
            <p className="cxms-devices-empty">
              {zh
                ? '暂未检测到正在使用此模型服务的设备。'
                : 'No devices are currently reported using this model service.'}
            </p>
          )
          : (
            <div className="cxms-devices-list">
              {activeDevices.map(dev => {
                const tone = dev.health === 'offline' ? 'offline' : dev.health === 'healthy' ? 'online' : 'degraded'
                return (
                  <div key={dev.nodeId} className="cxms-device-row" data-service-device-row={dev.nodeId}>
                    <div className="cxms-device-row-main">
                      <span className="cxms-device-dot" data-tone={tone} aria-hidden="true" />
                      <span className="cxms-device-row-name">{dev.displayName}</span>
                      {dev.isSelf ? <span className="cxms-device-tag">{zh ? '本机' : 'Local'}</span> : null}
                      <span className="cxms-device-tag">
                        {dev.source === 'proxy-shared'
                          ? (zh ? '代理共享' : 'Proxy shared')
                          : (zh ? '原生配置' : 'Native')}
                      </span>
                    </div>
                    <div className="cxms-device-row-meta">
                      {dev.runtimes.length > 0 ? <span>{dev.runtimes.join(' · ')}</span> : null}
                      <code className="cxms-device-row-id">{dev.nodeId}</code>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
      </section>

      <section className="cxmsd-section cxms-devices-card" data-service-device-config="true">
        <div className="cxmsd-section-header">
          <h3 className="cxmsd-section-title">{zh ? '跨设备分发与可用范围' : 'Cross-device availability'}</h3>
          {saving ? <span className="cxms-devices-saving">{zh ? '正在保存…' : 'Saving…'}</span> : null}
        </div>

        {error
          ? (
            <div className="cxms-devices-error" role="alert">
              <HostIcon token="warning" size={14} />
              <span>{error}</span>
            </div>
          )
          : null}

        <div className="cxms-devices-config-row">
          <div className="cxms-devices-config-text">
            <span className="cxms-devices-config-title">
              {summary?.canProxyExport
                ? (zh ? '向其他 Mesh 设备共享此服务' : 'Share this service with Mesh peers')
                : (zh ? '启用跨设备分发配置' : 'Enable cross-device assignment')}
            </span>
            <span className="cxms-devices-config-desc">
              {summary?.canProxyExport
                ? (zh
                  ? '通过本机双向认证模型代理转发，API Key 不会离开本机。'
                  : 'Forwarded through this node’s mutual-auth proxy. API keys never leave this device.')
                : (zh
                  ? '记录此服务允许关联的设备范围，修改自动实时保存。'
                  : 'Records which devices are assigned to this service. Changes auto-save immediately.')}
            </span>
          </div>
          <Switch
            value={draft.enabled}
            disabled={!canManage || saving}
            aria-label={zh ? '启用跨设备共享' : 'Enable cross-device sharing'}
            onChange={val => void commit({ ...draft, enabled: Boolean(val) })}
          />
        </div>

        {draft.enabled
          ? (
            <div className="cxms-devices-scope-panel">
              <Radio.Group
                variant="default-filled"
                value={draft.mode}
                disabled={!canManage || saving}
                aria-label={zh ? '设备范围策略' : 'Device scope policy'}
                onChange={val =>
                  void commit({
                    ...draft,
                    mode: val === 'selected-nodes' ? 'selected-nodes' : 'all-zone',
                  })}
              >
                <Radio.Button value="all-zone">
                  {zh ? '本隔离区全部设备' : 'All devices in zone'}
                </Radio.Button>
                <Radio.Button value="selected-nodes">
                  {zh ? '仅指定设备' : 'Selected devices only'}
                </Radio.Button>
              </Radio.Group>

              {draft.mode === 'selected-nodes'
                ? (
                  remotePeers.length === 0
                    ? (
                      <p className="cxms-devices-empty">
                        {zh ? '暂无已连接的远端 Mesh 设备。' : 'No remote Mesh peers connected.'}
                      </p>
                    )
                    : (
                      <div className="cxms-devices-checklist" data-service-device-checklist="true">
                        {remotePeers.map(peer => {
                          const checked = draft.allowedNodeIds.includes(peer.nodeId)
                          const tone = peer.health === 'offline'
                            ? 'offline'
                            : peer.health === 'healthy'
                            ? 'online'
                            : 'degraded'
                          return (
                            <label key={peer.nodeId} className="cxms-device-check-row">
                              <Checkbox
                                checked={checked}
                                disabled={!canManage || saving}
                                onChange={val => togglePeer(peer.nodeId, Boolean(val))}
                              />
                              <span className="cxms-device-dot" data-tone={tone} aria-hidden="true" />
                              <span className="cxms-device-row-name">{peer.displayName}</span>
                              <span className="cxms-device-tag">{peer.platform}</span>
                            </label>
                          )
                        })}
                      </div>
                    )
                )
                : null}
            </div>
          )
          : null}
      </section>
    </div>
  )
}
