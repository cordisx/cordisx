import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  isValidMeshChannelToken,
  mapChannelMutationHttpStatus,
  type MeshChannelMutationResponse,
  type MeshChannelPeerSnapshotResponse,
  parseActionBody,
  parseCreateConnectionBody,
  parsePatchConnectionBody,
} from './channel-proxy-types.js'
import { handleMeshChannelChatPeerRoutes } from './http-routes-channels-chat.js'
import {
  handleMeshChannelLocalManagerRoutes,
  parseMeshChannelLogsQuery,
  safeDecodeChannelPathSegment,
  sanitizeMeshChannelAccountList,
  sanitizeMeshChannelAvailableOps,
} from './http-routes-channels-local.js'
import {
  checkInboundEdgeControl,
  decodeDelegatedRouteQueryParam,
  extractMeshHeaderAssertion,
  maybeForwardDelegatedRequest,
  verifyTaskPrincipalAndDelegation,
  writeMeshJson as writeJson,
} from './http-routes-support.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from './node-service.js'
import type { MeshDelegatedRouteHop, MeshPrincipalAssertion } from './protocol-v1.js'

export { handleMeshChannelLocalManagerRoutes }

const PEER_CONN_PATCH_RE = /^\/mesh\/v1\/channels\/connections\/([^/]+)$/u
const PEER_CONN_ACTION_RE = /^\/mesh\/v1\/channels\/connections\/([^/]+)\/action$/u
const PEER_CONN_LOGS_RE = /^\/mesh\/v1\/channels\/connections\/([^/]+)\/logs$/u

function writeMutationResult(response: ServerResponse, result: MeshChannelMutationResponse): void {
  const status = mapChannelMutationHttpStatus(result)
  if (result.ok && result.status === 'applied') {
    writeJson(response, status, result)
    return
  }
  writeJson(response, status, {
    ok: false,
    status: result.status,
    ...(result.code ? { code: result.code } : {}),
    // Keep `error` machine-readable for peer HTTP client propagation (`errorCode`) and `message` human-readable.
    error: result.code ?? result.error ?? 'CHANNEL_OPERATION_FAILED',
    message: result.error ?? result.code ?? 'Channel operation failed',
  })
}

/**
 * Handle Peer-to-Peer `/mesh/v1/channels/*` requests (already verified by Mutual Ed25519
 * in `handleMeshPeerHttpRoutes`).
 *
 * Read routes (`GET /mesh/v1/channels/snapshot`, `GET /mesh/v1/channels/connections/:token/logs`):
 *   - Enforce `inbound.observe` edge control + principal verification + guest denial + `mesh.view` RBAC.
 * Write/action routes (`POST /connections`, `PATCH /connections/:token`, `POST /connections/:token/action`):
 *   - Enforce `inbound.manage` edge control + principal verification + guest denial + `peer.manage` RBAC.
 */
