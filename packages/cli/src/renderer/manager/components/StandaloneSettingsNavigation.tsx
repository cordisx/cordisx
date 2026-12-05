import { useRef } from 'react'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerIconToken } from '../../icons.js'
import { managerCopy } from '../../ui-copy.js'
import { type ManagerRoute, primaryFor } from '../model/routes.js'
import { ManagerColumnHeader } from './ManagerHeader.js'
import type { StandaloneMarketplaceFilters } from './StandaloneUtilityNavigation.js'

/** Unified Settings navigation consolidating Model Services, Plugins & Store, Notifications, and Manage. */
export function StandaloneSettingsNavigation({
  locale,
  route,
  onSelect,
  onCollapse,
  collapseLabel,
}: {
  readonly locale: string
  readonly route: ManagerRoute
  readonly filters?: StandaloneMarketplaceFilters
  readonly onFiltersChange?: (filters: StandaloneMarketplaceFilters) => void
  readonly onSelect: (route: ManagerRoute) => void
  readonly onCollapse?: () => void
  readonly collapseLabel?: string
}) {
  const navigation = useRef<HTMLElement>(null)
  const zh = locale.toLowerCase().startsWith('zh')
  const copy = zh
    ? {
      title: '设置',
      modelsGroup: '模型',
      modelServices: '模型服务',
      pluginsGroup: '插件',
      pluginsManage: '插件管理',
      marketplace: '插件商店',
      notificationsGroup: '通知',
      notificationRules: '通知规则',
      manageGroup: '管理',
    }
    : {
      title: 'Settings',
      modelsGroup: 'Models',
      modelServices: 'Model services',
      pluginsGroup: 'Plugins',
      pluginsManage: 'Installed plugins',
      marketplace: 'Plugin Store',
      notificationsGroup: 'Notifications',
      notificationRules: 'Notification rules',
      manageGroup: 'Manage',
    }

  const notifications = route.kind === 'notification-rules'
  const primary = notifications || route.kind === 'manager-content' ? undefined : primaryFor(route)
  const modelsActive = primary === 'model-services'
    || route.kind === 'chat-execution'
    || route.kind === 'model-connection-create'
  const marketplaceActive = primary === 'marketplace'
    || route.kind === 'marketplace-sources'
    || route.kind === 'marketplace-source-edit'
    || route.kind === 'marketplace-plugin'
  const pluginsActive = primary === 'plugins'
    || primary === 'plugin-bundles'
    || route.kind === 'plugin'
    || route.kind === 'plugin-bundle'
    || route.kind === 'permission'

  const item = (options: {
    readonly key: string
    readonly label: string
    readonly icon: ManagerIconToken | string
    readonly surfaceToken?: string | undefined
    readonly dataTab?: string | undefined
    readonly active?: 'current' | undefined
    readonly onClick: () => void
  }) => (
    <button
      key={options.key}
      type="button"
      className="cxr-nav-destination"
      {...(options.dataTab ? { 'data-tab': options.dataTab } : {})}
      {...(options.active === 'current' ? { 'aria-current': 'page' as const } : {})}
      onClick={options.onClick}
    >
      <HostIcon
        token={options.icon}
        {...(options.surfaceToken ? { surfaceToken: options.surfaceToken } : {})}
        state={options.active === 'current' ? 'active' : 'default'}
      />
      <span>{options.label}</span>
    </button>
  )

  return (
    <nav
      ref={navigation}
      className="cxr-nav"
      aria-label={copy.title}
      onKeyDown={event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        const buttons = [
          ...(navigation.current?.querySelectorAll<HTMLButtonElement>('.cxr-nav-destination:not(:disabled)') ?? []),
        ]
        const current = buttons.indexOf(event.target as HTMLButtonElement)
        if (current < 0 || buttons.length === 0) return
        event.preventDefault()
        const index = event.key === 'Home'
          ? 0
          : event.key === 'End'
          ? buttons.length - 1
          : event.key === 'ArrowUp'
          ? (current - 1 + buttons.length) % buttons.length
          : (current + 1) % buttons.length
        buttons[index]?.focus()
      }}
    >
      <ManagerColumnHeader
        leading={<HostIcon token="settings" />}
        heading={<h1 className="cxr-nav-title">{copy.title}</h1>}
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
      <div className="cxr-standalone-settings-scroll">
        <div className="cxr-nav-group" role="group" aria-label={copy.modelsGroup}>
          <div className="cxr-nav-group-label">{copy.modelsGroup}</div>
          {item({
            key: 'model-services',
            label: copy.modelServices,
            icon: 'models-read',
            dataTab: 'model-services',
            active: modelsActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'primary', page: 'model-services' }),
          })}
        </div>

        <div className="cxr-nav-group" role="group" aria-label={copy.pluginsGroup}>
          <div className="cxr-nav-group-label">{copy.pluginsGroup}</div>
          {item({
            key: 'plugins',
            label: copy.pluginsManage,
            icon: 'plugins',
            dataTab: 'plugins',
            active: pluginsActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'primary', page: 'plugins' }),
          })}
          {item({
            key: 'marketplace',
            label: copy.marketplace,
            icon: 'marketplace',
            dataTab: 'marketplace',
            active: marketplaceActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'primary', page: 'marketplace' }),
          })}
        </div>

        <div className="cxr-nav-group" role="group" aria-label={copy.notificationsGroup}>
          <div className="cxr-nav-group-label">{copy.notificationsGroup}</div>
          {item({
            key: 'notification-rules',
            label: copy.notificationRules,
            icon: 'host:bell',
            surfaceToken: 'host:bell',
            dataTab: 'notification-rules',
            active: notifications ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'notification-rules' }),
          })}
        </div>

        <div className="cxr-nav-group" role="group" aria-label={copy.manageGroup}>
          <div className="cxr-nav-group-label">{copy.manageGroup}</div>
          {item({
            key: 'extension-points',
            label: managerCopy(locale, 'manager.nav.extension-points'),
            icon: 'outlets',
            dataTab: 'extension-points',
            active: primary === 'extension-points' ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'primary', page: 'extension-points' }),
          })}
          {item({
            key: 'routes',
            label: managerCopy(locale, 'manager.nav.routes'),
            icon: 'routes',
            dataTab: 'routes',
            active: primary === 'routes' ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'primary', page: 'routes' }),
          })}
        </div>
      </div>
    </nav>
  )
}
