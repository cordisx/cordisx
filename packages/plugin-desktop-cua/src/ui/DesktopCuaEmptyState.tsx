import { useMemo, useState } from 'react'
import { Button, SidebarSearchBar } from 'cordisx/ui'
import type { CuaMeshNodeSummary, CuaWindowInfo } from '../types.js'
import { ExternalLinkIcon, MonitorIcon, ReloadIcon, WindowIcon } from './desktop-cua-icons.js'
import { formatWindowLabel } from './desktop-cua-pane-utils.js'

export interface DesktopCuaEmptyStateProps {
  readonly zh: boolean
  readonly nodesLoaded: boolean
  readonly hasEnabledNode: boolean
  readonly canObserve: boolean
  readonly selectedNode?: CuaMeshNodeSummary | undefined
  readonly windows: readonly CuaWindowInfo[]
  readonly selectedWindowKey: string
  readonly refreshing?: boolean | undefined
  readonly settingsHref: string
  readonly onSelectWindow: (windowKey: string) => void
  readonly onRefresh?: (() => void) | undefined
  readonly onNavigateToNodesSettings?: ((path: string) => void) | undefined
}

/**
 * Clean centered guidance state & searchable window picker for `DesktopCuaPane`:
 * - Unauthorized / disabled / unavailable node -> centered monochrome guidance with
 *   actionable `前往节点设置` + `重试` buttons (zero stuck disabled toolbar dropdown).
 * - Enabled node with available windows but none selected yet -> universal flush Host
 *   `SidebarSearchBar` + clickable window cards matching `BrowserCdpNewTabView`.
 */
export function DesktopCuaEmptyState({
  zh,
  nodesLoaded,
  hasEnabledNode,
  canObserve,
  selectedNode,
  windows,
  selectedWindowKey,
  refreshing = false,
  settingsHref,
  onSelectWindow,
  onRefresh,
  onNavigateToNodesSettings,
}: DesktopCuaEmptyStateProps) {
  const [filterQuery, setFilterQuery] = useState('')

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

  // Searchable window picker when node is authorized and windows exist, before a frame is active
  if (nodesLoaded && canObserve && windows.length > 0 && !selectedWindowKey) {
    return (
      <div className="cxc-picker-view" data-cua-window-picker="true">
        <SidebarSearchBar
          open={true}
          autoFocus={false}
          className="cxc-picker-search-bar"
          value={filterQuery}
          onChange={setFilterQuery}
          placeholder={zh ? '搜索应用名或窗口标题…' : 'Search app name or window title…'}
          aria-label={zh ? '搜索应用名或窗口标题' : 'Search app name or window title'}
          clearLabel={zh ? '清除搜索' : 'Clear search'}
        />
        <div className="cxc-picker-scroll">
          {filteredWindows.length === 0
            ? (
              <div className="cxc-picker-empty">
                {zh ? '没有匹配的桌面窗口' : 'No matching desktop windows'}
              </div>
            )
            : (
              <div className="cxc-picker-list" role="list">
                {filteredWindows.map(win => {
                  const key = `${win.pid}:${win.windowId}`
                  return (
                    <button
                      key={key}
                      type="button"
                      className="cxc-picker-card"
                      data-window-card={key}
                      onClick={() => onSelectWindow(key)}
                    >
                      <span className="cxc-picker-card-icon">
                        <WindowIcon size={16} />
                      </span>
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
              </div>
            )}
        </div>
      </div>
    )
  }

  const isUnavailable = Boolean(selectedNode && !selectedNode.available)
  const isUnauthorized = nodesLoaded && (!hasEnabledNode || !canObserve)
  const isWaitingForFrame = Boolean(nodesLoaded && canObserve && selectedWindowKey)
  const selectedWin = windows.find(win => `${win.pid}:${win.windowId}` === selectedWindowKey)

  const title = !nodesLoaded
    ? (zh ? '正在发现支持桌面应用的节点…' : 'Discovering desktop-cua nodes…')
    : isUnavailable
    ? (zh ? '当前节点未检测到可用的桌面驱动' : 'Desktop driver unavailable on this node')
    : isUnauthorized
    ? (zh ? '尚未启用桌面应用能力' : 'Desktop CUA is not enabled on this node')
    : isWaitingForFrame
    ? (zh ? '正在连接桌面窗口…' : 'Connecting to desktop window…')
    : (zh ? '暂未检测到可见桌面窗口' : 'No visible desktop windows detected')

  const description = !nodesLoaded
    ? (zh ? '正在检查本机及已配对 Mesh 节点的桌面应用能力。' : 'Checking local and paired Mesh nodes for desktop-cua.')
    : isUnauthorized
    ? (selectedNode?.unavailableReason
      ?? (zh
        ? '请在「连接 / 节点与设备」中为目标本机或远端节点开启「仅查看」、「批注检查」或「轻交互」权限，开启后即可后台审查与操作任意原生桌面窗口。'
        : 'Enable "View only", "Comment & Inspect", or "Interact" for desktop-cua under Connections / Nodes & Devices to inspect native windows without stealing focus.'))
    : isWaitingForFrame
    ? (selectedWin
      ? formatWindowLabel(selectedWin)
      : (zh ? '正在获取窗口画面与无障碍控件树…' : 'Capturing window frame and accessibility tree…'))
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
