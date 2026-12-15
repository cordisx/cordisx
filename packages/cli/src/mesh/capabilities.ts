import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  canMeshEdgeControl,
  isValidMeshNodeId,
  isValidMeshZoneId,
  type MeshAdvertisedCapabilitySummary,
  type MeshAdvertisedDeviceEndpoint,
  type MeshCapabilityAccessLevel,
  type MeshCapabilityEndpointRef,
  type MeshCapabilityTransport,
  type MeshNodeHealth,
  type MeshPeerLinkPolicy,
  type MeshPrincipalRole,
  type MeshZoneId,
} from './protocol-v1.js'
import {
  inferMeshDeviceClass,
  isValidMeshDeviceClass,
  isValidMeshDeviceKind,
  isValidMeshTransportKind,
  type MeshDeviceClass,
  type MeshDeviceKind,
  type MeshTransportKind,
} from './topology-types.js'

export type CapabilityAccessLevel = MeshCapabilityAccessLevel

export const CAPABILITY_ACCESS_LEVELS: readonly CapabilityAccessLevel[] = Object.freeze([
  'disabled',
  'view-only',
  'comment-inspect',
  'interact',
  'full-control',
])

const ACCESS_LEVEL_RANK: Readonly<Record<CapabilityAccessLevel, number>> = Object.freeze({
  disabled: 0,
  'view-only': 1,
  'comment-inspect': 2,
  interact: 3,
  'full-control': 4,
})

const CAPABILITY_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/u
const ENDPOINT_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/u
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const HIGH_PRIVILEGE_CAPABILITY_IDS: ReadonlySet<string> = new Set([
  'desktop-cua',
  'browser-cdp',
  'mobile-adb',
  'terminal-pty',
  'mobile-screen',
])

export function isValidCapabilityId(value: unknown): value is string {
  return typeof value === 'string' && CAPABILITY_ID_RE.test(value)
}

export function isValidDeviceEndpointId(value: unknown): value is string {
  return typeof value === 'string' && ENDPOINT_ID_RE.test(value)
}

export function isValidCapabilityAccessLevel(value: unknown): value is CapabilityAccessLevel {
  return typeof value === 'string' && Object.hasOwn(ACCESS_LEVEL_RANK, value)
}

export function compareCapabilityAccessLevel(a: CapabilityAccessLevel, b: CapabilityAccessLevel): number {
  return ACCESS_LEVEL_RANK[a] - ACCESS_LEVEL_RANK[b]
}

export function capabilityAccessLevelSatisfies(
  actual: CapabilityAccessLevel,
  required: Exclude<CapabilityAccessLevel, 'disabled'>,
): boolean {
  if (actual === 'disabled') return false
  return ACCESS_LEVEL_RANK[actual] >= ACCESS_LEVEL_RANK[required]
}

export function isWriteCapabilityLevel(level: Exclude<CapabilityAccessLevel, 'disabled'>): boolean {
  return level === 'interact' || level === 'full-control'
}

export interface MeshCapabilityDescriptor {
  readonly id: string
  readonly kind: MeshDeviceKind
  readonly deviceClass?: MeshDeviceClass
  readonly carrier?: MeshTransportKind
  readonly label: string
  readonly description?: string
  readonly version: string
  readonly available: boolean
  readonly unavailableReason?: string
  readonly transport: MeshCapabilityTransport
  readonly actions: readonly string[]
  readonly actionLevels?: Readonly<Record<string, Exclude<CapabilityAccessLevel, 'disabled'>>>
  readonly endpoints?: readonly MeshCapabilityEndpointRef[]
  readonly defaultAccessLevel?: CapabilityAccessLevel
}

export interface CapabilityAccessPolicy {
  readonly capabilityId: string
  readonly enabled: boolean
  readonly accessLevel: CapabilityAccessLevel
  readonly allowedSourceZones?: readonly MeshZoneId[]
  readonly allowedPeerNodeIds?: readonly string[]
  readonly requireApproval?: boolean
  readonly updatedAt?: string
}

export interface CapabilityAccessPolicyPatch {
  readonly enabled?: boolean
  readonly accessLevel?: CapabilityAccessLevel
  readonly allowedSourceZones?: readonly MeshZoneId[] | null
  readonly allowedPeerNodeIds?: readonly string[] | null
  readonly requireApproval?: boolean
}

export interface MeshNodeCapabilityEntry {
  readonly descriptor: MeshCapabilityDescriptor
  readonly policy: CapabilityAccessPolicy
  readonly effectiveAccessLevel: CapabilityAccessLevel
  readonly sourceNodeId: string
}

