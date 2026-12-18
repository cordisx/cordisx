import type { IncomingMessage, ServerResponse } from 'node:http'
import type { UsageOverviewService } from '../local-history/usage-overview-service.js'
import {
  parseUsageMultiFilterParams,
  parseUsageOverviewRange,
  parseUsageTzOffsetMinutes,
} from '../usage-overview-contracts.js'
import {
  checkInboundEdgeControl,
  decodeDelegatedRouteQueryParam,
  extractMeshHeaderAssertion,
  maybeForwardDelegatedRequest,
  verifyTaskPrincipalAndDelegation,
  writeMeshJson as writeJson,
} from './http-routes-support.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from './node-service.js'

/**
 * Handle Peer-to-Peer `GET /mesh/v1/usage/overview` requests (already verified by Mutual Ed25519
 * in `handleMeshPeerHttpRoutes`). Enforces inbound edge control (`inbound.observe`), principal
 * delegation/verification, guest denial, and `mesh.view` RBAC before returning local usage metrics.
 */
export async function handleMeshUsagePeerRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly method: string
  readonly verified: VerifiedInboundMeshRequest
  readonly service: MeshNodeService
  readonly usageOverview?: UsageOverviewService | undefined
}): Promise<boolean> {
  const { request, response, url, method, verified, service, usageOverview } = input
  if (url.pathname !== '/mesh/v1/usage/overview') return false

  if (method !== 'GET') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  const edgeCheck = checkInboundEdgeControl(verified, false)
  if (!edgeCheck.ok) {
    writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
    return true
  }

  const headerAssertion = extractMeshHeaderAssertion(request)
  const targetNodeId = url.searchParams.get('targetNodeId')?.trim() || undefined
  const delegatedRoute = decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
  if (targetNodeId && targetNodeId !== verified.auth.nodeId) {
    return await maybeForwardDelegatedRequest({
      service,
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      method: 'GET',
      pathname: url.pathname,
      url,
      body: null,
      assertionInput: headerAssertion,
      targetNodeId,
      incomingRoute: delegatedRoute,
      isWrite: false,
      response,
    })
  }

  const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
    verified,
    ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
    assertionInput: headerAssertion,
    ...(delegatedRoute !== undefined ? { delegatedRoute } : {}),
  })
  if (!verifiedPrincipal.ok) {
    writeJson(response, verifiedPrincipal.status, {
      ok: false,
      error: verifiedPrincipal.code,
      reason: verifiedPrincipal.reason,
      message: verifiedPrincipal.reason,
    })
    return true
  }
  if (verifiedPrincipal.assertion.principalKind === 'guest') {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'guest-cannot-view-usage' })
    return true
  }
  const authz = verified.auth.authorizeAction(verifiedPrincipal.assertion, 'mesh.view')
  if (!authz.ok) {
    writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
    return true
  }

  if (!usageOverview) {
    writeJson(response, 501, {
      ok: false,
      error: 'USAGE_OVERVIEW_UNSUPPORTED',
      message: 'Usage overview is not enabled on this node',
    })
    return true
  }

  const range = parseUsageOverviewRange(url.searchParams.get('range'))
  const runtimes = parseUsageMultiFilterParams(url.searchParams, 'runtime', 'runtimes')
  const providerIds = parseUsageMultiFilterParams(url.searchParams, 'providerId', 'providerIds')
  const models = parseUsageMultiFilterParams(url.searchParams, 'model', 'models')
  const tzOffsetMinutes = parseUsageTzOffsetMinutes(url.searchParams.get('tzOffsetMinutes'))
  const refreshRaw = url.searchParams.get('refresh')
  if (
    range === undefined
    || runtimes === null
    || providerIds === null
    || models === null
    || tzOffsetMinutes === null
    || (refreshRaw !== null && refreshRaw !== '' && refreshRaw !== '0' && refreshRaw !== '1' && refreshRaw !== 'true')
  ) {
    writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST' })
    return true
  }

  const refresh = refreshRaw === '1' || refreshRaw === 'true'
  const overview = await usageOverview.getOverview({
    range,
    ...(runtimes.length > 0 ? { runtimes } : {}),
    ...(providerIds.length > 0 ? { providerIds } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
    ...(refresh ? { refresh: true } : {}),
  })
  writeJson(response, 200, overview)
  return true
}
