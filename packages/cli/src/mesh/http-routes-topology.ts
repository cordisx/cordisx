import type { ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { decodeMeshInviteToken } from './auth.js'
import { normalizeMeshGroups } from './identity-store.js'
import type { MeshNodeService } from './node-service.js'
import {
  isValidMeshNodeId,
  isValidMeshPeerLinkPolicy,
  isValidMeshZoneId,
  MESH_DEFAULT_MAX_DELEGATED_HOPS,
  MESH_DEFAULT_ZONE_ID,
  MESH_SCHEMA_VERSION,
  type MeshControlDirection,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
} from './protocol-v1.js'
import { parseDurationToMs, writeMeshJson as writeJson } from './http-routes-support.js'
import {
  isValidMeshDeviceKind,
  type MeshDeviceKind,
  type MeshTransportKind,
  normalizeMeshControlDirectionAlias,
  normalizeMeshTransportKind,
} from './topology-types.js'

const TOPOLOGY_PEER_RE = /^\/api\/mesh\/topology\/peer\/([^/]+)$/u

function parseExportScopes(raw: unknown): readonly string[] | undefined {
  if (Array.isArray(raw)) {
    const items = raw
      .filter((s): s is string => typeof s === 'string')
      .map(s => s.trim())
      .filter(Boolean)
    return [...new Set(items)]
  }
  if (typeof raw === 'string') {
    const items = raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    return [...new Set(items)]
  }
  return undefined
}

function parseControlDirection(raw: unknown): MeshControlDirection | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const normalized = normalizeMeshControlDirectionAlias(raw)
  if (!normalized) {
    throw new Error(
      `Invalid controlDirection "${
        String(raw)
      }" (expected mutual|bidirectional|manage-outbound|outbound-only|managed-inbound|inbound-only|observe-only)`,
    )
  }
  return normalized
}

function parseDeviceKind(raw: unknown): MeshDeviceKind | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (!isValidMeshDeviceKind(raw)) {
    throw new Error(
      `Invalid deviceKind "${String(raw)}" (expected desktop|server|mobile|remote-desktop|gateway|other)`,
    )
  }
  return raw
}

function parseTransportKind(raw: unknown): MeshTransportKind | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const normalized = normalizeMeshTransportKind(raw)
  if (!normalized) {
    throw new Error(
      `Invalid transportKind "${String(raw)}" (expected http|lan|ssh|usb|bluetooth|channel or [a-z0-9._-]+)`,
    )
  }
  return normalized
}

/**
 * Admin-only HTTP control plane for inspecting and managing the Mesh Topology:
 *   - `GET    /api/mesh/topology`
 *   - `POST   /api/mesh/topology/invite`
 *   - `POST   /api/mesh/topology/join`
 *   - `PUT    /api/mesh/topology/link`
 *   - `DELETE /api/mesh/topology/peer/:nodeId`
 */