export interface MeshDeviceEndpointRegistration {
  readonly id: string
  readonly displayName: string
  readonly kind: MeshDeviceKind
  readonly deviceClass?: MeshDeviceClass
  readonly carrier: MeshTransportKind
  readonly parentNodeId?: string
  readonly hostNodeId?: string
  readonly zoneIds?: readonly MeshZoneId[]
  readonly health?: MeshNodeHealth
  readonly capabilityId?: string
  readonly capabilityIds?: readonly string[]
  readonly defaultAccessLevel?: CapabilityAccessLevel
  readonly endpointUrl?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface MeshCapabilityInvokeContext {
  readonly capabilityId: string
  readonly action: string
  readonly params: Readonly<Record<string, unknown>>
  readonly callerNodeId: string
  readonly targetNodeId: string
  readonly isRemoteCaller: boolean
  readonly zoneId?: MeshZoneId
  readonly accessLevel: CapabilityAccessLevel
  readonly signal?: AbortSignal
}

export interface MeshCapabilityInvokeResult {
  readonly ok: boolean
  readonly data?: unknown
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly durationMs?: number
}

export interface MeshCapabilityHandler {
  readonly id: string
  describe(): Promise<MeshCapabilityDescriptor> | MeshCapabilityDescriptor
  requiredAccessLevel?(
    action: string,
    params: Readonly<Record<string, unknown>>,
  ): Exclude<CapabilityAccessLevel, 'disabled'>
  invoke(context: MeshCapabilityInvokeContext): Promise<MeshCapabilityInvokeResult>
}

export type MeshCapabilityAuthzResult =
  | {
    readonly ok: true
    readonly effectiveAccessLevel: CapabilityAccessLevel
    readonly requiredAccessLevel: Exclude<CapabilityAccessLevel, 'disabled'>
    readonly policy: CapabilityAccessPolicy
  }
  | {
    readonly ok: false
    readonly status: 400 | 403 | 404 | 503
    readonly code: string
    readonly reason: string
  }

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 16) return true
  if (Array.isArray(value)) {
    return value.some(item => hasForbiddenKeys(item, depth + 1))
  }
  if (value === null || typeof value !== 'object') return false
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key) || hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) {
      return true
    }
  }
  return false
}

export function resolveDefaultCapabilityPolicy(
  capabilityId: string,
  descriptor?: Pick<MeshCapabilityDescriptor, 'defaultAccessLevel'>,
): CapabilityAccessPolicy {
  // High-privilege capabilities ALWAYS fail-closed until explicitly enabled by node owner/admin.
  const defaultLevel: CapabilityAccessLevel = HIGH_PRIVILEGE_CAPABILITY_IDS.has(capabilityId)
    ? 'disabled'
    : (descriptor?.defaultAccessLevel && isValidCapabilityAccessLevel(descriptor.defaultAccessLevel)
      ? descriptor.defaultAccessLevel
      : 'disabled')
  return {
    capabilityId,
    enabled: defaultLevel !== 'disabled',
    accessLevel: defaultLevel,
    requireApproval: false,
  }
}

export function getEffectiveCapabilityAccessLevel(policy: CapabilityAccessPolicy): CapabilityAccessLevel {
  if (!policy.enabled) return 'disabled'
  return policy.accessLevel
}

