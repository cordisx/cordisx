/**
 * Normative `@cordisx/protocol/mesh/v1` contract and portable runtime helpers.
 *
 * Mirrors `cordisx-protocol` (`types/mesh.v1.d.ts` + `runtime/mesh.v1.js`) 1:1
 * until `@cordisx/protocol` > 1.0.0 is published to npm, at which point this
 * module becomes `export * from '@cordisx/protocol/mesh/v1'`.
 */

export * from './protocol-v1-zones.js'
import {
  isLocalOnlyMeshPath,
  isValidMeshAdvertisedCapabilities,
  isValidMeshAdvertisedDeviceEndpoints,
  isValidMeshZoneId,
  type MeshAdvertisedCapabilitySummary,
  type MeshAdvertisedDeviceEndpoint,
  type MeshDelegatedRouteHop,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
  type MeshZoneSummary,
  validateMeshDelegatedRoute,
} from './protocol-v1-zones.js'

export const MESH_PROTOCOL_CONTRACT = 'cordisx.mesh/v1' as const
export const MESH_SCHEMA_VERSION = 'mesh/v1' as const
export const MESH_REPLAY_WINDOW_MS = 60_000 as const
export const MESH_PRINCIPAL_ASSERTION_TTL_MS = 60_000 as const

export const MESH_HTTP_HEADERS = Object.freeze(
  {
    node: 'X-CordisX-Mesh-Node',
    hlc: 'X-CordisX-Mesh-Hlc',
    nonce: 'X-CordisX-Mesh-Nonce',
    signature: 'X-CordisX-Mesh-Sig',
    principalAssertion: 'X-CordisX-Mesh-Principal',
  } as const,
)

export type MeshOs = 'darwin' | 'linux' | 'win32'
export type MeshArch = 'arm64' | 'x64'
export type MeshRuntimeId = 'codex' | 'claude-code' | 'agy' | 'dsh' | 'aiden' | 'cli-proxy-api'
export type MeshTransport = 'https' | 'lan-http' | 'tailscale' | 'ssh-tunnel'
export type MeshNodeHealth = 'healthy' | 'degraded' | 'draining' | 'reconciling' | 'offline'
export type MeshHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

export interface MeshInstalledRuntime {
  readonly runtime: MeshRuntimeId
  readonly version: string
  readonly available: boolean
}

export interface MeshNodeCapabilities {
  readonly os: MeshOs
  readonly arch: MeshArch
  readonly hasDesktopUi: boolean
  readonly installedRuntimes: readonly MeshInstalledRuntime[]
  readonly supportedTransports: readonly MeshTransport[]
  readonly deviceCapabilities?: readonly MeshAdvertisedCapabilitySummary[]
  readonly deviceEndpoints?: readonly MeshAdvertisedDeviceEndpoint[]
}

export interface MeshEndpoint {
  readonly transport: MeshTransport
  readonly url: string
  readonly priority: number
}

export interface MeshNodeDescriptor {
  readonly schemaVersion: 'mesh/v1'
  readonly meshId: string
  readonly nodeId: string
  readonly displayName: string
  readonly publicKey: string
  readonly cordisxVersion: string
  readonly groups: readonly string[]
  readonly tags: Readonly<Record<string, string>>
  readonly capabilities: MeshNodeCapabilities
  readonly endpoints: readonly MeshEndpoint[]
  readonly activeSessionCount: number
  readonly health: MeshNodeHealth
  readonly observedStateHash: string
  readonly lastSeenHlc: string
  readonly zoneId?: MeshZoneId
  readonly zoneIds?: readonly MeshZoneId[]
  readonly deviceKind?: string
  readonly deviceClass?: 'physical' | 'abstract'
}

export interface MeshInvitePayload {
  readonly schemaVersion: 'mesh/v1'
  readonly meshId: string
  readonly inviterNodeId: string
  readonly inviterPublicKey: string
  readonly inviterEndpoints: readonly MeshEndpoint[]
  readonly nonce: string
  readonly exp: number
  readonly defaultGroups: readonly string[]
  readonly signature: string
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
}

export interface PeerMembershipPatch {
  readonly schemaVersion: 'mesh/v1'
  readonly patchId: string
  readonly meshId: string
  readonly action: 'admit' | 'update'
  readonly node: MeshNodeDescriptor
  readonly inviteNonce?: string
  readonly hlc: string
  readonly signerNodeId: string
  readonly signerPrincipalId: string
  readonly signature: string
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
}

