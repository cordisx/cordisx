import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import {
  type CapabilityAccessLevel,
  type CapabilityAccessPolicy,
  type CapabilityAccessPolicyPatch,
  getEffectiveCapabilityAccessLevel,
  isValidCapabilityId,
  isWriteCapabilityLevel,
  type MeshCapabilityDescriptor,
  type MeshCapabilityInvokeResult,
  type MeshNodeCapabilityEntry,
  resolveDefaultCapabilityPolicy,
} from './capabilities.js'
import {
  checkInboundEdgeControl,
  decodeDelegatedRouteQueryParam,
  extractMeshHeaderAssertion,
  maybeForwardDelegatedRequest,
  verifyTaskPrincipalAndDelegation,
  writeMeshJson as writeJson,
} from './http-routes-support.js'
import type { MeshNodeService, MeshZoneRuntime, VerifiedInboundMeshRequest } from './node-service.js'
import {
  canMeshEdgeControl,
  isValidMeshNodeId,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  MESH_SCHEMA_VERSION,
  type MeshAdvertisedDeviceEndpoint,
  type MeshDelegatedRouteHop,
  type MeshPrincipalAssertion,
  type MeshPrincipalRole,
  type MeshZoneId,
} from './protocol-v1.js'

const LOCAL_NODE_CAPS_RE = /^\/api\/mesh\/nodes\/([^/]+)\/capabilities$/u
const LOCAL_NODE_CAP_POLICY_RE = /^\/api\/mesh\/nodes\/([^/]+)\/capabilities\/([^/]+)\/policy$/u
const LOCAL_NODE_CAP_INVOKE_RE = /^\/api\/mesh\/nodes\/([^/]+)\/capabilities\/([^/]+)\/invoke$/u
const PEER_CAP_INVOKE_BY_ID_RE = /^\/mesh\/v1\/capabilities\/([^/]+)\/invoke$/u

export interface MeshNodeCapabilitiesResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly zoneId?: MeshZoneId
  readonly cached?: boolean
  readonly offline?: boolean
  readonly capabilities: readonly MeshNodeCapabilityEntry[]
  readonly deviceEndpoints: readonly MeshAdvertisedDeviceEndpoint[]
}

export interface MeshCapabilityPolicyUpdateResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly capabilityId: string
  readonly policy: CapabilityAccessPolicy
  readonly effectiveAccessLevel: CapabilityAccessLevel
}

export interface MeshCapabilityInvokeApiResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly capabilityId: string
  readonly action: string
  readonly result: MeshCapabilityInvokeResult
  readonly delegated?: boolean
  readonly viaNodeId?: string
}

interface ResolvedPeerTarget {
  readonly runtime: MeshZoneRuntime
  readonly targetPeer?: ReturnType<MeshZoneRuntime['registry']['getPeerSync']>
  readonly transportPeer: NonNullable<ReturnType<MeshZoneRuntime['registry']['getPeerSync']>>
  readonly delegated: boolean
  readonly viaNodeId?: string
  readonly effectiveZoneId: MeshZoneId
}

function principalRole(principal: ManagerPrincipal): MeshPrincipalRole {
  if (isGuestPrincipal(principal)) return 'viewer'
  if (isAdminPrincipal(principal) || principal.role === 'admin') return 'admin'
  return principal.role === 'viewer' ? 'viewer' : 'member'
}

function defaultOwnerPrincipal(): ManagerPrincipal {
  return {
    kind: 'owner',
    accountId: 'local-owner',
    role: 'admin',
    displayName: 'Mesh Owner',
  }
}

function parseOptionalZone(raw: unknown): MeshZoneId | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const trimmed = raw.trim()
  if (!isValidMeshZoneId(trimmed)) throw new Error(`Invalid zoneId "${trimmed}"`)
  return trimmed
}

function hasHttpEndpoint(peer: NonNullable<ReturnType<MeshZoneRuntime['registry']['getPeerSync']>>): boolean {
  return peer.descriptor.endpoints.some(ep => ep.url.startsWith('http://') || ep.url.startsWith('https://'))
}

