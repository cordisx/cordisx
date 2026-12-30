import type { MeshAuth } from './auth.js'
import type { MeshPeerHttpClient } from './http-client.js'
import {
  effectivePeerDescriptor,
  effectivePeerEndpoints,
  type MeshPeerRegistry,
  type StoredMeshPeerEntry,
} from './peer-registry.js'
import {
  canMeshEdgeRelayMembership,
  MESH_SCHEMA_VERSION,
  type MeshHeartbeatRequest,
  type MeshHeartbeatResponse,
  type MeshNodeDescriptor,
  type MeshPeerLinkPolicy,
  type MeshVersionVector,
  type MeshZoneId,
  type PeerMembershipPatch,
  type PeerRevocationRecord,
} from './protocol-v1.js'

export interface MeshGossipEngineOptions {
  readonly zoneId?: MeshZoneId
  readonly heartbeatIntervalMs?: number
  readonly requestTimeoutMs?: number
  readonly maxMissedHeartbeats?: number
  readonly fanout?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly now?: () => number
  readonly getSelfDescriptor: () => Promise<MeshNodeDescriptor>
  readonly getVersionVector?: () => MeshVersionVector
  readonly getStateMerkleRoot?: () => string
  readonly auth: () => MeshAuth | undefined
  readonly registry: MeshPeerRegistry
  readonly httpClient: MeshPeerHttpClient
  readonly onPeerRevoked?: (revocation: PeerRevocationRecord) => void | Promise<void>
  readonly onTopologyChanged?: () => void | Promise<void>
}

interface BackoffState {
  attempts: number
  nextRetryAtMs: number
}

function shuffleSample<T>(items: readonly T[], count: number): readonly T[] {
  if (items.length <= count) return items
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = copy[i]!
    copy[i] = copy[j]!
    copy[j] = tmp
  }
  return copy.slice(0, count)
}

/**
 * Symmetric P2P heartbeat & anti-entropy gossip engine.
 *
 * - Exchanges `MeshNodeDescriptor`, `PeerMembershipPatch`es, and `PeerRevocationRecord`s.
 * - Marks peers `offline` after `maxMissedHeartbeats` (default 3) consecutive failures
 *   and applies exponential reconnect backoff.
 * - Immediately drops connections and propagates `PeerRevocationRecord` tombstones.
 */
export class MeshGossipEngine {
  readonly heartbeatIntervalMs: number
  readonly requestTimeoutMs: number
  readonly maxMissedHeartbeats: number
  readonly fanout: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly now: () => number
  private readonly backoffs = new Map<string, BackoffState>()
  private timer: NodeJS.Timeout | undefined
  private inFlightTick: Promise<void> | undefined
  private stopped = true

  constructor(private readonly options: MeshGossipEngineOptions) {
    this.heartbeatIntervalMs = Math.max(25, options.heartbeatIntervalMs ?? 15_000)
    this.requestTimeoutMs = Math.max(50, options.requestTimeoutMs ?? Math.min(5_000, this.heartbeatIntervalMs * 2))
    this.maxMissedHeartbeats = Math.max(1, options.maxMissedHeartbeats ?? 3)
    this.fanout = Math.max(1, options.fanout ?? 3)
    this.baseBackoffMs = Math.max(25, options.baseBackoffMs ?? this.heartbeatIntervalMs)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? this.heartbeatIntervalMs * 8)
    this.now = options.now ?? Date.now
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.scheduleNext()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  clearBackoff(nodeId: string): void {
    this.backoffs.delete(nodeId)
  }

  clearAllBackoffs(): void {
    this.backoffs.clear()
  }

