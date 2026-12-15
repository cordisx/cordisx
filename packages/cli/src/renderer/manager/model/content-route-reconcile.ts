import type { ManagerSnapshot } from '../../manager.js'
import type { ManagerRoute } from './routes.js'

export const LOCAL_DEV_CONTENT_SETTLE_GRACE_MS = 2_000
export const DEV_PERMISSION_REVIEW_GRACE_MS = 8_000
export const PLUGIN_TRANSITION_WAIT_MAX_MS = 15_000

const TERMINAL_PLUGIN_STATUSES = new Set([
  'blocked',
  'permission-blocked',
  'configured-disabled',
  'failed',
  'disabling',
  'uninstalling',
  'rollback-failed',
])

const TRANSITIONING_PLUGIN_STATUSES = new Set([
  'installing',
  'updating',
  'reloading',
  'enabling',
  'rolling-back',
  'pending-activation',
])

export interface ManagerContentRouteReconcileContext {
  readonly snapshot?: Pick<ManagerSnapshot, 'plugins' | 'localDevelopment'> | undefined
  readonly managementSnapshot?:
    | Pick<import('../../../management/contracts.js').PluginManagementSnapshot, 'plugins'>
    | undefined
  readonly knownOwner?: string | undefined
  readonly previouslyAuthorized?: boolean | undefined
  readonly recentlyTransitioned?: boolean | undefined
  readonly developmentReloadSessionActive?: boolean | undefined
  readonly standaloneDevProbePending?: boolean | undefined
  readonly allowSettlingGrace?: boolean | undefined
  readonly allowPermissionGrace?: boolean | undefined
  readonly allowTransitionWait?: boolean | undefined
}

export function resolveManagerContentOwner(
  routeId: string,
  context: ManagerContentRouteReconcileContext,
): string | undefined {
  if (context.knownOwner !== undefined) return context.knownOwner
  const matchedPlugin = context.snapshot?.plugins.find(plugin => routeId.startsWith(`${plugin.id}:`))
  if (matchedPlugin !== undefined) return matchedPlugin.id
  const matchedLocalDev = context.snapshot?.localDevelopment?.find(entry => routeId.startsWith(`${entry.pluginId}:`))
  if (matchedLocalDev !== undefined) return matchedLocalDev.pluginId
  const matchedManagement = context.managementSnapshot?.plugins.find(plugin => routeId.startsWith(`${plugin.id}:`))
  if (matchedManagement !== undefined) return matchedManagement.id
  const separator = routeId.indexOf(':')
  return separator > 0 ? routeId.slice(0, separator) : undefined
}

export function isOwnerTransitioning(
  owner: string,
  snapshot: Pick<ManagerSnapshot, 'plugins' | 'localDevelopment'> | undefined,
  managementSnapshot: Pick<import('../../../management/contracts.js').PluginManagementSnapshot, 'plugins'> | undefined,
): boolean {
  const plugin = snapshot?.plugins.find(candidate => candidate.id === owner)
  const managementPlugin = managementSnapshot?.plugins.find(candidate => candidate.id === owner)
  const localDev = snapshot?.localDevelopment?.find(candidate => candidate.pluginId === owner)
    ?? plugin?.development
  return localDev?.state === 'building'
    || (plugin !== undefined && TRANSITIONING_PLUGIN_STATUSES.has(plugin.status))
    || (managementPlugin !== undefined && TRANSITIONING_PLUGIN_STATUSES.has(managementPlugin.status))
}

export function classifyTransientLocalDevelopmentContentGap(
  routeId: string,
  context: ManagerContentRouteReconcileContext | undefined,
): 'active-transition' | 'settling-grace' | undefined {
  if (context === undefined) return undefined
  const owner = resolveManagerContentOwner(routeId, context)
  if (owner === undefined) return undefined
  const plugin = context.snapshot?.plugins.find(candidate => candidate.id === owner)
  const managementPlugin = context.managementSnapshot?.plugins.find(candidate => candidate.id === owner)
  const localDev = context.snapshot?.localDevelopment?.find(candidate => candidate.pluginId === owner)
    ?? plugin?.development
  if (localDev?.state === 'failed') return undefined
  if (plugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(plugin.status)) return undefined
  if (managementPlugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(managementPlugin.status)) return undefined
  const isLocalDev = localDev?.origin === 'local-dev' || plugin?.developmentReloadAvailable === true
  const hasDevRecoverySignal = isLocalDev
    || context.recentlyTransitioned === true
    || context.developmentReloadSessionActive === true
    || context.standaloneDevProbePending === true
  if (plugin === undefined && localDev === undefined && managementPlugin === undefined) {
    return hasDevRecoverySignal && context.allowSettlingGrace === true ? 'settling-grace' : undefined
  }
  if (isOwnerTransitioning(owner, context.snapshot, context.managementSnapshot)) {
    return context.allowTransitionWait === false ? undefined : 'active-transition'
  }
  if (!hasDevRecoverySignal) return undefined
  return context.allowSettlingGrace === true ? 'settling-grace' : undefined
}

export function classifyTransientPermissionReviewHold(
  context: ManagerContentRouteReconcileContext | undefined,
  owner: string,
): 'active-transition' | 'permission-settling-grace' | undefined {
  if (context === undefined) return undefined
  const plugin = context.snapshot?.plugins.find(candidate => candidate.id === owner)
  const managementPlugin = context.managementSnapshot?.plugins.find(candidate => candidate.id === owner)
  const localDev = context.snapshot?.localDevelopment?.find(candidate => candidate.pluginId === owner)
    ?? plugin?.development
  if (localDev?.state === 'failed') return undefined
  if (plugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(plugin.status)) return undefined
  if (managementPlugin !== undefined && TERMINAL_PLUGIN_STATUSES.has(managementPlugin.status)) return undefined
  if (isOwnerTransitioning(owner, context.snapshot, context.managementSnapshot)) {
    return context.allowTransitionWait === false ? undefined : 'active-transition'
  }
  const isLocalDev = localDev?.origin === 'local-dev' || plugin?.developmentReloadAvailable === true
  const hasTransientDevPermissionSignal = context.recentlyTransitioned === true
    || context.standaloneDevProbePending === true
    || ((context.developmentReloadSessionActive === true || isLocalDev) && context.previouslyAuthorized === true)
  if (!hasTransientDevPermissionSignal) return undefined
  const allowPermissionGrace = context.allowPermissionGrace ?? context.allowSettlingGrace
  return allowPermissionGrace === true ? 'permission-settling-grace' : undefined
}

export function reconcileManagerContentRoute(
  route: ManagerRoute,
  items: ManagerSnapshot['settingsNavigationItems'],
  context?: ManagerContentRouteReconcileContext,
): ManagerRoute | undefined {
  if (route.kind !== 'manager-content' || route.sourceKey !== undefined) return undefined
  const item = items?.find(candidate => candidate.id === route.id)
  if (item === undefined) {
    return classifyTransientLocalDevelopmentContentGap(route.id, context) === undefined
      ? { kind: 'primary', page: 'plugins' }
      : undefined
  }
  if (item.permissionReview === undefined) return undefined
  if (classifyTransientPermissionReviewHold(context, item.owner) !== undefined) {
    return undefined
  }
  return {
    kind: 'permission',
    pluginId: item.owner,
    capability: item.permissionReview.capability,
    fingerprint: item.permissionReview.fingerprint,
  }
}
