import { useState } from 'react'
import { Button, IconButton, Popover, Select, StatusBadge, Switch } from 'cordisx/ui'
import type { AdbDeviceDescriptor, AdbMeshNodeSummary, MobileAdbPaneMode } from '../types.js'
import {
  ActionEffectsIcon,
  CommentIcon,
  ExternalLinkIcon,
  LockIcon,
  ServerIcon,
  SettingsIcon,
  SmartphoneIcon,
  UsbIcon,
  WifiIcon,
} from './mobile-adb-icons.js'
import { accessLevelLabel, formatDeviceLabel } from './mobile-adb-pane-utils.js'

export interface MobileAdbToolbarProps {
  readonly zh: boolean
  readonly nodes: readonly AdbMeshNodeSummary[]
  readonly selectedNode?: AdbMeshNodeSummary | undefined
  readonly devices: readonly AdbDeviceDescriptor[]
  readonly selectedDevice?: AdbDeviceDescriptor | undefined
  readonly resolutionText?: string | undefined
  readonly mode: MobileAdbPaneMode
  readonly canObserve: boolean
  readonly canInteract: boolean
  readonly canFullControl?: boolean | undefined
  readonly showEffects?: boolean | undefined
  readonly interactDisabledTooltip?: string | undefined
  readonly settingsHref?: string | undefined
  readonly onNodeChange: (nodeId: string) => void
  readonly onDeviceChange: (serial: string) => void
  readonly onModeChange: (mode: MobileAdbPaneMode) => void
  readonly onToggleEffects?: (() => void) | undefined
  readonly onToggleWireless?: (() => void) | undefined
  readonly onOpenNodesSettings?: (() => void) | undefined
}

/**
 * Minimalist single-row monochrome toolbar for `MobileAdbPane` built 100% with `cordisx/ui`:
 * - Far left: Phone/Node icon button (with status dot + quick node/device info popover)
 * - Center: Flexible Android Device `Select` (`cordisx/ui`)
 * - Far right: Single Annotate mode toggle `IconButton` + Settings `Popover`
 */
