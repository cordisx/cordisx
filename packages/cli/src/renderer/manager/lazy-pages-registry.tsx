import { type ComponentType, createElement, lazy, type ReactNode, Suspense } from 'react'
import { LoadingState } from '../host-ui/BrandLoader.js'
import { managerCopy } from '../ui-copy.js'

declare const __CX_STANDALONE__: boolean | undefined
declare const __CX_NO_PREWARM_PAGES__: boolean | undefined

export interface LazyManagerPageDefinition<Props extends object> {
  /** Exact filename inside `packages/cli/src/renderer/manager/pages/` for automated CI governance. */
  readonly pageFile: `${string}.tsx`
  /** Async module loader — synchronous component references are structurally rejected. */
  readonly loader: () => Promise<ComponentType<Props>>
}

const registeredLazyPageFiles = new Set<string>()

/**
 * Structural registry entry point for built-in Manager Settings, Marketplace,
 * and detail pages. Every page MUST supply an async `loader: () => Promise<...>`
 * so adding new pages automatically code-splits them out of `host-*.js`.
 */
export function defineLazyManagerPage<Props extends object>(
  definition: LazyManagerPageDefinition<Props>,
): ComponentType<Props> {
  registeredLazyPageFiles.add(definition.pageFile)
  const eager = (definition as { readonly __vitestEager?: ComponentType<Props> }).__vitestEager
  if (eager !== undefined) return eager
  let resolved: ComponentType<Props> | undefined
  let pending: Promise<{ default: ComponentType<Props> }> | undefined
  const load = (): Promise<{ default: ComponentType<Props> }> => {
    pending ??= definition.loader().then(component => {
      resolved = component
      return { default: component }
    })
    return pending
  }
  // Prewarm only inside unsplit single-file IIFE bundles where all page modules
  // are already inlined in memory. Standalone `host-*.js` (`__CX_STANDALONE__`)
  // and Vite Playground (`__CX_NO_PREWARM_PAGES__`) keep 100% lazy on-demand loading.
  if (typeof __CX_STANDALONE__ === 'undefined' && typeof __CX_NO_PREWARM_PAGES__ === 'undefined') {
    void load()
  }
  const LazyPage = lazy(load)
  const RegisteredManagerPage = (props: Props) =>
    resolved !== undefined ? createElement(resolved, props) : createElement(LazyPage, props)
  RegisteredManagerPage.displayName = `LazyManagerPage(${definition.pageFile})`
  return RegisteredManagerPage
}

export function getRegisteredLazyManagerPageFiles(): ReadonlySet<string> {
  return registeredLazyPageFiles
}

export function ManagerPageSuspense({
  children,
  locale,
}: {
  readonly children: ReactNode
  readonly locale?: string
}) {
  const label = locale === undefined ? undefined : managerCopy(locale, 'manager.content.loading')
  return (
    <Suspense
      fallback={
        <LoadingState
          variant="page"
          delayed
          className="cxr-page-loading"
          data-manager-page-loading="true"
          {...(label === undefined ? {} : { label })}
        />
      }
    >
      {children}
    </Suspense>
  )
}

