import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { deriveMeshNodeId } from './crypto.js'
import {
  compareMeshHlc,
  isValidMeshEndpoint,
  isValidMeshHlc,
  isValidMeshId,
  isValidMeshNodeDescriptor,
  isValidMeshNodeId,
  isValidMeshPeerLinkPolicy,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  MESH_SCHEMA_VERSION,
  type MeshEndpoint,
  type MeshNodeDescriptor,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
  type MeshZoneSummary,
  type PeerMembershipPatch,
  type PeerRevocationRecord,
} from './protocol-v1.js'

export interface StoredMeshPeerEntry {
  readonly descriptor: MeshNodeDescriptor
  readonly admittedAtMs: number
  readonly lastHeartbeatAtMs: number
  readonly missedHeartbeats: number
  readonly linkPolicy?: MeshPeerLinkPolicy
  readonly endpointOverrides?: readonly MeshEndpoint[]
}

function normalizeEndpointUrl(url: string): string {
  return url.replace(/\/+$/u, '')
}

/**
 * Validate, strip trailing slashes, deduplicate by URL, and assign strictly
 * ascending local priorities (`0, 1, ...`) to operator-pinned peer endpoint overrides.
 * Returns `undefined` when `endpoints` is omitted or empty.
 */
export function normalizeMeshEndpointOverrides(
  endpoints: readonly MeshEndpoint[] | undefined,
): readonly MeshEndpoint[] | undefined {
  if (!endpoints || endpoints.length === 0) return undefined
  const out: MeshEndpoint[] = []
  const seen = new Set<string>()
  for (const ep of endpoints) {
    if (!isValidMeshEndpoint(ep)) {
      throw new Error('Invalid MeshEndpoint override')
    }
    const url = normalizeEndpointUrl(ep.url)
    if (!url || !isValidMeshEndpoint({ ...ep, url })) {
      throw new Error('Invalid MeshEndpoint override')
    }
    if (seen.has(url)) continue
    seen.add(url)
    out.push({
      transport: ep.transport,
      url,
      priority: out.length,
    })
  }
  return out.length > 0 ? out : undefined
}

function parseStoredEndpointOverrides(raw: unknown): readonly MeshEndpoint[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const valid: MeshEndpoint[] = []
  const seen = new Set<string>()
  for (const ep of raw) {
    if (!isValidMeshEndpoint(ep)) return undefined
    const url = normalizeEndpointUrl(ep.url)
    if (!url || !isValidMeshEndpoint({ ...ep, url })) return undefined
    if (seen.has(url)) continue
    seen.add(url)
    valid.push({
      transport: ep.transport,
      url,
      priority: valid.length,
    })
  }
  return valid.length > 0 ? valid : undefined
}

/**
 * Return the ordered effective endpoints for dialing or displaying a peer:
 * local operator-pinned `endpointOverrides` always come first (deduplicated by URL),
 * followed by any remaining advertised `descriptor.endpoints` with strictly lower priority.
 */
export function effectivePeerEndpoints(entry: StoredMeshPeerEntry): readonly MeshEndpoint[] {
  const overrides = entry.endpointOverrides
  if (!overrides || overrides.length === 0) {
    return entry.descriptor.endpoints
  }
  const out: MeshEndpoint[] = []
  const seen = new Set<string>()
  for (const ep of overrides) {
    const url = normalizeEndpointUrl(ep.url)
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({
      transport: ep.transport,
      url,
      priority: out.length,
    })
  }
  const minAdvertisedPriority = out.length
  for (const ep of entry.descriptor.endpoints) {
    const url = normalizeEndpointUrl(ep.url)
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({
      transport: ep.transport,
      url,
      priority: Math.min(65535, minAdvertisedPriority + ep.priority),
    })
  }
  return out
}

/**
 * Return a view of `entry.descriptor` whose `endpoints` are `effectivePeerEndpoints(entry)`.
 * Never mutate or gossip this view back to peers; local `endpointOverrides` stay local.
 */