export function normalizeCapabilityPolicy(
  capabilityId: string,
  raw: unknown,
  fallback?: CapabilityAccessPolicy,
): CapabilityAccessPolicy {
  if (!isValidCapabilityId(capabilityId)) {
    throw new Error(`Invalid capabilityId "${capabilityId}"`)
  }
  const base = fallback ?? resolveDefaultCapabilityPolicy(capabilityId)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || hasForbiddenKeys(raw)) {
    throw new Error('CapabilityAccessPolicy must be a plain object')
  }
  const rec = raw as Record<string, unknown>

  let accessLevel: CapabilityAccessLevel = base.accessLevel
  if (rec.accessLevel !== undefined) {
    if (!isValidCapabilityAccessLevel(rec.accessLevel)) {
      throw new Error(
        `Invalid accessLevel "${String(rec.accessLevel)}" (expected ${CAPABILITY_ACCESS_LEVELS.join('|')})`,
      )
    }
    accessLevel = rec.accessLevel
  }

  let enabled: boolean = base.enabled
  if (rec.enabled !== undefined) {
    if (typeof rec.enabled !== 'boolean') {
      throw new Error('policy.enabled must be a boolean')
    }
    enabled = rec.enabled
  } else if (rec.accessLevel !== undefined) {
    enabled = accessLevel !== 'disabled'
  }
  if (!enabled) {
    // Keep accessLevel coherent when explicitly disabled via accessLevel='disabled'
    if (rec.accessLevel === 'disabled') accessLevel = 'disabled'
  } else if (accessLevel === 'disabled') {
    enabled = false
  }

  let allowedSourceZones: readonly MeshZoneId[] | undefined = base.allowedSourceZones
  if (rec.allowedSourceZones === null) {
    allowedSourceZones = undefined
  } else if (rec.allowedSourceZones !== undefined) {
    if (!Array.isArray(rec.allowedSourceZones)) {
      throw new Error('policy.allowedSourceZones must be an array of zone IDs')
    }
    const zones: MeshZoneId[] = []
    for (const item of rec.allowedSourceZones) {
      if (!isValidMeshZoneId(item)) {
        throw new Error(`Invalid zoneId "${String(item)}" in allowedSourceZones`)
      }
      if (!zones.includes(item)) zones.push(item)
    }
    allowedSourceZones = zones.length > 0 ? zones : undefined
  }

  let allowedPeerNodeIds: readonly string[] | undefined = base.allowedPeerNodeIds
  if (rec.allowedPeerNodeIds === null) {
    allowedPeerNodeIds = undefined
  } else if (rec.allowedPeerNodeIds !== undefined) {
    if (!Array.isArray(rec.allowedPeerNodeIds)) {
      throw new Error('policy.allowedPeerNodeIds must be an array of node IDs')
    }
    const peers: string[] = []
    for (const item of rec.allowedPeerNodeIds) {
      if (!isValidMeshNodeId(item)) {
        throw new Error(`Invalid nodeId "${String(item)}" in allowedPeerNodeIds`)
      }
      if (!peers.includes(item)) peers.push(item)
    }
    allowedPeerNodeIds = peers.length > 0 ? peers : undefined
  }

  let requireApproval: boolean | undefined = base.requireApproval
  if (rec.requireApproval !== undefined) {
    if (typeof rec.requireApproval !== 'boolean') {
      throw new Error('policy.requireApproval must be a boolean')
    }
    requireApproval = rec.requireApproval
  }

  return {
    capabilityId,
    enabled,
    accessLevel,
    ...(allowedSourceZones ? { allowedSourceZones } : {}),
    ...(allowedPeerNodeIds ? { allowedPeerNodeIds } : {}),
    ...(requireApproval !== undefined ? { requireApproval } : {}),
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
  }
}

const ENDPOINT_HEALTH_STATES = new Set(['healthy', 'degraded', 'draining', 'reconciling', 'offline'])

export function validateDeviceEndpointRegistration(
  registration: MeshDeviceEndpointRegistration,
): MeshDeviceEndpointRegistration {
  if (!registration || typeof registration !== 'object' || hasForbiddenKeys(registration)) {
    throw new Error('MeshDeviceEndpointRegistration must be a plain object')
  }
  if (!isValidDeviceEndpointId(registration.id)) {
    throw new Error(`Invalid device endpoint id "${String(registration.id)}"`)
  }
  if (typeof registration.displayName !== 'string' || !registration.displayName.trim()) {
    throw new Error('Device endpoint displayName is required')
  }
  if (!isValidMeshDeviceKind(registration.kind)) {
    throw new Error(`Invalid device endpoint kind "${String(registration.kind)}"`)
  }
  if (registration.deviceClass !== undefined && !isValidMeshDeviceClass(registration.deviceClass)) {
    throw new Error(`Invalid device endpoint deviceClass "${String(registration.deviceClass)}"`)
  }
  if (!isValidMeshTransportKind(registration.carrier)) {
    throw new Error(`Invalid device endpoint carrier "${String(registration.carrier)}"`)
  }
  if (registration.health !== undefined && !ENDPOINT_HEALTH_STATES.has(registration.health)) {
    throw new Error(`Invalid device endpoint health "${String(registration.health)}"`)
  }
  const parentNodeId = registration.parentNodeId ?? registration.hostNodeId
  if (parentNodeId !== undefined && !isValidMeshNodeId(parentNodeId)) {
    throw new Error(`Invalid device endpoint parentNodeId "${String(parentNodeId)}"`)
  }
  if (registration.zoneIds !== undefined) {
    if (!Array.isArray(registration.zoneIds) || !registration.zoneIds.every(isValidMeshZoneId)) {
      throw new Error('Device endpoint zoneIds must be valid MeshZoneId strings')
    }
  }
  if (registration.capabilityId !== undefined && !isValidCapabilityId(registration.capabilityId)) {
    throw new Error(`Invalid device endpoint capabilityId "${String(registration.capabilityId)}"`)
  }
  if (
    registration.capabilityIds !== undefined
    && (!Array.isArray(registration.capabilityIds) || !registration.capabilityIds.every(isValidCapabilityId))
  ) {
    throw new Error('Device endpoint capabilityIds must be valid capability IDs')
  }
  const deviceClass = inferMeshDeviceClass(registration.kind, registration.deviceClass, { hasParentNode: true })
  return {
    ...registration,
    displayName: registration.displayName.trim().slice(0, 128),
    deviceClass,
    ...(parentNodeId ? { parentNodeId, hostNodeId: parentNodeId } : {}),
  }
}

