import { useState } from 'react'
import { Button, IconButton, Popover, Select, StatusBadge, Switch } from 'cordisx/ui'
import type { CuaMeshNodeSummary, CuaWindowInfo, DesktopCuaPaneMode } from '../types.js'
import {
  ActionEffectsIcon,
  CommentIcon,
  FilmIcon,
  LockIcon,
  MonitorIcon,
  MoreVerticalIcon,
  ServerIcon,
  WindowIcon,
} from './desktop-cua-icons.js'
import { accessLevelLabel, formatWindowLabel } from './desktop-cua-pane-utils.js'

export interface DesktopCuaToolbarProps {
  readonly zh: boolean
  readonly nodes: readonly CuaMeshNodeSummary[]
  readonly selectedNode?: CuaMeshNodeSummary | undefined
  readonly windows: readonly CuaWindowInfo[]
  readonly selectedWindowKey: string
  readonly mode: DesktopCuaPaneMode
  readonly canObserve: boolean
  readonly canInteract: boolean
  readonly showEffects: boolean
  readonly interactDisabledTooltip?: string | undefined
  readonly settingsHref?: string | undefined
  readonly onNodeChange: (nodeId: string) => void
  readonly onWindowChange: (windowKey: string) => void
  readonly onModeChange: (mode: DesktopCuaPaneMode) => void
  readonly onToggleEffects: () => void
  readonly onOpenNodesSettings?: (() => void) | undefined
}

const PANE_OBSERVABILITY_SETTINGS_PATH = '/manager/pane-observability'

/**
 * Minimalist single-row monochrome toolbar for `DesktopCuaPane` built 100% with `cordisx/ui`:
 * - Far left: Computer / Node connection manager button (`[🖥️●]` -> Mesh node + access level)
 * - Center: Flexible Window `Select` (`cordisx/ui`)
 * - Far right: Single Annotate mode toggle `IconButton` + Settings & Preferences `Popover` (`[⚙]`)
 */
export function DesktopCuaToolbar({
  zh,
  nodes,
  selectedNode,
  windows,
  selectedWindowKey,
  mode,
  canObserve,
  canInteract,
  showEffects,
  interactDisabledTooltip,
  settingsHref,
  onNodeChange,
  onWindowChange,
  onModeChange,
  onToggleEffects,
  onOpenNodesSettings,
}: DesktopCuaToolbarProps) {
  const [nodeMenuOpen, setNodeMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const nodeOptions = nodes.map(node => ({
    value: node.nodeId,
    label: `${node.isSelf ? (zh ? '本机' : 'Local') : (zh ? '远端' : 'Remote')} · ${node.displayName}`,
  }))

  const windowOptions = windows.map(win => ({
    value: `${win.pid}:${win.windowId}`,
    label: formatWindowLabel(win),
  }))

  const nodeDescription = selectedNode
    ? `${selectedNode.displayName} · ${accessLevelLabel(selectedNode.accessLevel, zh)}`
    : (zh ? '无可用节点' : 'No nodes')

  const isAnnotating = mode === 'review'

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
            if (open) setSettingsOpen(false)
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '电脑与节点连接管理' : 'Computer and node connection manager'}
          className="cxc-popover-panel"
          style={{ padding: 0 }}
          trigger={
            <IconButton
              icon={<MonitorIcon size={16} />}
              label={zh ? '连接管理（电脑 / 节点）' : 'Connection manager (computer / node)'}
              description={nodeDescription}
              statusDot={canObserve ? 'connected' : 'idle'}
              aria-haspopup="dialog"
              aria-expanded={nodeMenuOpen}
              data-action="cua-node-menu"
              onClick={() => setNodeMenuOpen(open => !open)}
            />
          }
          content={
            <div className="cxc-menu" data-cua-node-popover="true">
              <div className="cxc-menu-section">
                <div className="cxc-menu-header">
                  <span className="cxc-menu-title">
                    <MonitorIcon size={14} />
                    <span>{zh ? '电脑与节点连接' : 'Computer / Node'}</span>
                  </span>
                  {selectedNode
                    ? (
                      <StatusBadge
                        tone={canInteract ? 'success' : canObserve ? 'neutral' : 'warning'}
                        data-cua-access-badge={selectedNode.accessLevel}
                        title={selectedNode.unavailableReason ?? accessLevelLabel(selectedNode.accessLevel, zh)}
                      >
                        {!canInteract ? <LockIcon size={11} /> : null}
                        <span>{accessLevelLabel(selectedNode.accessLevel, zh)}</span>
                      </StatusBadge>
                    )
                    : null}
                </div>
                <Select
                  className="cxc-menu-select"
                  density="compact"
                  prefixIcon={<ServerIcon size={14} />}
                  aria-label={zh ? '选择电脑或 Mesh 节点' : 'Select computer or Mesh node'}
                  placeholder={zh ? '无可用节点' : 'No nodes'}
                  data-select-id="cua-node"
                  value={selectedNode?.nodeId ?? ''}
                  options={nodeOptions}
                  disabled={nodeOptions.length === 0}
                  onChange={onNodeChange}
                />
              </div>
            </div>
          }
        />
      </div>

      <div className="cxc-window-picker">
        <Select
          className="cxc-window-select"
          density="compact"
          portal
          prefixIcon={<WindowIcon size={16} />}
          aria-label={zh ? '选择桌面窗口' : 'Select desktop window'}
          placeholder={canObserve
            ? (zh ? '暂无可见窗口…' : 'No visible windows…')
            : (zh ? '等待节点授权…' : 'Awaiting access…')}
          data-select-id="cua-window"
          disabled={!canObserve || windowOptions.length === 0}
          value={selectedWindowKey}
          options={windowOptions}
          onChange={onWindowChange}
        />
      </div>

      <div className="cxc-toolbar-cluster">
        <IconButton
          icon={<CommentIcon size={16} />}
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
          data-cua-mode-toggle="true"
          onClick={() => {
            if (!canInteract) return
            onModeChange(isAnnotating ? 'interact' : 'review')
          }}
        />

        <Popover
          open={settingsOpen}
          onOpenChange={open => {
            setSettingsOpen(open)
            if (open) setNodeMenuOpen(false)
          }}
          placement="bottom"
          align="end"
          aria-label={zh ? '桌面应用菜单' : 'Desktop apps menu'}
          className="cxc-popover-panel"
          style={{ padding: 0 }}
          trigger={
            <IconButton
              icon={<MoreVerticalIcon size={16} />}
              label={zh ? '更多选项' : 'More options'}
              aria-haspopup="menu"
              aria-expanded={settingsOpen}
              data-action="cua-settings-menu"
              onClick={() => setSettingsOpen(open => !open)}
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
                onClick={() => {
                  setSettingsOpen(false)
                  if (onOpenNodesSettings) {
                    onOpenNodesSettings()
                  } else if (typeof window !== 'undefined') {
                    window.location.assign(settingsHref ?? '/manager/mesh/nodes')
                  }
                }}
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
