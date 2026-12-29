import { type ReactNode, useSyncExternalStore } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { projectPermissionCapabilityName } from '../../../permission-locales.js'
import type { ManagerModel, ManagerSnapshot } from '../../manager.js'
import { BrandMark } from '../../host-ui/BrandMark.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostBreadcrumbs, type HostBreadcrumbSegment } from '../../host-ui/HostBreadcrumbs.js'
import { managerCopy, productLocale } from '../../ui-copy.js'
import { ChatCreationDefaultsAction } from './ChatCreationDefaultsAction.js'
import { managerHeaderBackRoute } from '../model/header-navigation.js'
import { projectManagerContentBreadcrumbs } from '../model/manager-content-breadcrumbs.js'
import type { useManagerRouter } from '../hooks/useManagerRouter.js'
import type { ManagerRoute } from '../model/routes.js'
import type { ModelServicesSecondaryPage } from '../pages/model-catalog/ModelTransferPages.js'

const noopSubscribe = () => () => {}

function title(
  route: ManagerRoute,
  snapshot: ManagerSnapshot,
  unresolvedTitle?: string,
  modelProviderTitle?: string,
): string {
  const locale = snapshot.localization.locale
  if (route.kind === 'plugin') {
    return snapshot.plugins.find(item => item.id === route.pluginId)?.name ?? unresolvedTitle ?? route.pluginId
  }
  if (route.kind === 'plugin-bundle') {
    return snapshot.pluginBundles?.bundles.find(item => item.id === route.bundleId)?.name ?? unresolvedTitle
      ?? route.bundleId
  }
  if (route.kind === 'permission') return projectPermissionCapabilityName(route.capability, locale)
  if (route.kind === 'extension-point') {
    return snapshot.extensionPoints?.points.find(item => item.id === route.pointId)?.titleProjection.text
      ?? unresolvedTitle ?? route.pointId
  }
  if (route.kind === 'route' || route.kind === 'page') return unresolvedTitle ?? route.qualifiedId
  if (route.kind === 'marketplace-plugin') return productLocale(locale) === 'zh-CN' ? '插件详情' : 'Plugin details'
  if (route.kind === 'marketplace-source-edit') {
    return productLocale(locale) === 'zh-CN'
      ? (route.url ? '编辑来源' : '添加来源')
      : (route.url ? 'Edit source' : 'Add source')
  }
  if (route.kind === 'marketplace-sources') {
    return productLocale(locale) === 'zh-CN'
      ? '插件来源'
      : 'Marketplace sources'
  }
  if (route.kind === 'about-acknowledgements') return productLocale(locale) === 'zh-CN' ? '致谢' : 'Acknowledgements'
  if (route.kind === 'model-connection-create') return managerCopy(locale, 'catalog.addConnection')
  if (route.kind === 'model-defaults') {
    return productLocale(locale) === 'zh-CN' ? '默认模型偏好' : 'Default model preferences'
  }
  if (route.kind === 'model-service-detail') {
    return modelProviderTitle ?? unresolvedTitle ?? route.providerId
  }
  if (route.kind === 'notification-rules') {
    return productLocale(locale) === 'zh-CN' ? '通知规则' : 'Notification rules'
  }
  if (route.kind === 'chat-execution') {
    return productLocale(locale) === 'zh-CN'
      ? '执行与审批'
      : 'Execution & approvals'
  }
  if (route.kind === 'pane-observability') {
    return productLocale(locale) === 'zh-CN'
      ? '记录与录屏'
      : 'Activity & recording'
  }
  if (route.kind === 'accounts') {
    return productLocale(locale) === 'zh-CN'
      ? '账号管理'
      : 'Accounts'
  }
  if (route.kind === 'account-detail') {
    return route.displayName ?? unresolvedTitle ?? route.accountId
  }
  if (route.kind === 'roles') {
    return productLocale(locale) === 'zh-CN'
      ? '角色组'
      : 'Role groups'
  }
  if (route.kind === 'role-detail') {
    return route.label ?? unresolvedTitle ?? route.roleId
  }
  if (route.kind === 'auth-providers') {
    return productLocale(locale) === 'zh-CN'
      ? '登录方式'
      : 'Sign-in methods'
  }
  if (route.kind === 'auth-provider') {
    return route.providerLabel ?? unresolvedTitle ?? route.providerId
  }
  if (route.kind === 'auth-global-policy') {
    return productLocale(locale) === 'zh-CN' ? '全局登录与注册策略' : 'Login & registration policy'
  }
  if (route.kind === 'api-keys') {
    return productLocale(locale) === 'zh-CN'
      ? 'API 密钥'
      : 'API keys'
  }
  if (route.kind === 'api-key-detail') {
    return route.name ?? unresolvedTitle ?? route.keyId
  }
  if (route.kind === 'web-access') {
    return productLocale(locale) === 'zh-CN'
      ? '对外访问'
      : 'External access'
  }
  if (route.kind === 'share-links') {
    return productLocale(locale) === 'zh-CN'
      ? '链接管理'
      : 'Share links'
  }
  if (route.kind === 'appearance') {
    return productLocale(locale) === 'zh-CN'
      ? '界面与导航'
      : 'Interface & Navigation'
  }
  if (route.kind === 'shortcuts') {
    return productLocale(locale) === 'zh-CN'
      ? '快捷键'
      : 'Shortcuts'
  }
  if (route.kind === 'model-usage') {
    return managerCopy(locale, 'manager.nav.model-usage')
  }
  if (route.kind === 'model-usage-pricing') {
    return productLocale(locale) === 'zh-CN' ? '计价规则' : 'Pricing rules'
  }
  if (route.kind === 'mesh') {
    return managerCopy(locale, 'manager.nav.mesh')
  }
  if (route.kind === 'mesh-topology') {
    return managerCopy(locale, 'manager.nav.mesh-topology')
  }
  if (route.kind === 'mesh-node') {
    return route.displayName?.trim() || route.nodeId
  }
  if (route.kind === 'mesh-add') {
    return productLocale(locale) === 'zh-CN' ? '添加与配对节点' : 'Add & pair node'
  }
  if (route.kind === 'mesh-discovery-settings') {
    return productLocale(locale) === 'zh-CN' ? '自动发现设置' : 'Auto-discovery settings'
  }
  if (route.kind === 'guest-share') return ''
  if (route.kind === 'unavailable') return managerCopy(locale, 'manager.content.failed')
  if (route.kind === 'manager-content') {
    return snapshot.settingsNavigationItems?.find(item => item.id === route.id)?.pageTitle ?? unresolvedTitle
      ?? route.id
  }
  const keys = {
    plugins: 'manager.nav.plugins',
    'model-services': 'manager.nav.model-services',
    'plugin-bundles': 'manager.nav.plugins',
    'extension-points': 'manager.nav.extension-points',
    routes: 'manager.nav.routes',
    marketplace: 'manager.nav.marketplace',
    about: 'manager.nav.about',
  } as const
  return managerCopy(locale, keys[route.page])
}

