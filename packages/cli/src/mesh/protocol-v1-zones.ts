/**
 * Phase 1.5 additive trust-zone, directed peer link policy, scoped context export,
 * and delegated subtree routing types & validators for `@cordisx/protocol/mesh/v1`.
 */

export interface MeshLocalOnlyFence {
  readonly scope: 'local-only'
  readonly replicated: false
  readonly blockedPaths: readonly string[]
}

export const MESH_LOCAL_ONLY_FENCE_PATHS: readonly string[] = Object.freeze([
  '/webAccess/bindHost',
  '/webAccess/port',
  '/webAccess/tlsCertPath',
  '/webAccess/tlsKeyPath',
  '/dataMode',
  '/codexHome',
  '/stateDirectory',
  '/dataDir',
  '/identity',
  '/sshAgentSocket',
  '/ipcSocket',
  '/localOverrides',
])

export const MESH_LOCAL_ONLY_FENCE: MeshLocalOnlyFence = Object.freeze({
  scope: 'local-only',
  replicated: false,
  blockedPaths: MESH_LOCAL_ONLY_FENCE_PATHS,
})

export function isLocalOnlyMeshPath(path: unknown): boolean {
  if (typeof path !== 'string' || !path.startsWith('/')) return false
  for (const blocked of MESH_LOCAL_ONLY_FENCE_PATHS) {
    if (path === blocked || path.startsWith(`${blocked}/`)) return true
  }
  return false
}

export const MESH_DEFAULT_MAX_DELEGATED_HOPS = 4 as const
export const MESH_DEFAULT_ZONE_ID: MeshZoneId = 'zone:default'

export type MeshZoneId = `zone:${string}`
export type MeshControlDirection = 'mutual' | 'manage-outbound' | 'managed-inbound' | 'observe-only'
export type MeshEdgeControlAction = 'outbound.observe' | 'outbound.manage' | 'inbound.observe' | 'inbound.manage'
export type MeshExportScopeCategory = 'sessions' | 'workspaces' | 'config' | 'plugins' | 'models'

export const MESH_CONTROL_DIRECTIONS: readonly MeshControlDirection[] = Object.freeze(
  [
    'mutual',
    'manage-outbound',
    'managed-inbound',
    'observe-only',
  ] as const,
)

export const MESH_EXPORT_SCOPE_CATEGORIES: readonly MeshExportScopeCategory[] = Object.freeze(
  [
    'sessions',
    'workspaces',
    'config',
    'plugins',
    'models',
  ] as const,
)

export interface MeshPeerLinkPolicy {
  readonly zoneId: MeshZoneId
  readonly controlDirection: MeshControlDirection
  readonly exportScopes: readonly string[]
  readonly relayMembership: boolean
  readonly exportCategories?: readonly MeshExportScopeCategory[]
  readonly maxDelegatedHops?: number
}

export interface MeshZoneSummary {
  readonly zoneId: MeshZoneId
  readonly displayName?: string
  readonly meshId: string
  readonly peerCount: number
  readonly activePeerCount: number
  readonly versionVector: Readonly<Record<string, number>>
}

export interface MeshDelegatedRouteHop {
  readonly nodeId: string
  readonly zoneId: MeshZoneId
  readonly forwardedAtMs: number
  readonly signature: string
}

export type MeshCapabilityAccessLevel =
  | 'disabled'
  | 'view-only'
  | 'comment-inspect'
  | 'interact'
  | 'full-control'

export type MeshCapabilityTransport = 'local' | 'mesh-tunnel'

export interface MeshCapabilityEndpointRef {
  readonly id: string
  readonly label: string
  readonly kind?: string
  readonly deviceClass?: 'physical' | 'abstract'
  readonly carrier?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface MeshAdvertisedCapabilitySummary {
  readonly id: string
  readonly kind: string
  readonly deviceClass?: 'physical' | 'abstract'
  readonly carrier?: string
  readonly label: string
  readonly version: string
  readonly available: boolean
  readonly transport: MeshCapabilityTransport
  readonly actions: readonly string[]
  readonly accessLevel?: MeshCapabilityAccessLevel
  readonly enabled?: boolean
  readonly endpoints?: readonly MeshCapabilityEndpointRef[]
}

export interface MeshAdvertisedDeviceEndpoint {
  readonly id: string
  readonly displayName: string
  readonly kind: string
  readonly deviceClass: 'physical' | 'abstract'
  readonly carrier: string
  readonly health?: 'healthy' | 'degraded' | 'draining' | 'reconciling' | 'offline'
  readonly capabilityId?: string
  readonly capabilityIds?: readonly string[]
  readonly endpointUrl?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export type MeshDelegatedRouteValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

const NODE_ID_RE = /^node_[0-9a-f]{24}$/
const SIGNATURE_RE = /^(ed25519:)?[A-Za-z0-9+/=_-]{40,248}$/
const ZONE_ID_RE = /^zone:[a-z0-9][a-z0-9._-]{0,63}$/
const CONTROL_DIRECTIONS = new Set<string>(MESH_CONTROL_DIRECTIONS)
const EXPORT_SCOPE_CATEGORIES = new Set<string>(MESH_EXPORT_SCOPE_CATEGORIES)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 16) return true
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasForbiddenKeys(item, depth + 1)) return true
    }
    return false
  }
  if (!isRecord(value)) return false
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key) || hasForbiddenKeys(value[key], depth + 1)) return true
  }
  return false
}