function resolvePeerTarget(
  service: MeshNodeService,
  targetNodeId: string,
  options: { readonly zoneId?: MeshZoneId; readonly viaNodeId?: string } = {},
): ResolvedPeerTarget | { readonly error: string; readonly status: 403 | 404 | 503; readonly code: string } {
  const candidateZones: MeshZoneId[] = options.zoneId ? [options.zoneId] : [...service.listJoinedZoneIds()]
  if (candidateZones.length === 0) {
    return { status: 404, code: 'PEER_NOT_FOUND', error: `Peer node "${targetNodeId}" not found (no joined zones)` }
  }

  for (const zId of candidateZones) {
    const rt = service.getZoneRuntime(zId)
    if (!rt) continue
    if (options.viaNodeId) {
      const viaEntry = rt.registry.getPeerSync(options.viaNodeId)
      if (!viaEntry) continue
      const directTarget = rt.registry.getPeerSync(targetNodeId)
      return {
        runtime: rt,
        ...(directTarget ? { targetPeer: directTarget } : {}),
        transportPeer: viaEntry,
        delegated: true,
        viaNodeId: options.viaNodeId,
        effectiveZoneId: rt.zoneId,
      }
    }
    const directEntry = rt.registry.getPeerSync(targetNodeId)
    if (directEntry) {
      // Auto-delegate through tagged relay peer in the SAME zone if target has no direct HTTP endpoint.
      const taggedVia = directEntry.descriptor.tags?.viaNodeId?.trim()
      if (!hasHttpEndpoint(directEntry) && taggedVia && isValidMeshNodeId(taggedVia)) {
        const viaEntry = rt.registry.getPeerSync(taggedVia)
        if (viaEntry && hasHttpEndpoint(viaEntry)) {
          return {
            runtime: rt,
            targetPeer: directEntry,
            transportPeer: viaEntry,
            delegated: true,
            viaNodeId: taggedVia,
            effectiveZoneId: rt.zoneId,
          }
        }
      }
      return {
        runtime: rt,
        targetPeer: directEntry,
        transportPeer: directEntry,
        delegated: false,
        effectiveZoneId: rt.zoneId,
      }
    }
  }

  return {
    status: 404,
    code: 'PEER_NOT_FOUND',
    error: `Peer node "${targetNodeId}" not found in joined Mesh zones`,
  }
}

function buildCachedPeerCapabilities(
  targetNodeId: string,
  peerEntry: NonNullable<ReturnType<MeshZoneRuntime['registry']['getPeerSync']>>,
  zoneId: MeshZoneId,
): MeshNodeCapabilitiesResponse {
  const summaries = peerEntry.descriptor.capabilities.deviceCapabilities ?? []
  const capabilities: MeshNodeCapabilityEntry[] = summaries.map(summary => {
    const descriptor: MeshCapabilityDescriptor = {
      id: summary.id,
      kind: summary.kind,
      ...(summary.deviceClass ? { deviceClass: summary.deviceClass } : {}),
      ...(summary.carrier ? { carrier: summary.carrier } : {}),
      label: summary.label,
      version: summary.version,
      available: summary.available,
      transport: summary.transport,
      actions: summary.actions,
      ...(summary.endpoints ? { endpoints: summary.endpoints } : {}),
    }
    const accessLevel: CapabilityAccessLevel = summary.accessLevel ?? 'disabled'
    const enabled = summary.enabled ?? (accessLevel !== 'disabled')
    const policy: CapabilityAccessPolicy = {
      ...resolveDefaultCapabilityPolicy(summary.id),
      enabled,
      accessLevel,
    }
    return {
      descriptor,
      policy,
      effectiveAccessLevel: getEffectiveCapabilityAccessLevel(policy),
      sourceNodeId: targetNodeId,
    }
  })
  return {
    schemaVersion: MESH_SCHEMA_VERSION,
    ok: true,
    nodeId: targetNodeId,
    displayName: peerEntry.descriptor.displayName,
    isSelf: false,
    zoneId,
    cached: true,
    offline: peerEntry.descriptor.health === 'offline',
    capabilities,
    deviceEndpoints: peerEntry.descriptor.capabilities.deviceEndpoints ?? [],
  }
}

