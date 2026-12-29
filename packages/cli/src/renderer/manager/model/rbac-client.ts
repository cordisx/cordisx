import { useEffect, useState } from 'react'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import {
  type EffectivePermissionsSnapshot,
  type EvaluatedPermissionPolicy,
  evaluateEffectivePermissions,
  evaluateFromSnapshot,
} from '../../../rbac-evaluator.js'
import type { ManagerSettingsNavigationItemSnapshot, ManagerSnapshot } from '../../manager.js'
import type { ManagerRoute } from './routes.js'

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

const listeners = new Set<() => void>()
let cachedSnapshot: EffectivePermissionsSnapshot | undefined
let hydrationStartedForWindow: WeakSet<Window> = new WeakSet()

function emitPermissionChange(): void {
  for (const listener of listeners) listener()
}

export function resetManagerPermissionsClientCache(): void {
  cachedSnapshot = undefined
  hydrationStartedForWindow = new WeakSet()
}

export function setManagerPermissionsSnapshot(snapshot: EffectivePermissionsSnapshot | undefined): void {
  cachedSnapshot = snapshot
  emitPermissionChange()
}

function deriveInitialPolicyFromWindow(win: Window | null | undefined): EvaluatedPermissionPolicy {
  if (cachedSnapshot) return evaluateFromSnapshot(cachedSnapshot)
  const principal = (win as PrincipalWindow | null | undefined)?.__cordisxSessionPrincipalV1
  if (!principal) return evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
  if (principal.permissions) return evaluateFromSnapshot(principal.permissions)
  if (principal.mode === 'owner') return evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
  if (principal.mode === 'guest-readonly') {
    return evaluateEffectivePermissions({
      isAdmin: false,
      roleId: 'guest',
      role: { allow: ['plugin:conversations:access', 'plugin:conversations:page:*'], deny: [] },
    })
  }
  return evaluateEffectivePermissions({
    isAdmin: principal.account?.role === 'admin',
    roleId: principal.account?.role ?? 'viewer',
  })
}

export function localPluginPageId(owner: string, itemId: string): string {
  return itemId.startsWith(`${owner}:`) ? itemId.slice(owner.length + 1) : itemId
}

/** Filter contributed App Rail / Settings plugin items against the account's effective permissions. */
export function filterNavigationItemsByPolicy<
  T extends Pick<ManagerSettingsNavigationItemSnapshot, 'id' | 'owner'>,
>(
  items: readonly T[],
  policy: EvaluatedPermissionPolicy,
): readonly T[] {
  if (policy.isAdmin) return items
  return items.filter(item => policy.canAccessPluginPage(item.owner, localPluginPageId(item.owner, item.id)))
}

