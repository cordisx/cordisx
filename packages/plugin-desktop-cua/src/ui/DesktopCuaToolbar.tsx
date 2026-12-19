import { useState } from 'react'
import { Button, IconButton, Popover, Select, Switch } from 'cordisx/ui'
import type {
  ConversationPaneReviewCommentsController,
  CuaDisplayInfo,
  CuaMeshNodeSummary,
  CuaWindowInfo,
  DesktopCuaPaneMode,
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
  WindowIcon,
} from './desktop-cua-icons.js'
import { accessLevelLabel, formatDisplayKey, formatDisplayLabel, formatWindowLabel } from './desktop-cua-pane-utils.js'
import { DesktopReviewCommentsPopover } from './DesktopReviewCommentsPopover.js'

export interface DesktopCuaToolbarProps {
  readonly zh: boolean
  readonly nodes: readonly CuaMeshNodeSummary[]
  readonly selectedNode?: CuaMeshNodeSummary | undefined
  readonly displays?: readonly CuaDisplayInfo[] | undefined
  readonly windows: readonly CuaWindowInfo[]
  readonly appIcons?: Readonly<Record<string, string>> | undefined
  readonly selectedWindowKey: string
  readonly mode: DesktopCuaPaneMode
  readonly canObserve: boolean
  readonly canInteract: boolean
  readonly showEffects: boolean
  readonly interactDisabledTooltip?: string | undefined
  readonly settingsHref?: string | undefined
  readonly reviewComments?: ConversationPaneReviewCommentsController | undefined
  readonly onNodeChange: (nodeId: string) => void
  readonly onWindowChange: (windowKey: string) => void
  readonly onModeChange: (mode: DesktopCuaPaneMode) => void
  readonly onToggleEffects: () => void
  readonly onOpenNodesSettings?: (() => void) | undefined
}

const PANE_OBSERVABILITY_SETTINGS_PATH = '/manager/pane-observability'

function formatNodeRowLabel(node: CuaMeshNodeSummary, zh: boolean): string {
  if (node.isSelf) {
    return node.displayName && node.displayName !== '本机' && node.displayName !== 'Local'
      ? `${zh ? '本机' : 'Local'} · ${node.displayName}`
      : (zh ? '本机' : 'Local')
  }
  return node.displayName
}

/**
 * Minimalist single-row monochrome toolbar for `DesktopCuaPane` aligned 1:1 with `BrowserCdpToolbar`:
 * - Far left: 2-row cascading connection menu (`[🖥️●]` -> Window ▸, Computer/Node ▸; zero `<select>` / status badge)
 * - Center: Compact Window `Select` when observable windows exist; clean flex spacer when unconnected
 * - Far right: Annotate toggle (`30×30`, defaults OFF) + More options menu (`30×30`, `gap: 4px`, `12px` inset)
 */
