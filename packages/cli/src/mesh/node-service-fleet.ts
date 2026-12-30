import type { ServerResponse } from 'node:http'
import type { ManagerAccountStore } from '../cli/manager-account-store.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { ProviderFleet } from '../providers/fleet.js'
import type { ProviderFleetPublication } from '../providers/fleet-publication.js'
import {
  MeshPeerProviderConnection,
  type MeshRemoteProviderCatalogEntry,
  type MeshTasksModelsWireResponse,
} from '../providers/mesh-peer-provider.js'
import { MeshPeerReadCache } from '../providers/mesh-peer-read-cache.js'
import type { CordisXModelDescriptor } from '../contracts.js'
import { decodeMeshInviteToken, type MeshAuth, type MeshAuthVerifyRequestResult } from './auth.js'
import {
  type MeshCapabilityHandler,
  MeshCapabilityManager,
  type MeshDeviceEndpointRegistration,
} from './capabilities.js'
import { createMobileAdbCapabilityAdapter, type MobileAdbAdapterOptions } from './adb-capability-adapter.js'
import { createDesktopCuaCapabilityAdapter, type DesktopCuaAdapterOptions } from './cua-capability-adapter.js'
import { MeshGossipEngine, type MeshGossipEngineOptions } from './gossip-engine.js'
import type { FetchLike, MeshPeerHttpClient, MeshPeerHttpClientOptions } from './http-client.js'
import { MeshNetworkChangeMonitor, type NetworkInterfacesReader } from './network-monitor.js'
import type { MeshLocalChannelBridge } from './channel-proxy-types.js'
import type { MeshLocalTaskBridge } from './http-routes.js'
import { inferLocalProviderRuntimeId } from './http-routes-support.js'
import { detectLocalMeshCapabilities, type LoadedMeshIdentity, resolveDefaultCordisxVersion } from './identity-store.js'
import type { MeshModelProxyUpstreamAuthResolver } from './model-proxy.js'
import { effectivePeerDescriptor, MeshPeerRegistry } from './peer-registry.js'
import {
  isValidMeshPeerLinkPolicy,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  MESH_SCHEMA_VERSION,
  type MeshEndpoint,
  type MeshInstalledRuntime,
  type MeshInvitePayload,
  type MeshNodeCapabilities,
  type MeshNodeDescriptor,
  type MeshNodeHealth,
  type MeshPeerLinkPolicy,
  type MeshRuntimeId,
  type MeshStatusResponse,
  type MeshZoneId,
  type MeshZoneSummary,
  parseMeshProviderId,
} from './protocol-v1.js'

export class MeshSessionZoneIndex {
  private readonly bySession = new Map<string, readonly string[]>()

  set(remoteSessionId: string, zones: readonly string[]): void {
    const cleaned = [...new Set(zones.map(z => z.trim()).filter(Boolean))]
    if (cleaned.length === 0) this.bySession.delete(remoteSessionId)
    else this.bySession.set(remoteSessionId, cleaned)
  }

  get(remoteSessionId: string): readonly string[] {
    return this.bySession.get(remoteSessionId) ?? []
  }

  resolve(
    session: {
      readonly providerId?: string
      readonly remoteSessionId?: string
      readonly cwd?: string
      readonly title?: string
      readonly groupName?: string
    },
    resolver?: MeshNodeServiceOptions['resolveSessionZones'],
    defaultSingleZoneId?: MeshZoneId,
  ): readonly string[] {
    const out = new Set<string>(session.remoteSessionId ? (this.bySession.get(session.remoteSessionId) ?? []) : [])
    if (resolver) {
      for (const tag of resolver(session)) {
        if (tag.trim()) out.add(tag.trim())
      }
    }
    if (session.groupName?.startsWith('zone:') && isValidMeshZoneId(session.groupName)) out.add(session.groupName)
    if (out.size === 0 && defaultSingleZoneId && isValidMeshZoneId(defaultSingleZoneId)) {
      out.add(defaultSingleZoneId)
    }
    return [...out]
  }
}

