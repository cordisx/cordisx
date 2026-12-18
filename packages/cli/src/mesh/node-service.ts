import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import { ManagerAccountStore } from '../cli/manager-account-store.js'
import type { ManagerPrincipal } from '../cli/manager-auth-principal.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { ProviderFleet } from '../providers/fleet.js'
import type { MeshPeerProviderConnection } from '../providers/mesh-peer-provider.js'
import { MeshAuth, type MeshAuthFailure, MeshNonceReplayCache } from './auth.js'
import type { MeshCapabilityManager } from './capabilities.js'
import { MeshHlcClock } from './crypto.js'
import { MeshGossipEngine } from './gossip-engine.js'
import { type MeshHttpResponse, MeshPeerHttpClient } from './http-client.js'
import type { MeshLocalChannelBridge } from './channel-proxy-types.js'
import type { MeshLocalTaskBridge } from './http-routes.js'
import { type MeshPeerWorkspaceGitMetaQuery, queryMeshPeerWorkspaceGitMeta } from './http-routes-workspaces.js'
import {
  buildMeshNodeDescriptor,
  type LoadedMeshIdentity,
  MeshIdentityStore,
  type MeshInitOptions,
} from './identity-store.js'
import { MeshPeerRegistry } from './peer-registry.js'
import { MeshPhase2Coordinator } from './phase2-coordinator.js'
import { MeshTopologyService } from './topology-service.js'
import {
  canMeshEdgeControl,
  canMeshEdgeRelayMembership,
  invertMeshControlDirection,
  isValidMeshNodeId,
  isValidMeshPeerLinkPolicy,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  MESH_HTTP_HEADERS,
  MESH_REPLAY_WINDOW_MS,
  MESH_SCHEMA_VERSION,
  type MeshEndpoint,
  type MeshHeartbeatRequest,
  type MeshHeartbeatResponse,
  type MeshHttpMethod,
  type MeshInvitePayload,
  type MeshNodeDescriptor,
  type MeshPairJoinRequest,
  type MeshPairJoinResponse,
  type MeshPeerLinkPolicy,
  type MeshStatusResponse,
  type MeshZoneId,
  type MeshZoneSummary,
  type PeerRevocationRecord,
} from './protocol-v1.js'
import {
  createNodeCapabilityManager,
  mergeInviterReachableEndpoints,
  MeshInboundSseTracker,
  type MeshNodeServiceOptions,
  MeshPeerFleetCoordinator,
  MeshSessionZoneIndex,
  type MeshZoneRuntime,
  prepareSafeZoneMeshJoin,
  resolveNodeCapabilitiesWithRuntimes,
  type VerifiedInboundMeshRequest,
} from './node-service-fleet.js'

