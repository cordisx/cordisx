import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { managerWebBody, managerWebJson, managerWebObject } from '../cli/manager-web-http.js'
import { MAX_CHANNEL_MEDIA_HTTP_BODY_BYTES } from './channel-chat-types.js'
import type {
  MeshDesiredStateCoreSlice,
  MeshDesiredStateLayerSlice,
  MeshDesiredStatePluginTarget,
  MeshDesiredStateRuntimeTarget,
  MeshDesiredStateSignerRole,
  MeshNodeLocalOverrides,
} from './desired-state-types.js'
import { checkInboundEdgeControl, writeMeshJson as writeJson } from './http-routes-support.js'
import {
  authorizePeerModelProxyAccess,
  isValidModelProxyServiceId,
  type MeshModelProxyCatalogResponse,
  type MeshModelProxyExportPolicy,
} from './model-proxy.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from './node-service.js'
import type { PublishDesiredStateInput } from './phase2-coordinator.js'
import {
  canMeshEdgeExportScope,
  isValidMeshNodeId,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  MESH_HTTP_HEADERS,
  MESH_SCHEMA_VERSION,
  type MeshHttpMethod,
  type MeshZoneId,
} from './protocol-v1.js'

const PEER_MODEL_PROXY_RE = /^\/(?:mesh\/v1|api\/mesh)\/model-proxy\/([^/]+)(\/.*)$/u
const LOCAL_FORWARD_PROXY_RE = /^\/api\/mesh\/model-proxy\/forward\/([^/]+)\/([^/]+)(\/.*)$/u

export function isPeerSignedModelProxyRequest(req: IncomingMessage, rawUrl: string): boolean {
  if (!rawUrl.startsWith('/api/mesh/model-proxy/')) return false
  const nodeHeader = req.headers[MESH_HTTP_HEADERS.node.toLowerCase()]
  const sigHeader = req.headers[MESH_HTTP_HEADERS.signature.toLowerCase()]
  return Boolean(nodeHeader && sigHeader)
}

/**
 * Handle Peer-to-Peer Phase 2 HTTP routes (already verified by Mutual Ed25519 in `handleMeshPeerHttpRoutes`):
 *   - `POST /mesh/v1/sync/manifest`
 *   - `GET  /mesh/v1/sync/manifest`
 *   - `GET  /mesh/v1/model-proxy/catalog`
 *   - `*    /mesh/v1/model-proxy/:serviceId/*`
 *   - `*    /api/mesh/model-proxy/:serviceId/*` (mutual-auth peer transport)
 */
