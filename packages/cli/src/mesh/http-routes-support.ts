import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskCreateInput,
  CordisXTaskReadInput,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
  CordisXTurnSubmitInput,
} from '../contracts.js'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import { decodePrincipalAssertionHeader } from './auth.js'
import { handleMeshCapabilityLocalManagerRoutes } from './http-routes-capabilities.js'
import { handleMeshChannelLocalManagerRoutes } from './http-routes-channels.js'
import { handleMeshModelServicesLocalManagerRoutes } from './http-routes-model-services.js'
import { handleMeshSystemUpdateLocalManagerRoutes } from './http-routes-system-update.js'
import { handleMeshPhase2LocalManagerRoutes } from './http-routes-phase2.js'
import {
  handleMeshDiscoveryLocalManagerRoutes,
  type MeshDiscoveryRouteDependencies,
} from '../manager-web-mesh-discovery-routes.js'
import { handleMeshTopologyLocalManagerRoutes } from './http-routes-topology.js'
import { normalizeMeshGroups } from './identity-store.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from './node-service.js'
import { effectivePeerDescriptor } from './peer-registry.js'
import {
  canMeshEdgeControl,
  isValidMeshNodeId,
  isValidMeshPeerLinkPolicy,
  isValidMeshZoneId,
  MESH_DEFAULT_MAX_DELEGATED_HOPS,
  MESH_HTTP_HEADERS,
  MESH_SCHEMA_VERSION,
  type MeshDelegatedRouteHop,
  type MeshPeerLinkPolicy,
  type MeshPrincipalAssertion,
  type MeshZoneId,
  validateMeshDelegatedRoute,
} from './protocol-v1.js'

const MAX_MESH_BODY_BYTES = 2 * 1024 * 1024

