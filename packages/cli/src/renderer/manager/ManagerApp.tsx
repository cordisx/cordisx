import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { flushSync } from 'react-dom'
import { Button } from 'tdesign-react/es/button/index.js'
import { ConfigProvider } from 'tdesign-react/es/config-provider/index.js'
import type { MarketplaceModel } from '../marketplace.js'
import type { ManagerModel, ManagerSnapshot } from '../manager.js'
import { BrandMark } from '../host-ui/BrandMark.js'
import { createBrandMarkElement } from '../host-ui/BrandMark.js'
import { createSidebarItem, type SidebarItemControl } from '../host-ui/SidebarItem.js'
import { observeNativeRailActivation } from '../adapter/native-rail-activation.js'
import { useWorkspacePaneActivation } from './use-workspace-pane-activation.js'
import { notificationCenterForDocument } from '../notifications/host.js'
import type { NotificationCenter } from '../notifications/model.js'
import { managerCopy, productLocale } from '../ui-copy.js'
import { StandaloneNavigation, standaloneRailOnly } from './components/StandaloneNavigation.js'
import type { StandaloneMarketplaceFilters } from './components/StandaloneUtilityNavigation.js'
import { ManagerFrame } from './components/ManagerFrame.js'
import { GuestShareLoadingSkeleton } from './components/GuestShareLoadingSkeleton.js'
import { canKeepManagerContentWarm, ManagerContentKeepAlive } from './components/ManagerContentKeepAlive.js'
import { ManagerHeader } from './components/ManagerHeader.js'
import { SessionReviewSurfaces } from './components/SessionReviewSurfaces.js'
import { managerAddress } from './model/browser-route.js'
import { useManagerRouter } from './hooks/useManagerRouter.js'
import { useGuestReadOnlySession } from './hooks/useGuestReadOnlySession.js'
import { useUnifiedNavigationState } from './hooks/useUnifiedNavigationState.js'
import { useManagerSnapshot } from './model/store.js'
import { MarketplaceInstallerProvider, useMarketplaceInstaller } from './model/use-marketplace-installer.js'
import { type ManagerPluginManagementBinding, usePluginManagementSnapshot } from './model/plugin-management.js'
import { useOwnerAgentPolicyRefresh } from './model/owner-agent-policy-refresh.js'
import { StandalonePluginLifecycleContext } from './model/standalone-plugin-lifecycle.js'
import type { ManagerRoute } from './model/routes.js'
import type { HostManagerNavigationController } from './navigation-controller.js'
import { nativeRouteIdentity, type NativeRouteSource, observeNativeRouteTransition } from './native-route-transition.js'
import { MANAGER_LAZY_PAGES, ManagerPageSuspense } from './lazy-pages-registry.js'
import { applyManagerThemePreference, useManagerUiPreferences } from './model/ui-preferences.js'
import { ManagerContentPage } from './pages/ManagerContentPage.js'
import type { ModelServicesSecondaryPage } from './pages/model-catalog/ModelTransferPages.js'

export const LOCAL_DEV_CONTENT_SETTLE_GRACE_MS = 2_000
export const DEV_PERMISSION_REVIEW_GRACE_MS = 8_000
export const PLUGIN_TRANSITION_WAIT_MAX_MS = 15_000
const STANDALONE_DEV_AUTHORIZED_CONTENT_KEY = 'cordisx.standalone.dev.authorized-content.v1'

const TERMINAL_PLUGIN_STATUSES = new Set([
  'blocked',
  'permission-blocked',
  'configured-disabled',
  'failed',
  'disabling',
  'uninstalling',
  'rollback-failed',
])

const TRANSITIONING_PLUGIN_STATUSES = new Set([
  'installing',
  'updating',
  'reloading',
  'enabling',
  'rolling-back',
  'pending-activation',
])

export interface ManagerContentRouteReconcileContext {
  readonly snapshot?: Pick<ManagerSnapshot, 'plugins' | 'localDevelopment'> | undefined
  readonly managementSnapshot?:
    | Pick<import('../../management/contracts.js').PluginManagementSnapshot, 'plugins'>
    | undefined
  readonly knownOwner?: string | undefined
  readonly previouslyAuthorized?: boolean | undefined
  readonly recentlyTransitioned?: boolean | undefined
  readonly developmentReloadSessionActive?: boolean | undefined
  readonly standaloneDevProbePending?: boolean | undefined
  readonly allowSettlingGrace?: boolean | undefined
  readonly allowPermissionGrace?: boolean | undefined
  readonly allowTransitionWait?: boolean | undefined
}

function resolveManagerContentOwner(
  routeId: string,
  context: ManagerContentRouteReconcileContext,
): string | undefined {
  if (context.knownOwner !== undefined) return context.knownOwner
  const matchedPlugin = context.snapshot?.plugins.find(plugin => routeId.startsWith(`${plugin.id}:`))
  if (matchedPlugin !== undefined) return matchedPlugin.id
  const matchedLocalDev = context.snapshot?.localDevelopment?.find(entry => routeId.startsWith(`${entry.pluginId}:`))
  if (matchedLocalDev !== undefined) return matchedLocalDev.pluginId
  const matchedManagement = context.managementSnapshot?.plugins.find(plugin => routeId.startsWith(`${plugin.id}:`))
  if (matchedManagement !== undefined) return matchedManagement.id
  const separator = routeId.indexOf(':')
  return separator > 0 ? routeId.slice(0, separator) : undefined
}

