import { useRef } from 'react'
import type { CordisXManagerSettingsGroupId } from '../../../contracts.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerIconToken } from '../../icons.js'
import type { ManagerSettingsNavigationItemSnapshot } from '../../manager.js'
import { managerCopy } from '../../ui-copy.js'
import { type ManagerRoute, primaryFor } from '../model/routes.js'
import type { EvaluatedPermissionPolicy } from '../../../rbac-policy.js'
import { filterNavigationItemsByPolicy, useManagerPermissions } from '../model/rbac-client.js'
import { ManagerColumnHeader } from './ManagerHeader.js'
import type { StandaloneMarketplaceFilters } from './StandaloneUtilityNavigation.js'

const SETTINGS_GROUP_ALIASES: Readonly<Record<string, CordisXManagerSettingsGroupId>> = Object.freeze({
  interface: 'interface',
  appearance: 'interface',
  界面: 'interface',
  models: 'models',
  model: 'models',
  模型: 'models',
  sessions: 'sessions',
  session: 'sessions',
  conversations: 'sessions',
  conversation: 'sessions',
  会话: 'sessions',
  accounts: 'accounts',
  account: 'accounts',
  账号: 'accounts',
  connections: 'connections',
  connection: 'connections',
  连接: 'connections',
  devices: 'connections',
  device: 'connections',
  mesh: 'connections',
  plugins: 'plugins',
  plugin: 'plugins',
  插件: 'plugins',
  general: 'general',
  notifications: 'general',
  notification: 'general',
  management: 'general',
  manage: 'general',
  通用: 'general',
  通知: 'general',
  管理: 'general',
  'plugin-settings': 'plugin-settings',
  'plugin settings': 'plugin-settings',
  插件设置: 'plugin-settings',
})

/** Resolve a plugin's settingsGroup string/label into a canonical Host Settings group ID. */
export function resolveBuiltinSettingsGroupId(raw: string | undefined): CordisXManagerSettingsGroupId {
  const normalized = raw?.trim().toLowerCase()
  if (!normalized) return 'plugin-settings'
  return SETTINGS_GROUP_ALIASES[normalized] ?? 'plugin-settings'
}

