/**
 * Application-layer Agent & Device Interconnection Topology types and helpers.
 *
 * Represents computers, servers, phones, remote desktops, gateways, and agent nodes
 * connected across CordisX Mesh isolation zones with directed control & relay policies.
 */

import type {
  MeshControlDirection,
  MeshNodeDescriptor,
  MeshNodeHealth,
  MeshPeerLinkPolicy,
  MeshZoneId,
} from './protocol-v1.js'
import type { MeshDesiredStateZoneStatus } from './desired-state-types.js'

export type MeshDeviceClass = 'physical' | 'abstract'

export type BuiltinMeshDeviceKind =
  | 'desktop'
  | 'laptop'
  | 'server'
  | 'mobile'
  | 'browser'
  | 'remote-desktop'
  | 'desktop-session'
  | 'container'
  | 'sandbox'
  | 'terminal'
  | 'simulator'
  | 'gateway'
  | 'other'

/**
 * Open, plugin-extensible device kind identifier (physical devices and abstract/logical endpoints).
 */
export type MeshDeviceKind = BuiltinMeshDeviceKind | (string & {})

export type BuiltinMeshTransportKind =
  | 'internet'
  | 'http'
  | 'lan'
  | 'ssh'
  | 'usb'
  | 'bluetooth'
  | 'relay'
  | 'cdp'
  | 'cua-driver'
  | 'adb'
  | 'local'
  | 'channel'

/**
 * Open, plugin-extensible link carrier / transport identifier.
 */
export type MeshTransportKind = BuiltinMeshTransportKind | (string & {})

export const MESH_BUILTIN_DEVICE_KINDS: readonly BuiltinMeshDeviceKind[] = Object.freeze(
  [
    'desktop',
    'laptop',
    'server',
    'mobile',
    'browser',
    'remote-desktop',
    'desktop-session',
    'container',
    'sandbox',
    'terminal',
    'simulator',
    'gateway',
    'other',
  ] as const,
)

export const MESH_DEVICE_KINDS: readonly BuiltinMeshDeviceKind[] = MESH_BUILTIN_DEVICE_KINDS

export const MESH_BUILTIN_TRANSPORT_KINDS: readonly BuiltinMeshTransportKind[] = Object.freeze(
  [
    'internet',
    'http',
    'lan',
    'ssh',
    'usb',
    'bluetooth',
    'relay',
    'cdp',
    'cua-driver',
    'adb',
    'local',
    'channel',
  ] as const,
)

const DEVICE_KIND_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const TRANSPORT_KIND_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const PHYSICAL_DEVICE_KINDS = new Set<string>(['desktop', 'laptop', 'server', 'mobile', 'gateway'])
const ABSTRACT_DEVICE_KINDS = new Set<string>([
  'browser',
  'remote-desktop',
  'desktop-session',
  'container',
  'sandbox',
  'terminal',
  'simulator',
])

export function isValidMeshDeviceClass(value: unknown): value is MeshDeviceClass {
  return value === 'physical' || value === 'abstract'
}

export function isValidMeshDeviceKind(value: unknown): value is MeshDeviceKind {
  return typeof value === 'string' && DEVICE_KIND_RE.test(value)
}

export function isValidMeshTransportKind(value: unknown): value is MeshTransportKind {
  return typeof value === 'string' && TRANSPORT_KIND_RE.test(value)
}

export function inferMeshDeviceClass(
  kind: MeshDeviceKind,
  explicit?: MeshDeviceClass,
  options: { readonly hasParentNode?: boolean } = {},
): MeshDeviceClass {
  if (explicit && isValidMeshDeviceClass(explicit)) return explicit
  const normalized = kind.trim().toLowerCase()
  if (ABSTRACT_DEVICE_KINDS.has(normalized)) return 'abstract'
  if (PHYSICAL_DEVICE_KINDS.has(normalized)) return 'physical'
  return options.hasParentNode ? 'abstract' : 'physical'
}

export function normalizeMeshTransportKind(raw: unknown): MeshTransportKind | undefined {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase()
  if (!key) return undefined
  if (key === 'lan-http') return 'lan'
  if (key === 'ssh-tunnel') return 'ssh'
  if (key === 'https') return 'http'
  if (key === 'bt' || key === 'ble') return 'bluetooth'
  if (key === 'cable') return 'usb'
  return isValidMeshTransportKind(key) ? key : undefined
}

export function inferMeshTransportKind(
  descriptor: Pick<MeshNodeDescriptor, 'tags' | 'endpoints'>,
  override?: MeshTransportKind,
): MeshTransportKind {
  if (override && isValidMeshTransportKind(override)) return override
  const fromTag = normalizeMeshTransportKind(descriptor.tags?.transportKind ?? descriptor.tags?.transport)
  if (fromTag) return fromTag
  const primary = descriptor.endpoints[0]?.transport
  if (primary === 'lan-http') return 'lan'
  if (primary === 'ssh-tunnel') return 'ssh'
  if (primary === 'https') return 'http'
  return 'http'
}

