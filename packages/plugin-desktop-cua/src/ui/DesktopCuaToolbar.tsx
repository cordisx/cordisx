import { useState } from 'react'
import { Button, IconButton, Popover, Select, StatusBadge, Switch } from 'cordisx/ui'
import type { CuaMeshNodeSummary, CuaWindowInfo, DesktopCuaPaneMode } from '../types.js'
import {
  ActionEffectsIcon,
  CommentIcon,
  ExternalLinkIcon,
  LockIcon,
  MonitorIcon,
  ServerIcon,
  SettingsIcon,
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

/**
 * Minimalist single-row monochrome toolbar for `DesktopCuaPane` built 100% with `cordisx/ui`:
 * - Far left: Desktop node icon button (with status dot + quick node popover)
 * - Center: Flexible Window `Select` (`cordisx/ui`)
 * - Far right: Single Annotate mode toggle `IconButton` + Settings `Popover`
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

  const renderNodeSection = () => (
    <div className="cxc-menu-section">
      <div className="cxc-menu-header">
        <span className="cxc-menu-title">
          <ServerIcon size={13} />
          <span>{zh ? 'Mesh 节点' : 'Mesh node'}</span>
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
        prefixIcon={<ServerIcon size={13} />}
        aria-label={zh ? '选择 Mesh 节点' : 'Select Mesh node'}
        placeholder={zh ? '无可用节点' : 'No nodes'}
        data-select-id="cua-node"
        value={selectedNode?.nodeId ?? ''}
        options={nodeOptions}
        disabled={nodeOptions.length === 0}
        onChange={onNodeChange}
      />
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
            if (open) setSettingsOpen(false)
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '桌面节点菜单' : 'Desktop node menu'}
          className="cxc-popover-panel"
          trigger={
            <IconButton
              icon={<MonitorIcon size={15} />}
              label={zh ? '桌面节点' : 'Desktop node'}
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
              {renderNodeSection()}
            </div>
          }
        />
      </div>

      <div className="cxc-window-picker">
        <Select
          className="cxc-window-select"
          density="compact"
          portal
          prefixIcon={<WindowIcon size={13} />}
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
          aria-label={zh ? '桌面应用面板设置' : 'Desktop apps pane settings'}
          className="cxc-popover-panel"
          trigger={
            <IconButton
              icon={<SettingsIcon size={14} />}
              label={zh ? '设置' : 'Settings'}
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              data-action="cua-settings-menu"
              onClick={() => setSettingsOpen(open => !open)}
            />
          }
          content={
            <div className="cxc-menu" data-cua-settings-popover="true">
              {renderNodeSection()}
              <div className="cxc-menu-divider" />
              <div className="cxc-menu-row">
                <div className="cxc-menu-row-lead">
                  <span className="cxc-menu-row-icon">
                    <ActionEffectsIcon size={14} />
                  </span>
                  <div className="cxc-menu-row-copy">
                    <span className="cxc-menu-row-label">{zh ? '显示操作效果' : 'Action overlay'}</span>
                    <span className="cxc-menu-row-desc">
                      {zh ? '显示实时指针、点击涟漪与滚动轨迹' : 'Show live cursor, ripples & trails'}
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
              {onOpenNodesSettings || settingsHref
                ? (
                  <>
                    <div className="cxc-menu-divider" />
                    <Button
                      size="small"
                      variant="secondary"
                      className="cxc-menu-full-btn"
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
