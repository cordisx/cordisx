import type { CordisXRouteReference } from '../../../contracts.js'
import type { ManagerRoute } from './routes.js'

/** A root keeps its identity mark; only a route with a real parent exposes Back. */
export function managerHeaderBackRoute(
  route: ManagerRoute,
  managerContentParent?: CordisXRouteReference,
  previous?: ManagerRoute,
): ManagerRoute | undefined {
  if (
    route.kind === 'primary'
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
  ) return undefined
  if (route.kind === 'manager-content') {
    return managerContentParent === undefined
      ? undefined
      : { kind: 'manager-content', id: route.id, reference: managerContentParent }
  }
  if (route.kind === 'auth-provider' || route.kind === 'auth-global-policy') return { kind: 'auth-providers' }
  if (route.kind === 'notification-rules') return previous
  if (route.kind === 'extension-point') return { kind: 'primary', page: 'extension-points' }
  if (route.kind === 'route' || route.kind === 'page') return { kind: 'primary', page: 'routes' }
  if (route.kind === 'marketplace-source-edit') return { kind: 'marketplace-sources' }
  if (route.kind === 'marketplace-plugin' || route.kind === 'marketplace-sources') {
    return { kind: 'primary', page: 'marketplace' }
  }
  if (route.kind === 'model-usage-pricing') return { kind: 'model-usage' }
  if (route.kind === 'account-detail') return { kind: 'accounts' }
  if (route.kind === 'role-detail') return { kind: 'roles' }
  if (route.kind === 'api-key-detail') return { kind: 'api-keys' }
  if (
    route.kind === 'model-connection-create' || route.kind === 'model-defaults'
    || route.kind === 'model-service-detail'
  ) {
    return { kind: 'primary', page: 'model-services' }
  }
  if (route.kind === 'about-acknowledgements') return { kind: 'primary', page: 'about' }
  if (route.kind === 'mesh-discovery-settings') {
    const from = route.from === 'mesh'
      ? 'mesh'
      : route.from === 'mesh-topology'
      ? 'mesh-topology'
      : previous?.kind === 'mesh-add' && previous.from === 'mesh'
      ? 'mesh'
      : 'mesh-topology'
    return { kind: 'mesh-add', from }
  }
  if (route.kind === 'mesh-node' || route.kind === 'mesh-add') {
    if (route.from === 'mesh-topology') return { kind: 'mesh-topology' }
    if (route.from === 'mesh') return { kind: 'mesh' }
    return previous?.kind === 'mesh-topology' ? { kind: 'mesh-topology' } : { kind: 'mesh' }
  }
  return { kind: 'primary', page: 'plugins' }
}