/**
 * Normalize canonical protocol control directions as well as user/CLI aliases:
 * - `bidirectional` / `mutual` -> `mutual`
 * - `outbound-only` / `outbound` / `manage-outbound` -> `manage-outbound`
 * - `inbound-only` / `inbound` / `managed-inbound` -> `managed-inbound`
 * - `observe` / `observe-only` -> `observe-only`
 */
export function normalizeMeshControlDirectionAlias(raw: unknown): MeshControlDirection | undefined {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase()
  if (key === 'mutual' || key === 'bidirectional' || key === 'both') return 'mutual'
  if (key === 'manage-outbound' || key === 'outbound-only' || key === 'outbound') return 'manage-outbound'
  if (key === 'managed-inbound' || key === 'inbound-only' || key === 'inbound') return 'managed-inbound'
  if (key === 'observe-only' || key === 'observe' || key === 'readonly') return 'observe-only'
  return undefined
}

/**
 * Infer a default `MeshDeviceKind` from an explicit field, node tags, groups, or capabilities.
 */
export function inferMeshDeviceKind(
  descriptor: Pick<MeshNodeDescriptor, 'deviceKind' | 'tags' | 'groups' | 'capabilities' | 'zoneIds'>,
  override?: MeshDeviceKind,
): MeshDeviceKind {
  if (override && isValidMeshDeviceKind(override)) return override
  if (descriptor.deviceKind && isValidMeshDeviceKind(descriptor.deviceKind)) return descriptor.deviceKind
  const tagKind = descriptor.tags?.deviceKind ?? descriptor.tags?.device
  if (isValidMeshDeviceKind(tagKind)) return tagKind

  const groupSet = new Set(descriptor.groups.map(g => g.toLowerCase()))
  if (groupSet.has('mobile') || groupSet.has('phone') || groupSet.has('ios') || groupSet.has('android')) {
    return 'mobile'
  }
  if (
    groupSet.has('remote-desktop')
    || groupSet.has('rdp')
    || groupSet.has('vnc')
    || groupSet.has('cua')
  ) {
    return 'remote-desktop'
  }
  if (groupSet.has('gateway') || groupSet.has('relay') || groupSet.has('hub')) {
    return 'gateway'
  }
  if (groupSet.has('server') || groupSet.has('servers') || groupSet.has('workers') || groupSet.has('devbox')) {
    return 'server'
  }
  if (groupSet.has('desktop') || groupSet.has('mac-local') || groupSet.has('workstation')) {
    return 'desktop'
  }
  if (descriptor.capabilities.hasDesktopUi) return 'desktop'
  if (descriptor.capabilities.os === 'linux') return 'server'
  return 'other'
}

export interface MeshTopologyNode {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly deviceKind: MeshDeviceKind
  readonly deviceClass?: MeshDeviceClass
  readonly parentNodeId?: string
  readonly hostNodeId?: string
  readonly carrier?: MeshTransportKind
  readonly isDeviceEndpoint?: boolean
  readonly capabilityIds?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly health: MeshNodeHealth
  readonly zoneIds: readonly MeshZoneId[]
  readonly primaryZoneId: MeshZoneId
  readonly platform: string
  readonly cordisxVersion: string
  readonly activeSessionCount: number
  readonly endpointUrl?: string
  readonly groups: readonly string[]
  readonly sharedModelCount: number
  readonly sharedModelIds: readonly string[]
  readonly lastSeenHlc: string
  readonly linkPolicy?: MeshPeerLinkPolicy
}

export interface MeshTopologyEdge {
  readonly id: string
  readonly sourceNodeId: string
  readonly targetNodeId: string
  readonly zoneId: MeshZoneId
  readonly transportKind: MeshTransportKind
  readonly controlDirection: MeshControlDirection
  readonly relayMembership: boolean
  readonly exportScopes: readonly string[]
  readonly maxDelegatedHops: number
  readonly kind: 'direct' | 'delegated'
  readonly viaNodeId?: string
  readonly isolationWall: boolean
}

export interface MeshTopologyZone {
  readonly zoneId: MeshZoneId
  readonly displayName?: string
  readonly meshId: string
  readonly nodeIds: readonly string[]
  readonly peerCount: number
  readonly activePeerCount: number
  readonly syncStatus?: MeshDesiredStateZoneStatus['status']
  readonly latestRevision?: number
  readonly appliedRevision?: number
}

export interface MeshTopologyReachability {
  readonly fromNodeId: string
  readonly toNodeId: string
  readonly zoneId: MeshZoneId
  readonly hops: readonly string[]
  readonly direct: boolean
  readonly viaNodeId?: string
  readonly canManage: boolean
  readonly canObserve: boolean
  readonly isolationWall: boolean
}

export interface MeshTopologyGraphResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly localNodeId: string
  readonly meshId: string
  readonly nodes: readonly MeshTopologyNode[]
  readonly edges: readonly MeshTopologyEdge[]
  readonly zones: readonly MeshTopologyZone[]
  readonly reachability: readonly MeshTopologyReachability[]
  readonly generatedAt: string
}
