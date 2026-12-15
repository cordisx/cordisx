import { useRef, useState } from 'react'
import type { ManagerSettingsNavigationItemSnapshot, ManagerSnapshot } from '../../manager.js'
import { managerCopy } from '../../ui-copy.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { BrandMark } from '../../host-ui/BrandMark.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import type { ManagerIconToken } from '../../icons.js'
import {
  CORDISX_MANAGER_SETTINGS_NAVIGATION_GROUP_CATALOG,
  type ManagerNavigationVisualGroup,
  sortManagerSettingsNavigationItems,
} from '../../manager-settings-navigation.js'
import { type ManagerPrimaryPage, type ManagerRoute, type ManagerRouter, primaryFor } from '../model/routes.js'
import { ManagerColumnHeader } from './ManagerHeader.js'

const core: readonly {
  readonly page: ManagerPrimaryPage
  readonly icon: ManagerIconToken
  readonly surfaceToken?: string
  readonly copy: Parameters<typeof managerCopy>[1]
  readonly group: ManagerNavigationVisualGroup
}[] = [
  { page: 'plugins', icon: 'plugins', copy: 'manager.nav.plugins', group: 'resources' },
  {
    page: 'model-services',
    icon: 'models-read',
    surfaceToken: 'host:model-services',
    copy: 'manager.nav.model-services',
    group: 'resources',
  },
  { page: 'marketplace', icon: 'marketplace', copy: 'manager.nav.marketplace', group: 'resources' },
  { page: 'extension-points', icon: 'outlets', copy: 'manager.nav.extension-points', group: 'development' },
  { page: 'routes', icon: 'routes', copy: 'manager.nav.routes', group: 'development' },
]

export interface NavigationProps {
  readonly snapshot: ManagerSnapshot
  readonly router: ManagerRouter
  readonly onSelect?: (route: ManagerRoute) => void
  /** A surface may expose only the destinations its backing owner supports. */
  readonly primaryPages?: readonly ManagerPrimaryPage[]
  readonly showFooter?: boolean
  /** Standalone app navigation exposes contributed destinations in its own rail. */
  readonly includeContributions?: boolean
  readonly includeAbout?: boolean
  readonly title?: string
  readonly minimal?: boolean
  readonly icon?: ManagerIconToken
  readonly onCollapse?: () => void
  readonly collapseLabel?: string
}

function contributed(
  item: ManagerSettingsNavigationItemSnapshot,
  router: ManagerRouter,
  locale: string,
  select: (route: ManagerRoute) => void,
) {
  const review = item.permissionReview
  const active = (router.route.kind === 'manager-content' && router.route.id === item.id)
    || (review !== undefined && router.route.kind === 'permission'
      && router.route.pluginId === item.owner && router.route.fingerprint === review.fingerprint)
  return (
    <button
      key={item.id}
      className="cxr-nav-destination"
      type="button"
      disabled={item.disabled}
      aria-label={item.title}
      title={review === undefined ? item.disabledReason : `${managerCopy(locale, 'permission.review')} · ${item.title}`}
      data-settings-navigation-item={item.id}
      data-permission-review={review === undefined ? undefined : 'pending'}
      {...(active ? { 'aria-current': 'page' as const } : {})}
      onClick={() => {
        if (review !== undefined) {
          select({
            kind: 'permission',
            pluginId: item.owner,
            capability: review.capability,
            fingerprint: review.fingerprint,
          })
          return
        }
        select({ kind: 'manager-content', id: item.id, reference: item.route })
      }}
    >
      <HostBrandIcon icon={item.icon} state={active ? 'active' : 'default'} />
      <span className="cxr-nav-item-copy">
        <span>{item.title}</span>
        {review === undefined ? null : <small>{managerCopy(locale, 'permission.review')}</small>}
      </span>
    </button>
  )
}

function groupLabel(locale: string, group: ManagerNavigationVisualGroup): string {
  return managerCopy(locale, `manager.nav.group.${group}`)
}