export function MobileAdbToolbar({
  zh,
  nodes,
  selectedNode,
  devices,
  selectedDevice,
  resolutionText,
  mode,
  canObserve,
  canInteract,
  canFullControl = false,
  showEffects = true,
  interactDisabledTooltip,
  settingsHref,
  onNodeChange,
  onDeviceChange,
  onModeChange,
  onToggleEffects,
  onToggleWireless,
  onOpenNodesSettings,
}: MobileAdbToolbarProps) {
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const nodeOptions = nodes.map(node => ({
    value: node.nodeId,
    label: `${node.isSelf ? (zh ? '本机' : 'Local') : (zh ? '远端' : 'Remote')} · ${node.displayName}`,
  }))

  const deviceOptions = devices.map(dev => ({
    value: dev.serial,
    label: formatDeviceLabel(dev, zh),
  }))

  const deviceSummary = selectedDevice
    ? `${selectedDevice.carrier === 'adb' ? (zh ? '无线 ADB' : 'Wireless') : 'USB'}${
      resolutionText ? ` · ${resolutionText}` : ''
    }`
    : (selectedNode
      ? `${selectedNode.displayName} · ${accessLevelLabel(selectedNode.accessLevel, zh)}`
      : (zh ? '未连接设备' : 'No device'))

  const isAnnotating = mode === 'review'

  const renderNodeAndConnectionSection = () => (
    <div className="cxm-menu-section">
      <div className="cxm-menu-header">
        <span className="cxm-menu-title">
          <ServerIcon size={13} />
          <span>{zh ? 'Mesh 节点' : 'Mesh node'}</span>
        </span>
        {selectedNode
          ? (
            <StatusBadge
              tone={canInteract ? 'success' : canObserve ? 'neutral' : 'warning'}
              data-adb-access-badge={selectedNode.accessLevel}
              title={selectedNode.unavailableReason ?? accessLevelLabel(selectedNode.accessLevel, zh)}
            >
              {!canInteract ? <LockIcon size={11} /> : null}
              <span>{accessLevelLabel(selectedNode.accessLevel, zh)}</span>
            </StatusBadge>
          )
          : null}
      </div>
      <Select
        className="cxm-menu-select"
        density="compact"
        prefixIcon={<ServerIcon size={13} />}
        aria-label={zh ? '选择 Mesh 节点' : 'Select Mesh node'}
        placeholder={zh ? '无可用节点' : 'No nodes'}
        data-select-id="adb-node"
        value={selectedNode?.nodeId ?? ''}
        options={nodeOptions}
        disabled={nodeOptions.length === 0}
        onChange={onNodeChange}
      />
      {selectedDevice
        ? (
          <div className="cxm-menu-meta-row">
            <span className="cxm-menu-meta-lead">
              {selectedDevice.carrier === 'adb' ? <WifiIcon size={13} /> : <UsbIcon size={13} />}
              <span>{zh ? '连接方式' : 'Connection'}</span>
            </span>
            <StatusBadge tone="neutral" data-adb-carrier-badge={selectedDevice.carrier}>
              <span>
                {selectedDevice.carrier === 'adb' ? (zh ? '无线 ADB' : 'Wireless') : 'USB'}
                {resolutionText ? ` · ${resolutionText}` : ''}
              </span>
            </StatusBadge>
          </div>
        )
        : null}
    </div>
  )

  return (
    <div
      className="cxm-toolbar"
      role="toolbar"
      aria-label={zh ? '安卓手机工具栏' : 'Android ADB toolbar'}
      data-single-row-toolbar="true"
    >
      <div className="cxm-toolbar-cluster">
        <Popover
          open={deviceMenuOpen}
          onOpenChange={open => {
            setDeviceMenuOpen(open)
            if (open) setSettingsOpen(false)
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '安卓设备与节点菜单' : 'Android device and node menu'}
          className="cxm-popover-panel"
          trigger={
            <IconButton
              icon={<SmartphoneIcon size={15} />}
              label={zh ? '安卓设备' : 'Android device'}
              description={deviceSummary}
              statusDot={selectedDevice && canObserve ? 'connected' : 'idle'}
              aria-haspopup="dialog"
              aria-expanded={deviceMenuOpen}
              data-action="adb-device-menu"
              onClick={() => setDeviceMenuOpen(open => !open)}
            />
          }
          content={
            <div className="cxm-menu" data-adb-device-popover="true">
              {renderNodeAndConnectionSection()}
            </div>
          }
        />
      </div>

      <div className="cxm-device-picker">
        <Select
          className="cxm-device-select"
          density="compact"
          portal
          prefixIcon={<SmartphoneIcon size={13} />}
          aria-label={zh ? '选择安卓设备' : 'Select Android device'}
          placeholder={canObserve
            ? (zh ? '未检测到安卓设备…' : 'No Android devices…')
            : (zh ? '等待节点授权…' : 'Awaiting access…')}
          data-select-id="adb-device"
          disabled={!canObserve || deviceOptions.length === 0}
          value={selectedDevice?.serial ?? ''}
          options={deviceOptions}
          onChange={onDeviceChange}
        />
      </div>

      <div className="cxm-toolbar-cluster">
        <IconButton
          icon={<CommentIcon size={14} />}
          label={zh ? '批注模式' : 'Annotate mode'}
          title={!canInteract
            ? (interactDisabledTooltip
              ?? (zh ? '当前节点仅支持批注模式' : 'Node policy restricts pane to annotate mode'))
            : isAnnotating
            ? (zh ? '批注模式已开启（点击切换回操作模式）' : 'Annotate mode ON (click to return to operate mode)')
            : (zh
              ? '批注模式（开启后点击或框选元素评论；关闭为操作模式）'
              : 'Annotate mode (click or drag to comment; off = operate mode)')}
          active={isAnnotating}
          aria-pressed={isAnnotating}
          aria-disabled={!canInteract || undefined}
          data-action="toggle-annotate-mode"
          data-adb-mode-toggle="true"
          onClick={() => {
            if (!canInteract) return
            onModeChange(isAnnotating ? 'interact' : 'review')
          }}
        />

        <Popover
          open={settingsOpen}
          onOpenChange={open => {
            setSettingsOpen(open)
            if (open) setDeviceMenuOpen(false)
          }}
          placement="bottom"
          align="end"
          aria-label={zh ? '安卓手机面板设置' : 'Android ADB pane settings'}
          className="cxm-popover-panel"
          trigger={
            <IconButton
              icon={<SettingsIcon size={14} />}
              label={zh ? '设置' : 'Settings'}
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              data-action="adb-settings-menu"
              onClick={() => setSettingsOpen(open => !open)}
            />
          }
          content={
            <div className="cxm-menu" data-adb-settings-popover="true">
              {renderNodeAndConnectionSection()}
              {onToggleEffects
                ? (
                  <>
                    <div className="cxm-menu-divider" />
                    <div className="cxm-menu-row">
                      <div className="cxm-menu-row-lead">
                        <span className="cxm-menu-row-icon">
                          <ActionEffectsIcon size={14} />
                        </span>
                        <div className="cxm-menu-row-copy">
                          <span className="cxm-menu-row-label">{zh ? '显示操作效果' : 'Action overlay'}</span>
                          <span className="cxm-menu-row-desc">
                            {zh ? '显示触控涟漪与滑动轨迹' : 'Show tap ripples & swipe trails'}
                          </span>
                        </div>
                      </div>
                      <Switch
                        size="small"
                        checked={showEffects}
                        aria-label={zh ? '显示操作效果' : 'Action overlay'}
                        data-action="toggle-action-overlay"
                        onChange={() => onToggleEffects()}
                      />
                    </div>
                  </>
                )
                : null}
              {canFullControl && onToggleWireless
                ? (
                  <>
                    <div className="cxm-menu-divider" />
                    <Button
                      size="small"
                      variant="secondary"
                      className="cxm-menu-full-btn"
                      data-action="menu-toggle-wireless-connect"
                      onClick={() => {
                        onToggleWireless()
                        setSettingsOpen(false)
                      }}
                    >
                      <WifiIcon size={13} />
                      <span>{zh ? '无线 ADB 连接 (host:port)' : 'Wireless ADB connect'}</span>
                    </Button>
                  </>
                )
                : null}
              {onOpenNodesSettings || settingsHref
                ? (
                  <>
                    <div className="cxm-menu-divider" />
                    <Button
                      size="small"
                      variant="secondary"
                      className="cxm-menu-full-btn"
                      data-action="open-nodes-settings"
                      onClick={() => {
                        setSettingsOpen(false)
                        if (onOpenNodesSettings) {
                          onOpenNodesSettings()
                        } else if (settingsHref) {
                          window.location.assign(settingsHref)
                        }
                      }}
                    >
                      <ExternalLinkIcon size={13} />
                      <span>{zh ? '节点与设备权限设置' : 'Nodes & Devices settings'}</span>
                    </Button>
                  </>
                )
                : null}
            </div>
          }
        />
      </div>
    </div>
  )
}