export function DesktopCuaToolbar({
  zh,
  nodes,
  selectedNode,
  displays = [],
  windows,
  appIcons,
  selectedWindowKey,
  mode,
  canObserve,
  canInteract,
  showEffects,
  interactDisabledTooltip,
  settingsHref,
  reviewComments,
  onNodeChange,
  onWindowChange,
  onModeChange,
  onToggleEffects,
  onOpenNodesSettings,
}: DesktopCuaToolbarProps) {
  const [nodeMenuOpen, setNodeMenuOpen] = useState(false)
  const [activeSubmenu, setActiveSubmenu] = useState<'window' | 'node' | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)

  const targetOptions = [
    ...displays.map(display => ({
      value: formatDisplayKey(display),
      label: formatDisplayLabel(display, zh),
    })),
    ...windows.map(win => ({
      value: `${win.pid}:${win.windowId}`,
      label: formatWindowLabel(win),
    })),
  ]

  const selectedDisplay = displays.find(display => formatDisplayKey(display) === selectedWindowKey)
  const selectedWindow = windows.find(win => `${win.pid}:${win.windowId}` === selectedWindowKey)
  const activeTargetIcon = selectedDisplay
    ? <MonitorIcon size={16} />
    : selectedWindow && appIcons?.[selectedWindow.appName]
    ? <img src={appIcons[selectedWindow.appName]} alt="" className="cxc-menu-app-icon" />
    : <WindowIcon size={16} />
  const activeWindowLabel = selectedDisplay
    ? formatDisplayLabel(selectedDisplay, zh)
    : selectedWindow
    ? formatWindowLabel(selectedWindow)
    : (zh ? '窗口' : 'Window')
  const activeNodeLabel = selectedNode
    ? formatNodeRowLabel(selectedNode, zh)
    : (zh ? '设备' : 'Device')

  const nodeDescription = selectedNode
    ? `${selectedNode.displayName} · ${accessLevelLabel(selectedNode.accessLevel, zh)}`
    : (zh ? '无可用节点' : 'No nodes')

  const isAnnotating = canObserve && mode === 'review'

  const closeConnectionMenu = () => {
    setNodeMenuOpen(false)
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
    <div className="cxc-submenu-sticky-head">
      <Button
        size="small"
        variant="ghost"
        className="cxc-browser-menu-item"
        role="menuitem"
        data-action="open-manage-devices"
        onClick={openNodesSettings}
      >
        <SettingsIcon size={16} />
        <span>{zh ? '管理设备' : 'Manage devices'}</span>
      </Button>
      {hasItems ? <div className="cxc-browser-menu-divider" /> : null}
    </div>
  )

  return (
    <div
      className="cxc-toolbar"
      role="toolbar"
      aria-label={zh ? '桌面应用工具栏' : 'Desktop apps toolbar'}
      data-single-row-toolbar="true"
    >
      <div className="cxc-toolbar-cluster">
        <Popover
          open={nodeMenuOpen}
          onOpenChange={open => {
            setNodeMenuOpen(open)
            if (!open) setActiveSubmenu(null)
            if (open) {
              setSettingsOpen(false)
              setReviewPopoverOpen(false)
            }
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '电脑与节点连接管理' : 'Computer and node connection manager'}
          className="cxc-popover-panel"
          style={{ padding: 0, overflow: 'visible' }}
          trigger={
            <IconButton
              size="small"
              icon={<MonitorIcon size={16} />}
              label={zh ? '连接管理（电脑 / 节点）' : 'Connection manager (computer / node)'}
              description={nodeDescription}
              statusDot={canObserve ? 'connected' : 'idle'}
              aria-haspopup="menu"
              aria-expanded={nodeMenuOpen}
              data-action="cua-node-menu"
              onClick={() => {
                setNodeMenuOpen(open => {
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
            <div className="cxc-identity-menu-wrap" data-cua-node-popover="true">
              <div className="cxc-browser-menu cxc-identity-menu" role="menu">
                {/* Row 1: Desktop Display or Window */}
                <button
                  type="button"
                  role="menuitem"
                  className="cxc-identity-menu-row"
                  data-menu-row="window"
                  data-active={activeSubmenu === 'window' ? 'true' : 'false'}
                  aria-haspopup="menu"
                  aria-expanded={activeSubmenu === 'window'}
                  title={activeWindowLabel}
                  onMouseEnter={() => setActiveSubmenu('window')}
                  onClick={() => setActiveSubmenu(cur => (cur === 'window' ? null : 'window'))}
                >
                  {activeTargetIcon}
                  <span className="cxc-browser-menu-label">{activeWindowLabel}</span>
                  <ChevronRightIcon size={14} className="cxc-menu-trailing-icon" />
                </button>

                {/* Row 2: Computer / Mesh Node */}
                <button
                  type="button"
                  role="menuitem"
                  className="cxc-identity-menu-row"
                  data-menu-row="node"
                  data-active={activeSubmenu === 'node' ? 'true' : 'false'}
                  aria-haspopup="menu"
                  aria-expanded={activeSubmenu === 'node'}
                  title={activeNodeLabel}
                  onMouseEnter={() => setActiveSubmenu('node')}
                  onClick={() => setActiveSubmenu(cur => (cur === 'node' ? null : 'node'))}
                >
                  <MonitorIcon size={16} />
                  <span className="cxc-browser-menu-label">{activeNodeLabel}</span>
                  <ChevronRightIcon size={14} className="cxc-menu-trailing-icon" />
                </button>
              </div>

              {/* Cascading Submenu: Displays & Desktop Windows */}
              {activeSubmenu === 'window'
                ? (
                  <div className="cxc-submenu-panel" role="menu" data-cua-window-submenu="true">
                    {displays.length > 0 || windows.length > 0
                      ? (
                        <div className="cxc-submenu-scroll">
                          {displays.map(display => {
                            const key = formatDisplayKey(display)
                            const selected = key === selectedWindowKey
                            const label = formatDisplayLabel(display, zh)
                            return (
                              <button
                                key={key}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxc-identity-menu-row"
                                data-display-option={display.displayId}
                                data-selected={selected ? 'true' : 'false'}
                                onClick={() => {
                                  onWindowChange(key)
                                  closeConnectionMenu()
                                }}
                              >
                                <MonitorIcon size={16} />
                                <span className="cxc-browser-menu-label">{label}</span>
                                {selected ? <CheckIcon size={14} className="cxc-menu-trailing-icon" /> : null}
                              </button>
                            )
                          })}
                          {displays.length > 0 && windows.length > 0
                            ? <div className="cxc-browser-menu-divider" />
                            : null}
                          {windows.map(win => {
                            const key = `${win.pid}:${win.windowId}`
                            const selected = key === selectedWindowKey
                            const label = formatWindowLabel(win)
                            const iconUrl = appIcons?.[win.appName]
                            return (
                              <button
                                key={key}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxc-identity-menu-row"
                                data-window-option={key}
                                data-selected={selected ? 'true' : 'false'}
                                onClick={() => {
                                  onWindowChange(key)
                                  closeConnectionMenu()
                                }}
                              >
                                {iconUrl
                                  ? <img src={iconUrl} alt="" className="cxc-menu-app-icon" />
                                  : <WindowIcon size={16} />}
                                <span className="cxc-browser-menu-label">{label}</span>
                                {selected ? <CheckIcon size={14} className="cxc-menu-trailing-icon" /> : null}
                              </button>
                            )
                          })}
                        </div>
                      )
                      : (
                        <div className="cxc-submenu-empty">
                          {zh ? '暂无可见窗口' : 'No visible windows'}
                        </div>
                      )}
                  </div>
                )
                : null}

              {/* Cascading Submenu: Devices / Computers */}
              {activeSubmenu === 'node'
                ? (
                  <div className="cxc-submenu-panel" role="menu" data-cua-node-submenu="true">
                    {renderStickyManageDevicesHeader(nodes.length > 0)}
                    {nodes.length > 0
                      ? (
                        <div className="cxc-submenu-scroll">
                          {nodes.map(node => {
                            const selected = node.nodeId === selectedNode?.nodeId
                            const label = formatNodeRowLabel(node, zh)
                            return (
                              <button
                                key={node.nodeId}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxc-identity-menu-row"
                                data-node-option={node.nodeId}
                                data-selected={selected ? 'true' : 'false'}
                                onClick={() => {
                                  onNodeChange(node.nodeId)
                                  closeConnectionMenu()
                                }}
                              >
                                <MonitorIcon size={16} />
                                <span className="cxc-browser-menu-label">{label}</span>
                                {selected ? <CheckIcon size={14} className="cxc-menu-trailing-icon" /> : null}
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

      {canObserve && targetOptions.length > 0
        ? (
          <div className="cxc-window-picker">
            <Select
              className="cxc-window-select"
              density="compact"
              portal
              prefixIcon={activeTargetIcon}
              aria-label={zh ? '选择桌面窗口' : 'Select desktop window'}
              placeholder={zh ? '选择桌面或窗口…' : 'Select display or window…'}
              data-select-id="cua-window"
              value={selectedWindowKey}
              options={targetOptions}
              onChange={onWindowChange}
            />
          </div>
        )
        : <div className="cxc-toolbar-spacer" aria-hidden="true" />}

      <div className="cxc-toolbar-cluster">
        <div className="cxc-annotate-anchor">
          <IconButton
            size="small"
            icon={<CommentIcon size={16} />}
            label={zh ? '批注模式' : 'Annotate mode'}
            title={!canObserve
              ? (interactDisabledTooltip
                ?? (zh ? '请先在节点设置中启用桌面应用能力' : 'Enable desktop-cua in node settings first'))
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
            data-cua-mode-toggle="true"
            onClick={() => {
              if (!canObserve) return
              onModeChange(isAnnotating ? 'interact' : 'review')
            }}
          />
          <DesktopReviewCommentsPopover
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
          aria-label={zh ? '桌面应用菜单' : 'Desktop apps menu'}
          className="cxc-popover-panel"
          style={{ padding: 0, overflow: 'visible' }}
          trigger={
            <IconButton
              size="small"
              icon={<MoreVerticalIcon size={16} />}
              label={zh ? '更多选项' : 'More options'}
              aria-haspopup="menu"
              aria-expanded={settingsOpen}
              data-action="cua-settings-menu"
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
            <div className="cxc-browser-menu" role="menu" data-cua-settings-popover="true">
              <div className="cxc-browser-menu-toggle">
                <span className="cxc-browser-menu-toggle-lead">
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

              <div className="cxc-browser-menu-divider" />

              <Button
                size="small"
                variant="ghost"
                className="cxc-browser-menu-item"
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
                className="cxc-browser-menu-item"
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
