import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { type ApiKeyAuthResult, ApiKeyStore, authenticateApiKeyRequest } from '../auth/api-keys.js'
import { BrandingIconStore } from '../config/branding-icon-store.js'
import type { ConfigLayerProvider } from '../config/layered-config.js'
import { createHostLayeredConfigSystem } from '../config/layered-config-store.js'
import { PaneObservabilityService } from '../pane-observability/index.js'
import type { ShellProjection } from '../independent-manager/shell-projection-contract.js'
import { rendererManagementWrite } from '../management/renderer-operation-mode.js'
import { platformObservation } from '../platform-observation.js'
import {
  type AccountPermissionPolicy,
  type EvaluatedPermissionPolicy,
  evaluateEffectivePermissions,
  ROLE_ID_PATTERN,
  sanitizeAccountPermissionPolicy,
  sanitizePermissionScopeList,
} from '../rbac-policy.js'
import type { ManagerAccountStore } from './manager-account-store.js'
import {
  evaluateGuestRendererBinding,
  GUEST_ALLOWED_PLUGIN_IDS,
  type GuestBindingDecision,
  isAdminPrincipal,
  isGuestPrincipal,
  type ManagerPrincipal,
} from './manager-auth-principal.js'
import { discoverDynamicPermissionCatalog } from './manager-permission-catalog.js'
import { ManagerRbacStore } from './manager-rbac-store.js'
import { handleAuthenticatedApiKeyRoutes } from './manager-web-api-key-routes.js'
import { handleAuthenticatedBrandingRoutes } from './manager-web-branding-routes.js'
import { handleAuthenticatedLayeredConfigRoutes } from './manager-web-config-routes.js'
import { handleAuthenticatedPaneObservabilityRoutes } from './manager-web-pane-observability-routes.js'
import { resolveShellRequestLocale } from './manager-shell-projection.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Resolve the live effective RBAC policy for a `ManagerPrincipal`.
 * Always reads fresh account & role definitions when stores are available
 * so permission edits apply immediately without stale caches.
 */
export async function resolvePrincipalPolicy(
  principal: ManagerPrincipal,
  stores: {
    readonly accountStore?: ManagerAccountStore
    readonly rbacStore?: ManagerRbacStore
  },
): Promise<EvaluatedPermissionPolicy> {
  if (isGuestPrincipal(principal)) {
    return evaluateEffectivePermissions({
      isAdmin: false,
      roleId: 'guest',
      role: {
        allow: [...GUEST_ALLOWED_PLUGIN_IDS].map(id => `plugin:${id}:access`).concat(
          [...GUEST_ALLOWED_PLUGIN_IDS].map(id => `plugin:${id}:page:*`),
        ),
        deny: [],
      },
    })
  }
  if (principal.accountId === 'local-owner') {
    return evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
  }
  const storedAccount = stores.accountStore ? await stores.accountStore.getAccount(principal.accountId) : undefined
  const roleId = storedAccount?.role ?? principal.role
  if (roleId === 'admin' || (!storedAccount && isAdminPrincipal(principal))) {
    return evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
  }
  const roleDef = stores.rbacStore ? await stores.rbacStore.getRole(roleId) : undefined
  const accountPolicy: AccountPermissionPolicy | undefined = storedAccount?.policy
  return evaluateEffectivePermissions({
    isAdmin: false,
    roleId,
    ...(roleDef ? { role: roleDef } : {}),
    ...(accountPolicy ? { accountPolicy } : {}),
  })
}

/** Deterministic cache key for `ManagerRendererBootstrapCache` preventing cross-policy bundle leakage. */
export function policyBootstrapFilterKey(principal: ManagerPrincipal, policy: EvaluatedPermissionPolicy): string {
  if (isGuestPrincipal(principal)) {
    return `guest:${[...GUEST_ALLOWED_PLUGIN_IDS].sort().join(',')}`
  }
  if (policy.isAdmin || policy.isUnrestrictedPluginAccess()) return '*'
  const digest = createHash('sha256')
    .update(JSON.stringify({ roleId: policy.roleId, allow: policy.allow, deny: policy.deny }))
    .digest('hex')
    .slice(0, 16)
  return `rbac:${digest}`
}