export async function handleMeshPhase2PeerRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly method: string
  readonly rawBody: Buffer
  readonly parsedBody: Record<string, unknown> | null
  readonly verified: VerifiedInboundMeshRequest
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { request, response, url, method, rawBody, parsedBody, verified, service } = input
  const zoneId = verified.zoneId ?? MESH_DEFAULT_ZONE_ID
  const zoneRt = service.getZoneRuntime(zoneId)

  if (url.pathname === '/mesh/v1/sync/manifest' && method === 'POST') {
    const edgeCheck = checkInboundEdgeControl(verified, true)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    if (!parsedBody) {
      writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
      return true
    }
    if (!zoneRt) {
      writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'unknown-zone' })
      return true
    }
    const manifestInput = parsedBody.manifest ?? parsedBody
    const accepted = await service.phase2.acceptInboundManifest({
      zoneRt,
      senderNodeId: verified.senderNodeId,
      manifestInput,
    })
    if (!accepted.ok) {
      writeJson(response, accepted.status, {
        ok: false,
        error: accepted.status === 409 ? 'STALE_REVISION' : accepted.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
        reason: accepted.reason,
        message: accepted.reason,
      })
      return true
    }
    writeJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      zoneId: zoneRt.zoneId,
      revision: accepted.manifest.revision,
      contentHash: accepted.manifest.contentHash,
    })
    return true
  }

  if (url.pathname === '/mesh/v1/sync/manifest' && method === 'GET') {
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    if (!zoneRt) {
      writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'unknown-zone' })
      return true
    }
    if (edgeCheck.linkPolicy) {
      if (
        edgeCheck.linkPolicy.exportCategories !== undefined
        && !edgeCheck.linkPolicy.exportCategories.includes('config')
      ) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'export-category-denied:config' })
        return true
      }
      if (!canMeshEdgeExportScope([zoneRt.zoneId], edgeCheck.linkPolicy)) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'export-scope-denied' })
        return true
      }
    }
    const store = service.phase2.getDesiredStateStore(zoneRt.zoneId, zoneRt.isLegacyDefault)
    const manifest = await store.getLatestManifest()
    writeJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      zoneId: zoneRt.zoneId,
      manifest,
    })
    return true
  }

  if (url.pathname === '/mesh/v1/model-proxy/catalog' && method === 'GET') {
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const self = await service.getSelfDescriptor(undefined, verified.zoneId)
    const senderEntry = verified.registry.getPeerSync(verified.senderNodeId)
    const services = await service.phase2.modelProxy.listAuthorizedServicesForPeer({
      originNodeId: self.nodeId,
      originDisplayName: self.displayName,
      senderNodeId: verified.senderNodeId,
      ...(senderEntry ? { senderGroups: senderEntry.descriptor.groups } : {}),
      zoneId,
      linkPolicy: edgeCheck.linkPolicy,
    })
    const payload: MeshModelProxyCatalogResponse = {
      ok: true,
      nodeId: self.nodeId,
      displayName: self.displayName,
      zoneId,
      services,
    }
    writeJson(response, 200, payload)
    return true
  }

  const proxyMatch = PEER_MODEL_PROXY_RE.exec(url.pathname)
  if (proxyMatch) {
    const serviceId = decodeURIComponent(proxyMatch[1]!)
    const rawSubpath = proxyMatch[2]!
    if (!isValidModelProxyServiceId(serviceId)) {
      writeJson(response, 400, { ok: false, error: 'INVALID_SERVICE_ID' })
      return true
    }
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }

    const policy = await service.phase2.modelProxy.getExport(serviceId)
    const senderEntry = verified.registry.getPeerSync(verified.senderNodeId)
    const authz = authorizePeerModelProxyAccess({
      policy,
      senderNodeId: verified.senderNodeId,
      ...(senderEntry ? { senderGroups: senderEntry.descriptor.groups } : {}),
      zoneId,
      linkPolicy: edgeCheck.linkPolicy,
    })
    if (!authz.ok) {
      writeJson(response, authz.status, {
        ok: false,
        error: authz.code,
        reason: authz.reason,
        message: authz.reason,
      })
      return true
    }

    // Forward query string without internal `zoneId` routing hint.
    const cleanParams = new URLSearchParams(url.searchParams)
    cleanParams.delete('zoneId')
    const querySuffix = cleanParams.toString() ? `?${cleanParams.toString()}` : ''
    const forwarded = await service.phase2.modelProxy.forwardAuthorizedRequest({
      policy: authz.policy,
      method,
      subpath: `${rawSubpath}${querySuffix}`,
      incomingHeaders: request.headers,
      rawBody,
    })
    if (!response.headersSent && !response.writableEnded) {
      response.writeHead(forwarded.status, {
        'content-type': forwarded.contentType,
        'x-content-type-options': 'nosniff',
        ...forwarded.headers,
      })
      response.end(Buffer.from(forwarded.body))
    }
    return true
  }

  return false
}

/**
 * Handle Local Manager API Phase 2 routes under `/api/mesh/sync/*` (admin-only)
 * and `/api/mesh/model-proxy/*`.
 */
