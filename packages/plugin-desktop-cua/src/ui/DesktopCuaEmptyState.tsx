import { useMemo, useState } from 'react'
import { Button, SidebarSearchBar } from 'cordisx/ui'
import type { CuaDisplayInfo, CuaMeshNodeSummary, CuaWindowInfo } from '../types.js'
import { ExternalLinkIcon, MonitorIcon, ReloadIcon, WindowIcon } from './desktop-cua-icons.js'
import { formatDisplayKey, formatDisplayLabel, formatWindowLabel } from './desktop-cua-pane-utils.js'

export interface DesktopCuaEmptyStateProps {
  readonly zh: boolean
  readonly nodesLoaded: boolean
  readonly hasEnabledNode: boolean
  readonly canObserve: boolean
  readonly selectedNode?: CuaMeshNodeSummary | undefined
  readonly displays?: readonly CuaDisplayInfo[] | undefined
  readonly windows: readonly CuaWindowInfo[]
  readonly appIcons?: Readonly<Record<string, string>> | undefined
  readonly thumbnails?: Readonly<Record<string, string>> | undefined
  readonly selectedWindowKey: string
  readonly refreshing?: boolean | undefined
  readonly settingsHref: string
  readonly onSelectWindow: (windowKey: string) => void
  readonly onRefresh?: (() => void) | undefined
  readonly onNavigateToNodesSettings?: ((path: string) => void) | undefined
}

/**
 * Clean centered guidance state & searchable display/window picker for `DesktopCuaPane`:
 * - Unauthorized / disabled / unavailable node -> centered monochrome guidance with
 *   actionable `前往节点设置` + `重新检测` buttons (zero stuck disabled toolbar dropdown).
 * - Enabled node with available displays/windows before selection -> universal flush Host
 *   `SidebarSearchBar` + clickable display & window cards (with optional thumbnails & app icons).
 */