export const MANAGER_LAZY_PAGES = Object.freeze({
  AboutPage: defineLazyManagerPage({
    pageFile: 'AboutPage.tsx',
    loader: async () => (await import('./pages/AboutPage.js')).AboutPage,
  }),
  AccountsPage: defineLazyManagerPage({
    pageFile: 'AccountsPage.tsx',
    loader: async () => (await import('./pages/AccountsPage.js')).AccountsPage,
  }),
  AccountDetailPage: defineLazyManagerPage({
    pageFile: 'AccountDetailPage.tsx',
    loader: async () => (await import('./pages/AccountDetailPage.js')).AccountDetailPage,
  }),
  RoleGroupsPage: defineLazyManagerPage({
    pageFile: 'RoleGroupsPage.tsx',
    loader: async () => (await import('./pages/RoleGroupsPage.js')).RoleGroupsPage,
  }),
  RoleGroupDetailPage: defineLazyManagerPage({
    pageFile: 'RoleGroupDetailPage.tsx',
    loader: async () => (await import('./pages/RoleGroupDetailPage.js')).RoleGroupDetailPage,
  }),
  ShareLinksPage: defineLazyManagerPage({
    pageFile: 'ShareLinksPage.tsx',
    loader: async () => (await import('./pages/ShareLinksPage.js')).ShareLinksPage,
  }),
  WebAccessPage: defineLazyManagerPage({
    pageFile: 'WebAccessPage.tsx',
    loader: async () => (await import('./pages/WebAccessPage.js')).WebAccessPage,
  }),
  AcknowledgementsPage: defineLazyManagerPage({
    pageFile: 'AcknowledgementsPage.tsx',
    loader: async () => (await import('./pages/AcknowledgementsPage.js')).AcknowledgementsPage,
  }),
  AppearancePage: defineLazyManagerPage({
    pageFile: 'AppearancePage.tsx',
    loader: async () => (await import('./pages/AppearancePage.js')).AppearancePage,
  }),
  ShortcutsPage: defineLazyManagerPage({
    pageFile: 'ShortcutsPage.tsx',
    loader: async () => (await import('./pages/ShortcutsPage.js')).ShortcutsPage,
  }),
  AuthProvidersPage: defineLazyManagerPage({
    pageFile: 'AuthProvidersPage.tsx',
    loader: async () => (await import('./pages/AuthProvidersPage.js')).AuthProvidersPage,
  }),
  AuthProviderDetailPage: defineLazyManagerPage({
    pageFile: 'AuthProviderDetailPage.tsx',
    loader: async () => (await import('./pages/AuthProviderDetailPage.js')).AuthProviderDetailPage,
  }),
  AuthGlobalPolicyPage: defineLazyManagerPage({
    pageFile: 'AuthGlobalPolicyPage.tsx',
    loader: async () => (await import('./pages/AuthGlobalPolicyPage.js')).AuthGlobalPolicyPage,
  }),
  ApiKeysPage: defineLazyManagerPage({
    pageFile: 'ApiKeysPage.tsx',
    loader: async () => (await import('./pages/ApiKeysPage.js')).ApiKeysPage,
  }),
  ApiKeyDetailPage: defineLazyManagerPage({
    pageFile: 'ApiKeyDetailPage.tsx',
    loader: async () => (await import('./pages/ApiKeyDetailPage.js')).ApiKeyDetailPage,
  }),
  ChatExecutionPage: defineLazyManagerPage({
    pageFile: 'ChatExecutionPage.tsx',
    loader: async () => (await import('./pages/ChatExecutionPage.js')).ChatExecutionPage,
  }),
  ExtensionPointDetailPage: defineLazyManagerPage({
    pageFile: 'ExtensionPointDetailPage.tsx',
    loader: async () => (await import('./pages/ExtensionPointDetailPage.js')).ExtensionPointDetailPage,
  }),
  ExtensionPointsPage: defineLazyManagerPage({
    pageFile: 'ExtensionPointsPage.tsx',
    loader: async () => (await import('./pages/ExtensionPointsPage.js')).ExtensionPointsPage,
  }),
  MarketplacePage: defineLazyManagerPage({
    pageFile: 'MarketplacePage.tsx',
    loader: async () => (await import('./pages/MarketplacePage.js')).MarketplacePage,
  }),
  MarketplacePluginPage: defineLazyManagerPage({
    pageFile: 'MarketplacePluginPage.tsx',
    loader: async () => (await import('./pages/MarketplacePluginPage.js')).MarketplacePluginPage,
  }),
  MarketplaceSourceEditPage: defineLazyManagerPage({
    pageFile: 'MarketplaceSourceEditPage.tsx',
    loader: async () => (await import('./pages/MarketplaceSourceEditPage.js')).MarketplaceSourceEditPage,
  }),
  MarketplaceSourcesPage: defineLazyManagerPage({
    pageFile: 'MarketplaceSourcesPage.tsx',
    loader: async () => (await import('./pages/MarketplaceSourcesPage.js')).MarketplaceSourcesPage,
  }),
  MeshAddNodePage: defineLazyManagerPage({
    pageFile: 'MeshAddNodePage.tsx',
    loader: async () => (await import('./pages/MeshAddNodePage.js')).MeshAddNodePage,
  }),
  MeshDiscoverySettingsPage: defineLazyManagerPage({
    pageFile: 'MeshDiscoverySettingsPage.tsx',
    loader: async () => (await import('./pages/MeshDiscoverySettingsPage.js')).MeshDiscoverySettingsPage,
  }),
  MeshClusterPage: defineLazyManagerPage({
    pageFile: 'MeshClusterPage.tsx',
    loader: async () => (await import('./pages/MeshClusterPage.js')).MeshClusterPage,
  }),
  MeshTopologyPage: defineLazyManagerPage({
    pageFile: 'MeshTopologyPage.tsx',
    loader: async () => (await import('./pages/MeshTopologyPage.js')).MeshTopologyPage,
  }),
  MeshNodeDetailPage: defineLazyManagerPage({
    pageFile: 'MeshNodeDetailPage.tsx',
    loader: async () => (await import('./pages/MeshNodeDetailPage.js')).MeshNodeDetailPage,
  }),
  ModelConnectionCreatePage: defineLazyManagerPage({
    pageFile: 'ModelConnectionCreatePage.tsx',
    loader: async () => (await import('./pages/ModelConnectionCreatePage.js')).ModelConnectionCreatePage,
  }),
  ModelDefaultsPage: defineLazyManagerPage({
    pageFile: 'ModelDefaultsPage.tsx',
    loader: async () => (await import('./pages/ModelDefaultsPage.js')).ModelDefaultsPage,
  }),
  ModelServiceDetailPage: defineLazyManagerPage({
    pageFile: 'ModelServiceDetailPage.tsx',
    loader: async () => (await import('./pages/ModelServiceDetailPage.js')).ModelServiceDetailPage,
  }),
  ModelServicesPage: defineLazyManagerPage({
    pageFile: 'ModelServicesPage.tsx',
    loader: async () => (await import('./pages/ModelServicesPage.js')).ModelServicesPage,
  }),
  ModelUsagePage: defineLazyManagerPage({
    pageFile: 'ModelUsagePage.tsx',
    loader: async () => (await import('./pages/ModelUsagePage.js')).ModelUsagePage,
  }),
  ModelUsagePricingPage: defineLazyManagerPage({
    pageFile: 'ModelUsagePricingPage.tsx',
    loader: async () => (await import('./pages/ModelUsagePricingPage.js')).ModelUsagePricingPage,
  }),
  NavigationDetailPage: defineLazyManagerPage({
    pageFile: 'NavigationDetailPage.tsx',
    loader: async () => (await import('./pages/NavigationDetailPage.js')).NavigationDetailPage,
  }),
  NotificationRulesPage: defineLazyManagerPage({
    pageFile: 'NotificationRulesPage.tsx',
    loader: async () => (await import('./pages/NotificationRulesPage.js')).NotificationRulesPage,
  }),
  PaneObservabilityPage: defineLazyManagerPage({
    pageFile: 'PaneObservabilityPage.tsx',
    loader: async () => (await import('./pages/PaneObservabilityPage.js')).PaneObservabilityPage,
  }),
  PermissionDetailPage: defineLazyManagerPage({
    pageFile: 'PermissionDetailPage.tsx',
    loader: async () => (await import('./pages/PermissionDetailPage.js')).PermissionDetailPage,
  }),
  PluginBundleDetailPage: defineLazyManagerPage({
    pageFile: 'PluginBundleDetailPage.tsx',
    loader: async () => (await import('./pages/PluginBundleDetailPage.js')).PluginBundleDetailPage,
  }),
  PluginDetailPage: defineLazyManagerPage({
    pageFile: 'PluginDetailPage.tsx',
    loader: async () => (await import('./pages/PluginDetailPage.js')).PluginDetailPage,
  }),
  PluginsPage: defineLazyManagerPage({
    pageFile: 'PluginsPage.tsx',
    loader: async () => (await import('./pages/PluginsPage.js')).PluginsPage,
  }),
  RoutesPage: defineLazyManagerPage({
    pageFile: 'RoutesPage.tsx',
    loader: async () => (await import('./pages/RoutesPage.js')).RoutesPage,
  }),
})
