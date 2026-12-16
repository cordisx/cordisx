import { Button, Input } from 'cordisx/ui'
import type { AdbKeyeventName } from '../types.js'
import { BackNavIcon, HomeNavIcon, RecentsNavIcon, SendIcon, WifiIcon } from './mobile-adb-icons.js'

export interface MobileAdbBottomBarsProps {
  readonly zh: boolean
  readonly canInteract: boolean
  readonly canFullControl: boolean
  readonly hasDevice: boolean
  readonly showInteractBar: boolean
  readonly quickText: string
  readonly onQuickTextChange: (value: string) => void
  readonly onSendQuickText: () => void
  readonly wirelessOpen: boolean
  readonly wirelessAddress: string
  readonly connectingWireless: boolean
  readonly onToggleWireless: () => void
  readonly onWirelessAddressChange: (value: string) => void
  readonly onConnectWireless: () => void
  readonly onKeyevent: (key: AdbKeyeventName) => void
}

/**
 * Compact bottom bars for `MobileAdbPane` built with `cordisx/ui` primitives:
 * - Optional operate-mode text input bar
 * - Optional wireless `adb connect` bar (when `full-control` is authorized)
 * - Compact Android system navigation bar (`返回` / `主页` / `多任务`)
 */
export function MobileAdbBottomBars({
  zh,
  canInteract,
  canFullControl,
  hasDevice,
  showInteractBar,
  quickText,
  onQuickTextChange,
  onSendQuickText,
  wirelessOpen,
  wirelessAddress,
  connectingWireless,
  onToggleWireless,
  onWirelessAddressChange,
  onConnectWireless,
  onKeyevent,
}: MobileAdbBottomBarsProps) {
  return (
    <>
      {showInteractBar
        ? (
          <div className="cxm-interact-bar" data-light-interact-bar="true">
            <Input
              size="small"
              type="text"
              className="cxm-text-input"
              value={quickText}
              placeholder={zh ? '输入文本发送到当前安卓焦点框…' : 'Send text to Android focused input…'}
              aria-label={zh ? '发送文本到手机' : 'Send text to Android'}
              onChange={onQuickTextChange}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  onSendQuickText()
                }
              }}
            />
            <Button
              size="small"
              variant="secondary"
              disabled={!quickText}
              data-action="send-quick-text"
              onClick={onSendQuickText}
            >
              <SendIcon size={13} />
              <span>{zh ? '输入' : 'Type'}</span>
            </Button>
          </div>
        )
        : null}

      {wirelessOpen && canFullControl
        ? (
          <div className="cxm-wireless-bar" data-wireless-connect-bar="true">
            <Input
              size="small"
              type="text"
              className="cxm-text-input"
              value={wirelessAddress}
              placeholder="192.168.1.42:5555"
              aria-label={zh ? '无线 ADB 地址 (IP:端口)' : 'Wireless ADB host:port'}
              onChange={onWirelessAddressChange}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  onConnectWireless()
                }
              }}
            />
            <Button
              size="small"
              variant="primary"
              disabled={!wirelessAddress.trim() || connectingWireless}
              data-action="submit-wireless-connect"
              onClick={onConnectWireless}
            >
              <span>{zh ? '连接' : 'Connect'}</span>
            </Button>
          </div>
        )
        : null}

      <div className="cxm-nav-bar" role="group" aria-label={zh ? '安卓系统导航栏' : 'Android navigation bar'}>
        <Button
          size="small"
          variant="secondary"
          disabled={!canInteract || !hasDevice}
          data-android-nav="BACK"
          title={zh ? '返回 (BACK)' : 'Back'}
          onClick={() => onKeyevent('BACK')}
        >
          <BackNavIcon size={14} />
          <span>{zh ? '返回' : 'Back'}</span>
        </Button>
        <Button
          size="small"
          variant="secondary"
          disabled={!canInteract || !hasDevice}
          data-android-nav="HOME"
          title={zh ? '主页 (HOME)' : 'Home'}
          onClick={() => onKeyevent('HOME')}
        >
          <HomeNavIcon size={14} />
          <span>{zh ? '主页' : 'Home'}</span>
        </Button>
        <Button
          size="small"
          variant="secondary"
          disabled={!canInteract || !hasDevice}
          data-android-nav="APP_SWITCH"
          title={zh ? '多任务 (APP_SWITCH)' : 'Recents'}
          onClick={() => onKeyevent('APP_SWITCH')}
        >
          <RecentsNavIcon size={14} />
          <span>{zh ? '多任务' : 'Recents'}</span>
        </Button>
        {canFullControl
          ? (
            <Button
              size="small"
              variant={wirelessOpen ? 'primary' : 'secondary'}
              className="cxm-nav-btn--wireless"
              data-action="toggle-wireless-connect"
              title={zh ? '无线 ADB 连接 (host:port)' : 'Connect wireless ADB'}
              onClick={onToggleWireless}
            >
              <WifiIcon size={13} />
              <span>{zh ? '无线连接' : 'Wireless'}</span>
            </Button>
          )
          : null}
      </div>
    </>
  )
}