/**
 * List capabilities and effective policies for the local node or a remote peer node
 * (direct or multi-hop delegated relay).
 */
export async function listNodeCapabilitiesViaMesh(input: {
  readonly service: MeshNodeService
  readonly nodeId?: string
  readonly zoneId?: MeshZoneId
  readonly viaNodeId?: string
  readonly principal?: ManagerPrincipal
}): Promise<
  | { readonly ok: true; readonly data: MeshNodeCapabilitiesResponse }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly reason: string }
> {
  const { service, zoneId, viaNodeId } = input
  const self = await service.getSelfDescriptor(undefined, zoneId)
  const requestedNodeId = input.nodeId?.trim()
  const isSelf = !requestedNodeId
    || requestedNodeId === 'self'
    || requestedNodeId === 'local'
    || requestedNodeId === self.nodeId

  if (isSelf) {
    const capabilities = await service.capabilities.listLocalCapabilities(self.nodeId)
    const deviceEndpoints = service.capabilities.listAdvertisedDeviceEndpoints()
    return {
      ok: true,
      data: {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId: self.nodeId,
        displayName: self.displayName,
        isSelf: true,
        ...(zoneId ? { zoneId } : self.zoneId ? { zoneId: self.zoneId } : {}),
        capabilities,
        deviceEndpoints,
      },
    }
  }

  if (!isValidMeshNodeId(requestedNodeId)) {
    return { ok: false, status: 400, code: 'INVALID_NODE_ID', reason: `Invalid nodeId "${requestedNodeId}"` }
  }

  const resolved = resolvePeerTarget(service, requestedNodeId, {
    ...(zoneId ? { zoneId } : {}),
    ...(viaNodeId ? { viaNodeId } : {}),
  })
  if ('error' in resolved) {
    return { ok: false, status: resolved.status, code: resolved.code, reason: resolved.error }
  }

  if (resolved.transportPeer.linkPolicy) {
    if (!canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, 'outbound.observe')) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        reason: `edge-control-denied:outbound.observe`,
      }
    }
  }

  const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
  const assertion = resolved.runtime.auth.signPrincipalAssertion(
    input.principal ?? defaultOwnerPrincipal(),
    ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
  )
  const query = new URLSearchParams()
  if (effectiveZone) query.set('zoneId', effectiveZone)
  if (resolved.delegated) query.set('targetNodeId', requestedNodeId)
  const pathAndQuery = query.toString() ? `/mesh/v1/capabilities?${query.toString()}` : '/mesh/v1/capabilities'

  const res = await service.httpClient.requestPeerJson<MeshNodeCapabilitiesResponse>({
    peer: resolved.transportPeer.descriptor,
    method: 'GET',
    pathAndQuery,
    principalAssertion: assertion,
    authOverride: resolved.runtime.auth,
    timeoutMs: 10_000,
  })
  if (res.ok && res.data && res.data.ok) {
    return {
      ok: true,
      data: {
        ...res.data,
        isSelf: false,
      },
    }
  }

  // Graceful fallback to cached heartbeat-advertised descriptors when peer is offline/unreachable.
  if (resolved.targetPeer && (res.status === 0 || res.status === 503 || res.status === 504)) {
    return {
      ok: true,
      data: buildCachedPeerCapabilities(requestedNodeId, resolved.targetPeer, resolved.effectiveZoneId),
    }
  }

  return {
    ok: false,
    status: res.status || 503,
    code: res.errorCode ?? 'PEER_CAPABILITIES_FAILED',
    reason: res.errorMessage ?? 'Failed to query remote peer capabilities',
  }
}

/**
 * Update per-capability exposure policy on local node or an authorized remote peer node.
 */