function extractPluginIdFromPermissionDecision(decision: Record<string, unknown> | undefined): string | undefined {
  if (!decision) return undefined
  if (typeof decision.pluginId === 'string' && decision.pluginId.trim()) return decision.pluginId.trim()
  const key = asObject(decision.key)
  const identity = asObject(key?.identity)
  if (typeof identity?.pluginId === 'string' && identity.pluginId.trim()) return identity.pluginId.trim()
  const target = asObject(decision.target)
  if (typeof target?.pluginId === 'string' && target.pluginId.trim()) return target.pluginId.trim()
  return undefined
}

export type RouteAuthorizationResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly requiredScope: string }

/**
 * Fail-closed server-side authorization for sensitive management & configuration HTTP routes.
 * Non-admin accounts (`member`, `viewer`, custom roles) are denied by default unless granted
 * the exact capability (or plugin-scoped capability where applicable).
 */
export function authorizeServiceRoute(
  policy: EvaluatedPermissionPolicy,
  pathname: string,
  input?: Record<string, unknown>,
): RouteAuthorizationResult {
  if (policy.isAdmin) return { allowed: true }

  if (pathname === '/api/management') {
    return policy.can('host.plugins.manage')
      ? { allowed: true }
      : { allowed: false, requiredScope: 'host.plugins.manage' }
  }

  if (pathname === '/api/catalog') {
    return policy.can('host.plugins.manage')
      ? { allowed: true }
      : { allowed: false, requiredScope: 'host.plugins.manage' }
  }

  if (pathname === '/api/plugin-configuration') {
    const action = typeof input?.action === 'string' ? input.action : 'update'
    const pluginId = typeof input?.pluginId === 'string' ? input.pluginId.trim() : ''
    const isRead = action === 'read' || action === 'services'
    if (pluginId) {
      const ok = isRead ? policy.canReadPluginConfig(pluginId) : policy.canWritePluginConfig(pluginId)
      return ok
        ? { allowed: true }
        : {
          allowed: false,
          requiredScope: isRead ? `plugin:${pluginId}:config:read` : `plugin:${pluginId}:config:write`,
        }
    }
    return policy.can('host.plugins.config')
      ? { allowed: true }
      : { allowed: false, requiredScope: 'host.plugins.config' }
  }

  if (pathname === '/api/permission-review') {
    const pluginId = extractPluginIdFromPermissionDecision(asObject(input?.decision))
    if (pluginId && policy.canManagePluginPermissions(pluginId)) return { allowed: true }
    return policy.can('host.plugins.permissions')
      ? { allowed: true }
      : {
        allowed: false,
        requiredScope: pluginId ? `plugin:${pluginId}:permissions:manage` : 'host.plugins.permissions',
      }
  }

  if (pathname === '/api/model-services' || pathname === '/api/model-preferences') {
    return policy.can('host.models.manage')
      ? { allowed: true }
      : { allowed: false, requiredScope: 'host.models.manage' }
  }

  if (pathname === '/api/channel-credentials' || pathname === '/api/managed-services') {
    return policy.can('host.channels.manage')
      ? { allowed: true }
      : { allowed: false, requiredScope: 'host.channels.manage' }
  }

  if (pathname === '/api/usage/overview' || pathname.startsWith('/api/usage/')) {
    return policy.can('host.usage.read')
      ? { allowed: true }
      : { allowed: false, requiredScope: 'host.usage.read' }
  }

  return { allowed: true }
}

/**
 * Fail-closed authorization for `/api/renderer/binding` calls across both guests and
 * authenticated non-admin accounts.
 */
