import { Button, IconButton } from 'cordisx/ui'
import { AlertCircleIcon, CloseIcon, GlobeIcon, PlayIcon, ReloadIcon, SettingsIcon } from './browser-cdp-icons.js'

export type BrowserAddressBannerKind =
  | 'loading'
  | 'approval-pending'
  | 'no-chrome-found'
  | 'approval-declined'
  | 'connect-error'
  | 'invalid-url'

export interface BrowserAddressBannerState {
  readonly kind: BrowserAddressBannerKind
  readonly title: string
  readonly detail?: string | undefined
  readonly pendingUrl?: string | undefined
  readonly canRetry?: boolean | undefined
  readonly canUseManagedFallback?: boolean | undefined
  readonly managedProfileName?: string | undefined
  readonly showManageAction?: boolean | undefined
}

export interface BrowserAddressBannerProps {
  readonly zh: boolean
  readonly banner: BrowserAddressBannerState
  readonly overlay?: boolean | undefined
  readonly onUseManagedFallback?: (() => void) | undefined
  readonly onRetry?: (() => void) | undefined
  readonly onOpenManage?: (() => void) | undefined
  readonly onDismiss?: (() => void) | undefined
}

/**
 * Clean monochrome inline feedback banner for Browser CDP address bar actions.
 * Visible on both the New Tab view (in normal document flow) and connected tabs (non-layout-shifting top overlay).
 */
export function BrowserAddressBanner({
  zh,
  banner,
  overlay = false,
  onUseManagedFallback,
  onRetry,
  onOpenManage,
  onDismiss,
}: BrowserAddressBannerProps) {
  const isBusy = banner.kind === 'loading' || banner.kind === 'approval-pending'
  const isError = !isBusy
  const fallbackLabel = banner.kind === 'approval-pending'
    ? (zh ? '改用隔离托管 Chrome 打开' : 'Open with managed Chrome')
    : (zh ? '用隔离托管 Chrome 打开此链接' : 'Open URL in managed Chrome')

  const showFallbackBtn = Boolean(banner.canUseManagedFallback && onUseManagedFallback)
  const showRetryBtn = Boolean(banner.canRetry && onRetry && !isBusy)
  const showManageBtn = Boolean(banner.showManageAction && onOpenManage && !isBusy)
  const hasActions = showFallbackBtn || showRetryBtn || showManageBtn

  return (
    <div
      className={overlay ? 'cxb-address-banner cxb-address-banner--overlay' : 'cxb-address-banner'}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-browser-address-banner="true"
      data-banner-kind={banner.kind}
    >
      <div className="cxb-address-banner-main">
        <span className="cxb-address-banner-icon" aria-hidden="true">
          {isBusy ? <GlobeIcon size={16} /> : <AlertCircleIcon size={16} />}
        </span>
        <div className="cxb-address-banner-copy">
          <div className="cxb-address-banner-title">{banner.title}</div>
          {banner.detail ? <div className="cxb-address-banner-detail">{banner.detail}</div> : null}
        </div>
        {onDismiss
          ? (
            <IconButton
              size="small"
              icon={<CloseIcon size={14} />}
              label={isBusy ? (zh ? '取消' : 'Cancel') : (zh ? '关闭提示' : 'Dismiss')}
              data-action="dismiss-address-banner"
              onClick={onDismiss}
            />
          )
          : null}
      </div>
      {hasActions
        ? (
          <div className="cxb-address-banner-actions">
            {showFallbackBtn
              ? (
                <Button
                  size="small"
                  variant="primary"
                  data-action="fallback-managed-chrome"
                  onClick={onUseManagedFallback}
                >
                  <PlayIcon size={14} />
                  <span>{fallbackLabel}</span>
                </Button>
              )
              : null}
            {showRetryBtn
              ? (
                <Button
                  size="small"
                  variant="secondary"
                  data-action="retry-address-open"
                  onClick={onRetry}
                >
                  <ReloadIcon size={14} />
                  <span>{zh ? '重试连接' : 'Retry'}</span>
                </Button>
              )
              : null}
            {showManageBtn
              ? (
                <Button
                  size="small"
                  variant="secondary"
                  data-action="banner-manage-devices-accounts"
                  onClick={onOpenManage}
                >
                  <SettingsIcon size={14} />
                  <span>{zh ? '管理设备与账号' : 'Manage devices & accounts'}</span>
                </Button>
              )
              : null}
          </div>
        )
        : null}
    </div>
  )
}