export interface MeshNodeServiceOptions {
  readonly homeDir: string
  readonly cordisxVersion?: string
  readonly capabilities?: MeshNodeCapabilities
  readonly getInstalledRuntimes?: () => readonly MeshInstalledRuntime[] | Promise<readonly MeshInstalledRuntime[]>
  readonly peerDiscoveryBaseBackoffMs?: number
  readonly peerDiscoveryMaxBackoffMs?: number
  readonly getEndpoints?: () => readonly MeshEndpoint[]
  readonly getActiveSessionCount?: () => number
  readonly getHealth?: () => MeshNodeHealth
  readonly getLocalTaskBridge?: () => MeshLocalTaskBridge | undefined
  readonly getLocalChannelBridge?: () => MeshLocalChannelBridge | undefined
  readonly getFleet?: () => ProviderFleet | undefined
  readonly getRealtimeHub?: () => SessionRealtimeHub | undefined
  readonly resolveSessionZones?: (session: {
    readonly providerId?: string
    readonly remoteSessionId?: string
    readonly cwd?: string
    readonly title?: string
    readonly groupName?: string
  }) => readonly string[]
  readonly accountStore?: ManagerAccountStore
  readonly heartbeatIntervalMs?: number
  readonly maxMissedHeartbeats?: number
  readonly requestTimeoutMs?: number
  readonly now?: () => number
  readonly fetch?: FetchLike
  readonly autoInitIfPresent?: boolean
  readonly disableNetworkMonitor?: boolean
  readonly networkMonitorIntervalMs?: number
  readonly getNetworkInterfaces?: NetworkInterfacesReader
  readonly endpointStaggerMs?: number
  readonly priorityUpgradeIntervalMs?: number
  readonly preferredEndpointTtlMs?: number
  readonly resolveUpstreamAuth?: MeshModelProxyUpstreamAuthResolver
  readonly cuaAdapterOptions?: DesktopCuaAdapterOptions
  readonly disableBuiltinCuaAdapter?: boolean
  readonly adbAdapterOptions?: MobileAdbAdapterOptions
  readonly disableBuiltinAdbAdapter?: boolean
  readonly includeGlobalCapabilities?: boolean
  readonly capabilityHandlers?: readonly MeshCapabilityHandler[]
  readonly deviceEndpoints?: readonly MeshDeviceEndpointRegistration[]
}

export function buildMeshHttpClientOptions(options: MeshNodeServiceOptions): MeshPeerHttpClientOptions {
  return {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.endpointStaggerMs !== undefined ? { staggerMs: options.endpointStaggerMs } : {}),
    ...(options.priorityUpgradeIntervalMs !== undefined
      ? { priorityUpgradeIntervalMs: options.priorityUpgradeIntervalMs }
      : {}),
    ...(options.preferredEndpointTtlMs !== undefined ? { preferredEndpointTtlMs: options.preferredEndpointTtlMs } : {}),
  }
}

export function createMeshNetworkMonitor(
  options: MeshNodeServiceOptions,
  onNetworkChanged: () => void,
): MeshNetworkChangeMonitor {
  return new MeshNetworkChangeMonitor({
    ...(options.networkMonitorIntervalMs !== undefined ? { intervalMs: options.networkMonitorIntervalMs } : {}),
    ...(options.getNetworkInterfaces ? { getNetworkInterfaces: options.getNetworkInterfaces } : {}),
    onNetworkChanged,
  })
}

export async function triggerZoneGossipReprobe(
  zoneRuntimes: Iterable<MeshZoneRuntime>,
): Promise<void> {
  const runtimes = [...zoneRuntimes]
  for (const rt of runtimes) rt.gossip.clearAllBackoffs()
  await Promise.allSettled(runtimes.map(rt => rt.gossip.tick()))
}