export async function handleMeshTopologyLocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly searchParams?: URLSearchParams
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { method, pathname, searchParams, body, principal, response, service } = input

  if (pathname !== '/api/mesh/topology' && !pathname.startsWith('/api/mesh/topology/')) {
    return false
  }
  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN' })
    return true
  }
  const isAdmin = isAdminPrincipal(principal) || principal.role === 'admin'
  if (!isAdmin) {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN', message: 'Administrator role is required' })
    return true
  }

  const parseZone = (raw: unknown): MeshZoneId | undefined => {
    if (typeof raw !== 'string' || !raw.trim()) return undefined
    const trimmed = raw.trim()
    if (!isValidMeshZoneId(trimmed)) throw new Error(`Invalid zoneId "${trimmed}"`)
    return trimmed
  }

  if (pathname === '/api/mesh/topology' && method === 'GET') {
    try {
      const zoneId = parseZone(searchParams?.get('zoneId'))
      const graph = await service.topology.buildTopologyGraph(service, ...(zoneId ? [{ zoneId }] : []))
      writeJson(response, 200, graph)
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'TOPOLOGY_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/topology/invite' && method === 'POST') {
    try {
      const ttlMs = parseDurationToMs(body?.ttl ?? body?.ttlMs, 10 * 60_000)
      const zoneId = parseZone(body?.zoneId)
      const defaultGroups = Array.isArray(body?.groups)
        ? normalizeMeshGroups(body.groups.filter((g): g is string => typeof g === 'string'))
        : typeof body?.groups === 'string'
        ? normalizeMeshGroups(body.groups.split(','))
        : undefined
      const endpointOverride = typeof body?.endpoint === 'string' && body.endpoint.trim()
        ? body.endpoint.trim()
        : undefined
      let linkPolicy: MeshPeerLinkPolicy | undefined
      if (body?.linkPolicy !== undefined) {
        if (!isValidMeshPeerLinkPolicy(body.linkPolicy)) {
          throw new Error('Invalid linkPolicy')
        }
        linkPolicy = body.linkPolicy
      } else if (
        body?.controlDirection !== undefined
        || body?.direction !== undefined
        || body?.relayMembership !== undefined
        || body?.exportScopes !== undefined
      ) {
        const effectiveZone = zoneId ?? MESH_DEFAULT_ZONE_ID
        const controlDirection = parseControlDirection(body?.controlDirection ?? body?.direction) ?? 'mutual'
        const relayMembership = typeof body?.relayMembership === 'boolean' ? body.relayMembership : true
        const scopes = parseExportScopes(body?.exportScopes) ?? [effectiveZone]
        linkPolicy = {
          zoneId: effectiveZone,
          controlDirection,
          exportScopes: scopes.length > 0 ? scopes : [effectiveZone],
          relayMembership,
          maxDelegatedHops: typeof body?.maxDelegatedHops === 'number'
            ? body.maxDelegatedHops
            : MESH_DEFAULT_MAX_DELEGATED_HOPS,
        }
      }
      const minted = await service.createInvite({
        ttlMs,
        ...(defaultGroups ? { defaultGroups } : {}),
        ...(endpointOverride ? { endpointOverride } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(linkPolicy ? { linkPolicy } : {}),
      })
      writeJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        zoneId: zoneId ?? minted.invite.zoneId ?? MESH_DEFAULT_ZONE_ID,
        token: minted.token,
        invite: minted.invite,
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'INVITE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/topology/join' && method === 'POST') {
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!token) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'token is required' })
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
      const zoneId = parseZone(body?.zoneId)
      const deviceKind = parseDeviceKind(body?.deviceKind ?? body?.device)
      const transportKind = parseTransportKind(body?.transportKind ?? body?.transport)
      let linkPolicy: MeshPeerLinkPolicy | undefined
      if (body?.linkPolicy !== undefined) {
        if (!isValidMeshPeerLinkPolicy(body.linkPolicy)) {
          throw new Error('Invalid linkPolicy')
        }
        linkPolicy = body.linkPolicy
      } else if (
        body?.controlDirection !== undefined
        || body?.direction !== undefined
        || body?.relayMembership !== undefined
        || body?.exportScopes !== undefined
      ) {
        const inviteZone = decodeMeshInviteToken(token)?.zoneId
        const effectiveZone = zoneId ?? inviteZone ?? MESH_DEFAULT_ZONE_ID
        const controlDirection = parseControlDirection(body?.controlDirection ?? body?.direction) ?? 'mutual'
        const relayMembership = typeof body?.relayMembership === 'boolean' ? body.relayMembership : true
        const scopes = parseExportScopes(body?.exportScopes) ?? [effectiveZone]
        linkPolicy = {
          zoneId: effectiveZone,
          controlDirection,
          exportScopes: scopes.length > 0 ? scopes : [effectiveZone],
          relayMembership,
          maxDelegatedHops: typeof body?.maxDelegatedHops === 'number'
            ? body.maxDelegatedHops
            : MESH_DEFAULT_MAX_DELEGATED_HOPS,
        }
      }

      const joined = await service.joinWithInviteToken({
        token,
        ...(displayName ? { displayName } : {}),
        ...(endpointOverride ? { selfEndpointOverride: endpointOverride } : {}),
        ...(groups ? { groups } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(linkPolicy ? { linkPolicy } : {}),
      })
      const inviterNodeId = joined.membershipPatch.signerNodeId
      if (deviceKind) {
        await service.topology.setDeviceKindOverride(inviterNodeId, deviceKind)
      }
      if (transportKind) {
        await service.topology.setTransportKindOverride(inviterNodeId, transportKind)
      }
      const topology = await service.topology.buildTopologyGraph(service)
      writeJson(response, 200, {
        ...joined,
        ...(deviceKind ? { deviceKind } : {}),
        ...(transportKind ? { transportKind } : {}),
        topology,
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'JOIN_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/topology/link' && (method === 'PUT' || method === 'POST')) {
    try {
      const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim() : ''
      if (!isValidMeshNodeId(nodeId)) {
        throw new Error('Valid nodeId is required')
      }
      const deviceKind = parseDeviceKind(body?.deviceKind ?? body?.device)
      const transportKind = parseTransportKind(body?.transportKind ?? body?.transport)
      const self = await service.getSelfDescriptor()
      const isSelf = nodeId === self.nodeId

      if (deviceKind) {
        await service.topology.setDeviceKindOverride(nodeId, deviceKind)
      }
      if (transportKind && !isSelf) {
        await service.topology.setTransportKindOverride(nodeId, transportKind)
      }

      let savedPolicy: MeshPeerLinkPolicy | undefined
      if (!isSelf) {
        const requestedZone = parseZone(body?.zoneId)
        const existingPolicy = await service.getPeerLinkPolicy(nodeId, requestedZone)
        const status = await service.getStatus()
        const peerDescriptor = status.peers.find(p => p.nodeId === nodeId)
        const targetZone: MeshZoneId = requestedZone
          ?? existingPolicy?.zoneId
          ?? peerDescriptor?.zoneId
          ?? MESH_DEFAULT_ZONE_ID

        const hasPolicyMutation = body?.policy !== undefined
          || body?.controlDirection !== undefined
          || body?.direction !== undefined
          || body?.relayMembership !== undefined
          || body?.exportScopes !== undefined
          || body?.allowedZones !== undefined
          || body?.maxDelegatedHops !== undefined

        if (hasPolicyMutation) {
          let nextPolicy: MeshPeerLinkPolicy
          if (body?.policy !== undefined) {
            if (!isValidMeshPeerLinkPolicy(body.policy)) throw new Error('Invalid MeshPeerLinkPolicy')
            nextPolicy = body.policy
          } else {
            const controlDirection = parseControlDirection(body?.controlDirection ?? body?.direction)
              ?? existingPolicy?.controlDirection
              ?? 'mutual'
            const relayMembership = typeof body?.relayMembership === 'boolean'
              ? body.relayMembership
              : (existingPolicy?.relayMembership ?? true)
            const allowedZones = Array.isArray(body?.allowedZones)
              ? body.allowedZones.filter((z): z is MeshZoneId => isValidMeshZoneId(z))
              : []
            const parsedScopes = parseExportScopes(body?.exportScopes)
            const mergedScopes = parsedScopes !== undefined
              ? [...new Set([targetZone, ...allowedZones, ...parsedScopes])]
              : existingPolicy?.exportScopes && existingPolicy.exportScopes.length > 0
              ? [...new Set([...existingPolicy.exportScopes, ...allowedZones])]
              : [...new Set([targetZone, ...allowedZones])]
            const maxDelegatedHops = typeof body?.maxDelegatedHops === 'number'
              ? body.maxDelegatedHops
              : (existingPolicy?.maxDelegatedHops ?? MESH_DEFAULT_MAX_DELEGATED_HOPS)
            nextPolicy = {
              zoneId: targetZone,
              controlDirection,
              exportScopes: mergedScopes,
              relayMembership,
              ...(existingPolicy?.exportCategories ? { exportCategories: existingPolicy.exportCategories } : {}),
              maxDelegatedHops,
            }
          }
          savedPolicy = await service.setPeerLinkPolicy(nodeId, nextPolicy)
        } else {
          savedPolicy = existingPolicy
        }
      }

      const topology = await service.topology.buildTopologyGraph(service)
      writeJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId,
        ...(savedPolicy ? { policy: savedPolicy } : {}),
        ...(deviceKind ? { deviceKind } : {}),
        ...(transportKind ? { transportKind } : {}),
        topology,
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'LINK_UPDATE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  const peerDeleteMatch = TOPOLOGY_PEER_RE.exec(pathname)
  if (peerDeleteMatch && method === 'DELETE') {
    const nodeId = decodeURIComponent(peerDeleteMatch[1]!).trim()
    if (!isValidMeshNodeId(nodeId)) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Valid nodeId is required' })
      return true
    }
    try {
      const zoneId = parseZone(searchParams?.get('zoneId') ?? body?.zoneId)
      const reasonRaw = searchParams?.get('reason') ?? body?.reason
      const reason = typeof reasonRaw === 'string' && reasonRaw.trim()
        ? reasonRaw.trim()
        : 'Disconnected via topology manager'
      const revocation = await service.revokePeer({
        nodeId,
        reason,
        signerPrincipalId: 'accountId' in principal ? principal.accountId : 'owner',
        ...(zoneId ? { zoneId } : {}),
      })
      await service.topology.clearDeviceKindOverride(nodeId)
      const topology = await service.topology.buildTopologyGraph(service)
      writeJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId,
        revocation,
        topology,
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'DISCONNECT_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  writeJson(response, 404, { ok: false, error: 'NOT_FOUND' })
  return true
}
