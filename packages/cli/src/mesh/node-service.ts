import type { ServerResponse } from 'node:http'
import { ManagerAccountStore } from '../cli/manager-account-store.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { ProviderFleet } from '../providers/fleet.js'
import type { ProviderFleetPublication } from '../providers/fleet-publication.js'
import {
  MeshPeerProviderConnection,
  type MeshRemoteProviderCatalogEntry,
  type MeshTasksModelsWireResponse,
} from '../providers/mesh-peer-provider.js'
import { decodeMeshInviteToken, MeshAuth, type MeshAuthFailure } from './auth.js'
import { MeshHlcClock } from './crypto.js'
import { MeshGossipEngine } from './gossip-engine.js'
import { type FetchLike, MeshPeerHttpClient } from './http-client.js'
import type { MeshLocalTaskBridge } from './http-routes.js'
import {
  buildMeshNodeDescriptor,
  detectLocalMeshCapabilities,
  type LoadedMeshIdentity,
  MeshIdentityStore,
  type MeshInitOptions,
} from './identity-store.js'
import { MeshPeerRegistry } from './peer-registry.js'
import {
  MESH_SCHEMA_VERSION,
  type MeshEndpoint,
  type MeshHeartbeatRequest,
  type MeshHeartbeatResponse,
  type MeshInvitePayload,
  type MeshNodeCapabilities,
  type MeshNodeDescriptor,
  type MeshNodeHealth,
  type MeshPairJoinRequest,
  type MeshPairJoinResponse,
  type MeshStatusResponse,
  type PeerRevocationRecord,
} from './protocol-v1.js'

export interface MeshNodeServiceOptions {
  readonly homeDir: string
  readonly cordisxVersion?: string
  readonly capabilities?: MeshNodeCapabilities
  readonly getEndpoints?: () => readonly MeshEndpoint[]
  readonly getActiveSessionCount?: () => number
  readonly getHealth?: () => MeshNodeHealth
  readonly getLocalTaskBridge?: () => MeshLocalTaskBridge | undefined
  readonly getFleet?: () => ProviderFleet | undefined
  readonly getRealtimeHub?: () => SessionRealtimeHub | undefined
  readonly accountStore?: ManagerAccountStore
  readonly heartbeatIntervalMs?: number
  readonly maxMissedHeartbeats?: number
  readonly requestTimeoutMs?: number
  readonly now?: () => number
  readonly fetch?: FetchLike
  readonly autoInitIfPresent?: boolean
}

interface PublishedPeerProviders {
  readonly connections: Map<string, MeshPeerProviderConnection>
  publication?: ProviderFleetPublication
  suspended: boolean
}

/**
 * Symmetric Peer-to-Peer Mesh Node Service (`@cordisx/protocol/mesh/v1`).
 *
 * Coordinates local Ed25519 node identity, trusted peer registry, Mutual Ed25519
 * request signing, pairing & revocation gossip, and dynamic `MeshPeerProviderConnection`
 * registration inside `ProviderFleet`.
 */
export class MeshNodeService {
  readonly identityStore: MeshIdentityStore
  readonly peerRegistry: MeshPeerRegistry
  readonly accountStore: ManagerAccountStore
  readonly httpClient: MeshPeerHttpClient
  private readonly gossip: MeshGossipEngine
  private readonly now: () => number
  private identity: LoadedMeshIdentity | undefined
  private auth: MeshAuth | undefined
  private hlcClock: MeshHlcClock | undefined
  private readonly publishedByPeer = new Map<string, PublishedPeerProviders>()
  private readonly inboundSseByPeer = new Map<string, Set<ServerResponse>>()
  private fleetSyncQueue: Promise<void> = Promise.resolve()
  private started = false
  private closed = false