// ---------------------------------------------------------------------------
// Global pluggable registries (for plugins like @cordisx/plugin-browser-cdp,
// terminal-pty, mobile-screen, etc., without modifying core mesh code)
// ---------------------------------------------------------------------------

const globalCapabilityHandlers = new Map<string, MeshCapabilityHandler>()
const globalDeviceEndpoints = new Map<string, MeshDeviceEndpointRegistration>()

export function registerMeshCapabilityHandler(handler: MeshCapabilityHandler): () => void {
  if (!handler || !isValidCapabilityId(handler.id)) {
    throw new Error(`Invalid MeshCapabilityHandler id "${String(handler?.id)}"`)
  }
  globalCapabilityHandlers.set(handler.id, handler)
  return () => {
    if (globalCapabilityHandlers.get(handler.id) === handler) {
      globalCapabilityHandlers.delete(handler.id)
    }
  }
}

export function unregisterMeshCapabilityHandler(capabilityId: string): boolean {
  return globalCapabilityHandlers.delete(capabilityId)
}

export function getRegisteredMeshCapabilityHandler(capabilityId: string): MeshCapabilityHandler | undefined {
  return globalCapabilityHandlers.get(capabilityId)
}

export function listRegisteredMeshCapabilityHandlers(): readonly MeshCapabilityHandler[] {
  return [...globalCapabilityHandlers.values()].sort((a, b) => a.id.localeCompare(b.id))
}

export function registerMeshDeviceEndpoint(endpoint: MeshDeviceEndpointRegistration): () => void {
  const validated = validateDeviceEndpointRegistration(endpoint)
  globalDeviceEndpoints.set(validated.id, validated)
  return () => {
    if (globalDeviceEndpoints.get(validated.id) === validated) {
      globalDeviceEndpoints.delete(validated.id)
    }
  }
}

export function unregisterMeshDeviceEndpoint(endpointId: string): boolean {
  return globalDeviceEndpoints.delete(endpointId)
}

export function getRegisteredMeshDeviceEndpoint(endpointId: string): MeshDeviceEndpointRegistration | undefined {
  return globalDeviceEndpoints.get(endpointId)
}

export function listRegisteredMeshDeviceEndpoints(): readonly MeshDeviceEndpointRegistration[] {
  return [...globalDeviceEndpoints.values()].sort((a, b) => a.id.localeCompare(b.id))
}

export function resetMeshCapabilityRegistriesForTests(): void {
  globalCapabilityHandlers.clear()
  globalDeviceEndpoints.clear()
}

// ---------------------------------------------------------------------------
// Local 0600 atomic CapabilityAccessPolicy store
// ---------------------------------------------------------------------------

interface StoredCapabilityPolicyDocument {
  readonly version: 1
  readonly policies: Readonly<Record<string, CapabilityAccessPolicy>>
  readonly updatedAt: string
}

export class MeshCapabilityPolicyStore {
  readonly filePath: string
  private loaded = false
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly policies = new Map<string, CapabilityAccessPolicy>()

  constructor(readonly homeDir: string) {
    this.filePath = path.join(homeDir, 'mesh', 'capability-policies.json')
  }