export async function updateNodeCapabilityPolicyViaMesh(input: {
  readonly service: MeshNodeService
  readonly nodeId: string
  readonly capabilityId: string
  readonly patch: CapabilityAccessPolicyPatch
  readonly zoneId?: MeshZoneId
  readonly viaNodeId?: string
  readonly principal?: ManagerPrincipal
}): Promise<
  | { readonly ok: true; readonly data: MeshCapabilityPolicyUpdateResponse }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly reason: string }
> {
  const { service, capabilityId, patch, zoneId, viaNodeId } = input
  if (!isValidCapabilityId(capabilityId)) {
    return { ok: false, status: 400, code: 'INVALID_CAPABILITY_ID', reason: `Invalid capabilityId "${capabilityId}"` }
  }
  const self = await service.getSelfDescriptor(undefined, zoneId)
  const requestedNodeId = input.nodeId.trim()
  const isSelf = requestedNodeId === 'self' || requestedNodeId === 'local' || requestedNodeId === self.nodeId

  if (isSelf) {
    try {
      const policy = await service.capabilities.setPolicy(capabilityId, patch)
      return {
        ok: true,
        data: {
          schemaVersion: MESH_SCHEMA_VERSION,
          ok: true,
          nodeId: self.nodeId,
          capabilityId,
          policy,
          effectiveAccessLevel: getEffectiveCapabilityAccessLevel(policy),
        },
      }
    } catch (error) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_POLICY',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  if (!isValidMeshNodeId(requestedNodeId)) {
    return { ok: false, status: 400, code: 'INVALID_NODE_ID', reason: `Invalid nodeId "${requestedNodeId}"` }
  }

  const resolved = resolvePeerTarget(service, requestedNodeId, {
    ...(zoneId ? { zoneId } : {}),
    ...(viaNodeId ? { viaNodeId } : {}),
  })
  if ('error' in resolved) {
    return { ok: false, status: resolved.status, code: resolved.code, reason: resolved.error }
  }

  if (resolved.transportPeer.linkPolicy) {
    if (!canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, 'outbound.manage')) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        reason: 'edge-control-denied:outbound.manage',
      }
    }
  }

  const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
  const assertion = resolved.runtime.auth.signPrincipalAssertion(
    input.principal ?? defaultOwnerPrincipal(),
    ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
  )

  const res = await service.httpClient.requestPeerJson<MeshCapabilityPolicyUpdateResponse>({
    peer: resolved.transportPeer.descriptor,
    method: 'POST',
    pathAndQuery: '/mesh/v1/capabilities/policy',
    body: {
      schemaVersion: MESH_SCHEMA_VERSION,
      capabilityId,
      patch,
      assertion,
      ...(effectiveZone ? { zoneId: effectiveZone } : {}),
      ...(resolved.delegated ? { targetNodeId: requestedNodeId } : {}),
    },
    principalAssertion: assertion,
    authOverride: resolved.runtime.auth,
    timeoutMs: 10_000,
  })
  if (res.ok && res.data && res.data.ok) {
    return { ok: true, data: res.data }
  }
  return {
    ok: false,
    status: res.status || 503,
    code: res.errorCode ?? 'PEER_POLICY_UPDATE_FAILED',
    reason: res.errorMessage ?? 'Failed to update remote peer capability policy',
  }
}

/**
 * Invoke an authorized capability action on the local node OR proxy securely over
 * the authenticated Mesh link (including multi-hop relay if configured).
 */
export async function invokeNodeCapabilityViaMesh(input: {
  readonly service: MeshNodeService
  readonly nodeId: string
  readonly capabilityId: string
  readonly action: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly zoneId?: MeshZoneId
  readonly viaNodeId?: string
  readonly approved?: boolean
  readonly timeoutMs?: number
  readonly principal?: ManagerPrincipal
}): Promise<
  | { readonly ok: true; readonly data: MeshCapabilityInvokeApiResponse }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly reason: string }