export async function handleMeshChannelPeerRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly method: string
  readonly parsedBody: Record<string, unknown> | null
  readonly verified: VerifiedInboundMeshRequest
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { request, response, url, method, parsedBody, verified, service } = input
  const pathname = url.pathname
  if (pathname !== '/mesh/v1/channels/snapshot' && !pathname.startsWith('/mesh/v1/channels/connections')) {
    return false
  }

  if (await handleMeshChannelChatPeerRoutes(input)) {
    return true
  }

  const isSnapshot = pathname === '/mesh/v1/channels/snapshot'
  const isCreate = pathname === '/mesh/v1/channels/connections'
  const patchMatch = PEER_CONN_PATCH_RE.exec(pathname)
  const actionMatch = PEER_CONN_ACTION_RE.exec(pathname)
  const logsMatch = PEER_CONN_LOGS_RE.exec(pathname)

  if (!isSnapshot && !isCreate && !patchMatch && !actionMatch && !logsMatch) {
    return false
  }

  const isRead = isSnapshot || logsMatch !== null
  if (isRead && method !== 'GET') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (isCreate && method !== 'POST') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (patchMatch && method !== 'PATCH') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (actionMatch && method !== 'POST') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  const edgeCheck = checkInboundEdgeControl(verified, !isRead)
  if (!edgeCheck.ok) {
    writeJson(response, edgeCheck.status, {
      ok: false,
      error: edgeCheck.code,
      reason: edgeCheck.reason,
      message: edgeCheck.reason,
    })
    return true
  }

  const headerAssertion = extractMeshHeaderAssertion(request)
  if (!isRead && !parsedBody) {
    writeJson(response, 400, { ok: false, status: 'rejected', error: 'INVALID_JSON', message: 'Invalid JSON body' })
    return true
  }

  const targetNodeId = isRead
    ? url.searchParams.get('targetNodeId')?.trim() || undefined
    : typeof parsedBody?.targetNodeId === 'string'
    ? parsedBody.targetNodeId.trim() || undefined
    : url.searchParams.get('targetNodeId')?.trim() || undefined
  const delegatedRoute = isRead
    ? decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
    : Array.isArray(parsedBody?.delegatedRoute)
    ? (parsedBody.delegatedRoute as readonly MeshDelegatedRouteHop[])
    : decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
  const assertionInput = isRead
    ? headerAssertion
    : (parsedBody?.assertion as MeshPrincipalAssertion | undefined) ?? headerAssertion

  if (targetNodeId && targetNodeId !== verified.auth.nodeId) {
    return await maybeForwardDelegatedRequest({
      service,
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      method: method as 'GET' | 'POST' | 'PATCH',
      pathname,
      url,
      body: isRead ? null : parsedBody,
      assertionInput,
      targetNodeId,
      incomingRoute: delegatedRoute,
      isWrite: !isRead,
      response,
    })
  }

  const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
    verified,
    ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
    assertionInput,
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
    writeJson(response, 403, {
      ok: false,
      error: 'FORBIDDEN',
      reason: isRead ? 'guest-cannot-view-channels' : 'guest-cannot-manage-channels',
    })
    return true
  }
  const requiredAction = isRead ? 'mesh.view' : 'peer.manage'
  const authz = verified.auth.authorizeAction(verifiedPrincipal.assertion, requiredAction)
  if (!authz.ok) {
    writeJson(response, authz.status, {
      ok: false,
      error: authz.code,
      reason: authz.reason,
      message: authz.reason,
    })
    return true
  }

  const bridge = service.getLocalChannelBridge()
  if (!bridge) {
    writeJson(response, 501, {
      ok: false,
      status: 'unavailable',
      code: 'CHANNEL_UNSUPPORTED',
      error: 'CHANNEL_UNSUPPORTED',
      message: 'Channel service is not enabled on this node',
    })
    return true
  }

  if (isSnapshot) {
    const [self, snapshot] = await Promise.all([
      service.getSelfDescriptor(undefined, verified.zoneId),
      bridge.getSnapshot(),
    ])
    const payload: MeshChannelPeerSnapshotResponse = {
      ok: true,
      nodeId: self.nodeId,
      displayName: self.displayName,
      revision: snapshot.revision,
      availableOperations: sanitizeMeshChannelAvailableOps(snapshot.availableOperations),
      accounts: sanitizeMeshChannelAccountList(snapshot.accounts),
    }
    writeJson(response, 200, payload)
    return true
  }

  if (isCreate) {
    const parsed = parseCreateConnectionBody(parsedBody!)
    if (!parsed.ok) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: parsed.code,
        error: parsed.code,
        message: parsed.message,
      })
      return true
    }
    const result = await bridge.createConnection(parsed.data)
    writeMutationResult(response, result)
    return true
  }

  if (patchMatch) {
    const connectionToken = safeDecodeChannelPathSegment(patchMatch[1]!)
    if (!connectionToken || !isValidMeshChannelToken(connectionToken)) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: 'Invalid connectionToken',
      })
      return true
    }
    const parsed = parsePatchConnectionBody(parsedBody!)
    if (!parsed.ok) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: parsed.code,
        error: parsed.code,
        message: parsed.message,
      })
      return true
    }
    const result = await bridge.updateConnection(connectionToken, parsed.data)
    writeMutationResult(response, result)
    return true
  }

  if (actionMatch) {
    const connectionToken = safeDecodeChannelPathSegment(actionMatch[1]!)
    if (!connectionToken || !isValidMeshChannelToken(connectionToken)) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: 'Invalid connectionToken',
      })
      return true
    }
    const parsed = parseActionBody(parsedBody!)
    if (!parsed.ok) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: parsed.code,
        error: parsed.code,
        message: parsed.message,
      })
      return true
    }
    const result = await bridge.runConnectionAction(connectionToken, parsed.operation)
    writeMutationResult(response, result)
    return true
  }

  if (logsMatch) {
    const connectionToken = safeDecodeChannelPathSegment(logsMatch[1]!)
    if (!connectionToken || !isValidMeshChannelToken(connectionToken)) {
      writeJson(response, 400, {
        ok: false,
        entries: [],
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: 'Invalid connectionToken',
      })
      return true
    }
    const parsedQuery = parseMeshChannelLogsQuery(url.searchParams)
    if (!parsedQuery.ok) {
      writeJson(response, 400, {
        ok: false,
        entries: [],
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: parsedQuery.message,
      })
      return true
    }
    const logs = await bridge.getConnectionLogs(connectionToken, {
      ...(parsedQuery.limit !== undefined ? { limit: parsedQuery.limit } : {}),
      ...(parsedQuery.cursor !== undefined ? { cursor: parsedQuery.cursor } : {}),
    })
    if (!logs.ok) {
      const status = logs.code === 'TARGET_UNAVAILABLE'
        ? 404
        : logs.code === 'STALE_CURSOR'
        ? 400
        : 503
      writeJson(response, status, {
        ok: false,
        entries: [],
        ...(logs.code ? { code: logs.code } : {}),
        error: logs.code ?? 'LOGS_UNAVAILABLE',
        message: logs.error ?? 'Channel logs unavailable',
      })
      return true
    }
    writeJson(response, 200, logs)
    return true
  }

  return false
}