export async function collectMeshZoneSummaries(
  loaded: LoadedMeshIdentity,
  zoneRuntimes: ReadonlyMap<MeshZoneId, MeshZoneRuntime>,
): Promise<readonly MeshZoneSummary[]> {
  const summaries: MeshZoneSummary[] = []
  for (const zoneId of loaded.zoneIds) {
    const rt = zoneRuntimes.get(zoneId)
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

export function createZoneGossipEngine(input: {
  readonly options: MeshNodeServiceOptions
  readonly zoneId?: MeshZoneId
  readonly now: () => number
  readonly getSelfDescriptor: () => Promise<MeshNodeDescriptor>
  readonly auth: () => MeshAuth | undefined
  readonly registry: MeshPeerRegistry
  readonly httpClient: MeshPeerHttpClient
  readonly onPeerRevoked: NonNullable<MeshGossipEngineOptions['onPeerRevoked']>
  readonly onTopologyChanged: NonNullable<MeshGossipEngineOptions['onTopologyChanged']>
}): MeshGossipEngine {
  return new MeshGossipEngine({
    ...(input.zoneId ? { zoneId: input.zoneId } : {}),
    ...(input.options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: input.options.heartbeatIntervalMs }
      : {}),
    ...(input.options.maxMissedHeartbeats !== undefined
      ? { maxMissedHeartbeats: input.options.maxMissedHeartbeats }
      : {}),
    ...(input.options.requestTimeoutMs !== undefined ? { requestTimeoutMs: input.options.requestTimeoutMs } : {}),
    now: input.now,
    getSelfDescriptor: input.getSelfDescriptor,
    auth: input.auth,
    registry: input.registry,
    httpClient: input.httpClient,
    onPeerRevoked: input.onPeerRevoked,
    onTopologyChanged: input.onTopologyChanged,
  })
}

export function createNodeCapabilityManager(
  options: MeshNodeServiceOptions,
  runtimeHooks: { readonly getParentNodeId?: () => string | undefined } = {},
): MeshCapabilityManager {
  const initialHandlers = [
    ...(options.disableBuiltinCuaAdapter ? [] : [createDesktopCuaCapabilityAdapter(options.cuaAdapterOptions)]),
    ...(options.capabilityHandlers ?? []),
  ]
  const manager = new MeshCapabilityManager(options.homeDir, {
    ...(options.includeGlobalCapabilities !== undefined
      ? { includeGlobalRegistries: options.includeGlobalCapabilities }
      : {}),
    initialHandlers,
    ...(options.deviceEndpoints ? { initialEndpoints: options.deviceEndpoints } : {}),
  })
  if (!options.disableBuiltinAdbAdapter && !manager.getHandler('mobile-adb')) {
    const adbAdapter = createMobileAdbCapabilityAdapter({
      ...(runtimeHooks.getParentNodeId ? { getParentNodeId: runtimeHooks.getParentNodeId } : {}),
      registerEndpoint: ep => manager.registerDeviceEndpoint(ep),
      unregisterEndpoint: id => manager.unregisterDeviceEndpoint(id),
      ...options.adbAdapterOptions,
    })
    manager.registerHandler(adbAdapter)
  }
  return manager
}

const VALID_MESH_RUNTIMES = new Set<MeshRuntimeId>([
  'codex',
  'claude-code',
  'agy',
  'dsh',
  'aiden',
  'cli-proxy-api',
])

export async function resolveNodeCapabilitiesWithRuntimes(input: {
  readonly baseCapabilities?: MeshNodeCapabilities
  readonly getInstalledRuntimes?: () => readonly MeshInstalledRuntime[] | Promise<readonly MeshInstalledRuntime[]>
  readonly taskBridge?: MeshLocalTaskBridge
  readonly cordisxVersion?: string
  readonly manager: MeshCapabilityManager
}): Promise<MeshNodeCapabilities> {
  const base = input.baseCapabilities ?? detectLocalMeshCapabilities()
  const versionLabel = input.cordisxVersion?.trim() || resolveDefaultCordisxVersion()
  const byRuntime = new Map<MeshRuntimeId, MeshInstalledRuntime>()

  const upsert = (entry: MeshInstalledRuntime) => {
    if (!VALID_MESH_RUNTIMES.has(entry.runtime)) return
    const existing = byRuntime.get(entry.runtime)
    if (!existing || (!existing.available && entry.available)) {
      byRuntime.set(entry.runtime, {
        runtime: entry.runtime,
        version: entry.version?.trim() || versionLabel,
        available: entry.available,
      })
    }
  }

  for (const rt of base.installedRuntimes) upsert(rt)

  if (input.getInstalledRuntimes) {
    try {
      for (const rt of await input.getInstalledRuntimes()) upsert(rt)
    } catch {
      // Optional runtime probe failure must not block self descriptor generation.
    }
  }

  for (const status of input.taskBridge?.providerStatuses?.() ?? []) {
    if (parseMeshProviderId(status.providerId) !== null) continue
    const runtime = inferLocalProviderRuntimeId(status.providerId) as MeshRuntimeId
    if (!VALID_MESH_RUNTIMES.has(runtime)) continue
    upsert({
      runtime,
      version: versionLabel,
      available: status.state === 'ready',
    })
  }

  const mergedBase: MeshNodeCapabilities = {
    ...base,
    installedRuntimes: [...byRuntime.values()].sort((a, b) => a.runtime.localeCompare(b.runtime)),
  }
  return await enrichNodeCapabilitiesWithDevices(mergedBase, input.manager)
}

export async function enrichNodeCapabilitiesWithDevices(
  base: MeshNodeCapabilities,
  manager: MeshCapabilityManager,
): Promise<MeshNodeCapabilities> {
  const advertisedCapabilities = await manager.listAdvertisedCapabilitySummaries()
  const advertisedEndpoints = manager.listAdvertisedDeviceEndpoints()
  return {
    ...base,
    ...(advertisedCapabilities.length > 0 ? { deviceCapabilities: advertisedCapabilities } : {}),
    ...(advertisedEndpoints.length > 0 ? { deviceEndpoints: advertisedEndpoints } : {}),
  }
}

export class MeshInboundSseTracker {
  private readonly byPeer = new Map<string, Set<ServerResponse>>()

  track(peerNodeId: string, response: ServerResponse): () => void {
    let set = this.byPeer.get(peerNodeId)
    if (!set) {
      set = new Set()
      this.byPeer.set(peerNodeId, set)
    }
    set.add(response)
    return () => {
      const current = this.byPeer.get(peerNodeId)
      if (current) {
        current.delete(response)
        if (current.size === 0) this.byPeer.delete(peerNodeId)
      }
    }
  }

  terminatePeer(nodeId: string): void {
    const inbound = this.byPeer.get(nodeId)
    if (!inbound) return
    this.byPeer.delete(nodeId)
    for (const res of inbound) {
      try {
        if (!res.writableEnded) res.end()
        res.destroy()
      } catch {
        // Best-effort socket termination.
      }
    }
  }

  terminateAll(): void {
    for (const nodeId of [...this.byPeer.keys()]) {
      this.terminatePeer(nodeId)
    }
  }
}

export interface MeshZoneRuntime {
  readonly zoneId: MeshZoneId
  readonly meshId: string
  readonly isLegacyDefault: boolean
  readonly registry: MeshPeerRegistry
  readonly auth: MeshAuth
  readonly gossip: MeshGossipEngine
}

export interface VerifiedInboundMeshRequest extends MeshAuthVerifyRequestResult {
  readonly zoneId: MeshZoneId | undefined
  readonly auth: MeshAuth
  readonly registry: MeshPeerRegistry
}

interface PublishedPeerProviders {
  readonly connections: Map<string, MeshPeerProviderConnection>
  readonly peerCache: MeshPeerReadCache
  publication?: ProviderFleetPublication
  suspended: boolean
  observedStateHash: string
  discoveredFromFallback: boolean
}

interface PeerDiscoveryBackoff {
  attempts: number
  nextRetryAtMs: number
  observedStateHash: string
}

export interface MeshFleetCoordinatorHost {
  readonly peerRegistry: MeshPeerRegistry
  readonly httpClient: MeshPeerHttpClient
  readonly getSelfNodeId: () => string | undefined
  readonly getDefaultAuth: () => MeshAuth | undefined
  readonly getZoneRuntimes: () => Iterable<MeshZoneRuntime>
  readonly getFleet: () => ProviderFleet | undefined
  readonly getRealtimeHub: () => SessionRealtimeHub | undefined
  readonly isClosed: () => boolean
  readonly now?: () => number
  readonly discoveryBaseBackoffMs?: number
  readonly discoveryMaxBackoffMs?: number
}

/**
 * Synchronizes paired Mesh peers across all joined zones into `ProviderFleet`
 * as `MeshPeerProviderConnection` instances and tracks cached offline summaries.
 */
export class MeshPeerFleetCoordinator {
  private readonly publishedByPeer = new Map<string, PublishedPeerProviders>()
  private readonly discoveryBackoffs = new Map<string, PeerDiscoveryBackoff>()
  private readonly now: () => number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private fleetSyncQueue: Promise<void> = Promise.resolve()

  constructor(private readonly host: MeshFleetCoordinatorHost) {
    this.now = host.now ?? Date.now
    this.baseBackoffMs = Math.max(50, host.discoveryBaseBackoffMs ?? 5_000)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, host.discoveryMaxBackoffMs ?? 60_000)
  }

  listActivePeerConnections(): readonly MeshPeerProviderConnection[] {
    const out: MeshPeerProviderConnection[] = []
    for (const state of this.publishedByPeer.values()) {
      if (state.suspended) continue
      out.push(...state.connections.values())
    }
    return out
  }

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
      let entry = this.host.peerRegistry.getPeerSync(nodeId)
      if (!entry) {
        for (const rt of this.host.getZoneRuntimes()) {
          entry = rt.registry.getPeerSync(nodeId)
          if (entry) break
        }
      }
      if (!entry) continue
      const peer = effectivePeerDescriptor(entry)
      const sessions = [...pub.connections.values()].flatMap(c => c.cachedSessionSummaries)
      out.push({
        peer,
        offline: peer.health === 'offline' || pub.suspended,
        sessions,
      })
    }
    return out
  }

  private async discoverPeerProviders(
    peer: MeshNodeDescriptor,
    zoneRt?: MeshZoneRuntime,
  ): Promise<{
    readonly providers: readonly MeshRemoteProviderCatalogEntry[]
    readonly models: readonly CordisXModelDescriptor[]
    readonly fromFallback: boolean
  }> {
    const zoneAuth = zoneRt?.auth ?? this.host.getDefaultAuth()
    if (!zoneAuth || peer.health === 'offline') return { providers: [], models: [], fromFallback: false }
    const zoneId = zoneRt && !zoneRt.isLegacyDefault ? zoneRt.zoneId : undefined
    const assertion = zoneAuth.signPrincipalAssertion(
      {
        kind: 'owner',
        accountId: 'local-owner',
        role: 'admin',
        displayName: 'Mesh Sync',
      },
      { ...(zoneId ? { zoneId } : {}) },
    )
    const query = zoneId ? `/mesh/v1/tasks/models?zoneId=${encodeURIComponent(zoneId)}` : '/mesh/v1/tasks/models'
    const res = await this.host.httpClient.requestPeerJson<MeshTasksModelsWireResponse>({
      peer,
      method: 'GET',
      pathAndQuery: query,
      principalAssertion: assertion,
      authOverride: zoneAuth,
      timeoutMs: 10_000,
    })
    if (res.ok && res.data) {
      const models = Array.isArray(res.data.models) ? res.data.models : []
      if (Array.isArray(res.data.providers) && res.data.providers.length > 0) {
        return { providers: res.data.providers, models, fromFallback: false }
      }
      if (models.length > 0) {
        const ids = [...new Set(models.map(m => m.ref.providerId))]
        return {
          providers: ids.map(providerId => ({ providerId, displayName: providerId })),
          models,
          fromFallback: false,
        }
      }
    }
    const advertised = peer.capabilities.installedRuntimes.filter(rt => rt.available)
    if (advertised.length > 0) {
      return {
        providers: advertised.map(rt => ({
          providerId: rt.runtime,
          displayName: rt.runtime,
          runtimeId: rt.runtime,
        })),
        models: [],
        fromFallback: true,
      }
    }
    return { providers: [], models: [], fromFallback: false }
  }

  async syncFleetProviders(explicitFleet?: ProviderFleet): Promise<void> {
    const next = this.fleetSyncQueue.then(async () => {
      if (this.host.isClosed()) return
      const fleet = explicitFleet ?? this.host.getFleet()
      const selfNodeId = this.host.getSelfNodeId()
      if (!fleet || !selfNodeId) return

      const activePeerMap = new Map<string, { readonly peer: MeshNodeDescriptor; readonly rt: MeshZoneRuntime }>()
      for (const rt of this.host.getZoneRuntimes()) {
        const zoneEntries = await rt.registry.listPeerEntries({ excludeNodeId: selfNodeId })
        for (const entry of zoneEntries) {
          const peer = effectivePeerDescriptor(entry)
          if (!activePeerMap.has(peer.nodeId)) {
            activePeerMap.set(peer.nodeId, { peer, rt })
          }
        }
      }

      const hub = this.host.getRealtimeHub()
      for (const [nodeId, pub] of [...this.publishedByPeer]) {
        const active = activePeerMap.get(nodeId)
        if (!active || active.rt.registry.isRevokedSync(nodeId)) {
          this.publishedByPeer.delete(nodeId)
          this.discoveryBackoffs.delete(nodeId)
          pub.peerCache.clear()
          const firstProviderId = pub.connections.values().next().value?.providerId
          for (const conn of pub.connections.values()) {
            await pub.publication?.disposeProvider(conn.providerId).catch(() => false)
            await conn.close().catch(() => undefined)
          }
          await pub.publication?.dispose().catch(() => undefined)
          if (firstProviderId) {
            hub?.notifyCatalogChanged({ providerId: firstProviderId, sessionId: nodeId, reason: 'deleted' })
          }
        }
      }

      const activeFleetProviderIds = new Set(
        fleet.providerStatuses().filter(s => s.state === 'ready').map(s => s.providerId),
      )
      const nowMs = this.now()
      const scheduleBackoff = (nodeId: string, observedStateHash: string) => {
        const backoff = this.discoveryBackoffs.get(nodeId)
        const attempts = (backoff && backoff.observedStateHash === observedStateHash ? backoff.attempts : 0) + 1
        const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.min(attempts - 1, 5)))
        this.discoveryBackoffs.set(nodeId, {
          attempts,
          nextRetryAtMs: nowMs + delay,
          observedStateHash,
        })
      }

      const toDiscover: {
        readonly peer: MeshNodeDescriptor
        readonly rt: MeshZoneRuntime
        readonly existing: PublishedPeerProviders | undefined
        readonly hasActiveConnections: boolean
      }[] = []

      for (const { peer, rt } of activePeerMap.values()) {
        const existing = this.publishedByPeer.get(peer.nodeId)
        if (peer.health === 'offline') {
          this.discoveryBackoffs.delete(peer.nodeId)
          if (existing && !existing.suspended) {
            existing.suspended = true
            existing.peerCache.clear()
            let firstProviderId: string | undefined
            for (const conn of existing.connections.values()) {
              firstProviderId ??= conn.providerId
              conn.updatePeerState(peer)
              await existing.publication?.suspendProvider(conn.providerId).catch(() => false)
            }
            if (firstProviderId) {
              hub?.notifyCatalogChanged({ providerId: firstProviderId, sessionId: peer.nodeId, reason: 'status' })
            }
          }
          continue
        }

        const stillRegisteredInFleet = Boolean(
          existing
            && !existing.suspended
            && existing.connections.size > 0
            && [...existing.connections.values()].every(c => activeFleetProviderIds.has(c.providerId)),
        )
        const hasActiveConnections = stillRegisteredInFleet
        if (hasActiveConnections && existing) {
          for (const conn of existing.connections.values()) {
            conn.updatePeerState(peer)
          }
          if (!existing.discoveredFromFallback && existing.observedStateHash === peer.observedStateHash) {
            continue
          }
        }

        const backoff = this.discoveryBackoffs.get(peer.nodeId)
        if (
          backoff
          && backoff.observedStateHash === peer.observedStateHash
          && nowMs < backoff.nextRetryAtMs
        ) {
          continue
        }

        toDiscover.push({ peer, rt, existing, hasActiveConnections })
      }

      const discoveredResults = await Promise.all(
        toDiscover.map(async item => ({
          ...item,
          discovered: await this.discoverPeerProviders(item.peer, item.rt),
        })),
      )

      for (const { peer, rt, existing, hasActiveConnections, discovered } of discoveredResults) {
        const { providers: remoteProviders, models: discoveredModels, fromFallback } = discovered
        if (remoteProviders.length === 0) {
          scheduleBackoff(peer.nodeId, peer.observedStateHash)
          continue
        }

        const uniqueRemoteProviders: MeshRemoteProviderCatalogEntry[] = []
        const seenRemoteProviderIds = new Set<string>()
        for (const remote of remoteProviders) {
          if (seenRemoteProviderIds.has(remote.providerId)) continue
          seenRemoteProviderIds.add(remote.providerId)
          uniqueRemoteProviders.push(remote)
        }

        if (fromFallback) {
          scheduleBackoff(peer.nodeId, peer.observedStateHash)
          if (hasActiveConnections && existing && existing.discoveredFromFallback) {
            existing.observedStateHash = peer.observedStateHash
            continue
          }
        } else {
          this.discoveryBackoffs.delete(peer.nodeId)
        }

        const zoneId = rt.isLegacyDefault ? undefined : rt.zoneId
        if (hasActiveConnections && existing) {
          const currentIds = [...existing.connections.keys()].sort()
          const nextIds = uniqueRemoteProviders.map(p => p.providerId).sort()
          if (
            currentIds.length === nextIds.length
            && currentIds.every((id, index) => id === nextIds[index])
          ) {
            existing.observedStateHash = peer.observedStateHash
            existing.discoveredFromFallback = fromFallback
            if (discoveredModels.length > 0) existing.peerCache.seedModels(zoneId ?? rt.auth.zoneId, discoveredModels)
            continue
          }
        }

        if (existing?.publication) {
          existing.peerCache.clear()
          await existing.publication.dispose().catch(() => undefined)
          for (const conn of existing.connections.values()) {
            await conn.close().catch(() => undefined)
          }
        }

        const peerCache = new MeshPeerReadCache({ now: this.now })
        if (discoveredModels.length > 0) peerCache.seedModels(zoneId ?? rt.auth.zoneId, discoveredModels)
        const connections = new Map<string, MeshPeerProviderConnection>()
        const entries: { readonly connection: MeshPeerProviderConnection; readonly displayName: string }[] = []
        for (const remote of uniqueRemoteProviders) {
          const conn = new MeshPeerProviderConnection({
            peer,
            remoteProviderId: remote.providerId,
            remoteDisplayName: remote.displayName,
            ...(remote.runtimeId ? { runtimeId: remote.runtimeId } : {}),
            ...(remote.serviceId ? { serviceId: remote.serviceId } : {}),
            ...(remote.serviceLabel ? { serviceLabel: remote.serviceLabel } : {}),
            ...(zoneId ? { zoneId } : {}),
            peerCache,
            getPeerDescriptor: () => {
              const current = rt.registry.getPeerSync(peer.nodeId)
              return current ? effectivePeerDescriptor(current) : undefined
            },
            getLinkPolicy: () => rt.registry.getLinkPolicySync(peer.nodeId),
            getAuth: () => rt.auth,
            httpClient: this.host.httpClient,
            ...(hub ? { realtimeHub: hub } : {}),
          })
          connections.set(remote.providerId, conn)
          entries.push({ connection: conn, displayName: conn.displayName })
        }

        const firstProviderId = entries[0]?.connection.providerId
        if (firstProviderId && hub) {
          peerCache.setOnSessionsUpdated(() => {
            hub.notifyCatalogChanged({ providerId: firstProviderId, sessionId: peer.nodeId, reason: 'updated' })
          })
        }

        try {
          const publication = await fleet.publishConnections(entries)
          this.publishedByPeer.set(peer.nodeId, {
            connections,
            peerCache,
            publication,
            suspended: false,
            observedStateHash: peer.observedStateHash,
            discoveredFromFallback: fromFallback,
          })
          if (firstProviderId) {
            hub?.notifyCatalogChanged({ providerId: firstProviderId, sessionId: peer.nodeId, reason: 'updated' })
          }
        } catch {
          peerCache.clear()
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
    this.discoveryBackoffs.clear()
    for (const [, pub] of this.publishedByPeer) {
      pub.peerCache.clear()
      await pub.publication?.dispose().catch(() => undefined)
      for (const conn of pub.connections.values()) {
        await conn.close().catch(() => undefined)
      }
    }
    this.publishedByPeer.clear()
  }
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0'
  } catch {
    return false
  }
}

