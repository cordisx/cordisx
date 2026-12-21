import type { KeyObject } from 'node:crypto'
import { signDesiredStateManifest } from './desired-state-engine.js'
import { MeshDesiredStateStore, MeshLocalOverridesStore } from './desired-state-store.js'
import {
  MESH_DESIRED_STATE_CONTRACT,
  type MeshDesiredStateApplyResult,
  type MeshDesiredStateCoreSlice,
  type MeshDesiredStateLayerSlice,
  type MeshDesiredStatePlan,
  type MeshDesiredStatePluginTarget,
  type MeshDesiredStatePublishResult,
  type MeshDesiredStateRuntimeTarget,
  type MeshDesiredStateSignerRole,
  type MeshDesiredStateZoneStatus,
  type MeshEffectiveDesiredState,
  type MeshNodeLocalOverrides,
  type MeshSignedDesiredStateManifest,
} from './desired-state-types.js'
import type { FetchLike, MeshPeerHttpClient, MeshRawHttpResponse } from './http-client.js'
import {
  buildLocalExportViews,
  type MeshModelProxyCatalogResponse,
  type MeshModelProxyExportPolicy,
  MeshModelProxyService,
  type MeshModelProxyUpstreamAuthResolver,
  type MeshSharedModelServiceDescriptor,
} from './model-proxy.js'
import type { MeshZoneRuntime } from './node-service-fleet.js'
import { effectivePeerDescriptor } from './peer-registry.js'
import {
  canMeshEdgeControl,
  isValidMeshZoneId,
  MESH_DEFAULT_ZONE_ID,
  type MeshHttpMethod,
  type MeshNodeDescriptor,
  type MeshZoneId,
} from './protocol-v1.js'

export interface MeshPhase2CoordinatorHost {
  readonly homeDir: string
  readonly httpClient: MeshPeerHttpClient
  readonly now: () => number
  readonly getSelfDescriptor: (endpointOverride?: string, zoneId?: MeshZoneId) => Promise<MeshNodeDescriptor>
  readonly getSigningKey: () => KeyObject | undefined
  readonly getZoneRuntime: (zoneId: MeshZoneId) => MeshZoneRuntime | undefined
  readonly listZoneRuntimes: () => readonly MeshZoneRuntime[]
  readonly ensureInitialized: (zoneId?: MeshZoneId) => Promise<void>
  readonly fetch?: FetchLike
  readonly resolveUpstreamAuth?: MeshModelProxyUpstreamAuthResolver
}

export interface PublishDesiredStateInput {
  readonly zoneId?: MeshZoneId
  readonly signerRole?: MeshDesiredStateSignerRole
  readonly lockedKeys?: readonly string[]
  readonly core?: MeshDesiredStateCoreSlice
  readonly plugins?: Readonly<Record<string, MeshDesiredStatePluginTarget>>
  readonly runtimes?: Readonly<Record<string, MeshDesiredStateRuntimeTarget>>
  readonly groupOverrides?: Readonly<Record<string, MeshDesiredStateLayerSlice>>
  readonly nodeOverrides?: Readonly<Record<string, MeshDesiredStateLayerSlice>>
  readonly propagate?: boolean
}

/**
 * Coordinates Mesh Phase 2 capabilities on top of Phase 1/1.5:
 *   1. Per-zone signed layered desired-state sync (publish, verify, plan, apply, rollback).
 *   2. Zero-secret model service / `fakemodel` remote proxy catalog & forwarding.
 */
export class MeshPhase2Coordinator {
  readonly localOverridesStore: MeshLocalOverridesStore
  readonly modelProxy: MeshModelProxyService
  private readonly desiredStateStores = new Map<MeshZoneId, MeshDesiredStateStore>()

  constructor(private readonly host: MeshPhase2CoordinatorHost) {
    this.localOverridesStore = new MeshLocalOverridesStore(host.homeDir)
    this.modelProxy = new MeshModelProxyService(host.homeDir, {
      ...(host.fetch ? { fetch: host.fetch } : {}),
      ...(host.resolveUpstreamAuth ? { resolveUpstreamAuth: host.resolveUpstreamAuth } : {}),
    })
  }