> {
  const { service, capabilityId, action, zoneId, viaNodeId } = input
  if (!isValidCapabilityId(capabilityId)) {
    return { ok: false, status: 400, code: 'INVALID_CAPABILITY_ID', reason: `Invalid capabilityId "${capabilityId}"` }
  }
  if (typeof action !== 'string' || !action.trim()) {
    return { ok: false, status: 400, code: 'INVALID_ACTION', reason: 'action is required' }
  }

  const principal = input.principal ?? defaultOwnerPrincipal()
  const role = principalRole(principal)
  const self = await service.getSelfDescriptor(undefined, zoneId)
  const requestedNodeId = input.nodeId.trim()
  const isSelf = requestedNodeId === 'self' || requestedNodeId === 'local' || requestedNodeId === self.nodeId

  if (isSelf) {
    const invoked = await service.capabilities.invokeLocal({
      capabilityId,
      action: action.trim(),
      ...(input.params ? { params: input.params } : {}),
      callerNodeId: self.nodeId,
      targetNodeId: self.nodeId,
      callerRole: role,
      ...(zoneId ? { zoneId } : {}),
      ...(input.approved !== undefined ? { approved: input.approved } : {}),
    })
    if (!invoked.ok) return invoked
    return {
      ok: true,
      data: {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId: self.nodeId,
        capabilityId,
        action: action.trim(),
        result: invoked.result,
      },
    }
  }

  if (!isValidMeshNodeId(requestedNodeId)) {
    return { ok: false, status: 400, code: 'INVALID_NODE_ID', reason: `Invalid nodeId "${requestedNodeId}"` }
  }

  const resolved = resolvePeerTarget(service, requestedNodeId, {
    ...(zoneId ? { zoneId } : {}),
    ...(viaNodeId ? { viaNodeId } : {}),
  })
  if ('error' in resolved) {
    return { ok: false, status: resolved.status, code: resolved.code, reason: resolved.error }
  }

  // Check outbound edge direction conservatively before sending over the wire.
  if (resolved.transportPeer.linkPolicy) {
    const outboundAllowed = canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, 'outbound.observe')
    if (!outboundAllowed) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        reason: 'edge-control-denied:outbound.observe',
      }
    }
  }

  const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
  const assertion = resolved.runtime.auth.signPrincipalAssertion(
    principal,
    ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
  )

  const res = await service.httpClient.requestPeerJson<MeshCapabilityInvokeApiResponse>({
    peer: resolved.transportPeer.descriptor,
    method: 'POST',
    pathAndQuery: '/mesh/v1/capabilities/invoke',
    body: {
      schemaVersion: MESH_SCHEMA_VERSION,
      capabilityId,
      action: action.trim(),
      params: input.params ?? {},
      assertion,
      ...(effectiveZone ? { zoneId: effectiveZone } : {}),
      ...(resolved.delegated ? { targetNodeId: requestedNodeId } : {}),
      ...(input.approved !== undefined ? { approved: input.approved } : {}),
    },
    principalAssertion: assertion,
    authOverride: resolved.runtime.auth,
    timeoutMs: Math.max(1_000, Math.min(60_000, input.timeoutMs ?? 20_000)),
  })
  if (res.ok && res.data && res.data.ok) {
    return {
      ok: true,
      data: {
        ...res.data,
        ...(resolved.delegated ? { delegated: true, viaNodeId: resolved.viaNodeId } : {}),
      },
    }
  }
  return {
    ok: false,
    status: res.status || 503,
    code: res.errorCode ?? 'PEER_CAPABILITY_INVOKE_FAILED',
    reason: res.errorMessage ?? 'Failed to invoke capability on remote peer',
  }
}

// ---------------------------------------------------------------------------
// Peer-to-Peer `/mesh/v1/capabilities*` Routes (Mutual Ed25519 authenticated)
// ---------------------------------------------------------------------------

export async function handleMeshCapabilityPeerRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly method: string
  readonly parsedBody: Record<string, unknown> | null
  readonly verified: VerifiedInboundMeshRequest
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { request, response, url, method, parsedBody, verified, service } = input

  const peerInvokeByIdMatch = PEER_CAP_INVOKE_BY_ID_RE.exec(url.pathname)
  if (
    url.pathname !== '/mesh/v1/capabilities'
    && url.pathname !== '/mesh/v1/capabilities/invoke'
    && url.pathname !== '/mesh/v1/capabilities/policy'
    && !peerInvokeByIdMatch
  ) {
    return false
  }

  const headerAssertion = extractMeshHeaderAssertion(request)

  if (url.pathname === '/mesh/v1/capabilities' && method === 'GET') {
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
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
    const authz = verified.auth.authorizeAction(verifiedPrincipal.assertion, 'mesh.view')
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
      return true
    }
    const self = await service.getSelfDescriptor(undefined, verified.zoneId)
    const capabilities = await service.capabilities.listLocalCapabilities(self.nodeId)
    const deviceEndpoints = service.capabilities.listAdvertisedDeviceEndpoints()
    const payload: MeshNodeCapabilitiesResponse = {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      nodeId: self.nodeId,
      displayName: self.displayName,
      isSelf: false,
      ...(verified.zoneId ? { zoneId: verified.zoneId } : {}),
      capabilities,
      deviceEndpoints,
    }
    writeJson(response, 200, payload)
    return true
  }

  if (method !== 'POST') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (!parsedBody) {
    writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
    return true
  }

  if (url.pathname === '/mesh/v1/capabilities/policy') {
    const edgeCheck = checkInboundEdgeControl(verified, true)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const targetNodeId = typeof parsedBody.targetNodeId === 'string' ? parsedBody.targetNodeId.trim() : undefined
    const delegatedRoute = Array.isArray(parsedBody.delegatedRoute)
      ? (parsedBody.delegatedRoute as readonly MeshDelegatedRouteHop[])
      : undefined
    const assertionInput = (parsedBody.assertion as MeshPrincipalAssertion | undefined) ?? headerAssertion
    if (targetNodeId && targetNodeId !== verified.auth.nodeId) {
      return await maybeForwardDelegatedRequest({
        service,
        verified,
        ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
        method: 'POST',
        pathname: url.pathname,
        url,
        body: parsedBody,
        assertionInput,
        targetNodeId,
        incomingRoute: delegatedRoute,
        isWrite: true,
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
    const authz = verified.auth.authorizeAction(verifiedPrincipal.assertion, 'peer.manage')
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
      return true
    }
    const capabilityId = typeof parsedBody.capabilityId === 'string' ? parsedBody.capabilityId.trim() : ''
    const patch = parsedBody.patch && typeof parsedBody.patch === 'object' && !Array.isArray(parsedBody.patch)
      ? (parsedBody.patch as CapabilityAccessPolicyPatch)
      : undefined
    if (!isValidCapabilityId(capabilityId) || !patch) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'capabilityId and patch are required' })
      return true
    }
    try {
      const policy = await service.capabilities.setPolicy(capabilityId, patch)
      writeJson(
        response,
        200,
        {
          schemaVersion: MESH_SCHEMA_VERSION,
          ok: true,
          nodeId: verified.auth.nodeId,
          capabilityId,
          policy,
          effectiveAccessLevel: getEffectiveCapabilityAccessLevel(policy),
        } satisfies MeshCapabilityPolicyUpdateResponse,
      )
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'INVALID_POLICY',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (url.pathname === '/mesh/v1/capabilities/invoke' || peerInvokeByIdMatch) {
    const pathCapabilityId = peerInvokeByIdMatch ? decodeURIComponent(peerInvokeByIdMatch[1]!).trim() : undefined
    const bodyCapabilityId = typeof parsedBody.capabilityId === 'string' ? parsedBody.capabilityId.trim() : ''
    if (pathCapabilityId && bodyCapabilityId && pathCapabilityId !== bodyCapabilityId) {
      writeJson(response, 400, {
        ok: false,
        error: 'INVALID_REQUEST',
        message: 'capabilityId in path and body must match',
      })
      return true
    }
    const capabilityId = pathCapabilityId || bodyCapabilityId
    const action = typeof parsedBody.action === 'string' ? parsedBody.action.trim() : ''
    const params = parsedBody.params && typeof parsedBody.params === 'object' && !Array.isArray(parsedBody.params)
      ? (parsedBody.params as Record<string, unknown>)
      : {}
    if (!isValidCapabilityId(capabilityId) || !action) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'capabilityId and action are required' })
      return true
    }

    const targetNodeId = typeof parsedBody.targetNodeId === 'string' ? parsedBody.targetNodeId.trim() : undefined
    const delegatedRoute = Array.isArray(parsedBody.delegatedRoute)
      ? (parsedBody.delegatedRoute as readonly MeshDelegatedRouteHop[])
      : undefined
    const assertionInput = (parsedBody.assertion as MeshPrincipalAssertion | undefined) ?? headerAssertion

    // Determine whether this invocation requires manage (write) edge control when forwarding.
    const localHandler = service.capabilities.getHandler(capabilityId)
    const localDesc = localHandler ? await localHandler.describe() : undefined
    const requiredForForward = localHandler && localDesc
      ? (localHandler.requiredAccessLevel?.(action, params) ?? localDesc.actionLevels?.[action] ?? 'full-control')
      : 'interact'
    const isWriteForEdge = isWriteCapabilityLevel(requiredForForward)

    if (targetNodeId && targetNodeId !== verified.auth.nodeId) {
      const edgeCheck = checkInboundEdgeControl(verified, isWriteForEdge)
      if (!edgeCheck.ok) {
        writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
        return true
      }
      return await maybeForwardDelegatedRequest({
        service,
        verified,
        ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
        method: 'POST',
        pathname: url.pathname,
        url,
        body: parsedBody,
        assertionInput,
        targetNodeId,
        incomingRoute: delegatedRoute,
        isWrite: isWriteForEdge,
        response,
      })
    }

    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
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
      writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'guest-cannot-invoke-capabilities' })
      return true
    }

    const effectiveCallerNodeId = verifiedPrincipal.assertion.originNodeId
    const effectiveZoneId = verified.zoneId ?? verifiedPrincipal.assertion.zoneId ?? MESH_DEFAULT_ZONE_ID
    const invoked = await service.capabilities.invokeLocal({
      capabilityId,
      action,
      params,
      callerNodeId: effectiveCallerNodeId,
      targetNodeId: verified.auth.nodeId,
      callerRole: verifiedPrincipal.assertion.role,
      zoneId: effectiveZoneId,
      ...(edgeCheck.linkPolicy ? { linkPolicy: edgeCheck.linkPolicy } : {}),
      ...(typeof parsedBody.approved === 'boolean' ? { approved: parsedBody.approved } : {}),
    })
    if (!invoked.ok) {
      writeJson(response, invoked.status, {
        ok: false,
        error: invoked.code,
        reason: invoked.reason,
        message: invoked.reason,
      })
      return true
    }

    const resPayload: MeshCapabilityInvokeApiResponse = {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      nodeId: verified.auth.nodeId,
      capabilityId,
      action,
      result: invoked.result,
    }
    writeJson(response, 200, resPayload)
    return true
  }

  return false
}