export function effectivePeerDescriptor(entry: StoredMeshPeerEntry): MeshNodeDescriptor {
  if (!entry.endpointOverrides || entry.endpointOverrides.length === 0) {
    return entry.descriptor
  }
  return {
    ...entry.descriptor,
    endpoints: effectivePeerEndpoints(entry),
  }
}

interface PeerRegistryDocument {
  readonly version: 1
  readonly meshId?: string
  readonly zoneId?: MeshZoneId
  readonly peers: Readonly<Record<string, StoredMeshPeerEntry>>
  readonly membershipPatches: Readonly<Record<string, PeerMembershipPatch>>
  readonly revocations: Readonly<Record<string, PeerRevocationRecord>>
}

export interface MeshPeerRegistryOptions {
  readonly zoneId?: MeshZoneId
}

function zoneDirectorySegment(zoneId: MeshZoneId): string {
  return process.platform === 'win32' ? zoneId.replace(/:/gu, '_') : zoneId
}

export type MeshPeerChangeEvent =
  | { readonly kind: 'peer-upserted'; readonly peer: MeshNodeDescriptor; readonly previousHealth?: string }
  | { readonly kind: 'peer-offline'; readonly peer: MeshNodeDescriptor }
  | { readonly kind: 'peer-revoked'; readonly revocation: PeerRevocationRecord }
  | { readonly kind: 'registry-reset'; readonly meshId: string }

function isValidStoredPeerDescriptor(descriptor: unknown): descriptor is MeshNodeDescriptor {
  if (!isValidMeshNodeDescriptor(descriptor)) return false
  return deriveMeshNodeId(descriptor.publicKey) === descriptor.nodeId
}

/**
 * Atomic 0600 store (`<CORDISX_HOME>/mesh/peers.json` or
 * `<CORDISX_HOME>/mesh/zones/<zoneId>/peers.json`) tracking trusted Mesh peers,
 * per-edge `MeshPeerLinkPolicy`, signed `PeerMembershipPatch` records, and
 * `PeerRevocationRecord` tombstones.
 */
export class MeshPeerRegistry {
  readonly meshDir: string
  readonly storageDir: string
  readonly filePath: string
  readonly zoneId: MeshZoneId | undefined
  private writeQueue: Promise<void> = Promise.resolve()
  private loaded = false
  private meshId: string | undefined
  private readonly peers = new Map<string, StoredMeshPeerEntry>()
  private readonly membershipPatches = new Map<string, PeerMembershipPatch>()
  private readonly revocations = new Map<string, PeerRevocationRecord>()
  private readonly listeners = new Set<(event: MeshPeerChangeEvent) => void>()

  constructor(readonly homeDir: string, options: MeshPeerRegistryOptions = {}) {
    if (options.zoneId !== undefined && !isValidMeshZoneId(options.zoneId)) {
      throw new Error(`Invalid zoneId "${String(options.zoneId)}"`)
    }
    this.zoneId = options.zoneId
    this.meshDir = path.join(homeDir, 'mesh')
    this.storageDir = options.zoneId
      ? path.join(this.meshDir, 'zones', zoneDirectorySegment(options.zoneId))
      : this.meshDir
    this.filePath = path.join(this.storageDir, 'peers.json')
  }

  getMeshIdSync(): string | undefined {
    return this.meshId
  }