  getDesiredStateStore(zoneId: MeshZoneId, isLegacyDefault = zoneId === MESH_DEFAULT_ZONE_ID): MeshDesiredStateStore {
    let store = this.desiredStateStores.get(zoneId)
    if (!store) {
      store = new MeshDesiredStateStore(this.host.homeDir, { zoneId, isLegacyDefault })
      this.desiredStateStores.set(zoneId, store)
    }
    return store
  }

  private resolveTargetZoneRuntime(zoneId?: MeshZoneId): MeshZoneRuntime {
    if (zoneId !== undefined) {
      if (!isValidMeshZoneId(zoneId)) throw new Error(`Invalid zoneId "${String(zoneId)}"`)
      const rt = this.host.getZoneRuntime(zoneId)
      if (!rt) throw new Error(`Node is not joined to zone "${zoneId}"`)
      return rt
    }
    const all = this.host.listZoneRuntimes()
    if (all.length === 0) throw new Error('Mesh node is not initialized')
    return all[0]!
  }

  async getLocalOverrides(): Promise<MeshNodeLocalOverrides> {
    return await this.localOverridesStore.load()
  }

  async setLocalOverrides(overrides: MeshNodeLocalOverrides): Promise<MeshNodeLocalOverrides> {
    return await this.localOverridesStore.save(overrides)
  }

  /**
   * Sign a new monotonic desired-state manifest for `zoneId`, persist locally,
   * and propagate ONLY to authorized peers inside the exact same `zoneId`.
   */
  async publishDesiredState(input: PublishDesiredStateInput): Promise<MeshDesiredStatePublishResult> {
    await this.host.ensureInitialized(input.zoneId)
    const rt = this.resolveTargetZoneRuntime(input.zoneId)
    const signingKey = this.host.getSigningKey()
    if (!signingKey) throw new Error('Mesh signing identity is unavailable')

    const self = await this.host.getSelfDescriptor(undefined, rt.isLegacyDefault ? undefined : rt.zoneId)
    const store = this.getDesiredStateStore(rt.zoneId, rt.isLegacyDefault)
    const latest = await store.getLatestManifest()
    const nextRevision = (latest?.revision ?? 0) + 1

    const manifest = signDesiredStateManifest(
      {
        contract: MESH_DESIRED_STATE_CONTRACT,
        meshId: rt.meshId,
        zoneId: rt.zoneId,
        revision: nextRevision,
        publishedAtMs: this.host.now(),
        signerNodeId: self.nodeId,
        signerRole: input.signerRole ?? 'zone-controller',
        ...(input.lockedKeys ? { lockedKeys: [...input.lockedKeys] } : {}),
        ...(input.core ? { core: input.core } : {}),
        ...(input.plugins ? { plugins: input.plugins } : {}),
        ...(input.runtimes ? { runtimes: input.runtimes } : {}),
        ...(input.groupOverrides ? { groupOverrides: input.groupOverrides } : {}),
        ...(input.nodeOverrides ? { nodeOverrides: input.nodeOverrides } : {}),
      },
      signingKey,
    )

    const accepted = await store.acceptManifest(manifest, {
      expectedMeshId: rt.meshId,
      resolveSignerPublicKey: nodeId => nodeId === self.nodeId ? self.publicKey : undefined,
      isSignerRevoked: () => false,
    })
    if (!accepted.ok) {
      throw new Error(`Failed to persist signed desired-state manifest: ${accepted.reason}`)
    }

    const propagatedPeers: string[] = []
    const failedPeers: { readonly nodeId: string; readonly reason: string }[] = []

    if (input.propagate !== false) {
      const peerEntries = await rt.registry.listPeerEntries({ excludeNodeId: self.nodeId })
      await Promise.all(
        peerEntries.map(async entry => {
          if (entry.descriptor.health === 'offline') {
            failedPeers.push({ nodeId: entry.descriptor.nodeId, reason: 'peer-offline' })
            return
          }
          // Enforce directed edge policy: only push when outbound.manage is allowed on this exact zone edge.
          if (entry.linkPolicy) {
            if (entry.linkPolicy.zoneId !== rt.zoneId) return
            if (!canMeshEdgeControl(entry.linkPolicy.controlDirection, 'outbound.manage')) {
              return
            }
          }
          const res = await this.host.httpClient.requestPeerJson({
            peer: effectivePeerDescriptor(entry),
            method: 'POST',
            pathAndQuery: '/mesh/v1/sync/manifest',
            body: { zoneId: rt.zoneId, manifest },
            authOverride: rt.auth,
            timeoutMs: 8_000,
          })
          if (res.ok) {
            propagatedPeers.push(entry.descriptor.nodeId)
          } else {
            failedPeers.push({
              nodeId: entry.descriptor.nodeId,
              reason: res.errorMessage ?? `HTTP ${res.status}`,
            })
          }
        }),
      )
    }

    return {
      ok: true,
      zoneId: rt.zoneId,
      manifest,
      propagatedPeers: propagatedPeers.sort(),
      failedPeers: failedPeers.sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    }
  }