export interface PeerRevocationRecord {
  readonly schemaVersion: 'mesh/v1'
  readonly revocationId: string
  readonly meshId: string
  readonly revokedNodeId: string
  readonly revokedPublicKey: string
  readonly reason: string
  readonly hlc: string
  readonly revokedAtMs: number
  readonly signerNodeId: string
  readonly signerPrincipalId: string
  readonly signature: string
  readonly zoneId?: MeshZoneId
}

export type MeshPrincipalKind = 'owner' | 'member' | 'guest'
export type MeshPrincipalRole = 'admin' | 'member' | 'viewer'

export interface MeshGuestScope {
  readonly shareId: string
  readonly providerId: string
  readonly remoteSessionId: string
  readonly allowLiveStream: boolean
}

export interface MeshPrincipalAssertion {
  readonly version: 1
  readonly meshId: string
  readonly originNodeId: string
  readonly principalKind: MeshPrincipalKind
  readonly accountId?: string
  readonly role: MeshPrincipalRole
  readonly guestScope?: MeshGuestScope
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly originSignature: string
  readonly zoneId?: MeshZoneId
  readonly delegatedRoute?: readonly MeshDelegatedRouteHop[]
}

export interface MeshRequestSignaturePayload {
  readonly method: MeshHttpMethod
  readonly pathAndQuery: string
  readonly bodySha256: string
  readonly hlc: string
  readonly nonce: string
}

export interface MeshHlcParts {
  readonly wallMs: number
  readonly logical: number
  readonly nodeId: string
}

export interface MeshNodeSelector {
  readonly os?: readonly MeshOs[]
  readonly arch?: readonly MeshArch[]
  readonly groups?: readonly string[]
  readonly requiresDesktopUi?: boolean
}

export interface MeshRolloutStage {
  readonly group: string
  readonly minBakeMs: number
}

export interface MeshRolloutPolicy {
  readonly stages: readonly MeshRolloutStage[]
  readonly haltOnFailure: boolean
}

export type MeshReconcileStatus =
  | 'in-sync'
  | 'drifted'
  | 'waiting-canary'
  | 'deferred-active-sessions'
  | 'reconciling'
  | 'failed-rolled-back'
  | 'skipped-unsupported'

export interface ReconcileFailureEvent {
  readonly schemaVersion: 'mesh/v1'
  readonly meshId: string
  readonly nodeId: string
  readonly component: {
    readonly domain: 'core' | 'runtimes' | 'plugins' | 'modelServices'
    readonly id: string
  }
  readonly targetVersion: string
  readonly previousVersion: string
  readonly rolledBack: boolean
  readonly reason: string
  readonly diagnosticCode?: string
  readonly hlc: string
  readonly signature: string
}

export interface MeshDesiredCore {
  readonly release: {
    readonly channel: 'stable' | 'dev' | 'pinned'
    readonly pinnedVersion?: string
    readonly rolloutPolicy?: MeshRolloutPolicy
  }
  readonly webAccessTemplate?: {
    readonly enabled?: boolean
    readonly publicOriginPattern?: string
  }
  readonly auth?: {
    readonly providers?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  }
  readonly executionDefaults?: {
    readonly chatExecution?: Readonly<Record<string, unknown>>
    readonly chatCreation?: Readonly<Record<string, unknown>>
    readonly approvalReview?: Readonly<Record<string, unknown>>
  }
  readonly marketplaceSources?: readonly Readonly<Record<string, unknown>>[]
  readonly skills?: readonly string[]
}

export interface MeshDesiredRuntime {
  readonly id: MeshRuntimeId
  readonly enabled: boolean
  readonly targetVersion?: string
  readonly installStrategy?: 'managed' | 'detect-only'
  readonly selector?: MeshNodeSelector
  readonly runtimeConfig?: Readonly<Record<string, unknown>>
  readonly rolloutPolicy?: MeshRolloutPolicy
}

export type MeshDesiredRuntimeEntry = MeshDesiredRuntime

export type MeshConfigScope = 'mesh-default' | `group:${string}` | `node:${string}`