function isOwnerTransitioning(
  owner: string,
  snapshot: Pick<ManagerSnapshot, 'plugins' | 'localDevelopment'> | undefined,
  managementSnapshot: Pick<import('../../management/contracts.js').PluginManagementSnapshot, 'plugins'> | undefined,
): boolean {
  const plugin = snapshot?.plugins.find(candidate => candidate.id === owner)
  const managementPlugin = managementSnapshot?.plugins.find(candidate => candidate.id === owner)
  const localDev = snapshot?.localDevelopment?.find(candidate => candidate.pluginId === owner)
    ?? plugin?.development
  return localDev?.state === 'building'
    || (plugin !== undefined && TRANSITIONING_PLUGIN_STATUSES.has(plugin.status))
    || (managementPlugin !== undefined && TRANSITIONING_PLUGIN_STATUSES.has(managementPlugin.status))
}

export function classifyTransientLocalDevelopmentContentGap(
  routeId: string,
  context: ManagerContentRouteReconcileContext | undefined,
): 'active-transition' | 'settling-grace' | undefined {
  if (context === undefined) return undefined
  const owner = resolveManagerContentOwner(routeId, context)
  if (owner === undefined) return undefined
  const plugin = context.snapshot?.plugins.find(candidate => candidate.id === owner)
  const managementPlugin = context.managementSnapshot?.plugins.find(candidate => candidate.id === owner)
  const localDev = context.snapshot?.localDevelopment?.find(candidate => candidate.pluginId === owner)
    ?? plugin?.development
  if (localDev?.state === 'failed') return undefined
  if (plugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(plugin.status)) return undefined
  if (managementPlugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(managementPlugin.status)) return undefined
  const isLocalDev = localDev?.origin === 'local-dev' || plugin?.developmentReloadAvailable === true
  const hasDevRecoverySignal = isLocalDev
    || context.recentlyTransitioned === true
    || context.developmentReloadSessionActive === true
    || context.standaloneDevProbePending === true
  if (plugin === undefined && localDev === undefined && managementPlugin === undefined) {
    return hasDevRecoverySignal && context.allowSettlingGrace === true ? 'settling-grace' : undefined
  }
  if (isOwnerTransitioning(owner, context.snapshot, context.managementSnapshot)) {
    return context.allowTransitionWait === false ? undefined : 'active-transition'
  }
  if (!hasDevRecoverySignal) return undefined
  return context.allowSettlingGrace === true ? 'settling-grace' : undefined
}

export function classifyTransientPermissionReviewHold(
  context: ManagerContentRouteReconcileContext | undefined,
  owner: string,
): 'active-transition' | 'permission-settling-grace' | undefined {
  if (context === undefined) return undefined
  const plugin = context.snapshot?.plugins.find(candidate => candidate.id === owner)
  const managementPlugin = context.managementSnapshot?.plugins.find(candidate => candidate.id === owner)
  const localDev = context.snapshot?.localDevelopment?.find(candidate => candidate.pluginId === owner)
    ?? plugin?.development
  if (localDev?.state === 'failed') return undefined
  if (plugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(plugin.status)) return undefined
  if (managementPlugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(managementPlugin.status)) return undefined
  if (isOwnerTransitioning(owner, context.snapshot, context.managementSnapshot)) {
    return context.allowTransitionWait === false ? undefined : 'active-transition'
  }
  const isLocalDev = localDev?.origin === 'local-dev' || plugin?.developmentReloadAvailable === true
  const hasTransientDevPermissionSignal = context.recentlyTransitioned === true
    || context.standaloneDevProbePending === true
    || ((context.developmentReloadSessionActive === true || isLocalDev) && context.previouslyAuthorized === true)
  if (!hasTransientDevPermissionSignal) return undefined
  const allowPermissionGrace = context.allowPermissionGrace ?? context.allowSettlingGrace
  return allowPermissionGrace === true ? 'permission-settling-grace' : undefined
}

export function reconcileManagerContentRoute(
  route: ManagerRoute,
  items: ManagerSnapshot['settingsNavigationItems'],
  context?: ManagerContentRouteReconcileContext,
): ManagerRoute | undefined {
  if (route.kind !== 'manager-content' || route.sourceKey !== undefined) return undefined
  const item = items?.find(candidate => candidate.id === route.id)
  if (item === undefined) {
    return classifyTransientLocalDevelopmentContentGap(route.id, context) === undefined
      ? { kind: 'primary', page: 'plugins' }
      : undefined
  }
  if (item.permissionReview === undefined) return undefined
  if (classifyTransientPermissionReviewHold(context, item.owner) !== undefined) {
    return undefined
  }
  return {
    kind: 'permission',
    pluginId: item.owner,
    capability: item.permissionReview.capability,
    fingerprint: item.permissionReview.fingerprint,
  }
}

