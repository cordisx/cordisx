import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { MeshNodeService } from './node-service.js'
import {
  canMeshEdgeControl,
  isValidMeshNodeId,
  MESH_DEFAULT_MAX_DELEGATED_HOPS,
  MESH_DEFAULT_ZONE_ID,
  MESH_SCHEMA_VERSION,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
} from './protocol-v1.js'
import {
  inferMeshDeviceClass,
  inferMeshDeviceKind,
  inferMeshTransportKind,
  isValidMeshDeviceKind,
  isValidMeshTransportKind,
  type MeshDeviceKind,
  type MeshTopologyEdge,
  type MeshTopologyGraphResponse,
  type MeshTopologyNode,
  type MeshTopologyReachability,
  type MeshTopologyZone,
  type MeshTransportKind,
} from './topology-types.js'

interface StoredTopologyMetaDocument {
  readonly version: 1
  readonly deviceKinds: Readonly<Record<string, MeshDeviceKind>>
  readonly transportKinds: Readonly<Record<string, MeshTransportKind>>
  readonly updatedAt: string
}

const DEFAULT_META_DOC: StoredTopologyMetaDocument = Object.freeze({
  version: 1,
  deviceKinds: {},
  transportKinds: {},
  updatedAt: new Date(0).toISOString(),
})

/**
 * Persistent local topology metadata (`deviceKind` overrides) and live topology graph builder.
 * Stores metadata under `<CORDISX_HOME>/mesh/topology-meta.json` (`0600`, atomic rename).
 */
export class MeshTopologyService {
  readonly metaPath: string
  private cached: StoredTopologyMetaDocument | null = null

  constructor(readonly homeDir: string) {
    this.metaPath = path.join(homeDir, 'mesh', 'topology-meta.json')
  }