export interface MeshDesiredPlugin {
  readonly pluginId: string
  readonly source: {
    readonly kind: 'marketplace' | 'npm' | 'git'
    readonly ref: string
    readonly sourceId?: string
  }
  readonly targetVersion: string
  readonly enabled: boolean
  readonly selector?: MeshNodeSelector
  readonly rendererConfig?: Readonly<Record<string, unknown>>
  readonly serviceConfigs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

export type MeshDesiredPluginEntry = MeshDesiredPlugin

export type MeshCredentialTier = 'zero-secret-proxy' | 'e2e-encrypted-sync' | 'local-only'

export const MESH_CREDENTIAL_TIERS: readonly MeshCredentialTier[] = Object.freeze([
  'zero-secret-proxy',
  'e2e-encrypted-sync',
  'local-only',
])

export type MeshModelProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions'
  | 'google-generative-ai'

export interface WrappedPeerSecret {
  readonly epoch: number
  readonly alg: 'x25519-xchacha20poly1305'
  readonly ephemeralPubKey: string
  readonly nonce: string
  readonly ciphertext: string
}

export interface MeshDesiredModelService {
  readonly id: string
  readonly kind: 'model-service'
  readonly displayName: string
  readonly baseUrl: string
  readonly protocols: readonly MeshModelProtocol[]
  readonly runtimeProtocols?: Readonly<Partial<Record<'agy' | 'dsh', string>>>
  readonly models?: Readonly<Record<string, readonly string[]>>
  readonly responseModelAliases?: Readonly<Record<string, readonly string[]>>
  readonly appliesTo?: readonly string[]
  readonly runtimeOptions?: Readonly<Record<string, unknown>> | null
  readonly timeoutMs?: number
  readonly enabled: boolean
  readonly credentialPolicy: {
    readonly tier: MeshCredentialTier
    readonly originNodeId: string
    readonly allowedGroups?: readonly string[]
    readonly allowedNodeIds?: readonly string[]
    readonly wrappedSecrets?: Readonly<Record<string, WrappedPeerSecret>>
  }
}

export type MeshVersionVector = Readonly<Record<string, number>>

export type MeshDesiredStateDomain =
  | 'core'
  | 'runtimes'
  | 'plugins'
  | 'modelServices'
  | 'accounts'
  | 'membership'

export interface MeshPatchOp {
  readonly op: 'set' | 'delete'
  readonly path: string
  readonly value?: unknown
}

export interface MeshDesiredStatePatch {
  readonly schemaVersion: 'mesh/v1'
  readonly patchId: string
  readonly meshId: string
  readonly scope: MeshConfigScope
  readonly domain: MeshDesiredStateDomain
  readonly hlc: string
  readonly versionVector: MeshVersionVector
  readonly ops: readonly MeshPatchOp[]
  readonly signer: {
    readonly nodeId: string
    readonly principalId: string
    readonly role: 'admin'
  }
  readonly signature: string
  readonly zoneId?: MeshZoneId
}

export interface MeshPairJoinRequest {
  readonly schemaVersion: 'mesh/v1'
  readonly invite: MeshInvitePayload
  readonly joiner: MeshNodeDescriptor
  readonly proofOfPossession: string
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
}

export interface MeshPairJoinResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly meshId: string
  readonly membershipPatch: PeerMembershipPatch
  readonly peers: readonly MeshNodeDescriptor[]
  readonly revocations: readonly PeerRevocationRecord[]
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
}

export interface MeshHeartbeatRequest {
  readonly schemaVersion: 'mesh/v1'
  readonly sender: MeshNodeDescriptor
  readonly versionVector: MeshVersionVector
  readonly stateMerkleRoot: string
  readonly membershipPatches?: readonly PeerMembershipPatch[]
  readonly revocations?: readonly PeerRevocationRecord[]
  readonly reconcileFailures?: readonly ReconcileFailureEvent[]
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
}

export interface MeshHeartbeatResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly responder: MeshNodeDescriptor
  readonly versionVector: MeshVersionVector
  readonly stateMerkleRoot: string
  readonly knownPeers?: readonly MeshNodeDescriptor[]
  readonly revocations?: readonly PeerRevocationRecord[]
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
}

export interface MeshTaskSummary {
  readonly providerId: string
  readonly remoteSessionId: string
  readonly hostId: string
  readonly title?: string
  readonly runtimeId?: MeshRuntimeId
  readonly modelId?: string
  readonly cwd?: string
  readonly status?: 'idle' | 'running' | 'completed' | 'failed' | 'unavailable'
  readonly runState?: 'idle' | 'running' | 'awaiting-approval' | 'interrupted' | 'error'
  readonly activeTurn?: boolean
  readonly lastTurnState?: 'in-progress' | 'completed' | 'interrupted' | 'failed' | 'unknown'
  readonly pendingApproval?: boolean
  readonly updatedAt: string
  readonly zoneId?: MeshZoneId
  readonly exportScopes?: readonly string[]
}

export interface MeshTaskListRequest {
  readonly schemaVersion: 'mesh/v1'
  readonly assertion: MeshPrincipalAssertion
  readonly providerId?: string
  readonly cursor?: string
  readonly limit?: number
  readonly cwd?: string
  readonly searchTerm?: string
  readonly includeArchived?: boolean
  readonly zoneId?: MeshZoneId
  readonly targetNodeId?: string
  readonly delegatedRoute?: readonly MeshDelegatedRouteHop[]
}