export { type MeshNodeServiceOptions, type MeshZoneRuntime, type VerifiedInboundMeshRequest }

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
  readonly phase2: MeshPhase2Coordinator
  readonly topology: MeshTopologyService
  readonly capabilities: MeshCapabilityManager
  private readonly gossip: MeshGossipEngine
  private readonly now: () => number
  private readonly replayCache = new MeshNonceReplayCache(MESH_REPLAY_WINDOW_MS * 2)
  private readonly zoneRuntimes = new Map<MeshZoneId, MeshZoneRuntime>()
  private readonly sessionZones = new MeshSessionZoneIndex()
  private identity: LoadedMeshIdentity | undefined
  private auth: MeshAuth | undefined
  private hlcClock: MeshHlcClock | undefined
  private readonly fleetCoordinator: MeshPeerFleetCoordinator
  private readonly inboundSse = new MeshInboundSseTracker()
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
    this.phase2 = new MeshPhase2Coordinator({
      homeDir: options.homeDir,
      httpClient: this.httpClient,
      now: this.now,
      getSelfDescriptor: (endpointOverride, zoneId) => this.getSelfDescriptor(endpointOverride, zoneId),
      getSigningKey: () => this.identity?.keypair.privateKeyObject,
      getZoneRuntime: zoneId => this.zoneRuntimes.get(zoneId),
      listZoneRuntimes: () => [...this.zoneRuntimes.values()],
      ensureInitialized: async zoneId => {
        if (!this.identity) await this.init(zoneId ? { zoneId } : {})
      },
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.resolveUpstreamAuth ? { resolveUpstreamAuth: options.resolveUpstreamAuth } : {}),
    })
    this.topology = new MeshTopologyService(options.homeDir)
    this.capabilities = createNodeCapabilityManager(options, {
      getParentNodeId: () => this.getSelfNodeIdSync(),
    })
    this.fleetCoordinator = new MeshPeerFleetCoordinator({
      peerRegistry: this.peerRegistry,
      httpClient: this.httpClient,
      getSelfNodeId: () => this.identity?.nodeId,
      getDefaultAuth: () => this.auth,
      getZoneRuntimes: () => this.zoneRuntimes.values(),
      getFleet: () => this.options.getFleet?.(),
      getRealtimeHub: () => this.getRealtimeHub(),
      isClosed: () => this.closed,
      now: this.now,
      ...(options.peerDiscoveryBaseBackoffMs !== undefined
        ? { discoveryBaseBackoffMs: options.peerDiscoveryBaseBackoffMs }
        : {}),
      ...(options.peerDiscoveryMaxBackoffMs !== undefined
        ? { discoveryMaxBackoffMs: options.peerDiscoveryMaxBackoffMs }
        : {}),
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

  getAuth(zoneId?: MeshZoneId): MeshAuth | undefined {
    if (zoneId) {
      return this.zoneRuntimes.get(zoneId)?.auth
    }
    return this.auth
  }

  getPeerRegistry(zoneId?: MeshZoneId): MeshPeerRegistry {
    if (zoneId) {
      const existing = this.zoneRuntimes.get(zoneId)
      if (existing) return existing.registry
    }
    return this.peerRegistry
  }

  getZoneRuntime(zoneId: MeshZoneId): MeshZoneRuntime | undefined {
    return this.zoneRuntimes.get(zoneId)
  }
  listJoinedZoneIds(): readonly MeshZoneId[] {
    return [...this.zoneRuntimes.keys()]
  }
  setSessionZones(remoteSessionId: string, zones: readonly string[]): void {
    this.sessionZones.set(remoteSessionId, zones)
  }
  getSessionZones(remoteSessionId: string): readonly string[] {
    return this.sessionZones.get(remoteSessionId)
  }
  resolveItemZones(session: Parameters<MeshSessionZoneIndex['resolve']>[0]): readonly string[] {
    return this.sessionZones.resolve(session, this.options.resolveSessionZones)
  }
  getLocalTaskBridge(): MeshLocalTaskBridge | undefined {
    return this.options.getLocalTaskBridge?.() ?? this.options.getFleet?.()
  }
  getLocalChannelBridge(): MeshLocalChannelBridge | undefined {
    return this.options.getLocalChannelBridge?.()
  }
  getRealtimeHub(): SessionRealtimeHub | undefined {
    return this.options.getRealtimeHub?.()
  }
  getSelfNodeIdSync(): string | undefined {
    return this.identity?.nodeId
  }

  private ensureZoneRuntime(loaded: LoadedMeshIdentity, zoneId: MeshZoneId, meshId: string): MeshZoneRuntime {
    const existing = this.zoneRuntimes.get(zoneId)
    if (existing && existing.meshId === meshId && existing.auth.nodeId === loaded.nodeId) {
      return existing
    }
    if (existing) {
      existing.gossip.stop()
    }
    const isLegacyDefault = zoneId === MESH_DEFAULT_ZONE_ID
    const registry = isLegacyDefault
      ? this.peerRegistry
      : new MeshPeerRegistry(this.options.homeDir, { zoneId })
    const auth = new MeshAuth({
      meshId,
      nodeId: loaded.nodeId,
      publicKey: loaded.publicKey,
      privateKey: loaded.keypair.privateKeyObject,
      ...(!isLegacyDefault ? { zoneId } : {}),
      ...(this.hlcClock ? { hlcClock: this.hlcClock } : {}),
      now: this.now,
      replayCache: this.replayCache,
      accountStore: this.accountStore,
      resolvePeerPublicKey: nodeId => registry.getPeerSync(nodeId)?.descriptor.publicKey,
      isNodeRevoked: nodeId => registry.isRevokedSync(nodeId),
    })
    const gossip = isLegacyDefault
      ? this.gossip
      : new MeshGossipEngine({
        zoneId,
        ...(this.options.heartbeatIntervalMs !== undefined
          ? { heartbeatIntervalMs: this.options.heartbeatIntervalMs }
          : {}),
        ...(this.options.maxMissedHeartbeats !== undefined
          ? { maxMissedHeartbeats: this.options.maxMissedHeartbeats }
          : {}),
        ...(this.options.requestTimeoutMs !== undefined ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
        now: this.now,
        getSelfDescriptor: () => this.getSelfDescriptor(undefined, zoneId),
        auth: () => auth,
        registry,
        httpClient: this.httpClient,
        onPeerRevoked: async revocation => {
          this.terminatePeerTransports(revocation.revokedNodeId)
          await this.syncFleetProviders()
        },
        onTopologyChanged: async () => {
          await this.syncFleetProviders()
        },
      })
    const runtime: MeshZoneRuntime = {
      zoneId,
      meshId,
      isLegacyDefault,
      registry,
      auth,
      gossip,
    }
    this.zoneRuntimes.set(zoneId, runtime)
    return runtime
  }

  private bindLoadedIdentity(loaded: LoadedMeshIdentity): void {
    this.identity = loaded
    this.hlcClock = this.hlcClock?.nodeId === loaded.nodeId
      ? this.hlcClock
      : new MeshHlcClock(loaded.nodeId, this.now)
    this.auth = new MeshAuth({
      meshId: loaded.meshId,
      nodeId: loaded.nodeId,
      publicKey: loaded.publicKey,
      privateKey: loaded.keypair.privateKeyObject,
      hlcClock: this.hlcClock,
      now: this.now,
      replayCache: this.replayCache,
      accountStore: this.accountStore,
      resolvePeerPublicKey: nodeId => this.peerRegistry.getPeerSync(nodeId)?.descriptor.publicKey,
      isNodeRevoked: nodeId => this.peerRegistry.isRevokedSync(nodeId),
    })
    for (const zoneId of loaded.zoneIds) {
      const membership = loaded.zones[zoneId]
      const meshId = membership?.meshId ?? loaded.meshId
      const rt = this.ensureZoneRuntime(loaded, zoneId, meshId)
      if (zoneId === MESH_DEFAULT_ZONE_ID) {
        this.auth = rt.auth
      }
    }
    if (loaded.zoneIds.length === 1 && loaded.zoneIds[0] !== MESH_DEFAULT_ZONE_ID) {
      const onlyRt = this.zoneRuntimes.get(loaded.zoneIds[0]!)
      if (onlyRt) this.auth = onlyRt.auth
    }
  }

  private async openAllZoneRegistries(): Promise<void> {
    for (const rt of this.zoneRuntimes.values()) {
      await rt.registry.open(rt.meshId)
    }
  }

  private startAllZoneGossips(): void {
    for (const rt of this.zoneRuntimes.values()) {
      rt.gossip.start()
    }
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('MeshNodeService is closed')
    this.started = true
    if (this.options.autoInitIfPresent !== false) {
      const existing = await this.identityStore.load()
      if (existing) {
        this.bindLoadedIdentity(existing)
        await this.openAllZoneRegistries()
        await this.syncFleetProviders()
        this.startAllZoneGossips()
      }
    }
  }

  async init(initOptions: MeshInitOptions = {}): Promise<LoadedMeshIdentity> {
    const loaded = await this.identityStore.init(initOptions)
    this.bindLoadedIdentity(loaded)
    await this.openAllZoneRegistries()
    if (this.started && !this.closed) {
      this.startAllZoneGossips()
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

  async getSelfDescriptor(endpointOverride?: string, zoneId?: MeshZoneId): Promise<MeshNodeDescriptor> {
    const loaded = this.identity ?? await this.identityStore.init()
    if (!this.identity) {
      this.bindLoadedIdentity(loaded)
      await this.openAllZoneRegistries()
    }
    const zoneRuntime = zoneId ? this.zoneRuntimes.get(zoneId) : undefined
    const enrichedCaps = await resolveNodeCapabilitiesWithRuntimes({
      ...(this.options.capabilities ? { baseCapabilities: this.options.capabilities } : {}),
      ...(this.options.getInstalledRuntimes ? { getInstalledRuntimes: this.options.getInstalledRuntimes } : {}),
      ...(this.getLocalTaskBridge() ? { taskBridge: this.getLocalTaskBridge()! } : {}),
      ...(this.options.cordisxVersion ? { cordisxVersion: this.options.cordisxVersion } : {}),
      manager: this.capabilities,
    })
    return buildMeshNodeDescriptor({
      identity: loaded,
      ...(zoneRuntime ? { meshIdOverride: zoneRuntime.meshId } : {}),
      ...(zoneId ? { zoneId } : { zoneIds: loaded.zoneIds }),
      ...(this.options.cordisxVersion ? { cordisxVersion: this.options.cordisxVersion } : {}),
      capabilities: enrichedCaps,
      endpoints: this.resolveSelfEndpoints(endpointOverride),
      activeSessionCount: this.options.getActiveSessionCount?.() ?? 0,
      health: this.options.getHealth?.() ?? 'healthy',
      ...(this.hlcClock ? { hlcClock: this.hlcClock } : {}),
    })
  }

  async listZones(): Promise<readonly MeshZoneSummary[]> {
    const loaded = this.identity ?? await this.identityStore.load()
    if (!loaded) return []
    if (!this.identity) {
      this.bindLoadedIdentity(loaded)
      await this.openAllZoneRegistries()
    }
    const summaries: MeshZoneSummary[] = []
    for (const zoneId of loaded.zoneIds) {
      const rt = this.zoneRuntimes.get(zoneId)
      if (!rt) continue
      const membership = loaded.zones[zoneId]
      summaries.push(
        await rt.registry.getZoneSummary({
          ...(membership?.displayName ? { displayName: membership.displayName } : {}),
          fallbackMeshId: rt.meshId,
        }),
      )
    }
    return summaries
  }

  async getStatus(zoneId?: MeshZoneId): Promise<MeshStatusResponse> {
    const self = await this.getSelfDescriptor(undefined, zoneId)
    const zones = await this.listZones()

    if (zoneId) {
      const rt = this.zoneRuntimes.get(zoneId)
      if (!rt) {
        throw new Error(`Node is not joined to zone "${zoneId}"`)
      }
      const [peers, revocations, peerLinkPolicies] = await Promise.all([
        rt.registry.listPeers({ excludeNodeId: self.nodeId }),
        rt.registry.listRevocations(),
        rt.registry.listPeerLinkPolicies(),
      ])
      return {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        meshId: rt.meshId,
        self,
        peers,
        revokedNodeIds: revocations.map(r => r.revokedNodeId),
        versionVector: {},
        zoneId,
        zones,
        peerLinkPolicies,
      }
    }

    const peerMap = new Map<string, MeshNodeDescriptor>()
    const revokedSet = new Set<string>()
    const linkPolicies: Record<string, MeshPeerLinkPolicy> = {}

    for (const rt of this.zoneRuntimes.values()) {
      const [zonePeers, zoneRevocations, zonePolicies] = await Promise.all([
        rt.registry.listPeers({ excludeNodeId: self.nodeId }),
        rt.registry.listRevocations(),
        rt.registry.listPeerLinkPolicies(),
      ])
      for (const peer of zonePeers) {
        peerMap.set(peer.nodeId, peer)
      }
      for (const rev of zoneRevocations) {
        revokedSet.add(rev.revokedNodeId)
      }
      for (const [nodeId, policy] of Object.entries(zonePolicies)) {
        linkPolicies[nodeId] = policy
      }
    }

    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      meshId: self.meshId,
      self,
      peers: [...peerMap.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
      revokedNodeIds: [...revokedSet],
      versionVector: {},
      ...(zones.length > 0 ? { zones } : {}),
      ...(Object.keys(linkPolicies).length > 0 ? { peerLinkPolicies: linkPolicies } : {}),
    }
  }

  async getPeerLinkPolicy(nodeId: string, zoneId?: MeshZoneId): Promise<MeshPeerLinkPolicy | undefined> {
    if (zoneId) {
      return await this.zoneRuntimes.get(zoneId)?.registry.getLinkPolicy(nodeId)
    }
    for (const rt of this.zoneRuntimes.values()) {
      const policy = await rt.registry.getLinkPolicy(nodeId)
      if (policy) return policy
    }
    return undefined
  }

  async setPeerLinkPolicy(nodeId: string, policy: MeshPeerLinkPolicy): Promise<MeshPeerLinkPolicy> {
    if (!isValidMeshPeerLinkPolicy(policy)) {
      throw new Error('Invalid MeshPeerLinkPolicy')
    }
    const rt = this.zoneRuntimes.get(policy.zoneId)
    if (!rt) {
      throw new Error(`Node is not joined to zone "${policy.zoneId}"`)
    }
    await rt.registry.setLinkPolicy(nodeId, policy)
    await this.syncFleetProviders()
    return policy
  }

  /**
   * Verify an inbound `/mesh/v1/*` HTTP request with strict per-zone authentication.
   * Rejects cross-zone spoofing fail-closed (`403 FORBIDDEN`).
   */
  verifyInboundHttpRequest(
    input: {
      readonly method: string
      readonly pathAndQuery: string
      readonly headers: IncomingHttpHeaders
      readonly rawBody: Uint8Array
    },
    zoneHint?: MeshZoneId,
  ): VerifiedInboundMeshRequest | MeshAuthFailure {
    if (!this.auth) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'mesh-uninitialized' }
    }
    const rawSender = input.headers[MESH_HTTP_HEADERS.node.toLowerCase()]
    const senderNodeId = typeof rawSender === 'string'
      ? rawSender.trim()
      : Array.isArray(rawSender) && rawSender.length === 1
      ? rawSender[0]?.trim()
      : undefined

    if (zoneHint !== undefined) {
      if (!isValidMeshZoneId(zoneHint)) {
        return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'invalid-zone-id' }
      }
      const rt = this.zoneRuntimes.get(zoneHint)
      if (!rt) {
        return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'unknown-zone' }
      }
      if (
        senderNodeId
        && isValidMeshNodeId(senderNodeId)
        && senderNodeId !== rt.auth.nodeId
        && !rt.registry.getPeerSync(senderNodeId)
        && !rt.registry.isRevokedSync(senderNodeId)
      ) {
        // Check if sender is a known peer in a DIFFERENT zone -> explicit 403 cross-zone rejection.
        for (const other of this.zoneRuntimes.values()) {
          if (other.zoneId !== zoneHint && other.registry.getPeerSync(senderNodeId)) {
            return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'cross-zone-request-rejected' }
          }
        }
      }
      const verified = rt.auth.verifyHttpRequest(input)
      if (!verified.ok) return verified
      return {
        ...verified,
        zoneId: rt.isLegacyDefault ? undefined : rt.zoneId,
        auth: rt.auth,
        registry: rt.registry,
      }
    }

    if (senderNodeId && isValidMeshNodeId(senderNodeId)) {
      for (const rt of this.zoneRuntimes.values()) {
        if (rt.registry.getPeerSync(senderNodeId) || rt.registry.isRevokedSync(senderNodeId)) {
          const verified = rt.auth.verifyHttpRequest(input)
          if (!verified.ok) return verified
          return {
            ...verified,
            zoneId: rt.isLegacyDefault ? undefined : rt.zoneId,
            auth: rt.auth,
            registry: rt.registry,
          }
        }
      }
    }

    const verified = this.auth.verifyHttpRequest(input)
    if (!verified.ok) return verified
    return {
      ...verified,
      zoneId: this.auth.zoneId,
      auth: this.auth,
      registry: this.peerRegistry,
    }
  }

  async createInvite(input: {
    readonly ttlMs?: number
    readonly defaultGroups?: readonly string[]
    readonly endpointOverride?: string
    readonly zoneId?: MeshZoneId
    readonly linkPolicy?: MeshPeerLinkPolicy
  } = {}): Promise<{ readonly invite: MeshInvitePayload; readonly token: string }> {
    const effectiveZoneId = input.zoneId ?? input.linkPolicy?.zoneId
    if (effectiveZoneId !== undefined) {
      if (!isValidMeshZoneId(effectiveZoneId)) {
        throw new Error(`Invalid zoneId "${String(effectiveZoneId)}"`)
      }
      if (!this.zoneRuntimes.has(effectiveZoneId)) {
        await this.init({ zoneId: effectiveZoneId })
      }
    } else {
      await this.getSelfDescriptor(input.endpointOverride)
    }
    const zoneAuth = effectiveZoneId ? this.zoneRuntimes.get(effectiveZoneId)?.auth : this.auth
    if (!zoneAuth) throw new Error('Mesh identity is not initialized')
    const endpoints = this.resolveSelfEndpoints(input.endpointOverride)
    return zoneAuth.mintInvite({
      inviterEndpoints: endpoints,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.defaultGroups ? { defaultGroups: input.defaultGroups } : {}),
      ...(effectiveZoneId ? { zoneId: effectiveZoneId } : {}),
      ...(input.linkPolicy ? { linkPolicy: input.linkPolicy } : {}),
    })
  }

  async acceptPairJoin(
    request: MeshPairJoinRequest,
  ): Promise<{ readonly ok: true; readonly response: MeshPairJoinResponse } | MeshAuthFailure> {
    if (!request || request.schemaVersion !== MESH_SCHEMA_VERSION) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'invalid-join-schema' }
    }
    const requestedZoneId = request.zoneId ?? request.invite?.zoneId
    if (requestedZoneId !== undefined && !isValidMeshZoneId(requestedZoneId)) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'invalid-join-zone' }
    }
    if (
      request.zoneId !== undefined && request.invite?.zoneId !== undefined && request.zoneId !== request.invite.zoneId
    ) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'join-zone-mismatch' }
    }

    const rt = requestedZoneId ? this.zoneRuntimes.get(requestedZoneId) : undefined
    if (requestedZoneId && !rt) {
      return { ok: false, status: 403, code: 'FORBIDDEN', reason: 'unknown-zone' }
    }
    const self = await this.getSelfDescriptor(undefined, requestedZoneId)
    const zoneAuth = rt?.auth ?? this.auth
    const zoneRegistry = rt?.registry ?? this.peerRegistry
    const zoneGossip = rt?.gossip ?? this.gossip
    if (!zoneAuth) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', reason: 'mesh-uninitialized' }
    }

    const verifiedInvite = zoneAuth.verifyInvite(request.invite, {
      requireLocalMeshMatch: true,
      consumeNonce: true,
      ...(requestedZoneId ? { expectedZoneId: requestedZoneId } : {}),
    })
    if (!verifiedInvite.ok) return verifiedInvite

    const verifiedPop = zoneAuth.verifyJoinProofOfPossession({
      invite: verifiedInvite.invite,
      joiner: request.joiner,
      proofOfPossession: request.proofOfPossession,
    })
    if (!verifiedPop.ok) return verifiedPop

    const inviterPolicy = verifiedInvite.invite.linkPolicy
    const mergedGroups = verifiedPop.joiner.groups.length > 0
      ? verifiedPop.joiner.groups
      : verifiedInvite.invite.defaultGroups
    const admittedNode: MeshNodeDescriptor = {
      ...verifiedPop.joiner,
      groups: mergedGroups,
      health: 'healthy',
      ...(requestedZoneId ? { zoneId: requestedZoneId } : {}),
    }
    const membershipPatch = zoneAuth.signMembershipPatch({
      action: 'admit',
      node: admittedNode,
      inviteNonce: verifiedInvite.invite.nonce,
      signerPrincipalId: 'owner',
      ...(requestedZoneId ? { zoneId: requestedZoneId } : {}),
      ...(inviterPolicy ? { linkPolicy: inviterPolicy } : {}),
    })

    await zoneRegistry.upsertPeer(admittedNode, {
      nowMs: this.now(),
      membershipPatch,
      ...(inviterPolicy ? { linkPolicy: inviterPolicy } : {}),
      selfNodeId: self.nodeId,
      resetHeartbeat: true,
    })

    const allowRelayToJoiner = inviterPolicy
      ? canMeshEdgeRelayMembership(
        requestedZoneId ?? inviterPolicy.zoneId,
        inviterPolicy,
        requestedZoneId ?? inviterPolicy.zoneId,
      )
      : true

    const [peers, revocations] = allowRelayToJoiner
      ? await Promise.all([
        zoneRegistry.listPeers(),
        zoneRegistry.listRevocations(),
      ])
      : [[], []]

    await this.syncFleetProviders()
    if (this.started && !this.closed) {
      zoneGossip.start()
      void zoneGossip.broadcastImmediate({ extraPatches: [membershipPatch] }).catch(() => undefined)
    }

    return {
      ok: true,
      response: {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        meshId: self.meshId,
        membershipPatch,
        peers: allowRelayToJoiner ? [self, ...peers] : [self],
        revocations,
        ...(requestedZoneId ? { zoneId: requestedZoneId } : {}),
        ...(inviterPolicy ? { linkPolicy: inviterPolicy } : {}),
      },
    }
  }

  async joinWithInviteToken(input: {
    readonly token: string
    readonly displayName?: string
    readonly groups?: readonly string[]
    readonly selfEndpointOverride?: string
    readonly zoneId?: MeshZoneId
    readonly linkPolicy?: MeshPeerLinkPolicy
    readonly allowMeshReset?: boolean
  }): Promise<MeshPairJoinResponse> {
    const existingIdentity = this.identity ?? await this.identityStore.load()
    const { invite, effectiveZoneId, shouldResetRegistry } = await prepareSafeZoneMeshJoin({
      token: input.token,
      ...(input.zoneId !== undefined ? { zoneId: input.zoneId } : {}),
      ...(input.linkPolicy !== undefined ? { linkPolicy: input.linkPolicy } : {}),
      ...(input.allowMeshReset !== undefined ? { allowMeshReset: input.allowMeshReset } : {}),
      homeDir: this.options.homeDir,
      existingIdentity,
      existingZoneRuntime: zoneId => this.zoneRuntimes.get(zoneId),
      defaultRegistry: this.peerRegistry,
    })

    // Initialize or add zone membership without wiping other joined zones.
    const effectiveGroups = input.groups ?? (invite.defaultGroups.length > 0 ? invite.defaultGroups : undefined)
    const identity = await this.identityStore.init({
      meshId: invite.meshId,
      ...(effectiveZoneId ? { zoneId: effectiveZoneId } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(effectiveGroups ? { groups: effectiveGroups } : {}),
    })
    this.bindLoadedIdentity(identity)
    const rt = effectiveZoneId ? this.zoneRuntimes.get(effectiveZoneId) : undefined
    const zoneAuth = rt?.auth ?? this.auth!
    const zoneRegistry = rt?.registry ?? this.peerRegistry
    const zoneGossip = rt?.gossip ?? this.gossip
    if (shouldResetRegistry) {
      await zoneRegistry.resetForMesh(invite.meshId)
    } else {
      await zoneRegistry.open(invite.meshId)
    }

    const verifiedInvite = zoneAuth.verifyInvite(invite, { requireLocalMeshMatch: false })
    if (!verifiedInvite.ok) {
      throw new Error(`Invalid Mesh invite: ${verifiedInvite.reason}`)
    }

    const joinerPolicy: MeshPeerLinkPolicy | undefined = input.linkPolicy
      ?? (invite.linkPolicy
        ? {
          ...invite.linkPolicy,
          controlDirection: invertMeshControlDirection(invite.linkPolicy.controlDirection),
        }
        : undefined)

    const joinerDescriptor = await this.getSelfDescriptor(input.selfEndpointOverride, effectiveZoneId)
    const proofOfPossession = zoneAuth.signJoinProofOfPossession(invite)
    const joinReq: MeshPairJoinRequest = {
      schemaVersion: MESH_SCHEMA_VERSION,
      invite,
      joiner: joinerDescriptor,
      proofOfPossession,
      ...(effectiveZoneId ? { zoneId: effectiveZoneId } : {}),
      ...(joinerPolicy ? { linkPolicy: joinerPolicy } : {}),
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
    const allowRelayFromInviter = joinerPolicy
      ? canMeshEdgeRelayMembership(
        effectiveZoneId ?? joinerPolicy.zoneId,
        joinerPolicy,
        effectiveZoneId ?? joinerPolicy.zoneId,
      )
      : true

    for (const peer of res.data.peers) {
      if (peer.nodeId === identity.nodeId) continue
      const isInviter = peer.nodeId === invite.inviterNodeId
      if (!isInviter && !allowRelayFromInviter) continue
      const effectivePeer = isInviter ? mergeInviterReachableEndpoints(peer, invite.inviterEndpoints) : peer
      await zoneRegistry.upsertPeer(effectivePeer, {
        nowMs,
        ...(peer.nodeId === res.data.membershipPatch.node.nodeId ? { membershipPatch: res.data.membershipPatch } : {}),
        ...(isInviter && joinerPolicy ? { linkPolicy: joinerPolicy } : {}),
        selfNodeId: identity.nodeId,
        resetHeartbeat: isInviter,
      })
    }
    if (allowRelayFromInviter) {
      for (const revocation of res.data.revocations) {
        if (
          zoneAuth.verifyRevocationRecord(revocation, {
            ...(effectiveZoneId ? { expectedZoneId: effectiveZoneId } : {}),
          })
        ) {
          await zoneRegistry.recordRevocation(revocation)
        }
      }
    }

    await this.syncFleetProviders()
    if (this.started && !this.closed) {
      zoneGossip.start()
      void zoneGossip.tick().catch(() => undefined)
    }
    return res.data
  }

  async revokePeer(input: {
    readonly nodeId: string
    readonly reason: string
    readonly signerPrincipalId?: string
    readonly zoneId?: MeshZoneId
  }): Promise<PeerRevocationRecord> {
    const self = await this.getSelfDescriptor(undefined, input.zoneId)
    if (input.nodeId === self.nodeId) {
      throw new Error('Cannot self-revoke local nodeId')
    }

    let targetRt: MeshZoneRuntime | undefined
    if (input.zoneId) {
      targetRt = this.zoneRuntimes.get(input.zoneId)
      if (!targetRt) throw new Error(`Node is not joined to zone "${input.zoneId}"`)
    } else {
      for (const rt of this.zoneRuntimes.values()) {
        if (await rt.registry.getPeer(input.nodeId) || await rt.registry.getRevocation(input.nodeId)) {
          targetRt = rt
          break
        }
      }
    }

    const zoneAuth = targetRt?.auth ?? this.auth
    const zoneRegistry = targetRt?.registry ?? this.peerRegistry
    const zoneGossip = targetRt?.gossip ?? this.gossip
    const effectiveZoneId = targetRt && !targetRt.isLegacyDefault ? targetRt.zoneId : undefined
    if (!zoneAuth) throw new Error('Mesh identity is not initialized')

    const existingRevocation = await zoneRegistry.getRevocation(input.nodeId)
    if (existingRevocation) return existingRevocation

    const peerEntry = await zoneRegistry.getPeer(input.nodeId)
    if (!peerEntry) {
      throw new Error(`Unknown peer nodeId "${input.nodeId}"`)
    }

    const revocation = zoneAuth.signRevocationRecord({
      revokedNodeId: input.nodeId,
      revokedPublicKey: peerEntry.descriptor.publicKey,
      reason: input.reason,
      ...(input.signerPrincipalId ? { signerPrincipalId: input.signerPrincipalId } : {}),
      ...(effectiveZoneId ? { zoneId: effectiveZoneId } : {}),
    })

    await zoneRegistry.recordRevocation(revocation)
    this.terminatePeerTransports(input.nodeId)
    await this.syncFleetProviders()
    await zoneGossip.broadcastImmediate({ extraRevocations: [revocation] })
    return revocation
  }

  async handleIncomingHeartbeat(
    senderNodeId: string,
    body: MeshHeartbeatRequest,
    zoneId?: MeshZoneId,
  ): Promise<MeshHeartbeatResponse> {
    const rt = zoneId ? this.zoneRuntimes.get(zoneId) : undefined
    if (zoneId && !rt) {
      throw new Error(`Unknown zone "${zoneId}"`)
    }
    const targetGossip = rt?.gossip ?? this.gossip
    return await targetGossip.handleIncomingHeartbeat(senderNodeId, body)
  }

  async triggerHeartbeatTick(zoneId?: MeshZoneId): Promise<void> {
    if (zoneId) {
      await this.zoneRuntimes.get(zoneId)?.gossip.tick()
      return
    }
    await Promise.all([...this.zoneRuntimes.values()].map(rt => rt.gossip.tick()))
  }

  /**
   * Dispatch a task/control RPC to `targetNodeId` via delegated intermediate manager `viaNodeId`
   * within a single `zoneId`, carrying this node's original signed `MeshPrincipalAssertion`.
   */
  async invokeDelegatedTask<T = unknown>(input: {
    readonly viaNodeId: string
    readonly targetNodeId: string
    readonly zoneId: MeshZoneId
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly body?: Record<string, unknown>
    readonly principal?: ManagerPrincipal
    readonly timeoutMs?: number
  }): Promise<MeshHttpResponse<T>> {
    const rt = this.zoneRuntimes.get(input.zoneId)
    if (!rt) {
      return {
        ok: false,
        status: 403,
        errorCode: 'FORBIDDEN',
        errorMessage: `Node is not joined to zone ${input.zoneId}`,
      }
    }
    const viaEntry = rt.registry.getPeerSync(input.viaNodeId)
    if (!viaEntry || viaEntry.descriptor.health === 'offline') {
      return {
        ok: false,
        status: 503,
        errorCode: 'PEER_UNREACHABLE',
        errorMessage: `Delegated relay peer ${input.viaNodeId} is unavailable in ${input.zoneId}`,
      }
    }
    const isWrite = input.pathAndQuery.startsWith('/mesh/v1/tasks/create')
      || input.pathAndQuery.startsWith('/mesh/v1/tasks/turn')
    if (viaEntry.linkPolicy) {
      const action = isWrite ? 'outbound.manage' : 'outbound.observe'
      if (!canMeshEdgeControl(viaEntry.linkPolicy.controlDirection, action)) {
        return {
          ok: false,
          status: 403,
          errorCode: 'FORBIDDEN',
          errorMessage: `Edge link policy (${viaEntry.linkPolicy.controlDirection}) disallows ${action}`,
        }
      }
    }
    const principal: ManagerPrincipal = input.principal ?? {
      kind: 'owner',
      accountId: 'local-owner',
      role: 'admin',
      displayName: 'Mesh Owner',
    }
    const assertion = rt.auth.signPrincipalAssertion(principal, { zoneId: input.zoneId })
    const body = input.method === 'POST'
      ? {
        schemaVersion: MESH_SCHEMA_VERSION,
        ...(input.body ?? {}),
        assertion,
        zoneId: input.zoneId,
        targetNodeId: input.targetNodeId,
      }
      : undefined
    const pathAndQuery = input.method === 'GET'
      ? `${input.pathAndQuery}${input.pathAndQuery.includes('?') ? '&' : '?'}zoneId=${
        encodeURIComponent(input.zoneId)
      }&targetNodeId=${encodeURIComponent(input.targetNodeId)}`
      : input.pathAndQuery
    return await this.httpClient.requestPeerJson<T>({
      peer: viaEntry.descriptor,
      method: input.method,
      pathAndQuery,
      ...(body ? { body } : {}),
      principalAssertion: assertion,
      authOverride: rt.auth,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
  }

  trackInboundSseResponse(peerNodeId: string, response: ServerResponse): () => void {
    return this.inboundSse.track(peerNodeId, response)
  }

  private terminatePeerTransports(nodeId: string): void {
    this.httpClient.dropPeerConnections(nodeId)
    this.inboundSse.terminatePeer(nodeId)
  }

  /** Return all currently active `MeshPeerProviderConnection` instances across online peers. */
  listActivePeerConnections(): readonly MeshPeerProviderConnection[] {
    return this.fleetCoordinator.listActivePeerConnections()
  }

  /** Return cached session summaries across all paired peers (including dimmed offline peers). */
  listCachedRemoteSessions(): readonly {
    readonly peer: MeshNodeDescriptor
    readonly offline: boolean
    readonly sessions: ReturnType<MeshPeerProviderConnection['cachedSessionSummaries']['slice']>
  }[] {
    return this.fleetCoordinator.listCachedRemoteSessions()
  }

  /** Synchronize paired Mesh peers' providers into `ProviderFleet` cleanly across all joined zones. */
  async syncFleetProviders(explicitFleet?: ProviderFleet): Promise<void> {
    await this.fleetCoordinator.syncFleetProviders(explicitFleet)
  }

  async queryPeerWorkspaceGitMeta(input: MeshPeerWorkspaceGitMetaQuery) {
    return await queryMeshPeerWorkspaceGitMeta(this, input)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.gossip.stop()
    for (const rt of this.zoneRuntimes.values()) {
      rt.gossip.stop()
    }
    this.httpClient.close()
    this.inboundSse.terminateAll()
    await this.fleetCoordinator.close()
  }
}