export async function handleMeshPhase2LocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly searchParams?: URLSearchParams
  readonly body?: Record<string, unknown>
  readonly rawBody?: Buffer
  readonly contentType?: string
  readonly principal: ManagerPrincipal
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { method, pathname, searchParams, body, rawBody, contentType, principal, response, service } = input

  if (!pathname.startsWith('/api/mesh/sync') && !pathname.startsWith('/api/mesh/model-proxy')) {
    return false
  }
  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  const isAdmin = isAdminPrincipal(principal) || principal.role === 'admin'
  const parseZoneParam = (raw: unknown): MeshZoneId | undefined => {
    if (typeof raw !== 'string' || !raw.trim()) return undefined
    const trimmed = raw.trim()
    if (!isValidMeshZoneId(trimmed)) throw new Error(`Invalid zoneId "${trimmed}"`)
    return trimmed
  }

  // All `/api/mesh/sync/*` routes are strictly admin-only!
  if (pathname === '/api/mesh/sync' || pathname.startsWith('/api/mesh/sync/')) {
    if (!isAdmin) {
      writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'admin-required' })
      return true
    }
    try {
      if (pathname === '/api/mesh/sync/status' && method === 'GET') {
        const zoneId = parseZoneParam(searchParams?.get('zoneId'))
        const status = await service.phase2.getSyncStatus(zoneId)
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ok: true, ...status })
        return true
      }
      if (pathname === '/api/mesh/sync/publish' && method === 'POST') {
        const zoneId = parseZoneParam(body?.zoneId)
        const publishInput: PublishDesiredStateInput = {
          ...(zoneId ? { zoneId } : {}),
          ...(typeof body?.signerRole === 'string'
            ? { signerRole: body.signerRole as MeshDesiredStateSignerRole }
            : {}),
          ...(Array.isArray(body?.lockedKeys)
            ? { lockedKeys: body.lockedKeys.filter((k): k is string => typeof k === 'string') }
            : {}),
          ...(body?.core && typeof body.core === 'object'
            ? { core: body.core as MeshDesiredStateCoreSlice }
            : {}),
          ...(body?.plugins && typeof body.plugins === 'object'
            ? { plugins: body.plugins as Readonly<Record<string, MeshDesiredStatePluginTarget>> }
            : {}),
          ...(body?.runtimes && typeof body.runtimes === 'object'
            ? { runtimes: body.runtimes as Readonly<Record<string, MeshDesiredStateRuntimeTarget>> }
            : {}),
          ...(body?.groupOverrides && typeof body.groupOverrides === 'object'
            ? { groupOverrides: body.groupOverrides as Readonly<Record<string, MeshDesiredStateLayerSlice>> }
            : {}),
          ...(body?.nodeOverrides && typeof body.nodeOverrides === 'object'
            ? { nodeOverrides: body.nodeOverrides as Readonly<Record<string, MeshDesiredStateLayerSlice>> }
            : {}),
          ...(typeof body?.propagate === 'boolean' ? { propagate: body.propagate } : {}),
        }
        const published = await service.phase2.publishDesiredState(publishInput)
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ...published })
        return true
      }
      if (pathname === '/api/mesh/sync/plan' && method === 'POST') {
        const zoneId = parseZoneParam(body?.zoneId ?? searchParams?.get('zoneId'))
        const plans = await service.phase2.planDesiredState(zoneId)
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ok: true, plans })
        return true
      }
      if (pathname === '/api/mesh/sync/apply' && method === 'POST') {
        const zoneId = parseZoneParam(body?.zoneId ?? searchParams?.get('zoneId'))
        const applied = await service.phase2.applyDesiredState({ ...(zoneId ? { zoneId } : {}) })
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ...applied })
        return true
      }
      if (pathname === '/api/mesh/sync/rollback' && method === 'POST') {
        const zoneId = parseZoneParam(body?.zoneId ?? searchParams?.get('zoneId'))
        const rolledBack = await service.phase2.rollbackDesiredState(zoneId)
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ...rolledBack })
        return true
      }
      if (pathname === '/api/mesh/sync/overrides' && method === 'GET') {
        const overrides = await service.phase2.getLocalOverrides()
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ok: true, overrides })
        return true
      }
      if (pathname === '/api/mesh/sync/overrides' && method === 'POST') {
        const overrides = await service.phase2.setLocalOverrides((body ?? {}) as MeshNodeLocalOverrides)
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ok: true, overrides })
        return true
      }
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'SYNC_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
      return true
    }
    writeJson(response, 404, { ok: false, error: 'NOT_FOUND' })
    return true
  }

  // Model proxy discovery & local management routes
  if (pathname === '/api/mesh/model-proxy/services' && method === 'GET') {
    try {
      const zoneId = parseZoneParam(searchParams?.get('zoneId'))
      const listed = await service.phase2.listModelProxyServices({ ...(zoneId ? { zoneId } : {}) })
      writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ok: true, ...listed })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'MODEL_PROXY_LIST_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/model-proxy/exports' && method === 'POST') {
    if (!isAdmin) {
      writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'admin-required' })
      return true
    }
    try {
      if (body?.action === 'remove') {
        const serviceId = typeof body.serviceId === 'string' ? body.serviceId.trim() : ''
        const removed = await service.phase2.modelProxy.removeExport(serviceId)
        writeJson(response, 200, { schemaVersion: MESH_SCHEMA_VERSION, ok: true, removed })
        return true
      }
      const policy = await service.phase2.modelProxy.upsertExport(body as unknown as MeshModelProxyExportPolicy)
      writeJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        export: {
          serviceId: policy.serviceId,
          displayName: policy.displayName,
          protocols: policy.protocols,
          models: policy.models ?? [],
          allowedZones: policy.allowedZones,
          enabled: policy.enabled,
        },
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'MODEL_PROXY_EXPORT_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  const forwardMatch = LOCAL_FORWARD_PROXY_RE.exec(pathname)
  if (forwardMatch) {
    const peerNodeId = decodeURIComponent(forwardMatch[1]!)
    const serviceId = decodeURIComponent(forwardMatch[2]!)
    const subpath = forwardMatch[3]!
    if (!isValidMeshNodeId(peerNodeId) || !isValidModelProxyServiceId(serviceId)) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST' })
      return true
    }
    let zoneId: MeshZoneId | undefined
    try {
      zoneId = parseZoneParam(searchParams?.get('zoneId'))
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : String(error),
      })
      return true
    }
    const forwarded = await service.phase2.forwardModelProxyToPeer({
      peerNodeId,
      serviceId,
      method: method as MeshHttpMethod,
      subpath,
      ...(rawBody ? { rawBody } : {}),
      ...(contentType ? { contentType } : {}),
      ...(zoneId ? { zoneId } : {}),
    })
    if (!response.headersSent && !response.writableEnded) {
      response.writeHead(forwarded.status, {
        'content-type': forwarded.contentType,
        'x-content-type-options': 'nosniff',
        ...forwarded.headers,
      })
      response.end(Buffer.from(forwarded.body))
    }
    return true
  }

  return false
}