/**
 * Decode and validate invite token, requested zoneId, and optional linkPolicy,
 * then guard `joinWithInviteToken` against silently wiping existing paired peers
 * when joining a DIFFERENT `meshId` into an already-occupied zone.
 */
export async function prepareSafeZoneMeshJoin(input: {
  readonly token: string
  readonly zoneId?: MeshZoneId
  readonly linkPolicy?: MeshPeerLinkPolicy
  readonly allowMeshReset?: boolean
  readonly homeDir: string
  readonly existingIdentity: LoadedMeshIdentity | undefined
  readonly existingZoneRuntime: (zoneId: MeshZoneId) => MeshZoneRuntime | undefined
  readonly defaultRegistry: MeshPeerRegistry
}): Promise<{
  readonly invite: MeshInvitePayload
  readonly effectiveZoneId: MeshZoneId | undefined
  readonly shouldResetRegistry: boolean
}> {
  const invite = decodeMeshInviteToken(input.token)
  if (!invite) throw new Error('Malformed Mesh invite token')
  const effectiveZoneId = input.zoneId ?? invite.zoneId
  if (effectiveZoneId !== undefined && !isValidMeshZoneId(effectiveZoneId)) {
    throw new Error(`Invalid zoneId "${String(effectiveZoneId)}"`)
  }
  if (input.zoneId !== undefined && invite.zoneId !== undefined && input.zoneId !== invite.zoneId) {
    throw new Error(`Invite zone "${invite.zoneId}" does not match requested zone "${input.zoneId}"`)
  }
  if (input.linkPolicy !== undefined) {
    if (!isValidMeshPeerLinkPolicy(input.linkPolicy)) throw new Error('Invalid MeshPeerLinkPolicy')
    if (effectiveZoneId !== undefined && input.linkPolicy.zoneId !== effectiveZoneId) {
      throw new Error('Join linkPolicy.zoneId does not match zoneId')
    }
  }

  const targetZone = effectiveZoneId ?? MESH_DEFAULT_ZONE_ID
  const existingIdentityMeshId = input.existingIdentity?.zones[targetZone]?.meshId
    ?? (targetZone === MESH_DEFAULT_ZONE_ID ? input.existingIdentity?.meshId : undefined)
  const registryToInspect = input.existingZoneRuntime(targetZone)?.registry
    ?? (targetZone === MESH_DEFAULT_ZONE_ID
      ? input.defaultRegistry
      : new MeshPeerRegistry(input.homeDir, { zoneId: targetZone }))
  const existingPeers = await registryToInspect.listPeers(
    input.existingIdentity ? { excludeNodeId: input.existingIdentity.nodeId } : {},
  )
  const existingMeshId = registryToInspect.getMeshIdSync() ?? existingIdentityMeshId
  if (
    existingPeers.length > 0
    && existingMeshId
    && existingMeshId !== invite.meshId
    && !input.allowMeshReset
  ) {
    throw new Error(
      `Cannot join mesh "${invite.meshId}" in zone "${targetZone}": this zone already has ${existingPeers.length} paired peer(s) in mesh "${existingMeshId}". Use a separate isolation zone (e.g. zone:<name>) to connect an independent CordisX cluster without disconnecting existing peers.`,
    )
  }
  return {
    invite,
    effectiveZoneId,
    shouldResetRegistry: Boolean(existingMeshId !== invite.meshId),
  }
}