export interface MeshTaskListResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly sessions: readonly MeshTaskSummary[]
  readonly nextCursor?: string
}

export interface MeshTaskReadRequest {
  readonly schemaVersion: 'mesh/v1'
  readonly assertion: MeshPrincipalAssertion
  readonly providerId: string
  readonly remoteSessionId: string
  readonly includeEvents?: boolean
  readonly limit?: number
  readonly beforeCursor?: string
  readonly zoneId?: MeshZoneId
  readonly targetNodeId?: string
  readonly delegatedRoute?: readonly MeshDelegatedRouteHop[]
}

export interface MeshTaskReadResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly session: Readonly<Record<string, unknown>>
}

export interface MeshTaskCreateRequest {
  readonly schemaVersion: 'mesh/v1'
  readonly assertion: MeshPrincipalAssertion
  readonly operationId?: string
  readonly providerId: string
  readonly modelId?: string
  readonly cwd?: string
  readonly prompt: string
  readonly options?: Readonly<Record<string, unknown>>
  readonly zoneId?: MeshZoneId
  readonly targetNodeId?: string
  readonly delegatedRoute?: readonly MeshDelegatedRouteHop[]
}

export interface MeshTaskCreateResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly providerId: string
  readonly remoteSessionId: string
  readonly turnId?: string
  readonly summary?: Readonly<Record<string, unknown>>
}

export type MeshTaskTurnAction = 'send' | 'steer' | 'interrupt'

export interface MeshTaskTurnRequest {
  readonly schemaVersion: 'mesh/v1'
  readonly assertion: MeshPrincipalAssertion
  readonly operationId?: string
  readonly providerId: string
  readonly remoteSessionId: string
  readonly action: MeshTaskTurnAction
  readonly prompt?: string
  readonly turnId?: string
  readonly options?: Readonly<Record<string, unknown>>
  readonly zoneId?: MeshZoneId
  readonly targetNodeId?: string
  readonly delegatedRoute?: readonly MeshDelegatedRouteHop[]
}

export interface MeshTaskTurnResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly providerId: string
  readonly remoteSessionId: string
  readonly action: MeshTaskTurnAction
  readonly turnId?: string
}

export interface MeshStatusResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly meshId: string
  readonly self: MeshNodeDescriptor
  readonly peers: readonly MeshNodeDescriptor[]
  readonly revokedNodeIds: readonly string[]
  readonly versionVector: MeshVersionVector
  readonly zoneId?: MeshZoneId
  readonly zones?: readonly MeshZoneSummary[]
  readonly peerLinkPolicies?: Readonly<Record<string, MeshPeerLinkPolicy>>
  readonly peerEndpointOverrides?: Readonly<Record<string, readonly MeshEndpoint[]>>
}

export type MeshRbacAction =
  | 'mesh.view'
  | 'session.list'
  | 'session.read'
  | 'session.stream'
  | 'session.write'
  | 'desired-state.mutate'
  | 'peer.manage'

export interface MeshRbacTarget {
  readonly providerId?: string
  readonly remoteSessionId?: string
}

export interface MeshPrincipalValidationOptions {
  readonly nowMs?: number
  readonly maxTtlMs?: number
  readonly clockSkewMs?: number
  readonly expectedMeshId?: string
  readonly expectedZoneId?: MeshZoneId
}

export type MeshPrincipalValidationResult =
  | { readonly ok: true; readonly value: MeshPrincipalAssertion }
  | { readonly ok: false; readonly reason: string }

export type ParsedMeshConfigScope =
  | { readonly layer: 'mesh-default' }
  | { readonly layer: 'group'; readonly group: string }
  | { readonly layer: 'node'; readonly nodeId: string }

export interface ParsedMeshProviderId {
  readonly nodeId: string
  readonly remoteProviderId: string
}