  /**
   * Verify and accept an inbound desired-state manifest pushed by a peer in `zoneId`.
   * Rejects tampered signatures, unknown/revoked signers, cross-zone bundles, and stale revisions.
   */
  async acceptInboundManifest(input: {
    readonly zoneRt: MeshZoneRuntime
    readonly senderNodeId: string
    readonly manifestInput: unknown
  }): Promise<
    | { readonly ok: true; readonly manifest: MeshSignedDesiredStateManifest; readonly idempotent: boolean }
    | { readonly ok: false; readonly reason: string; readonly status: 400 | 401 | 403 | 409 }
  > {
    const { zoneRt, senderNodeId, manifestInput } = input
    const self = await this.host.getSelfDescriptor(undefined, zoneRt.isLegacyDefault ? undefined : zoneRt.zoneId)
    const store = this.getDesiredStateStore(zoneRt.zoneId, zoneRt.isLegacyDefault)

    const senderEntry = zoneRt.registry.getPeerSync(senderNodeId)
    if (!senderEntry && senderNodeId !== self.nodeId) {
      return { ok: false, reason: 'sender-not-in-zone', status: 403 }
    }
    if (senderEntry?.linkPolicy) {
      if (senderEntry.linkPolicy.zoneId !== zoneRt.zoneId) {
        return { ok: false, reason: 'cross-zone-manifest-rejected', status: 403 }
      }
      if (!canMeshEdgeControl(senderEntry.linkPolicy.controlDirection, 'inbound.manage')) {
        return { ok: false, reason: 'edge-control-denied:inbound.manage', status: 403 }
      }
    }

    return await store.acceptManifest(manifestInput, {
      expectedMeshId: zoneRt.meshId,
      resolveSignerPublicKey: signerNodeId => {
        if (signerNodeId === self.nodeId) return self.publicKey
        const peer = zoneRt.registry.getPeerSync(signerNodeId)
        if (!peer) return undefined
        if (peer.linkPolicy && !canMeshEdgeControl(peer.linkPolicy.controlDirection, 'inbound.manage')) {
          return undefined
        }
        return peer.descriptor.publicKey
      },
      isSignerRevoked: signerNodeId => zoneRt.registry.isRevokedSync(signerNodeId),
      allowIdempotentSameRevision: false,
    })
  }

