import { useRef } from 'react'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerIconToken } from '../../icons.js'
import type { ManagerSettingsNavigationItemSnapshot } from '../../manager.js'
import { managerCopy } from '../../ui-copy.js'
import { type ManagerRoute, primaryFor } from '../model/routes.js'
import { ManagerColumnHeader } from './ManagerHeader.js'
import type { StandaloneMarketplaceFilters } from './StandaloneUtilityNavigation.js'

/** Unified Settings navigation consolidating Interface, Model Services, Plugins, Notifications, Manage, and Plugin Settings. */
export function StandaloneSettingsNavigation({
  locale,
  route,
  settingsItems = [],
  onSelect,
  onCollapse,
  collapseLabel,
  headingClassName = 'cxr-heading',
}: {
  readonly locale: string
  readonly route: ManagerRoute
  readonly settingsItems?: readonly ManagerSettingsNavigationItemSnapshot[]
  readonly filters?: StandaloneMarketplaceFilters
  readonly onFiltersChange?: (filters: StandaloneMarketplaceFilters) => void
  readonly onSelect: (route: ManagerRoute) => void
  readonly onCollapse?: () => void
  readonly collapseLabel?: string
  readonly headingClassName?: 'cxr-heading' | 'cxr-column-heading'
}) {
  const navigation = useRef<HTMLElement>(null)
  const zh = locale.toLowerCase().startsWith('zh')
  const copy = zh
    ? {
      title: '设置',
      interfaceGroup: '界面',
      appearance: '界面与导航',
      modelsGroup: '模型',
      modelServices: '模型服务',
      pluginsGroup: '插件',
      plugins: '插件',
      notificationsGroup: '通知',
      notificationRules: '通知规则',
      manageGroup: '管理',
      accounts: '账号与分享',
      connectionsGroup: '连接',
      mesh: '节点集群',
      pluginSettingsGroup: '插件设置',
    }
    : {
      title: 'Settings',
      interfaceGroup: 'Interface',
      appearance: 'Interface & Navigation',
      modelsGroup: 'Models',
      modelServices: 'Model services',
      pluginsGroup: 'Plugins',
      plugins: 'Plugins',
      notificationsGroup: 'Notifications',
      notificationRules: 'Notification rules',
      manageGroup: 'Manage',
      accounts: 'Accounts & Shares',
      connectionsGroup: 'Connections',
      mesh: 'Node cluster',
      pluginSettingsGroup: 'Plugin settings',
    }

  const appearanceActive = route.kind === 'appearance'
  const notifications = route.kind === 'notification-rules'
  const accountsActive = route.kind === 'accounts'
  const modelUsageActive = route.kind === 'model-usage' || route.kind === 'model-usage-pricing'
  const meshActive = route.kind === 'mesh' || route.kind === 'mesh-node'
  const primary = appearanceActive || notifications || accountsActive || modelUsageActive || meshActive
      || route.kind === 'manager-content'
    ? undefined
    : primaryFor(route)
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
    || (route.kind === 'permission'
      && !settingsItems.some(
        entry => entry.owner === route.pluginId && entry.permissionReview?.fingerprint === route.fingerprint,
      ))

  const pluginSettingsGroups: { readonly label: string; readonly items: ManagerSettingsNavigationItemSnapshot[] }[] = []
  const groupIndexByLabel = new Map<string, number>()
  for (const entry of settingsItems) {
    const label = entry.settingsGroup?.trim() || copy.pluginSettingsGroup
    const existingIndex = groupIndexByLabel.get(label)
    if (existingIndex === undefined) {
      groupIndexByLabel.set(label, pluginSettingsGroups.length)
      pluginSettingsGroups.push({ label, items: [entry] })
    } else {
      pluginSettingsGroups[existingIndex]!.items.push(entry)
    }
  }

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
        headingClassName={headingClassName}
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
        <div className="cxr-nav-group" role="group" aria-label={copy.interfaceGroup}>
          <div className="cxr-nav-group-label">{copy.interfaceGroup}</div>
          {item({
            key: 'appearance',
            label: copy.appearance,
            icon: 'overview',
            dataTab: 'appearance',
            active: appearanceActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'appearance' }),
          })}
        </div>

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
          {item({
            key: 'model-usage',
            label: managerCopy(locale, 'manager.nav.model-usage'),
            icon: 'host:analytics',
            surfaceToken: 'host:analytics',
            dataTab: 'model-usage',
            active: modelUsageActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'model-usage' }),
          })}
        </div>

        <div className="cxr-nav-group" role="group" aria-label={copy.pluginsGroup}>
          <div className="cxr-nav-group-label">{copy.pluginsGroup}</div>
          {item({
            key: 'plugins',
            label: copy.plugins,
            icon: 'plugins',
            dataTab: 'plugins',
            active: pluginsActive || marketplaceActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'primary', page: 'plugins' }),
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

        {pluginSettingsGroups.map(group => (
          <div
            key={group.label}
            className="cxr-nav-group"
            role="group"
            aria-label={group.label}
            data-plugin-settings-group="true"
          >
            <div className="cxr-nav-group-label">{group.label}</div>
            {group.items.map(entry => {
              const active = (route.kind === 'manager-content' && route.id === entry.id)
                || (route.kind === 'permission'
                  && entry.owner === route.pluginId
                  && entry.permissionReview?.fingerprint === route.fingerprint)
              return (
                <button
                  key={entry.id}
                  type="button"
                  className="cxr-nav-destination"
                  disabled={entry.disabled}
                  title={entry.disabledReason ?? entry.title}
                  aria-description={entry.disabledReason}
                  data-settings-navigation-item={entry.id}
                  data-settings-plugin-item={entry.id}
                  {...(active ? { 'aria-current': 'page' as const } : {})}
                  onClick={() => {
                    const review = entry.permissionReview
                    onSelect(
                      review
                        ? {
                          kind: 'permission',
                          pluginId: entry.owner,
                          capability: review.capability,
                          fingerprint: review.fingerprint,
                        }
                        : { kind: 'manager-content', id: entry.id, reference: entry.route },
                    )
                  }}
                >
                  <HostBrandIcon icon={entry.icon} state={active ? 'active' : 'default'} />
                  <span>{entry.title}</span>
                </button>
              )
            })}
          </div>
        ))}

        <div className="cxr-nav-group" role="group" aria-label={copy.manageGroup}>
          <div className="cxr-nav-group-label">{copy.manageGroup}</div>
          {item({
            key: 'accounts',
            label: copy.accounts,
            icon: 'host:people',
            surfaceToken: 'host:people',
            dataTab: 'accounts',
            active: accountsActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'accounts' }),
          })}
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

        <div
          className="cxr-nav-group"
          role="group"
          aria-label={copy.connectionsGroup}
          data-settings-group="connections"
        >
          <div className="cxr-nav-group-label">{copy.connectionsGroup}</div>
          {item({
            key: 'mesh',
            label: copy.mesh,
            icon: 'host:nodes',
            surfaceToken: 'host:nodes',
            dataTab: 'mesh',
            active: meshActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'mesh' }),
          })}
        </div>
      </div>
    </nav>
  )
}
