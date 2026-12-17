import { useMemo, useState } from 'react'
import { Button, SidebarSearchBar } from 'cordisx/ui'
import type { AdbDeviceDescriptor, AdbMeshNodeSummary } from '../types.js'
import { ExternalLinkIcon, ReloadIcon, SmartphoneIcon, UsbIcon, WifiIcon } from './mobile-adb-icons.js'
import { formatDeviceLabel } from './mobile-adb-pane-utils.js'

export interface MobileAdbEmptyStateProps {
  readonly zh: boolean
  readonly nodesLoaded: boolean
  readonly hasEnabledNode: boolean
  readonly canObserve: boolean
  readonly canFullControl?: boolean | undefined
  readonly selectedNode?: AdbMeshNodeSummary | undefined
  readonly devices?: readonly AdbDeviceDescriptor[] | undefined
  readonly selectedDevice?: AdbDeviceDescriptor | undefined
  readonly refreshing?: boolean | undefined
  readonly settingsHref: string
  readonly onSelectDevice?: ((serial: string) => void) | undefined
  readonly onRefresh?: (() => void) | undefined
  readonly onToggleWireless?: (() => void) | undefined
  readonly onNavigateToNodesSettings?: ((path: string) => void) | undefined
}

/**
 * Clean centered guidance state & searchable device picker for `MobileAdbPane`:
 * - Unauthorized / disabled / unavailable node -> centered monochrome guidance with
 *   actionable `前往节点设置` + `重新检测` buttons (zero stuck disabled toolbar dropdown).
 * - Enabled node with available Android devices before selection -> universal flush Host
 *   `SidebarSearchBar` + clickable device cards matching `BrowserCdpNewTabView`.
 */