export function DesktopCuaEmptyState({
  zh,
  nodesLoaded,
  hasEnabledNode,
  canObserve,
  selectedNode,
  displays = [],
  windows,
  appIcons,
  thumbnails,
  selectedWindowKey,
  refreshing = false,
  settingsHref,
  onSelectWindow,
  onRefresh,
  onNavigateToNodesSettings,
}: DesktopCuaEmptyStateProps) {
  const [filterQuery, setFilterQuery] = useState('')

  const filteredDisplays = useMemo(() => {
    const q = filterQuery.trim().toLowerCase()
    if (!q) return displays
    return displays.filter(display =>
      display.name.toLowerCase().includes(q)
      || formatDisplayLabel(display, zh).toLowerCase().includes(q)
    )
  }, [displays, filterQuery, zh])

  const filteredWindows = useMemo(() => {
    const q = filterQuery.trim().toLowerCase()
    if (!q) return windows
    return windows.filter(win =>
      win.appName.toLowerCase().includes(q)
      || win.title.toLowerCase().includes(q)
    )
  }, [filterQuery, windows])

  const openSettings = () => {
    if (onNavigateToNodesSettings) {
      onNavigateToNodesSettings(settingsHref)
    } else if (typeof window !== 'undefined') {
      window.location.assign(settingsHref)
    }
  }

  // Searchable display + window picker when node is authorized and targets exist, before selection
  if (nodesLoaded && canObserve && (displays.length > 0 || windows.length > 0) && !selectedWindowKey) {
    const hasMatches = filteredDisplays.length > 0 || filteredWindows.length > 0
    return (
      <div className="cxc-picker-view" data-cua-window-picker="true">
        <SidebarSearchBar
          open={true}
          autoFocus={false}
          className="cxc-picker-search-bar"
          value={filterQuery}
          onChange={setFilterQuery}
          placeholder={zh ? '搜索显示器、应用名或窗口标题…' : 'Search display, app name, or window title…'}
          aria-label={zh ? '搜索显示器、应用名或窗口标题' : 'Search display, app name, or window title'}
          clearLabel={zh ? '清除搜索' : 'Clear search'}
        />
        <div className="cxc-picker-scroll">
          {!hasMatches
            ? (
              <div className="cxc-picker-empty">
                {zh ? '没有匹配的桌面或窗口' : 'No matching displays or windows'}
              </div>
            )
            : (
              <div className="cxc-picker-list" role="list">
                {filteredDisplays.length > 0
                  ? (
                    <>
                      <div className="cxc-picker-section-label">
                        {zh ? '整屏桌面' : 'Displays'}
                      </div>
                      {filteredDisplays.map(display => {
                        const key = formatDisplayKey(display)
                        const thumb = thumbnails?.[key]
                        return (
                          <button
                            key={key}
                            type="button"
                            className="cxc-picker-card"
                            data-display-card={display.displayId}
                            onClick={() => onSelectWindow(key)}
                          >
                            {thumb
                              ? (
                                <span className="cxc-picker-thumb">
                                  <img src={thumb} alt="" className="cxc-picker-thumb-img" />
                                </span>
                              )
                              : (
                                <span className="cxc-picker-card-icon">
                                  <MonitorIcon size={16} />
                                </span>
                              )}
                            <span className="cxc-picker-card-body">
                              <span className="cxc-picker-card-title">{formatDisplayLabel(display, zh)}</span>
                              <span className="cxc-picker-card-meta">
                                {zh ? '整屏桌面' : 'Full Desktop'}
                                {display.scaleFactor > 1 ? ` · ${display.scaleFactor}× Retina` : ''}
                              </span>
                            </span>
                          </button>
                        )
                      })}
                    </>
                  )
                  : null}
                {filteredWindows.length > 0
                  ? (
                    <>
                      {filteredDisplays.length > 0
                        ? (
                          <div className="cxc-picker-section-label">
                            {zh ? '应用窗口' : 'Application Windows'}
                          </div>
                        )
                        : null}
                      {filteredWindows.map(win => {
                        const key = `${win.pid}:${win.windowId}`
                        const thumb = thumbnails?.[key]
                        const iconUrl = appIcons?.[win.appName]
                        return (
                          <button
                            key={key}
                            type="button"
                            className="cxc-picker-card"
                            data-window-card={key}
                            onClick={() => onSelectWindow(key)}
                          >
                            {thumb
                              ? (
                                <span className="cxc-picker-thumb">
                                  <img src={thumb} alt="" className="cxc-picker-thumb-img" />
                                </span>
                              )
                              : (
                                <span className="cxc-picker-card-icon">
                                  {iconUrl
                                    ? <img src={iconUrl} alt="" className="cxc-menu-app-icon" />
                                    : <WindowIcon size={16} />}
                                </span>
                              )}
                            <span className="cxc-picker-card-body">
                              <span className="cxc-picker-card-title">{win.title || win.appName}</span>
                              <span className="cxc-picker-card-meta">
                                {win.appName}
                                {win.bounds ? ` · ${win.bounds.width}×${win.bounds.height}` : ''}
                              </span>
                            </span>
                          </button>
                        )
                      })}
                    </>
                  )
                  : null}
              </div>
            )}
        </div>
      </div>
    )
  }

  const isUnavailable = Boolean(selectedNode && !selectedNode.available)
  const isUnauthorized = nodesLoaded && (!hasEnabledNode || !canObserve)
  const isWaitingForFrame = Boolean(nodesLoaded && canObserve && selectedWindowKey)
  const selectedDisplay = displays.find(display => formatDisplayKey(display) === selectedWindowKey)
  const selectedWin = windows.find(win => `${win.pid}:${win.windowId}` === selectedWindowKey)

  const title = !nodesLoaded
    ? (zh ? '正在发现支持桌面应用的节点…' : 'Discovering desktop-cua nodes…')
    : isUnavailable
    ? (zh ? '当前节点未检测到可用的桌面驱动' : 'Desktop driver unavailable on this node')
    : isUnauthorized
    ? (zh ? '尚未启用桌面应用能力' : 'Desktop CUA is not enabled on this node')
    : isWaitingForFrame
    ? (zh
      ? (selectedDisplay ? '正在连接整屏桌面…' : '正在连接桌面窗口…')
      : (selectedDisplay ? 'Connecting to display…' : 'Connecting to desktop window…'))
    : (zh ? '暂未检测到可见桌面窗口' : 'No visible desktop windows detected')

  const description = !nodesLoaded
    ? (zh ? '正在检查本机及已配对 Mesh 节点的桌面应用能力。' : 'Checking local and paired Mesh nodes for desktop-cua.')
    : isUnauthorized
    ? (selectedNode?.unavailableReason
      ?? (zh
        ? '请在「连接 / 节点与设备」中为目标本机或远端节点开启「仅查看」、「批注检查」或「轻交互」权限，开启后即可后台审查与操作整屏桌面与应用窗口。'
        : 'Enable "View only", "Comment & Inspect", or "Interact" for desktop-cua under Connections / Nodes & Devices to inspect displays and native windows without stealing focus.'))
    : isWaitingForFrame
    ? (selectedDisplay
      ? formatDisplayLabel(selectedDisplay, zh)
      : selectedWin
      ? formatWindowLabel(selectedWin)
      : (zh ? '正在获取画面与无障碍控件树…' : 'Capturing frame and accessibility tree…'))
    : (zh
      ? '请先在目标电脑上打开需要审查的桌面窗口，或点击下方按钮重新扫描可见窗口。'
      : 'Open a desktop window on the target computer, then rescan visible windows below.')

  return (
    <div className="cxc-empty-stage" data-cua-empty-state="true">
      <MonitorIcon size={28} className="cxc-empty-icon" />
      <p className="cxc-empty-title">{title}</p>
      <p className="cxc-empty-desc">{description}</p>
      {nodesLoaded && !isWaitingForFrame
        ? (
          <div className="cxc-empty-actions">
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
