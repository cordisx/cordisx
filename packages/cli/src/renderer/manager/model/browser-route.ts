import { sha256Hex } from '../../../permission-model-v2.js'
import { field, managerPathPrefix as prefix, scalar } from '../../../independent-manager/manager-document-address.js'
export { readManagerAddress } from '../../../independent-manager/manager-document-address.js'
import type { ManagerSnapshot } from '../../manager.js'
import { routeParameters } from '../../navigation-model.js'
import { type ManagerRoute, normalizeManagerRoute } from './routes.js'

type ContentRoute = Extract<ManagerRoute, { kind: 'manager-content' }>

/** The launcher supplies plugin.source; package-declared URLs and display names are never principals. */
export function sourceLocator(
  plugin: { id: string; source?: string | undefined; navigationSourceKey?: string | undefined } | undefined,
): string | undefined {
  if (plugin?.navigationSourceKey) return plugin.navigationSourceKey
  if (plugin?.source?.startsWith('https://renderer.cordisx.invalid/')) return undefined
  return plugin?.source ? sha256Hex(JSON.stringify([plugin.source, plugin.id])) : undefined
}

export function browserContentSource(snapshot: ManagerSnapshot, id: string): string | undefined {
  const item = snapshot.settingsNavigationItems?.find(value => value.id === id)
  const plugin = item && snapshot.plugins.find(value => value.id === item.owner)
  return sourceLocator(plugin)
}

function contentAddress(route: ContentRoute, snapshot: ManagerSnapshot): string | undefined {
  const item = snapshot.settingsNavigationItems?.find(value => value.id === route.id)
  const record = snapshot.navigation.routes.find(value =>
    value.owner === item?.owner && value.id === route.reference.id && value.definition.outlet === 'manager.content'
  )
  const source = browserContentSource(snapshot, route.id)
  if (
    !item || item.disabled || item.permissionReview || !record?.valid || !record.authorized || !source
    || (route.sourceKey !== undefined && source !== route.sourceKey)
  ) return undefined
  const names = routeParameters(record.definition.path)
  const params = route.reference.params ?? {}
  if (names.length !== Object.keys(params).length || names.length > 20) return undefined
  const query = new URLSearchParams({ source })
  for (const name of names) {
    if (!field.test(name) || !Object.hasOwn(params, name) || !scalar(params[name])) return undefined
    query.append('p.' + name, JSON.stringify(params[name]))
  }
  const address = prefix + ['app', route.id, route.reference.id].map(encodeURIComponent).join('/') + '?' + query
  return address.length <= 8192 ? address : undefined
}

export function managerAddress(route: ManagerRoute, snapshot: ManagerSnapshot): string | undefined {
  const normalized = normalizeManagerRoute(route)
  switch (normalized.kind) {
    case 'manager-content':
      return contentAddress(normalized, snapshot)
    case 'primary':
      return prefix + normalized.page
    case 'plugin':
      return prefix + ['plugin', normalized.pluginId, normalized.page].map(encodeURIComponent).join('/')
    case 'plugin-bundle':
      return prefix + ['bundle', normalized.bundleId, normalized.page].map(encodeURIComponent).join('/')
    case 'extension-point':
      return prefix + 'point/' + encodeURIComponent(normalized.pointId)
    case 'route':
    case 'page':
      return prefix + normalized.kind + '/' + encodeURIComponent(normalized.qualifiedId)
    case 'marketplace-plugin':
      return prefix + 'catalog/' + encodeURIComponent(normalized.identity)
    case 'auth-provider':
      return prefix + 'auth-providers/' + encodeURIComponent(normalized.providerId)
    case 'auth-global-policy':
      return prefix + 'auth-providers/policy'
    case 'marketplace-source-edit':
      return normalized.url ? undefined : prefix + 'add-source'
    case 'model-usage-pricing':
      return prefix + 'model-usage/pricing'
    case 'mesh-topology':
      return prefix + 'mesh/topology'
    case 'mesh-add':
      return normalized.from === 'mesh-topology' ? prefix + 'mesh/topology/add' : prefix + 'mesh/add'
    case 'mesh-discovery-settings':
      return normalized.from === 'mesh' ? prefix + 'mesh/add/settings' : prefix + 'mesh/topology/add/settings'
    case 'mesh-node':
      return normalized.from === 'mesh-topology'
        ? prefix + ['mesh', 'topology', 'nodes', normalized.nodeId].map(encodeURIComponent).join('/')
        : prefix + ['mesh', 'nodes', normalized.nodeId].map(encodeURIComponent).join('/')
    case 'account-detail':
      return prefix + ['accounts', normalized.accountId, ...(normalized.tab === 'permissions' ? ['permissions'] : [])]
        .map(encodeURIComponent).join('/')
    case 'role-detail':
      return prefix + ['roles', normalized.roleId].map(encodeURIComponent).join('/')
    case 'model-defaults':
      return prefix + 'model-services/defaults'
    case 'model-service-detail':
      return prefix + 'model-services/' + encodeURIComponent(normalized.providerId)
    case 'api-key-detail':
      return prefix + ['api-keys', normalized.keyId].map(encodeURIComponent).join('/')
    case 'guest-share':
      return `/share/${encodeURIComponent(normalized.shareId)}`
    case 'permission':
    case 'unavailable':
      return undefined
    default:
      return prefix + normalized.kind
  }
}