/** Determine whether a built-in or plugin Manager route is permitted for the active policy. */
export function canAccessManagerRoute(
  route: ManagerRoute,
  policy: EvaluatedPermissionPolicy,
  snapshot?: ManagerSnapshot,
): boolean {
  if (policy.isAdmin) return true
  if (route.kind === 'guest-share' || route.kind === 'unavailable') return true
  if (
    route.kind === 'appearance' || route.kind === 'shortcuts' || route.kind === 'model-defaults'
    || route.kind === 'notification-rules' || route.kind === 'about-acknowledgements'
  ) {
    return true
  }
  if (route.kind === 'api-keys' || route.kind === 'api-key-detail' || route.kind === 'pane-observability') {
    return policy.roleId !== 'guest'
  }
  if (
    route.kind === 'accounts'
    || route.kind === 'account-detail'
    || route.kind === 'roles'
    || route.kind === 'role-detail'
    || route.kind === 'auth-providers'
    || route.kind === 'auth-provider'
    || route.kind === 'auth-global-policy'
  ) {
    return policy.can('host.accounts.manage')
  }
  if (route.kind === 'share-links') {
    return policy.can('host.shares.manage') || policy.can('host.accounts.manage')
  }
  if (route.kind === 'web-access') {
    return policy.can('host.settings.platform') || policy.can('host.accounts.manage')
  }
  if (
    route.kind === 'mesh' || route.kind === 'mesh-topology' || route.kind === 'mesh-node'
    || route.kind === 'mesh-add' || route.kind === 'mesh-discovery-settings'
  ) {
    return policy.can('host.mesh.manage') || policy.can('host.settings.platform')
  }
  if (route.kind === 'model-usage') {
    return policy.can('host.usage.read') || policy.can('host.models.manage')
  }
  if (
    route.kind === 'model-connection-create' || route.kind === 'model-service-detail'
    || route.kind === 'chat-execution' || route.kind === 'model-usage-pricing'
  ) {
    return policy.can('host.models.manage')
  }
  if (
    route.kind === 'marketplace-plugin'
    || route.kind === 'marketplace-sources'
    || route.kind === 'marketplace-source-edit'
  ) {
    return policy.can('host.plugins.manage')
  }
  if (route.kind === 'plugin') {
    return policy.can('host.plugins.manage')
      || policy.canReadPluginConfig(route.pluginId)
      || policy.canManagePluginPermissions(route.pluginId)
  }
  if (route.kind === 'plugin-bundle') {
    return policy.can('host.plugins.manage')
  }
  if (route.kind === 'permission') {
    return policy.canManagePluginPermissions(route.pluginId)
  }
  if (route.kind === 'extension-point' || route.kind === 'route' || route.kind === 'page') {
    return policy.can('host.plugins.manage')
  }
  if (route.kind === 'manager-content') {
    const item = snapshot?.settingsNavigationItems?.find(candidate => candidate.id === route.id)
    if (!item) {
      const colonIndex = route.id.indexOf(':')
      if (colonIndex > 0) {
        const pluginId = route.id.slice(0, colonIndex)
        const pageId = route.id.slice(colonIndex + 1)
        return policy.canAccessPluginPage(pluginId, pageId)
      }
      return true
    }
    return policy.canAccessPluginPage(item.owner, localPluginPageId(item.owner, item.id))
  }
  if (route.kind === 'primary') {
    if (route.page === 'about') return true
    if (route.page === 'model-services') return policy.can('host.models.manage')
    if (route.page === 'plugins' || route.page === 'plugin-bundles') {
      return policy.can('host.plugins.manage')
        || policy.hasAnyPluginConfigAccess()
        || policy.hasAnyPluginPermissionAccess()
    }
    if (route.page === 'marketplace' || route.page === 'extension-points' || route.page === 'routes') {
      return policy.can('host.plugins.manage')
    }
  }
  return true
}

/** Reactive client RBAC hook hydrated from `window.__cordisxSessionPrincipalV1` and `/api/auth/me`. */
export function useManagerPermissions(win?: Window | null): EvaluatedPermissionPolicy {
  const targetWin = win ?? (typeof window !== 'undefined' ? window : null)
  const [policy, setPolicy] = useState<EvaluatedPermissionPolicy>(() => deriveInitialPolicyFromWindow(targetWin))

  useEffect(() => {
    const sync = () => setPolicy(deriveInitialPolicyFromWindow(targetWin))
    sync()
    listeners.add(sync)
    return () => {
      listeners.delete(sync)
    }
  }, [targetWin])

  useEffect(() => {
    if (!targetWin || hydrationStartedForWindow.has(targetWin)) return
    const principal = (targetWin as PrincipalWindow).__cordisxSessionPrincipalV1
    if (principal?.mode === 'guest-readonly') return
    if (typeof targetWin.fetch !== 'function') return
    // Only hydrate from `/api/auth/me` when running on an HTTP(S) Host Web Manager surface.
    const protocol = targetWin.location?.protocol
    if (protocol !== 'http:' && protocol !== 'https:') return
    hydrationStartedForWindow.add(targetWin)
    let cancelled = false
    void (async () => {
      try {
        const res = await targetWin.fetch('/api/auth/me', { credentials: 'same-origin' })
        if (!res.ok || cancelled) return
        const data = await res.json() as { readonly permissions?: EffectivePermissionsSnapshot }
        if (!cancelled && data?.permissions && typeof data.permissions === 'object') {
          setManagerPermissionsSnapshot(data.permissions)
        }
      } catch {
        // Offline or unit-test environment falls back cleanly to initial principal policy.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [targetWin])

  return policy
}