const NODE_ID_RE = /^node_[0-9a-f]{24}$/
const MESH_ID_RE = /^mesh_[A-Za-z0-9_-]{8,64}$/
const PUBLIC_KEY_RE = /^ed25519:[A-Za-z0-9+/=_-]{32,128}$/
const SIGNATURE_RE = /^(ed25519:)?[A-Za-z0-9+/=_-]{40,248}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const NONCE_RE = /^[A-Za-z0-9._~+/-]{8,128}$/
const GROUP_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const HLC_RE = /^([0-9]{13}):([0-9]{4}):(node_[0-9a-f]{24})$/
const PATH_AND_QUERY_RE = /^\/[^\r\n]*$/
const JSON_POINTER_RE = /^\/([^~]|~[01])+$/
const ENDPOINT_URL_RE = /^(https?|wss?|ssh):\/\/\S+$/

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const OS_VALUES = new Set(['darwin', 'linux', 'win32'])
const ARCH_VALUES = new Set(['arm64', 'x64'])
const RUNTIME_IDS = new Set(['codex', 'claude-code', 'agy', 'dsh', 'aiden', 'cli-proxy-api'])
const TRANSPORTS = new Set(['https', 'lan-http', 'tailscale', 'ssh-tunnel'])
const HEALTH_VALUES = new Set(['healthy', 'degraded', 'draining', 'reconciling', 'offline'])
const PATCH_DOMAINS = new Set(['core', 'runtimes', 'plugins', 'modelServices', 'accounts', 'membership'])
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

export function isValidMeshNodeId(value: unknown): value is string {
  return typeof value === 'string' && NODE_ID_RE.test(value)
}

export function isValidMeshId(value: unknown): value is string {
  return typeof value === 'string' && MESH_ID_RE.test(value)
}

export function isValidMeshPublicKey(value: unknown): value is string {
  return typeof value === 'string' && PUBLIC_KEY_RE.test(value)
}

export function parseMeshHlc(hlc: unknown): MeshHlcParts | null {
  if (typeof hlc !== 'string') return null
  const match = HLC_RE.exec(hlc)
  if (!match) return null
  return {
    wallMs: Number.parseInt(match[1]!, 10),
    logical: Number.parseInt(match[2]!, 10),
    nodeId: match[3]!,
  }
}

export function isValidMeshHlc(hlc: unknown): hlc is string {
  return parseMeshHlc(hlc) !== null
}

export function formatMeshHlc(parts: MeshHlcParts): string {
  if (!isRecord(parts)) throw new TypeError('HLC parts must be an object')
  const { wallMs, logical, nodeId } = parts
  if (typeof wallMs !== 'number' || !Number.isSafeInteger(wallMs) || wallMs < 0 || wallMs > 9_999_999_999_999) {
    throw new TypeError('HLC wallMs must be a non-negative integer fitting in 13 digits')
  }
  if (typeof logical !== 'number' || !Number.isSafeInteger(logical) || logical < 0 || logical > 9_999) {
    throw new TypeError('HLC logical counter must be an integer between 0 and 9999')
  }
  if (!isValidMeshNodeId(nodeId)) {
    throw new TypeError('HLC nodeId must match node_<24 lowercase hex>')
  }
  return `${String(wallMs).padStart(13, '0')}:${String(logical).padStart(4, '0')}:${nodeId}`
}

export function compareMeshHlc(a: string, b: string): -1 | 0 | 1 {
  if (!isValidMeshHlc(a) || !isValidMeshHlc(b)) {
    throw new TypeError('Both operands to compareMeshHlc must be valid Mesh HLC strings')
  }
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function isMeshHlcWithinReplayWindow(
  hlc: string,
  nowMs: number,
  windowMs: number = MESH_REPLAY_WINDOW_MS,
): boolean {
  const parsed = parseMeshHlc(hlc)
  if (!parsed) return false
  if (!Number.isFinite(nowMs) || !Number.isFinite(windowMs) || windowMs < 0) return false
  return Math.abs(nowMs - parsed.wallMs) <= windowMs
}

export function buildMeshRequestSigningPayload(input: MeshRequestSignaturePayload): string {
  if (!isRecord(input)) throw new TypeError('Signing payload input must be an object')
  const { method, pathAndQuery, bodySha256, hlc, nonce } = input
  if (typeof method !== 'string' || !HTTP_METHODS.has(method)) {
    throw new TypeError('Signing payload method must be a supported uppercase HTTP method')
  }
  if (
    typeof pathAndQuery !== 'string'
    || pathAndQuery.length === 0
    || pathAndQuery.length > 4096
    || !PATH_AND_QUERY_RE.test(pathAndQuery)
  ) {
    throw new TypeError('Signing payload pathAndQuery must start with "/" and contain no CR/LF')
  }
  if (typeof bodySha256 !== 'string' || !SHA256_HEX_RE.test(bodySha256)) {
    throw new TypeError('Signing payload bodySha256 must be a 64-character lowercase hex digest')
  }
  if (!isValidMeshHlc(hlc)) {
    throw new TypeError('Signing payload hlc must be a valid Mesh HLC string')
  }
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
    throw new TypeError('Signing payload nonce must be 8-128 URL-safe characters')
  }
  return `${method}\n${pathAndQuery}\n${bodySha256}\n${hlc}\n${nonce}`
}

