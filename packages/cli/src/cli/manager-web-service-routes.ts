import type { ServerResponse } from 'node:http'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import { MODEL_SERVICE_SAFE_WRITE_CONTRACT } from '../model-service-contracts.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import {
  MANAGER_WEB_MANAGEMENT_KINDS as managementKinds,
  managerWebJson as json,
  managerWebObject as object,
} from './manager-web-http.js'
import { authorizeServiceRoute } from './manager-web-rbac-guard.js'

interface ServiceRouteSession {
  readonly id: string
  channelCredentialsUsed: boolean
  channelCredentialsStateful: boolean
  managedServicesUsed: boolean
  managedServicesStateful: boolean
}

/** Handle `/api/channel-credentials` and `/api/managed-services` owner RPC routes. */
export async function handleManagerWebServiceRoutes(params: {
  readonly pathname: string
  readonly input: Record<string, unknown>
  readonly response: ServerResponse
  readonly session: ServiceRouteSession
  readonly policy?: EvaluatedPermissionPolicy
  readonly activeSession: () => boolean
  readonly revoked: () => void
  readonly scopedRequest: (operation: PluginManagementRpcOperation, mutation?: boolean) => Promise<unknown>
  readonly scopedReply: (value: unknown) => void
}): Promise<boolean> {
  const { pathname, input, response, session, policy, activeSession, revoked, scopedRequest, scopedReply } = params

  const isManagedRoute = pathname === '/api/channel-credentials'
    || pathname === '/api/managed-services'
    || pathname === '/api/model-services'
    || pathname === '/api/model-preferences'
    || pathname === '/api/plugin-configuration'
    || pathname === '/api/catalog'
    || pathname === '/api/permission-review'
    || pathname === '/api/management'

  if (isManagedRoute && policy) {
    const authz = authorizeServiceRoute(policy, pathname, input)
    if (!authz.allowed) {
      json(response, 403, { error: 'FORBIDDEN', requiredScope: authz.requiredScope })
      return true
    }
  }

  if (pathname === '/api/channel-credentials') {
    const bounded = (value: unknown, limit: number): value is string =>
      typeof value === 'string'
      && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value)
    const action = input.action
    let operation: Record<string, unknown> | undefined
    if (action === 'view' && Object.keys(input).every(key => key === 'action')) {
      operation = { kind: 'manager-channel-credentials', action, sessionId: session.id }
    } else if (action === 'capture') {
      const account = object(input.account)
      if (
        Object.keys(input).every(key =>
          ['action', 'purpose', 'expectedRevision', 'serviceGeneration', 'account', 'secret'].includes(key)
        )
        && (input.purpose === 'create' || input.purpose === 'rotate')
        && Number.isSafeInteger(input.expectedRevision) && (input.expectedRevision as number) >= 0
        && bounded(input.serviceGeneration, 512) && bounded(input.secret, 16_384) && account
        && Object.keys(account).every(key => ['adapterId', 'accountId', 'tenantId'].includes(key))
        && (account.adapterId === 'feishu' || account.adapterId === 'lark')
        && bounded(account.accountId, 512) && typeof account.tenantId === 'string'
        && (account.tenantId === '' || bounded(account.tenantId, 512))
      ) {
        operation = {
          kind: 'manager-channel-credentials',
          action,
          sessionId: session.id,
          purpose: input.purpose,
          expectedRevision: input.expectedRevision,
          serviceGeneration: input.serviceGeneration,
          account: { adapterId: account.adapterId, accountId: account.accountId, tenantId: account.tenantId },
          secret: input.secret,
        }
      }
    } else if (action === 'set-enabled') {
      const account = object(input.account)
      if (
        Object.keys(input).every(key =>
          ['action', 'expectedRevision', 'serviceGeneration', 'account', 'enabled'].includes(key)
        )
        && Number.isSafeInteger(input.expectedRevision) && (input.expectedRevision as number) >= 0
        && bounded(input.serviceGeneration, 512) && typeof input.enabled === 'boolean' && account
        && Object.keys(account).every(key => ['adapterId', 'accountId', 'tenantId'].includes(key))
        && (account.adapterId === 'feishu' || account.adapterId === 'lark')
        && bounded(account.accountId, 512) && bounded(account.tenantId, 512)
      ) {
        operation = {
          kind: 'manager-channel-credentials',
          action,
          sessionId: session.id,
          expectedRevision: input.expectedRevision,
          serviceGeneration: input.serviceGeneration,
          enabled: input.enabled,
          account: { adapterId: account.adapterId, accountId: account.accountId, tenantId: account.tenantId },
        }
      }
    } else if (action === 'resolve-tenant') {
      const account = object(input.account)
      if (
        Object.keys(input).every(key =>
          ['action', 'expectedRevision', 'serviceGeneration', 'account', 'tenantId'].includes(key)
        )
        && Number.isSafeInteger(input.expectedRevision) && (input.expectedRevision as number) >= 0
        && bounded(input.serviceGeneration, 512) && account
        && Object.keys(account).every(key => ['adapterId', 'accountId', 'tenantId'].includes(key))
        && (account.adapterId === 'feishu' || account.adapterId === 'lark')
        && bounded(account.accountId, 512) && account.tenantId === ''
        && (input.tenantId === undefined || bounded(input.tenantId, 512))
      ) {
        operation = {
          kind: 'manager-channel-credentials',
          action,
          sessionId: session.id,
          expectedRevision: input.expectedRevision,
          serviceGeneration: input.serviceGeneration,
          account: { adapterId: account.adapterId, accountId: account.accountId, tenantId: '' },
          ...(input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
        }
      }
    } else if ((action === 'commit' || action === 'discard') && bounded(input.draftId, 128)) {
      const draft = input.draft === undefined ? undefined : object(input.draft)
      if (
        Object.keys(input).every(key =>
          (action === 'commit' ? ['action', 'draftId', 'draft'] : ['action', 'draftId']).includes(key)
        )
        && (input.draft === undefined
          || draft && Object.keys(draft).every(key => ['displayName', 'selectors'].includes(key)))
      ) {
        operation = {
          kind: 'manager-channel-credentials',
          action,
          sessionId: session.id,
          draftId: input.draftId,
          ...(draft === undefined ? {} : { draft }),
        }
      }
    }
    if (!operation) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    session.channelCredentialsUsed = true
    if (action !== 'view') session.channelCredentialsStateful = true
    scopedReply(await scopedRequest(operation as unknown as PluginManagementRpcOperation, action !== 'view'))
    return true
  }

  if (pathname === '/api/managed-services') {
    const bounded = (value: unknown): value is string =>
      typeof value === 'string'
      && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)
    const action = input.action
    let operation: Record<string, unknown> | undefined
    if (action === 'list' && Object.keys(input).every(key => key === 'action')) {
      operation = { kind: 'manager-service-auth', action, sessionId: session.id }
    } else if (
      (action === 'view' || action === 'prepare-login') && bounded(input.pluginId) && bounded(input.serviceId)
      && Object.keys(input).every(key =>
        (action === 'view'
          ? ['action', 'pluginId', 'serviceId']
          : ['action', 'pluginId', 'serviceId', 'pluginGeneration', 'bindingId']).includes(key)
      )
      && (action === 'view' || bounded(input.pluginGeneration) && bounded(input.bindingId))
    ) {
      operation = {
        kind: 'manager-service-auth',
        action,
        sessionId: session.id,
        pluginId: input.pluginId,
        serviceId: input.serviceId,
        ...(action === 'prepare-login'
          ? { pluginGeneration: input.pluginGeneration, bindingId: input.bindingId }
          : {}),
      }
    } else if (
      action === 'login' && bounded(input.leaseId)
      && Object.keys(input).every(key => ['action', 'leaseId'].includes(key))
    ) {
      operation = { kind: 'manager-service-auth', action, sessionId: session.id, leaseId: input.leaseId }
    }
    if (!operation) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    session.managedServicesUsed = true
    if (action !== 'list' && action !== 'view') session.managedServicesStateful = true
    scopedReply(
      await scopedRequest(
        operation as unknown as PluginManagementRpcOperation,
        action !== 'list' && action !== 'view',
      ),
    )
    return true
  }

  if (pathname === '/api/model-preferences') {
    scopedReply(await scopedRequest({ kind: 'codex', operation: 'model-preferences:save', input }, true))
    return true
  }
  if (pathname === '/api/model-services') {
    const capability = object(await scopedRequest({ kind: 'codex', operation: 'model-services:read', input: {} }))
    if (!activeSession()) {
      revoked()
      return true
    }
    if (capability?.status !== 'ok' || capability.managerSafeWrite !== MODEL_SERVICE_SAFE_WRITE_CONTRACT) {
      json(response, 409, { error: 'MODEL_SERVICE_SAFE_WRITE_UNAVAILABLE' })
      return true
    }
    const result = await scopedRequest({ kind: 'codex', operation: 'model-services:save', input }, true)
    scopedReply(result)
    return true
  }
  if (pathname === '/api/plugin-configuration') {
    if (
      !['read', 'update', 'services', 'update-service'].includes(String(input.action))
      || typeof input.pluginId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(input.pluginId)
    ) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const operation = { ...input, kind: 'plugin-configuration' } as unknown as PluginManagementRpcOperation
    scopedReply(
      await scopedRequest(operation, input.action === 'update' || input.action === 'update-service'),
    )
    return true
  }
  if (pathname === '/api/catalog') {
    if (input.action === 'refresh') {
      scopedReply(await scopedRequest({ kind: 'refresh-catalog' }, true))
      return true
    }
    if (input.action === 'search' && typeof input.query === 'string' && input.query.length <= 512) {
      scopedReply(await scopedRequest({ kind: 'query-catalog', query: { query: input.query } }))
      return true
    }
    json(response, 400, { error: 'INVALID_REQUEST' })
    return true
  }
  if (pathname === '/api/permission-review') {
    if (!Number.isSafeInteger(input.expectedRevision) || input.userConfirmed !== true || !object(input.decision)) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const operation = { ...input, kind: 'permission-review-apply' } as unknown as PluginManagementRpcOperation
    scopedReply(await scopedRequest(operation, true))
    return true
  }
  if (pathname === '/api/management') {
    const item = object(input.request)
    if (
      (input.kind !== 'plan' && input.kind !== 'execute') || !item
      || typeof item.kind !== 'string' || !managementKinds.has(item.kind)
      || input.kind === 'execute'
        && (!Number.isSafeInteger(input.expectedRevision) || (input.expectedRevision as number) < 0)
    ) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const operation = input as unknown as PluginManagementRpcOperation
    scopedReply(await scopedRequest(operation, true))
    return true
  }

  return false
}