function primaryIcon(route: ManagerRoute) {
  if (route.kind !== 'primary') return undefined
  if (route.page === 'plugins') return 'plugins' as const
  if (route.page === 'model-services') return 'models-read' as const
  if (route.page === 'plugin-bundles') return 'plugins' as const
  if (route.page === 'extension-points') return 'outlets' as const
  if (route.page === 'routes') return 'routes' as const
  if (route.page === 'marketplace') return 'marketplace' as const
  return 'point-info' as const
}

function pluginFacetLabel(
  page: 'readme' | 'skills' | 'config' | 'permissions' | 'runtime' | 'logs' | 'extension-points' | 'routes',
  locale: string,
): string {
  const labels = productLocale(locale) === 'zh-CN'
    ? {
      readme: 'README',
      skills: 'Skills',
      config: '配置管理',
      permissions: '权限',
      runtime: '运行状态',
      logs: '日志与诊断',
      'extension-points': '扩展点位',
      routes: '路由',
    }
    : {
      readme: 'README',
      skills: 'Skills',
      config: 'Configuration',
      permissions: 'Permissions',
      runtime: 'Runtime',
      logs: 'Logs & diagnostics',
      'extension-points': 'Extension points',
      routes: 'Routes',
    }
  return labels[page]
}

function bundleFacetLabel(
  page: 'readme' | 'members' | 'permissions' | 'relations' | 'records',
  locale: string,
): string {
  const labels = productLocale(locale) === 'zh-CN'
    ? { readme: 'README', members: '成员', permissions: '权限', relations: '关联', records: '记录' }
    : { readme: 'README', members: 'Members', permissions: 'Permissions', relations: 'Relations', records: 'Records' }
  return labels[page]
}

