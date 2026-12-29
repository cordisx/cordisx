import type { CordisXJsonScalar, CordisXRouteReference } from '../contracts.js'
import type { ManagerRoute } from '../renderer/manager/model/routes.js'

export const managerPathPrefix = '/manager/'
const sharePathPattern = /^\/share\/([A-Za-z0-9_-]{16,32})$/u
const unavailable = { kind: 'unavailable' } as const
const primary = ['plugins', 'model-services', 'marketplace', 'about', 'extension-points', 'routes'] as const
const single = [
  'notification-rules',
  'chat-execution',
  'pane-observability',
  'model-usage',
  'accounts',
  'roles',
  'auth-providers',
  'api-keys',
  'web-access',
  'share-links',
  'appearance',
  'shortcuts',
  'mesh',
  'model-connection-create',
  'marketplace-sources',
  'about-acknowledgements',
] as const
const pluginPages = [
  'readme',
  'skills',
  'config',
  'permissions',
  'runtime',
  'logs',
  'extension-points',
  'routes',
] as const
const bundlePages = ['readme', 'members', 'permissions', 'relations', 'records'] as const
const includes = <T extends string>(list: readonly T[], value: string | undefined): value is T =>
  list.some(item => item === value)
const safeId = (value: string) => /^[\w@][\w@.:/-]{0,255}$/u.test(value)
export const scalar = (value: unknown): value is Exclude<CordisXJsonScalar, null> =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\p{Cc}]/u.test(value)
  || typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean'
export const field = /^[a-zA-Z][a-zA-Z\d_]{0,63}$/u