export async function parseMeshLocalManagerHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
): Promise<
  | {
    readonly ok: true
    readonly method: string
    readonly body?: Record<string, unknown>
    readonly rawBody?: Buffer
    readonly contentType?: string
  }
  | { readonly ok: false }
> {
  const method = (request.method ?? 'GET').toUpperCase()
  const isProxyForward = pathname.startsWith('/api/mesh/model-proxy/forward/')
  const contentType = typeof request.headers['content-type'] === 'string'
    ? request.headers['content-type']
    : undefined
  if (isProxyForward && method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = []
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
    }
    return { ok: true, method, rawBody: Buffer.concat(chunks), ...(contentType ? { contentType } : {}) }
  }
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    if (!contentType?.startsWith('application/json')) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return { ok: false }
    }
    const isChannelMessageSend = method === 'POST'
      && /^\/api\/mesh\/nodes\/[^/]+\/channels\/connections\/[^/]+\/conversations\/[^/]+\/messages$/u.test(pathname)
    let rawParsed: unknown
    try {
      rawParsed = await managerWebBody(
        request,
        isChannelMessageSend ? MAX_CHANNEL_MEDIA_HTTP_BODY_BYTES : undefined,
      )
    } catch (error) {
      if (error instanceof Error && error.message === 'REQUEST_TOO_LARGE') {
        managerWebJson(response, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'PAYLOAD_TOO_LARGE' })
        return { ok: false }
      }
      managerWebJson(response, 400, { ok: false, code: 'INVALID_JSON', error: 'INVALID_REQUEST' })
      return { ok: false }
    }
    const body = managerWebObject(rawParsed)
    if (!body) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return { ok: false }
    }
    return { ok: true, method, body, ...(contentType ? { contentType } : {}) }
  }
  return { ok: true, method, ...(contentType ? { contentType } : {}) }
}
