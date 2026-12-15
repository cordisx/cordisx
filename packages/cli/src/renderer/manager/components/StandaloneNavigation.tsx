import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { HostThemeProjection } from '../../host-theme.js'
import { BrandMark } from '../../host-ui/BrandMark.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerSettingsNavigationItemSnapshot, ManagerSnapshot } from '../../manager.js'
import { sortManagerSettingsNavigationItems } from '../../manager-settings-navigation.js'
import { managerCopy } from '../../ui-copy.js'
import { type ManagerRoute, type ManagerRouter, primaryFor } from '../model/routes.js'
import { filterNavigationItemsByPolicy, useManagerPermissions } from '../model/rbac-client.js'
import { projectAppRailItems, useManagerUiPreferences } from '../model/ui-preferences.js'
import { AccountMenu } from './AccountMenu.js'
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
  const page = primaryFor(route)
  return page === 'about' ? { kind: 'primary', page: 'model-services' } : { kind: 'primary', page }
}

/** Portal-rendered overflow menu for App Rail items folded into "更多" (More). */
function AppRailOverflowPopover({
  anchor,
  compact,
  surface,
  locale,
  zh,
  items,
  activeApplicationId,
  onSelectItem,
  onCustomize,
  onClose,
}: {
  readonly anchor: HTMLButtonElement
  readonly compact: boolean
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly locale: string
  readonly zh: boolean
  readonly items: readonly ManagerSettingsNavigationItemSnapshot[]
  readonly activeApplicationId?: string | undefined
  readonly onSelectItem: (item: ManagerSettingsNavigationItemSnapshot) => void
  readonly onCustomize: () => void
  readonly onClose: (restoreFocus: boolean) => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
  })

  useLayoutEffect(() => {
    const node = popoverRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [])

  useLayoutEffect(() => {
    const updatePosition = () => {
      const view = anchor.ownerDocument.defaultView
      if (!view) return
      const rect = anchor.getBoundingClientRect()
      const popover = popoverRef.current
      const popWidth = Math.max(popover?.offsetWidth || 200, 180)
      const popHeight = popover?.offsetHeight || 160
      const margin = 8
      const viewportW = view.innerWidth || 1024
      const viewportH = view.innerHeight || 768

      if (compact && surface !== 'pane') {
        const left = Math.max(
          margin,
          Math.min(rect.left + rect.width / 2 - popWidth / 2, viewportW - popWidth - margin),
        )
        const bottom = Math.max(margin, viewportH - rect.top + margin)
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          bottom: `${Math.round(bottom)}px`,
          visibility: 'visible',
        })
      } else {
        const left = Math.min(rect.right + margin, viewportW - popWidth - margin)
        const top = Math.max(margin, Math.min(rect.top, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(Math.max(margin, left))}px`,
          top: `${Math.round(top)}px`,
          visibility: 'visible',
        })
      }
    }
    updatePosition()
    const view = anchor.ownerDocument.defaultView
    view?.addEventListener('resize', updatePosition)
    return () => view?.removeEventListener('resize', updatePosition)
  }, [anchor, compact, surface, items.length])

  useEffect(() => {
    const doc = anchor.ownerDocument
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose(true)
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && !popoverRef.current?.contains(target) && !anchor.contains(target)) {
        onClose(false)
      }
    }
    doc.addEventListener('keydown', onKeyDown)
    doc.addEventListener('pointerdown', onPointerDown)
    return () => {
      doc.removeEventListener('keydown', onKeyDown)
      doc.removeEventListener('pointerdown', onPointerDown)
    }
  }, [anchor, onClose])

  return createPortal(
    <div
      ref={popoverRef}
      className="cxr-application-overflow-popover"
      role="menu"
      aria-label={zh ? '更多应用' : 'More applications'}
      data-application-overflow-popover="true"
      style={positionStyle}
    >
      <div className="cxr-application-overflow-list">
        {items.map(item => {
          const active = activeApplicationId === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="cxr-application-overflow-item"
              disabled={item.disabled}
              title={item.disabledReason ?? (item.permissionReview
                ? `${item.title} · ${managerCopy(locale, 'permission.review')}`
                : item.title)}
              data-application-id={item.id}
              data-settings-navigation-item={item.id}
              {...(active ? { 'aria-current': 'page' as const } : {})}
              onClick={() => onSelectItem(item)}
            >
              <HostBrandIcon icon={item.icon} state={active ? 'active' : 'default'} />
              <span className="cxr-application-overflow-label">{item.title}</span>
              {item.permissionReview ? <span className="cxr-application-overflow-review" aria-hidden="true" /> : null}
            </button>
          )
        })}
      </div>
      <div className="cxr-application-overflow-divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="cxr-application-overflow-item cxr-application-overflow-customize"
        data-application-overflow-customize="true"
        onClick={onCustomize}
      >
        <HostIcon token="content.palette" surfaceToken="host:palette" size={16} />
        <span className="cxr-application-overflow-label">{zh ? '自定义导航栏…' : 'Customize rail…'}</span>
      </button>
    </div>,
    anchor.ownerDocument.body,
  )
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
  const [mobileOpen, setMobileOpen] = useState(false)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [compact, setCompact] = useState(() =>
    typeof window !== 'undefined' && (window.matchMedia?.('(max-width: 760px)').matches ?? false)
  )
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readStoredSidebarWidth())
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const lastSettingsRoute = useRef<ManagerRoute>(
    policy.can('host.models.manage') ? { kind: 'primary', page: 'model-services' } : { kind: 'appearance' },
  )
  const menu = useRef<HTMLDivElement>(null)
  const drawerTrigger = useRef<HTMLButtonElement | null>(null)
  const overflowTrigger = useRef<HTMLButtonElement | null>(null)
  const { preferences } = useManagerUiPreferences(rail.current?.ownerDocument.defaultView)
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
      if (target && !menu.current?.contains(target) && !rail.current?.contains(target)) setMobileOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [compact, mobileOpen])
  const openApplication = (item: ManagerSettingsNavigationItemSnapshot) => {
    setMobileOpen(false)
    setOverflowOpen(false)
    const review = item.permissionReview
    select(
      review
        ? { kind: 'permission', pluginId: item.owner, capability: review.capability, fingerprint: review.fingerprint }
        : { kind: 'manager-content', id: item.id, reference: item.route },
    )
  }
  const openSettings = (button: HTMLButtonElement) => {
    drawerTrigger.current = button
    setOverflowOpen(false)
    if (!inSettings) {
      setMobileOpen(compact)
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
  return (
    <div
      className="cxr-standalone-navigation"
      data-navigation-surface={surface}
      data-rail-expanded={railExpanded ? 'true' : undefined}
    >
      <nav
        ref={rail}
        className={railExpanded ? 'cxr-application-rail cxr-nav' : 'cxr-application-rail'}
        aria-label={zh ? '应用' : 'Applications'}
        data-rail-orientation={compact && surface !== 'pane' ? 'horizontal' : 'vertical'}
        onKeyDown={event => {
          const horizontal = compact && surface !== 'pane'
          const previousKeys = horizontal ? ['ArrowLeft', 'ArrowUp'] : ['ArrowUp']
          const nextKeys = horizontal ? ['ArrowRight', 'ArrowDown'] : ['ArrowDown']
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
          <AccountMenu
            compact={compact}
            surface={surface}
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
      {inSettings
        ? (
          <div
            ref={menu}
            id="cordisx-standalone-settings"
            className="cxr-standalone-settings"
            data-mobile-open={mobileOpen ? 'true' : 'false'}
            hidden={!compact && navigationCollapsed ? true : undefined}
            aria-hidden={!compact && navigationCollapsed ? true : undefined}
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
