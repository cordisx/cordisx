import { useEffect, useId, useRef, useState } from 'react'
import type { CordisXManagerSettingsGroupId } from '../../../contracts.js'
import type { EvaluatedPermissionPolicy } from '../../../rbac-policy.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { NavTree, NavTreeGroup, NavTreeItem } from '../../host-ui/NavTree.js'
import { SidebarSearchBar } from '../../host-ui/SidebarSearchBar.js'
import type { ManagerIconToken } from '../../icons.js'
import type { ManagerSettingsNavigationItemSnapshot } from '../../manager.js'
import { managerCopy } from '../../ui-copy.js'
import { filterNavigationItemsByPolicy, useManagerPermissions } from '../model/rbac-client.js'
import { type ManagerPrimaryPage, type ManagerRoute, primaryFor } from '../model/routes.js'
import { ManagerColumnHeader } from './ManagerHeader.js'
import type { StandaloneMarketplaceFilters } from './StandaloneUtilityNavigation.js'

export const SETTINGS_COLLAPSED_GROUPS_STORAGE_KEY = 'cordisx:settings:collapsed-groups:v1'

const VALID_SETTINGS_GROUP_IDS = new Set<string>([
  'interface',
  'models',
  'sessions',
  'accounts',
  'connections',
  'plugins',
  'general',
  'plugin-settings',
])

const GROUP_ICONS: Readonly<Record<CordisXManagerSettingsGroupId, readonly [token: string, surfaceToken?: string]>> =
  Object.freeze({
    interface: ['host:monitor', 'host:monitor'],
    models: ['agent.reasoning'],
    sessions: ['host:chat', 'host:chat'],
    accounts: ['host:user', 'host:user'],
    connections: ['content.contributions'],
    plugins: ['content.panel'],
    general: ['host:bolt', 'host:bolt'],
    'plugin-settings': ['content.folder'],
  })

function resolveStorage(view?: Window | null): Storage | undefined {
  try {
    return view?.localStorage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
  } catch {
    return undefined
  }
}

