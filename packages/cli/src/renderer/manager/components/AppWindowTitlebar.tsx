import { useEffect, useRef, useState } from 'react'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/PublicFormControls.js'
import { productLocale } from '../../ui-copy.js'

export type AppWindowShellMode = 'browser' | 'pwa-standalone' | 'pwa-wco'

interface WindowControlsOverlayLike {
  readonly visible?: boolean
  addEventListener?(type: 'geometrychange', listener: () => void): void
  removeEventListener?(type: 'geometrychange', listener: () => void): void
}

interface NavigationApiLike {
  readonly canGoBack?: boolean
  readonly canGoForward?: boolean
  back?(): { readonly finished?: Promise<unknown> } | void
  forward?(): { readonly finished?: Promise<unknown> } | void
  addEventListener?(type: 'currententrychange', listener: () => void): void
  removeEventListener?(type: 'currententrychange', listener: () => void): void
}

export interface AppWindowHostLike {
  readonly navigator?: {
    readonly windowControlsOverlay?: WindowControlsOverlayLike
  }
  readonly navigation?: NavigationApiLike
  readonly history?: {
    readonly length?: number
    readonly state?: unknown
    back?(): void
    forward?(): void
  }
  matchMedia?(query: string): {
    readonly matches: boolean
    addEventListener?(type: 'change', listener: () => void): void
    removeEventListener?(type: 'change', listener: () => void): void
  }
  addEventListener?(type: 'popstate', listener: () => void): void
  removeEventListener?(type: 'popstate', listener: () => void): void
}

/** Detect the active desktop shell mode so chrome adapts without hardcoded browser assumptions. */
export function detectAppWindowShellMode(win: AppWindowHostLike | undefined): AppWindowShellMode {
  if (!win) return 'browser'
  if (win.navigator?.windowControlsOverlay?.visible === true) return 'pwa-wco'
  const wcoMedia = win.matchMedia?.('(display-mode: window-controls-overlay)').matches === true
  const standaloneMedia = win.matchMedia?.('(display-mode: standalone)').matches === true
  if (!wcoMedia && !standaloneMedia) return 'browser'
  const browserMedia = win.matchMedia?.('(display-mode: browser)').matches === true
  if (browserMedia) return 'browser'
  if (wcoMedia) return 'pwa-wco'
  return 'pwa-standalone'
}

export function useAppWindowShellMode(win: AppWindowHostLike | undefined): AppWindowShellMode {
  const [mode, setMode] = useState<AppWindowShellMode>(() => detectAppWindowShellMode(win))
  useEffect(() => {
    if (!win) {
      setMode('browser')
      return
    }
    const update = () => setMode(detectAppWindowShellMode(win))
    update()
    const wco = win.navigator?.windowControlsOverlay
    const wcoQuery = win.matchMedia?.('(display-mode: window-controls-overlay)')
    const standaloneQuery = win.matchMedia?.('(display-mode: standalone)')
    wco?.addEventListener?.('geometrychange', update)
    wcoQuery?.addEventListener?.('change', update)
    standaloneQuery?.addEventListener?.('change', update)
    return () => {
      wco?.removeEventListener?.('geometrychange', update)
      wcoQuery?.removeEventListener?.('change', update)
      standaloneQuery?.removeEventListener?.('change', update)
    }
  }, [win])
  return mode
}

function readManagerHistoryDepth(win: AppWindowHostLike | undefined): number | undefined {
  const state = win?.history?.state
  if (state && typeof state === 'object' && 'cordisxManager' in state) {
    const inner = (state as { readonly cordisxManager?: { readonly depth?: unknown } }).cordisxManager
    if (typeof inner?.depth === 'number' && Number.isSafeInteger(inner.depth) && inner.depth >= 0) {
      return inner.depth
    }
  }
  return undefined
}

export interface AppWindowNavigationState {
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly goBack: () => void
  readonly goForward: () => void
}

/**
 * Use the standard Navigation API (Chrome 102+) when available for accurate back/forward bounds,
 * falling back to session depth tracking + History API on older Chromium builds.
 */