/**
 * Merge reachable HTTP/HTTPS invite endpoints into the inviter's peer descriptor
 * so subsequent Mesh RPCs/heartbeats reach the remote host even when its own
 * self-descriptor advertised a loopback (`127.0.0.1`) or empty endpoint list.
 */
export function mergeInviterReachableEndpoints(
  peer: MeshNodeDescriptor,
  inviterEndpoints: readonly MeshEndpoint[],
): MeshNodeDescriptor {
  const httpInviteEndpoints = inviterEndpoints.filter(
    ep => ep.url.startsWith('http://') || ep.url.startsWith('https://'),
  )
  if (httpInviteEndpoints.length === 0) return peer

  const merged: MeshEndpoint[] = []
  const seen = new Set<string>()
  const pushUnique = (ep: MeshEndpoint, priorityOverride?: number) => {
    const normalized = ep.url.replace(/\/+$/u, '')
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    merged.push({
      transport: ep.transport,
      url: normalized,
      priority: priorityOverride ?? ep.priority,
    })
  }

  for (const ep of httpInviteEndpoints) {
    if (!isLoopbackHttpUrl(ep.url)) pushUnique(ep, Math.min(ep.priority, 5))
  }
  for (const ep of peer.endpoints) {
    pushUnique(ep)
  }
  for (const ep of httpInviteEndpoints) {
    pushUnique(ep)
  }

  return merged.length === peer.endpoints.length
      && merged.every((ep, idx) => ep.url === peer.endpoints[idx]?.url.replace(/\/+$/u, ''))
    ? peer
    : { ...peer, endpoints: merged }
}