  async getSyncStatus(zoneId?: MeshZoneId): Promise<{
    readonly zones: readonly MeshDesiredStateZoneStatus[]
    readonly localOverrides: MeshNodeLocalOverrides
  }> {
    await this.host.ensureInitialized(zoneId)
    const runtimes = zoneId
      ? [this.resolveTargetZoneRuntime(zoneId)]
      : this.host.listZoneRuntimes()
    const localOverrides = await this.localOverridesStore.load()
    const zones: MeshDesiredStateZoneStatus[] = []
    for (const rt of runtimes) {
      const self = await this.host.getSelfDescriptor(undefined, rt.isLegacyDefault ? undefined : rt.zoneId)
      const store = this.getDesiredStateStore(rt.zoneId, rt.isLegacyDefault)
      zones.push(
        await store.getStatus({
          meshId: rt.meshId,
          node: self,
          localOverrides,
          nowMs: this.host.now(),
        }),
      )
    }
    return { zones, localOverrides }
  }

  async planDesiredState(zoneId?: MeshZoneId): Promise<readonly MeshDesiredStatePlan[]> {
    await this.host.ensureInitialized(zoneId)
    const runtimes = zoneId
      ? [this.resolveTargetZoneRuntime(zoneId)]
      : this.host.listZoneRuntimes()
    const localOverrides = await this.localOverridesStore.load()
    const plans: MeshDesiredStatePlan[] = []
    for (const rt of runtimes) {
      const self = await this.host.getSelfDescriptor(undefined, rt.isLegacyDefault ? undefined : rt.zoneId)
      const store = this.getDesiredStateStore(rt.zoneId, rt.isLegacyDefault)
      plans.push(
        await store.plan({
          meshId: rt.meshId,
          node: self,
          localOverrides,
          nowMs: this.host.now(),
        }),
      )
    }
    return plans
  }

  async applyDesiredState(input: {
    readonly zoneId?: MeshZoneId
    readonly onCommitEffectiveState?: (
      effectiveState: MeshEffectiveDesiredState,
      plan: MeshDesiredStatePlan,
    ) => Promise<void> | void
  } = {}): Promise<MeshDesiredStateApplyResult> {
    await this.host.ensureInitialized(input.zoneId)
    const rt = this.resolveTargetZoneRuntime(input.zoneId)
    const self = await this.host.getSelfDescriptor(undefined, rt.isLegacyDefault ? undefined : rt.zoneId)
    const localOverrides = await this.localOverridesStore.load()
    const store = this.getDesiredStateStore(rt.zoneId, rt.isLegacyDefault)
    return await store.apply({
      meshId: rt.meshId,
      node: self,
      localOverrides,
      nowMs: this.host.now(),
      ...(input.onCommitEffectiveState ? { onCommitEffectiveState: input.onCommitEffectiveState } : {}),
    })
  }

  async rollbackDesiredState(zoneId?: MeshZoneId): Promise<{
    readonly ok: true
    readonly zoneId: MeshZoneId
    readonly restoredRevision: number
    readonly snapshotId: string
  }> {
    await this.host.ensureInitialized(zoneId)
    const rt = this.resolveTargetZoneRuntime(zoneId)
    const store = this.getDesiredStateStore(rt.zoneId, rt.isLegacyDefault)
    return await store.rollback(this.host.now())
  }

