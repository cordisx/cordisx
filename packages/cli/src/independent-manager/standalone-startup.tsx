import { useLayoutEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { HostThemeProjection } from '../renderer/host-theme.js'
import { LoadingState } from '../renderer/host-ui/BrandLoader.js'
import type { ManagerSnapshot } from '../renderer/manager.js'
import { ManagerFrame } from '../renderer/manager/components/ManagerFrame.js'
import { GuestShareLoadingSkeleton } from '../renderer/manager/components/GuestShareLoadingSkeleton.js'
import { ManagerHeader } from '../renderer/manager/components/ManagerHeader.js'
import { ManagerBrowseResults } from '../renderer/manager/components/ManagerBrowseResults.js'
import {
  ManagerBrowseSearch,
  type ManagerBrowseSearchKind,
} from '../renderer/manager/components/ManagerBrowseSearch.js'
import { PluginsViewSwitch } from '../renderer/manager/components/PluginsViewSwitch.js'
import { StandaloneNavigation, standaloneRailOnly } from '../renderer/manager/components/StandaloneNavigation.js'
import { useManagerRouter } from '../renderer/manager/hooks/useManagerRouter.js'
import type { ManagerRoute } from '../renderer/manager/model/routes.js'
import {
  type StandaloneStartupFailure,
  type StandaloneStartupSurface,
  type StandaloneStartupWindow,
} from '../renderer/manager/standalone-startup-contract.js'
import {
  applyShellProjectionToSnapshot,
  readDocumentShellProjection,
  readSessionShellProjection,
  type ShellProjection,
} from './shell-projection-contract.js'
import type { PrincipalWindow } from './standalone-session-principal.js'

type State =
  | 'loading'
  | 'unavailable'
  | 'result-unknown'
  | 'refresh'
  | 'insecure-context'
  | 'share-revoked'
  | 'share-expired'
  | 'share-forbidden'
  | 'account-disabled'
  | 'logged-out'
  | 'forced-offline'

const browsePages = new Set<ManagerBrowseSearchKind>([
  'plugins',
  'model-services',
  'marketplace',
  'extension-points',
  'routes',
])

function startingBrowsePage(route: ManagerRoute): ManagerBrowseSearchKind | undefined {
  return route.kind === 'primary' && browsePages.has(route.page as ManagerBrowseSearchKind)
    ? route.page as ManagerBrowseSearchKind
    : undefined
}

function startupSnapshot(document: Document, shellProjection?: ShellProjection): ManagerSnapshot {
  const base: ManagerSnapshot = {
    version: '',
    plugins: [],
    registrations: [],
    commands: [],
    navigation: { routes: [], pages: [], outlets: [] },
    localization: { locale: document.documentElement.lang || 'en', direction: 'ltr', version: 1 },
    localeCatalogs: [],
    localizationDiagnostics: [],
    permissions: [],
    platform: {
      hostId: 'standalone',
      hostName: 'CordisX',
      mode: 'unavailable',
      supportedCapabilities: [],
      diagnostics: [],
      secondConnectionCreated: false,
      rawBridgeExposed: false,
    },
  }
  return applyShellProjectionToSnapshot(base, shellProjection)
}

function readInitialShellProjection(document: Document): ShellProjection | undefined {
  const embedded = readDocumentShellProjection(document)
  if (embedded) return embedded
  try {
    const view = document.defaultView
    const origin = view?.location?.origin
    if (!view || !origin || origin === 'null') return undefined
    return readSessionShellProjection(view.sessionStorage, origin)
  } catch {
    return undefined
  }
}

function StartingManager({ document, state, shellProjection, reportRoute }: {
  readonly document: Document
  readonly state: State
  readonly shellProjection?: ShellProjection
  readonly reportRoute: (route: ManagerRoute) => void
}) {
  const storage = (() => {
    try {
      return document.defaultView?.sessionStorage
    } catch {
      return undefined
    }
  })()
  const [filters, setFilters] = useState({ officialOnly: false, certifiedOnly: false })
  const snapshot = startupSnapshot(document, shellProjection)
  const router = useManagerRouter(undefined, storage, document.defaultView ?? undefined, snapshot)
  const locale = snapshot.localization.locale
  const zh = locale.toLowerCase().startsWith('zh')
  const principal = (document.defaultView as PrincipalWindow | null)?.__cordisxSessionPrincipalV1
  const isGuestReadOnly = principal?.mode === 'guest-readonly' || router.route.kind === 'guest-share'
  const isAppRoute = router.route.kind === 'manager-content'
  useLayoutEffect(() => reportRoute(router.route), [reportRoute, router.route])
  const browsePage = startingBrowsePage(router.route)
  const skeleton = (
    <LoadingState
      variant={browsePage === undefined ? 'page' : 'panel'}
      className="cxr-standalone-loading"
      aria-label={isAppRoute
        ? (zh ? '正在加载应用' : 'Loading application')
        : (zh ? '正在加载页面' : 'Loading page')}
      label={isAppRoute
        ? (zh ? '正在加载应用…' : 'Loading application…')
        : (zh ? '正在加载…' : 'Loading…')}
      data-manager-starting="true"
      {...(isAppRoute ? { 'data-manager-starting-app': 'true' } : {})}
    />
  )
  const content = state === 'loading'
    ? browsePage === undefined
      ? skeleton
      : (
        <section className="cxr-page cxr-browse-page" data-manager-starting-page={browsePage}>
          <ManagerBrowseSearch
            kind={browsePage}
            locale={locale}
            value=""
            disabled
            onChange={() => {}}
            trailing={browsePage === 'plugins' || browsePage === 'marketplace'
              ? (
                <PluginsViewSwitch
                  view={browsePage === 'marketplace' ? 'marketplace' : 'installed'}
                  locale={locale}
                  router={router}
                />
              )
              : undefined}
          />
          <ManagerBrowseResults className="cxr-list">{skeleton}</ManagerBrowseResults>
        </section>
      )
    : (
      <p className="cxr-standalone-unavailable" role="status">
        {state === 'result-unknown'
          ? zh
            ? '操作结果未确认。请重新打开管理页面，核对已保存的配置后再继续。'
            : 'The operation result is unknown. Reopen the Manager and check the saved configuration.'
          : state === 'refresh'
          ? zh
            ? '连接中断，请刷新页面重试。'
            : 'Connection interrupted. Refresh the page to retry.'
          : state === 'insecure-context'
          ? zh
            ? '浏览器需要安全连接，请使用 HTTPS 或本机地址打开管理页面。'
            : 'This browser requires a secure connection. Open the Manager over HTTPS or on this device.'
          : state === 'share-revoked' || state === 'share-expired' || state === 'share-forbidden'
          ? zh
            ? '分享链接已失效或已被撤销。'
            : 'This share link has expired or been revoked.'
          : state === 'account-disabled'
          ? zh
            ? '当前账号已被停用或移除，请联系管理员。'
            : 'This account has been disabled or removed. Contact an administrator.'
          : state === 'logged-out'
          ? zh
            ? '当前登录会话已退出，请重新登录。'
            : 'You have been signed out. Please sign in again.'
          : state === 'forced-offline'
          ? zh
            ? '服务端已主动断开当前会话，请重新登录或重新打开页面。'
            : 'This session was ended by the server. Please sign in or reopen the Manager.'
          : zh
          ? 'CordisX 连接不可用，请重新打开管理页面。'
          : 'CordisX connection unavailable. Reopen the Manager.'}
      </p>
    )
  if (isGuestReadOnly) {
    return (
      <ManagerFrame
        standaloneMode
        standaloneApplication
        standaloneNavigationCollapsed
        workspaceMode={false}
        open
        surface="modal"
        locale={locale}
        sidebar={null}
        header={null}
      >
        <div className="cxr-content" data-content-layout={state === 'loading' ? 'embedded' : 'document'}>
          {state === 'loading' ? <GuestShareLoadingSkeleton locale={locale} /> : content}
        </div>
      </ManagerFrame>
    )
  }
  return (
    <ManagerFrame
      standaloneMode
      standaloneApplication={standaloneRailOnly(snapshot, router.route)}
      workspaceMode={false}
      open
      surface="modal"
      locale={locale}
      sidebar={
        <StandaloneNavigation
          snapshot={snapshot}
          router={router}
          filters={filters}
          onFiltersChange={setFilters}
          onSelect={route => flushSync(() => router.navigate(route))}
        />
      }
      header={
        <ManagerHeader
          router={router}
          snapshot={snapshot}
          model={{}}
          surface="modal"
          standaloneMode
          workspaceMode={false}
          actionsEnabled={false}
          unresolvedTitle={isAppRoute ? '' : (zh ? '页面' : 'Page')}
        />
      }
    >
      <div className="cxr-content" data-content-layout="document">{content}</div>
    </ManagerFrame>
  )
}

/** Render only Host chrome until an owner-authorized Manager is admitted. */
export function createStandaloneStartup(document: Document): StandaloneStartupSurface {
  const view = document.defaultView as StandaloneStartupWindow | null
  if (view === null || view.__cordisxManagerStartupV1 !== undefined) {
    throw new Error('Standalone Manager starting surface is unavailable')
  }
  if (document.getElementById('cordisx-manager-startup-style') === null) {
    const style = document.createElement('link')
    style.id = 'cordisx-manager-startup-style'
    style.rel = 'stylesheet'
    style.href = '/manager-host.css'
    ;(document.head ?? document.documentElement).append(style)
  }
  document.getElementById('cordisx-boot-splash')?.remove()
  const seat = document.createElement('div')
  seat.className = 'cxr-root'
  seat.dataset.managerSurface = 'standalone'
  seat.dataset.cordisxManagerStartup = 'true'
  ;(document.body ?? document.documentElement).append(seat)
  const theme = new HostThemeProjection(document)
  const detachTheme = theme.attach(seat)
  const root = createRoot(seat)
  let disposed = false
  let currentState: State = 'loading'
  let shellProjection = readInitialShellProjection(document)
  let route: ManagerRoute = { kind: 'primary', page: 'plugins' }
  let activate: ((route: ManagerRoute) => void) | undefined
  const reportRoute = (next: ManagerRoute) => {
    route = next
  }
  const render = (state: State) => {
    currentState = state
    flushSync(() =>
      root.render(
        <StartingManager
          document={document}
          state={state}
          {...(shellProjection === undefined ? {} : { shellProjection })}
          reportRoute={reportRoute}
        />,
      )
    )
  }
  const surface: StandaloneStartupSurface = {
    get disposed() {
      return disposed
    },
    stage: next => {
      if (disposed || activate !== undefined) throw new Error('Standalone Manager handoff is unavailable')
      activate = next
      return () => {
        if (activate === next) activate = undefined
      }
    },
    connected: () => {
      if (disposed || activate === undefined) return false
      activate(route)
      surface.dispose()
      return true
    },
    hydrateShellProjection: next => {
      if (disposed) return
      shellProjection = next
      render(currentState)
    },
    unavailable: (reason?: StandaloneStartupFailure) => {
      if (!disposed) render(reason ?? 'unavailable')
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      activate = undefined
      root.unmount()
      detachTheme()
      theme.dispose()
      seat.remove()
      if (view.__cordisxManagerStartupV1 === surface) delete view.__cordisxManagerStartupV1
    },
  }
  view.__cordisxManagerStartupV1 = surface
  try {
    render('loading')
  } catch (error) {
    surface.dispose()
    throw error
  }
  return surface
}
