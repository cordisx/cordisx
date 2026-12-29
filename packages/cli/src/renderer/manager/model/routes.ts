import type { CordisXRouteReference } from '../../../contracts.js'
import type { CordisXPermissionCapabilityV5 } from '../../../permission-contracts.js'

export type ManagerPrimaryPage =
  | 'plugins'
  | 'plugin-bundles'
  | 'extension-points'
  | 'routes'
  | 'marketplace'
  | 'about'
  | 'model-services'
export type PluginDetailPage =
  | 'readme'
  | 'skills'
  | 'config'
  | 'permissions'
  | 'runtime'
  | 'logs'
  | 'extension-points'
  | 'routes'
export type PluginBundleDetailPage = 'readme' | 'members' | 'permissions' | 'relations' | 'records'

export type ManagerRoute =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'guest-share'; readonly shareId: string }
  | { readonly kind: 'primary'; readonly page: ManagerPrimaryPage }
  | { readonly kind: 'plugin'; readonly pluginId: string; readonly page: PluginDetailPage }
  | { readonly kind: 'plugin-bundle'; readonly bundleId: string; readonly page: PluginBundleDetailPage }
  | {
    readonly kind: 'permission'
    readonly pluginId: string
    readonly capability: CordisXPermissionCapabilityV5 | 'ui.extension-points.interact' | 'usage.read'
    readonly fingerprint: string
  }
  | { readonly kind: 'extension-point'; readonly pointId: string }
  | { readonly kind: 'route'; readonly qualifiedId: string }
  | { readonly kind: 'page'; readonly qualifiedId: string }
  | { readonly kind: 'marketplace-plugin'; readonly identity: string }
  | { readonly kind: 'marketplace-sources' }
  | { readonly kind: 'marketplace-source-edit'; readonly url?: string }
  | { readonly kind: 'model-connection-create' }
  | { readonly kind: 'model-defaults' }
  | { readonly kind: 'model-service-detail'; readonly providerId: string }
  | { readonly kind: 'about-acknowledgements' }
  | { readonly kind: 'notification-rules' }
  | { readonly kind: 'chat-execution' }
  | { readonly kind: 'pane-observability' }
  | { readonly kind: 'model-usage' }
  | { readonly kind: 'model-usage-pricing' }
  | { readonly kind: 'accounts' }
  | {
    readonly kind: 'account-detail'
    readonly accountId: string
    readonly tab?: 'overview' | 'permissions'
    readonly displayName?: string
  }
  | { readonly kind: 'roles' }
  | { readonly kind: 'role-detail'; readonly roleId: string; readonly label?: string }
  | { readonly kind: 'auth-providers' }
  | { readonly kind: 'auth-provider'; readonly providerId: string; readonly providerLabel?: string }
  | { readonly kind: 'auth-global-policy' }
  | { readonly kind: 'api-keys' }
  | { readonly kind: 'api-key-detail'; readonly keyId: string; readonly name?: string }
  | { readonly kind: 'web-access' }
  | { readonly kind: 'share-links' }
  | { readonly kind: 'appearance' }
  | { readonly kind: 'shortcuts' }
  | { readonly kind: 'mesh' }
  | { readonly kind: 'mesh-topology' }
  | { readonly kind: 'mesh-add'; readonly from?: 'mesh' | 'mesh-topology' }
  | { readonly kind: 'mesh-discovery-settings'; readonly from?: 'mesh' | 'mesh-topology' }
  | {
    readonly kind: 'mesh-node'
    readonly nodeId: string
    readonly displayName?: string
    readonly tab?: 'overview' | 'capabilities' | 'models' | 'sync'
    readonly from?: 'mesh' | 'mesh-topology'
  }
  | {
    readonly kind: 'manager-content'
    readonly id: string
    readonly reference: CordisXRouteReference
    readonly sourceKey?: string
  }

export interface ManagerRouter {
  readonly address?: (route: ManagerRoute) => string | undefined
  readonly route: ManagerRoute
  readonly navigate: (route: ManagerRoute) => void
  /** Host-owned tab activation replaces the current Manager history entry. */
  readonly replace: (route: ManagerRoute) => void
  /** Open an external detail target with one exact in-Manager Back destination. */
  readonly openDetail: (root: ManagerRoute, detail: ManagerRoute) => void
  readonly back: () => void
}

/**
 * The old bundle primary route remains readable so persisted Manager history
 * and callers from an older renderer can return safely. Plugin Store remains
 * an independent primary destination.
 */
export function normalizeManagerRoute(route: ManagerRoute): ManagerRoute {
  if (route.kind === 'primary' && route.page === 'plugin-bundles') return { kind: 'primary', page: 'plugins' }
  return route
}

export function normalizeManagerHistory(history: readonly ManagerRoute[]): readonly ManagerRoute[] {
  const normalized = history.map(normalizeManagerRoute).filter((route, index, routes) => (
    index === 0 || JSON.stringify(routes[index - 1]) !== JSON.stringify(route)
  ))
  return normalized.length > 0 ? normalized : [{ kind: 'primary', page: 'about' }]
}

export function primaryFor(route: ManagerRoute): ManagerPrimaryPage {
  if (route.kind === 'primary') {
    return route.page === 'plugin-bundles' ? 'plugins' : route.page
  }
  if (
    route.kind === 'model-connection-create' || route.kind === 'model-defaults'
    || route.kind === 'model-service-detail' || route.kind === 'chat-execution'
  ) return 'model-services'
  if (route.kind === 'extension-point') return 'extension-points'
  if (route.kind === 'route' || route.kind === 'page') return 'routes'
  if (route.kind === 'about-acknowledgements') return 'about'
  if (
    route.kind === 'marketplace-plugin' || route.kind === 'marketplace-sources'
    || route.kind === 'marketplace-source-edit'
  ) return 'marketplace'
  return 'plugins'
}