  constructor(private readonly options: MeshNodeServiceOptions) {
    this.now = options.now ?? Date.now
    this.identityStore = new MeshIdentityStore(options.homeDir)
    this.peerRegistry = new MeshPeerRegistry(options.homeDir)
    this.accountStore = options.accountStore ?? new ManagerAccountStore(options.homeDir)
    this.httpClient = new MeshPeerHttpClient(() => this.auth, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
    })
    this.gossip = new MeshGossipEngine({
      ...(options.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: options.heartbeatIntervalMs } : {}),
      ...(options.maxMissedHeartbeats !== undefined ? { maxMissedHeartbeats: options.maxMissedHeartbeats } : {}),
      ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
      now: this.now,
      getSelfDescriptor: () => this.getSelfDescriptor(),
      auth: () => this.auth,
      registry: this.peerRegistry,
      httpClient: this.httpClient,
      onPeerRevoked: async revocation => {
        this.terminatePeerTransports(revocation.revokedNodeId)
        await this.syncFleetProviders()
      },
      onTopologyChanged: async () => {
        await this.syncFleetProviders()
      },
    })
  }

  get isInitialized(): boolean {
    return this.identity !== undefined && this.auth !== undefined
  }

  getAuth(): MeshAuth | undefined {
    return this.auth
  }

  getLocalTaskBridge(): MeshLocalTaskBridge | undefined {
    return this.options.getLocalTaskBridge?.() ?? this.options.getFleet?.()
  }

  getRealtimeHub(): SessionRealtimeHub | undefined {
    return this.options.getRealtimeHub?.()
  }

  private bindLoadedIdentity(loaded: LoadedMeshIdentity): void {
    this.identity = loaded
    this.hlcClock = new MeshHlcClock(loaded.nodeId, this.now)
    this.auth = new MeshAuth({
      meshId: loaded.meshId,
      nodeId: loaded.nodeId,
      publicKey: loaded.publicKey,
      privateKey: loaded.keypair.privateKeyObject,
      hlcClock: this.hlcClock,
      now: this.now,
      accountStore: this.accountStore,
      resolvePeerPublicKey: nodeId => this.peerRegistry.getPeerSync(nodeId)?.descriptor.publicKey,
      isNodeRevoked: nodeId => this.peerRegistry.isRevokedSync(nodeId),
    })
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('MeshNodeService is closed')
    this.started = true
    if (this.options.autoInitIfPresent !== false) {
      const existing = await this.identityStore.load()
      if (existing) {
        this.bindLoadedIdentity(existing)
        await this.peerRegistry.open(existing.meshId)
        await this.syncFleetProviders()
        this.gossip.start()
      }
    }
  }

  async init(initOptions: MeshInitOptions = {}): Promise<LoadedMeshIdentity> {
    const loaded = await this.identityStore.init(initOptions)
    this.bindLoadedIdentity(loaded)
    await this.peerRegistry.open(loaded.meshId)
    if (this.started && !this.closed) {
      this.gossip.start()
    }
    return loaded
  }

  private resolveSelfEndpoints(endpointOverride?: string): readonly MeshEndpoint[] {
    if (endpointOverride) {
      const transport = endpointOverride.startsWith('https://') ? 'https' : 'lan-http'
      return [{ transport, url: endpointOverride.replace(/\/+$/u, ''), priority: 10 }]
    }
    return this.options.getEndpoints?.() ?? []
  }

  async getSelfDescriptor(endpointOverride?: string): Promise<MeshNodeDescriptor> {
    const loaded = this.identity ?? await this.identityStore.init()
    if (!this.identity) {
      this.bindLoadedIdentity(loaded)
      await this.peerRegistry.open(loaded.meshId)
    }
    return buildMeshNodeDescriptor({
      identity: loaded,
      ...(this.options.cordisxVersion ? { cordisxVersion: this.options.cordisxVersion } : {}),
      capabilities: this.options.capabilities ?? detectLocalMeshCapabilities(),
      endpoints: this.resolveSelfEndpoints(endpointOverride),
      activeSessionCount: this.options.getActiveSessionCount?.() ?? 0,
      health: this.options.getHealth?.() ?? 'healthy',
      ...(this.hlcClock ? { hlcClock: this.hlcClock } : {}),
    })
  }

  async getStatus(): Promise<MeshStatusResponse> {
    const self = await this.getSelfDescriptor()
    const [peers, revocations] = await Promise.all([
      this.peerRegistry.listPeers({ excludeNodeId: self.nodeId }),
      this.peerRegistry.listRevocations(),
    ])
    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      meshId: self.meshId,
      self,
      peers,
      revokedNodeIds: revocations.map(r => r.revokedNodeId),
      versionVector: {},
    }
  }

  async createInvite(input: {
    readonly ttlMs?: number
    readonly defaultGroups?: readonly string[]
    readonly endpointOverride?: string
  } = {}): Promise<{ readonly invite: MeshInvitePayload; readonly token: string }> {
    await this.getSelfDescriptor(input.endpointOverride)
    if (!this.auth) throw new Error('Mesh identity is not initialized')
    const endpoints = this.resolveSelfEndpoints(input.endpointOverride)
    return this.auth.mintInvite({
      inviterEndpoints: endpoints,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.defaultGroups ? { defaultGroups: input.defaultGroups } : {}),
    })
  }

  async acceptPairJoin(
    request: MeshPairJoinRequest,
  ): Promise<{ readonly ok: true; readonly response: MeshPairJoinResponse } | MeshAuthFailure> {
    const self = await this.getSelfDescriptor()
    if (!this.auth) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'mesh-uninitialized' }
    }
    if (!request || request.schemaVersion !== MESH_SCHEMA_VERSION) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-join-schema' }
    }
    const verifiedInvite = this.auth.verifyInvite(request.invite, {
      requireLocalMeshMatch: true,
      consumeNonce: true,
    })
    if (!verifiedInvite.ok) return verifiedInvite

    const verifiedPop = this.auth.verifyJoinProofOfPossession({
      invite: verifiedInvite.invite,
      joiner: request.joiner,
      proofOfPossession: request.proofOfPossession,
    })
    if (!verifiedPop.ok) return verifiedPop

    const mergedGroups = verifiedPop.joiner.groups.length > 0
      ? verifiedPop.joiner.groups
      : verifiedInvite.invite.defaultGroups
    const admittedNode: MeshNodeDescriptor = {
      ...verifiedPop.joiner,
      groups: mergedGroups,
      health: 'healthy',
    }
    const membershipPatch = this.auth.signMembershipPatch({
      action: 'admit',
      node: admittedNode,
      inviteNonce: verifiedInvite.invite.nonce,
      signerPrincipalId: 'owner',
    })

    await this.peerRegistry.upsertPeer(admittedNode, {
      nowMs: this.now(),
      membershipPatch,
      selfNodeId: self.nodeId,
      resetHeartbeat: true,
    })

    const [peers, revocations] = await Promise.all([
      this.peerRegistry.listPeers(),
      this.peerRegistry.listRevocations(),
    ])

    await this.syncFleetProviders()
    if (this.started && !this.closed) {
      this.gossip.start()
      void this.gossip.broadcastImmediate({ extraPatches: [membershipPatch] }).catch(() => undefined)
    }

    return {
      ok: true,
      response: {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        meshId: self.meshId,
        membershipPatch,
        peers: [self, ...peers],
        revocations,
      },
    }
  }

  async joinWithInviteToken(input: {
    readonly token: string
    readonly displayName?: string
    readonly groups?: readonly string[]
    readonly selfEndpointOverride?: string
  }): Promise<MeshPairJoinResponse> {
    const invite = decodeMeshInviteToken(input.token)
    if (!invite) {
      throw new Error('Malformed Mesh invite token')
    }

    // Bootstrap temporary identity under the target meshId to verify invite & sign PoP.
    const effectiveGroups = input.groups ?? (invite.defaultGroups.length > 0 ? invite.defaultGroups : undefined)
    const identity = await this.identityStore.init({
      meshId: invite.meshId,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(effectiveGroups ? { groups: effectiveGroups } : {}),
    })
    this.bindLoadedIdentity(identity)
    await this.peerRegistry.resetForMesh(invite.meshId)

    const verifiedInvite = this.auth!.verifyInvite(invite, { requireLocalMeshMatch: false })
    if (!verifiedInvite.ok) {
      throw new Error(`Invalid Mesh invite: ${verifiedInvite.reason}`)
    }

    const joinerDescriptor = await this.getSelfDescriptor(input.selfEndpointOverride)
    const proofOfPossession = this.auth!.signJoinProofOfPossession(invite)
    const joinReq: MeshPairJoinRequest = {
      schemaVersion: MESH_SCHEMA_VERSION,
      invite,
      joiner: joinerDescriptor,
      proofOfPossession,
    }

    const endpointUrls = invite.inviterEndpoints.map(ep => ep.url)
    const res = await this.httpClient.requestUnsignedJson<MeshPairJoinResponse>({
      endpointUrls,
      targetNodeId: invite.inviterNodeId,
      method: 'POST',
      pathAndQuery: '/mesh/v1/pair/join',
      body: joinReq,
    })
    if (!res.ok || !res.data || res.data.ok !== true) {
      throw new Error(`Mesh pair handshake failed (${res.status}): ${res.errorMessage ?? 'rejected'}`)
    }

    const nowMs = this.now()
    for (const peer of res.data.peers) {
      if (peer.nodeId === identity.nodeId) continue
      await this.peerRegistry.upsertPeer(peer, {
        nowMs,
        ...(peer.nodeId === res.data.membershipPatch.node.nodeId ? { membershipPatch: res.data.membershipPatch } : {}),
        selfNodeId: identity.nodeId,
        resetHeartbeat: peer.nodeId === invite.inviterNodeId,
      })
    }
    for (const revocation of res.data.revocations) {
      if (this.auth!.verifyRevocationRecord(revocation)) {
        await this.peerRegistry.recordRevocation(revocation)
      }
    }

    await this.syncFleetProviders()
    if (this.started && !this.closed) {
      this.gossip.start()
      void this.gossip.tick().catch(() => undefined)
    }
    return res.data
  }

  async revokePeer(input: {
    readonly nodeId: string
    readonly reason: string
    readonly signerPrincipalId?: string
  }): Promise<PeerRevocationRecord> {
    const self = await this.getSelfDescriptor()
    if (!this.auth) throw new Error('Mesh identity is not initialized')
    if (input.nodeId === self.nodeId) {
      throw new Error('Cannot self-revoke local nodeId')
    }
    const existingRevocation = await this.peerRegistry.getRevocation(input.nodeId)
    if (existingRevocation) return existingRevocation

    const peerEntry = await this.peerRegistry.getPeer(input.nodeId)
    if (!peerEntry) {
      throw new Error(`Unknown peer nodeId "${input.nodeId}"`)
    }

    const revocation = this.auth.signRevocationRecord({
      revokedNodeId: input.nodeId,
      revokedPublicKey: peerEntry.descriptor.publicKey,
      reason: input.reason,
      ...(input.signerPrincipalId ? { signerPrincipalId: input.signerPrincipalId } : {}),
    })

    await this.peerRegistry.recordRevocation(revocation)
    this.terminatePeerTransports(input.nodeId)
    await this.syncFleetProviders()
    await this.gossip.broadcastImmediate({ extraRevocations: [revocation] })
    return revocation
  }

  async handleIncomingHeartbeat(senderNodeId: string, body: MeshHeartbeatRequest): Promise<MeshHeartbeatResponse> {
    return await this.gossip.handleIncomingHeartbeat(senderNodeId, body)
  }

  async triggerHeartbeatTick(): Promise<void> {
    await this.gossip.tick()
  }

  trackInboundSseResponse(peerNodeId: string, response: ServerResponse): () => void {
    let set = this.inboundSseByPeer.get(peerNodeId)
    if (!set) {
      set = new Set()
      this.inboundSseByPeer.set(peerNodeId, set)
    }
    set.add(response)
    return () => {
      const current = this.inboundSseByPeer.get(peerNodeId)
      if (current) {
        current.delete(response)
        if (current.size === 0) this.inboundSseByPeer.delete(peerNodeId)
      }
    }
  }

  private terminatePeerTransports(nodeId: string): void {
    this.httpClient.dropPeerConnections(nodeId)
    const inbound = this.inboundSseByPeer.get(nodeId)
    if (inbound) {
      this.inboundSseByPeer.delete(nodeId)
      for (const res of inbound) {
        try {
          if (!res.writableEnded) res.end()
          res.destroy()
        } catch {
          // Best-effort socket termination.
        }
      }
    }
  }

  /** Return all currently active `MeshPeerProviderConnection` instances across online peers. */
  listActivePeerConnections(): readonly MeshPeerProviderConnection[] {
    const out: MeshPeerProviderConnection[] = []
    for (const state of this.publishedByPeer.values()) {
      if (state.suspended) continue
      out.push(...state.connections.values())
    }
    return out
  }

  /** Return cached session summaries across all paired peers (including dimmed offline peers). */
  listCachedRemoteSessions(): readonly {
    readonly peer: MeshNodeDescriptor
    readonly offline: boolean
    readonly sessions: ReturnType<MeshPeerProviderConnection['cachedSessionSummaries']['slice']>
  }[] {
    const out: {
      readonly peer: MeshNodeDescriptor
      readonly offline: boolean
      readonly sessions: ReturnType<MeshPeerProviderConnection['cachedSessionSummaries']['slice']>
    }[] = []
    for (const [nodeId, pub] of this.publishedByPeer) {
      const peer = this.peerRegistry.getPeerSync(nodeId)?.descriptor
      if (!peer) continue
      const sessions = [...pub.connections.values()].flatMap(c => c.cachedSessionSummaries)
      out.push({
        peer,
        offline: peer.health === 'offline' || pub.suspended,
        sessions,
      })
    }
    return out
  }

  private async discoverPeerProviders(peer: MeshNodeDescriptor): Promise<readonly MeshRemoteProviderCatalogEntry[]> {
    if (!this.auth || peer.health === 'offline') return []
    const assertion = this.auth.signPrincipalAssertion({
      kind: 'owner',
      accountId: 'local-owner',
      role: 'admin',
      displayName: 'Mesh Sync',
    })
    const res = await this.httpClient.requestPeerJson<MeshTasksModelsWireResponse>({
      peer,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      principalAssertion: assertion,
      timeoutMs: 3_000,
    })
    if (res.ok && res.data) {
      if (Array.isArray(res.data.providers) && res.data.providers.length > 0) {
        return res.data.providers
      }
      if (Array.isArray(res.data.models) && res.data.models.length > 0) {
        const ids = [...new Set(res.data.models.map(m => m.ref.providerId))]
        return ids.map(providerId => ({ providerId, displayName: providerId }))
      }
    }
    // Fallback to installedRuntimes advertised in peer's MeshNodeDescriptor capabilities.
    const advertised = peer.capabilities.installedRuntimes.filter(rt => rt.available)
    if (advertised.length > 0) {
      return advertised.map(rt => ({
        providerId: rt.runtime,
        displayName: rt.runtime,
        runtimeId: rt.runtime,
      }))
    }
    return []
  }

  /** Synchronize paired Mesh peers' providers into `ProviderFleet` cleanly. */
  async syncFleetProviders(explicitFleet?: ProviderFleet): Promise<void> {
    const next = this.fleetSyncQueue.then(async () => {
      if (this.closed) return
      const fleet = explicitFleet ?? this.options.getFleet?.()
      if (!fleet || !this.identity) return

      const peers = await this.peerRegistry.listPeers({ excludeNodeId: this.identity.nodeId })
      const activePeerMap = new Map(peers.map(p => [p.nodeId, p]))

      // 1. Dispose providers for revoked or removed peers completely.
      for (const [nodeId, pub] of [...this.publishedByPeer]) {
        if (!activePeerMap.has(nodeId) || this.peerRegistry.isRevokedSync(nodeId)) {
          this.publishedByPeer.delete(nodeId)
          for (const conn of pub.connections.values()) {
            await pub.publication?.disposeProvider(conn.providerId).catch(() => false)
            await conn.close().catch(() => undefined)
          }
          await pub.publication?.dispose().catch(() => undefined)
        }
      }

      // 2. Suspend offline peers (so `providerStatuses()` reports `unavailable`) or publish online peers.
      for (const peer of peers) {
        const existing = this.publishedByPeer.get(peer.nodeId)
        if (peer.health === 'offline') {
          if (existing && !existing.suspended) {
            existing.suspended = true
            for (const conn of existing.connections.values()) {
              conn.updatePeerState(peer)
              await existing.publication?.suspendProvider(conn.providerId).catch(() => false)
            }
          }
          continue
        }

        // Peer is online: if already published and not suspended, just refresh peer state unless empty.
        if (existing && !existing.suspended && existing.connections.size > 0) {
          for (const conn of existing.connections.values()) {
            conn.updatePeerState(peer)
          }
          continue
        }

        const remoteProviders = await this.discoverPeerProviders(peer)
        if (remoteProviders.length === 0) continue

        if (existing?.publication) {
          await existing.publication.dispose().catch(() => undefined)
          for (const conn of existing.connections.values()) {
            await conn.close().catch(() => undefined)
          }
        }

        const connections = new Map<string, MeshPeerProviderConnection>()
        const entries: { readonly connection: MeshPeerProviderConnection; readonly displayName: string }[] = []
        const hub = this.getRealtimeHub()
        for (const remote of remoteProviders) {
          const conn = new MeshPeerProviderConnection({
            peer,
            remoteProviderId: remote.providerId,
            remoteDisplayName: remote.displayName,
            ...(remote.runtimeId ? { runtimeId: remote.runtimeId } : {}),
            ...(remote.serviceId ? { serviceId: remote.serviceId } : {}),
            ...(remote.serviceLabel ? { serviceLabel: remote.serviceLabel } : {}),
            getPeerDescriptor: () => this.peerRegistry.getPeerSync(peer.nodeId)?.descriptor,
            getAuth: () => this.auth,
            httpClient: this.httpClient,
            ...(hub ? { realtimeHub: hub } : {}),
          })
          connections.set(remote.providerId, conn)
          entries.push({ connection: conn, displayName: conn.displayName })
        }

        try {
          const publication = await fleet.publishConnections(entries)
          this.publishedByPeer.set(peer.nodeId, {
            connections,
            publication,
            suspended: false,
          })
        } catch {
          for (const conn of connections.values()) {
            await conn.close().catch(() => undefined)
          }
        }
      }
    })
    this.fleetSyncQueue = next.catch(() => undefined)
    await next
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.gossip.stop()
    this.httpClient.close()
    for (const [nodeId] of [...this.inboundSseByPeer]) {
      this.terminatePeerTransports(nodeId)
    }
    for (const [, pub] of this.publishedByPeer) {
      await pub.publication?.dispose().catch(() => undefined)
      for (const conn of pub.connections.values()) {
        await conn.close().catch(() => undefined)
      }
    }
    this.publishedByPeer.clear()
  }
}