  private scheduleNext(): void {
    if (this.stopped || this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.tick()
        .catch(() => undefined)
        .finally(() => {
          this.scheduleNext()
        })
    }, this.heartbeatIntervalMs)
    this.timer.unref?.()
  }

  async tick(): Promise<void> {
    if (this.inFlightTick) {
      await this.inFlightTick
      return
    }
    const run = this.executeTick()
    this.inFlightTick = run
    try {
      await run
    } finally {
      if (this.inFlightTick === run) {
        this.inFlightTick = undefined
      }
    }
  }

  private selectTargets(entries: readonly StoredMeshPeerEntry[], nowMs: number): readonly StoredMeshPeerEntry[] {
    const onlineOrDegraded: StoredMeshPeerEntry[] = []
    const offlineDueForProbe: StoredMeshPeerEntry[] = []

    for (const entry of entries) {
      const hasHttp = effectivePeerEndpoints(entry).some(
        ep => ep.url.startsWith('http://') || ep.url.startsWith('https://'),
      )
      if (!hasHttp) continue
      if (entry.descriptor.health === 'offline') {
        const state = this.backoffs.get(entry.descriptor.nodeId)
        if (!state || nowMs >= state.nextRetryAtMs) {
          offlineDueForProbe.push(entry)
        }
      } else {
        onlineOrDegraded.push(entry)
      }
    }

    const activeSample = entries.length <= 8
      ? onlineOrDegraded
      : shuffleSample(onlineOrDegraded, this.fanout)

    return [...activeSample, ...offlineDueForProbe]
  }

  private canRelayAcrossEdge(linkPolicy: MeshPeerLinkPolicy | undefined, itemZoneId?: MeshZoneId): boolean {
    const engineZone = this.options.zoneId
    if (engineZone && itemZoneId && itemZoneId !== engineZone) {
      return false
    }
    if (!linkPolicy) {
      // Legacy Phase 1 single-zone edge without explicit linkPolicy allows intra-zone gossip.
      return true
    }
    const sourceZone = itemZoneId ?? engineZone ?? linkPolicy.zoneId
    const targetZone = engineZone ?? linkPolicy.zoneId
    return canMeshEdgeRelayMembership(sourceZone, linkPolicy, targetZone)
  }

  private buildOutboundHeartbeatPayload(
    self: MeshNodeDescriptor,
    peerEntry: StoredMeshPeerEntry,
    membershipPatches: readonly PeerMembershipPatch[],
    revocations: readonly PeerRevocationRecord[],
  ): MeshHeartbeatRequest {
    const filteredPatches = membershipPatches.filter(patch =>
      this.canRelayAcrossEdge(peerEntry.linkPolicy, patch.zoneId ?? patch.node.zoneId ?? this.options.zoneId)
    )
    const filteredRevocations = revocations.filter(rev =>
      this.canRelayAcrossEdge(peerEntry.linkPolicy, rev.zoneId ?? this.options.zoneId)
    )
    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      sender: self,
      versionVector: this.options.getVersionVector?.() ?? {},
      stateMerkleRoot: this.options.getStateMerkleRoot?.() ?? self.observedStateHash,
      ...(this.options.zoneId ? { zoneId: this.options.zoneId } : {}),
      ...(filteredPatches.length > 0 ? { membershipPatches: filteredPatches } : {}),
      ...(filteredRevocations.length > 0 ? { revocations: filteredRevocations } : {}),
    }
  }

  private async executeTick(): Promise<void> {
    const auth = this.options.auth()
    if (!auth) return
    const self = await this.options.getSelfDescriptor()
    const entries = await this.options.registry.listPeerEntries({ excludeNodeId: self.nodeId })
    if (entries.length === 0) return

    const nowMs = this.now()
    const targets = this.selectTargets(entries, nowMs)
    if (targets.length === 0) return

    const [membershipPatches, revocations] = await Promise.all([
      this.options.registry.listMembershipPatches(),
      this.options.registry.listRevocations(),
    ])

    await Promise.allSettled(
      targets.map(entry => {
        const payload = this.buildOutboundHeartbeatPayload(self, entry, membershipPatches, revocations)
        return this.sendHeartbeatToPeer(entry, payload, self.nodeId)
      }),
    )
    await this.options.onTopologyChanged?.()
  }

  private async sendHeartbeatToPeer(
    peerEntry: StoredMeshPeerEntry,
    payload: MeshHeartbeatRequest,
    selfNodeId: string,
  ): Promise<boolean> {
    const peer = peerEntry.descriptor
    const auth = this.options.auth()
    if (!auth || this.options.registry.isRevokedSync(peer.nodeId)) return false

    const res = await this.options.httpClient.requestPeerJson<MeshHeartbeatResponse>({
      peer: effectivePeerDescriptor(peerEntry),
      method: 'POST',
      pathAndQuery: '/mesh/v1/gossip/heartbeat',
      body: payload,
      timeoutMs: this.requestTimeoutMs,
    })

    const nowMs = this.now()
    if (!res.ok || !res.data || res.data.ok !== true) {
      const missed = await this.options.registry.recordMissedHeartbeat(peer.nodeId, this.maxMissedHeartbeats)
      if (missed.missedHeartbeats >= this.maxMissedHeartbeats) {
        const prev = this.backoffs.get(peer.nodeId)
        const attempts = (prev?.attempts ?? 0) + 1
        const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.min(attempts - 1, 5)))
        this.backoffs.set(peer.nodeId, { attempts, nextRetryAtMs: nowMs + delay })
      }
      if (missed.transitionedOffline) {
        await this.options.onTopologyChanged?.()
      }
      return false
    }

    if (this.options.zoneId && res.data.zoneId && res.data.zoneId !== this.options.zoneId) {
      return false
    }

    this.backoffs.delete(peer.nodeId)
    let topologyChanged = peer.health === 'offline'
    const allowRelay = this.canRelayAcrossEdge(peerEntry.linkPolicy, res.data.zoneId ?? this.options.zoneId)

    // Apply revocations first so revoked peers cannot be resurrected by knownPeers.
    if (allowRelay && Array.isArray(res.data.revocations)) {
      for (const revocation of res.data.revocations) {
        if (
          this.canRelayAcrossEdge(peerEntry.linkPolicy, revocation.zoneId ?? this.options.zoneId)
          && auth.verifyRevocationRecord(revocation, {
            ...(this.options.zoneId ? { expectedZoneId: this.options.zoneId } : {}),
          })
        ) {
          const added = await this.options.registry.recordRevocation(revocation)
          if (added) {
            topologyChanged = true
            this.options.httpClient.dropPeerConnections(revocation.revokedNodeId)
            await this.options.onPeerRevoked?.(revocation)
          }
        }
      }
    }

    if (
      res.data.responder
      && res.data.responder.nodeId === peer.nodeId
      && (!this.options.zoneId || !res.data.responder.zoneId || res.data.responder.zoneId === this.options.zoneId)
    ) {
      await this.options.registry.upsertPeer(res.data.responder, {
        nowMs,
        selfNodeId,
        resetHeartbeat: true,
      })
    }

    if (allowRelay && Array.isArray(res.data.knownPeers)) {
      for (const candidate of res.data.knownPeers) {
        if (candidate.nodeId === selfNodeId) continue
        if (!this.canRelayAcrossEdge(peerEntry.linkPolicy, candidate.zoneId ?? this.options.zoneId)) continue
        if (await this.options.registry.isRevoked(candidate.nodeId)) continue
        const existing = await this.options.registry.getPeer(candidate.nodeId)
        if (!existing) {
          const upserted = await this.options.registry.upsertPeer(candidate, {
            nowMs,
            selfNodeId,
            resetHeartbeat: false,
          })
          if (upserted.accepted) topologyChanged = true
        }
      }
    }

    if (topologyChanged) {
      await this.options.onTopologyChanged?.()
    }
    return true
  }

  /** Immediately push a membership or revocation update to all reachable peers without waiting for the next tick. */
  async broadcastImmediate(options: {
    readonly extraPatches?: readonly PeerMembershipPatch[]
    readonly extraRevocations?: readonly PeerRevocationRecord[]
  } = {}): Promise<void> {
    const auth = this.options.auth()
    if (!auth) return
    const self = await this.options.getSelfDescriptor()
    const entries = await this.options.registry.listPeerEntries({ excludeNodeId: self.nodeId })
    if (entries.length === 0) return

    const [storedPatches, storedRevocations] = await Promise.all([
      this.options.registry.listMembershipPatches(),
      this.options.registry.listRevocations(),
    ])
    const patchMap = new Map<string, PeerMembershipPatch>()
    for (const p of [...storedPatches, ...(options.extraPatches ?? [])]) patchMap.set(p.patchId, p)
    const revMap = new Map<string, PeerRevocationRecord>()
    for (const r of [...storedRevocations, ...(options.extraRevocations ?? [])]) revMap.set(r.revokedNodeId, r)

    const allPatches = [...patchMap.values()]
    const allRevocations = [...revMap.values()]

    await Promise.allSettled(
      entries
        .filter(entry => entry.descriptor.health !== 'offline')
        .map(entry => {
          const payload = this.buildOutboundHeartbeatPayload(self, entry, allPatches, allRevocations)
          return this.sendHeartbeatToPeer(entry, payload, self.nodeId)
        }),
    )
  }

  /** Process an inbound `POST /mesh/v1/gossip/heartbeat` from an authenticated peer. */
  async handleIncomingHeartbeat(
    senderNodeId: string,
    body: MeshHeartbeatRequest,
  ): Promise<MeshHeartbeatResponse> {
    const auth = this.options.auth()
    if (!auth) throw new Error('Mesh auth is not initialized')
    if (this.options.zoneId) {
      if (body.zoneId !== undefined && body.zoneId !== this.options.zoneId) {
        throw new Error(`Cross-zone heartbeat rejected (expected ${this.options.zoneId}, got ${body.zoneId})`)
      }
      if (body.sender?.zoneId !== undefined && body.sender.zoneId !== this.options.zoneId) {
        throw new Error(
          `Cross-zone sender descriptor rejected (expected ${this.options.zoneId}, got ${body.sender.zoneId})`,
        )
      }
    }
    const nowMs = this.now()
    const self = await this.options.getSelfDescriptor()
    const senderLinkPolicy = this.options.registry.getLinkPolicySync(senderNodeId)
    const allowRelay = this.canRelayAcrossEdge(senderLinkPolicy, body.zoneId ?? this.options.zoneId)

    if (allowRelay && Array.isArray(body.revocations)) {
      for (const revocation of body.revocations) {
        if (
          this.canRelayAcrossEdge(senderLinkPolicy, revocation.zoneId ?? this.options.zoneId)
          && auth.verifyRevocationRecord(revocation, {
            ...(this.options.zoneId ? { expectedZoneId: this.options.zoneId } : {}),
          })
        ) {
          const added = await this.options.registry.recordRevocation(revocation)
          if (added) {
            this.options.httpClient.dropPeerConnections(revocation.revokedNodeId)
            await this.options.onPeerRevoked?.(revocation)
          }
        }
      }
    }

    if (body.sender && body.sender.nodeId === senderNodeId && !await this.options.registry.isRevoked(senderNodeId)) {
      this.backoffs.delete(senderNodeId)
      await this.options.registry.upsertPeer(body.sender, {
        nowMs,
        selfNodeId: self.nodeId,
        resetHeartbeat: true,
      })
    }

    if (allowRelay && Array.isArray(body.membershipPatches)) {
      for (const patch of body.membershipPatches) {
        if (
          this.canRelayAcrossEdge(senderLinkPolicy, patch.zoneId ?? patch.node.zoneId ?? this.options.zoneId)
          && auth.verifyMembershipPatch(patch, {
            ...(this.options.zoneId ? { expectedZoneId: this.options.zoneId } : {}),
          })
        ) {
          await this.options.registry.upsertPeer(patch.node, {
            nowMs,
            membershipPatch: patch,
            selfNodeId: self.nodeId,
            resetHeartbeat: false,
          })
        }
      }
    }

    await this.options.onTopologyChanged?.()

    if (!allowRelay) {
      return {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        responder: self,
        versionVector: this.options.getVersionVector?.() ?? {},
        stateMerkleRoot: this.options.getStateMerkleRoot?.() ?? self.observedStateHash,
        ...(this.options.zoneId ? { zoneId: this.options.zoneId } : {}),
        knownPeers: [self],
        revocations: [],
      }
    }

    const [knownPeers, revocations] = await Promise.all([
      this.options.registry.listPeers(),
      this.options.registry.listRevocations(),
    ])

    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      responder: self,
      versionVector: this.options.getVersionVector?.() ?? {},
      stateMerkleRoot: this.options.getStateMerkleRoot?.() ?? self.observedStateHash,
      ...(this.options.zoneId ? { zoneId: this.options.zoneId } : {}),
      knownPeers: [self, ...knownPeers],
      revocations,
    }
  }
}