export function authorizeRendererBinding(
  principal: ManagerPrincipal,
  policy: EvaluatedPermissionPolicy,
  channel: string,
  payload: string,
): GuestBindingDecision {
  if (isGuestPrincipal(principal)) {
    return evaluateGuestRendererBinding(principal, channel, payload)
  }
  if (policy.isAdmin) return { allowed: true }

  let parsed: Record<string, unknown> | undefined
  try {
    parsed = asObject(JSON.parse(payload))
  } catch {
    parsed = undefined
  }

  if (channel === 'channel-credentials') {
    return policy.can('host.channels.manage')
      ? { allowed: true }
      : { allowed: false, reason: 'RBAC_FORBIDDEN' }
  }

  if (channel === 'managed-service-ui') {
    const op = typeof parsed?.operation === 'string' ? parsed.operation : ''
    if (op === 'authenticate' || op === 'logout' || op === 'toggleAccount') {
      return policy.can('host.channels.manage')
        ? { allowed: true }
        : { allowed: false, reason: 'RBAC_FORBIDDEN' }
    }
    return { allowed: true }
  }

  if (channel === 'model-services') {
    const op = typeof parsed?.operation === 'string' ? parsed.operation : ''
    const isRead = op === 'read' || op === 'list' || op === 'snapshot'
    if (!isRead && !policy.can('host.models.manage')) {
      return { allowed: false, reason: 'RBAC_FORBIDDEN' }
    }
    return { allowed: true }
  }

  if (channel === 'plugin-management') {
    const isWrite = rendererManagementWrite(payload)
    if (isWrite !== false && !policy.can('host.plugins.manage')) {
      return { allowed: false, reason: 'RBAC_FORBIDDEN' }
    }
    return { allowed: true }
  }

  if (channel === 'permission-policy' || channel === 'permission-once') {
    const pluginId = typeof parsed?.pluginId === 'string' ? parsed.pluginId.trim() : undefined
    const allowed = pluginId
      ? policy.canManagePluginPermissions(pluginId)
      : policy.can('host.plugins.permissions')
    return allowed ? { allowed: true } : { allowed: false, reason: 'RBAC_FORBIDDEN' }
  }

  if (channel === 'desktop-package-config') {
    const pluginId = typeof parsed?.pluginId === 'string' ? parsed.pluginId.trim() : undefined
    const allowed = pluginId ? policy.canWritePluginConfig(pluginId) : policy.can('host.plugins.config')
    return allowed ? { allowed: true } : { allowed: false, reason: 'RBAC_FORBIDDEN' }
  }

  if (channel === 'service-config') {
    const op = typeof parsed?.operation === 'string' ? parsed.operation : ''
    if (op === 'mutate') {
      const allowed = policy.can('host.channels.manage') || policy.can('host.plugins.config')
      return allowed ? { allowed: true } : { allowed: false, reason: 'RBAC_FORBIDDEN' }
    }
    return { allowed: true }
  }

  if (channel === 'platform-tasks') {
    const isObservation = parsed !== undefined && platformObservation('platform-tasks', parsed.operation)
    if (!isObservation && !policy.can('host.tasks.write')) {
      return { allowed: false, reason: principal.role === 'viewer' ? 'VIEWER_READ_ONLY' : 'RBAC_FORBIDDEN' }
    }
    return { allowed: true }
  }

  return { allowed: true }
}

/** Filter a ShellProjection so restricted accounts never receive disallowed plugins or sub-pages. */
export function filterShellProjectionByPolicy(
  projection: ShellProjection | undefined,
  policy: EvaluatedPermissionPolicy,
): ShellProjection | undefined {
  if (!projection || policy.isAdmin) return projection

  const localPageId = (owner: string, id: string): string =>
    id.startsWith(`${owner}:`) ? id.slice(owner.length + 1) : id

  const settingsNavigationItems = projection.settingsNavigationItems.filter(item =>
    policy.canAccessPluginPage(item.owner, localPageId(item.owner, item.id))
  )
  const routes = projection.routes.filter(route => {
    const pageId = route.page ?? route.id
    return policy.canAccessPluginPage(route.owner, pageId)
  })
  const pages = projection.pages.filter(page => policy.canAccessPluginPage(page.owner, page.id))
  const plugins = projection.plugins?.filter(plugin => policy.canAccessPlugin(plugin.id))

  return Object.freeze({
    ...projection,
    settingsNavigationItems: Object.freeze(settingsNavigationItems),
    routes: Object.freeze(routes),
    pages: Object.freeze(pages),
    ...(plugins !== undefined ? { plugins: Object.freeze(plugins) } : {}),
  })
}