export async function buildMeshStatusResponse(input: {
  readonly self: MeshNodeDescriptor
  readonly zones: readonly MeshZoneSummary[]
  readonly zoneId?: MeshZoneId
  readonly zoneRuntimes: ReadonlyMap<MeshZoneId, MeshZoneRuntime>
}): Promise<MeshStatusResponse> {
  const { self, zones, zoneId, zoneRuntimes } = input
  if (zoneId) {
    const rt = zoneRuntimes.get(zoneId)
    if (!rt) {
      throw new Error(`Node is not joined to zone "${zoneId}"`)
    }
    const [peerEntries, revocations, peerLinkPolicies, peerEndpointOverrides] = await Promise.all([
      rt.registry.listPeerEntries({ excludeNodeId: self.nodeId }),
      rt.registry.listRevocations(),
      rt.registry.listPeerLinkPolicies(),
      rt.registry.listPeerEndpointOverrides(),
    ])
    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      meshId: rt.meshId,
      self,
      peers: peerEntries.map(effectivePeerDescriptor),
      revokedNodeIds: revocations.map(r => r.revokedNodeId),
      versionVector: {},
      zoneId,
      zones,
      peerLinkPolicies,
      ...(Object.keys(peerEndpointOverrides).length > 0 ? { peerEndpointOverrides } : {}),
    }
  }

  const peerMap = new Map<string, MeshNodeDescriptor>()
  const revokedSet = new Set<string>()
  const linkPolicies: Record<string, MeshPeerLinkPolicy> = {}
  const endpointOverrides: Record<string, readonly MeshEndpoint[]> = {}

  for (const rt of zoneRuntimes.values()) {
    const [zonePeerEntries, zoneRevocations, zonePolicies, zoneOverrides] = await Promise.all([
      rt.registry.listPeerEntries({ excludeNodeId: self.nodeId }),
      rt.registry.listRevocations(),
      rt.registry.listPeerLinkPolicies(),
      rt.registry.listPeerEndpointOverrides(),
    ])
    for (const entry of zonePeerEntries) {
      peerMap.set(entry.descriptor.nodeId, effectivePeerDescriptor(entry))
    }
    for (const rev of zoneRevocations) {
      revokedSet.add(rev.revokedNodeId)
    }
    for (const [nodeId, policy] of Object.entries(zonePolicies)) {
      linkPolicies[nodeId] = policy
    }
    for (const [nodeId, overrides] of Object.entries(zoneOverrides)) {
      endpointOverrides[nodeId] = overrides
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
    ...(Object.keys(endpointOverrides).length > 0 ? { peerEndpointOverrides: endpointOverrides } : {}),
  }
}