  private async loadMeta(): Promise<StoredTopologyMetaDocument> {
    if (this.cached) return this.cached
    try {
      const raw = await readFile(this.metaPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredTopologyMetaDocument>
      const deviceKinds: Record<string, MeshDeviceKind> = {}
      if (parsed && typeof parsed.deviceKinds === 'object' && parsed.deviceKinds !== null) {
        for (const [nodeId, kind] of Object.entries(parsed.deviceKinds)) {
          if (isValidMeshNodeId(nodeId) && isValidMeshDeviceKind(kind)) {
            deviceKinds[nodeId] = kind
          }
        }
      }
      const transportKinds: Record<string, MeshTransportKind> = {}
      if (parsed && typeof parsed.transportKinds === 'object' && parsed.transportKinds !== null) {
        for (const [nodeId, kind] of Object.entries(parsed.transportKinds)) {
          if (isValidMeshNodeId(nodeId) && isValidMeshTransportKind(kind)) {
            transportKinds[nodeId] = kind
          }
        }
      }
      this.cached = {
        version: 1,
        deviceKinds,
        transportKinds,
        updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      }
      return this.cached
    } catch {
      this.cached = DEFAULT_META_DOC
      return this.cached
    }
  }

  private async saveMeta(doc: StoredTopologyMetaDocument): Promise<void> {
    await mkdir(path.dirname(this.metaPath), { recursive: true, mode: 0o700 })
    const tmp = `${this.metaPath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, this.metaPath)
    this.cached = doc
  }

  async getDeviceKindOverride(nodeId: string): Promise<MeshDeviceKind | undefined> {
    const doc = await this.loadMeta()
    return doc.deviceKinds[nodeId]
  }

  async setDeviceKindOverride(nodeId: string, deviceKind: MeshDeviceKind): Promise<MeshDeviceKind> {
    if (!isValidMeshNodeId(nodeId)) {
      throw new Error(`Invalid nodeId "${nodeId}"`)
    }
    if (!isValidMeshDeviceKind(deviceKind)) {
      throw new Error(`Invalid deviceKind "${String(deviceKind)}"`)
    }
    const current = await this.loadMeta()
    const next: StoredTopologyMetaDocument = {
      version: 1,
      deviceKinds: {
        ...current.deviceKinds,
        [nodeId]: deviceKind,
      },
      transportKinds: current.transportKinds,
      updatedAt: new Date().toISOString(),
    }
    await this.saveMeta(next)
    return deviceKind
  }

  async setTransportKindOverride(nodeId: string, transportKind: MeshTransportKind): Promise<MeshTransportKind> {
    if (!isValidMeshNodeId(nodeId)) {
      throw new Error(`Invalid nodeId "${nodeId}"`)
    }
    if (!isValidMeshTransportKind(transportKind)) {
      throw new Error(`Invalid transportKind "${String(transportKind)}"`)
    }
    const current = await this.loadMeta()
    const next: StoredTopologyMetaDocument = {
      version: 1,
      deviceKinds: current.deviceKinds,
      transportKinds: {
        ...current.transportKinds,
        [nodeId]: transportKind,
      },
      updatedAt: new Date().toISOString(),
    }
    await this.saveMeta(next)
    return transportKind
  }

  async clearDeviceKindOverride(nodeId: string): Promise<void> {
    const current = await this.loadMeta()
    if (!(nodeId in current.deviceKinds) && !(nodeId in current.transportKinds)) return
    const nextDevices: Record<string, MeshDeviceKind> = { ...current.deviceKinds }
    const nextTransports: Record<string, MeshTransportKind> = { ...current.transportKinds }
    delete nextDevices[nodeId]
    delete nextTransports[nodeId]
    await this.saveMeta({
      version: 1,
      deviceKinds: nextDevices,
      transportKinds: nextTransports,
      updatedAt: new Date().toISOString(),
    })
  }

  async buildTopologyGraph(
    service: MeshNodeService,
    options: { readonly zoneId?: MeshZoneId } = {},
  ): Promise<MeshTopologyGraphResponse> {
    const [status, syncStatuses, proxyCatalog, meta] = await Promise.all([
      service.getStatus(options.zoneId),
      service.phase2.getSyncStatus(options.zoneId).then(res => res.zones).catch(() => []),
      service.phase2.listModelProxyServices(
        options.zoneId ? { zoneId: options.zoneId } : undefined,
      ).catch(() => ({
        localExports: [],
        remoteServices: [],
      })),
      this.loadMeta(),
    ])

    const syncByZone = new Map(syncStatuses.map(item => [item.zoneId, item]))
    const sharedByNode = new Map<string, Set<string>>()
    const recordModel = (nodeId: string, serviceId: string) => {
      let set = sharedByNode.get(nodeId)
      if (!set) {
        set = new Set<string>()
        sharedByNode.set(nodeId, set)
      }
      set.add(serviceId)
    }
    for (const exp of proxyCatalog.localExports) {
      if (exp.enabled) recordModel(exp.originNodeId, exp.serviceId)
    }
    for (const rem of proxyCatalog.remoteServices) {
      if (rem.enabled) recordModel(rem.originNodeId, rem.serviceId)
    }

    const selfZoneIds: readonly MeshZoneId[] = status.zones && status.zones.length > 0
      ? status.zones.map(z => z.zoneId)
      : (status.self.zoneIds && status.self.zoneIds.length > 0 ? status.self.zoneIds : [MESH_DEFAULT_ZONE_ID])

    const selfSharedModels = [...(sharedByNode.get(status.self.nodeId) ?? [])].sort()
    const selfDeviceKind = inferMeshDeviceKind(status.self, meta.deviceKinds[status.self.nodeId])
    const selfCapabilityIds = (status.self.capabilities.deviceCapabilities ?? []).map(cap => cap.id)
    const selfNode: MeshTopologyNode = {
      nodeId: status.self.nodeId,
      displayName: status.self.displayName,
      isSelf: true,
      deviceKind: selfDeviceKind,
      deviceClass: inferMeshDeviceClass(selfDeviceKind, status.self.deviceClass),
      ...(selfCapabilityIds.length > 0 ? { capabilityIds: selfCapabilityIds } : {}),
      health: status.self.health,
      zoneIds: selfZoneIds,
      primaryZoneId: selfZoneIds[0] ?? MESH_DEFAULT_ZONE_ID,
      platform: `${status.self.capabilities.os}/${status.self.capabilities.arch}`,
      cordisxVersion: status.self.cordisxVersion,
      activeSessionCount: status.self.activeSessionCount,
      ...(status.self.endpoints[0]?.url ? { endpointUrl: status.self.endpoints[0].url } : {}),
      groups: status.self.groups,
      sharedModelCount: selfSharedModels.length,
      sharedModelIds: selfSharedModels,
      lastSeenHlc: status.self.lastSeenHlc,
    }

    const policies = status.peerLinkPolicies ?? {}
    const nodes: MeshTopologyNode[] = [selfNode]
    const edges: MeshTopologyEdge[] = []
    const reachability: MeshTopologyReachability[] = []
    const zoneNodeIds = new Map<MeshZoneId, Set<string>>()

    const addZoneNode = (zoneId: MeshZoneId, nodeId: string) => {
      let set = zoneNodeIds.get(zoneId)
      if (!set) {
        set = new Set<string>()
        zoneNodeIds.set(zoneId, set)
      }
      set.add(nodeId)
    }

    for (const zId of selfZoneIds) {
      addZoneNode(zId, selfNode.nodeId)
    }

    const peerById = new Map<string, MeshTopologyNode>()
    const peersByZone = new Map<MeshZoneId, MeshTopologyNode[]>()

    for (const peer of status.peers) {
      const policy: MeshPeerLinkPolicy | undefined = policies[peer.nodeId]
      const peerZone: MeshZoneId = policy?.zoneId ?? peer.zoneId ?? MESH_DEFAULT_ZONE_ID
      const sharedModels = [...(sharedByNode.get(peer.nodeId) ?? [])].sort()
      const peerDeviceKind = inferMeshDeviceKind(peer, meta.deviceKinds[peer.nodeId])
      const peerCapabilityIds = (peer.capabilities.deviceCapabilities ?? []).map(cap => cap.id)
      const topoNode: MeshTopologyNode = {
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        isSelf: false,
        deviceKind: peerDeviceKind,
        deviceClass: inferMeshDeviceClass(peerDeviceKind, peer.deviceClass),
        ...(peerCapabilityIds.length > 0 ? { capabilityIds: peerCapabilityIds } : {}),
        health: peer.health,
        zoneIds: [peerZone],
        primaryZoneId: peerZone,
        platform: `${peer.capabilities.os}/${peer.capabilities.arch}`,
        cordisxVersion: peer.cordisxVersion,
        activeSessionCount: peer.activeSessionCount,
        ...(peer.endpoints[0]?.url ? { endpointUrl: peer.endpoints[0].url } : {}),
        groups: peer.groups,
        sharedModelCount: sharedModels.length,
        sharedModelIds: sharedModels,
        lastSeenHlc: peer.lastSeenHlc,
        ...(policy ? { linkPolicy: policy } : {}),
      }
      nodes.push(topoNode)
      peerById.set(peer.nodeId, topoNode)
      addZoneNode(peerZone, peer.nodeId)
      const list = peersByZone.get(peerZone) ?? []
      list.push(topoNode)
      peersByZone.set(peerZone, list)
    }

    // Build direct & delegated edges within each peer's zone (never across zones!).
    for (const peer of status.peers) {
      const policy = policies[peer.nodeId]
      const zoneId: MeshZoneId = policy?.zoneId ?? peer.zoneId ?? MESH_DEFAULT_ZONE_ID
      const controlDirection = policy?.controlDirection ?? 'mutual'
      const relayMembership = policy?.relayMembership ?? true
      const exportScopes = policy?.exportScopes ?? [zoneId]
      const maxDelegatedHops = policy?.maxDelegatedHops ?? MESH_DEFAULT_MAX_DELEGATED_HOPS
      const isolationWall = !relayMembership

      // If peer declares an upstream relay (`viaNodeId` tag) in the SAME zone that relays membership,
      // model it as a delegated multi-hop edge (`relay -> peer`) so A -> B -> D/E is crystal clear!
      const rawVia = peer.tags?.viaNodeId?.trim()
      const viaPeer = rawVia && isValidMeshNodeId(rawVia) ? peerById.get(rawVia) : undefined
      const viaPolicy = viaPeer ? policies[viaPeer.nodeId] : undefined
      const canDelegateVia = Boolean(
        viaPeer
          && viaPeer.nodeId !== peer.nodeId
          && viaPeer.primaryZoneId === zoneId
          && (viaPolicy?.relayMembership ?? true)
          && (viaPolicy?.maxDelegatedHops ?? MESH_DEFAULT_MAX_DELEGATED_HOPS) > 0,
      )

      const transportKind = inferMeshTransportKind(peer, meta.transportKinds[peer.nodeId])
      if (canDelegateVia && viaPeer) {
        edges.push({
          id: `delegated:${viaPeer.nodeId}:${peer.nodeId}:${zoneId}`,
          sourceNodeId: viaPeer.nodeId,
          targetNodeId: peer.nodeId,
          zoneId,
          transportKind,
          controlDirection,
          relayMembership,
          exportScopes,
          maxDelegatedHops,
          kind: 'delegated',
          viaNodeId: viaPeer.nodeId,
          isolationWall,
        })
        reachability.push({
          fromNodeId: selfNode.nodeId,
          toNodeId: peer.nodeId,
          zoneId,
          hops: [selfNode.nodeId, viaPeer.nodeId, peer.nodeId],
          direct: false,
          viaNodeId: viaPeer.nodeId,
          canManage: canMeshEdgeControl(viaPolicy?.controlDirection ?? 'mutual', 'outbound.manage')
            && canMeshEdgeControl(controlDirection, 'outbound.manage'),
          canObserve: canMeshEdgeControl(viaPolicy?.controlDirection ?? 'mutual', 'outbound.observe')
            && canMeshEdgeControl(controlDirection, 'outbound.observe'),
          isolationWall,
        })
      } else {
        edges.push({
          id: `direct:${selfNode.nodeId}:${peer.nodeId}:${zoneId}`,
          sourceNodeId: selfNode.nodeId,
          targetNodeId: peer.nodeId,
          zoneId,
          transportKind,
          controlDirection,
          relayMembership,
          exportScopes,
          maxDelegatedHops,
          kind: 'direct',
          isolationWall,
        })
        reachability.push({
          fromNodeId: selfNode.nodeId,
          toNodeId: peer.nodeId,
          zoneId,
          hops: [selfNode.nodeId, peer.nodeId],
          direct: true,
          canManage: canMeshEdgeControl(controlDirection, 'outbound.manage'),
          canObserve: canMeshEdgeControl(controlDirection, 'outbound.observe'),
          isolationWall,
        })
      }
    }

    // Project attached physical/abstract sub-device endpoints (e.g., CDP browsers, CUA desktop sessions,
    // ADB phones, containers) as first-class Mesh topology nodes (`host --[carrier]--> endpoint`).
    const projectHostDeviceEndpoints = (
      hostNode: MeshTopologyNode,
      endpoints: readonly NonNullable<typeof status.self.capabilities.deviceEndpoints>[number][],
    ) => {
      const hostReach = reachability.find(r => r.toNodeId === hostNode.nodeId)
      const hostPolicy = policies[hostNode.nodeId]
      for (const ep of endpoints) {
        const endpointNodeId = `${hostNode.nodeId}/${ep.id}`
        const epZones = hostNode.zoneIds
        const primaryZone = hostNode.primaryZoneId
        const capIds = [
          ...new Set([
            ...(ep.capabilityId ? [ep.capabilityId] : []),
            ...(ep.capabilityIds ?? []),
          ]),
        ]
        const epNode: MeshTopologyNode = {
          nodeId: endpointNodeId,
          displayName: ep.displayName,
          isSelf: false,
          deviceKind: ep.kind,
          deviceClass: inferMeshDeviceClass(ep.kind, ep.deviceClass, { hasParentNode: true }),
          parentNodeId: hostNode.nodeId,
          hostNodeId: hostNode.nodeId,
          carrier: ep.carrier,
          isDeviceEndpoint: true,
          ...(capIds.length > 0 ? { capabilityIds: capIds } : {}),
          ...(ep.metadata ? { metadata: { ...ep.metadata, endpointId: ep.id } } : { metadata: { endpointId: ep.id } }),
          health: hostNode.health === 'offline' ? 'offline' : (ep.health ?? 'healthy'),
          zoneIds: epZones,
          primaryZoneId: primaryZone,
          platform: hostNode.platform,
          cordisxVersion: hostNode.cordisxVersion,
          activeSessionCount: 0,
          ...(ep.endpointUrl ? { endpointUrl: ep.endpointUrl } : {}),
          groups: hostNode.groups,
          sharedModelCount: 0,
          sharedModelIds: [],
          lastSeenHlc: hostNode.lastSeenHlc,
          ...(hostPolicy ? { linkPolicy: hostPolicy } : {}),
        }
        nodes.push(epNode)
        for (const zId of epZones) addZoneNode(zId, endpointNodeId)
        edges.push({
          id: `endpoint:${hostNode.nodeId}:${ep.id}:${primaryZone}`,
          sourceNodeId: hostNode.nodeId,
          targetNodeId: endpointNodeId,
          zoneId: primaryZone,
          transportKind: ep.carrier,
          controlDirection: hostPolicy?.controlDirection ?? 'mutual',
          relayMembership: hostPolicy?.relayMembership ?? true,
          exportScopes: hostPolicy?.exportScopes ?? [primaryZone],
          maxDelegatedHops: hostPolicy?.maxDelegatedHops ?? MESH_DEFAULT_MAX_DELEGATED_HOPS,
          kind: hostNode.isSelf ? 'direct' : 'delegated',
          ...(!hostNode.isSelf ? { viaNodeId: hostNode.nodeId } : {}),
          isolationWall: hostPolicy ? !hostPolicy.relayMembership : false,
        })
        reachability.push({
          fromNodeId: selfNode.nodeId,
          toNodeId: endpointNodeId,
          zoneId: primaryZone,
          hops: hostNode.isSelf
            ? [selfNode.nodeId, endpointNodeId]
            : [...(hostReach?.hops ?? [selfNode.nodeId, hostNode.nodeId]), endpointNodeId],
          direct: hostNode.isSelf,
          ...(!hostNode.isSelf ? { viaNodeId: hostNode.nodeId } : {}),
          canManage: hostNode.isSelf ? true : (hostReach?.canManage ?? false),
          canObserve: hostNode.isSelf ? true : (hostReach?.canObserve ?? true),
          isolationWall: hostReach?.isolationWall ?? false,
        })
      }
    }

    if (status.self.capabilities.deviceEndpoints && status.self.capabilities.deviceEndpoints.length > 0) {
      projectHostDeviceEndpoints(selfNode, status.self.capabilities.deviceEndpoints)
    }
    for (const peer of status.peers) {
      if (peer.capabilities.deviceEndpoints && peer.capabilities.deviceEndpoints.length > 0) {
        const hostTopo = peerById.get(peer.nodeId)
        if (hostTopo) {
          projectHostDeviceEndpoints(hostTopo, peer.capabilities.deviceEndpoints)
        }
      }
    }

    const zones: MeshTopologyZone[] = (status.zones && status.zones.length > 0
      ? status.zones
      : [{
        zoneId: MESH_DEFAULT_ZONE_ID,
        meshId: status.meshId,
        peerCount: status.peers.length,
        activePeerCount: status.peers.filter(p => p.health === 'healthy').length,
        versionVector: {},
      }]).map(z => {
        const sync = syncByZone.get(z.zoneId)
        return {
          zoneId: z.zoneId,
          ...(z.displayName ? { displayName: z.displayName } : {}),
          meshId: z.meshId,
          nodeIds: [...(zoneNodeIds.get(z.zoneId) ?? [])].sort(),
          peerCount: z.peerCount,
          activePeerCount: z.activePeerCount,
          ...(sync
            ? {
              syncStatus: sync.status,
              latestRevision: sync.latestRevision,
              appliedRevision: sync.appliedRevision,
            }
            : {}),
        }
      })

    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      localNodeId: selfNode.nodeId,
      meshId: status.meshId,
      nodes,
      edges,
      zones,
      reachability,
      generatedAt: new Date().toISOString(),
    }
  }
}