  subscribe(listener: (event: MeshPeerChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: MeshPeerChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PeerRegistryDocument>
      if (parsed && parsed.version === 1) {
        if (isValidMeshId(parsed.meshId)) {
          this.meshId = parsed.meshId
        }
        if (parsed.revocations && typeof parsed.revocations === 'object') {
          for (const [nodeId, record] of Object.entries(parsed.revocations)) {
            if (
              record
              && record.schemaVersion === MESH_SCHEMA_VERSION
              && isValidMeshNodeId(nodeId)
              && record.revokedNodeId === nodeId
            ) {
              this.revocations.set(nodeId, record)
            }
          }
        }
        if (parsed.membershipPatches && typeof parsed.membershipPatches === 'object') {
          for (const [nodeId, patch] of Object.entries(parsed.membershipPatches)) {
            if (
              patch
              && patch.schemaVersion === MESH_SCHEMA_VERSION
              && isValidMeshNodeId(nodeId)
              && !this.revocations.has(nodeId)
              && isValidStoredPeerDescriptor(patch.node)
            ) {
              this.membershipPatches.set(nodeId, patch)
            }
          }
        }
        if (parsed.peers && typeof parsed.peers === 'object') {
          for (const [nodeId, entry] of Object.entries(parsed.peers)) {
            if (
              entry
              && isValidMeshNodeId(nodeId)
              && !this.revocations.has(nodeId)
              && isValidStoredPeerDescriptor(entry.descriptor)
              && entry.descriptor.nodeId === nodeId
            ) {
              const validPolicy = entry.linkPolicy && isValidMeshPeerLinkPolicy(entry.linkPolicy)
                  && (!this.zoneId || entry.linkPolicy.zoneId === this.zoneId)
                ? entry.linkPolicy
                : undefined
              const validOverrides = parseStoredEndpointOverrides(entry.endpointOverrides)
              this.peers.set(nodeId, {
                descriptor: entry.descriptor,
                admittedAtMs: Number.isFinite(entry.admittedAtMs) ? entry.admittedAtMs : Date.now(),
                lastHeartbeatAtMs: Number.isFinite(entry.lastHeartbeatAtMs) ? entry.lastHeartbeatAtMs : 0,
                missedHeartbeats: Number.isSafeInteger(entry.missedHeartbeats) && entry.missedHeartbeats >= 0
                  ? entry.missedHeartbeats
                  : 0,
                ...(validPolicy ? { linkPolicy: validPolicy } : {}),
                ...(validOverrides ? { endpointOverrides: validOverrides } : {}),
              })
            }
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
    await mkdir(this.storageDir, { recursive: true, mode: 0o700 })
    await chmod(this.storageDir, 0o700).catch(() => undefined)
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const doc: PeerRegistryDocument = {
      version: 1,
      ...(this.meshId ? { meshId: this.meshId } : {}),
      ...(this.zoneId ? { zoneId: this.zoneId } : {}),
      peers: Object.fromEntries(this.peers.entries()),
      membershipPatches: Object.fromEntries(this.membershipPatches.entries()),
      revocations: Object.fromEntries(this.revocations.entries()),
    }
    try {
      await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, this.filePath)
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined)
      throw error
    }
  }

  async open(expectedMeshId?: string): Promise<void> {
    await this.serialized(async () => {
      await this.ensureLoaded()
      if (expectedMeshId && isValidMeshId(expectedMeshId)) {
        if (this.meshId && this.meshId !== expectedMeshId) {
          this.peers.clear()
          this.membershipPatches.clear()
          this.revocations.clear()
          this.meshId = expectedMeshId
          await this.persist()
          this.emit({ kind: 'registry-reset', meshId: expectedMeshId })
        } else if (!this.meshId) {
          this.meshId = expectedMeshId
          await this.persist()
        }
      }
    })
  }

  async resetForMesh(meshId: string): Promise<void> {
    if (!isValidMeshId(meshId)) throw new Error(`Invalid meshId "${meshId}"`)
    await this.serialized(async () => {
      await this.ensureLoaded()
      this.meshId = meshId
      this.peers.clear()
      this.membershipPatches.clear()
      this.revocations.clear()
      await this.persist()
      this.emit({ kind: 'registry-reset', meshId })
    })
  }

  async isRevoked(nodeId: string): Promise<boolean> {
    await this.ensureLoaded()
    return this.revocations.has(nodeId)
  }

  isRevokedSync(nodeId: string): boolean {
    return this.revocations.has(nodeId)
  }

  getPeerSync(nodeId: string): StoredMeshPeerEntry | undefined {
    if (this.revocations.has(nodeId)) return undefined
    return this.peers.get(nodeId)
  }

  async getPeer(nodeId: string): Promise<StoredMeshPeerEntry | undefined> {
    await this.ensureLoaded()
    return this.getPeerSync(nodeId)
  }

  async listPeers(options: { readonly excludeNodeId?: string } = {}): Promise<readonly MeshNodeDescriptor[]> {
    await this.ensureLoaded()
    return [...this.peers.values()]
      .filter(entry =>
        !this.revocations.has(entry.descriptor.nodeId) && entry.descriptor.nodeId !== options.excludeNodeId
      )
      .map(entry => entry.descriptor)
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  }

  async listPeerEntries(options: { readonly excludeNodeId?: string } = {}): Promise<readonly StoredMeshPeerEntry[]> {
    await this.ensureLoaded()
    return [...this.peers.values()]
      .filter(entry =>
        !this.revocations.has(entry.descriptor.nodeId) && entry.descriptor.nodeId !== options.excludeNodeId
      )
      .sort((a, b) => a.descriptor.nodeId.localeCompare(b.descriptor.nodeId))
  }

  async listMembershipPatches(): Promise<readonly PeerMembershipPatch[]> {
    await this.ensureLoaded()
    return [...this.membershipPatches.values()]
      .filter(patch => !this.revocations.has(patch.node.nodeId))
      .sort((a, b) => compareMeshHlc(a.hlc, b.hlc))
  }

  async listRevocations(): Promise<readonly PeerRevocationRecord[]> {
    await this.ensureLoaded()
    return [...this.revocations.values()].sort((a, b) => compareMeshHlc(a.hlc, b.hlc))
  }

  async getRevocation(nodeId: string): Promise<PeerRevocationRecord | undefined> {
    await this.ensureLoaded()
    return this.revocations.get(nodeId)
  }

  getLinkPolicySync(nodeId: string): MeshPeerLinkPolicy | undefined {
    const entry = this.getPeerSync(nodeId)
    return entry?.linkPolicy
  }

  async getLinkPolicy(nodeId: string): Promise<MeshPeerLinkPolicy | undefined> {
    await this.ensureLoaded()
    return this.getLinkPolicySync(nodeId)
  }

  async setLinkPolicy(nodeId: string, policy: MeshPeerLinkPolicy): Promise<StoredMeshPeerEntry> {
    if (!isValidMeshPeerLinkPolicy(policy)) {
      throw new Error('Invalid MeshPeerLinkPolicy')
    }
    if (this.zoneId && policy.zoneId !== this.zoneId) {
      throw new Error(`Link policy zoneId "${policy.zoneId}" does not match registry zone "${this.zoneId}"`)
    }
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const current = this.peers.get(nodeId)
      if (!current || this.revocations.has(nodeId)) {
        throw new Error(`Unknown peer nodeId "${nodeId}"`)
      }
      const updated: StoredMeshPeerEntry = {
        ...current,
        linkPolicy: policy,
      }
      this.peers.set(nodeId, updated)
      await this.persist()
      return updated
    })
  }

