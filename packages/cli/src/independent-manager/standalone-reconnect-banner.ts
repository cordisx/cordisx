import { HostThemeProjection } from '../renderer/host-theme.js'

export type ReconnectBannerState = 'hidden' | 'reconnecting' | 'reconnected' | 'upgrading'

export interface StandaloneReconnectBanner {
  update(state: ReconnectBannerState): void
  dispose(): void
}

function isZhLocale(document: Document): boolean {
  const lang = document.documentElement?.lang || document.defaultView?.navigator?.language || ''
  return lang.toLowerCase().startsWith('zh')
}

/**
 * Non-destructive, floating top status pill shown while CordisX Web Manager
 * automatically reconnects in the background without unmounting the active UI.
 */
export function createStandaloneReconnectBanner(
  document: Document,
  options: { readonly onRetryNow?: () => void } = {},
): StandaloneReconnectBanner {
  let disposed = false
  let root: HTMLDivElement | undefined
  let pill: HTMLDivElement | undefined
  let dot: HTMLSpanElement | undefined
  let label: HTMLSpanElement | undefined
  let retryButton: HTMLButtonElement | undefined
  let theme: HostThemeProjection | undefined
  let detachTheme: (() => void) | undefined
  let autoDismissTimer: ReturnType<typeof setTimeout> | undefined

  const clearDismissTimer = () => {
    if (autoDismissTimer !== undefined) {
      clearTimeout(autoDismissTimer)
      autoDismissTimer = undefined
    }
  }

  const ensureMounted = (): boolean => {
    if (disposed) return false
    if (root && root.isConnected) return true
    const host = document.body ?? document.documentElement
    if (!host) return false

    const container = document.createElement('div')
    container.className = 'cxr-root cxr-reconnect-banner-layer'
    container.dataset.cordisxReconnectBanner = 'true'

    const bar = document.createElement('div')
    bar.className = 'cxr-reconnect-banner'
    bar.setAttribute('role', 'status')
    bar.setAttribute('aria-live', 'polite')

    const indicator = document.createElement('span')
    indicator.className = 'cxr-reconnect-banner-dot'
    indicator.setAttribute('aria-hidden', 'true')

    const text = document.createElement('span')
    text.className = 'cxr-reconnect-banner-text'

    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cxr-reconnect-banner-action'
    button.addEventListener('click', () => {
      if (!disposed) options.onRetryNow?.()
    })

    bar.append(indicator, text, button)
    container.append(bar)
    host.append(container)

    try {
      theme = new HostThemeProjection(document)
      detachTheme = theme.attach(container)
    } catch {
      // Theme projection is optional in minimal test DOMs.
    }

    root = container
    pill = bar
    dot = indicator
    label = text
    retryButton = button
    return true
  }

  const unmount = () => {
    clearDismissTimer()
    detachTheme?.()
    detachTheme = undefined
    theme?.dispose()
    theme = undefined
    root?.remove()
    root = undefined
    pill = undefined
    dot = undefined
    label = undefined
    retryButton = undefined
  }

  return {
    update(state: ReconnectBannerState): void {
      if (disposed) return
      clearDismissTimer()
      if (state === 'hidden') {
        unmount()
        return
      }
      if (!ensureMounted() || !pill || !dot || !label || !retryButton) return
      const zh = isZhLocale(document)
      pill.dataset.reconnectState = state
      if (state === 'reconnecting') {
        label.textContent = zh
          ? '服务连接已断开，正在后台自动重连…'
          : 'Connection lost. Reconnecting in background…'
        retryButton.textContent = zh ? '立即重试' : 'Retry now'
        retryButton.hidden = false
      } else if (state === 'upgrading') {
        label.textContent = zh
          ? '发现新版本，正在自动更新…'
          : 'New version detected, reloading…'
        retryButton.hidden = true
      } else {
        label.textContent = zh ? '已恢复连接' : 'Reconnected'
        retryButton.hidden = true
        autoDismissTimer = setTimeout(() => {
          autoDismissTimer = undefined
          if (!disposed) unmount()
        }, 2_200)
      }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      unmount()
    },
  }
}
