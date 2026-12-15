import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UsageOverviewService } from '../local-history/usage-overview-service.js'
import {
  parseUsageOverviewRange,
  parseUsageTzOffsetMinutes,
  sanitizeUsageFilterParam,
} from '../usage-overview-contracts.js'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { managerWebJson as json } from './manager-web-http.js'

/** Handle read-only `GET /api/usage/overview` multi-dimensional usage analytics requests. */
export async function handleManagerWebUsageRoutes(params: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly usageOverview: UsageOverviewService | undefined
  readonly activeSession: () => boolean
  readonly revoked: () => void
}): Promise<boolean> {
  const { request, response, url, principal, usageOverview, activeSession, revoked } = params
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
  const providerId = sanitizeUsageFilterParam(url.searchParams.get('providerId'))
  const model = sanitizeUsageFilterParam(url.searchParams.get('model'))
  const tzOffsetMinutes = parseUsageTzOffsetMinutes(url.searchParams.get('tzOffsetMinutes'))
  const refreshRaw = url.searchParams.get('refresh')
  if (
    range === undefined
    || providerId === null
    || model === null
    || tzOffsetMinutes === null
    || (refreshRaw !== null && refreshRaw !== '' && refreshRaw !== '0' && refreshRaw !== '1' && refreshRaw !== 'true')
  ) {
    json(response, 400, { error: 'INVALID_REQUEST' })
    return true
  }

  const refresh = refreshRaw === '1' || refreshRaw === 'true'
  const overview = await usageOverview.getOverview({
    range,
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    ...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
    ...(refresh ? { refresh: true } : {}),
  })
  if (!activeSession()) {
    revoked()
    return true
  }
  json(response, 200, overview)
  return true
}
