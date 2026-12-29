import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { BrandMark } from '../../host-ui/BrandMark.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerSettingsNavigationItemSnapshot, ManagerSnapshot } from '../../manager.js'
import { sortManagerSettingsNavigationItems } from '../../manager-settings-navigation.js'
import { managerCopy } from '../../ui-copy.js'
import { type ManagerRoute, type ManagerRouter, primaryFor } from '../model/routes.js'
import { filterNavigationItemsByPolicy, useManagerPermissions } from '../model/rbac-client.js'
import { type ManagerNavRailPosition, projectAppRailItems, useManagerUiPreferences } from '../model/ui-preferences.js'
import { AccountMenu } from './AccountMenu.js'
import { quotaEntryTargetPath } from './quota-format.js'
import { SubscriptionQuotaAction } from './SubscriptionQuotaAction.js'
import { PwaUpdateAction } from './PwaUpdateAction.js'
import { AppRailOverflowPopover } from './AppRailOverflowPopover.js'
import { NavRailPositionContextMenu } from './NavRailPositionContextMenu.js'
import { StandaloneSettingsNavigation } from './StandaloneSettingsNavigation.js'
import type { StandaloneMarketplaceFilters } from './StandaloneUtilityNavigation.js'

/** Plugin pages placed in the App Rail own their own body, including any list alongside the detail. */
export function standaloneApplication(
  snapshot: ManagerSnapshot,
  route: ManagerRoute,
): ManagerSettingsNavigationItemSnapshot | undefined {
  const items = (snapshot.settingsNavigationItems ?? []).filter(item => item.placement !== 'settings')
  if (route.kind === 'manager-content') return items.find(item => item.id === route.id)
  if (route.kind === 'permission') {
    return items.find(item => item.owner === route.pluginId && item.permissionReview?.fingerprint === route.fingerprint)
  }
  return undefined
}

/** Plugin pages explicitly placed inside Settings keep the Settings navigation column open. */
export function standaloneSettingsItem(
  snapshot: ManagerSnapshot,
  route: ManagerRoute,
): ManagerSettingsNavigationItemSnapshot | undefined {
  const items = (snapshot.settingsNavigationItems ?? []).filter(item => item.placement === 'settings')
  if (route.kind === 'manager-content') return items.find(item => item.id === route.id)
  if (route.kind === 'permission') {
    return items.find(item => item.owner === route.pluginId && item.permissionReview?.fingerprint === route.fingerprint)
  }
  return undefined
}

/** Treat application URLs as app routes immediately, except when resolved as a Settings-placed plugin page. */
export function isStandaloneApplicationRoute(snapshot: ManagerSnapshot, route: ManagerRoute): boolean {
  if (standaloneSettingsItem(snapshot, route) !== undefined) return false
  return route.kind === 'manager-content' || standaloneApplication(snapshot, route) !== undefined
}

export type StandaloneNavigationSection = 'settings'

/** The active page owns the remaining area when it supplies its own layout or has no settings column. */
export function standaloneRailOnly(snapshot: ManagerSnapshot, route: ManagerRoute): boolean {
  return isStandaloneApplicationRoute(snapshot, route)
    || route.kind === 'about-acknowledgements'
    || route.kind === 'primary' && route.page === 'about'
}

/** Return the standalone Host navigation section that owns a middle settings column, if any. */
export function standaloneNavigationSection(
  snapshot: ManagerSnapshot,
  route: ManagerRoute,
): StandaloneNavigationSection | undefined {
  return standaloneRailOnly(snapshot, route) ? undefined : 'settings'
}