  /**
   * Discover all zero-secret shared model services available locally (exported) and remotely
   * from authorized online peers across joined zones.
   */
  async listModelProxyServices(
    options: { readonly zoneId?: MeshZoneId; readonly discoverRemote?: boolean } = {},
  ): Promise<{
    readonly localExports: readonly (MeshSharedModelServiceDescriptor & {
      readonly allowedZones: readonly MeshZoneId[]
    })[]
    readonly remoteServices: readonly MeshSharedModelServiceDescriptor[]
  }> {
    await this.host.ensureInitialized(options.zoneId)
    const self = await this.host.getSelfDescriptor()
    const localRaw = await this.modelProxy.listLocalExports()
    const filteredLocal = options.zoneId
      ? localRaw.filter(entry => entry.allowedZones.includes(options.zoneId!))
      : localRaw
    const localExports = buildLocalExportViews({ exports: filteredLocal, self })

    const remoteServices: MeshSharedModelServiceDescriptor[] = []
    if (options.discoverRemote !== false) {
      const runtimes = options.zoneId
        ? [this.resolveTargetZoneRuntime(options.zoneId)]
        : this.host.listZoneRuntimes()
      for (const rt of runtimes) {
        const peers = await rt.registry.listPeerEntries({ excludeNodeId: self.nodeId })
        await Promise.all(
          peers.map(async entry => {
            if (entry.descriptor.health === 'offline') return
            const query = rt.isLegacyDefault
              ? '/mesh/v1/model-proxy/catalog'
              : `/mesh/v1/model-proxy/catalog?zoneId=${encodeURIComponent(rt.zoneId)}`
            const res = await this.host.httpClient.requestPeerJson<MeshModelProxyCatalogResponse>({
              peer: effectivePeerDescriptor(entry),
              method: 'GET',
              pathAndQuery: query,
              authOverride: rt.auth,
              timeoutMs: 4_000,
            })
            if (res.ok && res.data && Array.isArray(res.data.services)) {
              for (const svc of res.data.services) {
                remoteServices.push(svc)
              }
            }
          }),
        )
      }
    }

    return {
      localExports,
      remoteServices: remoteServices.sort((a, b) =>
        `${a.originNodeId}:${a.serviceId}`.localeCompare(`${b.originNodeId}:${b.serviceId}`)
      ),
    }
  }

  /**
   * Forward an OpenAI/Responses/Anthropic inference or model-list request from this peer
   * over mutual-auth Mesh HTTP transport to the owning peer's `/api/mesh/model-proxy/:serviceId/*`.
   */
  async forwardModelProxyToPeer(input: {
    readonly peerNodeId: string
    readonly serviceId: string
    readonly method: MeshHttpMethod
    readonly subpath: string
    readonly rawBody?: Uint8Array
    readonly contentType?: string
    readonly zoneId?: MeshZoneId
    readonly timeoutMs?: number
  }): Promise<MeshRawHttpResponse> {
    await this.host.ensureInitialized(input.zoneId)
    let targetRt: MeshZoneRuntime | undefined
    if (input.zoneId) {
      targetRt = this.resolveTargetZoneRuntime(input.zoneId)
    } else {
      for (const rt of this.host.listZoneRuntimes()) {
        if (rt.registry.getPeerSync(input.peerNodeId)) {
          targetRt = rt
          break
        }
      }
    }
    if (!targetRt) {
      return {
        ok: false,
        status: 404,
        contentType: 'application/json; charset=utf-8',
        headers: {},
        body: Buffer.from(JSON.stringify({ ok: false, error: 'PEER_NOT_FOUND' }), 'utf8'),
        errorMessage: `Peer ${input.peerNodeId} not found in joined zones`,
      }
    }
    const peerEntry = targetRt.registry.getPeerSync(input.peerNodeId)
    if (!peerEntry) {
      return {
        ok: false,
        status: 404,
        contentType: 'application/json; charset=utf-8',
        headers: {},
        body: Buffer.from(JSON.stringify({ ok: false, error: 'PEER_NOT_FOUND' }), 'utf8'),
        errorMessage: `Peer ${input.peerNodeId} not found in zone ${targetRt.zoneId}`,
      }
    }

    const cleanSubpath = input.subpath.startsWith('/') ? input.subpath : `/${input.subpath}`
    const querySep = cleanSubpath.includes('?') ? '&' : '?'
    const zoneSuffix = targetRt.isLegacyDefault
      ? ''
      : `${querySep}zoneId=${encodeURIComponent(targetRt.zoneId)}`
    const pathAndQuery = `/api/mesh/model-proxy/${encodeURIComponent(input.serviceId)}${cleanSubpath}${zoneSuffix}`

    return await this.host.httpClient.requestPeerRaw({
      peer: effectivePeerDescriptor(peerEntry),
      method: input.method,
      pathAndQuery,
      ...(input.rawBody ? { rawBody: input.rawBody } : {}),
      ...(input.contentType ? { contentType: input.contentType } : {}),
      authOverride: targetRt.auth,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
  }
}