export function readManagerAddress(address: string): ManagerRoute | undefined {
  if (!address || address === '/' || address === '/?host=1') return undefined
  if (address === '/settings/mesh' || address === '/settings/nodes') return { kind: 'mesh' }
  if (address === '/settings/topology') return { kind: 'mesh-topology' }
  const shareMatch = sharePathPattern.exec(address)
  if (shareMatch) return { kind: 'guest-share', shareId: shareMatch[1]! }
  if (!address.startsWith(managerPathPrefix) || address.length > 8192) return unavailable
  try {
    const rest = address.slice(managerPathPrefix.length)
    const mark = rest.indexOf('?')
    const parts = (mark < 0 ? rest : rest.slice(0, mark)).split('/').map(decodeURIComponent)
    const [kind, id, leaf, fourth] = parts
    if (kind === 'app') {
      if (parts.length !== 3 || !id || !safeId(id) || !leaf || !safeId(leaf)) return unavailable
      const values = mark < 0 ? new URLSearchParams() : new URLSearchParams(rest.slice(mark + 1))
      const sources = values.getAll('source')
      let sourceKey: string | undefined
      if (sources.length > 1) return unavailable
      if (sources.length === 1) {
        const candidate = sources[0]!
        if (!/^[a-f0-9]{64}$/u.test(candidate)) return unavailable
        sourceKey = candidate
      }
      const params: Record<string, CordisXJsonScalar> = Object.create(null)
      for (const [key, raw] of values) {
        if (key === 'source') continue
        const name = key.slice(2)
        if (!key.startsWith('p.') || !field.test(name) || Object.hasOwn(params, name)) return unavailable
        const value: unknown = JSON.parse(raw)
        if (!scalar(value)) return unavailable
        params[name] = value
      }
      if (Object.keys(params).length > 20) return unavailable
      const reference: CordisXRouteReference = Object.keys(params).length ? { id: leaf, params } : { id: leaf }
      return sourceKey === undefined
        ? { kind: 'manager-content', id, reference }
        : { kind: 'manager-content', id, sourceKey, reference }
    }
    if (parts.length === 1 && kind === 'model-services' && mark >= 0) {
      const values = new URLSearchParams(rest.slice(mark + 1))
      const subValues = values.getAll('subscription')
      if (values.size === 1 && subValues.length === 1 && /^[a-z0-9-]+:[\w@.:-]{1,128}$/u.test(subValues[0]!)) {
        return { kind: 'primary', page: 'model-services' }
      }
      return unavailable
    }
    if (mark >= 0) return unavailable
    if (parts.length === 1) {
      if (includes(primary, kind)) return { kind: 'primary', page: kind }
      if (includes(single, kind)) return { kind }
      if (kind === 'nodes') return { kind: 'mesh' }
      if (kind === 'topology' || kind === 'mesh-topology') return { kind: 'mesh-topology' }
      if (kind === 'access-sharing') return { kind: 'web-access' }
      if (kind === 'notifications') return { kind: 'notification-rules' }
      if (kind === 'add-source') return { kind: 'marketplace-source-edit' }
    }
    if (!id || id.length > 1024 || /[\p{Cc}]/u.test(id)) return unavailable
    if (parts.length === 2) {
      if (kind === 'mesh' && id === 'nodes') return { kind: 'mesh' }
      if (kind === 'mesh' && id === 'add') return { kind: 'mesh-add', from: 'mesh' }
      if (kind === 'mesh' && id === 'topology') return { kind: 'mesh-topology' }
      if (kind === 'model-usage' && id === 'pricing') return { kind: 'model-usage-pricing' }
      if (kind === 'model-services' && id === 'defaults') return { kind: 'model-defaults' }
      if (kind === 'model-services' && safeId(id)) return { kind: 'model-service-detail', providerId: id }
      if (kind === 'point' && safeId(id)) return { kind: 'extension-point', pointId: id }
      if ((kind === 'route' || kind === 'page') && safeId(id)) return { kind, qualifiedId: id }
      if (kind === 'catalog') return { kind: 'marketplace-plugin', identity: id }
      if (kind === 'auth-providers' && id === 'policy') return { kind: 'auth-global-policy' }
      if (kind === 'auth-providers' && safeId(id)) return { kind: 'auth-provider', providerId: id }
      if (kind === 'accounts' && safeId(id)) return { kind: 'account-detail', accountId: id }
      if (kind === 'roles' && safeId(id)) return { kind: 'role-detail', roleId: id }
      if (kind === 'api-keys' && safeId(id)) return { kind: 'api-key-detail', keyId: id }
    }
    if (parts.length === 3 && safeId(id)) {
      if (kind === 'plugin' && includes(pluginPages, leaf)) return { kind, pluginId: id, page: leaf }
      if (kind === 'bundle' && includes(bundlePages, leaf)) return { kind: 'plugin-bundle', bundleId: id, page: leaf }
      if (kind === 'mesh' && id === 'nodes' && leaf && safeId(leaf)) return { kind: 'mesh-node', nodeId: leaf }
      if (kind === 'mesh' && id === 'add' && leaf === 'settings') {
        return { kind: 'mesh-discovery-settings', from: 'mesh' }
      }
      if (kind === 'mesh' && id === 'topology' && leaf === 'add') {
        return { kind: 'mesh-add', from: 'mesh-topology' }
      }
      if (kind === 'accounts' && (leaf === 'overview' || leaf === 'permissions')) {
        return { kind: 'account-detail', accountId: id, tab: leaf }
      }
    }
    if (parts.length === 4 && kind === 'mesh' && id === 'topology' && leaf === 'add' && fourth === 'settings') {
      return { kind: 'mesh-discovery-settings', from: 'mesh-topology' }
    }
    if (parts.length === 4 && kind === 'mesh' && id === 'topology' && leaf === 'nodes' && fourth && safeId(fourth)) {
      return { kind: 'mesh-node', nodeId: fourth, from: 'mesh-topology' }
    }
  } catch { /* Malformed escape, parameter or locator. */ }
  return unavailable
}

/** A closed GET/HEAD document namespace; API and static files use their own handlers. */
export function isManagerDocumentAddress(address: string): boolean {
  if (address === '/' || address === '/?host=1' || address === '/manager/unavailable') return true
  if (sharePathPattern.test(address)) return true
  const route = readManagerAddress(address)
  return route !== undefined && route.kind !== 'unavailable'
}
