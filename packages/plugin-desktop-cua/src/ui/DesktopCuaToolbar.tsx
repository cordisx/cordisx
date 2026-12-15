import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import type { CuaMeshNodeSummary, CuaWindowInfo, DesktopCuaPaneMode } from '../types.js'
import { ActionEffectsIcon, CommentIcon, LockIcon, PointerIcon, ServerIcon, WindowIcon } from './desktop-cua-icons.js'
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
  readonly onNodeChange: (nodeId: string) => void
  readonly onWindowChange: (windowKey: string) => void
  readonly onModeChange: (mode: DesktopCuaPaneMode) => void
  readonly onToggleEffects: () => void
}

/**
 * Compact Host monochrome toolbar for `DesktopCuaPane`:
 * Mesh Node picker + access-level badge, Window picker, and `[评论批注 | 轻操作]` segmented switch.
 * Intentionally omits any manual refresh button (adaptive frame polling keeps frames fresh).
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
  onNodeChange,
  onWindowChange,
  onModeChange,
  onToggleEffects,
}: DesktopCuaToolbarProps) {
  return (
    <div className="cxc-toolbar" role="toolbar" aria-label={zh ? '桌面应用工具栏' : 'Desktop apps toolbar'}>
      <div className="cxc-picker-wrap">
        <ServerIcon size={13} />
        <select
          className="cxc-select cxc-select--node"
          aria-label={zh ? '选择 Mesh 节点' : 'Select Mesh node'}
          data-cua-node-picker="true"
          value={selectedNode?.nodeId ?? ''}
          onChange={event => onNodeChange(event.target.value)}
        >
          {nodes.length === 0
            ? <option value="">{zh ? '无可用节点' : 'No nodes'}</option>
            : nodes.map(node => (
              <option key={node.nodeId} value={node.nodeId}>
                {`${node.isSelf ? (zh ? '本机' : 'Local') : (zh ? '远端' : 'Remote')} · ${node.displayName}`}
              </option>
            ))}
        </select>
      </div>

      {selectedNode
        ? (
          <span
            className={`cxc-badge ${canObserve ? 'cxc-badge--active' : ''}`}
            data-cua-access-badge={selectedNode.accessLevel}
            title={selectedNode.unavailableReason ?? accessLevelLabel(selectedNode.accessLevel, zh)}
          >
            {!canInteract ? <LockIcon size={11} /> : null}
            <span>{accessLevelLabel(selectedNode.accessLevel, zh)}</span>
          </span>
        )
        : null}

      <div className="cxc-picker-wrap cxc-picker-wrap--window">
        <WindowIcon size={13} />
        <select
          className="cxc-select cxc-select--window"
          aria-label={zh ? '选择桌面窗口' : 'Select desktop window'}
          data-cua-window-picker="true"
          disabled={!canObserve || windows.length === 0}
          value={selectedWindowKey}
          onChange={event => onWindowChange(event.target.value)}
        >
          {windows.length === 0
            ? (
              <option value="">
                {canObserve
                  ? (zh ? '暂无可见窗口…' : 'No visible windows…')
                  : (zh ? '等待节点授权…' : 'Awaiting access…')}
              </option>
            )
            : windows.map(win => {
              const key = `${win.pid}:${win.windowId}`
              return (
                <option key={key} value={key}>
                  {formatWindowLabel(win)}
                </option>
              )
            })}
        </select>
      </div>

      {/* Action Overlay visibility toggle (default ON) */}
      <button
        type="button"
        className="cxc-icon-btn"
        aria-pressed={showEffects}
        aria-label={zh ? '显示操作效果' : 'Action Overlay'}
        title={showEffects
          ? (zh ? '隐藏实时操作效果（指针、点击涟漪、滑动轨迹）' : 'Hide live action overlay')
          : (zh ? '显示实时操作效果（指针、点击涟漪、滑动轨迹）' : 'Show live action overlay')}
        data-action="toggle-action-overlay"
        onClick={onToggleEffects}
      >
        <ActionEffectsIcon size={14} />
      </button>

      {/* [评论批注 | 轻操作] Segmented control with leading icons */}
      <div
        className="cxc-mode-switch-wrap"
        data-cua-mode-switch="true"
        title={!canInteract ? interactDisabledTooltip : undefined}
      >
        <RadioGroup
          className="cxf-segmented cxc-segmented"
          theme="button"
          variant="default-filled"
          size="small"
          value={mode}
          aria-label={zh ? '交互模式' : 'Interaction mode'}
          onChange={next => {
            if (next === 'review' || next === 'interact') {
              onModeChange(next)
            }
          }}
        >
          <Radio.Button value="review" data-mode-option="review">
            <span className="cxc-segmented-option-label">
              <CommentIcon size={13} />
              <span>{zh ? '评论批注' : 'Review'}</span>
            </span>
          </Radio.Button>
          <Radio.Button
            value="interact"
            disabled={!canInteract}
            data-mode-option="interact"
            {...(interactDisabledTooltip ? { title: interactDisabledTooltip } : {})}
          >
            <span className="cxc-segmented-option-label">
              <PointerIcon size={13} />
              <span>{zh ? '轻操作' : 'Interact'}</span>
            </span>
          </Radio.Button>
        </RadioGroup>
      </div>
    </div>
  )
}