export interface MeshLocalTaskBridge {
  providerStatuses?(): readonly {
    readonly providerId: string
    readonly displayName: string
    readonly state: string
  }[]
  ensureReady?(): Promise<void>
  listRuntimeTargets?(): Promise<
    CordisXPlatformResult<{
      readonly targets: readonly {
        readonly runtimeId: string
        readonly runtimeLabel: string
        readonly serviceId: string
        readonly serviceLabel: string
        readonly model: CordisXModelDescriptor
      }[]
    }>
  >
  listModels(input: { readonly providerIds?: readonly string[] }): Promise<
    CordisXPlatformResult<{ readonly models: readonly CordisXModelDescriptor[] }>
  >
  listTasks(input: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>>
  readTask(input: CordisXTaskReadInput): Promise<CordisXPlatformResult<CordisXSessionProjection>>
  createTask(
    input: Omit<CordisXTaskCreateInput, 'initialMessage' | 'cwd'> & { readonly cwd: string },
  ): Promise<CordisXPlatformResult<CordisXSessionSummary>>
  submitTurn(input: CordisXTurnSubmitInput): Promise<CordisXPlatformResult<CordisXTurnStart>>
  controlTurn(input: CordisXTurnControlInput): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
  subscribeLifecycle?(
    listener: (event: {
      readonly session: { readonly providerId: string; readonly remoteSessionId: string }
      readonly turnId: string
      readonly type: string
      readonly output?: readonly { readonly type: 'text'; readonly text: string }[]
    }) => void,
  ): () => void
  readonly realtimeHub?: SessionRealtimeHub
}

export async function readMeshRawBody(req: IncomingMessage, maxBytes = MAX_MESH_BODY_BYTES): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.byteLength
    if (total > maxBytes) return null
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

export function parseMeshJsonObject(raw: Buffer): Record<string, unknown> | null {
  if (raw.byteLength === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function extractMeshHeaderAssertion(req: IncomingMessage): MeshPrincipalAssertion | null {
  const headerVal = req.headers[MESH_HTTP_HEADERS.principalAssertion.toLowerCase()]
  const encoded = typeof headerVal === 'string'
    ? headerVal
    : Array.isArray(headerVal)
    ? headerVal[0]
    : undefined
  return decodePrincipalAssertionHeader(encoded)
}

export function inferLocalProviderRuntimeId(providerId: string): string {
  if (providerId === 'acp-aiden' || providerId === 'aiden-local') return 'aiden'
  if (providerId === 'agy-local' || providerId === 'agy' || providerId.startsWith('acp-agy-')) return 'agy'
  if (
    providerId === 'claude-code-local'
    || providerId === 'claude-code'
    || providerId.startsWith('acp-claude-code-')
  ) {
    return 'claude-code'
  }
  if (providerId.startsWith('acp-dsh-')) return 'dsh'
  return 'codex'
}

export function mapMeshDiagnosticStatus(code: string): number {
  if (code === 'permission-denied' || code === 'permission-scope-denied') return 403
  if (code === 'task-not-found' || code === 'turn-not-found') return 404
  if (code === 'invalid-request' || code === 'invalid-provider' || code === 'invalid-model') return 400
  return 503
}

export function writeMeshJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

export function parseDurationToMs(raw: unknown, fallbackMs = 10 * 60_000): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.trunc(raw)
  if (typeof raw !== 'string' || !raw.trim()) return fallbackMs
  const match = /^(\d+)\s*(ms|s|m|h|d)?$/iu.exec(raw.trim())
  if (!match) throw new Error(`Invalid TTL duration "${raw}" (examples: 10m, 300s, 1h)`)
  const amount = Number.parseInt(match[1]!, 10)
  const unit = (match[2] ?? 's').toLowerCase()
  const multiplier = unit === 'ms'
    ? 1
    : unit === 's'
    ? 1_000
    : unit === 'm'
    ? 60_000
    : unit === 'h'
    ? 3_600_000
    : 86_400_000
  return amount * multiplier
}

export function extractZoneHint(
  url: URL,
  body: Record<string, unknown> | null,
  headerAssertion: MeshPrincipalAssertion | null,
): MeshZoneId | undefined {
  const fromBody = body && typeof body.zoneId === 'string' ? body.zoneId.trim() : undefined
  if (fromBody) return fromBody as MeshZoneId
  const sender = body?.sender as Record<string, unknown> | undefined
  if (sender && typeof sender.zoneId === 'string' && sender.zoneId.trim()) {
    return sender.zoneId.trim() as MeshZoneId
  }
  const bodyAssertion = body?.assertion as Record<string, unknown> | undefined
  if (bodyAssertion && typeof bodyAssertion.zoneId === 'string' && bodyAssertion.zoneId.trim()) {
    return bodyAssertion.zoneId.trim() as MeshZoneId
  }
  const fromQuery = url.searchParams.get('zoneId')?.trim()
  if (fromQuery) return fromQuery as MeshZoneId
  if (headerAssertion?.zoneId) return headerAssertion.zoneId
  return undefined
}

export function checkInboundEdgeControl(
  verified: VerifiedInboundMeshRequest,
  isWrite: boolean,
): { readonly ok: true; readonly linkPolicy?: MeshPeerLinkPolicy } | {
  readonly ok: false
  readonly status: 403
  readonly code: 'FORBIDDEN'
  readonly reason: string
} {
  const linkPolicy = verified.registry.getLinkPolicySync(verified.senderNodeId)
  if (!linkPolicy) return { ok: true }
  const action = isWrite ? 'inbound.manage' : 'inbound.observe'
  if (!canMeshEdgeControl(linkPolicy.controlDirection, action)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', reason: `edge-control-denied:${action}` }
  }
  return { ok: true, linkPolicy }
}

export function decodeDelegatedRouteQueryParam(raw: string | null): readonly MeshDelegatedRouteHop[] | undefined {
  if (!raw || raw.length > 16_384) return undefined
  try {
    return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as readonly MeshDelegatedRouteHop[]
  } catch {
    return []
  }
}

export async function maybeForwardDelegatedRequest(input: {
  readonly service: MeshNodeService
  readonly verified: VerifiedInboundMeshRequest
  readonly senderLinkPolicy?: MeshPeerLinkPolicy
  readonly method: 'GET' | 'POST' | 'PATCH'
  readonly pathname: string
  readonly url: URL
  readonly body: Record<string, unknown> | null
  readonly assertionInput: unknown
  readonly targetNodeId: string
  readonly incomingRoute: readonly MeshDelegatedRouteHop[] | undefined
  readonly isWrite: boolean
  readonly response: ServerResponse
}): Promise<boolean> {
  const {
    service,
    verified,
    senderLinkPolicy,
    method,
    pathname,
    url,
    body,
    assertionInput,
    targetNodeId,
    incomingRoute,
    isWrite,
    response,
  } = input

  if (!isValidMeshNodeId(targetNodeId)) {
    writeMeshJson(response, 400, { ok: false, error: 'INVALID_REQUEST', reason: 'invalid-target-node-id' })
    return true
  }
  if (!verified.zoneId || !isValidMeshZoneId(verified.zoneId)) {
    writeMeshJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'delegated-route-requires-zone' })
    return true
  }
  if (senderLinkPolicy?.maxDelegatedHops === 0) {
    writeMeshJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'delegated-forwarding-disabled' })
    return true
  }

  // Strictly resolve target ONLY within the exact same zoneId registry (never cross-zone!).
  const targetEntry = verified.registry.getPeerSync(targetNodeId)
  if (!targetEntry) {
    writeMeshJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'delegated-target-not-in-zone' })
    return true
  }
  if (targetEntry.linkPolicy) {
    const outboundAction = isWrite ? 'outbound.manage' : 'outbound.observe'
    if (!canMeshEdgeControl(targetEntry.linkPolicy.controlDirection, outboundAction)) {
      writeMeshJson(response, 403, {
        ok: false,
        error: 'FORBIDDEN',
        reason: `edge-control-denied:${outboundAction}`,
      })
      return true
    }
    if (targetEntry.linkPolicy.maxDelegatedHops === 0) {
      writeMeshJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'delegated-forwarding-disabled' })
      return true
    }
  }

  const priorHops = Array.isArray(incomingRoute) ? incomingRoute : []
  const verifiedPrincipal = await verified.auth.verifyPrincipalAssertion(assertionInput, verified.senderNodeId, {
    expectedZoneId: verified.zoneId,
    allowDelegatedOrigin: priorHops.length > 0,
  })
  if (!verifiedPrincipal.ok) {
    writeMeshJson(response, verifiedPrincipal.status, {
      ok: false,
      error: verifiedPrincipal.code,
      reason: verifiedPrincipal.reason,
      message: verifiedPrincipal.reason,
    })
    return true
  }

  const maxHops = Math.min(
    senderLinkPolicy?.maxDelegatedHops ?? MESH_DEFAULT_MAX_DELEGATED_HOPS,
    targetEntry.linkPolicy?.maxDelegatedHops ?? MESH_DEFAULT_MAX_DELEGATED_HOPS,
  )
  if (priorHops.length > 0) {
    const priorCheck = verified.auth.verifyDelegatedRoute({
      hops: priorHops,
      assertion: verifiedPrincipal.assertion,
      targetNodeId,
      expectedZoneId: verified.zoneId,
      immediateSenderNodeId: verified.senderNodeId,
      maxHops,
    })
    if (!priorCheck.ok) {
      writeMeshJson(response, priorCheck.status, {
        ok: false,
        error: priorCheck.code,
        reason: priorCheck.reason,
        message: priorCheck.reason,
      })
      return true
    }
  }

  const hop = verified.auth.signDelegatedRouteHop({
    assertion: verifiedPrincipal.assertion,
    targetNodeId,
    zoneId: verified.zoneId,
    previousHops: priorHops,
  })
  const nextRoute: readonly MeshDelegatedRouteHop[] = [...priorHops, hop]
  const routeCheck = validateMeshDelegatedRoute(nextRoute, verified.zoneId, maxHops)
  if (!routeCheck.ok) {
    writeMeshJson(response, 403, {
      ok: false,
      error: 'FORBIDDEN',
      reason: `delegated-route:${routeCheck.reason}`,
      message: `delegated-route:${routeCheck.reason}`,
    })
    return true
  }

  const forwardPathAndQuery = method === 'GET'
    ? (() => {
      const nextUrl = new URL(url.pathname + url.search, 'http://mesh.local')
      nextUrl.searchParams.set('zoneId', verified.zoneId)
      nextUrl.searchParams.set('targetNodeId', targetNodeId)
      nextUrl.searchParams.set(
        'delegatedRoute',
        Buffer.from(JSON.stringify(nextRoute), 'utf8').toString('base64url'),
      )
      return `${nextUrl.pathname}${nextUrl.search}`
    })()
    : pathname

  const forwardBody = (method === 'POST' || method === 'PATCH') && body
    ? {
      ...body,
      assertion: verifiedPrincipal.assertion,
      zoneId: verified.zoneId,
      targetNodeId,
      delegatedRoute: nextRoute,
    }
    : undefined

  const forwarded = await service.httpClient.requestPeerJson({
    peer: effectivePeerDescriptor(targetEntry),
    method,
    pathAndQuery: forwardPathAndQuery,
    ...(forwardBody ? { body: forwardBody } : {}),
    principalAssertion: verifiedPrincipal.assertion,
    authOverride: verified.auth,
    timeoutMs: 15_000,
  })
  if (forwarded.ok) {
    writeMeshJson(response, forwarded.status, forwarded.data ?? { ok: true })
    return true
  }
  writeMeshJson(response, forwarded.status || 503, {
    ok: false,
    error: forwarded.errorCode ?? 'DELEGATED_FORWARD_FAILED',
    reason: forwarded.errorMessage ?? 'Delegated request failed',
    message: forwarded.errorMessage ?? 'Delegated request failed',
  })
  return true
}

