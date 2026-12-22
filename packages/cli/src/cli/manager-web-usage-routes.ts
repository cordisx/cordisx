import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseUsagePricingSettings } from '../config/home-config-usage-pricing.js'
import { getAggregatedUsageOverview } from '../local-history/usage-overview-aggregator.js'
import type { UsageOverviewService } from '../local-history/usage-overview-service.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import {
  parseUsageMultiFilterParams,
  parseUsageOverviewRange,
  parseUsageTzOffsetMinutes,
} from '../usage-overview-contracts.js'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { managerWebBody as readBody, managerWebJson as json } from './manager-web-http.js'
import { handleManagerWebQuotaRoutes, type ManagerWebQuotaServices } from './manager-web-quota-routes.js'

/** Handle `/api/usage/overview` (read-only) and `/api/usage/pricing` (read + admin write) requests. */
export async function handleManagerWebUsageRoutes(params: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly canManageModels?: boolean
  readonly usageOverview: UsageOverviewService | undefined
  readonly quotaServices?: ManagerWebQuotaServices | undefined
  readonly meshService?: MeshNodeService | undefined
  readonly activeSession: () => boolean
  readonly revoked: () => void
}): Promise<boolean> {
  const { request, response, url, principal, usageOverview, quotaServices, meshService, activeSession, revoked } =
    params
  const canManageModels = params.canManageModels ?? isAdminPrincipal(principal)
  if (
    await handleManagerWebQuotaRoutes({
      request,
      response,
      url,
      principal,
      canManageModels,
      quotaServices,
      activeSession,
      revoked,
    })
  ) return true
  if (url.pathname === '/api/usage/pricing') {
    if (request.method !== 'GET' && request.method !== 'PUT') {
      json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    if (isGuestPrincipal(principal)) {
      json(response, 403, { error: 'GUEST_FORBIDDEN' })
      return true
    }
    if (!usageOverview) {
      json(response, 503, { error: 'USAGE_OVERVIEW_UNAVAILABLE' })
      return true
    }
    if (request.method === 'GET') {
      const payload = await usageOverview.getPricingSnapshot(canManageModels)
      if (!activeSession()) {
        revoked()
        return true
      }
      json(response, 200, payload)
      return true
    }
    if (!canManageModels) {
      json(response, 403, { error: 'ADMIN_REQUIRED' })
      return true
    }
    let parsedBody: unknown
    try {
      parsedBody = await readBody(request)
    } catch {
      json(response, 400, { error: 'INVALID_JSON' })
      return true
    }
    let settings
    try {
      settings = parseUsagePricingSettings(parsedBody, 'pricing')
    } catch (error) {
      json(response, 400, {
        error: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : 'Invalid usage pricing payload',
      })
      return true
    }
    try {
      const updated = await usageOverview.savePricingSettings(settings)
      if (!activeSession()) {
        revoked()
        return true
      }
      json(response, 200, updated)
    } catch (error) {
      json(response, 503, {
        error: 'USAGE_PRICING_SAVE_FAILED',
        message: error instanceof Error ? error.message : 'Failed to persist usage pricing',
      })
    }
    return true
  }

  if (url.pathname !== '/api/usage/overview') return false
  if (request.method !== 'GET') {
    json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (isGuestPrincipal(principal)) {
    json(response, 403, { error: 'GUEST_FORBIDDEN' })
    return true
  }
  if (!usageOverview) {
    json(response, 503, { error: 'USAGE_OVERVIEW_UNAVAILABLE' })
    return true
  }

  const range = parseUsageOverviewRange(url.searchParams.get('range'))
  const runtimes = parseUsageMultiFilterParams(url.searchParams, 'runtime', 'runtimes')
  const providerIds = parseUsageMultiFilterParams(url.searchParams, 'providerId', 'providerIds')
  const models = parseUsageMultiFilterParams(url.searchParams, 'model', 'models')
  const nodeIds = parseUsageMultiFilterParams(url.searchParams, 'nodeId', 'nodeIds')
  const tzOffsetMinutes = parseUsageTzOffsetMinutes(url.searchParams.get('tzOffsetMinutes'))
  const refreshRaw = url.searchParams.get('refresh')
  if (
    range === undefined
    || runtimes === null
    || providerIds === null
    || models === null
    || nodeIds === null
    || tzOffsetMinutes === null
    || (refreshRaw !== null && refreshRaw !== '' && refreshRaw !== '0' && refreshRaw !== '1' && refreshRaw !== 'true')
  ) {
    json(response, 400, { error: 'INVALID_REQUEST' })
    return true
  }

  const refresh = refreshRaw === '1' || refreshRaw === 'true'
  const overview = await getAggregatedUsageOverview({
    usageOverview,
    ...(meshService ? { meshService } : {}),
    principal,
    query: {
      range,
      ...(runtimes.length > 0 ? { runtimes } : {}),
      ...(providerIds.length > 0 ? { providerIds } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(nodeIds.length > 0 ? { nodeIds } : {}),
      ...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
      ...(refresh ? { refresh: true } : {}),
    },
  })
  if (!activeSession()) {
    revoked()
    return true
  }
  json(response, 200, overview)
  return true
}
