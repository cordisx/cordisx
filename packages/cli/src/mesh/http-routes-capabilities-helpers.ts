import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import {
  type CapabilityAccessLevel,
  type CapabilityAccessPolicy,
  getEffectiveCapabilityAccessLevel,
  type MeshCapabilityDescriptor,
  type MeshNodeCapabilityEntry,
  resolveDefaultCapabilityPolicy,
} from './capabilities.js'
import type { MeshNodeService, MeshZoneRuntime } from './node-service.js'
import { effectivePeerEndpoints } from './peer-registry.js'
import {
  isValidMeshNodeId,
  isValidMeshZoneId,
  MESH_SCHEMA_VERSION,
  type MeshAdvertisedDeviceEndpoint,
  type MeshPrincipalRole,
  type MeshZoneId,
} from './protocol-v1.js'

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

export interface ResolvedPeerTarget {
  readonly runtime: MeshZoneRuntime
  readonly targetPeer?: ReturnType<MeshZoneRuntime['registry']['getPeerSync']>
  readonly transportPeer: NonNullable<ReturnType<MeshZoneRuntime['registry']['getPeerSync']>>
  readonly delegated: boolean
  readonly viaNodeId?: string
  readonly effectiveZoneId: MeshZoneId
}

export function principalRole(principal: ManagerPrincipal): MeshPrincipalRole {
  if (isGuestPrincipal(principal)) return 'viewer'
  if (isAdminPrincipal(principal) || principal.role === 'admin') return 'admin'
  return principal.role === 'viewer' ? 'viewer' : 'member'
}

export function defaultOwnerPrincipal(): ManagerPrincipal {
  return {
    kind: 'owner',
    accountId: 'local-owner',
    role: 'admin',
    displayName: 'Mesh Owner',
  }
}

export function parseOptionalZone(raw: unknown): MeshZoneId | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const trimmed = raw.trim()
  if (!isValidMeshZoneId(trimmed)) throw new Error(`Invalid zoneId "${trimmed}"`)
  return trimmed
}

function hasHttpEndpoint(peer: NonNullable<ReturnType<MeshZoneRuntime['registry']['getPeerSync']>>): boolean {
  return effectivePeerEndpoints(peer).some(ep => ep.url.startsWith('http://') || ep.url.startsWith('https://'))
}

export function resolvePeerTarget(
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

export function buildCachedPeerCapabilities(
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