/** Unified Settings navigation: Interface, Models, Sessions, Accounts, Plugins, General, and fallback Plugin Settings. */
export function StandaloneSettingsNavigation({
  locale,
  route,
  settingsItems = [],
  policy: explicitPolicy,
  onSelect,
  onCollapse,
  collapseLabel,
  headingClassName = 'cxr-heading',
}: {
  readonly locale: string
  readonly route: ManagerRoute
  readonly settingsItems?: readonly ManagerSettingsNavigationItemSnapshot[]
  readonly policy?: EvaluatedPermissionPolicy
  readonly filters?: StandaloneMarketplaceFilters
  readonly onFiltersChange?: (filters: StandaloneMarketplaceFilters) => void
  readonly onSelect: (route: ManagerRoute) => void
  readonly onCollapse?: () => void
  readonly collapseLabel?: string
  readonly headingClassName?: 'cxr-heading' | 'cxr-column-heading'
}) {
  const navigation = useRef<HTMLElement>(null)
  const hookPolicy = useManagerPermissions(navigation.current?.ownerDocument.defaultView)
  const policy = explicitPolicy ?? hookPolicy
  const visibleSettingsItems = filterNavigationItemsByPolicy(settingsItems, policy)
  const canManageModels = policy.isAdmin || policy.can('host.models.manage')
  const canReadUsage = policy.isAdmin || policy.can('host.usage.read') || canManageModels
  const canManageShares = policy.isAdmin || policy.can('host.shares.manage') || policy.can('host.accounts.manage')
  const canManagePlugins = policy.isAdmin || policy.can('host.plugins.manage')
  const canViewPlugins = canManagePlugins
    || policy.hasAnyPluginConfigAccess()
    || policy.hasAnyPluginPermissionAccess()
  const canManageAccounts = policy.isAdmin || policy.can('host.accounts.manage')
<<<<<<< HEAD
  const canManageMesh = policy.isAdmin || policy.can('host.mesh.manage') || policy.can('host.settings.platform')
=======
  const canUseApiKeys = policy.roleId !== 'guest'
>>>>>>> f1c75227 (feat(auth,ui): implement Platform Admin and User Personal API Keys with unified Settings UI)
  const canManagePlatform = policy.isAdmin || policy.can('host.settings.platform') || canManageAccounts
  const canViewDiagnostics = canManagePlugins
  const zh = locale.toLowerCase().startsWith('zh')
  const copy = zh
    ? {
      title: '设置',
      interfaceGroup: '界面',
      appearance: '界面与导航',
      modelsGroup: '模型',
      modelServices: '模型服务',
      sessionsGroup: '会话',
      chatExecution: '执行与审批',
      shareLinks: '链接管理',
      accountsGroup: '账号',
      accounts: '账号管理',
      roles: '角色组',
      authProviders: '登录方式',
      apiKeys: 'API 密钥',
      connectionsGroup: '连接',
      mesh: '节点与设备',
      meshTopology: '拓扑概览',
      pluginsGroup: '插件',
      pluginsInstalled: '已安装',
      pluginsStore: '商店',
      generalGroup: '通用',
      webAccess: '对外访问',
      notificationRules: '通知规则',
      pluginSettingsGroup: '插件设置',
    }
    : {
      title: 'Settings',
      interfaceGroup: 'Interface',
      appearance: 'Interface & Navigation',
      modelsGroup: 'Models',
      modelServices: 'Model services',
      sessionsGroup: 'Sessions',
      chatExecution: 'Execution & approvals',
      shareLinks: 'Share links',
      accountsGroup: 'Accounts',
      accounts: 'Accounts',
      roles: 'Role groups',
      authProviders: 'Sign-in methods',
      apiKeys: 'API keys',
      connectionsGroup: 'Connections',
      mesh: 'Nodes & devices',
      meshTopology: 'Topology overview',
      pluginsGroup: 'Plugins',
      pluginsInstalled: 'Installed',
      pluginsStore: 'Store',
      generalGroup: 'General',
      webAccess: 'External access',
      notificationRules: 'Notification rules',
      pluginSettingsGroup: 'Plugin settings',
    }

  const appearanceActive = route.kind === 'appearance'
  const chatExecutionActive = route.kind === 'chat-execution'
  const shareLinksActive = route.kind === 'share-links'
  const accountsActive = route.kind === 'accounts' || route.kind === 'account-detail'
  const rolesActive = route.kind === 'roles' || route.kind === 'role-detail'
  const modelUsageActive = route.kind === 'model-usage' || route.kind === 'model-usage-pricing'
  const meshTopologyActive = route.kind === 'mesh-topology'
    || (route.kind === 'mesh-node' && route.from === 'mesh-topology')
  const meshActive = route.kind === 'mesh' || (route.kind === 'mesh-node' && route.from !== 'mesh-topology')
  const authProvidersActive = route.kind === 'auth-providers'
    || route.kind === 'auth-provider'
    || route.kind === 'auth-global-policy'
  const apiKeysActive = route.kind === 'api-keys' || route.kind === 'api-key-detail'
  const webAccessActive = route.kind === 'web-access'
  const notificationsActive = route.kind === 'notification-rules'
  const primary = appearanceActive || modelUsageActive || meshActive || meshTopologyActive || chatExecutionActive
      || shareLinksActive || accountsActive || rolesActive || authProvidersActive || apiKeysActive || webAccessActive
      || notificationsActive
      || route.kind === 'manager-content'
    ? undefined
    : primaryFor(route)
  const modelsActive = primary === 'model-services'
    || route.kind === 'model-defaults'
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

  const pluginItemsByGroup: Record<CordisXManagerSettingsGroupId, ManagerSettingsNavigationItemSnapshot[]> = {
    interface: [],
    models: [],
    sessions: [],
    accounts: [],
    connections: [],
    plugins: [],
    general: [],
    'plugin-settings': [],
  }
  for (const entry of visibleSettingsItems) {
    pluginItemsByGroup[resolveBuiltinSettingsGroupId(entry.settingsGroup)].push(entry)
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

  const renderPluginEntries = (entries: readonly ManagerSettingsNavigationItemSnapshot[]) =>
    entries.map(entry => {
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
    })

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
        <div className="cxr-nav-group" role="group" aria-label={copy.interfaceGroup} data-settings-group="interface">
          <div className="cxr-nav-group-label">{copy.interfaceGroup}</div>
          {item({
            key: 'appearance',
            label: copy.appearance,
            icon: 'content.palette',
            surfaceToken: 'host:palette',
            dataTab: 'appearance',
            active: appearanceActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'appearance' }),
          })}
          {renderPluginEntries(pluginItemsByGroup.interface)}
        </div>

        {canManageModels || canReadUsage || pluginItemsByGroup.models.length > 0
          ? (
            <div className="cxr-nav-group" role="group" aria-label={copy.modelsGroup} data-settings-group="models">
              <div className="cxr-nav-group-label">{copy.modelsGroup}</div>
              {canManageModels
                ? item({
                  key: 'model-services',
                  label: copy.modelServices,
                  icon: 'models-read',
                  surfaceToken: 'host:model-services',
                  dataTab: 'model-services',
                  active: modelsActive ? 'current' : undefined,
                  onClick: () => onSelect({ kind: 'primary', page: 'model-services' }),
                })
                : null}
              {canReadUsage
                ? item({
                  key: 'model-usage',
                  label: managerCopy(locale, 'manager.nav.model-usage'),
                  icon: 'host:analytics',
                  surfaceToken: 'host:analytics',
                  dataTab: 'model-usage',
                  active: modelUsageActive ? 'current' : undefined,
                  onClick: () => onSelect({ kind: 'model-usage' }),
                })
                : null}
              {renderPluginEntries(pluginItemsByGroup.models)}
            </div>
          )
          : null}

        {canManageModels || canManageShares || pluginItemsByGroup.sessions.length > 0
          ? (
            <div className="cxr-nav-group" role="group" aria-label={copy.sessionsGroup} data-settings-group="sessions">
              <div className="cxr-nav-group-label">{copy.sessionsGroup}</div>
              {canManageModels
                ? item({
                  key: 'chat-execution',
                  label: copy.chatExecution,
                  icon: 'host:shield-check',
                  surfaceToken: 'host:shield-check',
                  dataTab: 'chat-execution',
                  active: chatExecutionActive ? 'current' : undefined,
                  onClick: () => onSelect({ kind: 'chat-execution' }),
                })
                : null}
              {canManageShares
                ? item({
                  key: 'share-links',
                  label: copy.shareLinks,
                  icon: 'host:link',
                  surfaceToken: 'host:link',
                  dataTab: 'share-links',
                  active: shareLinksActive ? 'current' : undefined,
                  onClick: () => onSelect({ kind: 'share-links' }),
                })
                : null}
              {renderPluginEntries(pluginItemsByGroup.sessions)}
            </div>
          )
          : null}

        {canManageAccounts || canUseApiKeys || pluginItemsByGroup.accounts.length > 0
          ? (
            <div className="cxr-nav-group" role="group" aria-label={copy.accountsGroup} data-settings-group="accounts">
              <div className="cxr-nav-group-label">{copy.accountsGroup}</div>
              {canManageAccounts
                ? (
                  <>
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
                      key: 'roles',
                      label: copy.roles,
                      icon: 'host:layers',
                      surfaceToken: 'host:layers',
                      dataTab: 'roles',
                      active: rolesActive ? 'current' : undefined,
                      onClick: () => onSelect({ kind: 'roles' }),
                    })}
                    {item({
                      key: 'auth-providers',
                      label: copy.authProviders,
                      icon: 'host:log-in',
                      surfaceToken: 'host:log-in',
                      dataTab: 'auth-providers',
                      active: authProvidersActive ? 'current' : undefined,
                      onClick: () => onSelect({ kind: 'auth-providers' }),
                    })}
                  </>
                )
                : null}
              {canUseApiKeys
                ? item({
                  key: 'api-keys',
                  label: copy.apiKeys,
                  icon: 'host:key',
                  surfaceToken: 'host:key',
                  dataTab: 'api-keys',
                  active: apiKeysActive ? 'current' : undefined,
                  onClick: () => onSelect({ kind: 'api-keys' }),
                })
                : null}
              {renderPluginEntries(pluginItemsByGroup.accounts)}
            </div>
          )
          : null}

        {canManageMesh || pluginItemsByGroup.connections.length > 0
          ? (
            <div
              className="cxr-nav-group"
              role="group"
              aria-label={copy.connectionsGroup}
              data-settings-group="connections"
            >
              <div className="cxr-nav-group-label">{copy.connectionsGroup}</div>
              {canManageMesh
                ? (
                  <>
                    {item({
                      key: 'mesh',
                      label: copy.mesh,
                      icon: 'host:cluster',
                      surfaceToken: 'host:cluster',
                      dataTab: 'mesh',
                      active: meshActive ? 'current' : undefined,
                      onClick: () => onSelect({ kind: 'mesh' }),
                    })}
                    {item({
                      key: 'mesh-topology',
                      label: copy.meshTopology,
                      icon: 'host:nodes',
                      surfaceToken: 'host:nodes',
                      dataTab: 'mesh-topology',
                      active: meshTopologyActive ? 'current' : undefined,
                      onClick: () => onSelect({ kind: 'mesh-topology' }),
                    })}
                  </>
                )
                : null}
              {renderPluginEntries(pluginItemsByGroup.connections)}
            </div>
          )
          : null}

        {canViewPlugins || pluginItemsByGroup.plugins.length > 0
          ? (
            <div className="cxr-nav-group" role="group" aria-label={copy.pluginsGroup} data-settings-group="plugins">
              <div className="cxr-nav-group-label">{copy.pluginsGroup}</div>
              {canViewPlugins
                ? item({
                  key: 'plugins',
                  label: copy.pluginsInstalled,
                  icon: 'plugins',
                  dataTab: 'plugins',
                  active: pluginsActive ? 'current' : undefined,
                  onClick: () => onSelect({ kind: 'primary', page: 'plugins' }),
                })
                : null}
              {canManagePlugins
                ? item({
                  key: 'marketplace',
                  label: copy.pluginsStore,
                  icon: 'marketplace',
                  dataTab: 'marketplace',
                  active: marketplaceActive ? 'current' : undefined,
                  onClick: () => onSelect({ kind: 'primary', page: 'marketplace' }),
                })
                : null}
              {renderPluginEntries(pluginItemsByGroup.plugins)}
            </div>
          )
          : null}

        <div className="cxr-nav-group" role="group" aria-label={copy.generalGroup} data-settings-group="general">
          <div className="cxr-nav-group-label">{copy.generalGroup}</div>
          {canManagePlatform
            ? item({
              key: 'web-access',
              label: copy.webAccess,
              icon: 'host:globe',
              surfaceToken: 'host:globe',
              dataTab: 'web-access',
              active: webAccessActive ? 'current' : undefined,
              onClick: () => onSelect({ kind: 'web-access' }),
            })
            : null}
          {item({
            key: 'notification-rules',
            label: copy.notificationRules,
            icon: 'host:bell',
            surfaceToken: 'host:bell',
            dataTab: 'notification-rules',
            active: notificationsActive ? 'current' : undefined,
            onClick: () => onSelect({ kind: 'notification-rules' }),
          })}
          {canViewDiagnostics
            ? (
              <>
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
              </>
            )
            : null}
          {renderPluginEntries(pluginItemsByGroup.general)}
        </div>

        {pluginItemsByGroup['plugin-settings'].length > 0
          ? (
            <div
              className="cxr-nav-group"
              role="group"
              aria-label={copy.pluginSettingsGroup}
              data-settings-group="plugin-settings"
              data-plugin-settings-group="true"
            >
              <div className="cxr-nav-group-label">{copy.pluginSettingsGroup}</div>
              {renderPluginEntries(pluginItemsByGroup['plugin-settings'])}
            </div>
          )
          : null}
      </div>
    </nav>
  )
}