function Content(
  {
    model,
    marketplace,
    snapshot,
    route,
    notificationCenter,
    pluginManagement,
    pluginManagementSnapshot,
    pluginManagementError,
    onModelServicesSecondaryPageChange,
    headerActionsSeat,
    standaloneFilters,
  }: {
    readonly model: ManagerModel
    readonly marketplace: MarketplaceModel
    readonly snapshot: ManagerSnapshot
    readonly route: ReturnType<typeof useManagerRouter>
    readonly notificationCenter: NotificationCenter | undefined
    readonly pluginManagement: ManagerPluginManagementBinding | undefined
    readonly pluginManagementSnapshot: import('../../management/contracts.js').PluginManagementSnapshot | undefined
    readonly pluginManagementError: string | undefined
    readonly headerActionsSeat?: HTMLElement | null | undefined
    readonly onModelServicesSecondaryPageChange: (page: ModelServicesSecondaryPage | undefined) => void
    readonly standaloneFilters?: {
      readonly value: StandaloneMarketplaceFilters
      readonly onChange: (filters: StandaloneMarketplaceFilters) => void
    } | undefined
  },
) {
  const {
    AboutPage,
    AccountsPage,
    AcknowledgementsPage,
    AppearancePage,
    ChatExecutionPage,
    ExtensionPointDetailPage,
    ExtensionPointsPage,
    MarketplacePage,
    MarketplacePluginPage,
    MarketplaceSourceEditPage,
    MarketplaceSourcesPage,
    ModelConnectionCreatePage,
    ModelServicesPage,
    NavigationDetailPage,
    NotificationRulesPage,
    PermissionDetailPage,
    PluginBundleDetailPage,
    PluginDetailPage,
    PluginsPage,
    RoutesPage,
  } = MANAGER_LAZY_PAGES
  const current = route.route
  if (current.kind === 'guest-share') {
    return <GuestShareLoadingSkeleton locale={snapshot.localization.locale} />
  }
  if (
    current.kind === 'unavailable' || (current.kind === 'manager-content' && current.sourceKey !== undefined
      && !managerAddress(current, snapshot))
  ) {
    return (
      <div className="cxr-notice" role="status" data-manager-route-unavailable="true">
        {managerCopy(snapshot.localization.locale, 'manager.route.unavailable')}
      </div>
    )
  }
  if (current.kind === 'manager-content') {
    const item = snapshot.settingsNavigationItems?.find(candidate => candidate.id === current.id)
    if (item?.permissionReview !== undefined) {
      return (
        <div className="cxr-notice" role="status" data-manager-permission-review-redirect="true">
          {managerCopy(snapshot.localization.locale, 'permission.review')}
        </div>
      )
    }
    if (item === undefined) {
      return (
        <div className="cxr-notice" role="status" data-manager-content-restoring="true">
          {managerCopy(snapshot.localization.locale, 'manager.content.loading')}
        </div>
      )
    }
    if (canKeepManagerContentWarm(current, snapshot)) return null
    return (
      <ManagerContentPage
        model={model}
        router={route}
        locale={snapshot.localization.locale}
        headerActionsSeat={headerActionsSeat}
      />
    )
  }
  if (current.kind === 'notification-rules' && notificationCenter === undefined) {
    return (
      <div className="cxr-empty">
        {productLocale(snapshot.localization.locale) === 'zh-CN' ? '通知不可用' : 'Notifications unavailable'}
      </div>
    )
  }
  const suspenseKey = current.kind === 'primary' ? `primary:${current.page}` : current.kind
  return (
    <ManagerPageSuspense key={suspenseKey}>
      {current.kind === 'plugin'
        ? <PluginDetailPage model={model} snapshot={snapshot} router={route} />
        : current.kind === 'plugin-bundle'
        ? <PluginBundleDetailPage model={model} snapshot={snapshot} router={route} />
        : current.kind === 'permission'
        ? <PermissionDetailPage model={model} snapshot={snapshot} router={route} />
        : current.kind === 'extension-point'
        ? <ExtensionPointDetailPage model={model} snapshot={snapshot} router={route} />
        : current.kind === 'route' || current.kind === 'page'
        ? <NavigationDetailPage snapshot={snapshot} router={route} />
        : current.kind === 'marketplace-plugin'
        ? (
          <MarketplacePluginPage
            manager={model}
            marketplace={marketplace}
            snapshot={snapshot}
            router={route}
            pluginManagement={pluginManagement}
            pluginManagementSnapshot={pluginManagementSnapshot}
          />
        )
        : current.kind === 'marketplace-source-edit'
        ? (
          <MarketplaceSourceEditPage
            locale={snapshot.localization.locale}
            currentUrl={current.url}
            pluginManagement={pluginManagement}
            managementSnapshot={pluginManagementSnapshot}
            close={route.back}
          />
        )
        : current.kind === 'marketplace-sources'
        ? (
          <MarketplaceSourcesPage
            marketplace={marketplace}
            locale={snapshot.localization.locale}
            pluginManagement={pluginManagement}
            managementSnapshot={pluginManagementSnapshot}
            managementError={pluginManagementError}
            onEdit={source =>
              route.navigate({ kind: 'marketplace-source-edit', ...(source ? { url: source.url } : {}) })}
          />
        )
        : current.kind === 'model-connection-create'
        ? (
          <ModelConnectionCreatePage
            registry={model.modelProviders}
            locale={snapshot.localization.locale}
            close={route.back}
            responsesOnly={snapshot.platform.hostId === 'codex-desktop'}
          />
        )
        : current.kind === 'about-acknowledgements'
        ? <AcknowledgementsPage locale={snapshot.localization.locale} />
        : current.kind === 'notification-rules'
        ? <NotificationRulesPage center={notificationCenter!} locale={snapshot.localization.locale} />
        : current.kind === 'chat-execution'
        ? (
          <ChatExecutionPage
            model={model}
            locale={snapshot.localization.locale}
            {...(notificationCenter === undefined ? {} : { notifications: notificationCenter })}
          />
        )
        : current.kind === 'accounts'
        ? (
          <AccountsPage
            locale={snapshot.localization.locale}
            {...(notificationCenter === undefined ? {} : { notifications: notificationCenter })}
          />
        )
        : current.kind === 'appearance'
        ? <AppearancePage snapshot={snapshot} />
        : current.page === 'plugins' || current.page === 'plugin-bundles'
        ? <PluginsPage model={model} snapshot={snapshot} router={route} />
        : current.page === 'marketplace'
        ? (
          <MarketplacePage
            marketplace={marketplace}
            manager={model}
            snapshot={snapshot}
            router={route}
            pluginManagement={pluginManagement}
            pluginManagementSnapshot={pluginManagementSnapshot}
            standaloneFilters={standaloneFilters}
          />
        )
        : current.page === 'model-services'
        ? (
          <ModelServicesPage
            registry={model.modelProviders}
            locale={snapshot.localization.locale}
            onCreate={() => route.navigate({ kind: 'model-connection-create' })}
            onOpenExecution={() => route.navigate({ kind: 'chat-execution' })}
            onSecondaryPageChange={onModelServicesSecondaryPageChange}
          />
        )
        : current.page === 'extension-points'
        ? <ExtensionPointsPage snapshot={snapshot} router={route} />
        : current.page === 'routes'
        ? <RoutesPage snapshot={snapshot} router={route} />
        : <AboutPage model={model} snapshot={snapshot} router={route} />}
    </ManagerPageSuspense>
  )
}