  async listPeerLinkPolicies(): Promise<Readonly<Record<string, MeshPeerLinkPolicy>>> {
    await this.ensureLoaded()
    const out: Record<string, MeshPeerLinkPolicy> = {}
    for (const [nodeId, entry] of this.peers) {
      if (!this.revocations.has(nodeId) && entry.linkPolicy) {
        out[nodeId] = entry.linkPolicy
      }
    }
    return out
  }

  getEndpointOverridesSync(nodeId: string): readonly MeshEndpoint[] | undefined {
    const entry = this.getPeerSync(nodeId)
    return entry?.endpointOverrides
  }

  async getEndpointOverrides(nodeId: string): Promise<readonly MeshEndpoint[] | undefined> {
    await this.ensureLoaded()
    return this.getEndpointOverridesSync(nodeId)
  }

  async setEndpointOverrides(
    nodeId: string,
    endpoints: readonly MeshEndpoint[] | undefined,
  ): Promise<StoredMeshPeerEntry> {
    const normalized = normalizeMeshEndpointOverrides(endpoints)
    return await this.serialized(async () => {
      await this.ensureLoaded()
      const current = this.peers.get(nodeId)
      if (!current || this.revocations.has(nodeId)) {
        throw new Error(`Unknown peer nodeId "${nodeId}"`)
      }
      const { endpointOverrides: _previous, ...rest } = current
      const updated: StoredMeshPeerEntry = {
        ...rest,
        ...(normalized ? { endpointOverrides: normalized } : {}),
      }
      this.peers.set(nodeId, updated)
      await this.persist()
      return updated
    })
  }