function rememberableSettingsRoute(snapshot: ManagerSnapshot, route: ManagerRoute): ManagerRoute {
  if (
    route.kind === 'notification-rules'
    || route.kind === 'chat-execution'
    || route.kind === 'pane-observability'
    || route.kind === 'model-usage'
    || route.kind === 'model-defaults'
    || route.kind === 'marketplace-sources'
    || route.kind === 'accounts'
    || route.kind === 'roles'
    || route.kind === 'auth-providers'
    || route.kind === 'api-keys'
    || route.kind === 'web-access'
    || route.kind === 'share-links'
    || route.kind === 'appearance'
    || route.kind === 'shortcuts'
    || route.kind === 'mesh'
    || route.kind === 'mesh-topology'
  ) {
    return route
  }
  if (route.kind === 'manager-content' && standaloneSettingsItem(snapshot, route) !== undefined) {
    return route
  }
  if (route.kind === 'auth-provider' || route.kind === 'auth-global-policy') return { kind: 'auth-providers' }
  if (route.kind === 'marketplace-source-edit') return { kind: 'marketplace-sources' }
  if (route.kind === 'model-usage-pricing') return { kind: 'model-usage' }
  if (route.kind === 'mesh-node' || route.kind === 'mesh-add') {
    return route.from === 'mesh-topology' ? { kind: 'mesh-topology' } : { kind: 'mesh' }
  }
  if (route.kind === 'mesh-discovery-settings') {
    return route.from === 'mesh' ? { kind: 'mesh' } : { kind: 'mesh-topology' }
  }
  const page = primaryFor(route)
  return page === 'about' ? { kind: 'primary', page: 'model-services' } : { kind: 'primary', page }
}

const SETTINGS_SIDEBAR_DEFAULT_WIDTH = 220
const SETTINGS_SIDEBAR_MIN_WIDTH = 180
const SETTINGS_SIDEBAR_MAX_WIDTH = 360
const SETTINGS_SIDEBAR_STORAGE_KEY = 'cordisx.manager.settings-sidebar-width.v1'

function clampSidebarWidth(value: number): number {
  if (!Number.isFinite(value)) return SETTINGS_SIDEBAR_DEFAULT_WIDTH
  return Math.max(SETTINGS_SIDEBAR_MIN_WIDTH, Math.min(SETTINGS_SIDEBAR_MAX_WIDTH, Math.round(value)))
}

function readStoredSidebarWidth(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return SETTINGS_SIDEBAR_DEFAULT_WIDTH
    const raw = window.localStorage.getItem(SETTINGS_SIDEBAR_STORAGE_KEY)
    if (!raw) return SETTINGS_SIDEBAR_DEFAULT_WIDTH
    return clampSidebarWidth(Number(raw))
  } catch {
    return SETTINGS_SIDEBAR_DEFAULT_WIDTH
  }
}

function persistSidebarWidth(width: number): void {
  try {
    window.localStorage?.setItem(SETTINGS_SIDEBAR_STORAGE_KEY, String(width))
  } catch { /* Ignore restricted storage environments. */ }
}

