import { Button, IconButton } from 'cordisx/ui'
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  CloseIcon,
  GlobeIcon,
  PlayIcon,
  RadarIcon,
  ReloadIcon,
  SettingsIcon,
} from './browser-cdp-icons.js'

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
  readonly statusHint?: string | undefined
  readonly pendingUrl?: string | undefined
  readonly canRetry?: boolean | undefined
  readonly canUseManagedFallback?: boolean | undefined
  readonly managedProfileName?: string | undefined
  readonly showManageAction?: boolean | undefined
}

export interface BrowserAddressBannerProps {
  readonly zh: boolean
  readonly banner: BrowserAddressBannerState
  readonly layout?: 'full-pane' | 'overlay' | undefined
  readonly onUseManagedFallback?: (() => void) | undefined
  readonly onRetry?: (() => void) | undefined
  readonly onOpenManage?: (() => void) | undefined
  readonly onDismiss?: (() => void) | undefined
}

/**
 * Unified monochrome feedback view for Browser CDP connection & address-bar actions:
 * - `full-pane` (when `!session`): replaces the New Tab body with one clean, vertically & horizontally centered state
 *   (zero competing empty globe hint below, zero floating card over a void).
 * - `overlay` (when `session` is active): compact dismissible notice at the top of the live canvas stage.
 */
export function BrowserAddressBanner({
  zh,
  banner,
  layout = 'full-pane',
  onUseManagedFallback,
  onRetry,
  onOpenManage,
  onDismiss,
}: BrowserAddressBannerProps) {
  const isBusy = banner.kind === 'loading' || banner.kind === 'approval-pending'
  const isError = !isBusy

  const showRetryBtn = Boolean(banner.canRetry && onRetry && !isBusy)
  const showManageBtn = Boolean(banner.showManageAction && onOpenManage)
  const showFallbackBtn = Boolean(banner.canUseManagedFallback && onUseManagedFallback)
  const fallbackLabel = zh ? '使用隔离托管 Chrome' : 'Use managed Chrome'

  const statusIcon = banner.kind === 'approval-pending'
    ? <RadarIcon size={layout === 'full-pane' ? 20 : 16} />
    : isBusy
    ? <GlobeIcon size={layout === 'full-pane' ? 20 : 16} />
    : <AlertCircleIcon size={layout === 'full-pane' ? 20 : 16} />

  if (layout === 'full-pane') {
    const showPrimaryActions = showRetryBtn || showManageBtn
    const showSecondaryActions = showFallbackBtn || Boolean(onDismiss)
    return (
      <div
        className="cxb-address-fullpane"
        role={isError ? 'alert' : 'status'}
        aria-live={isError ? 'assertive' : 'polite'}
        data-browser-address-banner="true"
        data-browser-address-state="full-pane"
        data-banner-kind={banner.kind}
      >
        <div className="cxb-address-fullpane-body">
          <span className="cxb-address-fullpane-icon" aria-hidden="true">
            {statusIcon}
          </span>
          <div className="cxb-address-fullpane-title">{banner.title}</div>
          {banner.pendingUrl
            ? (
              <div className="cxb-address-url-pill" title={banner.pendingUrl} data-address-target-url="true">
                {banner.pendingUrl}
              </div>
            )
            : null}
          {banner.detail ? <p className="cxb-address-fullpane-detail">{banner.detail}</p> : null}
          {banner.statusHint
            ? <div className="cxb-address-fullpane-hint">{banner.statusHint}</div>
            : null}

          {showPrimaryActions
            ? (
              <div className="cxb-address-fullpane-actions">
                {showRetryBtn
                  ? (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="retry-address-open"
                      onClick={onRetry}
                    >
                      <ReloadIcon size={14} />
                      <span>{zh ? '重试连接' : 'Retry connection'}</span>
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

          {showSecondaryActions
            ? (
              <div className="cxb-address-fullpane-subactions">
                {showFallbackBtn
                  ? (
                    <Button
                      size="small"
                      variant="ghost"
                      data-action="fallback-managed-chrome"
                      onClick={onUseManagedFallback}
                    >
                      <PlayIcon size={14} />
                      <span>{fallbackLabel}</span>
                    </Button>
                  )
                  : null}
                {onDismiss
                  ? (
                    <Button
                      size="small"
                      variant="ghost"
                      data-action="dismiss-address-banner"
                      onClick={onDismiss}
                    >
                      <ArrowLeftIcon size={14} />
                      <span>{zh ? '返回' : 'Back'}</span>
                    </Button>
                  )
                  : null}
              </div>
            )
            : null}
        </div>
      </div>
    )
  }

  const hasOverlayActions = showRetryBtn || showManageBtn || showFallbackBtn
  return (
    <div
      className="cxb-address-banner cxb-address-banner--overlay"
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-browser-address-banner="true"
      data-browser-address-state="overlay"
      data-banner-kind={banner.kind}
    >
      <div className="cxb-address-banner-main">
        <span className="cxb-address-banner-icon" aria-hidden="true">
          {statusIcon}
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
              label={zh ? '关闭提示' : 'Dismiss'}
              data-action="dismiss-address-banner"
              onClick={onDismiss}
            />
          )
          : null}
      </div>
      {hasOverlayActions
        ? (
          <div className="cxb-address-banner-actions">
            {showRetryBtn
              ? (
                <Button
                  size="small"
                  variant="primary"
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
            {showFallbackBtn
              ? (
                <Button
                  size="small"
                  variant="ghost"
                  data-action="fallback-managed-chrome"
                  onClick={onUseManagedFallback}
                >
                  <PlayIcon size={14} />
                  <span>{fallbackLabel}</span>
                </Button>
              )
              : null}
          </div>
        )
        : null}
    </div>
  )
}

export function BrowserStreamStatusOverlay(props: {
  readonly zh: boolean
  readonly streamState: 'connecting' | 'reconnecting' | 'error'
  readonly streamError?: string | undefined
  readonly onRetry: () => void
}) {
  const { zh, streamState, streamError, onRetry } = props
  return (
    <div className="cxb-stream-status" role="status" data-browser-stream-state={streamState}>
      <span className="cxb-stream-status-text">
        {streamState === 'error'
          ? (streamError || (zh ? '浏览器画面流连接失败' : 'Browser stream disconnected'))
          : streamState === 'reconnecting'
          ? (zh ? '画面连接中断，正在重连…' : 'Reconnecting browser viewport…')
          : (zh ? '正在加载浏览器画面…' : 'Loading browser viewport…')}
      </span>
      {streamState === 'error'
        ? (
          <Button size="small" variant="secondary" data-action="retry-stream" onClick={onRetry}>
            {zh ? '重试' : 'Retry'}
          </Button>
        )
        : null}
    </div>
  )
}