  async listPeerEndpointOverrides(): Promise<Readonly<Record<string, readonly MeshEndpoint[]>>> {
    await this.ensureLoaded()
    const out: Record<string, readonly MeshEndpoint[]> = {}
    for (const [nodeId, entry] of this.peers) {
      if (!this.revocations.has(nodeId) && entry.endpointOverrides && entry.endpointOverrides.length > 0) {
        out[nodeId] = entry.endpointOverrides
      }
    }
    return out
  }

  async getZoneSummary(options: { readonly displayName?: string; readonly fallbackMeshId?: string } = {}): Promise<
    MeshZoneSummary
  > {
    await this.ensureLoaded()
    const activePeers = [...this.peers.values()].filter(entry => !this.revocations.has(entry.descriptor.nodeId))
    const onlineCount = activePeers.filter(entry => entry.descriptor.health !== 'offline').length
    return {
      zoneId: this.zoneId ?? MESH_DEFAULT_ZONE_ID,
      ...(options.displayName ? { displayName: options.displayName } : {}),
      meshId: this.meshId ?? options.fallbackMeshId ?? 'mesh_uninitialized',
      peerCount: activePeers.length,
      activePeerCount: onlineCount,
      versionVector: {},
    }
  }

  async upsertPeer(
    descriptor: MeshNodeDescriptor,
    options: {
      readonly nowMs?: number
      readonly membershipPatch?: PeerMembershipPatch
      readonly linkPolicy?: MeshPeerLinkPolicy
      readonly selfNodeId?: string
      readonly resetHeartbeat?: boolean
    } = {},
  ): Promise<{ readonly accepted: boolean; readonly entry?: StoredMeshPeerEntry }> {
    let changedEvent: MeshPeerChangeEvent | undefined
    const result = await this.serialized(async () => {
      await this.ensureLoaded()
      if (options.selfNodeId && descriptor.nodeId === options.selfNodeId) {
        if (options.membershipPatch && !this.revocations.has(descriptor.nodeId)) {
          const existingPatch = this.membershipPatches.get(descriptor.nodeId)
          if (!existingPatch || compareMeshHlc(existingPatch.hlc, options.membershipPatch.hlc) < 0) {
            this.membershipPatches.set(descriptor.nodeId, options.membershipPatch)
            await this.persist()
          }
        }
        return { accepted: false }
      }
      if (!isValidStoredPeerDescriptor(descriptor)) {
        return { accepted: false }
      }
      if (this.zoneId && descriptor.zoneId && descriptor.zoneId !== this.zoneId) {
        return { accepted: false }
      }
      if (this.meshId && descriptor.meshId !== this.meshId) {
        return { accepted: false }
      }
      if (this.revocations.has(descriptor.nodeId)) {
        return { accepted: false }
      }
      if (options.linkPolicy !== undefined) {
        if (!isValidMeshPeerLinkPolicy(options.linkPolicy)) {
          return { accepted: false }
        }
        if (this.zoneId && options.linkPolicy.zoneId !== this.zoneId) {
          return { accepted: false }
        }
      }
      if (!this.meshId) this.meshId = descriptor.meshId

      const nowMs = options.nowMs ?? Date.now()
      const existing = this.peers.get(descriptor.nodeId)
      if (
        existing
        && isValidMeshHlc(existing.descriptor.lastSeenHlc)
        && isValidMeshHlc(descriptor.lastSeenHlc)
        && compareMeshHlc(descriptor.lastSeenHlc, existing.descriptor.lastSeenHlc) < 0
        && !options.resetHeartbeat
      ) {
        // Ignore stale gossiped descriptor older than what we already observed, unless direct heartbeat.
        return { accepted: false, entry: existing }
      }

      const effectiveDescriptor: MeshNodeDescriptor = options.resetHeartbeat && descriptor.health === 'offline'
        ? { ...descriptor, health: 'healthy' }
        : existing && !options.resetHeartbeat && existing.descriptor.health === 'offline'
        ? { ...descriptor, health: 'offline' }
        : descriptor

      const effectiveLinkPolicy = options.linkPolicy ?? existing?.linkPolicy
      const preservedEndpointOverrides = existing?.endpointOverrides
      const nextEntry: StoredMeshPeerEntry = {
        descriptor: effectiveDescriptor,
        admittedAtMs: existing?.admittedAtMs ?? nowMs,
        lastHeartbeatAtMs: options.resetHeartbeat ? nowMs : (existing?.lastHeartbeatAtMs ?? nowMs),
        missedHeartbeats: options.resetHeartbeat ? 0 : (existing?.missedHeartbeats ?? 0),
        ...(effectiveLinkPolicy ? { linkPolicy: effectiveLinkPolicy } : {}),
        ...(preservedEndpointOverrides && preservedEndpointOverrides.length > 0
          ? { endpointOverrides: preservedEndpointOverrides }
          : {}),
      }
      this.peers.set(descriptor.nodeId, nextEntry)

      if (options.membershipPatch) {
        const prevPatch = this.membershipPatches.get(descriptor.nodeId)
        if (!prevPatch || compareMeshHlc(prevPatch.hlc, options.membershipPatch.hlc) < 0) {
          this.membershipPatches.set(descriptor.nodeId, options.membershipPatch)
        }
      }

      await this.persist()
      changedEvent = {
        kind: 'peer-upserted',
        peer: effectiveDescriptor,
        ...(existing ? { previousHealth: existing.descriptor.health } : {}),
      }
      return { accepted: true, entry: nextEntry }
    })
    if (changedEvent) this.emit(changedEvent)
    return result
  }