function ManagerBreadcrumbs({ route, navigate, heading, model, snapshot }: {
  readonly route: ManagerRoute
  readonly navigate: ReturnType<typeof useManagerRouter>['navigate']
  readonly heading: string
  readonly model: Pick<ManagerModel, 'managerContentPresentation' | 'modelProviders'>
  readonly snapshot: ManagerSnapshot
}) {
  if (route.kind === 'primary') return <h2>{heading}</h2>
  if (route.kind === 'manager-content') {
    const item = snapshot.settingsNavigationItems?.find(candidate => candidate.id === route.id)
    const segments = projectManagerContentBreadcrumbs({
      current: route.reference,
      ...(item === undefined ? {} : { root: item.route }),
      rootLabel: heading,
      presentation: reference => model.managerContentPresentation?.(route.id, reference),
    })
    if (segments.length <= 1) return <h2>{heading}</h2>
    return (
      <HostBreadcrumbs
        segments={segments.map((segment, index): HostBreadcrumbSegment => ({
          key: `${segment.reference.id}:${index}`,
          label: segment.label,
          ...(index === segments.length - 1
            ? {}
            : { onActivate: () => navigate({ kind: 'manager-content', id: route.id, reference: segment.reference }) }),
        }))}
      />
    )
  }
  if (route.kind === 'plugin') {
    return (
      <HostBreadcrumbs
        segments={[
          {
            key: 'plugins',
            label: managerCopy(snapshot.localization.locale, 'manager.nav.plugins'),
            onActivate: () => navigate({ kind: 'primary', page: 'plugins' }),
          },
          {
            key: route.pluginId,
            label: heading,
            onActivate: () => navigate({ kind: 'plugin', pluginId: route.pluginId, page: 'readme' }),
          },
          { key: route.page, label: pluginFacetLabel(route.page, snapshot.localization.locale) },
        ]}
      />
    )
  }
  if (route.kind === 'plugin-bundle') {
    return (
      <HostBreadcrumbs
        segments={[
          {
            key: 'plugins',
            label: managerCopy(snapshot.localization.locale, 'manager.nav.plugins'),
            onActivate: () => navigate({ kind: 'primary', page: 'plugins' }),
          },
          {
            key: route.bundleId,
            label: heading,
            onActivate: () => navigate({ kind: 'plugin-bundle', bundleId: route.bundleId, page: 'readme' }),
          },
          { key: route.page, label: bundleFacetLabel(route.page, snapshot.localization.locale) },
        ]}
      />
    )
  }
  if (route.kind === 'about-acknowledgements') {
    const about = productLocale(snapshot.localization.locale) === 'zh-CN' ? '关于 CordisX' : 'About CordisX'
    return (
      <HostBreadcrumbs
        segments={[
          { key: 'about', label: about, onActivate: () => navigate({ kind: 'primary', page: 'about' }) },
          { key: 'acknowledgements', label: heading },
        ]}
      />
    )
  }
  if (route.kind === 'auth-provider' || route.kind === 'auth-global-policy') {
    return (
      <HostBreadcrumbs
        segments={[
          {
            key: 'auth-providers',
            label: productLocale(snapshot.localization.locale) === 'zh-CN' ? '登录方式' : 'Sign-in methods',
            onActivate: () => navigate({ kind: 'auth-providers' }),
          },
          { key: route.kind === 'auth-provider' ? route.providerId : 'policy', label: heading },
        ]}
      />
    )
  }
  if (route.kind === 'account-detail') {
    const accountsLabel = productLocale(snapshot.localization.locale) === 'zh-CN' ? '账号管理' : 'Accounts'
    return (
      <HostBreadcrumbs
        segments={[
          { key: 'accounts', label: accountsLabel, onActivate: () => navigate({ kind: 'accounts' }) },
          { key: route.accountId, label: heading },
        ]}
      />
    )
  }
  if (route.kind === 'role-detail') {
    const rolesLabel = productLocale(snapshot.localization.locale) === 'zh-CN' ? '角色组' : 'Role groups'
    return (
      <HostBreadcrumbs
        segments={[
          { key: 'roles', label: rolesLabel, onActivate: () => navigate({ kind: 'roles' }) },
          { key: route.roleId, label: heading },
        ]}
      />
    )
  }
  if (route.kind === 'api-key-detail') {
    const apiKeysLabel = productLocale(snapshot.localization.locale) === 'zh-CN' ? 'API 密钥' : 'API keys'
    return (
      <HostBreadcrumbs
        segments={[
          { key: 'api-keys', label: apiKeysLabel, onActivate: () => navigate({ kind: 'api-keys' }) },
          { key: route.keyId, label: heading },
        ]}
      />
    )
  }
  if (
    route.kind === 'notification-rules'
    || route.kind === 'chat-execution'
    || route.kind === 'pane-observability'
    || route.kind === 'accounts'
    || route.kind === 'roles'
    || route.kind === 'auth-providers'
    || route.kind === 'api-keys'
    || route.kind === 'web-access'
    || route.kind === 'share-links'
    || route.kind === 'appearance'
    || route.kind === 'shortcuts'
    || route.kind === 'model-usage'
    || route.kind === 'mesh'
    || route.kind === 'mesh-topology'
  ) {
    return <h2>{heading}</h2>
  }
  if (route.kind === 'model-usage-pricing') {
    return (
      <HostBreadcrumbs
        segments={[
          {
            key: 'model-usage',
            label: managerCopy(snapshot.localization.locale, 'manager.nav.model-usage'),
            onActivate: () => navigate({ kind: 'model-usage' }),
          },
          { key: 'pricing', label: heading },
        ]}
      />
    )
  }
  if (route.kind === 'mesh-node' || route.kind === 'mesh-add') {
    const fromTopology = route.from === 'mesh-topology'
    return (
      <HostBreadcrumbs
        segments={[
          {
            key: fromTopology ? 'mesh-topology' : 'mesh',
            label: managerCopy(
              snapshot.localization.locale,
              fromTopology ? 'manager.nav.mesh-topology' : 'manager.nav.mesh',
            ),
            onActivate: () => navigate({ kind: fromTopology ? 'mesh-topology' : 'mesh' }),
          },
          { key: route.kind === 'mesh-node' ? route.nodeId : 'add', label: heading },
        ]}
      />
    )
  }
  if (route.kind === 'mesh-discovery-settings') {
    const fromMesh = route.from === 'mesh'
    const rootKind = fromMesh ? 'mesh' : 'mesh-topology'
    const addLabel = productLocale(snapshot.localization.locale) === 'zh-CN' ? '添加与配对节点' : 'Add & pair node'
    return (
      <HostBreadcrumbs
        segments={[
          {
            key: rootKind,
            label: managerCopy(
              snapshot.localization.locale,
              fromMesh ? 'manager.nav.mesh' : 'manager.nav.mesh-topology',
            ),
            onActivate: () => navigate({ kind: rootKind }),
          },
          {
            key: 'mesh-add',
            label: addLabel,
            onActivate: () => navigate({ kind: 'mesh-add', from: rootKind }),
          },
          { key: 'settings', label: heading },
        ]}
      />
    )
  }
  if (route.kind === 'marketplace-source-edit') {
    return (
      <HostBreadcrumbs
        segments={[
          {
            key: 'marketplace',
            label: managerCopy(snapshot.localization.locale, 'manager.nav.marketplace'),
            onActivate: () => navigate({ kind: 'primary', page: 'marketplace' }),
          },
          {
            key: 'sources',
            label: productLocale(snapshot.localization.locale) === 'zh-CN' ? '插件来源' : 'Marketplace sources',
            onActivate: () => navigate({ kind: 'marketplace-sources' }),
          },
          { key: 'edit', label: heading },
        ]}
      />
    )
  }
  const parent = route.kind === 'extension-point'
    ? {
      label: managerCopy(snapshot.localization.locale, 'manager.nav.extension-points'),
      page: 'extension-points' as const,
    }
    : route.kind === 'route' || route.kind === 'page'
    ? { label: managerCopy(snapshot.localization.locale, 'manager.nav.routes'), page: 'routes' as const }
    : route.kind === 'model-connection-create' || route.kind === 'model-defaults'
        || route.kind === 'model-service-detail'
    ? {
      label: managerCopy(snapshot.localization.locale, 'manager.nav.model-services'),
      page: 'model-services' as const,
    }
    : route.kind === 'marketplace-plugin' || route.kind === 'marketplace-sources'
    ? { label: managerCopy(snapshot.localization.locale, 'manager.nav.marketplace'), page: 'marketplace' as const }
    : { label: managerCopy(snapshot.localization.locale, 'manager.nav.plugins'), page: 'plugins' as const }
  return (
    <HostBreadcrumbs
      segments={[
        { key: parent.page, label: parent.label, onActivate: () => navigate({ kind: 'primary', page: parent.page }) },
        { key: heading, label: heading },
      ]}
    />
  )
}