export function matchesMeshNodeSelector(
  node: Pick<MeshNodeDescriptor, 'capabilities' | 'groups'> | MeshNodeCapabilities,
  selector?: MeshNodeSelector | null,
): boolean {
  if (!isRecord(node)) return false
  if (selector === undefined || selector === null) return true
  if (!isRecord(selector)) return false

  const nodeRec = node as Record<string, unknown>
  const capabilities = (isRecord(nodeRec.capabilities) ? nodeRec.capabilities : nodeRec) as Record<string, unknown>
  const groups = Array.isArray(nodeRec.groups) ? nodeRec.groups : []

  if (selector.os !== undefined) {
    if (!Array.isArray(selector.os) || selector.os.length === 0) return false
    if (!selector.os.includes(capabilities.os as MeshOs)) return false
  }
  if (selector.arch !== undefined) {
    if (!Array.isArray(selector.arch) || selector.arch.length === 0) return false
    if (!selector.arch.includes(capabilities.arch as MeshArch)) return false
  }
  if (selector.groups !== undefined) {
    if (!Array.isArray(selector.groups) || selector.groups.length === 0) return false
    if (!selector.groups.some(group => groups.includes(group))) return false
  }
  if (selector.requiresDesktopUi === true && capabilities.hasDesktopUi !== true) {
    return false
  }
  return true
}

export function validateMeshPrincipalAssertion(
  value: unknown,
  options: MeshPrincipalValidationOptions = {},
): MeshPrincipalValidationResult {
  if (!isRecord(value) || hasForbiddenKeys(value)) {
    return { ok: false, reason: 'invalid-structure' }
  }
  if (value.version !== 1) return { ok: false, reason: 'unsupported-version' }
  if (!isValidMeshId(value.meshId)) return { ok: false, reason: 'invalid-mesh-id' }
  if (!isValidMeshNodeId(value.originNodeId)) return { ok: false, reason: 'invalid-origin-node-id' }
  if (typeof value.originSignature !== 'string' || !SIGNATURE_RE.test(value.originSignature)) {
    return { ok: false, reason: 'invalid-signature-format' }
  }
  if (!isNonNegInt(value.issuedAtMs) || !isNonNegInt(value.expiresAtMs)) {
    return { ok: false, reason: 'invalid-timestamps' }
  }
  if (value.expiresAtMs < value.issuedAtMs) {
    return { ok: false, reason: 'inverted-expiry' }
  }
  const maxTtlMs = typeof options.maxTtlMs === 'number' ? options.maxTtlMs : MESH_PRINCIPAL_ASSERTION_TTL_MS
  if (value.expiresAtMs - value.issuedAtMs > maxTtlMs) {
    return { ok: false, reason: 'ttl-exceeded' }
  }
  if (typeof options.nowMs === 'number') {
    const clockSkewMs = typeof options.clockSkewMs === 'number' ? options.clockSkewMs : 5_000
    if (options.nowMs > value.expiresAtMs + clockSkewMs) {
      return { ok: false, reason: 'expired' }
    }
    if (value.issuedAtMs > options.nowMs + clockSkewMs) {
      return { ok: false, reason: 'not-yet-valid' }
    }
  }
  if (options.expectedMeshId !== undefined && value.meshId !== options.expectedMeshId) {
    return { ok: false, reason: 'mesh-mismatch' }
  }
  if (value.zoneId !== undefined && !isValidMeshZoneId(value.zoneId)) {
    return { ok: false, reason: 'invalid-zone-id' }
  }
  if (options.expectedZoneId !== undefined && value.zoneId !== options.expectedZoneId) {
    return { ok: false, reason: 'zone-mismatch' }
  }
  if (value.delegatedRoute !== undefined) {
    const routeZoneId = value.zoneId ?? options.expectedZoneId
    if (!isValidMeshZoneId(routeZoneId)) {
      return { ok: false, reason: 'missing-zone-for-delegated-route' }
    }
    const routeCheck = validateMeshDelegatedRoute(value.delegatedRoute, routeZoneId)
    if (!routeCheck.ok) {
      return routeCheck
    }
  }

  const { principalKind, role, accountId, guestScope } = value
  if (principalKind === 'owner') {
    if (role !== 'admin') return { ok: false, reason: 'owner-must-be-admin' }
    if (guestScope !== undefined) return { ok: false, reason: 'unexpected-guest-scope' }
    if (accountId !== undefined && !isNonEmptyString(accountId)) {
      return { ok: false, reason: 'invalid-account-id' }
    }
    return { ok: true, value: value as unknown as MeshPrincipalAssertion }
  }
  if (principalKind === 'member') {
    if (role !== 'admin' && role !== 'member' && role !== 'viewer') {
      return { ok: false, reason: 'invalid-member-role' }
    }
    if (!isNonEmptyString(accountId)) return { ok: false, reason: 'missing-account-id' }
    if (guestScope !== undefined) return { ok: false, reason: 'unexpected-guest-scope' }
    return { ok: true, value: value as unknown as MeshPrincipalAssertion }
  }
  if (principalKind === 'guest') {
    if (role !== 'viewer') return { ok: false, reason: 'guest-must-be-viewer' }
    if (!isRecord(guestScope)) return { ok: false, reason: 'missing-guest-scope' }
    if (
      !isNonEmptyString(guestScope.shareId)
      || !isNonEmptyString(guestScope.providerId)
      || !isNonEmptyString(guestScope.remoteSessionId)
      || typeof guestScope.allowLiveStream !== 'boolean'
    ) {
      return { ok: false, reason: 'invalid-guest-scope' }
    }
    return { ok: true, value: value as unknown as MeshPrincipalAssertion }
  }
  return { ok: false, reason: 'invalid-principal-kind' }
}