export function useAppWindowNavigation(
  win: AppWindowHostLike | undefined,
  routeKey: string,
): AppWindowNavigationState {
  const maxDepthRef = useRef<number>(0)
  const [, setVersion] = useState(0)
  const navApi = win?.navigation

  useEffect(() => {
    if (!win) return
    const bump = () => setVersion(v => v + 1)
    if (navApi?.addEventListener) {
      navApi.addEventListener('currententrychange', bump)
      return () => navApi.removeEventListener?.('currententrychange', bump)
    }
    const onPopState = () => {
      const depth = readManagerHistoryDepth(win)
      if (depth !== undefined && depth > maxDepthRef.current) maxDepthRef.current = depth
      bump()
    }
    win.addEventListener?.('popstate', onPopState)
    return () => win.removeEventListener?.('popstate', onPopState)
  }, [navApi, win])

  useEffect(() => {
    if (!win || navApi) return
    const depth = readManagerHistoryDepth(win)
    if (depth !== undefined && depth > maxDepthRef.current) maxDepthRef.current = depth
    setVersion(v => v + 1)
  }, [navApi, routeKey, win])

  if (navApi && (typeof navApi.canGoBack === 'boolean' || typeof navApi.canGoForward === 'boolean')) {
    return {
      canGoBack: Boolean(navApi.canGoBack),
      canGoForward: Boolean(navApi.canGoForward),
      goBack: () => {
        if (navApi.canGoBack) void navApi.back?.()
      },
      goForward: () => {
        if (navApi.canGoForward) void navApi.forward?.()
      },
    }
  }

  const currentDepth = readManagerHistoryDepth(win)
  const fallbackCanGoBack = currentDepth !== undefined
    ? currentDepth > 0
    : (win?.history?.length ?? 0) > 1
  const fallbackCanGoForward = currentDepth !== undefined && maxDepthRef.current > currentDepth

  return {
    canGoBack: fallbackCanGoBack,
    canGoForward: fallbackCanGoForward,
    goBack: () => {
      if (fallbackCanGoBack) win?.history?.back?.()
    },
    goForward: () => {
      if (fallbackCanGoForward) win?.history?.forward?.()
    },
  }
}

export interface AppWindowTitlebarProps {
  readonly shellMode: Exclude<AppWindowShellMode, 'browser'>
  readonly locale: string
  readonly title?: string
  readonly routeKey: string
  readonly onNavigateHome: () => void
  readonly windowTarget?: AppWindowHostLike
}

/**
 * Minimal desktop-app titlebar strip for installed PWA standalone & Window Controls Overlay modes.
 * Keeps the right side next to browser-owned controls completely clear to avoid visual conflict.
 */
export function AppWindowTitlebar({
  shellMode,
  locale,
  title = 'CordisX',
  routeKey,
  onNavigateHome,
  windowTarget = typeof window === 'undefined' ? undefined : (window as unknown as AppWindowHostLike),
}: AppWindowTitlebarProps) {
  const zh = productLocale(locale) === 'zh-CN'
  const nav = useAppWindowNavigation(windowTarget, routeKey)
  return (
    <header
      className="cxr-app-window-titlebar"
      data-shell-mode={shellMode}
      data-cordisx-app-window-titlebar="true"
      aria-label={zh ? '应用窗口导航' : 'App window navigation'}
    >
      <div className="cxr-app-window-titlebar-nav" data-cordisx-no-drag="true">
        <IconButton
          size="small"
          className="cxr-app-window-titlebar-button"
          label={zh ? '后退' : 'Back'}
          disabled={!nav.canGoBack}
          icon={<HostIcon token="back" size={14} />}
          onClick={nav.goBack}
        />
        <IconButton
          size="small"
          className="cxr-app-window-titlebar-button"
          label={zh ? '前进' : 'Forward'}
          disabled={!nav.canGoForward}
          icon={<HostIcon token="control.chevron-right" size={14} />}
          onClick={nav.goForward}
        />
        <IconButton
          size="small"
          className="cxr-app-window-titlebar-button"
          label={zh ? '主页' : 'Home'}
          icon={<HostIcon token="home" surfaceToken="host:home" size={14} />}
          onClick={onNavigateHome}
        />
      </div>
      <span className="cxr-app-window-titlebar-title">{title}</span>
    </header>
  )
}

/** Resolve shell mode and return the titlebar element only when running inside an installed desktop PWA. */
export function useAppWindowTitlebar({
  enabled,
  windowTarget,
  locale,
  routeKey,
  onNavigateHome,
}: {
  readonly enabled: boolean
  readonly windowTarget: unknown
  readonly locale: string
  readonly routeKey: string
  readonly onNavigateHome: () => void
}) {
  const host = enabled ? (windowTarget as AppWindowHostLike | null | undefined) ?? undefined : undefined
  const shellMode = useAppWindowShellMode(host)
  if (!enabled || shellMode === 'browser') return undefined
  return (
    <AppWindowTitlebar
      shellMode={shellMode}
      locale={locale}
      routeKey={routeKey}
      onNavigateHome={onNavigateHome}
      {...(host ? { windowTarget: host } : {})}
    />
  )
}