/** Unified navigation using Host-owned chrome, contributed app rail entries, and one bottom-left Settings entry. */
export function StandaloneNavigation({
  snapshot,
  router,
  onSelect,
  surface = 'standalone',
  filters = { officialOnly: false, certifiedOnly: false },
  onFiltersChange = () => {},
  navigationCollapsed = false,
  onCollapseNavigation,
  onExpandNavigation,
  mobileNavOpen,
  onMobileNavOpenChange,
  mobileNavTriggerRef,
}: {
  readonly snapshot: ManagerSnapshot
  readonly router: ManagerRouter
  readonly onSelect?: (route: ManagerRoute) => void
  readonly surface?: 'standalone' | 'pane' | 'modal'
  readonly filters?: StandaloneMarketplaceFilters
  readonly onFiltersChange?: (filters: StandaloneMarketplaceFilters) => void
  readonly navigationCollapsed?: boolean
  readonly onCollapseNavigation?: () => void
  readonly onExpandNavigation?: () => void
  readonly mobileNavOpen?: boolean
  readonly onMobileNavOpenChange?: (open: boolean) => void
  readonly mobileNavTriggerRef?: RefObject<HTMLButtonElement | null>
}) {
  const locale = snapshot.localization.locale
  const zh = locale.toLowerCase().startsWith('zh')
  const select = onSelect ?? router.navigate
  const application = standaloneApplication(snapshot, router.route)
  const applicationRoute = isStandaloneApplicationRoute(snapshot, router.route)
  const about = !applicationRoute && (
    router.route.kind === 'about-acknowledgements'
    || (router.route.kind === 'primary' && router.route.page === 'about')
  )
  const inSettings = !applicationRoute && !about
  const rail = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(rail.current?.ownerDocument.defaultView)
  const allItems = filterNavigationItemsByPolicy(
    sortManagerSettingsNavigationItems(snapshot.settingsNavigationItems ?? []),
    policy,
  )
  const settingsItems = allItems.filter(item => item.placement === 'settings')
  const [uncontrolledMobileOpen, setUncontrolledMobileOpen] = useState(false)
  const mobileOpen = mobileNavOpen ?? uncontrolledMobileOpen
  const mobileOpenRef = useRef(mobileOpen)
  mobileOpenRef.current = mobileOpen
  const internalDrawerTrigger = useRef<HTMLButtonElement | null>(null)
  const drawerTrigger = mobileNavTriggerRef ?? internalDrawerTrigger
  const setMobileOpen = useCallback((next: boolean | ((open: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(mobileOpenRef.current) : next
    mobileOpenRef.current = resolved
    if (mobileNavOpen === undefined) setUncontrolledMobileOpen(resolved)
    onMobileNavOpenChange?.(resolved)
  }, [mobileNavOpen, onMobileNavOpenChange])
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [positionMenuPoint, setPositionMenuPoint] = useState<{ readonly x: number; readonly y: number } | null>(null)
  const [compact, setCompact] = useState(() =>
    typeof window !== 'undefined' && (window.matchMedia?.('(max-width: 760px)').matches ?? false)
  )
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readStoredSidebarWidth())
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const lastSettingsRoute = useRef<ManagerRoute>(
    policy.can('host.models.manage') ? { kind: 'primary', page: 'model-services' } : { kind: 'appearance' },
  )
  const lastApplicationRoutes = useRef<Map<string, ManagerRoute>>(new Map())
  const menu = useRef<HTMLDivElement>(null)
  const overflowTrigger = useRef<HTMLButtonElement | null>(null)
  const { preferences, layeredMeta, updatePreferences } = useManagerUiPreferences(
    rail.current?.ownerDocument.defaultView,
  )
  const navPosition: ManagerNavRailPosition = surface === 'pane' ? 'left' : preferences.appRailPosition
  const horizontalRail = surface !== 'pane' && (compact || navPosition === 'top' || navPosition === 'bottom')
  const { pinned, folded } = projectAppRailItems(allItems, preferences)
  const activeInFolded = application !== undefined && folded.some(item => item.id === application.id)

  useLayoutEffect(() => {
    const dialog = (menu.current ?? rail.current)?.closest<HTMLElement>('.cxr-dialog')
    if (dialog) dialog.style.setProperty('--cx-settings-sidebar-width', `${sidebarWidth}px`)
  }, [sidebarWidth, inSettings, navigationCollapsed])

  const commitSidebarWidth = (next: number) => {
    const clamped = clampSidebarWidth(next)
    setSidebarWidth(clamped)
    persistSidebarWidth(clamped)
  }

  const startSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (compact || navigationCollapsed || surface === 'pane') return
    event.preventDefault()
    const doc = event.currentTarget.ownerDocument
    const view = doc.defaultView
    if (!view) return
    const startX = event.clientX
    const startWidth = sidebarWidth
    let latestWidth = startWidth
    const dialog = (menu.current ?? rail.current)?.closest<HTMLElement>('.cxr-dialog')
    const prevCursor = doc.body.style.cursor
    const prevUserSelect = doc.body.style.userSelect
    doc.body.style.cursor = 'col-resize'
    doc.body.style.userSelect = 'none'
    setResizingSidebar(true)
    const onMove = (moveEvent: PointerEvent) => {
      latestWidth = clampSidebarWidth(startWidth + (moveEvent.clientX - startX))
      if (dialog) dialog.style.setProperty('--cx-settings-sidebar-width', `${latestWidth}px`)
      setSidebarWidth(latestWidth)
    }
    const finish = () => {
      view.removeEventListener('pointermove', onMove)
      view.removeEventListener('pointerup', finish)
      view.removeEventListener('pointercancel', finish)
      doc.body.style.cursor = prevCursor
      doc.body.style.userSelect = prevUserSelect
      setResizingSidebar(false)
      persistSidebarWidth(latestWidth)
    }
    view.addEventListener('pointermove', onMove)
    view.addEventListener('pointerup', finish)
    view.addEventListener('pointercancel', finish)
  }

  useEffect(() => {
    if (folded.length === 0 && overflowOpen) setOverflowOpen(false)
  }, [folded.length, overflowOpen])

  useEffect(() => {
    if (!inSettings) return
    lastSettingsRoute.current = rememberableSettingsRoute(snapshot, router.route)
  }, [inSettings, router.route, snapshot])
  useEffect(() => {
    if (router.route.kind !== 'manager-content') return
    if (standaloneSettingsItem(snapshot, router.route) !== undefined) return
    lastApplicationRoutes.current.set(router.route.id, router.route)
  }, [router.route, snapshot])
  useEffect(() => {
    const media = rail.current?.ownerDocument.defaultView?.matchMedia?.('(max-width: 760px)')
    if (!media) return
    const update = () => setCompact(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    if (!compact || !mobileOpen) return
    const document = rail.current?.ownerDocument
    if (!document) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      setMobileOpen(false)
      drawerTrigger.current?.focus()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || menu.current?.contains(target) || rail.current?.contains(target)) return
      if (target instanceof Element && target.closest('[data-mobile-nav-toggle="true"]') !== null) return
      setMobileOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [compact, drawerTrigger, mobileOpen, setMobileOpen])
  useEffect(() => {
    const element = menu.current as (HTMLDivElement & { inert: boolean }) | null
    if (element !== null) element.inert = (compact && !mobileOpen) || (!compact && navigationCollapsed)
  }, [compact, inSettings, mobileOpen, navigationCollapsed])
  const openApplication = (item: ManagerSettingsNavigationItemSnapshot) => {
    setMobileOpen(false)
    setOverflowOpen(false)
    const review = item.permissionReview
    if (review) {
      select({
        kind: 'permission',
        pluginId: item.owner,
        capability: review.capability,
        fingerprint: review.fingerprint,
      })
      return
    }
    const defaultRoute: ManagerRoute = { kind: 'manager-content', id: item.id, reference: item.route }
    if (router.route.kind === 'manager-content' && router.route.id === item.id) {
      lastApplicationRoutes.current.delete(item.id)
      select(defaultRoute)
      return
    }
    select(lastApplicationRoutes.current.get(item.id) ?? defaultRoute)
  }
  const openSettings = (button: HTMLButtonElement) => {
    drawerTrigger.current = button
    setOverflowOpen(false)
    if (!inSettings) {
      setMobileOpen(false)
      select(lastSettingsRoute.current)
    } else if (compact) {
      setMobileOpen(open => !open)
    } else if (navigationCollapsed) {
      onExpandNavigation?.()
    }
  }
  const settingsLabel = zh ? '设置' : 'Settings'
  const moreLabel = zh ? '更多' : 'More'
  const aboutLabel = managerCopy(locale, 'manager.nav.about')
  const railExpanded = surface === 'pane' && (!inSettings || (!compact && navigationCollapsed))
  const handleRailContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (surface === 'pane' || compact) return
    const target = event.target as HTMLElement | null
    if (!target || target.closest('button, a, [role="button"], [role="menuitem"], input, select, textarea')) return
    event.preventDefault()
    setOverflowOpen(false)
    setPositionMenuPoint({ x: event.clientX, y: event.clientY })
  }
  return (
    <div
      className="cxr-standalone-navigation"
      data-navigation-surface={surface}
      data-nav-position={navPosition}
      data-rail-expanded={railExpanded ? 'true' : undefined}
    >
      <nav
        ref={rail}
        className={railExpanded ? 'cxr-application-rail cxr-nav' : 'cxr-application-rail'}
        aria-label={zh ? '应用' : 'Applications'}
        data-nav-position={navPosition}
        data-rail-orientation={horizontalRail ? 'horizontal' : 'vertical'}
        onContextMenu={handleRailContextMenu}
        onKeyDown={event => {
          const previousKeys = horizontalRail ? ['ArrowLeft', 'ArrowUp'] : ['ArrowUp']
          const nextKeys = horizontalRail ? ['ArrowRight', 'ArrowDown'] : ['ArrowDown']
          if (![...previousKeys, ...nextKeys, 'Home', 'End'].includes(event.key)) return
          const actions = [...(rail.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
          const current = actions.indexOf(event.target as HTMLButtonElement)
          if (current < 0 || actions.length === 0) return
          event.preventDefault()
          const index = event.key === 'Home'
            ? 0
            : event.key === 'End'
            ? actions.length - 1
            : previousKeys.includes(event.key)
            ? (current - 1 + actions.length) % actions.length
            : (current + 1) % actions.length
          actions[index]?.focus()
        }}
      >
        <button
          type="button"
          className="cxr-application-action cxr-application-brand"
          data-tab="about"
          aria-label={aboutLabel}
          title={aboutLabel}
          {...(about ? { 'aria-current': 'page' as const } : {})}
          onClick={() => {
            setMobileOpen(false)
            setOverflowOpen(false)
            select({ kind: 'primary', page: 'about' })
          }}
        >
          <BrandMark />
          {railExpanded ? <span className="cxr-application-label">CordisX</span> : null}
        </button>
        <div className="cxr-application-list">
          {pinned.map(item => (
            <button
              key={item.id}
              type="button"
              className="cxr-application-action"
              aria-label={item.permissionReview
                ? `${item.title} · ${managerCopy(locale, 'permission.review')}`
                : item.title}
              aria-description={item.disabledReason}
              title={item.disabledReason ?? (item.permissionReview
                ? `${item.title} · ${managerCopy(locale, 'permission.review')}`
                : item.title)}
              disabled={item.disabled}
              data-application-id={item.id}
              data-settings-navigation-item={item.id}
              {...(application?.id === item.id ? { 'aria-current': 'page' as const } : {})}
              onClick={() => openApplication(item)}
            >
              <HostBrandIcon icon={item.icon} state={application?.id === item.id ? 'active' : 'default'} />
              {railExpanded ? <span className="cxr-application-label">{item.title}</span> : null}
              {item.permissionReview ? <span className="cxr-application-review" aria-hidden="true" /> : null}
            </button>
          ))}
          {folded.length > 0
            ? (
              <button
                ref={overflowTrigger}
                type="button"
                className="cxr-application-action cxr-application-overflow-trigger"
                data-application-overflow-trigger="true"
                data-contains-active={activeInFolded ? 'true' : undefined}
                aria-label={moreLabel}
                title={moreLabel}
                aria-haspopup="menu"
                aria-expanded={overflowOpen}
                {...(activeInFolded ? { 'aria-current': 'page' as const } : {})}
                onClick={() => {
                  setMobileOpen(false)
                  setOverflowOpen(open => !open)
                }}
              >
                <HostIcon token="more" state={activeInFolded || overflowOpen ? 'active' : 'default'} />
                {railExpanded ? <span className="cxr-application-label">{moreLabel}</span> : null}
              </button>
            )
            : null}
        </div>
        <div className="cxr-application-utilities">
          <SubscriptionQuotaAction
            compact={compact}
            surface={surface}
            navPosition={navPosition}
            zh={zh}
            railExpanded={railExpanded}
            onNavigateManage={() => {
              setMobileOpen(false)
              setOverflowOpen(false)
              select({ kind: 'primary', page: 'model-services' })
            }}
            onOpenEntry={entry => {
              setMobileOpen(false)
              setOverflowOpen(false)
              if (entry.kind === 'model-service' && entry.providerId) {
                select({ kind: 'model-service-detail', providerId: entry.providerId })
                return
              }
              select({ kind: 'primary', page: 'model-services' })
              const targetPath = entry.kind === 'runtime-subscription' ? quotaEntryTargetPath(entry) : undefined
              const view = rail.current?.ownerDocument.defaultView
                ?? (typeof window !== 'undefined' ? window : null)
              if (surface === 'standalone' && targetPath && view?.history?.replaceState) {
                view.history.replaceState(view.history.state, '', targetPath)
                const PopEvent = view.PopStateEvent ?? view.Event
                if (PopEvent) view.dispatchEvent(new PopEvent('popstate'))
              }
            }}
          />
          <PwaUpdateAction
            surface={surface}
            compact={compact}
            navPosition={navPosition}
            zh={zh}
            railExpanded={railExpanded}
            currentVersion={snapshot.version}
          />
          <AccountMenu
            compact={compact}
            surface={surface}
            navPosition={navPosition}
            zh={zh}
            railExpanded={railExpanded}
            onNavigateAccounts={() => {
              setMobileOpen(false)
              setOverflowOpen(false)
              select({ kind: 'accounts' })
            }}
          />
          <button
            type="button"
            className="cxr-application-action"
            data-standalone-settings-trigger="true"
            aria-label={settingsLabel}
            title={settingsLabel}
            aria-expanded={compact && inSettings ? mobileOpen : undefined}
            aria-controls={compact && inSettings ? 'cordisx-standalone-settings' : undefined}
            {...(inSettings ? { 'aria-current': 'page' as const } : {})}
            onClick={event => openSettings(event.currentTarget)}
          >
            <HostIcon token="settings" state={inSettings ? 'active' : 'default'} />
            {railExpanded ? <span className="cxr-application-label">{settingsLabel}</span> : null}
          </button>
        </div>
      </nav>
      {overflowOpen && folded.length > 0 && overflowTrigger.current
        ? (
          <AppRailOverflowPopover
            anchor={overflowTrigger.current}
            compact={compact}
            surface={surface}
            navPosition={navPosition}
            locale={locale}
            zh={zh}
            items={folded}
            activeApplicationId={application?.id}
            onSelectItem={openApplication}
            onCustomize={() => {
              setOverflowOpen(false)
              setMobileOpen(false)
              select({ kind: 'appearance' })
            }}
            onClose={restoreFocus => {
              setOverflowOpen(false)
              if (restoreFocus) overflowTrigger.current?.focus()
            }}
          />
        )
        : null}
      {positionMenuPoint !== null && rail.current !== null
        ? (
          <NavRailPositionContextMenu
            ownerDocument={rail.current.ownerDocument}
            point={positionMenuPoint}
            position={navPosition}
            locked={layeredMeta.locked.appRailPosition}
            zh={zh}
            onSelect={next => {
              setOverflowOpen(false)
              updatePreferences({ appRailPosition: next })
            }}
            onClose={() => setPositionMenuPoint(null)}
          />
        )
        : null}
      {inSettings
        ? (
          <div
            ref={menu}
            id="cordisx-standalone-settings"
            className="cxr-standalone-settings"
            data-mobile-open={mobileOpen ? 'true' : 'false'}
            hidden={!compact && navigationCollapsed ? true : undefined}
            aria-hidden={(compact && !mobileOpen) || (!compact && navigationCollapsed) ? true : undefined}
          >
            <StandaloneSettingsNavigation
              locale={locale}
              route={router.route}
              settingsItems={settingsItems}
              policy={policy}
              filters={filters}
              onFiltersChange={onFiltersChange}
              headingClassName={surface === 'standalone' ? 'cxr-heading' : 'cxr-column-heading'}
              {...(!compact && onCollapseNavigation !== undefined ? { onCollapse: onCollapseNavigation } : {})}
              onSelect={route => {
                setMobileOpen(false)
                select(route)
              }}
            />
            {!compact && !navigationCollapsed && surface !== 'pane'
              ? (
                <div
                  className="cxr-settings-resize-handle"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={zh
                    ? '拖动调整设置导航栏宽度，双击恢复默认'
                    : 'Resize settings sidebar; double-click to reset'}
                  aria-valuemin={SETTINGS_SIDEBAR_MIN_WIDTH}
                  aria-valuemax={SETTINGS_SIDEBAR_MAX_WIDTH}
                  aria-valuenow={sidebarWidth}
                  tabIndex={0}
                  data-settings-sidebar-resizer="true"
                  data-dragging={resizingSidebar ? 'true' : undefined}
                  onPointerDown={startSidebarResize}
                  onDoubleClick={() => commitSidebarWidth(SETTINGS_SIDEBAR_DEFAULT_WIDTH)}
                  onKeyDown={event => {
                    if (event.key === 'ArrowLeft') {
                      event.preventDefault()
                      commitSidebarWidth(sidebarWidth - 12)
                    } else if (event.key === 'ArrowRight') {
                      event.preventDefault()
                      commitSidebarWidth(sidebarWidth + 12)
                    } else if (event.key === 'Home') {
                      event.preventDefault()
                      commitSidebarWidth(SETTINGS_SIDEBAR_DEFAULT_WIDTH)
                    }
                  }}
                />
              )
              : null}
          </div>
        )
        : null}
    </div>
  )
}
