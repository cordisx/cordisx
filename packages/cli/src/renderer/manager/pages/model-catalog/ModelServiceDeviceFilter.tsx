import { useRef, useState } from 'react'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { HostMenuSurface } from '../../../host-ui/HostMenu.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import type { MeshModelServiceDeviceNode, MeshModelServiceDeviceSummary } from './useMeshModelServices.js'

export function ModelServiceDeviceFilterMenu({
  devices,
  selectedDeviceId,
  onSelectDevice,
  zh,
  disabled = false,
}: {
  readonly devices: readonly MeshModelServiceDeviceNode[]
  readonly selectedDeviceId: string
  readonly onSelectDevice: (deviceId: string) => void
  readonly zh: boolean
  readonly disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLElement>(null)
  const active = selectedDeviceId !== 'all'
  const label = zh ? '按设备筛选' : 'Filter by device'

  const select = (nextId: string) => {
    onSelectDevice(nextId)
    setOpen(false)
  }

  return (
    <span ref={anchorRef} className="cxmp-filter-menu-anchor">
      <IconButton
        ref={triggerRef}
        tag="button"
        className="cxmp-filter-trigger"
        icon="configuration"
        surfaceToken="host:network"
        label={label}
        disabled={disabled}
        data-model-services-device-filter="true"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-pressed={active}
        onClick={() => setOpen(v => !v)}
      />
      {active ? <span className="cxmp-filter-indicator" aria-hidden="true" /> : null}
      <HostMenuSurface
        open={open}
        label={label}
        anchorRef={anchorRef}
        returnFocusRef={triggerRef}
        align="end"
        className="cxmp-filter-menu cxms-device-filter-menu"
        onClose={() => setOpen(false)}
      >
        <button
          type="button"
          className="cxmp-filter-menu-item"
          role="menuitemradio"
          aria-checked={selectedDeviceId === 'all'}
          data-menu-initial="true"
          data-device-option="all"
          onClick={() => select('all')}
        >
          <HostIcon token="network" />
          <span>{zh ? '全部设备' : 'All devices'}</span>
          <span className="cxmp-filter-check" aria-hidden="true">{selectedDeviceId === 'all' ? '✓' : ''}</span>
        </button>
        {devices.map(device => {
          const optionId = device.isSelf ? 'local' : device.nodeId
          const isSelected = selectedDeviceId === optionId || (device.isSelf && selectedDeviceId === device.nodeId)
          const tone = device.health === 'offline'
            ? 'offline'
            : device.health === 'healthy'
            ? 'online'
            : 'degraded'
          const display = device.isSelf
            ? (zh ? `本机 (${device.displayName})` : `This device (${device.displayName})`)
            : device.displayName
          return (
            <button
              key={device.nodeId}
              type="button"
              className="cxmp-filter-menu-item"
              role="menuitemradio"
              aria-checked={isSelected}
              data-device-option={optionId}
              onClick={() => select(optionId)}
            >
              <span className="cxms-device-dot" data-tone={tone} aria-hidden="true" />
              <span className="cxms-device-menu-label">{display}</span>
              <span className="cxmp-filter-check" aria-hidden="true">{isSelected ? '✓' : ''}</span>
            </button>
          )
        })}
      </HostMenuSurface>
    </span>
  )
}

export function ActiveDeviceFilterChip({
  devices,
  selectedDeviceId,
  onClear,
  zh,
}: {
  readonly devices: readonly MeshModelServiceDeviceNode[]
  readonly selectedDeviceId: string
  readonly onClear: () => void
  readonly zh: boolean
}) {
  if (!selectedDeviceId || selectedDeviceId === 'all') return null
  const matched = devices.find(d => (selectedDeviceId === 'local' ? d.isSelf : d.nodeId === selectedDeviceId))
  const label = matched
    ? (matched.isSelf
      ? (zh ? `本机 (${matched.displayName})` : `This device (${matched.displayName})`)
      : matched.displayName)
    : selectedDeviceId
  return (
    <div className="cxms-active-device-chip-row" data-active-device-filter-chip="true">
      <span className="cxms-active-device-chip">
        <HostIcon token="network" size={12} />
        <span>{zh ? `设备：${label}` : `Device: ${label}`}</span>
        <button
          type="button"
          className="cxms-active-device-chip-clear"
          aria-label={zh ? '清除设备筛选' : 'Clear device filter'}
          onClick={onClear}
        >
          <HostIcon token="close" size={12} />
        </button>
      </span>
    </div>
  )
}

export function ServiceDeviceBadges({
  summary,
  hasMeshDevices,
  zh,
}: {
  readonly summary: MeshModelServiceDeviceSummary | undefined
  readonly hasMeshDevices: boolean
  readonly zh: boolean
}) {
  if (!hasMeshDevices || !summary || summary.devices.length === 0) return null
  const visible = summary.devices.slice(0, 2)
  const extra = summary.devices.length - visible.length
  const fullList = summary.devices
    .map(d => (d.isSelf ? (zh ? `本机 (${d.displayName})` : `Local (${d.displayName})`) : d.displayName))
    .join(', ')

  return (
    <span
      className="cxms-service-devices-badges"
      title={zh ? `使用设备：${fullList}` : `Devices: ${fullList}`}
      data-service-device-badges={summary.canonicalServiceId}
    >
      {visible.map(d => {
        const tone = d.health === 'offline' ? 'offline' : d.health === 'healthy' ? 'online' : 'degraded'
        return (
          <span key={d.nodeId} className="cxms-service-device-pill">
            <span className="cxms-device-dot" data-tone={tone} aria-hidden="true" />
            <span>{d.isSelf ? (zh ? '本机' : 'Local') : d.displayName}</span>
          </span>
        )
      })}
      {extra > 0 ? <span className="cxms-service-device-pill cxms-service-device-more">+{extra}</span> : null}
    </span>
  )
}