export function canMeshPrincipalPerform(
  assertion: MeshPrincipalAssertion,
  action: MeshRbacAction,
  target: MeshRbacTarget = {},
): boolean {
  const checked = validateMeshPrincipalAssertion(assertion)
  if (!checked.ok) return false
  const { principalKind, role, guestScope } = assertion

  if (principalKind === 'guest') {
    if (!guestScope) return false
    if (action === 'session.read') {
      return target.providerId === guestScope.providerId && target.remoteSessionId === guestScope.remoteSessionId
    }
    if (action === 'session.stream') {
      return (
        guestScope.allowLiveStream === true
        && target.providerId === guestScope.providerId
        && target.remoteSessionId === guestScope.remoteSessionId
      )
    }
    return false
  }

  switch (action) {
    case 'mesh.view':
    case 'session.list':
    case 'session.read':
    case 'session.stream':
      return role === 'admin' || role === 'member' || role === 'viewer'
    case 'session.write':
      return role === 'admin' || role === 'member'
    case 'desired-state.mutate':
    case 'peer.manage':
      return role === 'admin'
    default:
      return false
  }
}

export function parseMeshConfigScope(scope: unknown): ParsedMeshConfigScope | null {
  if (typeof scope !== 'string') return null
  if (scope === 'mesh-default') return { layer: 'mesh-default' }
  if (scope.startsWith('group:')) {
    const group = scope.slice('group:'.length)
    return GROUP_NAME_RE.test(group) ? { layer: 'group', group } : null
  }
  if (scope.startsWith('node:')) {
    const nodeId = scope.slice('node:'.length)
    return isValidMeshNodeId(nodeId) ? { layer: 'node', nodeId } : null
  }
  return null
}

export function formatMeshProviderId(nodeId: string, remoteProviderId: string): `mesh:${string}:${string}` {
  if (!isValidMeshNodeId(nodeId)) {
    throw new TypeError('nodeId must match node_<24 lowercase hex>')
  }
  if (!isNonEmptyString(remoteProviderId) || /\s/.test(remoteProviderId)) {
    throw new TypeError('remoteProviderId must be a non-empty string without whitespace')
  }
  return `mesh:${nodeId}:${remoteProviderId}`
}

export function parseMeshProviderId(providerId: unknown): ParsedMeshProviderId | null {
  if (typeof providerId !== 'string' || !providerId.startsWith('mesh:')) return null
  const firstColon = providerId.indexOf(':')
  const secondColon = providerId.indexOf(':', firstColon + 1)
  if (secondColon === -1) return null
  const nodeId = providerId.slice(firstColon + 1, secondColon)
  const remoteProviderId = providerId.slice(secondColon + 1)
  if (!isValidMeshNodeId(nodeId) || !isNonEmptyString(remoteProviderId) || /\s/.test(remoteProviderId)) {
    return null
  }
  return { nodeId, remoteProviderId }
}

export function isValidMeshEndpoint(value: unknown): value is MeshEndpoint {
  return isRecord(value)
    && typeof value.transport === 'string'
    && TRANSPORTS.has(value.transport)
    && typeof value.url === 'string'
    && ENDPOINT_URL_RE.test(value.url)
    && isNonNegInt(value.priority)
    && value.priority <= 65535
}

