import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import type { AdbDeviceDescriptor, AdbMeshNodeSummary, MobileAdbPaneMode } from '../types.js'
import {
  CommentIcon,
  LockIcon,
  PointerIcon,
  ServerIcon,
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
  readonly interactDisabledTooltip?: string | undefined
  readonly onNodeChange: (nodeId: string) => void
  readonly onDeviceChange: (serial: string) => void
  readonly onModeChange: (mode: MobileAdbPaneMode) => void
}

/**
 * Compact Host monochrome toolbar for `MobileAdbPane`:
 * Mesh Node picker + access badge, Android Device picker + USB/Wireless ADB badge + resolution,
 * and `[评论批注 | 轻操作]` segmented switch with leading icons.
 * Intentionally omits any manual refresh button (adaptive frame polling keeps frames fresh).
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
  interactDisabledTooltip,
  onNodeChange,
  onDeviceChange,
  onModeChange,
}: MobileAdbToolbarProps) {
  return (
    <div className="cxm-toolbar" role="toolbar" aria-label={zh ? '安卓手机工具栏' : 'Android ADB toolbar'}>
      <div className="cxm-picker-wrap">
        <ServerIcon size={13} />
        <select
          className="cxm-select cxm-select--node"
          aria-label={zh ? '选择 Mesh 节点' : 'Select Mesh node'}
          data-adb-node-picker="true"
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
            className={`cxm-badge ${canObserve ? 'cxm-badge--active' : ''}`}
            data-adb-access-badge={selectedNode.accessLevel}
            title={selectedNode.unavailableReason ?? accessLevelLabel(selectedNode.accessLevel, zh)}
          >
            {!canInteract ? <LockIcon size={11} /> : null}
            <span>{accessLevelLabel(selectedNode.accessLevel, zh)}</span>
          </span>
        )
        : null}

      <div className="cxm-picker-wrap cxm-picker-wrap--device">
        <SmartphoneIcon size={13} />
        <select
          className="cxm-select cxm-select--device"
          aria-label={zh ? '选择安卓设备' : 'Select Android device'}
          data-adb-device-picker="true"
          disabled={!canObserve || devices.length === 0}
          value={selectedDevice?.serial ?? ''}
          onChange={event => onDeviceChange(event.target.value)}
        >
          {devices.length === 0
            ? (
              <option value="">
                {canObserve
                  ? (zh ? '未检测到安卓设备…' : 'No Android devices…')
                  : (zh ? '等待节点授权…' : 'Awaiting access…')}
              </option>
            )
            : devices.map(dev => (
              <option key={dev.serial} value={dev.serial}>
                {formatDeviceLabel(dev, zh)}
              </option>
            ))}
        </select>
      </div>

      {selectedDevice
        ? (
          <span
            className="cxm-badge cxm-badge--active"
            data-adb-carrier-badge={selectedDevice.carrier}
            title={selectedDevice.carrier === 'adb'
              ? (zh ? '无线 TCP/IP ADB 连接' : 'Wireless TCP/IP ADB')
              : (zh ? 'USB 直连 ADB' : 'USB ADB')}
          >
            {selectedDevice.carrier === 'adb' ? <WifiIcon size={11} /> : <UsbIcon size={11} />}
            <span>
              {selectedDevice.carrier === 'adb' ? (zh ? '无线 ADB' : 'Wireless') : 'USB'}
              {resolutionText ? ` · ${resolutionText}` : ''}
            </span>
          </span>
        )
        : null}

      {/* [评论批注 | 轻操作] Segmented control with leading icons */}
      <div
        className="cxm-mode-switch-wrap"
        data-adb-mode-switch="true"
        title={!canInteract ? interactDisabledTooltip : undefined}
      >
        <RadioGroup
          className="cxf-segmented cxm-segmented"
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
            <span className="cxm-segmented-option-label">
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
            <span className="cxm-segmented-option-label">
              <PointerIcon size={13} />
              <span>{zh ? '轻操作' : 'Interact'}</span>
            </span>
          </Radio.Button>
        </RadioGroup>
      </div>
    </div>
  )
}