export interface ManagerAppProps {
  readonly model: ManagerModel
  readonly marketplace: MarketplaceModel
  readonly triggerSeat: HTMLElement
  readonly navigationSeat?: HTMLElement
  readonly titlebarSeat?: HTMLElement
  readonly navigationController?: HostManagerNavigationController
  readonly pluginManagement?: ManagerPluginManagementBinding
  readonly activatePane?: () => boolean
  readonly allowModalFallback?: () => boolean
  readonly deactivatePane?: () => void
  readonly registerPaneLoss?: (handler: () => void) => void
  readonly nativeRouteHistory?: NativeRouteSource
  /** Host-owned presentation; workspace keeps its mounted route and draft while native navigation is active. */
  readonly presentationMode?: 'overlay' | 'workspace' | 'standalone'
  readonly setWorkspaceVisible?: (visible: boolean) => void
}

function PlaygroundManagerTrigger({ seat, open, onToggle, locale }: {
  readonly seat: HTMLElement
  readonly open: boolean
  readonly onToggle: () => void
  readonly locale: string
}) {
  const control = useRef<SidebarItemControl | undefined>(undefined)
  const toggle = useRef(onToggle)
  toggle.current = onToggle
  useLayoutEffect(() => {
    const item = createSidebarItem(seat.ownerDocument, {
      id: 'host.manager',
      label: 'CordisX',
      secondary: 'UI Playground',
      iconElement: createBrandMarkElement(seat.ownerDocument, 'cxsi-brand-mark'),
      selected: open,
      onActivate: () => toggle.current(),
    })
    item.primary.dataset.cordisxManagerTrigger = 'true'
    item.primary.setAttribute('aria-label', managerCopy(locale, 'manager.trigger.manage'))
    item.primary.setAttribute('aria-haspopup', 'dialog')
    item.primary.setAttribute('aria-expanded', String(open))
    control.current = item
    seat.replaceChildren(item.element)
    return () => {
      item.element.remove()
      control.current = undefined
    }
  }, [locale, seat])
  useLayoutEffect(() => {
    const item = control.current
    if (item === undefined) return
    item.setSelected(open)
    item.primary.setAttribute('aria-expanded', String(open))
  }, [open])
  return null
}

