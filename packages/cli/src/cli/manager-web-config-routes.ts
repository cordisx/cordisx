import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CONFIG_KEY_PATTERN,
  CONFIG_NAMESPACE_PATTERN,
  type LayeredConfigEngine,
  validatePlatformLayerMutation,
  validateUserLayerMutation,
} from '../config/layered-config.js'
import {
  isValidUserConfigAccountId,
  type PlatformConfigLayerStore,
  type UserConfigLayerStore,
} from '../config/layered-config-store.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'

const LAYERS_ROUTE = /^\/api\/config\/layers\/([^/]+)$/u
const USER_NAMESPACE_ROUTE = /^\/api\/config\/user\/([^/]+)$/u
const USER_KEY_ROUTE = /^\/api\/config\/user\/([^/]+)\/([^/]+)$/u
const PLATFORM_NAMESPACE_ROUTE = /^\/api\/config\/platform\/([^/]+)$/u

/**
 * Handle authenticated multi-layer configuration routes:
 * - `GET    /api/config/layers/:namespace`
 * - `PUT    /api/config/user/:namespace`
 * - `DELETE /api/config/user/:namespace/:key`
 * - `PUT    /api/config/platform/:namespace` (admin / `host.settings.platform` only)
 */
export async function handleAuthenticatedLayeredConfigRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
  readonly engine?: LayeredConfigEngine
  readonly platformStore?: PlatformConfigLayerStore
  readonly userStore?: UserConfigLayerStore
}): Promise<boolean> {
  const { request, response, url, principal, policy, engine, platformStore, userStore } = input
  if (!url.pathname.startsWith('/api/config/')) return false

  if (isGuestPrincipal(principal)) {
    managerWebJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  if (!engine || !platformStore || !userStore) {
    managerWebJson(response, 503, { error: 'CONFIG_STORE_UNAVAILABLE' })
    return true
  }

  const accountId = principal.accountId
  const teamId = url.searchParams.get('teamId')?.trim() || undefined
  const canManagePlatform = policy.isAdmin || policy.can('host.settings.platform')

  const layersMatch = LAYERS_ROUTE.exec(url.pathname)
  if (layersMatch) {
    if (request.method !== 'GET') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const namespace = decodeURIComponent(layersMatch[1]!)
    if (!CONFIG_NAMESPACE_PATTERN.test(namespace)) {
      managerWebJson(response, 400, { error: 'INVALID_NAMESPACE' })
      return true
    }
    const resolved = await engine.resolve({
      namespace,
      accountId,
      ...(teamId ? { teamId } : {}),
    })
    if (!resolved) {
      managerWebJson(response, 404, { error: 'UNKNOWN_NAMESPACE' })
      return true
    }
    managerWebJson(response, 200, { ...resolved, canManagePlatform })
    return true
  }

  const userNamespaceMatch = USER_NAMESPACE_ROUTE.exec(url.pathname)
  if (userNamespaceMatch) {
    if (request.method !== 'PUT' && request.method !== 'PATCH') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const namespace = decodeURIComponent(userNamespaceMatch[1]!)
    const spec = engine.getNamespaceSpec(namespace)
    if (!spec) {
      managerWebJson(response, 404, { error: 'UNKNOWN_NAMESPACE' })
      return true
    }
    if (!isValidUserConfigAccountId(accountId)) {
      managerWebJson(response, 400, { error: 'INVALID_ACCOUNT_ID' })
      return true
    }
    const body = managerWebObject(await managerWebBody(request))
    const rawValues = managerWebObject(body?.values ?? body)
    if (!rawValues) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const current = await engine.resolve({
      namespace,
      accountId,
      ...(teamId ? { teamId } : {}),
    })
    if (!current) {
      managerWebJson(response, 404, { error: 'UNKNOWN_NAMESPACE' })
      return true
    }
    const validation = validateUserLayerMutation({
      spec,
      currentResolution: current,
      values: rawValues,
    })
    if (!validation.ok) {
      managerWebJson(response, validation.status, {
        error: validation.error,
        key: validation.key,
        message: validation.message,
      })
      return true
    }
    await userStore.setUserValues(accountId, namespace, validation.normalized)
    const updated = await engine.resolve({
      namespace,
      accountId,
      ...(teamId ? { teamId } : {}),
    })
    managerWebJson(response, 200, { ...updated, canManagePlatform })
    return true
  }

  const userKeyMatch = USER_KEY_ROUTE.exec(url.pathname)
  if (userKeyMatch) {
    if (request.method !== 'DELETE') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const namespace = decodeURIComponent(userKeyMatch[1]!)
    const key = decodeURIComponent(userKeyMatch[2]!)
    const spec = engine.getNamespaceSpec(namespace)
    if (!spec) {
      managerWebJson(response, 404, { error: 'UNKNOWN_NAMESPACE' })
      return true
    }
    if (!CONFIG_KEY_PATTERN.test(key) || !isValidUserConfigAccountId(accountId)) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    await userStore.deleteUserKey(accountId, namespace, key)
    const updated = await engine.resolve({
      namespace,
      accountId,
      ...(teamId ? { teamId } : {}),
    })
    managerWebJson(response, 200, { ...updated, canManagePlatform })
    return true
  }

  const platformMatch = PLATFORM_NAMESPACE_ROUTE.exec(url.pathname)
  if (platformMatch) {
    if (!canManagePlatform) {
      managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.settings.platform' })
      return true
    }
    if (request.method !== 'PUT' && request.method !== 'PATCH') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const namespace = decodeURIComponent(platformMatch[1]!)
    const spec = engine.getNamespaceSpec(namespace)
    if (!spec) {
      managerWebJson(response, 404, { error: 'UNKNOWN_NAMESPACE' })
      return true
    }
    const body = managerWebObject(await managerWebBody(request))
    if (!body) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    let normalizedValues: Readonly<Record<string, unknown>> | undefined
    if (body.values !== undefined) {
      const rawValues = managerWebObject(body.values)
      if (!rawValues) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const validation = validatePlatformLayerMutation({ spec, values: rawValues })
      if (!validation.ok) {
        managerWebJson(response, validation.status, {
          error: validation.error,
          key: validation.key,
          message: validation.message,
        })
        return true
      }
      normalizedValues = validation.normalized
    }
    let lockedKeys: readonly string[] | undefined
    if (body.lockedKeys !== undefined) {
      if (
        !Array.isArray(body.lockedKeys)
        || !body.lockedKeys.every(k => typeof k === 'string' && CONFIG_KEY_PATTERN.test(k))
      ) {
        managerWebJson(response, 400, {
          error: 'INVALID_REQUEST',
          message: 'lockedKeys must be an array of valid config keys',
        })
        return true
      }
      lockedKeys = body.lockedKeys as string[]
    }
    let unsetKeys: readonly string[] | undefined
    if (body.unsetKeys !== undefined) {
      if (
        !Array.isArray(body.unsetKeys)
        || !body.unsetKeys.every(k => typeof k === 'string' && CONFIG_KEY_PATTERN.test(k))
      ) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      unsetKeys = body.unsetKeys as string[]
    }
    if (normalizedValues === undefined && lockedKeys === undefined && unsetKeys === undefined) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    await platformStore.setNamespace(namespace, {
      ...(normalizedValues !== undefined ? { values: normalizedValues } : {}),
      ...(unsetKeys !== undefined ? { unsetKeys } : {}),
      ...(lockedKeys !== undefined ? { lockedKeys } : {}),
    })
    const updated = await engine.resolve({
      namespace,
      accountId,
      ...(teamId ? { teamId } : {}),
    })
    managerWebJson(response, 200, { ...updated, canManagePlatform })
    return true
  }

  managerWebJson(response, 404, { error: 'NOT_FOUND' })
  return true
}
