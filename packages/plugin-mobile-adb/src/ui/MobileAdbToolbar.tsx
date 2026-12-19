import { useState } from 'react'
import { Button, IconButton, Popover, Select, Switch } from 'cordisx/ui'
import type {
  AdbDeviceDescriptor,
  AdbMeshNodeSummary,
  ConversationPaneReviewCommentsController,
  MobileAdbPaneMode,
} from '../types.js'
import {
  ActionEffectsIcon,
  CheckIcon,
  ChevronRightIcon,
  CommentIcon,
  FilmIcon,
  MonitorIcon,
  MoreVerticalIcon,
  ServerIcon,
  SettingsIcon,
  SmartphoneIcon,
  UsbIcon,
  WifiIcon,
} from './mobile-adb-icons.js'
import { accessLevelLabel, formatDeviceLabel } from './mobile-adb-pane-utils.js'
import { MobileReviewCommentsPopover } from './MobileReviewCommentsPopover.js'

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
  readonly reviewComments?: ConversationPaneReviewCommentsController | undefined
  readonly onNodeChange: (nodeId: string) => void
  readonly onDeviceChange: (serial: string) => void
  readonly onModeChange: (mode: MobileAdbPaneMode) => void
  readonly onToggleEffects?: (() => void) | undefined
  readonly onToggleWireless?: (() => void) | undefined
  readonly onOpenNodesSettings?: (() => void) | undefined
}

const PANE_OBSERVABILITY_SETTINGS_PATH = '/manager/pane-observability'

function formatNodeRowLabel(node: AdbMeshNodeSummary, zh: boolean): string {
  if (node.isSelf) {
    return node.displayName && node.displayName !== '本机' && node.displayName !== 'Local'
      ? `${zh ? '本机' : 'Local'} · ${node.displayName}`
      : (zh ? '本机' : 'Local')
  }
  return node.displayName
}