export function ManagerApp(
  {
    model,
    marketplace,
    triggerSeat,
    navigationSeat,
    titlebarSeat,
    navigationController,
    pluginManagement,
    activatePane,
    allowModalFallback,
    deactivatePane,
    registerPaneLoss,
    nativeRouteHistory,
    presentationMode = 'overlay',
    setWorkspaceVisible,
  }: ManagerAppProps,
) {
  const standaloneMode = presentationMode === 'standalone'
  const snapshot = useManagerSnapshot(model)
  const management = usePluginManagementSnapshot(
    pluginManagement,
    standaloneMode ? snapshot.pluginLifecycle?.revision : undefined,
  )
  const hasAgentPolicySessions = (management.snapshot?.ownerAgentPolicySessions?.length ?? 0) > 0
  useOwnerAgentPolicyRefresh(model, pluginManagement, standaloneMode && hasAgentPolicySessions)
  const notificationCenter = notificationCenterForDocument(triggerSeat.ownerDocument)
  const unavailableFeedback = useMemo(() =>
    notificationCenter?.bind({
      key: 'host/manager-seat',
      pluginId: 'cordisx',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    }), [notificationCenter])
  useEffect(() => () => unavailableFeedback?.dispose(), [unavailableFeedback])
  const playgroundStorage = useMemo(
    () =>
      standaloneMode || triggerSeat.ownerDocument.querySelector('[data-cordisx-playground-manager-trigger]') === null
        ? undefined
        : triggerSeat.ownerDocument.defaultView?.sessionStorage,
    [standaloneMode, triggerSeat],
  )
  const standaloneStorage = useMemo(() => {
    if (!standaloneMode) return undefined
    try {
      return triggerSeat.ownerDocument.defaultView?.sessionStorage
    } catch {
      return undefined
    }
  }, [standaloneMode, triggerSeat])
  const router = useManagerRouter(
    playgroundStorage,
    standaloneStorage,
    standaloneMode ? triggerSeat.ownerDocument.defaultView ?? undefined : undefined,
    snapshot,
  )
  const { guestReadOnly } = useGuestReadOnlySession(triggerSeat.ownerDocument.defaultView, snapshot, router)
  const { preferences: uiPreferences } = useManagerUiPreferences(triggerSeat.ownerDocument.defaultView)
  useLayoutEffect(() => {
    if (!standaloneMode) return
    applyManagerThemePreference(triggerSeat.ownerDocument, uiPreferences.theme)
  }, [standaloneMode, triggerSeat, uiPreferences.theme])
  const workspaceMode = presentationMode === 'workspace' && playgroundStorage === undefined
    && activatePane !== undefined
  const [open, setOpen] = useState(() =>
    standaloneMode || playgroundStorage?.getItem('cordisx.playground.manager.open.v1') === 'true'
  )
  const [workspaceVisited, setWorkspaceVisited] = useState(false)
  const [surface, setSurface] = useState<'pane' | 'modal'>('modal')
  const [seatUnavailable, setSeatUnavailable] = useState(false)
  const [headerActionsSeat, setHeaderActionsSeat] = useState<HTMLElement | null>(null)
  const [modelServicesSecondaryPage, setModelServicesSecondaryPage] = useState<ModelServicesSecondaryPage>()
  const managerMain = useRef<HTMLElement>(null)
  const unifiedNav = useUnifiedNavigationState({
    triggerSeat,
    snapshot,
    route: router.route,
    surface,
    standaloneMode,
    managerMain,
    titlebarSeat,
    navigationSeat,
  })
  const restoreTriggerFocus = useRef(true)
  const showSeatUnavailable = () => {
    deactivatePane?.()
    setOpen(false)
    setSeatUnavailable(true)
    unavailableFeedback?.api.show({
      kind: 'manager.seat-unavailable',
      type: 'warning',
      message: productLocale(snapshot.localization.locale) === 'zh-CN'
        ? '当前页面暂时无法打开 CordisX'
        : 'CordisX is unavailable on this page',
    })
  }
  const workspaceActivation = useWorkspacePaneActivation({
    document: triggerSeat.ownerDocument,
    ...(nativeRouteHistory === undefined ? {} : { route: nativeRouteHistory }),
    ...(activatePane === undefined ? {} : { activatePane }),
    ...(titlebarSeat === undefined ? {} : { titlebarSeat }),
    onOpened: () => {
      setSeatUnavailable(false)
      setSurface('pane')
      setWorkspaceVisited(true)
      setOpen(true)
    },
    onUnavailable: showSeatUnavailable,
  })
  const openManager = () => {
    restoreTriggerFocus.current = true
    if (playgroundStorage !== undefined || activatePane === undefined) {
      setSurface('modal')
      setOpen(true)
      return
    }
    if (workspaceMode) {
      workspaceActivation.open()
      return
    }
    if (
      (nativeRouteHistory === undefined || nativeRouteIdentity(nativeRouteHistory.snapshot()) !== undefined)
      && activatePane() && titlebarSeat !== undefined
    ) {
      setSeatUnavailable(false)
      setSurface('pane')
      if (workspaceMode) setWorkspaceVisited(true)
      setOpen(true)
    } else if (allowModalFallback?.()) {
      deactivatePane?.()
      setSeatUnavailable(false)
      setSurface('modal')
      setOpen(true)
    } else {
      showSeatUnavailable()
    }
  }
  const closeManager = (restoreFocus = true) => {
    if (standaloneMode) return
    workspaceActivation.cancel()
    restoreTriggerFocus.current = restoreFocus
    setOpen(false)
  }
  const installer = useMarketplaceInstaller(model, snapshot, {
    failed: productLocale(snapshot.localization.locale) === 'zh-CN' ? '插件安装失败' : 'Plugin installation failed',
    succeeded: productLocale(snapshot.localization.locale) === 'zh-CN'
      ? '插件安装完成'
      : 'Plugin installation complete',
  }, {
    document: triggerSeat.ownerDocument,
    feedbackActive: open,
    ...(standaloneMode && pluginManagement
      ? { standalone: { binding: pluginManagement, snapshot: management.snapshot } }
      : {}),
  })
  const previousOpen = useRef(open)
  useEffect(() => {
    if (router.route.kind !== 'primary' || router.route.page !== 'model-services') {
      setModelServicesSecondaryPage(undefined)
    }
  }, [router.route])
  useLayoutEffect(() =>
    navigationController?.bind(request => {
      if ('contributionId' in request) {
        router.openDetail(
          { kind: 'manager-content', id: request.contributionId, reference: request.root },
          { kind: 'manager-content', id: request.contributionId, reference: request.target },
        )
      } else {
        router.navigate(request)
      }
      openManager()
    }), [navigationController, router.navigate, router.openDetail])
  useLayoutEffect(() =>
    navigationController?.bindReturnPort({
      capture: () => open ? router.capture() : [],
      restore: captured => {
        router.restore(captured)
        openManager()
      },
    }), [navigationController, open, router.capture, router.restore])
  useLayoutEffect(() =>
    notificationCenter?.bindManager(() => {
      router.navigate({ kind: 'notification-rules' })
      openManager()
    }), [notificationCenter, router.navigate])
  useLayoutEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (!standaloneMode && !workspaceMode && event.key === 'Escape' && !event.defaultPrevented) closeManager()
    }
    const disposeRouteObserver = surface === 'pane' && !workspaceMode && nativeRouteHistory !== undefined
      ? observeNativeRouteTransition(nativeRouteHistory, () => flushSync(() => closeManager(false)))
      : () => {}
    const disposeRailObserver = surface === 'pane' && !workspaceMode
      ? observeNativeRailActivation(triggerSeat.ownerDocument, () => flushSync(() => closeManager(false)))
      : () => {}
    window.addEventListener('keydown', onKey)
    queueMicrotask(() => managerMain.current?.focus({ preventScroll: true }))
    return () => {
      window.removeEventListener('keydown', onKey)
      disposeRouteObserver()
      disposeRailObserver()
    }
  }, [nativeRouteHistory, open, standaloneMode, surface, triggerSeat, workspaceMode])
  useLayoutEffect(() => {
    if (!workspaceMode) return
    return observeNativeRailActivation(triggerSeat.ownerDocument, () => {
      if (workspaceActivation.pending() || open) flushSync(() => closeManager(false))
    })
  }, [open, triggerSeat, workspaceMode])
  useLayoutEffect(() => {
    if (!open) deactivatePane?.()
  }, [deactivatePane, open])
  useLayoutEffect(() => {
    if (workspaceMode) setWorkspaceVisible?.(open)
  }, [open, setWorkspaceVisible, workspaceMode])
  useLayoutEffect(() => {
    registerPaneLoss?.(() => flushSync(() => closeManager(false)))
    return () => registerPaneLoss?.(() => {})
  }, [registerPaneLoss])
  useEffect(() => {
    playgroundStorage?.setItem('cordisx.playground.manager.open.v1', String(open))
  }, [open, playgroundStorage])
  useEffect(() => {
    if (previousOpen.current && !open) {
      if (restoreTriggerFocus.current) {
        triggerSeat.querySelector<HTMLElement>('[data-cordisx-manager-trigger]')?.focus({ preventScroll: true })
      }
    }
    previousOpen.current = open
  }, [open, triggerSeat])
  const knownContentOwners = useRef(new Map<string, string>())
  const knownAuthorizedContent = useRef(
    (() => {
      const initial = new Set<string>()
      try {
        const storedId = standaloneStorage?.getItem(STANDALONE_DEV_AUTHORIZED_CONTENT_KEY)
        if (typeof storedId === 'string' && storedId.length > 0) initial.add(storedId)
      } catch { /* ignore unavailable sessionStorage */ }
      return initial
    })(),
  )
  const transitioningOwners = useRef(new Set<string>())
  const [settlingGraceExpired, setSettlingGraceExpired] = useState(false)
  const [permissionGraceExpired, setPermissionGraceExpired] = useState(false)
  const [transitionWaitExpired, setTransitionWaitExpired] = useState(false)
  const [standaloneDevReloadMarker, setStandaloneDevReloadMarker] = useState<string | undefined>(() =>
    triggerSeat.ownerDocument.documentElement.dataset.cordisxStandaloneDevReload
  )
  useEffect(() => {
    const readMarker = () => {
      setStandaloneDevReloadMarker(triggerSeat.ownerDocument.documentElement.dataset.cordisxStandaloneDevReload)
    }
    readMarker()
    const view = triggerSeat.ownerDocument.defaultView
    if (view === null) return
    view.addEventListener('cordisx:standalone-dev-reload-changed', readMarker)
    return () => view.removeEventListener('cordisx:standalone-dev-reload-changed', readMarker)
  }, [triggerSeat])
  const contentRouteId = router.route.kind === 'manager-content' ? router.route.id : undefined
  const currentContentItem = contentRouteId === undefined
    ? undefined
    : snapshot.settingsNavigationItems?.find(candidate => candidate.id === contentRouteId)
  if (contentRouteId !== undefined && currentContentItem !== undefined) {
    knownContentOwners.current.set(contentRouteId, currentContentItem.owner)
    transitioningOwners.current.delete(currentContentItem.owner)
    if (currentContentItem.permissionReview === undefined) {
      knownAuthorizedContent.current.add(contentRouteId)
    }
  }
  useEffect(() => {
    if (!standaloneMode) return
    try {
      if (contentRouteId === undefined) {
        standaloneStorage?.removeItem(STANDALONE_DEV_AUTHORIZED_CONTENT_KEY)
        return
      }
      if (
        currentContentItem !== undefined
        && currentContentItem.permissionReview === undefined
        && standaloneDevReloadMarker === 'true'
      ) {
        standaloneStorage?.setItem(STANDALONE_DEV_AUTHORIZED_CONTENT_KEY, contentRouteId)
      }
    } catch { /* ignore unavailable sessionStorage */ }
  }, [contentRouteId, currentContentItem, standaloneDevReloadMarker, standaloneMode, standaloneStorage])
  const contentOwner = contentRouteId === undefined
    ? undefined
    : resolveManagerContentOwner(contentRouteId, {
      snapshot,
      managementSnapshot: management.snapshot,
      knownOwner: knownContentOwners.current.get(contentRouteId),
    })
  if (
    contentOwner !== undefined
    && isOwnerTransitioning(contentOwner, snapshot, management.snapshot)
  ) {
    transitioningOwners.current.add(contentOwner)
  }
  const developmentReloadSessionActive = standaloneMode && !guestReadOnly && standaloneDevReloadMarker === 'true'
  const standaloneDevProbePending = standaloneMode && !guestReadOnly && standaloneDevReloadMarker === undefined
  const recentlyTransitioned = contentOwner !== undefined && transitioningOwners.current.has(contentOwner)
  const previouslyAuthorized = contentRouteId !== undefined && knownAuthorizedContent.current.has(contentRouteId)
  const reconcileContext: ManagerContentRouteReconcileContext = {
    snapshot,
    managementSnapshot: management.snapshot,
    knownOwner: contentRouteId === undefined ? undefined : knownContentOwners.current.get(contentRouteId),
    previouslyAuthorized,
    recentlyTransitioned,
    developmentReloadSessionActive,
    standaloneDevProbePending,
    allowSettlingGrace: true,
    allowPermissionGrace: true,
    allowTransitionWait: true,
  }
  const contentGapState = contentRouteId === undefined
    ? undefined
    : currentContentItem === undefined
    ? classifyTransientLocalDevelopmentContentGap(contentRouteId, reconcileContext)
    : currentContentItem.permissionReview !== undefined
    ? classifyTransientPermissionReviewHold(reconcileContext, currentContentItem.owner)
    : undefined
  useEffect(() => {
    if (contentGapState !== 'settling-grace') {
      setSettlingGraceExpired(false)
      return
    }
    const view = triggerSeat.ownerDocument.defaultView
    const timer = view !== null
      ? view.setTimeout(() => setSettlingGraceExpired(true), LOCAL_DEV_CONTENT_SETTLE_GRACE_MS)
      : setTimeout(() => setSettlingGraceExpired(true), LOCAL_DEV_CONTENT_SETTLE_GRACE_MS)
    return () => {
      if (view !== null) view.clearTimeout(timer)
      else clearTimeout(timer)
    }
  }, [contentGapState, router.route, triggerSeat])
  useEffect(() => {
    if (contentGapState !== 'permission-settling-grace') {
      setPermissionGraceExpired(false)
      return
    }
    const view = triggerSeat.ownerDocument.defaultView
    const timer = view !== null
      ? view.setTimeout(() => setPermissionGraceExpired(true), DEV_PERMISSION_REVIEW_GRACE_MS)
      : setTimeout(() => setPermissionGraceExpired(true), DEV_PERMISSION_REVIEW_GRACE_MS)
    return () => {
      if (view !== null) view.clearTimeout(timer)
      else clearTimeout(timer)
    }
  }, [contentGapState, router.route, triggerSeat])
  useEffect(() => {
    if (contentGapState !== 'active-transition') {
      setTransitionWaitExpired(false)
      return
    }
    const view = triggerSeat.ownerDocument.defaultView
    const timer = view !== null
      ? view.setTimeout(() => setTransitionWaitExpired(true), PLUGIN_TRANSITION_WAIT_MAX_MS)
      : setTimeout(() => setTransitionWaitExpired(true), PLUGIN_TRANSITION_WAIT_MAX_MS)
    return () => {
      if (view !== null) view.clearTimeout(timer)
      else clearTimeout(timer)
    }
  }, [contentGapState, router.route, triggerSeat])
  useEffect(() => {
    if (!open) return
    const replacement = reconcileManagerContentRoute(router.route, snapshot.settingsNavigationItems, {
      snapshot,
      managementSnapshot: management.snapshot,
      knownOwner: contentRouteId === undefined ? undefined : knownContentOwners.current.get(contentRouteId),
      previouslyAuthorized,
      recentlyTransitioned,
      developmentReloadSessionActive,
      standaloneDevProbePending,
      allowSettlingGrace: !settlingGraceExpired,
      allowPermissionGrace: !permissionGraceExpired,
      allowTransitionWait: !transitionWaitExpired,
    })
    if (replacement !== undefined) router.replace(replacement)
  }, [
    contentRouteId,
    developmentReloadSessionActive,
    management.snapshot,
    open,
    permissionGraceExpired,
    previouslyAuthorized,
    recentlyTransitioned,
    router.replace,
    router.route,
    settlingGraceExpired,
    snapshot,
    standaloneDevProbePending,
    transitionWaitExpired,
  ])
  const attach = useMemo(
    () => () =>
      triggerSeat.ownerDocument.querySelector<HTMLElement>('[data-cordisx-react-manager]')
        ?? triggerSeat.ownerDocument.body,
    [triggerSeat],
  )
  const header = (
    <ManagerHeader
      router={router}
      snapshot={snapshot}
      model={model}
      modelServicesSecondaryPage={modelServicesSecondaryPage}
      surface={surface}
      standaloneMode={standaloneMode}
      workspaceMode={workspaceMode}
      setHeaderActionsSeat={setHeaderActionsSeat}
      onClose={closeManager}
      navigationCollapsed={unifiedNav.navCollapsed}
      {...(unifiedNav.expandNav === undefined ? {} : { onExpandNavigation: unifiedNav.expandNav })}
    />
  )
  return (
    <ConfigProvider globalConfig={{ attach }}>
      {standaloneMode ? null : playgroundStorage === undefined
        ? createPortal(
          <Button
            className="cxr-trigger"
            type="button"
            shape="square"
            variant="text"
            data-cordisx-manager-trigger="true"
            aria-label={managerCopy(snapshot.localization.locale, 'manager.trigger.manage')}
            aria-description={seatUnavailable
              ? productLocale(snapshot.localization.locale) === 'zh-CN'
                ? '当前页面暂时无法打开 CordisX'
                : 'CordisX is unavailable on this page'
              : undefined}
            aria-expanded={open}
            aria-current={open && surface === 'pane' ? 'page' : undefined}
            title={managerCopy(snapshot.localization.locale, 'manager.trigger.manage')}
            icon={<BrandMark className="cxr-trigger-mark" />}
            onClick={() => flushSync(() => open || workspaceActivation.pending() ? closeManager() : openManager())}
          />,
          triggerSeat,
        )
        : (
          <PlaygroundManagerTrigger
            seat={triggerSeat}
            open={open}
            locale={snapshot.localization.locale}
            onToggle={() => flushSync(() => open ? closeManager() : openManager())}
          />
        )}
      {open && surface === 'pane' && navigationSeat !== undefined
        ? createPortal(
          <aside
            className="cxr-sidebar cxr-native-navigation"
            aria-label={managerCopy(snapshot.localization.locale, 'manager.dialog')}
          >
            <StandaloneNavigation
              surface="pane"
              snapshot={snapshot}
              router={router}
              onSelect={route => router.restore([route])}
              filters={unifiedNav.filters}
              onFiltersChange={unifiedNav.setFilters}
              navigationCollapsed={unifiedNav.navCollapsed}
              {...(unifiedNav.collapseNav === undefined ? {} : { onCollapseNavigation: unifiedNav.collapseNav })}
              {...(unifiedNav.expandNav === undefined ? {} : { onExpandNavigation: unifiedNav.expandNav })}
            />
          </aside>,
          navigationSeat,
        )
        : null}
      {open && surface === 'pane' && titlebarSeat !== undefined
        ? createPortal(header, titlebarSeat)
        : null}
      {open || (workspaceMode && workspaceVisited)
        ? (
          <ManagerFrame
            standaloneMode={standaloneMode}
            standaloneApplication={guestReadOnly || standaloneRailOnly(snapshot, router.route)}
            standaloneNavigationCollapsed={guestReadOnly || unifiedNav.navCollapsed}
            workspaceMode={workspaceMode}
            open={open}
            surface={surface}
            locale={snapshot.localization.locale}
            sidebar={guestReadOnly
              ? null
              : (
                <StandaloneNavigation
                  surface={standaloneMode ? 'standalone' : 'modal'}
                  snapshot={snapshot}
                  router={router}
                  {...(standaloneMode ? { onSelect: route => router.restore([route]) } : {})}
                  filters={unifiedNav.filters}
                  onFiltersChange={unifiedNav.setFilters}
                  navigationCollapsed={unifiedNav.navCollapsed}
                  {...(unifiedNav.collapseNav === undefined ? {} : { onCollapseNavigation: unifiedNav.collapseNav })}
                  {...(unifiedNav.expandNav === undefined ? {} : { onExpandNavigation: unifiedNav.expandNav })}
                />
              )}
            header={guestReadOnly ? null : header}
            mainRef={managerMain}
            onClose={closeManager}
          >
            <div
              className="cxr-content"
              data-content-layout={router.route.kind === 'guest-share'
                  || (router.route.kind === 'manager-content'
                    && model.managerContentPresentation?.(router.route.id, router.route.reference)?.contentInset
                      === 'none')
                ? 'embedded'
                : (modelServicesSecondaryPage !== undefined
                    || router.route.kind === 'model-connection-create'
                    || router.route.kind === 'marketplace-source-edit')
                ? 'form'
                : 'document'}
            >
              <MarketplaceInstallerProvider installer={installer}>
                <StandalonePluginLifecycleContext.Provider
                  value={standaloneMode && pluginManagement
                    ? { binding: pluginManagement, snapshot: management.snapshot }
                    : undefined}
                >
                  <ManagerContentKeepAlive
                    open={open}
                    model={model}
                    snapshot={snapshot}
                    router={router}
                    headerActionsSeat={guestReadOnly ? undefined : headerActionsSeat}
                  />
                  <Content
                    model={model}
                    marketplace={marketplace}
                    snapshot={snapshot}
                    route={router}
                    notificationCenter={notificationCenter}
                    pluginManagement={pluginManagement}
                    pluginManagementSnapshot={management.snapshot}
                    pluginManagementError={management.error}
                    headerActionsSeat={guestReadOnly ? undefined : headerActionsSeat}
                    onModelServicesSecondaryPageChange={setModelServicesSecondaryPage}
                    standaloneFilters={{ value: unifiedNav.filters, onChange: unifiedNav.setFilters }}
                  />
                </StandalonePluginLifecycleContext.Provider>
              </MarketplaceInstallerProvider>
            </div>
          </ManagerFrame>
        )
        : null}
      <SessionReviewSurfaces model={model} locale={snapshot.localization.locale} document={triggerSeat.ownerDocument} />
    </ConfigProvider>
  )
}