export async function verifyTaskPrincipalAndDelegation(input: {
  readonly verified: VerifiedInboundMeshRequest
  readonly senderLinkPolicy?: MeshPeerLinkPolicy
  readonly assertionInput: unknown
  readonly delegatedRoute?: readonly MeshDelegatedRouteHop[]
}): Promise<
  { readonly ok: true; readonly assertion: MeshPrincipalAssertion } | {
    readonly ok: false
    readonly status: 401 | 403
    readonly code: 'UNAUTHORIZED' | 'FORBIDDEN'
    readonly reason: string
  }
> {
  const { verified, senderLinkPolicy, assertionInput, delegatedRoute } = input
  if (delegatedRoute !== undefined) {
    if (!verified.zoneId || !isValidMeshZoneId(verified.zoneId)) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'delegated-route-requires-zone' }
    }
    const maxHops = senderLinkPolicy?.maxDelegatedHops ?? MESH_DEFAULT_MAX_DELEGATED_HOPS
    if (maxHops === 0) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'delegated-forwarding-disabled' }
    }
    const verifiedPrincipal = await verified.auth.verifyPrincipalAssertion(assertionInput, verified.senderNodeId, {
      expectedZoneId: verified.zoneId,
      allowDelegatedOrigin: true,
    })
    if (!verifiedPrincipal.ok) return verifiedPrincipal
    const routeVerified = verified.auth.verifyDelegatedRoute({
      hops: delegatedRoute,
      assertion: verifiedPrincipal.assertion,
      targetNodeId: verified.auth.nodeId,
      expectedZoneId: verified.zoneId,
      immediateSenderNodeId: verified.senderNodeId,
      maxHops,
    })
    if (!routeVerified.ok) return routeVerified
    return verifiedPrincipal
  }

  return await verified.auth.verifyPrincipalAssertion(assertionInput, verified.senderNodeId, {
    ...(verified.zoneId ? { expectedZoneId: verified.zoneId } : {}),
  })
}

