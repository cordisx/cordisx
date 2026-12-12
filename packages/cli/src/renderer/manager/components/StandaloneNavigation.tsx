import { useEffect, useRef, useState } from 'react'
import { BrandMark } from '../../host-ui/BrandMark.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerSettingsNavigationItemSnapshot, ManagerSnapshot } from '../../manager.js'
import { sortManagerSettingsNavigationItems } from '../../manager-settings-navigation.js'
import { managerCopy } from '../../ui-copy.js'
import { type ManagerRoute, type ManagerRouter, primaryFor } from '../model/routes.js'
import { StandaloneSettingsNavigation } from './StandaloneSettingsNavigation.js'
import type { StandaloneMarketplaceFilters } from './StandaloneUtilityNavigation.js'

/** Plugin pages own their own body, including any list alongside the detail. */
export function standaloneApplication(
  snapshot: ManagerSnapshot,
  route: ManagerRoute,
): ManagerSettingsNavigationItemSnapshot | undefined {
  const items = snapshot.settingsNavigationItems ?? []
  if (route.kind === 'manager-content') return items.find(item => item.id === route.id)
  if (route.kind === 'permission') {
    return items.find(item => item.owner === route.pluginId && item.permissionReview?.fingerprint === route.fingerprint)
  }
  return undefined
}

/** Treat application URLs as app routes immediately, even before plugin snapshots arrive. */
export function isStandaloneApplicationRoute(snapshot: ManagerSnapshot, route: ManagerRoute): boolean {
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

function rememberableSettingsRoute(route: ManagerRoute): ManagerRoute {
  if (route.kind === 'notification-rules' || route.kind === 'chat-execution' || route.kind === 'marketplace-sources') {
    return route
  }
  if (route.kind === 'marketplace-source-edit') return { kind: 'marketplace-sources' }
  const page = primaryFor(route)
  return page === 'about' ? { kind: 'primary', page: 'model-services' } : { kind: 'primary', page }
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
  const items = sortManagerSettingsNavigationItems(snapshot.settingsNavigationItems ?? [])
  const [mobileOpen, setMobileOpen] = useState(false)
  const [compact, setCompact] = useState(() =>
    typeof window !== 'undefined' && (window.matchMedia?.('(max-width: 760px)').matches ?? false)
  )
  const lastSettingsRoute = useRef<ManagerRoute>({ kind: 'primary', page: 'model-services' })
  const rail = useRef<HTMLElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const drawerTrigger = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!inSettings) return
    lastSettingsRoute.current = rememberableSettingsRoute(router.route)
  }, [inSettings, router.route])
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
      if (event.key !== 'Escape') return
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
    const review = item.permissionReview
    select(
      review
        ? { kind: 'permission', pluginId: item.owner, capability: review.capability, fingerprint: review.fingerprint }
        : { kind: 'manager-content', id: item.id, reference: item.route },
    )
  }
  const openSettings = (button: HTMLButtonElement) => {
    drawerTrigger.current = button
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
            select({ kind: 'primary', page: 'about' })
          }}
        >
          <BrandMark />
          {railExpanded ? <span className="cxr-application-label">CordisX</span> : null}
        </button>
        <div className="cxr-application-list">
          {items.map(item => (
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
        </div>
        <div className="cxr-application-utilities">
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
              filters={filters}
              onFiltersChange={onFiltersChange}
              headingClassName={surface === 'standalone' ? 'cxr-heading' : 'cxr-column-heading'}
              {...(!compact && onCollapseNavigation !== undefined ? { onCollapse: onCollapseNavigation } : {})}
              onSelect={route => {
                setMobileOpen(false)
                select(route)
              }}
            />
          </div>
        )
        : null}
    </div>
  )
}