/**
 * Handle authenticated `/api/rbac/*` and `/api/accounts/:id/policy` management routes.
 * Strictly requires `admin` OR `host.accounts.manage`.
 */
export async function handleAuthenticatedRbacRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly env?: NodeJS.ProcessEnv
  readonly accountStore?: ManagerAccountStore
  readonly rbacStore?: ManagerRbacStore
  readonly onAccountPolicyUpdated?: (accountId: string) => Promise<void>
}): Promise<boolean> {
  const { request, response, url, principal, policy } = input

  const accountPolicyMatch = /^\/api\/accounts\/([^/]+)\/policy$/u.exec(url.pathname)
  const isRbacPath = url.pathname === '/api/rbac/catalog'
    || url.pathname === '/api/rbac/roles'
    || url.pathname.startsWith('/api/rbac/roles/')

  if (!accountPolicyMatch && !isRbacPath) return false

  if (isGuestPrincipal(principal) || !policy.can('host.accounts.manage')) {
    managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.accounts.manage' })
    return true
  }

  if (url.pathname === '/api/rbac/catalog') {
    if (request.method !== 'GET') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const locale = resolveShellRequestLocale(request.headers['accept-language'])
    const [catalog, roles] = await Promise.all([
      discoverDynamicPermissionCatalog({
        homeDir: input.homeDir,
        profileId: input.profileId,
        locale,
        ...(input.env ? { env: input.env } : {}),
      }),
      input.rbacStore ? input.rbacStore.listRoles() : Promise.resolve([]),
    ])
    managerWebJson(response, 200, { catalog, roles })
    return true
  }

  if (url.pathname === '/api/rbac/roles') {
    if (!input.rbacStore) {
      managerWebJson(response, 503, { error: 'RBAC_STORE_UNAVAILABLE' })
      return true
    }
    if (request.method === 'GET') {
      const roles = await input.rbacStore.listRoles()
      managerWebJson(response, 200, { roles })
      return true
    }
    if (request.method === 'POST') {
      const body = managerWebObject(await managerWebBody(request))
      if (!body || typeof body.id !== 'string' || typeof body.label !== 'string') {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const allow = sanitizePermissionScopeList(body.allow)
      const deny = sanitizePermissionScopeList(body.deny)
      const saved = await input.rbacStore.upsertRole({
        id: body.id,
        label: body.label,
        ...(typeof body.labelEn === 'string' ? { labelEn: body.labelEn } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(typeof body.descriptionEn === 'string' ? { descriptionEn: body.descriptionEn } : {}),
        allow,
        deny,
      })
      if (!saved.ok) {
        const status = saved.error === 'immutable-role' ? 403 : saved.error === 'limit-reached' ? 409 : 400
        managerWebJson(response, status, { error: saved.error.toUpperCase().replaceAll('-', '_') })
        return true
      }
      managerWebJson(response, 201, { role: saved.role })
      return true
    }
    managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  const roleItemMatch = /^\/api\/rbac\/roles\/([^/]+)$/u.exec(url.pathname)
  if (roleItemMatch) {
    if (!input.rbacStore) {
      managerWebJson(response, 503, { error: 'RBAC_STORE_UNAVAILABLE' })
      return true
    }
    const roleId = decodeURIComponent(roleItemMatch[1]!)
    if (!ROLE_ID_PATTERN.test(roleId)) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    if (request.method === 'PUT' || request.method === 'PATCH') {
      const body = managerWebObject(await managerWebBody(request))
      if (!body) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const existing = await input.rbacStore.getRole(roleId)
      const label = typeof body.label === 'string' && body.label.trim()
        ? body.label
        : existing?.label ?? roleId
      const allow = body.allow !== undefined ? sanitizePermissionScopeList(body.allow) : (existing?.allow ?? [])
      const deny = body.deny !== undefined ? sanitizePermissionScopeList(body.deny) : (existing?.deny ?? [])
      const saved = await input.rbacStore.upsertRole({
        id: roleId,
        label,
        ...(typeof body.labelEn === 'string'
          ? { labelEn: body.labelEn }
          : existing?.labelEn
          ? { labelEn: existing.labelEn }
          : {}),
        ...(typeof body.description === 'string'
          ? { description: body.description }
          : existing?.description
          ? { description: existing.description }
          : {}),
        ...(typeof body.descriptionEn === 'string'
          ? { descriptionEn: body.descriptionEn }
          : existing?.descriptionEn
          ? { descriptionEn: existing.descriptionEn }
          : {}),
        allow,
        deny,
      })
      if (!saved.ok) {
        const status = saved.error === 'immutable-role' ? 403 : 400
        managerWebJson(response, status, { error: saved.error.toUpperCase().replaceAll('-', '_') })
        return true
      }
      managerWebJson(response, 200, { role: saved.role })
      return true
    }
    if (request.method === 'DELETE') {
      const deleted = await input.rbacStore.deleteRole(roleId)
      if (!deleted.ok) {
        const status = deleted.error === 'builtin-role' ? 403 : deleted.error === 'not-found' ? 404 : 400
        managerWebJson(response, status, { error: deleted.error.toUpperCase().replaceAll('-', '_') })
        return true
      }
      managerWebJson(response, 200, { deleted: true, roleId })
      return true
    }
    managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  if (accountPolicyMatch) {
    if (!input.accountStore) {
      managerWebJson(response, 503, { error: 'ACCOUNT_STORE_UNAVAILABLE' })
      return true
    }
    const accountId = decodeURIComponent(accountPolicyMatch[1]!)
    if (request.method !== 'PUT' && request.method !== 'PATCH') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const body = managerWebObject(await managerWebBody(request))
    if (!body) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const role = typeof body.role === 'string' && ROLE_ID_PATTERN.test(body.role.trim())
      ? body.role.trim()
      : undefined
    if (role !== undefined && input.rbacStore) {
      const roleDef = await input.rbacStore.getRole(role)
      if (!roleDef) {
        managerWebJson(response, 400, { error: 'UNKNOWN_ROLE' })
        return true
      }
    }
    let policyPatch: AccountPermissionPolicy | null | undefined
    if (body.policy === null) {
      policyPatch = null
    } else if (body.policy !== undefined) {
      const sanitized = sanitizeAccountPermissionPolicy(body.policy)
      policyPatch = sanitized ?? null
    } else if (body.allow !== undefined || body.deny !== undefined) {
      const sanitized = sanitizeAccountPermissionPolicy({ allow: body.allow, deny: body.deny })
      policyPatch = sanitized ?? null
    }
    if (role === undefined && policyPatch === undefined) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const updated = await input.accountStore.updateAccount(accountId, {
      ...(role !== undefined ? { role } : {}),
      ...(policyPatch !== undefined ? { policy: policyPatch } : {}),
    })
    if (!updated) {
      managerWebJson(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    await input.onAccountPolicyUpdated?.(accountId)
    const effective = await resolvePrincipalPolicy(
      updated.role === 'admin'
        ? { kind: 'owner', accountId: updated.accountId, role: 'admin', displayName: updated.displayName }
        : { kind: 'member', accountId: updated.accountId, role: updated.role, displayName: updated.displayName },
      { accountStore: input.accountStore, ...(input.rbacStore ? { rbacStore: input.rbacStore } : {}) },
    )
    managerWebJson(response, 200, { account: updated, effective: effective.toSnapshot() })
    return true
  }

  return false
}

/**
 * Cohesive RBAC + Multi-Layer Config extension mounted into `createManagerWebAuthController`.
 * Keeps `manager-web-auth-controller.ts` focused on session/auth lifecycle while providing
 * policy resolution, RBAC CRUD routes, and layered config routes from one unit.
 */
export function createManagerWebGovernanceExtension(options: {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly env?: NodeJS.ProcessEnv
  readonly accountStore?: ManagerAccountStore
  readonly teamConfigLayerProvider?: ConfigLayerProvider
}) {
  const rbacStore = options.homeDir ? new ManagerRbacStore(options.homeDir) : undefined
  const brandingIconStore = options.homeDir ? new BrandingIconStore(options.homeDir) : undefined
  const apiKeyStore = options.homeDir ? new ApiKeyStore(options.homeDir) : undefined
  const layeredConfig = options.homeDir
    ? createHostLayeredConfigSystem({
      homeDir: options.homeDir,
      ...(options.teamConfigLayerProvider ? { teamProvider: options.teamConfigLayerProvider } : {}),
    })
    : undefined
  const paneObservability = options.homeDir && layeredConfig
    ? new PaneObservabilityService({
      homeDir: options.homeDir,
      engine: layeredConfig.engine,
      platformStore: layeredConfig.platformStore,
      userStore: layeredConfig.userStore,
    })
    : undefined
  const resolvePolicy = (principal: ManagerPrincipal): Promise<EvaluatedPermissionPolicy> =>
    resolvePrincipalPolicy(principal, {
      ...(options.accountStore ? { accountStore: options.accountStore } : {}),
      ...(rbacStore ? { rbacStore } : {}),
    })
  const authenticateApiKey = (request: IncomingMessage): Promise<ApiKeyAuthResult | undefined> =>
    authenticateApiKeyRequest({
      request,
      apiKeyStore,
      ...(options.accountStore ? { accountStore: options.accountStore } : {}),
      resolveOwnerPolicy: resolvePolicy,
    })
  return {
    rbacStore,
    apiKeyStore,
    layeredConfig,
    paneObservability,
    brandingIconStore,
    resolvePolicy,
    authenticateApiKey,
    async handleRoutes(input: {
      readonly request: IncomingMessage
      readonly response: ServerResponse
      readonly url: URL
      readonly principal: ManagerPrincipal
      readonly policy: EvaluatedPermissionPolicy
    }): Promise<boolean> {
      if (
        await handleAuthenticatedApiKeyRoutes({
          ...input,
          ...(apiKeyStore ? { apiKeyStore } : {}),
        })
      ) return true
      if (
        await handleAuthenticatedRbacRoutes({
          ...input,
          homeDir: options.homeDir,
          profileId: options.profileId,
          ...(options.env ? { env: options.env } : {}),
          ...(options.accountStore ? { accountStore: options.accountStore } : {}),
          ...(rbacStore ? { rbacStore } : {}),
        })
      ) return true
      if (
        await handleAuthenticatedBrandingRoutes({
          ...input,
          ...(layeredConfig
            ? {
              engine: layeredConfig.engine,
              platformStore: layeredConfig.platformStore,
              userStore: layeredConfig.userStore,
            }
            : {}),
          ...(brandingIconStore ? { iconStore: brandingIconStore } : {}),
        })
      ) return true
      if (
        await handleAuthenticatedPaneObservabilityRoutes({
          ...input,
          service: paneObservability,
        })
      ) return true
      return await handleAuthenticatedLayeredConfigRoutes({
        ...input,
        ...(layeredConfig
          ? {
            engine: layeredConfig.engine,
            platformStore: layeredConfig.platformStore,
            userStore: layeredConfig.userStore,
          }
          : {}),
      })
    },
  }
}