  private serialized<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(op, op)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredCapabilityPolicyDocument>
      if (parsed && parsed.version === 1 && parsed.policies && typeof parsed.policies === 'object') {
        for (const [capId, rawPolicy] of Object.entries(parsed.policies)) {
          if (!isValidCapabilityId(capId)) continue
          try {
            const normalized = normalizeCapabilityPolicy(capId, rawPolicy)
            this.policies.set(capId, normalized)
          } catch {
            // Skip corrupted individual entry cleanly (fail-closed default applies).
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error
      }
    }
    this.loaded = true
  }

  private async persist(): Promise<void> {
    const dir = path.dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700).catch(() => undefined)
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const doc: StoredCapabilityPolicyDocument = {
      version: 1,
      policies: Object.fromEntries(this.policies.entries()),
      updatedAt: new Date().toISOString(),
    }
    try {
      await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 })
      await chmod(tmpPath, 0o600).catch(() => undefined)
      await rename(tmpPath, this.filePath)
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined)
      throw error
    }
  }

  async getPolicy(
    capabilityId: string,
    descriptor?: Pick<MeshCapabilityDescriptor, 'defaultAccessLevel'>,
  ): Promise<CapabilityAccessPolicy> {
    await this.ensureLoaded()
    return this.policies.get(capabilityId) ?? resolveDefaultCapabilityPolicy(capabilityId, descriptor)
  }

  async listPolicies(): Promise<Readonly<Record<string, CapabilityAccessPolicy>>> {
    await this.ensureLoaded()
    return Object.fromEntries(this.policies.entries())
  }

  async setPolicy(
    capabilityId: string,
    patch: CapabilityAccessPolicyPatch,
    descriptor?: Pick<MeshCapabilityDescriptor, 'defaultAccessLevel'>,
  ): Promise<CapabilityAccessPolicy> {
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const existing = this.policies.get(capabilityId) ?? resolveDefaultCapabilityPolicy(capabilityId, descriptor)
      const next = normalizeCapabilityPolicy(capabilityId, { ...patch, updatedAt: new Date().toISOString() }, existing)
      this.policies.set(capabilityId, next)
      await this.persist()
      return next
    })
  }

  async deletePolicy(capabilityId: string): Promise<boolean> {
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const removed = this.policies.delete(capabilityId)
      if (removed) await this.persist()
      return removed
    })
  }
}

// ---------------------------------------------------------------------------
// Policy & RBAC Authorization Engine (strictly fail-closed)
// ---------------------------------------------------------------------------

export function resolveRequiredAccessLevelForAction(
  handler: MeshCapabilityHandler,
  descriptor: MeshCapabilityDescriptor,
  action: string,
  params: Readonly<Record<string, unknown>>,
): Exclude<CapabilityAccessLevel, 'disabled'> {
  if (handler.requiredAccessLevel) {
    return handler.requiredAccessLevel(action, params)
  }
  const declared = descriptor.actionLevels?.[action]
  if (declared) return declared
  // Fail-closed: unknown action levels default to full-control.
  return 'full-control'
}

