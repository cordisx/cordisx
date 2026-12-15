import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ApiKeyKind, ApiKeyStore } from '../auth/api-keys.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'

const API_KEY_ITEM_ROUTE = /^\/api\/auth\/api-keys\/([^/]+)$/u

/** Build an ephemeral per-request session envelope for a verified API key request. */
export function createApiKeySession(keyId: string, principal: ManagerPrincipal) {
  return {
    id: `apikey_${keyId}`,
    principal,
    deadline: Date.now() + 60_000,
    timer: undefined as unknown as NodeJS.Timeout,
    controller: new AbortController(),
    managedServicesUsed: false,
    channelCredentialsUsed: false,
    managedServicesStateful: false,
    channelCredentialsStateful: false,
    rendererCommands: false,
    rendererChannels: [] as string[],
  }
}

/**
 * Handle authenticated API key lifecycle routes:
 * - `GET    /api/auth/api-keys` (`?scope=all` for admin audit)
 * - `POST   /api/auth/api-keys` (returns one-time plaintext `rawKey`)
 * - `GET    /api/auth/api-keys/:id`
 * - `PATCH  /api/auth/api-keys/:id` (`{ enabled?, name? }`)
 * - `DELETE /api/auth/api-keys/:id` (permanent revoke)
 */
export async function handleAuthenticatedApiKeyRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
  readonly apiKeyStore?: ApiKeyStore
}): Promise<boolean> {
  const { request, response, url, principal, policy, apiKeyStore } = input
  const isCollection = url.pathname === '/api/auth/api-keys'
  const itemMatch = API_KEY_ITEM_ROUTE.exec(url.pathname)
  if (!isCollection && !itemMatch) return false

  if (isGuestPrincipal(principal)) {
    managerWebJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  if (!apiKeyStore) {
    managerWebJson(response, 503, { error: 'API_KEY_STORE_UNAVAILABLE' })
    return true
  }

  const canManageAdminKeys = policy.isAdmin || policy.can('host.accounts.manage')

  if (isCollection) {
    if (request.method === 'GET') {
      const scopeParam = url.searchParams.get('scope')
      if (scopeParam === 'all') {
        if (!canManageAdminKeys) {
          managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.accounts.manage' })
          return true
        }
        const keys = await apiKeyStore.listKeys()
        managerWebJson(response, 200, { keys, canManageAdminKeys })
        return true
      }

      const allKeys = await apiKeyStore.listKeys()
      const visible = canManageAdminKeys
        ? allKeys.filter(record => record.kind === 'admin' || record.accountId === principal.accountId)
        : allKeys.filter(record => record.kind === 'user' && record.accountId === principal.accountId)
      managerWebJson(response, 200, { keys: visible, canManageAdminKeys })
      return true
    }

    if (request.method === 'POST') {
      const body = managerWebObject(await managerWebBody(request))
      if (!body) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const rawKind = body.kind === undefined ? 'user' : body.kind
      if (rawKind !== 'user' && rawKind !== 'admin') {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'kind must be "user" or "admin"' })
        return true
      }
      const kind: ApiKeyKind = rawKind
      if (kind === 'admin' && !canManageAdminKeys) {
        managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.accounts.manage' })
        return true
      }
      if (typeof body.name !== 'string' || !body.name.trim()) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'name is required' })
        return true
      }
      let scopes: readonly string[] | undefined
      if (body.scopes !== undefined) {
        if (!Array.isArray(body.scopes) || !body.scopes.every(item => typeof item === 'string')) {
          managerWebJson(response, 400, { error: 'INVALID_REQUEST', message: 'scopes must be a string array' })
          return true
        }
        scopes = body.scopes as string[]
      }
      let expiresInDays: number | null | undefined
      if (body.expiresInDays !== undefined) {
        if (body.expiresInDays !== null && typeof body.expiresInDays !== 'number') {
          managerWebJson(response, 400, {
            error: 'INVALID_REQUEST',
            message: 'expiresInDays must be a positive number or null',
          })
          return true
        }
        expiresInDays = body.expiresInDays
      }

      const created = await apiKeyStore.createKey({
        kind,
        name: body.name,
        accountId: principal.accountId,
        createdByAccountId: principal.accountId,
        ...(scopes !== undefined ? { scopes } : {}),
        ...(expiresInDays !== undefined ? { expiresInDays } : {}),
      })
      if (!created.ok) {
        const status = created.error === 'limit-reached' ? 409 : 400
        managerWebJson(response, status, { error: created.error.toUpperCase().replaceAll('-', '_') })
        return true
      }
      managerWebJson(response, 201, { key: created.key, rawKey: created.rawKey })
      return true
    }

    managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  const keyId = decodeURIComponent(itemMatch![1]!)
  const existing = await apiKeyStore.getKey(keyId)
  if (!existing) {
    managerWebJson(response, 404, { error: 'NOT_FOUND' })
    return true
  }

  const isOwnUserKey = existing.kind === 'user' && existing.accountId === principal.accountId
  if (!canManageAdminKeys && !isOwnUserKey) {
    managerWebJson(response, 403, {
      error: 'FORBIDDEN',
      ...(existing.kind === 'admin' ? { requiredScope: 'host.accounts.manage' } : {}),
    })
    return true
  }

  if (request.method === 'GET') {
    managerWebJson(response, 200, { key: existing })
    return true
  }

  if (request.method === 'PATCH' || request.method === 'PUT') {
    const body = managerWebObject(await managerWebBody(request))
    if (!body) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const name = body.name !== undefined
      ? (typeof body.name === 'string' ? body.name : null)
      : undefined
    const enabled = body.enabled !== undefined
      ? (typeof body.enabled === 'boolean' ? body.enabled : null)
      : undefined
    if (name === null || enabled === null || (name === undefined && enabled === undefined)) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const updated = await apiKeyStore.updateKey(keyId, {
      ...(name !== undefined ? { name } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    })
    if (!updated) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    managerWebJson(response, 200, { key: updated })
    return true
  }

  if (request.method === 'DELETE') {
    const revoked = await apiKeyStore.revokeKey(keyId)
    if (!revoked) {
      managerWebJson(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    managerWebJson(response, 200, { revoked: true, id: keyId })
    return true
  }

  managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
  return true
}
