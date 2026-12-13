import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { deriveMeshNodeId } from './crypto.js'
import {
  compareMeshHlc,
  isValidMeshHlc,
  isValidMeshId,
  isValidMeshNodeDescriptor,
  isValidMeshNodeId,
  MESH_SCHEMA_VERSION,
  type MeshNodeDescriptor,
  type PeerMembershipPatch,
  type PeerRevocationRecord,
} from './protocol-v1.js'

export interface StoredMeshPeerEntry {
  readonly descriptor: MeshNodeDescriptor
  readonly admittedAtMs: number
  readonly lastHeartbeatAtMs: number
  readonly missedHeartbeats: number
}

interface PeerRegistryDocument {
  readonly version: 1
  readonly meshId?: string
  readonly peers: Readonly<Record<string, StoredMeshPeerEntry>>
  readonly membershipPatches: Readonly<Record<string, PeerMembershipPatch>>
  readonly revocations: Readonly<Record<string, PeerRevocationRecord>>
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
 * Atomic 0600 store (`<CORDISX_HOME>/mesh/peers.json`) tracking trusted Mesh peers,
 * signed `PeerMembershipPatch` records, and `PeerRevocationRecord` tombstones.
 */
export class MeshPeerRegistry {
  readonly meshDir: string
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()
  private loaded = false
  private meshId: string | undefined
  private readonly peers = new Map<string, StoredMeshPeerEntry>()
  private readonly membershipPatches = new Map<string, PeerMembershipPatch>()
  private readonly revocations = new Map<string, PeerRevocationRecord>()
  private readonly listeners = new Set<(event: MeshPeerChangeEvent) => void>()

  constructor(readonly homeDir: string) {
    this.meshDir = path.join(homeDir, 'mesh')
    this.filePath = path.join(this.meshDir, 'peers.json')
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
              this.peers.set(nodeId, {
                descriptor: entry.descriptor,
                admittedAtMs: Number.isFinite(entry.admittedAtMs) ? entry.admittedAtMs : Date.now(),
                lastHeartbeatAtMs: Number.isFinite(entry.lastHeartbeatAtMs) ? entry.lastHeartbeatAtMs : 0,
                missedHeartbeats: Number.isSafeInteger(entry.missedHeartbeats) && entry.missedHeartbeats >= 0
                  ? entry.missedHeartbeats
                  : 0,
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
    await mkdir(this.meshDir, { recursive: true, mode: 0o700 })
    await chmod(this.meshDir, 0o700).catch(() => undefined)
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    const doc: PeerRegistryDocument = {
      version: 1,
      ...(this.meshId ? { meshId: this.meshId } : {}),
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

  async upsertPeer(
    descriptor: MeshNodeDescriptor,
    options: {
      readonly nowMs?: number
      readonly membershipPatch?: PeerMembershipPatch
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
      if (this.meshId && descriptor.meshId !== this.meshId) {
        return { accepted: false }
      }
      if (this.revocations.has(descriptor.nodeId)) {
        return { accepted: false }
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

      const nextEntry: StoredMeshPeerEntry = {
        descriptor: effectiveDescriptor,
        admittedAtMs: existing?.admittedAtMs ?? nowMs,
        lastHeartbeatAtMs: options.resetHeartbeat ? nowMs : (existing?.lastHeartbeatAtMs ?? nowMs),
        missedHeartbeats: options.resetHeartbeat ? 0 : (existing?.missedHeartbeats ?? 0),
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