export function authorizeMeshCapabilityInvocation(input: {
  readonly handler: MeshCapabilityHandler | undefined
  readonly descriptor: MeshCapabilityDescriptor | undefined
  readonly policy: CapabilityAccessPolicy
  readonly action: string
  readonly params: Readonly<Record<string, unknown>>
  readonly callerNodeId: string
  readonly targetNodeId: string
  readonly callerRole?: MeshPrincipalRole
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
  readonly approved?: boolean
}): MeshCapabilityAuthzResult {
  const {
    handler,
    descriptor,
    policy,
    action,
    params,
    callerNodeId,
    targetNodeId,
    callerRole,
    zoneId,
    linkPolicy,
    approved,
  } = input

  if (!handler || !descriptor) {
    return {
      ok: false,
      status: 404,
      code: 'CAPABILITY_NOT_FOUND',
      reason: `Capability "${policy.capabilityId}" is not registered on node ${targetNodeId}`,
    }
  }
  if (!descriptor.available) {
    return {
      ok: false,
      status: 503,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: descriptor.unavailableReason ?? `Capability "${descriptor.id}" is unavailable on this host`,
    }
  }
  if (!descriptor.actions.includes(action)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ACTION',
      reason: `Unsupported action "${action}" for capability "${descriptor.id}"`,
    }
  }

  const effectiveAccessLevel = getEffectiveCapabilityAccessLevel(policy)
  if (!policy.enabled || effectiveAccessLevel === 'disabled') {
    return {
      ok: false,
      status: 403,
      code: 'CAPABILITY_DISABLED',
      reason: `Capability "${descriptor.id}" is disabled by node access policy`,
    }
  }

  const requiredAccessLevel = resolveRequiredAccessLevelForAction(handler, descriptor, action, params)
  const isWriteAction = isWriteCapabilityLevel(requiredAccessLevel)

  if (!capabilityAccessLevelSatisfies(effectiveAccessLevel, requiredAccessLevel)) {
    return {
      ok: false,
      status: 403,
      code: 'CAPABILITY_ACCESS_DENIED',
      reason:
        `Action "${action}" requires "${requiredAccessLevel}" access, but policy allows "${effectiveAccessLevel}"`,
    }
  }

  // Caller RBAC role check: viewers may only perform view-only / comment-inspect actions.
  if (callerRole === 'viewer' && isWriteAction) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      reason: `Principal role "viewer" cannot invoke "${requiredAccessLevel}" capability action "${action}"`,
    }
  }

  const isRemoteCaller = callerNodeId !== targetNodeId
  if (isRemoteCaller) {
    // Enforce directed peer link policy (isolation walls & control direction).
    if (linkPolicy) {
      const edgeAction = isWriteAction ? 'inbound.manage' : 'inbound.observe'
      if (!canMeshEdgeControl(linkPolicy.controlDirection, edgeAction)) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN',
          reason: `edge-control-denied:${edgeAction}`,
        }
      }
      if (zoneId && linkPolicy.zoneId !== zoneId) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN',
          reason: 'cross-zone-capability-denied',
        }
      }
    }

    // Enforce per-capability allowedSourceZones whitelist.
    if (policy.allowedSourceZones && policy.allowedSourceZones.length > 0) {
      if (!zoneId || !policy.allowedSourceZones.includes(zoneId)) {
        return {
          ok: false,
          status: 403,
          code: 'CAPABILITY_ZONE_DENIED',
          reason: `Caller zone "${zoneId ?? 'none'}" is not permitted by capability "${descriptor.id}" policy`,
        }
      }
    }

    // Enforce per-capability allowedPeerNodeIds whitelist.
    if (policy.allowedPeerNodeIds && policy.allowedPeerNodeIds.length > 0) {
      if (!policy.allowedPeerNodeIds.includes(callerNodeId)) {
        return {
          ok: false,
          status: 403,
          code: 'CAPABILITY_PEER_DENIED',
          reason: `Caller node "${callerNodeId}" is not in allowedPeerNodeIds for "${descriptor.id}"`,
        }
      }
    }

    // Enforce explicit approval gate if configured on the capability policy.
    if (policy.requireApproval && approved !== true) {
      return {
        ok: false,
        status: 403,
        code: 'APPROVAL_REQUIRED',
        reason: `Capability "${descriptor.id}" requires explicit owner approval for remote invocation`,
      }
    }
  }

  return {
    ok: true,
    effectiveAccessLevel,
    requiredAccessLevel,
    policy,
  }
}

// ---------------------------------------------------------------------------
// Per-Node Capability Manager
// ---------------------------------------------------------------------------

export class MeshCapabilityManager {
  readonly policyStore: MeshCapabilityPolicyStore
  private readonly localHandlers = new Map<string, MeshCapabilityHandler>()
  private readonly localEndpoints = new Map<string, MeshDeviceEndpointRegistration>()
  private readonly includeGlobalRegistries: boolean

  constructor(
    homeDir: string,
    options: {
      readonly includeGlobalRegistries?: boolean
      readonly initialHandlers?: readonly MeshCapabilityHandler[]
      readonly initialEndpoints?: readonly MeshDeviceEndpointRegistration[]
    } = {},
  ) {
    this.policyStore = new MeshCapabilityPolicyStore(homeDir)
    this.includeGlobalRegistries = options.includeGlobalRegistries ?? true
    for (const handler of options.initialHandlers ?? []) {
      this.registerHandler(handler)
    }
    for (const endpoint of options.initialEndpoints ?? []) {
      this.registerDeviceEndpoint(endpoint)
    }
  }

  registerHandler(handler: MeshCapabilityHandler): () => void {
    if (!handler || !isValidCapabilityId(handler.id)) {
      throw new Error(`Invalid MeshCapabilityHandler id "${String(handler?.id)}"`)
    }
    this.localHandlers.set(handler.id, handler)
    return () => {
      if (this.localHandlers.get(handler.id) === handler) {
        this.localHandlers.delete(handler.id)
      }
    }
  }

  unregisterHandler(capabilityId: string): boolean {
    return this.localHandlers.delete(capabilityId)
  }