export function isValidMeshNodeDescriptor(value: unknown): value is MeshNodeDescriptor {
  if (!isRecord(value) || hasForbiddenKeys(value)) return false
  if (value.schemaVersion !== MESH_SCHEMA_VERSION) return false
  if (!isValidMeshId(value.meshId)) return false
  if (!isValidMeshNodeId(value.nodeId)) return false
  if (!isNonEmptyString(value.displayName)) return false
  if (!isValidMeshPublicKey(value.publicKey)) return false
  if (!isNonEmptyString(value.cordisxVersion)) return false
  if (
    !Array.isArray(value.groups)
    || !value.groups.every(group => typeof group === 'string' && GROUP_NAME_RE.test(group))
  ) {
    return false
  }
  if (!isRecord(value.tags)) return false
  for (const tagValue of Object.values(value.tags)) {
    if (typeof tagValue !== 'string' || tagValue.length > 256) return false
  }
  if (!isRecord(value.capabilities)) return false
  const caps = value.capabilities
  if (
    typeof caps.os !== 'string'
    || !OS_VALUES.has(caps.os)
    || typeof caps.arch !== 'string'
    || !ARCH_VALUES.has(caps.arch)
    || typeof caps.hasDesktopUi !== 'boolean'
  ) {
    return false
  }
  if (
    !Array.isArray(caps.installedRuntimes)
    || !caps.installedRuntimes.every(
      entry =>
        isRecord(entry)
        && typeof entry.runtime === 'string'
        && RUNTIME_IDS.has(entry.runtime)
        && isNonEmptyString(entry.version)
        && typeof entry.available === 'boolean',
    )
  ) {
    return false
  }
  if (
    !Array.isArray(caps.supportedTransports)
    || caps.supportedTransports.length === 0
    || !caps.supportedTransports.every(transport => typeof transport === 'string' && TRANSPORTS.has(transport))
  ) {
    return false
  }
  if (caps.deviceCapabilities !== undefined && !isValidMeshAdvertisedCapabilities(caps.deviceCapabilities)) {
    return false
  }
  if (caps.deviceEndpoints !== undefined && !isValidMeshAdvertisedDeviceEndpoints(caps.deviceEndpoints)) {
    return false
  }
  if (!Array.isArray(value.endpoints) || !value.endpoints.every(isValidMeshEndpoint)) {
    return false
  }
  if (!isNonNegInt(value.activeSessionCount)) return false
  if (typeof value.health !== 'string' || !HEALTH_VALUES.has(value.health)) return false
  if (typeof value.observedStateHash !== 'string' || !SHA256_HEX_RE.test(value.observedStateHash)) return false
  if (!isValidMeshHlc(value.lastSeenHlc)) return false
  if (value.zoneId !== undefined && !isValidMeshZoneId(value.zoneId)) return false
  if (value.zoneIds !== undefined && (!Array.isArray(value.zoneIds) || !value.zoneIds.every(isValidMeshZoneId))) {
    return false
  }
  return true
}

export function isValidMeshDesiredStatePatch(value: unknown): value is MeshDesiredStatePatch {
  if (!isRecord(value) || hasForbiddenKeys(value)) return false
  if (value.schemaVersion !== MESH_SCHEMA_VERSION) return false
  if (typeof value.patchId !== 'string' || !SHA256_HEX_RE.test(value.patchId)) return false
  if (!isValidMeshId(value.meshId)) return false
  if (parseMeshConfigScope(value.scope) === null) return false
  if (typeof value.domain !== 'string' || !PATCH_DOMAINS.has(value.domain)) return false
  if (!isValidMeshHlc(value.hlc)) return false
  if (!isRecord(value.versionVector)) return false
  for (const [nodeId, counter] of Object.entries(value.versionVector)) {
    if (!isValidMeshNodeId(nodeId) || !isNonNegInt(counter)) return false
  }
  if (!Array.isArray(value.ops) || value.ops.length === 0) return false
  for (const op of value.ops) {
    if (!isRecord(op)) return false
    if (op.op !== 'set' && op.op !== 'delete') return false
    if (typeof op.path !== 'string' || !JSON_POINTER_RE.test(op.path)) return false
    if (isLocalOnlyMeshPath(op.path)) return false
    if (op.op === 'delete' && Object.hasOwn(op, 'value')) return false
  }
  if (
    !isRecord(value.signer)
    || !isValidMeshNodeId(value.signer.nodeId)
    || !isNonEmptyString(value.signer.principalId)
    || value.signer.role !== 'admin'
  ) {
    return false
  }
  if (typeof value.signature !== 'string' || !SIGNATURE_RE.test(value.signature)) return false
  if (value.zoneId !== undefined && !isValidMeshZoneId(value.zoneId)) return false
  return true
}
