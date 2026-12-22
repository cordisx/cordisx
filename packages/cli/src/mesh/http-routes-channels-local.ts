import type { ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import {
  isValidMeshChannelToken,
  mapChannelMutationHttpStatus,
  mapHttpStatusToChannelMutationStatus,
  type MeshChannelAccountSummary,
  type MeshChannelLogsResponse,
  type MeshChannelMutationResponse,
  type MeshChannelOverviewNode,
  type MeshChannelOverviewPeerSummary,
  type MeshChannelOverviewResponse,
  type MeshChannelPeerSnapshotResponse,
  parseActionBody,
  parseCreateConnectionBody,
  parsePatchConnectionBody,
  sanitizeMeshChannelAccount,
} from './channel-proxy-types.js'
import { handleMeshChannelChatLocalManagerRoutes } from './http-routes-channels-chat-local.js'
import { parseOptionalZone, resolvePeerTarget } from './http-routes-capabilities-helpers.js'
import { writeMeshJson as writeJson } from './http-routes-support.js'
import type { MeshNodeService } from './node-service.js'
import { effectivePeerDescriptor } from './peer-registry.js'
import { canMeshEdgeControl, isValidMeshNodeId, type MeshZoneId } from './protocol-v1.js'

const DEFAULT_OVERVIEW_PEER_TIMEOUT_MS = 4_000
const DEFAULT_OVERVIEW_PROBE_TIMEOUT_MS = 2_500
const DEFAULT_MUTATION_PEER_TIMEOUT_MS = 20_000
const DEFAULT_LOGS_PEER_TIMEOUT_MS = 8_000
const PEER_CHANNEL_PROBE_TTL_MS = 60_000

interface PeerChannelProbeEntry {
  readonly enabled: boolean
  readonly node: MeshChannelOverviewNode
  readonly fetchedAt: number
}

const peerChannelProbeCache = new Map<string, PeerChannelProbeEntry>()

function isChannelEnabledPeerNode(node: MeshChannelOverviewNode): boolean {
  return node.online && !node.error && node.accounts.length > 0
}

const LOCAL_NODE_CONNS_RE = /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections$/u
const LOCAL_NODE_CONN_PATCH_RE = /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)$/u
const LOCAL_NODE_CONN_ACTION_RE = /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)\/action$/u
const LOCAL_NODE_CONN_LOGS_RE = /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)\/logs$/u

export function safeDecodeChannelPathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