export function MobileAdbEmptyState({
  zh,
  nodesLoaded,
  hasEnabledNode,
  canObserve,
  canFullControl = false,
  selectedNode,
  devices = [],
  selectedDevice,
  refreshing = false,
  settingsHref,
  onSelectDevice,
  onRefresh,
  onToggleWireless,
  onNavigateToNodesSettings,
}: MobileAdbEmptyStateProps) {
  const [filterQuery, setFilterQuery] = useState('')

  const filteredDevices = useMemo(() => {
    const q = filterQuery.trim().toLowerCase()
    if (!q) return devices
    return devices.filter(dev =>
      dev.serial.toLowerCase().includes(q)
      || (dev.model?.toLowerCase().includes(q) ?? false)
      || dev.displayName.toLowerCase().includes(q)
    )
  }, [devices, filterQuery])

  const openSettings = () => {
    if (onNavigateToNodesSettings) {
      onNavigateToNodesSettings(settingsHref)
    } else if (typeof window !== 'undefined') {
      window.location.assign(settingsHref)
    }
  }

  // Searchable device picker when node is authorized and devices exist, before one is selected
  if (nodesLoaded && canObserve && devices.length > 0 && !selectedDevice && onSelectDevice) {
    return (
      <div className="cxm-picker-view" data-adb-device-picker="true">
        <SidebarSearchBar
          open={true}
          autoFocus={false}
          className="cxm-picker-search-bar"
          value={filterQuery}
          onChange={setFilterQuery}
          placeholder={zh ? '搜索设备型号或序列号…' : 'Search device model or serial…'}
          aria-label={zh ? '搜索设备型号或序列号' : 'Search device model or serial'}
          clearLabel={zh ? '清除搜索' : 'Clear search'}
        />
        <div className="cxm-picker-scroll">
          {filteredDevices.length === 0
            ? (
              <div className="cxm-picker-empty">
                {zh ? '没有匹配的安卓设备' : 'No matching Android devices'}
              </div>
            )
            : (
              <div className="cxm-picker-list" role="list">
                {filteredDevices.map(dev => (
                  <button
                    key={dev.serial}
                    type="button"
                    className="cxm-picker-card"
                    data-device-card={dev.serial}
                    onClick={() => onSelectDevice(dev.serial)}
                  >
                    <span className="cxm-picker-card-icon">
                      {dev.carrier === 'adb' ? <WifiIcon size={16} /> : <UsbIcon size={16} />}
                    </span>
                    <span className="cxm-picker-card-body">
                      <span className="cxm-picker-card-title">{dev.model || dev.serial}</span>
                      <span className="cxm-picker-card-meta">{formatDeviceLabel(dev, zh)}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
        </div>
      </div>
    )
  }

  const isUnavailable = Boolean(selectedNode && !selectedNode.available)
  const isUnauthorized = nodesLoaded && (!hasEnabledNode || !canObserve)
  const isUsbUnauthorized = Boolean(
    nodesLoaded && canObserve && selectedDevice && selectedDevice.state === 'unauthorized',
  )
  const isWaitingForFrame = Boolean(nodesLoaded && canObserve && selectedDevice && selectedDevice.state === 'device')

  const title = !nodesLoaded
    ? (zh ? '正在发现支持安卓 ADB 的节点…' : 'Discovering mobile-adb nodes…')
    : isUnavailable
    ? (zh ? '当前节点未检测到可用的 adb 工具' : 'ADB tool unavailable on this node')
    : isUnauthorized
    ? (zh ? '尚未启用安卓手机 (mobile-adb) 能力' : 'Android ADB is not enabled on this node')
    : isUsbUnauthorized
    ? (zh ? '请在手机上允许 USB 调试授权' : 'Allow USB debugging on the Android device')
    : isWaitingForFrame
    ? (zh ? '正在连接安卓设备画面…' : 'Connecting to Android device…')
    : (zh ? '未检测到已连接的安卓设备' : 'No Android devices connected')

  const description = !nodesLoaded
    ? (zh
      ? '正在检查本机及已配对 Mesh 节点的安卓手机连接能力。'
      : 'Checking local and paired Mesh nodes for mobile-adb.')
    : isUnauthorized
    ? (selectedNode?.unavailableReason
      ?? (zh
        ? '请在「连接 / 节点与设备」中为目标本机或远端节点开启「仅查看」、「批注检查」或「轻交互」权限，即可通过 USB 或无线 ADB 审查与操作安卓界面。'
        : 'Enable "View only", "Comment & Inspect", or "Interact" for mobile-adb under Connections / Nodes & Devices to inspect Android devices over USB or wireless ADB.'))
    : isWaitingForFrame
    ? (selectedDevice
      ? formatDeviceLabel(selectedDevice, zh)
      : (zh ? '正在获取设备画面与控件层级…' : 'Capturing device screen and UI hierarchy…'))
    : (zh
      ? '请通过 USB 数据线连接手机并开启「USB 调试」，或在「完全控制」模式下执行无线 adb connect <IP:端口> 连接设备。'
      : 'Connect an Android phone over USB with USB debugging enabled, or connect wirelessly via adb connect <host:port>.')

  return (
    <div className="cxm-empty-stage" data-adb-empty-state="true">
      <SmartphoneIcon size={28} className="cxm-empty-icon" />
      <p className="cxm-empty-title">{title}</p>
      <p className="cxm-empty-desc">{description}</p>
      {nodesLoaded && !isWaitingForFrame
        ? (
          <div className="cxm-empty-actions">
            {isUnauthorized
              ? (
                <Button
                  size="small"
                  variant="primary"
                  data-action="open-nodes-settings"
                  data-href={settingsHref}
                  onClick={openSettings}
                >
                  <ExternalLinkIcon size={14} />
                  <span>{zh ? '前往节点设置' : 'Open node settings'}</span>
                </Button>
              )
              : null}
            {!isUnauthorized && canFullControl && onToggleWireless
              ? (
                <Button
                  size="small"
                  variant="secondary"
                  data-action="empty-toggle-wireless"
                  onClick={onToggleWireless}
                >
                  <WifiIcon size={14} />
                  <span>{zh ? '无线 ADB 连接' : 'Wireless ADB connect'}</span>
                </Button>
              )
              : null}
            {onRefresh
              ? (
                <Button
                  size="small"
                  variant={isUnauthorized ? 'secondary' : 'primary'}
                  disabled={refreshing}
                  data-action="retry-discovery"
                  onClick={onRefresh}
                >
                  <ReloadIcon size={14} />
                  <span>{zh ? '重新检测' : 'Rescan'}</span>
                </Button>
              )
              : null}
          </div>
        )
        : null}
    </div>
  )
}