export async function resolveZonePeerLinkPolicy(
  zoneRuntimes: ReadonlyMap<MeshZoneId, MeshZoneRuntime>,
  nodeId: string,
  zoneId?: MeshZoneId,
): Promise<MeshPeerLinkPolicy | undefined> {
  if (zoneId) return await zoneRuntimes.get(zoneId)?.registry.getLinkPolicy(nodeId)
  for (const rt of zoneRuntimes.values()) {
    const policy = await rt.registry.getLinkPolicy(nodeId)
    if (policy) return policy
  }
  return undefined
}

export async function resolveZonePeerEndpointOverrides(
  zoneRuntimes: ReadonlyMap<MeshZoneId, MeshZoneRuntime>,
  nodeId: string,
  zoneId?: MeshZoneId,
): Promise<readonly MeshEndpoint[] | undefined> {
  if (zoneId) return await zoneRuntimes.get(zoneId)?.registry.getEndpointOverrides(nodeId)
  for (const rt of zoneRuntimes.values()) {
    const overrides = await rt.registry.getEndpointOverrides(nodeId)
    if (overrides) return overrides
  }
  return undefined
}

export async function resolveZoneRuntimeForEndpointUpdate(
  zoneRuntimes: ReadonlyMap<MeshZoneId, MeshZoneRuntime>,
  nodeId: string,
  zoneId?: MeshZoneId,
): Promise<MeshZoneRuntime | undefined> {
  if (zoneId) {
    const targetRt = zoneRuntimes.get(zoneId)
    if (!targetRt) throw new Error(`Node is not joined to zone "${zoneId}"`)
    return targetRt
  }
  for (const rt of zoneRuntimes.values()) {
    if (await rt.registry.getPeer(nodeId)) return rt
  }
  return undefined
}