function readCollapsedSettingsGroups(storage: Storage | undefined): ReadonlySet<CordisXManagerSettingsGroupId> {
  if (!storage) return new Set()
  try {
    const raw = storage.getItem(SETTINGS_COLLAPSED_GROUPS_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    const next = new Set<CordisXManagerSettingsGroupId>()
    for (const entry of parsed) {
      if (typeof entry === 'string' && VALID_SETTINGS_GROUP_IDS.has(entry)) {
        next.add(entry as CordisXManagerSettingsGroupId)
      }
    }
    return next
  } catch {
    return new Set()
  }
}

function writeCollapsedSettingsGroups(
  storage: Storage | undefined,
  collapsed: ReadonlySet<CordisXManagerSettingsGroupId>,
): void {
  if (!storage) return
  try {
    storage.setItem(SETTINGS_COLLAPSED_GROUPS_STORAGE_KEY, JSON.stringify([...collapsed]))
  } catch {
    // Ignore restricted/private storage failures.
  }
}

const GROUP_SEARCH_ALIASES: Readonly<Record<CordisXManagerSettingsGroupId, string>> = Object.freeze({
  interface: 'interface appearance 界面',
  models: 'models model 模型',
  sessions: 'sessions session conversations conversation 会话',
  accounts: 'accounts account 账号',
  connections: 'connections connection devices device mesh 连接',
  plugins: 'plugins plugin 插件',
  general: 'general notifications notification management manage 通用 通知 管理',
  'plugin-settings': 'plugin-settings plugin settings 插件设置',
})

const SETTINGS_GROUP_ALIASES: Record<string, CordisXManagerSettingsGroupId> = {
  'plugin settings': 'plugin-settings',
}
for (const [groupId, words] of Object.entries(GROUP_SEARCH_ALIASES) as [CordisXManagerSettingsGroupId, string][]) {
  for (const word of words.split(' ')) SETTINGS_GROUP_ALIASES[word] = groupId
}

/** Resolve a plugin's settingsGroup string/label into a canonical Host Settings group ID. */
export function resolveBuiltinSettingsGroupId(raw: string | undefined): CordisXManagerSettingsGroupId {
  const normalized = raw?.trim().toLowerCase()
  return normalized ? SETTINGS_GROUP_ALIASES[normalized] ?? 'plugin-settings' : 'plugin-settings'
}

/** Compact bilingual keyword aliases for built-in Settings destinations beyond their own label/key/group. */
const BUILTIN_ITEM_KEYWORDS: Readonly<Record<string, string>> = Object.freeze({
  appearance: 'pwa theme dark light 主题',
  shortcuts: 'shortcut shortcuts keybind keybinding hotkey send enter 快捷键 按键 热键 发送 回车',
  'model-services': 'provider openai claude gemini',
  'model-usage': 'token cost pricing 花费 计价',
  'chat-execution': 'approval sandbox 沙箱',
  'pane-observability': 'record recording log logs storage activity 录屏 日志 操作记录 存储',
  'share-links': 'anonymous 分享 匿名',
  accounts: 'user member',
  roles: 'role rbac permission 权限',
  'auth-providers': 'login sso oauth oidc feishu lark github google 飞书',
  'api-keys': 'api key keys token secret cxk 密钥',
  mesh: 'node cluster 节点 集群',
  'mesh-topology': 'topology graph network 拓扑 网络',
  plugins: 'installed bundle',
  marketplace: 'store source',
  'web-access': 'proxy tunnel domain 代理 隧道 域名',
  'notification-rules': 'notify alert webhook',
  'extension-points': 'outlet slot',
  routes: 'page path',
})

/** Split a Settings search query into normalized case-insensitive AND tokens. */
export function tokenizeSettingsSearchQuery(query: string): readonly string[] {
  const trimmed = query.trim().toLowerCase()
  return trimmed === '' ? [] : trimmed.split(/\s+/u)
}

/** Return true when every normalized query token appears as a substring across the candidate fields. */
export function matchesSettingsSearch(
  tokens: readonly string[],
  fields: readonly (string | undefined)[],
): boolean {
  if (tokens.length === 0) return true
  const haystack = fields.filter(Boolean).join(' ').toLowerCase()
  return tokens.every(token => haystack.includes(token))
}

interface SearchablePluginSettingsEntry extends ManagerSettingsNavigationItemSnapshot {
  readonly path?: string
  readonly keywords?: readonly string[]
}

type BuiltinDirectTab =
  | 'appearance'
  | 'shortcuts'
  | 'model-usage'
  | 'chat-execution'
  | 'pane-observability'
  | 'share-links'
  | 'accounts'
  | 'roles'
  | 'auth-providers'
  | 'api-keys'
  | 'mesh'
  | 'mesh-topology'
  | 'web-access'
  | 'notification-rules'

type BuiltinTab = BuiltinDirectTab | Exclude<ManagerPrimaryPage, 'about' | 'plugin-bundles'>

type BuiltinNavEntry = readonly [
  tab: BuiltinTab,
  label: string,
  icon: ManagerIconToken | string,
  active: boolean,
  visible: boolean,
  surfaceToken?: string,
]

const PRIMARY_TABS = new Set<string>(['model-services', 'plugins', 'marketplace', 'extension-points', 'routes'])

function routeForBuiltinTab(tab: BuiltinTab): ManagerRoute {
  return PRIMARY_TABS.has(tab)
    ? { kind: 'primary', page: tab as ManagerPrimaryPage }
    : { kind: tab as BuiltinDirectTab }
}

function routeForPluginEntry(entry: ManagerSettingsNavigationItemSnapshot): ManagerRoute {
  const review = entry.permissionReview
  return review
    ? { kind: 'permission', pluginId: entry.owner, capability: review.capability, fingerprint: review.fingerprint }
    : { kind: 'manager-content', id: entry.id, reference: entry.route }
}

const LABELS = {
  zh: [
    '设置',
    '搜索设置…',
    '搜索设置',
    '未找到匹配的设置项',
    '清空搜索',
    '界面',
    '界面与导航',
    '快捷键',
    '模型',
    '会话',
    '执行与审批',
    '记录与录屏',
    '链接管理',
    '账号',
    '账号管理',
    '角色组',
    '登录方式',
    'API 密钥',
    '连接',
    '节点与设备',
    '拓扑概览',
    '已安装',
    '商店',
    '通用',
    '对外访问',
    '通知规则',
    '插件设置',
  ],
  en: [
    'Settings',
    'Search settings…',
    'Search settings',
    'No matching settings',
    'Clear search',
    'Interface',
    'Interface & Navigation',
    'Shortcuts',
    'Models',
    'Sessions',
    'Execution & approvals',
    'Activity & recording',
    'Share links',
    'Accounts',
    'Accounts',
    'Role groups',
    'Sign-in methods',
    'API keys',
    'Connections',
    'Nodes & devices',
    'Topology overview',
    'Installed',
    'Store',
    'General',
    'External access',
    'Notification rules',
    'Plugin settings',
  ],
} as const

/** Unified Settings navigation with toggleable header search bar and collapsible directory tree. */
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
  const searchToggleRef = useRef<HTMLButtonElement>(null)
  const searchBarId = useId()
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [searchCollapsedGroups, setSearchCollapsedGroups] = useState<ReadonlySet<CordisXManagerSettingsGroupId>>(
    () => new Set(),
  )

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
  const canManageMesh = policy.isAdmin || policy.can('host.mesh.manage') || policy.can('host.settings.platform')
  const canUseApiKeys = policy.roleId !== 'guest'
  const canManagePlatform = policy.isAdmin || policy.can('host.settings.platform') || canManageAccounts
  const canViewDiagnostics = canManagePlugins
  const [
    title,
    searchPlaceholder,
    searchToggleLabel,
    searchEmpty,
    searchReset,
    interfaceGroup,
    appearance,
    shortcuts,
    modelsGroup,
    sessionsGroup,
    chatExecution,
    paneObservability,
    shareLinks,
    accountsGroup,
    accounts,
    roles,
    authProviders,
    apiKeys,
    connectionsGroup,
    mesh,
    meshTopology,
    pluginsInstalled,
    pluginsStore,
    generalGroup,
    webAccess,
    notificationRules,
    pluginSettingsGroup,
  ] = locale.toLowerCase().startsWith('zh') ? LABELS.zh : LABELS.en

  const kind = route.kind
  const accountsActive = kind === 'accounts' || kind === 'account-detail'
  const rolesActive = kind === 'roles' || kind === 'role-detail'
  const modelUsageActive = kind === 'model-usage' || kind === 'model-usage-pricing'
  const meshTopologyActive = kind === 'mesh-topology'
    || ((kind === 'mesh-node' || kind === 'mesh-add') && route.from === 'mesh-topology')
    || (kind === 'mesh-discovery-settings' && route.from !== 'mesh')
  const meshActive = kind === 'mesh'
    || ((kind === 'mesh-node' || kind === 'mesh-add') && route.from !== 'mesh-topology')
    || (kind === 'mesh-discovery-settings' && route.from === 'mesh')
  const authProvidersActive = kind === 'auth-providers' || kind === 'auth-provider' || kind === 'auth-global-policy'
  const apiKeysActive = kind === 'api-keys' || kind === 'api-key-detail'
  const primary = kind === 'appearance' || kind === 'shortcuts' || modelUsageActive || meshActive || meshTopologyActive
      || kind === 'chat-execution' || kind === 'pane-observability' || kind === 'share-links' || accountsActive
      || rolesActive || authProvidersActive
      || apiKeysActive || kind === 'web-access' || kind === 'notification-rules' || kind === 'manager-content'
    ? undefined
    : primaryFor(route)
  const modelsActive = primary === 'model-services' || kind === 'model-defaults'
  const marketplaceActive = primary === 'marketplace'
  const pluginsActive = primary === 'plugins'
    && (kind !== 'permission'
      || !settingsItems.some(
        entry => entry.owner === route.pluginId && entry.permissionReview?.fingerprint === route.fingerprint,
      ))

  const pluginItemsByGroup: Partial<Record<CordisXManagerSettingsGroupId, ManagerSettingsNavigationItemSnapshot[]>> = {}
  for (const entry of visibleSettingsItems) {
    ;(pluginItemsByGroup[resolveBuiltinSettingsGroupId(entry.settingsGroup)] ??= []).push(entry)
  }

  const navCopy = (
    suffix:
      | 'model-services'
      | 'model-usage'
      | 'plugins'
      | 'extension-points'
      | 'routes'
      | 'collapse'
      | 'search-clear',
  ) => managerCopy(locale, `manager.nav.${suffix}`)

  const groups: readonly (readonly [CordisXManagerSettingsGroupId, string, readonly BuiltinNavEntry[]])[] = [
    [
      'interface',
      interfaceGroup,
      [
        ['appearance', appearance, 'content.palette', kind === 'appearance', true, 'host:palette'],
        ['shortcuts', shortcuts, 'host:keyboard', kind === 'shortcuts', true],
      ],
    ],
    [
      'models',
      modelsGroup,
      [
        [
          'model-services',
          navCopy('model-services'),
          'models-read',
          modelsActive,
          canManageModels,
          'host:model-services',
        ],
        ['model-usage', navCopy('model-usage'), 'host:analytics', modelUsageActive, canReadUsage],
      ],
    ],
    [
      'sessions',
      sessionsGroup,
      [
        ['chat-execution', chatExecution, 'host:shield-check', kind === 'chat-execution', canManageModels],
        ['pane-observability', paneObservability, 'host:video-record', kind === 'pane-observability', canUseApiKeys],
        ['share-links', shareLinks, 'host:link', kind === 'share-links', canManageShares],
      ],
    ],
    [
      'accounts',
      accountsGroup,
      [
        ['accounts', accounts, 'host:people', accountsActive, canManageAccounts],
        ['roles', roles, 'host:layers', rolesActive, canManageAccounts],
        ['auth-providers', authProviders, 'host:log-in', authProvidersActive, canManageAccounts],
        ['api-keys', apiKeys, 'host:key', apiKeysActive, canUseApiKeys],
      ],
    ],
    [
      'connections',
      connectionsGroup,
      [
        ['mesh', mesh, 'host:cluster', meshActive, canManageMesh],
        ['mesh-topology', meshTopology, 'host:nodes', meshTopologyActive, canManageMesh],
      ],
    ],
    [
      'plugins',
      navCopy('plugins'),
      [
        ['plugins', pluginsInstalled, 'plugins', pluginsActive, canViewPlugins],
        ['marketplace', pluginsStore, 'marketplace', marketplaceActive, canManagePlugins],
      ],
    ],
    [
      'general',
      generalGroup,
      [
        ['web-access', webAccess, 'host:globe', kind === 'web-access', canManagePlatform],
        ['notification-rules', notificationRules, 'host:bell', kind === 'notification-rules', true],
        [
          'extension-points',
          navCopy('extension-points'),
          'outlets',
          primary === 'extension-points',
          canViewDiagnostics,
        ],
        ['routes', navCopy('routes'), 'routes', primary === 'routes', canViewDiagnostics],
      ],
    ],
    ['plugin-settings', pluginSettingsGroup, []],
  ]

  const isPluginEntryActive = (entry: ManagerSettingsNavigationItemSnapshot) =>
    (kind === 'manager-content' && route.id === entry.id)
    || (kind === 'permission'
      && entry.owner === route.pluginId
      && entry.permissionReview?.fingerprint === route.fingerprint)

  let activeGroupId: CordisXManagerSettingsGroupId | undefined
  for (const [id, , builtinItems] of groups) {
    if (
      builtinItems.some(([, , , active, visible]) => visible && active)
      || (pluginItemsByGroup[id] ?? []).some(isPluginEntryActive)
    ) {
      activeGroupId = id
      break
    }
  }

  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<CordisXManagerSettingsGroupId>>(() => {
    const initial = new Set(readCollapsedSettingsGroups(resolveStorage()))
    if (activeGroupId !== undefined) initial.delete(activeGroupId)
    return initial
  })

  useEffect(() => {
    if (activeGroupId === undefined) return
    setCollapsedGroups(current => {
      if (!current.has(activeGroupId)) return current
      const next = new Set(current)
      next.delete(activeGroupId)
      writeCollapsedSettingsGroups(resolveStorage(navigation.current?.ownerDocument.defaultView), next)
      return next
    })
  }, [activeGroupId])

  useEffect(() => {
    setSearchCollapsedGroups(current => (current.size === 0 ? current : new Set()))
  }, [query])

  const tokens = tokenizeSettingsSearchQuery(query)
  const isSearching = tokens.length > 0

  const setGroupExpanded = (id: CordisXManagerSettingsGroupId, nextExpanded: boolean) => {
    if (isSearching) {
      setSearchCollapsedGroups(current => {
        const next = new Set(current)
        if (nextExpanded) next.delete(id)
        else next.add(id)
        return next
      })
      return
    }
    setCollapsedGroups(current => {
      const next = new Set(current)
      if (nextExpanded) next.delete(id)
      else next.add(id)
      writeCollapsedSettingsGroups(resolveStorage(navigation.current?.ownerDocument.defaultView), next)
      return next
    })
  }

  const visibleGroups = groups.flatMap(([id, label, builtinItems]) => {
    const groupAliases = GROUP_SEARCH_ALIASES[id]
    const matchedBuiltins = builtinItems.filter(([tab, itemLabel, , , visible]) =>
      visible && matchesSettingsSearch(tokens, [itemLabel, tab, label, groupAliases, BUILTIN_ITEM_KEYWORDS[tab]])
    )
    const matchedPlugins = (pluginItemsByGroup[id] ?? []).filter(entry => {
      const ext = entry as SearchablePluginSettingsEntry
      return matchesSettingsSearch(tokens, [
        entry.title,
        entry.id,
        entry.owner,
        entry.description,
        entry.pageTitle,
        entry.pageDescription,
        entry.settingsGroup,
        entry.route.id,
        ext.path,
        ...(ext.keywords ?? []),
        label,
        groupAliases,
      ])
    })
    return matchedBuiltins.length === 0 && matchedPlugins.length === 0
      ? []
      : [{ id, label, matchedBuiltins, matchedPlugins }]
  })

  let firstSelectableRoute: ManagerRoute | undefined
  for (const { matchedBuiltins, matchedPlugins } of visibleGroups) {
    if (matchedBuiltins.length > 0) {
      firstSelectableRoute = routeForBuiltinTab(matchedBuiltins[0]![0])
      break
    }
    const enabledPlugin = matchedPlugins.find(entry => !entry.disabled)
    if (enabledPlugin !== undefined) {
      firstSelectableRoute = routeForPluginEntry(enabledPlugin)
      break
    }
  }

  const navButtons = () =>
    [...(navigation.current?.querySelectorAll<HTMLButtonElement>('.cxr-nav-destination:not(:disabled)') ?? [])].filter(
      button => button.getAttribute('data-tree-collapsed') !== 'true',
    )

  return (
    <nav
      ref={navigation}
      className="cxr-nav"
      aria-label={title}
      onKeyDown={event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        const buttons = navButtons()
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
        heading={<h1 className="cxr-nav-title">{title}</h1>}
        headingClassName={headingClassName}
        actions={
          <>
            <button
              ref={searchToggleRef}
              type="button"
              className="cxr-ui-icon-action cxr-settings-search-toggle"
              data-settings-search-toggle="true"
              aria-label={searchToggleLabel}
              title={searchToggleLabel}
              aria-expanded={searchOpen}
              aria-pressed={searchOpen || isSearching}
              aria-controls={searchBarId}
              data-filter-active={!searchOpen && isSearching ? 'true' : undefined}
              onClick={() => setSearchOpen(open => !open)}
            >
              <HostIcon token="search" size={16} />
            </button>
            {onCollapse === undefined
              ? null
              : (
                <button
                  type="button"
                  className="cxr-ui-icon-action cxr-column-collapse"
                  aria-label={collapseLabel ?? navCopy('collapse')}
                  title={collapseLabel ?? navCopy('collapse')}
                  aria-expanded="true"
                  onClick={onCollapse}
                >
                  <HostIcon token="host:sidebar-collapse" surfaceToken="host:sidebar-collapse" size={16} />
                </button>
              )}
          </>
        }
      />
      <SidebarSearchBar
        id={searchBarId}
        className="cxr-standalone-settings-search"
        open={searchOpen}
        onOpenChange={setSearchOpen}
        value={query}
        onChange={setQuery}
        placeholder={searchPlaceholder}
        aria-label={searchToggleLabel}
        clearLabel={navCopy('search-clear')}
        restoreFocusRef={searchToggleRef}
        onKeyDown={event => {
          if (
            event.key === 'Enter'
            && !event.nativeEvent.isComposing
            && isSearching
            && firstSelectableRoute !== undefined
          ) {
            event.preventDefault()
            onSelect(firstSelectableRoute)
            return
          }
          if (event.key === 'ArrowDown') {
            const first = navButtons()[0]
            if (first !== undefined) {
              event.preventDefault()
              event.stopPropagation()
              first.focus()
            }
          }
        }}
      />
      <div className="cxr-standalone-settings-scroll">
        {visibleGroups.length === 0
          ? (
            <div className="cxr-standalone-settings-empty" role="status">
              <span className="cxr-standalone-settings-empty-text">{searchEmpty}</span>
              <button
                type="button"
                className="cxr-standalone-settings-empty-clear"
                onClick={() => {
                  setQuery('')
                  if (searchOpen) {
                    navigation.current?.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')
                      ?.focus()
                  } else {
                    searchToggleRef.current?.focus()
                  }
                }}
              >
                {searchReset}
              </button>
            </div>
          )
          : (
            <NavTree>
              {visibleGroups.map(({ id, label, matchedBuiltins, matchedPlugins }) => {
                const expanded = isSearching ? !searchCollapsedGroups.has(id) : !collapsedGroups.has(id)
                const [groupIconToken, groupIconSurface] = GROUP_ICONS[id]
                const hasActive = id === activeGroupId
                return (
                  <NavTreeGroup
                    key={id}
                    id={id}
                    label={label}
                    icon={
                      <HostIcon
                        token={groupIconToken}
                        {...(groupIconSurface ? { surfaceToken: groupIconSurface } : {})}
                        size={16}
                      />
                    }
                    expanded={expanded}
                    onExpandedChange={next => setGroupExpanded(id, next)}
                    active={hasActive}
                    className="cxr-nav-group"
                    data-settings-group={id}
                    {...(id === 'plugin-settings' ? { 'data-plugin-settings-group': 'true' } : {})}
                  >
                    {matchedBuiltins.map(([tab, itemLabel, icon, active, , explicitSurface]) => {
                      const surfaceToken = explicitSurface ?? (icon.startsWith('host:') ? icon : undefined)
                      return (
                        <NavTreeItem
                          key={tab}
                          className="cxr-nav-destination"
                          label={itemLabel}
                          active={active}
                          data-tab={tab}
                          icon={
                            <HostIcon
                              token={icon}
                              {...(surfaceToken ? { surfaceToken } : {})}
                              state={active ? 'active' : 'default'}
                              size={16}
                            />
                          }
                          onSelect={() => onSelect(routeForBuiltinTab(tab))}
                        />
                      )
                    })}
                    {matchedPlugins.map(entry => {
                      const active = isPluginEntryActive(entry)
                      return (
                        <NavTreeItem
                          key={entry.id}
                          className="cxr-nav-destination"
                          label={entry.title}
                          active={active}
                          disabled={entry.disabled}
                          title={entry.disabledReason ?? entry.title}
                          aria-description={entry.disabledReason}
                          data-settings-navigation-item={entry.id}
                          data-settings-plugin-item={entry.id}
                          icon={<HostBrandIcon icon={entry.icon} state={active ? 'active' : 'default'} />}
                          onSelect={() => onSelect(routeForPluginEntry(entry))}
                        />
                      )
                    })}
                  </NavTreeGroup>
                )
              })}
            </NavTree>
          )}
      </div>
    </nav>
  )
}