/**
 * Minimalist single-row monochrome toolbar for `MobileAdbPane` aligned 1:1 with `BrowserCdpToolbar`:
 * - Far left: 2-row cascading connection menu (`[📱●]` -> Phone ▸, Device/Node ▸; zero `<select>` / status badge)
 * - Center: Compact Android Device `Select` when observable devices exist; clean flex spacer when unconnected
 * - Far right: Annotate toggle (`30×30`, defaults OFF) + More options menu (`30×30`, `gap: 4px`, `12px` inset)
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
  reviewComments,
  onNodeChange,
  onDeviceChange,
  onModeChange,
  onToggleEffects,
  onToggleWireless,
  onOpenNodesSettings,
}: MobileAdbToolbarProps) {
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false)
  const [activeSubmenu, setActiveSubmenu] = useState<'device' | 'node' | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)

  const deviceOptions = devices.map(dev => ({
    value: dev.serial,
    label: formatDeviceLabel(dev, zh),
  }))

  const activePhoneLabel = selectedDevice
    ? formatDeviceLabel(selectedDevice, zh)
    : (zh ? '手机' : 'Phone')
  const activeNodeLabel = selectedNode
    ? formatNodeRowLabel(selectedNode, zh)
    : (zh ? '设备' : 'Device')

  const deviceSummary = selectedDevice
    ? `${selectedDevice.carrier === 'adb' ? (zh ? '无线 ADB' : 'Wireless') : 'USB'}${
      resolutionText ? ` · ${resolutionText}` : ''
    }`
    : (selectedNode
      ? `${selectedNode.displayName} · ${accessLevelLabel(selectedNode.accessLevel, zh)}`
      : (zh ? '未连接设备' : 'No device'))

  const isAnnotating = canObserve && mode === 'review'

  const closeConnectionMenu = () => {
    setDeviceMenuOpen(false)
    setActiveSubmenu(null)
  }

  const openNodesSettings = () => {
    closeConnectionMenu()
    setSettingsOpen(false)
    setReviewPopoverOpen(false)
    if (onOpenNodesSettings) {
      onOpenNodesSettings()
    } else if (typeof window !== 'undefined') {
      window.location.assign(settingsHref ?? '/manager/mesh/nodes')
    }
  }

  const renderStickyManageDevicesHeader = (hasItems: boolean) => (
    <div className="cxm-submenu-sticky-head">
      <Button
        size="small"
        variant="ghost"
        className="cxm-browser-menu-item"
        role="menuitem"
        data-action="open-manage-devices"
        onClick={openNodesSettings}
      >
        <SettingsIcon size={16} />
        <span>{zh ? '管理设备' : 'Manage devices'}</span>
      </Button>
      {hasItems ? <div className="cxm-browser-menu-divider" /> : null}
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
            if (!open) setActiveSubmenu(null)
            if (open) {
              setSettingsOpen(false)
              setReviewPopoverOpen(false)
            }
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '安卓设备与节点连接管理' : 'Android device and node connection manager'}
          className="cxm-popover-panel"
          style={{ padding: 0, overflow: 'visible' }}
          trigger={
            <IconButton
              size="small"
              icon={<SmartphoneIcon size={16} />}
              label={zh ? '连接管理（电脑 / 设备）' : 'Connection manager (node / device)'}
              description={deviceSummary}
              statusDot={selectedDevice && canObserve ? 'connected' : 'idle'}
              aria-haspopup="menu"
              aria-expanded={deviceMenuOpen}
              data-action="adb-device-menu"
              onClick={() => {
                setDeviceMenuOpen(open => {
                  const next = !open
                  if (!next) setActiveSubmenu(null)
                  if (next) {
                    setSettingsOpen(false)
                    setReviewPopoverOpen(false)
                  }
                  return next
                })
              }}
            />
          }
          content={
            <div className="cxm-identity-menu-wrap" data-adb-device-popover="true">
              <div className="cxm-browser-menu cxm-identity-menu" role="menu">
                {/* Row 1: Android Phone */}
                <button
                  type="button"
                  role="menuitem"
                  className="cxm-identity-menu-row"
                  data-menu-row="device"
                  data-active={activeSubmenu === 'device' ? 'true' : 'false'}
                  aria-haspopup="menu"
                  aria-expanded={activeSubmenu === 'device'}
                  title={activePhoneLabel}
                  onMouseEnter={() => setActiveSubmenu('device')}
                  onClick={() => setActiveSubmenu(cur => (cur === 'device' ? null : 'device'))}
                >
                  {selectedDevice?.carrier === 'adb' ? <WifiIcon size={16} /> : <SmartphoneIcon size={16} />}
                  <span className="cxm-browser-menu-label">{activePhoneLabel}</span>
                  <ChevronRightIcon size={14} className="cxm-menu-trailing-icon" />
                </button>

                {/* Row 2: Host Device / Computer */}
                <button
                  type="button"
                  role="menuitem"
                  className="cxm-identity-menu-row"
                  data-menu-row="node"
                  data-active={activeSubmenu === 'node' ? 'true' : 'false'}
                  aria-haspopup="menu"
                  aria-expanded={activeSubmenu === 'node'}
                  title={activeNodeLabel}
                  onMouseEnter={() => setActiveSubmenu('node')}
                  onClick={() => setActiveSubmenu(cur => (cur === 'node' ? null : 'node'))}
                >
                  <MonitorIcon size={16} />
                  <span className="cxm-browser-menu-label">{activeNodeLabel}</span>
                  <ChevronRightIcon size={14} className="cxm-menu-trailing-icon" />
                </button>

                {canFullControl && onToggleWireless
                  ? (
                    <>
                      <div className="cxm-browser-menu-divider" />
                      <Button
                        size="small"
                        variant="ghost"
                        className="cxm-browser-menu-item"
                        role="menuitem"
                        data-action="menu-toggle-wireless-connect"
                        onMouseEnter={() => setActiveSubmenu(null)}
                        onClick={() => {
                          closeConnectionMenu()
                          onToggleWireless()
                        }}
                      >
                        <WifiIcon size={16} />
                        <span>{zh ? '无线 ADB 连接' : 'Wireless ADB connect'}</span>
                      </Button>
                    </>
                  )
                  : null}
              </div>

              {/* Cascading Submenu: Android Phones */}
              {activeSubmenu === 'device'
                ? (
                  <div className="cxm-submenu-panel" role="menu" data-adb-device-submenu="true">
                    {devices.length > 0
                      ? (
                        <div className="cxm-submenu-scroll">
                          {devices.map(dev => {
                            const selected = dev.serial === selectedDevice?.serial
                            const label = formatDeviceLabel(dev, zh)
                            return (
                              <button
                                key={dev.serial}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxm-identity-menu-row"
                                data-device-option={dev.serial}
                                data-selected={selected ? 'true' : 'false'}
                                onClick={() => {
                                  onDeviceChange(dev.serial)
                                  closeConnectionMenu()
                                }}
                              >
                                {dev.carrier === 'adb' ? <WifiIcon size={16} /> : <UsbIcon size={16} />}
                                <span className="cxm-browser-menu-label">{label}</span>
                                {selected ? <CheckIcon size={14} className="cxm-menu-trailing-icon" /> : null}
                              </button>
                            )
                          })}
                        </div>
                      )
                      : (
                        <div className="cxm-submenu-empty">
                          {zh ? '暂无已连接手机' : 'No connected phones'}
                        </div>
                      )}
                  </div>
                )
                : null}

              {/* Cascading Submenu: Host Devices / Mesh Nodes */}
              {activeSubmenu === 'node'
                ? (
                  <div className="cxm-submenu-panel" role="menu" data-adb-node-submenu="true">
                    {renderStickyManageDevicesHeader(nodes.length > 0)}
                    {nodes.length > 0
                      ? (
                        <div className="cxm-submenu-scroll">
                          {nodes.map(node => {
                            const selected = node.nodeId === selectedNode?.nodeId
                            const label = formatNodeRowLabel(node, zh)
                            return (
                              <button
                                key={node.nodeId}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxm-identity-menu-row"
                                data-node-option={node.nodeId}
                                data-selected={selected ? 'true' : 'false'}
                                onClick={() => {
                                  onNodeChange(node.nodeId)
                                  closeConnectionMenu()
                                }}
                              >
                                <MonitorIcon size={16} />
                                <span className="cxm-browser-menu-label">{label}</span>
                                {selected ? <CheckIcon size={14} className="cxm-menu-trailing-icon" /> : null}
                              </button>
                            )
                          })}
                        </div>
                      )
                      : null}
                  </div>
                )
                : null}
            </div>
          }
        />
      </div>

      {canObserve && deviceOptions.length > 0
        ? (
          <div className="cxm-device-picker">
            <Select
              className="cxm-device-select"
              density="compact"
              portal
              prefixIcon={<SmartphoneIcon size={16} />}
              aria-label={zh ? '选择安卓设备' : 'Select Android device'}
              placeholder={zh ? '选择安卓设备…' : 'Select Android device…'}
              data-select-id="adb-device"
              value={selectedDevice?.serial ?? ''}
              options={deviceOptions}
              onChange={onDeviceChange}
            />
          </div>
        )
        : <div className="cxm-toolbar-spacer" aria-hidden="true" />}

      <div className="cxm-toolbar-cluster">
        <div className="cxm-annotate-anchor">
          <IconButton
            size="small"
            icon={<CommentIcon size={16} />}
            label={zh ? '批注模式' : 'Annotate mode'}
            title={!canObserve
              ? (interactDisabledTooltip
                ?? (zh ? '请先在节点设置中启用安卓手机能力' : 'Enable mobile-adb in node settings first'))
              : isAnnotating
              ? (zh
                ? (canInteract ? '批注模式已开启（点击切换回操作模式）' : '批注模式已开启（点击退出批注模式）')
                : (canInteract
                  ? 'Annotate mode ON (click to return to operate mode)'
                  : 'Annotate mode ON (click to exit annotate mode)'))
              : (zh
                ? (canInteract
                  ? '批注模式（开启后点击或框选元素评论；关闭为操作模式）'
                  : '批注模式（开启后点击或框选元素评论；当前节点仅支持查看与批注）')
                : (canInteract
                  ? 'Annotate mode (click or drag to comment; off = operate mode)'
                  : 'Annotate mode (click or drag to comment; node is read-only)'))}
            active={isAnnotating}
            aria-pressed={isAnnotating}
            disabled={!canObserve}
            data-action="toggle-annotate-mode"
            data-adb-mode-toggle="true"
            onClick={() => {
              if (!canObserve) return
              onModeChange(isAnnotating ? 'interact' : 'review')
            }}
          />
          <MobileReviewCommentsPopover
            zh={zh}
            open={reviewPopoverOpen}
            onOpenChange={open => {
              setReviewPopoverOpen(open)
              if (open) {
                closeConnectionMenu()
                setSettingsOpen(false)
              }
            }}
            reviewComments={reviewComments}
          />
        </div>

        <Popover
          open={settingsOpen}
          onOpenChange={open => {
            setSettingsOpen(open)
            if (open) {
              closeConnectionMenu()
              setReviewPopoverOpen(false)
            }
          }}
          placement="bottom"
          align="end"
          aria-label={zh ? '安卓手机菜单' : 'Android ADB menu'}
          className="cxm-popover-panel"
          style={{ padding: 0, overflow: 'visible' }}
          trigger={
            <IconButton
              size="small"
              icon={<MoreVerticalIcon size={16} />}
              label={zh ? '更多选项' : 'More options'}
              aria-haspopup="menu"
              aria-expanded={settingsOpen}
              data-action="adb-settings-menu"
              onClick={() => {
                setSettingsOpen(open => {
                  const next = !open
                  if (next) {
                    closeConnectionMenu()
                    setReviewPopoverOpen(false)
                  }
                  return next
                })
              }}
            />
          }
          content={
            <div className="cxm-browser-menu" role="menu" data-adb-settings-popover="true">
              {onToggleEffects
                ? (
                  <div className="cxm-browser-menu-toggle">
                    <span className="cxm-browser-menu-toggle-lead">
                      <ActionEffectsIcon size={16} />
                      <span>{zh ? '显示操作效果' : 'Action overlay'}</span>
                    </span>
                    <Switch
                      size="small"
                      checked={showEffects}
                      aria-label={zh ? '显示操作效果' : 'Action overlay'}
                      data-action="toggle-action-overlay"
                      onChange={() => onToggleEffects()}
                    />
                  </div>
                )
                : null}
              {canFullControl && onToggleWireless
                ? (
                  <Button
                    size="small"
                    variant="ghost"
                    className="cxm-browser-menu-item"
                    role="menuitem"
                    data-action="settings-toggle-wireless-connect"
                    onClick={() => {
                      setSettingsOpen(false)
                      onToggleWireless()
                    }}
                  >
                    <WifiIcon size={16} />
                    <span>{zh ? '无线 ADB 连接' : 'Wireless ADB connect'}</span>
                  </Button>
                )
                : null}

              <div className="cxm-browser-menu-divider" />

              <Button
                size="small"
                variant="ghost"
                className="cxm-browser-menu-item"
                role="menuitem"
                data-action="open-nodes-settings"
                onClick={openNodesSettings}
              >
                <ServerIcon size={16} />
                <span>{zh ? '节点与设备管理' : 'Nodes & Devices'}</span>
              </Button>
              <Button
                size="small"
                variant="ghost"
                className="cxm-browser-menu-item"
                role="menuitem"
                data-action="open-observability-settings"
                onClick={() => {
                  setSettingsOpen(false)
                  if (typeof window !== 'undefined') {
                    window.location.assign(PANE_OBSERVABILITY_SETTINGS_PATH)
                  }
                }}
              >
                <FilmIcon size={16} />
                <span>{zh ? '记录与录屏设置' : 'Activity & Recording'}</span>
              </Button>
            </div>
          }
        />
      </div>
    </div>
  )
}
