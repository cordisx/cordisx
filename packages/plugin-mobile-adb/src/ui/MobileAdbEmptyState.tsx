import type { AdbDeviceDescriptor } from '../types.js'
import { ExternalLinkIcon, SmartphoneIcon } from './mobile-adb-icons.js'

export interface MobileAdbEmptyStateProps {
  readonly zh: boolean
  readonly nodesLoaded: boolean
  readonly hasEnabledNode: boolean
  readonly canObserve: boolean
  readonly selectedDevice?: AdbDeviceDescriptor | undefined
  readonly settingsHref: string
  readonly onNavigateToNodesSettings?: ((path: string) => void) | undefined
}

/**
 * Calm monochrome empty / unauthorized / disabled state for `MobileAdbPane`.
 */
export function MobileAdbEmptyState({
  zh,
  nodesLoaded,
  hasEnabledNode,
  canObserve,
  selectedDevice,
  settingsHref,
  onNavigateToNodesSettings,
}: MobileAdbEmptyStateProps) {
  return (
    <div className="cxm-empty-stage" data-adb-empty-state="true">
      <SmartphoneIcon size={28} />
      <p className="cxm-empty-title">
        {!nodesLoaded
          ? (zh ? '正在发现支持安卓 ADB 的节点…' : 'Discovering mobile-adb nodes…')
          : !hasEnabledNode || !canObserve
          ? (zh ? '尚未启用安卓手机 (mobile-adb) 能力' : 'Android ADB is not enabled on this node')
          : selectedDevice && selectedDevice.state === 'unauthorized'
          ? (zh ? '请在手机上允许 USB 调试授权' : 'Allow USB debugging on the Android device')
          : (zh ? '未检测到已连接的安卓设备' : 'No Android devices connected')}
      </p>
      <p className="cxm-empty-desc">
        {!hasEnabledNode || !canObserve
          ? (zh
            ? '请在「连接 / 节点与设备」中为目标本机或远端 Mesh 节点开启「仅查看」、「批注检查」或「轻交互」权限，即可通过 USB 或无线 ADB 审查与批注安卓界面。'
            : 'Enable "View only", "Comment & Inspect", or "Interact" for mobile-adb under Connections / Nodes & Devices to inspect Android devices over USB or wireless ADB.')
          : (zh
            ? '请通过 USB 数据线连接手机并开启「USB 调试」，或在「完全控制」模式下执行无线 adb connect <IP:端口> 连接设备。'
            : 'Connect an Android phone over USB with USB debugging enabled, or connect wirelessly via adb connect <host:port>.')}
      </p>
      {(!hasEnabledNode || !canObserve) && nodesLoaded
        ? (
          <div className="cxm-empty-actions">
            <a
              href={settingsHref}
              className="cxm-btn cxm-btn--primary"
              data-action="open-nodes-settings"
              onClick={event => {
                if (onNavigateToNodesSettings) {
                  event.preventDefault()
                  onNavigateToNodesSettings(settingsHref)
                }
              }}
            >
              <ExternalLinkIcon size={13} />
              <span>{zh ? '前往 连接 / 节点与设备' : 'Open Connections / Nodes & Devices'}</span>
            </a>
          </div>
        )
        : null}
    </div>
  )
}