  getHandler(capabilityId: string): MeshCapabilityHandler | undefined {
    return this.localHandlers.get(capabilityId)
      ?? (this.includeGlobalRegistries ? globalCapabilityHandlers.get(capabilityId) : undefined)
  }

  listHandlers(): readonly MeshCapabilityHandler[] {
    const merged = new Map<string, MeshCapabilityHandler>()
    if (this.includeGlobalRegistries) {
      for (const [id, handler] of globalCapabilityHandlers) {
        merged.set(id, handler)
      }
    }
    for (const [id, handler] of this.localHandlers) {
      merged.set(id, handler)
    }
    return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  registerDeviceEndpoint(endpoint: MeshDeviceEndpointRegistration): () => void {
    const validated = validateDeviceEndpointRegistration(endpoint)
    this.localEndpoints.set(validated.id, validated)
    return () => {
      if (this.localEndpoints.get(validated.id) === validated) {
        this.localEndpoints.delete(validated.id)
      }
    }
  }

  unregisterDeviceEndpoint(endpointId: string): boolean {
    return this.localEndpoints.delete(endpointId)
  }

  listDeviceEndpoints(): readonly MeshDeviceEndpointRegistration[] {
    const merged = new Map<string, MeshDeviceEndpointRegistration>()
    if (this.includeGlobalRegistries) {
      for (const [id, ep] of globalDeviceEndpoints) {
        merged.set(id, ep)
      }
    }
    for (const [id, ep] of this.localEndpoints) {
      merged.set(id, ep)
    }
    return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  private mergeDescriptorEndpoints(descriptor: MeshCapabilityDescriptor): MeshCapabilityDescriptor {
    const linkedEndpoints = this.listDeviceEndpoints().filter(
      ep => ep.capabilityId === descriptor.id || ep.capabilityIds?.includes(descriptor.id),
    )
    if (linkedEndpoints.length === 0) return descriptor
    const existing = new Map<string, MeshCapabilityEndpointRef>(
      (descriptor.endpoints ?? []).map(ep => [ep.id, ep]),
    )
    for (const ep of linkedEndpoints) {
      if (!existing.has(ep.id)) {
        existing.set(ep.id, {
          id: ep.id,
          label: ep.displayName,
          kind: ep.kind,
          deviceClass: ep.deviceClass ?? inferMeshDeviceClass(ep.kind, undefined, { hasParentNode: true }),
          carrier: ep.carrier,
          ...(ep.metadata ? { metadata: ep.metadata } : {}),
        })
      }
    }
    return {
      ...descriptor,
      endpoints: [...existing.values()],
    }
  }

  async listLocalCapabilities(sourceNodeId: string): Promise<readonly MeshNodeCapabilityEntry[]> {
    const handlers = this.listHandlers()
    const entries: MeshNodeCapabilityEntry[] = []
    for (const handler of handlers) {
      const rawDesc = await handler.describe()
      const descriptor = this.mergeDescriptorEndpoints(rawDesc)
      const policy = await this.policyStore.getPolicy(descriptor.id, descriptor)
      entries.push({
        descriptor,
        policy,
        effectiveAccessLevel: getEffectiveCapabilityAccessLevel(policy),
        sourceNodeId,
      })
    }
    return entries
  }

  async listAdvertisedCapabilitySummaries(): Promise<readonly MeshAdvertisedCapabilitySummary[]> {
    const handlers = this.listHandlers()
    const summaries: MeshAdvertisedCapabilitySummary[] = []
    for (const handler of handlers) {
      const rawDesc = await handler.describe()
      const descriptor = this.mergeDescriptorEndpoints(rawDesc)
      const policy = await this.policyStore.getPolicy(descriptor.id, descriptor)
      const effectiveAccessLevel = getEffectiveCapabilityAccessLevel(policy)
      summaries.push({
        id: descriptor.id,
        kind: descriptor.kind,
        ...(descriptor.deviceClass ? { deviceClass: descriptor.deviceClass } : {}),
        ...(descriptor.carrier ? { carrier: descriptor.carrier } : {}),
        label: descriptor.label,
        version: descriptor.version,
        available: descriptor.available,
        transport: descriptor.transport,
        actions: [...descriptor.actions],
        accessLevel: effectiveAccessLevel,
        enabled: policy.enabled && effectiveAccessLevel !== 'disabled',
        ...(descriptor.endpoints && descriptor.endpoints.length > 0 ? { endpoints: descriptor.endpoints } : {}),
      })
    }
    return summaries
  }

  listAdvertisedDeviceEndpoints(): readonly MeshAdvertisedDeviceEndpoint[] {
    return this.listDeviceEndpoints().map(ep => ({
      id: ep.id,
      displayName: ep.displayName,
      kind: ep.kind,
      deviceClass: ep.deviceClass ?? inferMeshDeviceClass(ep.kind, undefined, { hasParentNode: true }),
      carrier: ep.carrier,
      ...(ep.health ? { health: ep.health } : {}),
      ...(ep.capabilityId ? { capabilityId: ep.capabilityId } : {}),
      ...(ep.capabilityIds && ep.capabilityIds.length > 0 ? { capabilityIds: [...ep.capabilityIds] } : {}),
      ...(ep.endpointUrl ? { endpointUrl: ep.endpointUrl } : {}),
      ...(ep.metadata ? { metadata: ep.metadata } : {}),
    }))
  }

  async getPolicy(capabilityId: string): Promise<CapabilityAccessPolicy> {
    const handler = this.getHandler(capabilityId)
    const descriptor = handler ? await handler.describe() : undefined
    return await this.policyStore.getPolicy(capabilityId, descriptor)
  }

  async setPolicy(capabilityId: string, patch: CapabilityAccessPolicyPatch): Promise<CapabilityAccessPolicy> {
    const handler = this.getHandler(capabilityId)
    const descriptor = handler ? await handler.describe() : undefined
    return await this.policyStore.setPolicy(capabilityId, patch, descriptor)
  }

  async invokeLocal(input: {
    readonly capabilityId: string
    readonly action: string
    readonly params?: Readonly<Record<string, unknown>>
    readonly callerNodeId: string
    readonly targetNodeId: string
    readonly callerRole?: MeshPrincipalRole
    readonly zoneId?: MeshZoneId
    readonly linkPolicy?: MeshPeerLinkPolicy
    readonly approved?: boolean
    readonly signal?: AbortSignal
  }): Promise<
    | {
      readonly ok: true
      readonly result: MeshCapabilityInvokeResult
      readonly effectiveAccessLevel: CapabilityAccessLevel
    }
    | {
      readonly ok: false
      readonly status: 400 | 403 | 404 | 500 | 503
      readonly code: string
      readonly reason: string
    }
  > {
    if (!isValidCapabilityId(input.capabilityId)) {
      return { ok: false, status: 400, code: 'INVALID_CAPABILITY_ID', reason: 'Invalid capabilityId' }
    }
    const params = input.params ?? {}
    if (typeof params !== 'object' || params === null || Array.isArray(params) || hasForbiddenKeys(params)) {
      return { ok: false, status: 400, code: 'INVALID_PARAMS', reason: 'params must be a safe JSON object' }
    }

    const handler = this.getHandler(input.capabilityId)
    const rawDesc = handler ? await handler.describe() : undefined
    const descriptor = rawDesc ? this.mergeDescriptorEndpoints(rawDesc) : undefined
    const policy = await this.policyStore.getPolicy(input.capabilityId, descriptor)

    const authz = authorizeMeshCapabilityInvocation({
      handler,
      descriptor,
      policy,
      action: input.action,
      params,
      callerNodeId: input.callerNodeId,
      targetNodeId: input.targetNodeId,
      ...(input.callerRole ? { callerRole: input.callerRole } : {}),
      ...(input.zoneId ? { zoneId: input.zoneId } : {}),
      ...(input.linkPolicy ? { linkPolicy: input.linkPolicy } : {}),
      ...(input.approved !== undefined ? { approved: input.approved } : {}),
    })
    if (!authz.ok) return authz

    const startedAt = Date.now()
    try {
      const result = await handler!.invoke({
        capabilityId: input.capabilityId,
        action: input.action,
        params,
        callerNodeId: input.callerNodeId,
        targetNodeId: input.targetNodeId,
        isRemoteCaller: input.callerNodeId !== input.targetNodeId,
        ...(input.zoneId ? { zoneId: input.zoneId } : {}),
        accessLevel: authz.effectiveAccessLevel,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      return {
        ok: true,
        result: {
          ...result,
          durationMs: result.durationMs ?? (Date.now() - startedAt),
        },
        effectiveAccessLevel: authz.effectiveAccessLevel,
      }
    } catch (error) {
      return {
        ok: false,
        status: 500,
        code: 'CAPABILITY_EXECUTION_FAILED',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }
}