export function Navigation({
  snapshot,
  router,
  onSelect,
  primaryPages,
  showFooter = true,
  includeContributions = true,
  includeAbout = true,
  title = 'CordisX',
  minimal = false,
  icon = 'plugins',
  onCollapse,
  collapseLabel,
}: NavigationProps) {
  const navigation = useRef<HTMLElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const select = onSelect ?? router.navigate
  const locale = snapshot.localization.locale
  const contributions = includeContributions
    ? sortManagerSettingsNavigationItems(snapshot.settingsNavigationItems ?? [])
    : []
  const needle = minimal ? '' : query.trim().toLocaleLowerCase(locale)
  const matches = (label: string) => label.toLocaleLowerCase(locale).includes(needle)
  const permissionRoute = router.route.kind === 'permission' ? router.route : undefined
  const reviewingContribution = permissionRoute !== undefined
    && contributions.some(item =>
      item.owner === permissionRoute.pluginId && item.permissionReview?.fingerprint === permissionRoute.fingerprint
    )
  const primary = router.route.kind === 'manager-content' || router.route.kind === 'notification-rules'
      || reviewingContribution
    ? undefined
    : primaryFor(router.route)
  const groups = CORDISX_MANAGER_SETTINGS_NAVIGATION_GROUP_CATALOG.groups.flatMap(group => {
    const coreItems = core.filter(item =>
      item.group === group.id && (primaryPages === undefined || primaryPages.includes(item.page))
      && matches(managerCopy(locale, item.copy))
    )
    const contributedItems = contributions.filter(item =>
      (item.navigationGroup ?? 'other') === group.id && matches(item.title)
    )
    return coreItems.length === 0 && contributedItems.length === 0 ? [] : [{ group, coreItems, contributedItems }]
  })
  const minimalItems = minimal
    ? core.filter(item => primaryPages === undefined || primaryPages.includes(item.page))
    : []
  const showNotifications = showFooter && matches(locale.startsWith('zh') ? '通知规则' : 'Notification rules')
  const showAbout = showFooter && includeAbout && matches(managerCopy(locale, 'manager.nav.about'))
  const hasResults = (minimal ? minimalItems.length > 0 : groups.length > 0) || showNotifications || showAbout
  return (
    <nav
      ref={navigation}
      className="cxr-nav"
      aria-label={managerCopy(locale, 'manager.navigation')}
      onKeyDown={event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        const buttons = [
          ...(navigation.current?.querySelectorAll<HTMLButtonElement>('.cxr-nav-destination:not(:disabled)') ?? []),
        ]
        const current = buttons.indexOf(event.target as HTMLButtonElement)
        if (current < 0 || buttons.length === 0) return
        event.preventDefault()
        const next = event.key === 'Home'
          ? 0
          : event.key === 'End'
          ? buttons.length - 1
          : event.key === 'ArrowUp'
          ? (current - 1 + buttons.length) % buttons.length
          : (current + 1) % buttons.length
        buttons[next]?.focus()
      }}
    >
      {minimal
        ? (
          <>
            <ManagerColumnHeader
              leading={<HostIcon token={icon} />}
              heading={<h1 className="cxr-nav-title">{title}</h1>}
              actions={onCollapse === undefined
                ? undefined
                : (
                  <button
                    type="button"
                    className="cxr-ui-icon-action cxr-column-collapse"
                    aria-label={collapseLabel ?? managerCopy(locale, 'manager.nav.collapse')}
                    title={collapseLabel ?? managerCopy(locale, 'manager.nav.collapse')}
                    aria-expanded="true"
                    onClick={onCollapse}
                  >
                    <HostIcon token="host:sidebar-collapse" surfaceToken="host:sidebar-collapse" size={16} />
                  </button>
                )}
            />
            <div className="cxr-nav-group">
              {minimalItems.map(item => (
                <button
                  key={item.page}
                  className="cxr-nav-destination"
                  type="button"
                  data-tab={item.page}
                  aria-label={managerCopy(locale, item.copy)}
                  {...(primary === item.page ? { 'aria-current': 'page' as const } : {})}
                  onClick={() => select({ kind: 'primary', page: item.page })}
                >
                  <HostIcon
                    token={item.icon}
                    {...(item.surfaceToken === undefined ? {} : { surfaceToken: item.surfaceToken })}
                    state={primary === item.page ? 'active' : 'default'}
                  />
                  <span>{managerCopy(locale, item.copy)}</span>
                </button>
              ))}
            </div>
          </>
        )
        : (
          <>
            <div className="cxr-nav-header">
              <h1 className="cxr-nav-title">{title}</h1>
              <div className="cxr-nav-search" role="search">
                <HostIcon token="search" />
                <input
                  ref={searchInput}
                  type="text"
                  value={query}
                  aria-label={managerCopy(locale, 'manager.nav.search')}
                  placeholder={managerCopy(locale, 'manager.nav.search-placeholder')}
                  onChange={event => setQuery(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Escape' && query !== '') {
                      event.stopPropagation()
                      setQuery('')
                    } else if (event.key === 'ArrowDown') {
                      const first = navigation.current?.querySelector<HTMLButtonElement>(
                        '.cxr-nav-destination:not(:disabled)',
                      )
                      if (first !== null && first !== undefined) {
                        event.preventDefault()
                        event.stopPropagation()
                        first.focus()
                      }
                    }
                  }}
                />
                {query === '' ? null : (
                  <button
                    type="button"
                    className="cxr-nav-search-clear"
                    aria-label={managerCopy(locale, 'manager.nav.search-clear')}
                    onClick={() => {
                      setQuery('')
                      searchInput.current?.focus()
                    }}
                  >
                    <HostIcon token="close" />
                  </button>
                )}
              </div>
            </div>
            {!hasResults && (
              <p className="cxr-nav-search-empty" role="status">{managerCopy(locale, 'manager.nav.search-empty')}</p>
            )}
            {groups.map(({ group, coreItems, contributedItems }) => {
              const before = contributedItems.filter(item => item.group === 'before-settings')
              const after = contributedItems.filter(item => item.group === 'after-settings')
              const label = groupLabel(locale, group.id)
              const headingId = `cxr-navigation-group-${group.id}`
              return (
                <section
                  className="cxr-nav-group"
                  data-navigation-group={group.id}
                  role="group"
                  aria-labelledby={headingId}
                  key={group.id}
                >
                  <span id={headingId} className="cxr-nav-group-label" role="heading" aria-level={2}>{label}</span>
                  {before.map(item => contributed(item, router, locale, select))}
                  {coreItems.map(item => (
                    <button
                      key={item.page}
                      className="cxr-nav-destination"
                      type="button"
                      data-tab={item.page}
                      aria-label={managerCopy(locale, item.copy)}
                      {...(primary === item.page ? { 'aria-current': 'page' as const } : {})}
                      onClick={() => select({ kind: 'primary', page: item.page })}
                    >
                      <HostIcon
                        token={item.icon}
                        {...(item.surfaceToken === undefined ? {} : { surfaceToken: item.surfaceToken })}
                        state={primary === item.page ? 'active' : 'default'}
                      />
                      <span>{managerCopy(locale, item.copy)}</span>
                    </button>
                  ))}
                  {after.map(item => contributed(item, router, locale, select))}
                </section>
              )
            })}
            <span className="cxr-nav-spacer" />
          </>
        )}
      {showNotifications && (
        <button
          className="cxr-nav-destination"
          type="button"
          data-tab="notifications"
          aria-label={locale.startsWith('zh') ? '通知规则' : 'Notification rules'}
          {...(router.route.kind === 'notification-rules' ? { 'aria-current': 'page' as const } : {})}
          onClick={() => select({ kind: 'notification-rules' })}
        >
          <HostIcon token="host:bell" surfaceToken="host:bell" />
          <span>{locale.startsWith('zh') ? '通知规则' : 'Notification rules'}</span>
        </button>
      )}
      {showAbout && (
        <button
          className="cxr-nav-destination"
          type="button"
          data-tab="about"
          aria-label={managerCopy(locale, 'manager.nav.about')}
          {...(primary === 'about' ? { 'aria-current': 'page' as const } : {})}
          onClick={() => select({ kind: 'primary', page: 'about' })}
        >
          <BrandMark />
          <span>{managerCopy(locale, 'manager.nav.about')}</span>
        </button>
      )}
    </nav>
  )
}
