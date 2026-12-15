import type { ServerResponse } from 'node:http'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { isGuestPrincipal, type ManagerPrincipal, toSessionPrincipalV1 } from './manager-auth-principal.js'
import type { ManagerOwner } from './manager-owner.js'
import { managerWebJson as json } from './manager-web-http.js'

export async function handleManagerWebStateRoute(input: {
  readonly response: ServerResponse
  readonly owner: Pick<ManagerOwner, 'appId' | 'profileId'>
  readonly principal: ManagerPrincipal
  readonly policy: EvaluatedPermissionPolicy
  readonly activeSession: () => boolean
  readonly guestStateProjection: (owner: ManagerOwner, principal: ManagerPrincipal) => unknown
  readonly ownerFull: ManagerOwner
  readonly scopedRequest: (operation: PluginManagementRpcOperation, mutation?: boolean) => Promise<unknown>
}): Promise<void> {
  if (isGuestPrincipal(input.principal)) {
    json(input.response, 200, input.guestStateProjection(input.ownerFull, input.principal))
    return
  }
  const canQueryManagement = input.policy.isAdmin || input.policy.can('host.plugins.manage')
  const canQueryServices = input.policy.isAdmin || input.policy.can('host.models.manage')
  const canQueryConfigs = input.policy.isAdmin || input.policy.hasAnyPluginConfigAccess()
  const [management, services, rendererPlugins] = await Promise.allSettled([
    canQueryManagement ? input.scopedRequest({ kind: 'query' }) : Promise.resolve({ status: 'restricted' }),
    canQueryServices
      ? input.scopedRequest({ kind: 'codex', operation: 'model-services:read', input: {} })
      : Promise.resolve({ status: 'restricted' }),
    canQueryConfigs
      ? input.scopedRequest({ kind: 'plugin-configuration', action: 'list' } as unknown as PluginManagementRpcOperation)
      : Promise.resolve({ status: 'restricted' }),
  ])
  if (!input.activeSession()) {
    json(input.response, 401, { error: 'UNAUTHORIZED' })
    return
  }
  json(input.response, 200, {
    owner: { appId: input.owner.appId, profileId: input.owner.profileId },
    principal: toSessionPrincipalV1(input.principal, input.policy.toSnapshot()),
    management: management.status === 'fulfilled' ? management.value : { status: 'unavailable' },
    services: services.status === 'fulfilled' ? services.value : { status: 'unavailable' },
    rendererPlugins: rendererPlugins.status === 'fulfilled' ? rendererPlugins.value : { status: 'unavailable' },
  })
}