// ---------------------------------------------------------------------------
// Local Manager API `/api/mesh/nodes/:nodeId/capabilities*` Routes
// ---------------------------------------------------------------------------

export async function handleMeshCapabilityLocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly searchParams?: URLSearchParams
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly canManageMesh?: boolean
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { method, pathname, searchParams, body, principal, response, service } = input

  const isLocalCapsConvenience = pathname === '/api/mesh/capabilities'
  const listMatch = LOCAL_NODE_CAPS_RE.exec(pathname)
  const policyMatch = LOCAL_NODE_CAP_POLICY_RE.exec(pathname)
  const invokeMatch = LOCAL_NODE_CAP_INVOKE_RE.exec(pathname)

  if (!isLocalCapsConvenience && !listMatch && !policyMatch && !invokeMatch) {
    return false
  }

  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN' })
    return true
  }

  let zoneId: MeshZoneId | undefined
  try {
    zoneId = parseOptionalZone(searchParams?.get('zoneId') ?? body?.zoneId)
  } catch (error) {
    writeJson(response, 400, {
      ok: false,
      error: 'INVALID_REQUEST',
      message: error instanceof Error ? error.message : String(error),
    })
    return true
  }

  const viaNodeIdRaw = searchParams?.get('viaNodeId')
    ?? (typeof body?.viaNodeId === 'string' ? body.viaNodeId : undefined)
  const viaNodeId = viaNodeIdRaw?.trim() || undefined
  if (viaNodeId !== undefined && !isValidMeshNodeId(viaNodeId)) {
    writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: `Invalid viaNodeId "${viaNodeId}"` })
    return true
  }

  if ((isLocalCapsConvenience || listMatch) && method === 'GET') {
    const nodeId = listMatch ? decodeURIComponent(listMatch[1]!) : 'self'
    const listed = await listNodeCapabilitiesViaMesh({
      service,
      nodeId,
      ...(zoneId ? { zoneId } : {}),
      ...(viaNodeId ? { viaNodeId } : {}),
      principal,
    })
    if (!listed.ok) {
      writeJson(response, listed.status, {
        ok: false,
        error: listed.code,
        reason: listed.reason,
        message: listed.reason,
      })
      return true
    }
    writeJson(response, 200, listed.data)
    return true
  }

  if (policyMatch && (method === 'PUT' || method === 'POST')) {
    const canManage = input.canManageMesh ?? (isAdminPrincipal(principal) || principal.role === 'admin')
    if (!canManage) {
      writeJson(response, 403, {
        ok: false,
        error: 'FORBIDDEN',
        reason: 'host.mesh.manage-or-platform-required',
        message: 'Requires host.mesh.manage or host.settings.platform permission',
      })
      return true
    }
    const nodeId = decodeURIComponent(policyMatch[1]!)
    const capabilityId = decodeURIComponent(policyMatch[2]!)
    const patchSource = body?.policy && typeof body.policy === 'object' && !Array.isArray(body.policy)
      ? (body.policy as CapabilityAccessPolicyPatch)
      : (body as CapabilityAccessPolicyPatch | undefined)
    if (!patchSource) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Policy payload is required' })
      return true
    }
    const updated = await updateNodeCapabilityPolicyViaMesh({
      service,
      nodeId,
      capabilityId,
      patch: patchSource,
      ...(zoneId ? { zoneId } : {}),
      ...(viaNodeId ? { viaNodeId } : {}),
      principal,
    })
    if (!updated.ok) {
      writeJson(response, updated.status, {
        ok: false,
        error: updated.code,
        reason: updated.reason,
        message: updated.reason,
      })
      return true
    }
    writeJson(response, 200, updated.data)
    return true
  }

  if (invokeMatch && method === 'POST') {
    const nodeId = decodeURIComponent(invokeMatch[1]!)
    const capabilityId = decodeURIComponent(invokeMatch[2]!)
    const action = typeof body?.action === 'string' ? body.action.trim() : ''
    const params = body?.params && typeof body.params === 'object' && !Array.isArray(body.params)
      ? (body.params as Record<string, unknown>)
      : {}
    const timeoutMs = typeof body?.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
      ? body.timeoutMs
      : undefined
    const approved = typeof body?.approved === 'boolean' ? body.approved : undefined

    const invoked = await invokeNodeCapabilityViaMesh({
      service,
      nodeId,
      capabilityId,
      action,
      params,
      ...(zoneId ? { zoneId } : {}),
      ...(viaNodeId ? { viaNodeId } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(approved !== undefined ? { approved } : {}),
      principal,
    })
    if (!invoked.ok) {
      writeJson(response, invoked.status, {
        ok: false,
        error: invoked.code,
        reason: invoked.reason,
        message: invoked.reason,
      })
      return true
    }
    writeJson(response, 200, invoked.data)
    return true
  }

  writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
  return true
}