/**
 * Handle Local Manager API `/api/mesh/*` routes (authenticated via local `ManagerPrincipal`).
 */
export async function handleMeshLocalManagerApiRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly searchParams?: URLSearchParams
  readonly body?: Record<string, unknown>
  readonly rawBody?: Buffer
  readonly contentType?: string
  readonly principal: ManagerPrincipal
  readonly canManageChannels?: boolean
  readonly canManageMesh?: boolean
  readonly response: ServerResponse
  readonly service: MeshNodeService
  readonly discoveryDeps?: MeshDiscoveryRouteDependencies
}): Promise<boolean> {
  const { method, pathname, searchParams, body, rawBody, contentType, principal, response, service, discoveryDeps } =
    input
  if (pathname !== '/api/mesh' && !pathname.startsWith('/api/mesh/')) return false

  if (isGuestPrincipal(principal)) {
    writeMeshJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  if (
    await handleMeshChannelLocalManagerRoutes({
      method,
      pathname,
      ...(searchParams ? { searchParams } : {}),
      ...(body ? { body } : {}),
      principal,
      ...(input.canManageChannels !== undefined ? { canManageChannels: input.canManageChannels } : {}),
      ...(input.canManageMesh !== undefined ? { canManageMesh: input.canManageMesh } : {}),
      response,
      service,
    })
  ) {
    return true
  }

  if (
    await handleMeshDiscoveryLocalManagerRoutes({
      method,
      pathname,
      ...(searchParams ? { searchParams } : {}),
      ...(body ? { body } : {}),
      principal,
      ...(input.canManageMesh !== undefined ? { canManageMesh: input.canManageMesh } : {}),
      response,
      service,
      ...(discoveryDeps ? { discoveryDeps } : {}),
    })
  ) {
    return true
  }

  if (
    await handleMeshCapabilityLocalManagerRoutes({
      method,
      pathname,
      ...(searchParams ? { searchParams } : {}),
      ...(body ? { body } : {}),
      principal,
      ...(input.canManageMesh !== undefined ? { canManageMesh: input.canManageMesh } : {}),
      response,
      service,
    })
  ) {
    return true
  }

  if (
    await handleMeshTopologyLocalManagerRoutes({
      method,
      pathname,
      ...(searchParams ? { searchParams } : {}),
      ...(body ? { body } : {}),
      principal,
      response,
      service,
    })
  ) {
    return true
  }

  if (
    await handleMeshPhase2LocalManagerRoutes({
      method,
      pathname,
      ...(searchParams ? { searchParams } : {}),
      ...(body ? { body } : {}),
      ...(rawBody ? { rawBody } : {}),
      ...(contentType ? { contentType } : {}),
      principal,
      response,
      service,
    })
  ) {
    return true
  }

  if (
    await handleMeshModelServicesLocalManagerRoutes({
      method,
      pathname,
      ...(body ? { body } : {}),
      principal,
      ...(input.canManageMesh !== undefined ? { canManageMesh: input.canManageMesh } : {}),
      response,
      service,
    })
  ) {
    return true
  }

  if (
    await handleMeshSystemUpdateLocalManagerRoutes({
      method,
      pathname,
      ...(body ? { body } : {}),
      principal,
      ...(input.canManageMesh !== undefined ? { canManageMesh: input.canManageMesh } : {}),
      response,
      service,
    })
  ) {
    return true
  }

  if (pathname === '/api/mesh/status' && method === 'GET') {
    const status = await service.getStatus()
    writeMeshJson(response, 200, status)
    return true
  }

  if (pathname === '/api/mesh/nodes' && method === 'GET') {
    const status = await service.getStatus()
    writeMeshJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      self: status.self,
      peers: status.peers,
      nodes: [
        { ...status.self, isSelf: true },
        ...status.peers.map(peer => ({ ...peer, isSelf: false })),
      ],
    })
    return true
  }

  if (pathname === '/api/mesh/zones' && method === 'GET') {
    const zones = await service.listZones()
    writeMeshJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      zones,
    })
    return true
  }

  // Mutations (/api/mesh/invite, /api/mesh/join, /api/mesh/revoke, /api/mesh/policy, /api/mesh/endpoint) require `admin` or `host.mesh.manage`.
  const isAdmin = input.canManageMesh ?? (isAdminPrincipal(principal) || principal.role === 'admin')
  if (!isAdmin) {
    writeMeshJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.mesh.manage' })
    return true
  }

  if (pathname === '/api/mesh/invite' && method === 'POST') {
    try {
      const ttlMs = parseDurationToMs(body?.ttl ?? body?.ttlMs, 10 * 60_000)
      const defaultGroups = Array.isArray(body?.groups)
        ? normalizeMeshGroups(body.groups.filter((g): g is string => typeof g === 'string'))
        : typeof body?.groups === 'string'
        ? normalizeMeshGroups(body.groups.split(','))
        : undefined
      const endpointOverride = typeof body?.endpoint === 'string' && body.endpoint.trim()
        ? body.endpoint.trim()
        : undefined
      const zoneId = typeof body?.zoneId === 'string' && body.zoneId.trim()
        ? body.zoneId.trim()
        : undefined
      if (zoneId !== undefined && !isValidMeshZoneId(zoneId)) {
        throw new Error(`Invalid zoneId "${zoneId}"`)
      }
      const linkPolicy = body?.linkPolicy !== undefined ? body.linkPolicy : undefined
      if (linkPolicy !== undefined && !isValidMeshPeerLinkPolicy(linkPolicy)) {
        throw new Error('Invalid MeshPeerLinkPolicy')
      }
      const minted = await service.createInvite({
        ttlMs,
        ...(defaultGroups ? { defaultGroups } : {}),
        ...(endpointOverride ? { endpointOverride } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(linkPolicy ? { linkPolicy } : {}),
      })
      writeMeshJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        token: minted.token,
        invite: minted.invite,
        qrPayload: minted.token,
      })
    } catch (error) {
      writeMeshJson(response, 400, {
        ok: false,
        error: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/join' && method === 'POST') {
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!token) {
      writeMeshJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'token is required' })
      return true
    }
    try {
      const displayName = typeof body?.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim()
        : undefined
      const endpointOverride = typeof body?.endpoint === 'string' && body.endpoint.trim()
        ? body.endpoint.trim()
        : undefined
      const groups = Array.isArray(body?.groups)
        ? normalizeMeshGroups(body.groups.filter((g): g is string => typeof g === 'string'))
        : undefined
      const zoneId = typeof body?.zoneId === 'string' && body.zoneId.trim()
        ? body.zoneId.trim()
        : undefined
      if (zoneId !== undefined && !isValidMeshZoneId(zoneId)) {
        throw new Error(`Invalid zoneId "${zoneId}"`)
      }
      const linkPolicy = body?.linkPolicy !== undefined ? body.linkPolicy : undefined
      if (linkPolicy !== undefined && !isValidMeshPeerLinkPolicy(linkPolicy)) {
        throw new Error('Invalid MeshPeerLinkPolicy')
      }
      const joined = await service.joinWithInviteToken({
        token,
        ...(displayName ? { displayName } : {}),
        ...(endpointOverride ? { selfEndpointOverride: endpointOverride } : {}),
        ...(groups ? { groups } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(linkPolicy ? { linkPolicy } : {}),
      })
      writeMeshJson(response, 200, joined)
    } catch (error) {
      writeMeshJson(response, 400, {
        ok: false,
        error: 'JOIN_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/policy' && method === 'POST') {
    const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim() : ''
    if (!isValidMeshNodeId(nodeId)) {
      writeMeshJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Valid nodeId is required' })
      return true
    }
    const action = typeof body?.action === 'string' ? body.action : 'set'
    try {
      if (action === 'show' || action === 'get') {
        const zoneId = typeof body?.zoneId === 'string' && isValidMeshZoneId(body.zoneId.trim())
          ? (body.zoneId.trim() as MeshZoneId)
          : undefined
        const policy = await service.getPeerLinkPolicy(nodeId, zoneId)
        writeMeshJson(response, 200, {
          schemaVersion: MESH_SCHEMA_VERSION,
          ok: true,
          nodeId,
          policy: policy ?? null,
        })
        return true
      }
      if (!isValidMeshPeerLinkPolicy(body?.policy)) {
        writeMeshJson(response, 400, {
          ok: false,
          error: 'INVALID_REQUEST',
          message: 'Valid MeshPeerLinkPolicy is required',
        })
        return true
      }
      const saved = await service.setPeerLinkPolicy(nodeId, body.policy)
      writeMeshJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId,
        policy: saved,
      })
    } catch (error) {
      writeMeshJson(response, 400, {
        ok: false,
        error: 'POLICY_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/endpoint' && method === 'POST') {
    const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim() : ''
    if (!isValidMeshNodeId(nodeId)) {
      writeMeshJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Valid nodeId is required' })
      return true
    }
    const action = typeof body?.action === 'string' ? body.action : 'set'
    const zoneId = typeof body?.zoneId === 'string' && body.zoneId.trim()
      ? body.zoneId.trim()
      : undefined
    if (zoneId !== undefined && !isValidMeshZoneId(zoneId)) {
      writeMeshJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: `Invalid zoneId "${zoneId}"` })
      return true
    }
    try {
      if (action === 'show' || action === 'get') {
        const endpointOverrides = await service.getPeerEndpointOverrides(nodeId, zoneId)
        writeMeshJson(response, 200, {
          schemaVersion: MESH_SCHEMA_VERSION,
          ok: true,
          nodeId,
          endpointOverrides: endpointOverrides ?? null,
        })
        return true
      }
      if (action === 'clear') {
        await service.setPeerEndpointOverrides(nodeId, undefined, zoneId)
        writeMeshJson(response, 200, {
          schemaVersion: MESH_SCHEMA_VERSION,
          ok: true,
          nodeId,
          endpointOverrides: null,
        })
        return true
      }
      if (action !== 'set' || !Array.isArray(body?.endpoints)) {
        writeMeshJson(response, 400, {
          ok: false,
          error: 'INVALID_REQUEST',
          message: 'Valid action (show|set|clear) and endpoints array are required',
        })
        return true
      }
      const saved = await service.setPeerEndpointOverrides(nodeId, body.endpoints, zoneId)
      writeMeshJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId,
        endpointOverrides: saved ?? null,
      })
    } catch (error) {
      writeMeshJson(response, 400, {
        ok: false,
        error: 'ENDPOINT_OVERRIDE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/revoke' && method === 'POST') {
    const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim() : ''
    if (!isValidMeshNodeId(nodeId)) {
      writeMeshJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Valid nodeId is required' })
      return true
    }
    const reason = typeof body?.reason === 'string' && body.reason.trim()
      ? body.reason.trim()
      : 'Revoked by administrator'
    const zoneId = typeof body?.zoneId === 'string' && body.zoneId.trim()
      ? body.zoneId.trim()
      : undefined
    if (zoneId !== undefined && !isValidMeshZoneId(zoneId)) {
      writeMeshJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: `Invalid zoneId "${zoneId}"` })
      return true
    }
    try {
      const revocation = await service.revokePeer({
        nodeId,
        reason,
        signerPrincipalId: 'accountId' in principal ? principal.accountId : 'owner',
        ...(zoneId ? { zoneId } : {}),
      })
      writeMeshJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        revocation,
      })
    } catch (error) {
      writeMeshJson(response, 400, {
        ok: false,
        error: 'REVOKE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  writeMeshJson(response, 404, { error: 'NOT_FOUND' })
  return true
}