export function parseMeshChannelLogsQuery(searchParams: URLSearchParams | undefined): {
  readonly ok: true
  readonly limit?: number
  readonly cursor?: string
} | { readonly ok: false; readonly message: string } {
  const limitRaw = searchParams?.get('limit')
  let limit: number | undefined
  if (limitRaw !== null && limitRaw !== undefined && limitRaw !== '') {
    const parsed = Number.parseInt(limitRaw, 10)
    if (!Number.isFinite(parsed) || String(parsed) !== limitRaw.trim() || parsed < 1 || parsed > 100) {
      return { ok: false, message: 'limit must be an integer between 1 and 100' }
    }
    limit = parsed
  }
  const cursorRaw = searchParams?.get('cursor') ?? searchParams?.get('afterCursor') ?? undefined
  const cursor = cursorRaw?.trim() || undefined
  if (cursor && cursor.length > 256) {
    return { ok: false, message: 'cursor is invalid' }
  }
  return {
    ok: true,
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

export function sanitizeMeshChannelAccountList(raw: unknown): readonly MeshChannelAccountSummary[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(sanitizeMeshChannelAccount)
    .filter((item): item is MeshChannelAccountSummary => item !== null)
}

export function sanitizeMeshChannelAvailableOps(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((op): op is string => typeof op === 'string' && op.length > 0 && op.length <= 128)
}

function peerMutationFailureResponse(res: {
  readonly status: number
  readonly errorCode?: string
  readonly errorMessage?: string
}): { readonly httpStatus: number; readonly payload: MeshChannelMutationResponse } {
  if (res.status === 404 && !res.errorCode) {
    return {
      httpStatus: 501,
      payload: {
        ok: false,
        status: 'unavailable',
        code: 'CHANNEL_UNSUPPORTED',
        error: 'Remote peer does not support Mesh Channel Proxy',
      },
    }
  }
  const httpStatus = res.status || 503
  const status = mapHttpStatusToChannelMutationStatus(httpStatus)
  const code = res.errorCode ?? (httpStatus === 501 ? 'CHANNEL_UNSUPPORTED' : `HTTP_${httpStatus}`)
  const error = res.errorMessage ?? code
  return {
    httpStatus,
    payload: { ok: false, status, code, error },
  }
}

/**
 * Handle Local Manager Web `/api/mesh/channels/overview` and `/api/mesh/nodes/:nodeId/channels/*` routes.
 * Enforces standard Manager Web RBAC (`host.channels.manage` / admin for writes) and routes
 * `selfNodeId` locally while forwarding remote `nodeId`s via `meshService.httpClient.requestPeerJson`.
 */
export async function handleMeshChannelLocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly searchParams?: URLSearchParams
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly canManageChannels?: boolean
  readonly canManageMesh?: boolean
  readonly response: ServerResponse
  readonly service: MeshNodeService
  readonly overviewTimeoutMs?: number
}): Promise<boolean> {
  const { method, pathname, searchParams, body, principal, response, service } = input

  if (await handleMeshChannelChatLocalManagerRoutes(input)) {
    return true
  }

  const isOverview = pathname === '/api/mesh/channels/overview'
  const createMatch = LOCAL_NODE_CONNS_RE.exec(pathname)
  const patchMatch = LOCAL_NODE_CONN_PATCH_RE.exec(pathname)
  const actionMatch = LOCAL_NODE_CONN_ACTION_RE.exec(pathname)
  const logsMatch = LOCAL_NODE_CONN_LOGS_RE.exec(pathname)

  if (!isOverview && !createMatch && !patchMatch && !actionMatch && !logsMatch) {
    return false
  }

  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN' })
    return true
  }

  const isRead = isOverview || logsMatch !== null
  if (isRead && method !== 'GET') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if ((createMatch || actionMatch) && method !== 'POST') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (patchMatch && method !== 'PATCH') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  if (!isRead) {
    const canManage = input.canManageChannels
      ?? input.canManageMesh
      ?? (isAdminPrincipal(principal) || principal.role === 'admin')
    if (!canManage) {
      writeJson(response, 403, {
        ok: false,
        status: 'rejected',
        code: 'FORBIDDEN',
        error: 'FORBIDDEN',
        requiredScope: 'host.channels.manage',
      })
      return true
    }
  }

  if (isOverview) {
    const status = await service.getStatus()
    const selfNodeId = status.self.nodeId
    const timeoutMs = input.overviewTimeoutMs ?? DEFAULT_OVERVIEW_PEER_TIMEOUT_MS
    const localBridge = service.getLocalChannelBridge()
    const requestedNodeId = searchParams?.get('nodeId')?.trim() || undefined

    const isEligibleOnlinePeer = (peer: (typeof status.peers)[number]): boolean => {
      if (peer.health === 'offline') return false
      const resolved = resolvePeerTarget(service, peer.nodeId)
      if ('error' in resolved) return false
      if (
        resolved.transportPeer.linkPolicy
        && !canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, 'outbound.observe')
      ) {
        return false
      }
      return true
    }

    const toPeerSummary = (node: MeshChannelOverviewNode): MeshChannelOverviewPeerSummary => ({
      nodeId: node.nodeId,
      displayName: node.displayName,
      online: node.online,
    })

    const sortPeerNodes = (nodes: MeshChannelOverviewNode[]): MeshChannelOverviewNode[] =>
      nodes.sort((a, b) =>
        Number(b.online) - Number(a.online)
        || a.displayName.localeCompare(b.displayName)
        || a.nodeId.localeCompare(b.nodeId)
      )

    const loadSelfNode = async (): Promise<MeshChannelOverviewNode> => {
      if (!localBridge) {
        return {
          nodeId: selfNodeId,
          displayName: status.self.displayName,
          isSelf: true,
          online: true,
          revision: 0,
          availableOperations: [],
          accounts: [],
          error: 'unsupported',
        }
      }
      try {
        const snapshot = await localBridge.getSnapshot()
        return {
          nodeId: selfNodeId,
          displayName: status.self.displayName,
          isSelf: true,
          online: true,
          revision: snapshot.revision,
          availableOperations: sanitizeMeshChannelAvailableOps(snapshot.availableOperations),
          accounts: sanitizeMeshChannelAccountList(snapshot.accounts),
        }
      } catch (error) {
        return {
          nodeId: selfNodeId,
          displayName: status.self.displayName,
          isSelf: true,
          online: true,
          revision: 0,
          availableOperations: [],
          accounts: [],
          error: error instanceof Error ? error.message : 'local-channel-error',
        }
      }
    }

    const loadPeerNode = async (
      peer: (typeof status.peers)[number],
      singleNode: boolean,
      probeTimeoutMs = timeoutMs,
    ): Promise<MeshChannelOverviewNode> => {
      const makeOfflineNode = (): MeshChannelOverviewNode =>
        singleNode
          ? {
            nodeId: peer.nodeId,
            displayName: peer.displayName,
            isSelf: false,
            online: false,
            revision: 0,
            availableOperations: [],
            accounts: [],
            error: 'NODE_OFFLINE',
          }
          : {
            nodeId: peer.nodeId,
            displayName: peer.displayName,
            isSelf: false,
            online: false,
            accounts: [],
            error: 'offline',
          }

      if (peer.health === 'offline') {
        return makeOfflineNode()
      }
      const resolved = resolvePeerTarget(service, peer.nodeId)
      if ('error' in resolved) {
        return makeOfflineNode()
      }
      if (
        resolved.transportPeer.linkPolicy
        && !canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, 'outbound.observe')
      ) {
        return {
          nodeId: peer.nodeId,
          displayName: peer.displayName,
          isSelf: false,
          online: true,
          accounts: [],
          error: 'edge-control-denied:outbound.observe',
        }
      }
      const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
      const assertion = resolved.runtime.auth.signPrincipalAssertion(
        principal,
        ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
      )
      const query = new URLSearchParams()
      if (effectiveZone) query.set('zoneId', effectiveZone)
      if (resolved.delegated) query.set('targetNodeId', peer.nodeId)
      const pathAndQuery = query.toString()
        ? `/mesh/v1/channels/snapshot?${query.toString()}`
        : '/mesh/v1/channels/snapshot'

      const res = await service.httpClient.requestPeerJson<MeshChannelPeerSnapshotResponse>({
        peer: effectivePeerDescriptor(resolved.transportPeer),
        method: 'GET',
        pathAndQuery,
        principalAssertion: assertion,
        authOverride: resolved.runtime.auth,
        timeoutMs: probeTimeoutMs,
      })

      if (res.ok && res.data && res.data.ok) {
        return {
          nodeId: peer.nodeId,
          displayName: peer.displayName,
          isSelf: false,
          online: true,
          revision: typeof res.data.revision === 'number' ? res.data.revision : 0,
          availableOperations: sanitizeMeshChannelAvailableOps(res.data.availableOperations),
          accounts: sanitizeMeshChannelAccountList(res.data.accounts),
        }
      }
      if (res.status === 404 || res.status === 501) {
        return {
          nodeId: peer.nodeId,
          displayName: peer.displayName,
          isSelf: false,
          online: true,
          accounts: [],
          error: 'unsupported',
        }
      }
      if (
        res.status === 0
        || res.status === 503
        || res.status === 504
        || res.errorCode === 'PEER_UNREACHABLE'
        || res.errorCode === 'NO_HTTP_ENDPOINT'
      ) {
        return makeOfflineNode()
      }
      return {
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        isSelf: false,
        online: true,
        accounts: [],
        error: res.errorCode ?? res.errorMessage ?? `HTTP_${res.status}`,
      }
    }

    const eligiblePeers = status.peers.filter(isEligibleOnlinePeer)
    const probeTimeoutMs = Math.min(timeoutMs, DEFAULT_OVERVIEW_PROBE_TIMEOUT_MS)

    if (requestedNodeId !== undefined) {
      if (requestedNodeId === 'self' || requestedNodeId === 'local' || requestedNodeId === selfNodeId) {
        const now = Date.now()
        const [selfNode, ...probedPeerNodes] = await Promise.all([
          loadSelfNode(),
          ...eligiblePeers.map(async peer => {
            const cached = peerChannelProbeCache.get(peer.nodeId)
            if (cached && now - cached.fetchedAt < PEER_CHANNEL_PROBE_TTL_MS) {
              return cached.node
            }
            const node = await loadPeerNode(peer, false, probeTimeoutMs)
            peerChannelProbeCache.set(peer.nodeId, {
              enabled: isChannelEnabledPeerNode(node),
              node,
              fetchedAt: Date.now(),
            })
            return node
          }),
        ])
        const enabledPeerNodes = sortPeerNodes(probedPeerNodes.filter(isChannelEnabledPeerNode))
        const payload: MeshChannelOverviewResponse = {
          ok: true,
          selfNodeId,
          partial: true,
          nodes: [selfNode, ...enabledPeerNodes],
          peers: enabledPeerNodes.map(toPeerSummary),
        }
        writeJson(response, 200, payload)
        return true
      }

      const targetPeer = status.peers.find(peer => peer.nodeId === requestedNodeId)
      if (!targetPeer) {
        writeJson(response, 404, { ok: false, error: 'NODE_NOT_FOUND' })
        return true
      }

      const peerNode = await loadPeerNode(targetPeer, true)
      peerChannelProbeCache.set(targetPeer.nodeId, {
        enabled: isChannelEnabledPeerNode(peerNode),
        node: peerNode,
        fetchedAt: Date.now(),
      })
      const payload: MeshChannelOverviewResponse = {
        ok: true,
        selfNodeId,
        partial: true,
        nodes: [peerNode],
      }
      writeJson(response, 200, payload)
      return true
    }

    const [selfNode, ...peerNodes] = await Promise.all([
      loadSelfNode(),
      ...eligiblePeers.map(async peer => {
        const node = await loadPeerNode(peer, false, probeTimeoutMs)
        peerChannelProbeCache.set(peer.nodeId, {
          enabled: isChannelEnabledPeerNode(node),
          node,
          fetchedAt: Date.now(),
        })
        return node
      }),
    ])
    const enabledPeerNodes = sortPeerNodes(peerNodes.filter(isChannelEnabledPeerNode))
    const payload: MeshChannelOverviewResponse = {
      ok: true,
      selfNodeId,
      nodes: [selfNode, ...enabledPeerNodes],
      peers: enabledPeerNodes.map(toPeerSummary),
    }
    writeJson(response, 200, payload)
    return true
  }

  const rawNodeId = (createMatch ?? patchMatch ?? actionMatch ?? logsMatch)![1]!
  const nodeId = safeDecodeChannelPathSegment(rawNodeId)?.trim() ?? ''
  let zoneId: MeshZoneId | undefined
  try {
    zoneId = parseOptionalZone(searchParams?.get('zoneId') ?? body?.zoneId)
  } catch (error) {
    writeJson(response, 400, {
      ok: false,
      status: 'rejected',
      code: 'INVALID_REQUEST',
      error: error instanceof Error ? error.message : 'Invalid zoneId',
    })
    return true
  }
  const viaNodeId = (searchParams?.get('viaNodeId') ?? (typeof body?.viaNodeId === 'string' ? body.viaNodeId : ''))
    .trim() || undefined
  const self = await service.getSelfDescriptor(undefined, zoneId)
  const isSelf = nodeId === 'self' || nodeId === 'local' || nodeId === self.nodeId

  if (!isSelf && !isValidMeshNodeId(nodeId)) {
    writeJson(response, 400, {
      ok: false,
      status: 'rejected',
      code: 'INVALID_NODE_ID',
      error: `Invalid nodeId "${nodeId}"`,
    })
    return true
  }

  let connectionToken: string | undefined
  if (patchMatch || actionMatch || logsMatch) {
    const rawToken = (patchMatch ?? actionMatch ?? logsMatch)![2]!
    const decoded = safeDecodeChannelPathSegment(rawToken)
    if (!decoded || !isValidMeshChannelToken(decoded)) {
      writeJson(response, 400, {
        ok: false,
        ...(logsMatch ? { entries: [] } : { status: 'rejected' }),
        code: 'INVALID_REQUEST',
        error: 'Invalid connectionToken',
      })
      return true
    }
    connectionToken = decoded
  }

  let parsedCreate: ReturnType<typeof parseCreateConnectionBody> | undefined
  if (createMatch) {
    parsedCreate = parseCreateConnectionBody(body ?? {})
    if (!parsedCreate.ok) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: parsedCreate.code,
        error: parsedCreate.message,
      })
      return true
    }
  }

  let parsedPatch: ReturnType<typeof parsePatchConnectionBody> | undefined
  if (patchMatch) {
    parsedPatch = parsePatchConnectionBody(body ?? {})
    if (!parsedPatch.ok) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: parsedPatch.code,
        error: parsedPatch.message,
      })
      return true
    }
  }

  let parsedAction: ReturnType<typeof parseActionBody> | undefined
  if (actionMatch) {
    parsedAction = parseActionBody(body ?? {})
    if (!parsedAction.ok) {
      writeJson(response, 400, {
        ok: false,
        status: 'rejected',
        code: parsedAction.code,
        error: parsedAction.message,
      })
      return true
    }
  }

  let parsedLogs: ReturnType<typeof parseMeshChannelLogsQuery> | undefined
  if (logsMatch) {
    parsedLogs = parseMeshChannelLogsQuery(searchParams)
    if (!parsedLogs.ok) {
      writeJson(response, 400, {
        ok: false,
        entries: [],
        code: 'INVALID_REQUEST',
        error: parsedLogs.message,
      })
      return true
    }
  }

  if (isSelf) {
    const bridge = service.getLocalChannelBridge()
    if (!bridge) {
      if (logsMatch) {
        writeJson(response, 501, {
          ok: false,
          entries: [],
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel service is not enabled on this node',
        })
      } else {
        writeJson(response, 501, {
          ok: false,
          status: 'unavailable',
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel service is not enabled on this node',
        })
      }
      return true
    }
    if (createMatch && parsedCreate?.ok) {
      const result = await bridge.createConnection(parsedCreate.data)
      writeJson(response, mapChannelMutationHttpStatus(result), result)
      return true
    }
    if (patchMatch && parsedPatch?.ok && connectionToken) {
      const result = await bridge.updateConnection(connectionToken, parsedPatch.data)
      writeJson(response, mapChannelMutationHttpStatus(result), result)
      return true
    }
    if (actionMatch && parsedAction?.ok && connectionToken) {
      const result = await bridge.runConnectionAction(connectionToken, parsedAction.operation)
      writeJson(response, mapChannelMutationHttpStatus(result), result)
      return true
    }
    if (logsMatch && parsedLogs?.ok && connectionToken) {
      const logs = await bridge.getConnectionLogs(connectionToken, {
        ...(parsedLogs.limit !== undefined ? { limit: parsedLogs.limit } : {}),
        ...(parsedLogs.cursor !== undefined ? { cursor: parsedLogs.cursor } : {}),
      })
      const httpStatus = logs.ok
        ? 200
        : logs.code === 'TARGET_UNAVAILABLE'
        ? 404
        : logs.code === 'STALE_CURSOR'
        ? 400
        : 503
      writeJson(response, httpStatus, logs)
      return true
    }
    return false
  }

  const resolved = resolvePeerTarget(service, nodeId, {
    ...(zoneId ? { zoneId } : {}),
    ...(viaNodeId ? { viaNodeId } : {}),
  })
  if ('error' in resolved) {
    writeJson(response, resolved.status, {
      ok: false,
      ...(logsMatch ? { entries: [] } : { status: 'unavailable' }),
      code: resolved.code,
      error: resolved.error,
    })
    return true
  }

  const outboundAction = isRead ? 'outbound.observe' : 'outbound.manage'
  if (
    resolved.transportPeer.linkPolicy
    && !canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, outboundAction)
  ) {
    writeJson(response, 403, {
      ok: false,
      ...(logsMatch ? { entries: [] } : { status: 'rejected' }),
      code: 'FORBIDDEN',
      error: `edge-control-denied:${outboundAction}`,
    })
    return true
  }

  const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
  const assertion = resolved.runtime.auth.signPrincipalAssertion(
    principal,
    ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
  )

  if (logsMatch && parsedLogs?.ok && connectionToken) {
    const query = new URLSearchParams()
    if (parsedLogs.limit !== undefined) query.set('limit', String(parsedLogs.limit))
    if (parsedLogs.cursor !== undefined) query.set('cursor', parsedLogs.cursor)
    if (effectiveZone) query.set('zoneId', effectiveZone)
    if (resolved.delegated) query.set('targetNodeId', nodeId)
    const encodedToken = encodeURIComponent(connectionToken)
    const pathAndQuery = query.toString()
      ? `/mesh/v1/channels/connections/${encodedToken}/logs?${query.toString()}`
      : `/mesh/v1/channels/connections/${encodedToken}/logs`

    const res = await service.httpClient.requestPeerJson<MeshChannelLogsResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'GET',
      pathAndQuery,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: DEFAULT_LOGS_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      writeJson(response, 200, {
        ok: true,
        entries: Array.isArray(res.data.entries) ? res.data.entries : [],
        ...(typeof res.data.nextCursor === 'string' && res.data.nextCursor ? { nextCursor: res.data.nextCursor } : {}),
      })
      return true
    }
    const status = res.status || 503
    writeJson(response, status, {
      ok: false,
      entries: [],
      code: res.errorCode ?? `HTTP_${status}`,
      error: res.errorMessage ?? 'Failed to fetch remote channel logs',
    })
    return true
  }

  const forwardMethod = patchMatch ? 'PATCH' : 'POST'
  const peerPath = createMatch
    ? '/mesh/v1/channels/connections'
    : patchMatch
    ? `/mesh/v1/channels/connections/${encodeURIComponent(connectionToken!)}`
    : `/mesh/v1/channels/connections/${encodeURIComponent(connectionToken!)}/action`
  const forwardPayload: Record<string, unknown> = createMatch && parsedCreate?.ok
    ? { ...parsedCreate.data }
    : patchMatch && parsedPatch?.ok
    ? { ...parsedPatch.data }
    : { operation: parsedAction!.ok ? parsedAction!.operation : '' }

  if (effectiveZone) forwardPayload.zoneId = effectiveZone
  if (resolved.delegated) forwardPayload.targetNodeId = nodeId

  const res = await service.httpClient.requestPeerJson<MeshChannelMutationResponse>({
    peer: effectivePeerDescriptor(resolved.transportPeer),
    method: forwardMethod,
    pathAndQuery: peerPath,
    body: forwardPayload,
    principalAssertion: assertion,
    authOverride: resolved.runtime.auth,
    timeoutMs: DEFAULT_MUTATION_PEER_TIMEOUT_MS,
  })
  if (res.ok && res.data) {
    writeJson(response, res.status || 200, res.data)
    return true
  }
  const failed = peerMutationFailureResponse(res)
  writeJson(response, failed.httpStatus, failed.payload)
  return true
}