/** Shared Host column header used by Manager views and standalone navigation rails. */
export function ManagerColumnHeader({
  surface = 'modal',
  leading,
  leadingGroup = false,
  heading,
  headingClassName = 'cxr-heading',
  actions,
}: {
  readonly surface?: 'pane' | 'modal'
  readonly leading: ReactNode
  readonly leadingGroup?: boolean
  readonly heading: ReactNode
  readonly headingClassName?: 'cxr-heading' | 'cxr-column-heading'
  readonly actions?: ReactNode
}) {
  return (
    <header className="cxr-header" data-manager-surface={surface}>
      <span className="cxr-header-seat" data-leading-group={leadingGroup ? 'true' : undefined}>{leading}</span>
      <div className={headingClassName}>{heading}</div>
      {actions === undefined ? null : <div className="cxr-titlebar-actions">{actions}</div>}
    </header>
  )
}

/** Shared Host titlebar for the connected Manager and its starting surface. */
export function ManagerHeader({
  router,
  snapshot,
  model,
  modelServicesSecondaryPage,
  surface,
  standaloneMode,
  workspaceMode,
  setHeaderActionsSeat,
  onClose,
  actionsEnabled = true,
  unresolvedTitle,
  navigationCollapsed = false,
  onExpandNavigation,
  mobileNavAvailable = false,
  mobileNavOpen = false,
  onToggleMobileNav,
}: {
  readonly router: ReturnType<typeof useManagerRouter>
  readonly snapshot: ManagerSnapshot
  readonly model: Pick<ManagerModel, 'managerContentPresentation' | 'modelProviders'>
  readonly modelServicesSecondaryPage?: ModelServicesSecondaryPage | undefined
  readonly surface: 'pane' | 'modal'
  readonly standaloneMode: boolean
  readonly workspaceMode: boolean
  readonly setHeaderActionsSeat?: (element: HTMLElement | null) => void
  readonly onClose?: () => void
  readonly actionsEnabled?: boolean
  readonly unresolvedTitle?: string
  readonly navigationCollapsed?: boolean
  readonly onExpandNavigation?: () => void
  readonly mobileNavAvailable?: boolean
  readonly mobileNavOpen?: boolean
  readonly onToggleMobileNav?: (trigger: HTMLButtonElement) => void
}) {
  const providerRegistry = model.modelProviders
  const providerState = useSyncExternalStore(
    providerRegistry?.subscribe ?? noopSubscribe,
    () => providerRegistry?.snapshot(),
  )
  const catalogClient = providerRegistry?.management
  const catalogState = useSyncExternalStore(
    catalogClient?.subscribe ?? noopSubscribe,
    () => catalogClient?.snapshot(),
  )
  const modelDetailProviderId = router.route.kind === 'model-service-detail' ? router.route.providerId : undefined
  const modelProviderTitle = modelDetailProviderId === undefined
    ? undefined
    : providerState?.providers.find(item => item.providerId === modelDetailProviderId)?.title
      ?? catalogState?.views.find(item => item.providerId === modelDetailProviderId)?.title
  const heading = modelServicesSecondaryPage?.title
    ?? title(router.route, snapshot, unresolvedTitle, modelProviderTitle)
  const contributionId = router.route.kind === 'manager-content' ? router.route.id : undefined
  const contributionIcon = contributionId === undefined
    ? undefined
    : snapshot.settingsNavigationItems?.find(item => item.id === contributionId)?.icon
  const managerContentParent = router.route.kind === 'manager-content'
    ? model.managerContentPresentation?.(router.route.id, router.route.reference)?.parent
    : undefined
  const backRoute = modelServicesSecondaryPage === undefined
    ? managerHeaderBackRoute(router.route, managerContentParent, router.capture().at(-2))
    : undefined
  const onBack = () => {
    if (backRoute === undefined) return
    const previous = router.capture().at(-2)
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(backRoute)) router.back()
    else router.replace(backRoute)
  }
  const backLabel = managerCopy(snapshot.localization.locale, 'manager.back')
  const hasBackButton = modelServicesSecondaryPage !== undefined || backRoute !== undefined
  const baseLeading = modelServicesSecondaryPage !== undefined
    ? (
      <button
        type="button"
        className="cxr-ui-icon-action cxr-header-back"
        aria-label={backLabel}
        title={backLabel}
        onClick={modelServicesSecondaryPage.back}
      >
        <HostIcon token="back" size={16} />
      </button>
    )
    : backRoute !== undefined
    ? (
      <button
        type="button"
        className="cxr-ui-icon-action cxr-header-back"
        aria-label={backLabel}
        title={backLabel}
        onClick={onBack}
      >
        <HostIcon token="back" size={16} />
      </button>
    )
    : router.route.kind === 'notification-rules'
    ? <HostIcon token="host:bell" surfaceToken="host:bell" />
    : router.route.kind === 'chat-execution'
    ? <HostIcon token="host:shield-check" surfaceToken="host:shield-check" />
    : router.route.kind === 'pane-observability'
    ? <HostIcon token="host:video-record" surfaceToken="host:video-record" />
    : router.route.kind === 'accounts'
    ? <HostIcon token="host:people" surfaceToken="host:people" />
    : router.route.kind === 'roles'
    ? <HostIcon token="host:layers" surfaceToken="host:layers" />
    : router.route.kind === 'auth-providers'
    ? <HostIcon token="host:log-in" surfaceToken="host:log-in" />
    : router.route.kind === 'api-keys'
    ? <HostIcon token="host:key" surfaceToken="host:key" />
    : router.route.kind === 'web-access'
    ? <HostIcon token="host:globe" surfaceToken="host:globe" />
    : router.route.kind === 'share-links'
    ? <HostIcon token="host:link" surfaceToken="host:link" />
    : router.route.kind === 'appearance'
    ? <HostIcon token="content.palette" surfaceToken="host:palette" />
    : router.route.kind === 'shortcuts'
    ? <HostIcon token="host:keyboard" surfaceToken="host:keyboard" />
    : router.route.kind === 'model-usage'
    ? <HostIcon token="host:analytics" surfaceToken="host:analytics" />
    : router.route.kind === 'mesh'
    ? <HostIcon token="host:cluster" surfaceToken="host:cluster" />
    : router.route.kind === 'mesh-topology'
    ? <HostIcon token="host:nodes" surfaceToken="host:nodes" />
    : router.route.kind === 'mesh-node' || router.route.kind === 'mesh-add'
    ? router.route.from === 'mesh-topology'
      ? <HostIcon token="host:nodes" surfaceToken="host:nodes" />
      : <HostIcon token="host:cluster" surfaceToken="host:cluster" />
    : router.route.kind === 'mesh-discovery-settings'
    ? <HostIcon token="settings" />
    : router.route.kind === 'primary'
    ? router.route.page === 'about'
      ? <BrandMark />
      : router.route.page === 'model-services'
      ? <HostIcon token="models-read" surfaceToken="host:model-services" />
      : <HostIcon token={primaryIcon(router.route)!} />
    : contributionIcon !== undefined
    ? <HostBrandIcon icon={contributionIcon} />
    : router.route.kind === 'manager-content' && unresolvedTitle === ''
    ? null
    : <BrandMark />
  const expandLabel = managerCopy(snapshot.localization.locale, 'manager.nav.expand')
  const collapseLabel = managerCopy(snapshot.localization.locale, 'manager.nav.collapse')
  const showMobileNavToggle = surface !== 'pane' && mobileNavAvailable && onToggleMobileNav !== undefined
  const showExpandNavigation = showMobileNavToggle || (navigationCollapsed && onExpandNavigation !== undefined)
  const expandButton = showMobileNavToggle
    ? (
      <button
        type="button"
        className="cxr-ui-icon-action cxr-column-expand"
        data-mobile-nav-toggle="true"
        aria-label={mobileNavOpen ? collapseLabel : expandLabel}
        title={mobileNavOpen ? collapseLabel : expandLabel}
        aria-expanded={mobileNavOpen}
        aria-controls="cordisx-standalone-settings"
        onClick={event => onToggleMobileNav(event.currentTarget)}
      >
        <HostIcon token="host:sidebar-expand" surfaceToken="host:sidebar-expand" size={16} />
      </button>
    )
    : showExpandNavigation
    ? (
      <button
        type="button"
        className="cxr-ui-icon-action cxr-column-expand"
        aria-label={expandLabel}
        title={expandLabel}
        aria-expanded="false"
        onClick={onExpandNavigation}
      >
        <HostIcon token="host:sidebar-expand" surfaceToken="host:sidebar-expand" size={16} />
      </button>
    )
    : null
  const leading = showExpandNavigation
    ? hasBackButton
      ? (
        <>
          {expandButton}
          {baseLeading}
        </>
      )
      : expandButton
    : baseLeading
  return (
    <ManagerColumnHeader
      surface={surface}
      leading={leading}
      leadingGroup={showExpandNavigation && hasBackButton}
      heading={modelServicesSecondaryPage === undefined
        ? (
          <ManagerBreadcrumbs
            route={router.route}
            navigate={router.navigate}
            heading={heading}
            model={model}
            snapshot={snapshot}
          />
        )
        : (
          <HostBreadcrumbs
            segments={[
              {
                key: 'model-services',
                label: title({ kind: 'primary', page: 'model-services' }, snapshot),
                onActivate: modelServicesSecondaryPage.back,
              },
              { key: modelServicesSecondaryPage.id, label: modelServicesSecondaryPage.title },
            ]}
          />
        )}
      actions={
        <>
          <div
            className="cxr-titlebar-actions"
            ref={setHeaderActionsSeat}
            data-manager-page-header-actions="true"
            hidden={router.route.kind !== 'manager-content' && router.route.kind !== 'model-service-detail'}
            style={router.route.kind === 'manager-content' || router.route.kind === 'model-service-detail'
              ? undefined
              : { display: 'none' }}
          />
          <div className="cxr-titlebar-actions" data-manager-workspace-collapse="true" />
          {modelServicesSecondaryPage?.actions
            ? (
              <div className="cxr-titlebar-actions" data-secondary-page-actions="true">
                {modelServicesSecondaryPage.actions}
              </div>
            )
            : null}
          {actionsEnabled && router.route.kind === 'primary' && router.route.page === 'model-services'
              && modelServicesSecondaryPage === undefined
            ? <ChatCreationDefaultsAction router={router} locale={snapshot.localization.locale} />
            : null}
          {actionsEnabled && router.route.kind === 'mesh-add'
            ? (
              <IconButton
                icon="settings"
                label={productLocale(snapshot.localization.locale) === 'zh-CN'
                  ? '自动发现设置'
                  : 'Auto-discovery settings'}
                data-mesh-discovery-settings-action="true"
                onClick={() =>
                  router.navigate({
                    kind: 'mesh-discovery-settings',
                    from: router.route.kind === 'mesh-add' && router.route.from === 'mesh' ? 'mesh' : 'mesh-topology',
                  })}
              />
            )
            : null}
          {!standaloneMode && !workspaceMode && surface === 'modal'
            ? (
              <Button
                className="cxr-titlebar-action"
                shape="square"
                variant="text"
                aria-label={managerCopy(snapshot.localization.locale, 'manager.close')}
                icon={<HostIcon token="close" />}
                onClick={() => onClose?.()}
              />
            )
            : null}
        </>
      }
    />
  )
}