  async recordMissedHeartbeat(
    nodeId: string,
    maxMissed = 3,
  ): Promise<{ readonly missedHeartbeats: number; readonly transitionedOffline: boolean }> {
    let offlineEvent: MeshPeerChangeEvent | undefined
    const out = await this.serialized(async () => {
      await this.ensureLoaded()
      const current = this.peers.get(nodeId)
      if (!current || this.revocations.has(nodeId)) {
        return { missedHeartbeats: 0, transitionedOffline: false }
      }
      const missedHeartbeats = current.missedHeartbeats + 1
      const shouldBeOffline = missedHeartbeats >= maxMissed
      const transitionedOffline = shouldBeOffline && current.descriptor.health !== 'offline'
      const nextDescriptor: MeshNodeDescriptor = shouldBeOffline
        ? { ...current.descriptor, health: 'offline' }
        : current.descriptor
      this.peers.set(nodeId, {
        ...current,
        descriptor: nextDescriptor,
        missedHeartbeats,
      })
      await this.persist()
      if (transitionedOffline) {
        offlineEvent = { kind: 'peer-offline', peer: nextDescriptor }
      }
      return { missedHeartbeats, transitionedOffline }
    })
    if (offlineEvent) this.emit(offlineEvent)
    return out
  }

  async recordRevocation(revocation: PeerRevocationRecord): Promise<boolean> {
    let revokedEvent: MeshPeerChangeEvent | undefined
    const added = await this.serialized(async () => {
      await this.ensureLoaded()
      if (this.zoneId && revocation.zoneId && revocation.zoneId !== this.zoneId) return false
      if (this.meshId && revocation.meshId !== this.meshId) return false
      if (!isValidMeshNodeId(revocation.revokedNodeId)) return false
      if (this.revocations.has(revocation.revokedNodeId)) return false
      if (!this.meshId) this.meshId = revocation.meshId
      this.revocations.set(revocation.revokedNodeId, revocation)
      this.peers.delete(revocation.revokedNodeId)
      this.membershipPatches.delete(revocation.revokedNodeId)
      await this.persist()
      revokedEvent = { kind: 'peer-revoked', revocation }
      return true
    })
    if (revokedEvent) this.emit(revokedEvent)
    return added
  }
}