export function isValidMeshZoneId(value: unknown): value is MeshZoneId {
  return typeof value === 'string' && ZONE_ID_RE.test(value)
}

export function isValidMeshPeerLinkPolicy(value: unknown): value is MeshPeerLinkPolicy {
  if (!isRecord(value) || hasForbiddenKeys(value)) return false
  if (!isValidMeshZoneId(value.zoneId)) return false
  if (typeof value.controlDirection !== 'string' || !CONTROL_DIRECTIONS.has(value.controlDirection)) return false
  if (!Array.isArray(value.exportScopes) || !value.exportScopes.every(isNonEmptyString)) return false
  if (typeof value.relayMembership !== 'boolean') return false
  if (value.exportCategories !== undefined) {
    if (
      !Array.isArray(value.exportCategories)
      || !value.exportCategories.every(cat => typeof cat === 'string' && EXPORT_SCOPE_CATEGORIES.has(cat))
    ) {
      return false
    }
  }
  if (value.maxDelegatedHops !== undefined) {
    if (!isNonNegInt(value.maxDelegatedHops) || value.maxDelegatedHops > 16) return false
  }
  return true
}

export function canMeshEdgeRelayMembership(
  sourceZoneId: unknown,
  targetLinkPolicy: unknown,
  targetPeerZoneId: unknown,
): boolean {
  if (!isValidMeshZoneId(sourceZoneId) || !isValidMeshZoneId(targetPeerZoneId)) return false
  if (!isValidMeshPeerLinkPolicy(targetLinkPolicy)) return false
  if (targetLinkPolicy.relayMembership !== true) return false
  if (sourceZoneId !== targetLinkPolicy.zoneId) return false
  if (targetLinkPolicy.zoneId !== targetPeerZoneId) return false
  return true
}

export function canMeshEdgeExportScope(itemZones: unknown, edgeLinkPolicy: unknown): boolean {
  if (!isValidMeshPeerLinkPolicy(edgeLinkPolicy)) return false
  if (edgeLinkPolicy.exportScopes.length === 0) return false
  if (!Array.isArray(itemZones) || itemZones.length === 0) return false

  let hasOwningZone = false
  for (const tag of itemZones) {
    if (!isNonEmptyString(tag)) return false
    if (tag.startsWith('zone:')) {
      if (!isValidMeshZoneId(tag) || tag !== edgeLinkPolicy.zoneId) return false
      hasOwningZone = true
    }
  }
  if (!hasOwningZone) return false

  const allowed = new Set(
    edgeLinkPolicy.exportScopes.filter(scope => !scope.startsWith('zone:') || scope === edgeLinkPolicy.zoneId),
  )
  return itemZones.some(tag => allowed.has(tag))
}

export function canMeshEdgeControl(direction: unknown, action: unknown): boolean {
  if (typeof direction !== 'string' || !CONTROL_DIRECTIONS.has(direction)) return false
  switch (action) {
    case 'outbound.observe':
    case 'inbound.observe':
      return true
    case 'outbound.manage':
      return direction === 'mutual' || direction === 'manage-outbound'
    case 'inbound.manage':
      return direction === 'mutual' || direction === 'managed-inbound'
    default:
      return false
  }
}

export function invertMeshControlDirection(direction: MeshControlDirection): MeshControlDirection {
  if (direction === 'manage-outbound') return 'managed-inbound'
  if (direction === 'managed-inbound') return 'manage-outbound'
  return direction
}

export function validateMeshDelegatedRoute(
  hops: unknown,
  zoneId: unknown,
  maxHops: number = MESH_DEFAULT_MAX_DELEGATED_HOPS,
): MeshDelegatedRouteValidationResult {
  if (!isValidMeshZoneId(zoneId)) {
    return { ok: false, reason: 'invalid-zone-id' }
  }
  if (!Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > 16) {
    return { ok: false, reason: 'invalid-max-hops' }
  }
  if (!Array.isArray(hops) || hops.length === 0) {
    return { ok: false, reason: 'empty-route' }
  }
  if (hops.length > maxHops) {
    return { ok: false, reason: 'max-hops-exceeded' }
  }
  const seenNodeIds = new Set<string>()
  for (const hop of hops) {
    if (!isRecord(hop) || hasForbiddenKeys(hop)) {
      return { ok: false, reason: 'invalid-hop' }
    }
    if (typeof hop.nodeId !== 'string' || !NODE_ID_RE.test(hop.nodeId)) {
      return { ok: false, reason: 'invalid-hop-node-id' }
    }
    if (!isValidMeshZoneId(hop.zoneId)) {
      return { ok: false, reason: 'invalid-hop-zone-id' }
    }
    if (hop.zoneId !== zoneId) {
      return { ok: false, reason: 'cross-zone-hop' }
    }
    if (!isNonNegInt(hop.forwardedAtMs)) {
      return { ok: false, reason: 'invalid-hop-timestamp' }
    }
    if (typeof hop.signature !== 'string' || !SIGNATURE_RE.test(hop.signature)) {
      return { ok: false, reason: 'invalid-hop-signature' }
    }
    if (seenNodeIds.has(hop.nodeId)) {
      return { ok: false, reason: 'route-loop' }
    }
    seenNodeIds.add(hop.nodeId)
  }
  return { ok: true }
}

const CAPABILITY_ACCESS_LEVELS = new Set(['disabled', 'view-only', 'comment-inspect', 'interact', 'full-control'])
const CAPABILITY_TRANSPORTS = new Set(['local', 'mesh-tunnel'])
const DEVICE_CLASSES = new Set(['physical', 'abstract'])
const HEALTH_STATES = new Set(['healthy', 'degraded', 'draining', 'reconciling', 'offline'])
const CAPABILITY_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/u

export function isValidMeshAdvertisedCapabilities(value: unknown): value is readonly MeshAdvertisedCapabilitySummary[] {
  return (
    Array.isArray(value)
    && value.length <= 64
    && value.every(
      entry =>
        isRecord(entry)
        && typeof entry.id === 'string'
        && CAPABILITY_ID_RE.test(entry.id)
        && isNonEmptyString(entry.kind)
        && (entry.deviceClass === undefined
          || (typeof entry.deviceClass === 'string' && DEVICE_CLASSES.has(entry.deviceClass)))
        && (entry.carrier === undefined || isNonEmptyString(entry.carrier))
        && isNonEmptyString(entry.label)
        && isNonEmptyString(entry.version)
        && typeof entry.available === 'boolean'
        && typeof entry.transport === 'string'
        && CAPABILITY_TRANSPORTS.has(entry.transport)
        && Array.isArray(entry.actions)
        && entry.actions.length <= 64
        && entry.actions.every(action => isNonEmptyString(action))
        && (entry.accessLevel === undefined
          || (typeof entry.accessLevel === 'string' && CAPABILITY_ACCESS_LEVELS.has(entry.accessLevel)))
        && (entry.enabled === undefined || typeof entry.enabled === 'boolean')
        && (entry.endpoints === undefined
          || (Array.isArray(entry.endpoints)
            && entry.endpoints.length <= 64
            && entry.endpoints.every(
              ep =>
                isRecord(ep)
                && isNonEmptyString(ep.id)
                && isNonEmptyString(ep.label)
                && (ep.kind === undefined || isNonEmptyString(ep.kind))
                && (ep.deviceClass === undefined
                  || (typeof ep.deviceClass === 'string' && DEVICE_CLASSES.has(ep.deviceClass)))
                && (ep.carrier === undefined || isNonEmptyString(ep.carrier))
                && (ep.metadata === undefined || isRecord(ep.metadata)),
            ))),
    )
  )
}

export function isValidMeshAdvertisedDeviceEndpoints(value: unknown): value is readonly MeshAdvertisedDeviceEndpoint[] {
  return (
    Array.isArray(value)
    && value.length <= 128
    && value.every(
      ep =>
        isRecord(ep)
        && typeof ep.id === 'string'
        && CAPABILITY_ID_RE.test(ep.id)
        && isNonEmptyString(ep.displayName)
        && isNonEmptyString(ep.kind)
        && typeof ep.deviceClass === 'string'
        && DEVICE_CLASSES.has(ep.deviceClass)
        && isNonEmptyString(ep.carrier)
        && (ep.health === undefined || (typeof ep.health === 'string' && HEALTH_STATES.has(ep.health)))
        && (ep.capabilityId === undefined
          || (typeof ep.capabilityId === 'string' && CAPABILITY_ID_RE.test(ep.capabilityId)))
        && (ep.capabilityIds === undefined
          || (Array.isArray(ep.capabilityIds)
            && ep.capabilityIds.every(cid => typeof cid === 'string' && CAPABILITY_ID_RE.test(cid))))
        && (ep.endpointUrl === undefined || isNonEmptyString(ep.endpointUrl))
        && (ep.metadata === undefined || isRecord(ep.metadata)),
    )
  )
}
