import { decodeMeshInviteToken } from '../mesh/auth.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import {
  isValidMeshNodeId,
  MESH_DEFAULT_ZONE_ID,
  type MeshControlDirection,
  type MeshInvitePayload,
  type MeshPairJoinResponse,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
  type PeerRevocationRecord,
} from '../mesh/protocol-v1.js'
import type { MeshDeviceKind, MeshTopologyGraphResponse, MeshTransportKind } from '../mesh/topology-types.js'

export interface MeshTopologyCliContext {
  readonly positionals: readonly string[]
  readonly zoneId?: MeshZoneId
  readonly jsonOut: boolean
  readonly displayName?: string
  readonly groupsCsv?: string
  readonly ttlMs: number
  readonly endpointOverride?: string
  readonly reason?: string
  readonly deviceKind?: MeshDeviceKind
  readonly transportKind?: MeshTransportKind
  readonly controlDirection?: MeshControlDirection
  readonly relayMembership?: boolean
  readonly exportScopes?: readonly string[]
  readonly maxDelegatedHops?: number
  readonly tryDaemonRequest: <T>(input: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    readonly pathname: string
    readonly body?: Record<string, unknown>
    readonly endpointOverride?: string
  }) => Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false }>
  readonly createLocalService: () => MeshNodeService
  readonly createError: (message: string, code?: string) => Error
}

function formatTopologyText(graph: MeshTopologyGraphResponse): string {
  const lines: string[] = [
    `Mesh Topology: ${graph.meshId} (local=${graph.localNodeId})`,
    `Zones (${graph.zones.length}): ${
      graph.zones.map(z => `${z.zoneId}[peers=${z.peerCount},online=${z.activePeerCount}]`).join(', ')
    }`,
    `Nodes (${graph.nodes.length}):`,
  ]
  for (const node of graph.nodes) {
    const role = node.isSelf ? 'self' : 'peer'
    const models = node.sharedModelCount > 0 ? ` models=${node.sharedModelCount}` : ''
    lines.push(
      `  - ${node.displayName} (${node.nodeId}) [${role} · ${node.deviceKind} · ${node.health}] zones=${
        node.zoneIds.join(',')
      }${models}`,
    )
  }
  if (graph.edges.length > 0) {
    lines.push(`Links (${graph.edges.length}):`)
    for (const edge of graph.edges) {
      const arrow = edge.controlDirection === 'mutual'
        ? '<->'
        : edge.controlDirection === 'manage-outbound'
        ? '->'
        : edge.controlDirection === 'managed-inbound'
        ? '<-'
        : '..'
      const wall = edge.isolationWall ? ' [ISOLATION-WALL]' : ''
      const kind = edge.kind === 'delegated' ? ` [delegated via ${edge.viaNodeId}]` : ''
      lines.push(
        `  - ${edge.sourceNodeId} ${arrow} ${edge.targetNodeId} (${edge.zoneId}, transport=${edge.transportKind}, ${edge.controlDirection}, relay=${edge.relayMembership}, export=${
          edge.exportScopes.join(',')
        })${wall}${kind}`,
      )
    }
  }
  return lines.join('\n')
}

export async function executeMeshTopologySubcommand(
  ctx: MeshTopologyCliContext,
): Promise<{ readonly output: string }> {
  const action = ctx.positionals[0]
  if (
    action !== 'show'
    && action !== 'invite'
    && action !== 'connect'
    && action !== 'link'
    && action !== 'disconnect'
  ) {
    throw ctx.createError(
      'Usage: `cordisx mesh topology show|invite|connect|link|disconnect [--zone <zoneId>] [--direction <dir>] [--relay <true|false>] [--export <scopes>] [--device <kind>] [--endpoint <url>] [--json]`',
      'invalid-request',
    )
  }

  const remoteEndpoint = ctx.endpointOverride?.startsWith('http://') || ctx.endpointOverride?.startsWith('https://')
    ? ctx.endpointOverride
    : undefined

  if (action === 'show') {
    const zoneQuery = ctx.zoneId ? `?zoneId=${encodeURIComponent(ctx.zoneId)}` : ''
    const viaDaemon = await ctx.tryDaemonRequest<MeshTopologyGraphResponse>({
      method: 'GET',
      pathname: `/api/mesh/topology${zoneQuery}`,
      ...(remoteEndpoint ? { endpointOverride: remoteEndpoint } : {}),
    })
    const graph = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) {
            throw ctx.createError('Mesh is not initialized; run `cordisx mesh init` or `cordisx mesh join`')
          }
          await service.init()
          return await service.topology.buildTopologyGraph(service, ...(ctx.zoneId ? [{ zoneId: ctx.zoneId }] : []))
        } finally {
          await service.close()
        }
      })()

    return {
      output: ctx.jsonOut ? JSON.stringify(graph, null, 2) : formatTopologyText(graph),
    }
  }

  if (action === 'invite') {
    const body: Record<string, unknown> = {
      ttlMs: ctx.ttlMs,
      ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
      ...(ctx.groupsCsv ? { groups: ctx.groupsCsv } : {}),
      ...(ctx.controlDirection ? { controlDirection: ctx.controlDirection } : {}),
      ...(ctx.relayMembership !== undefined ? { relayMembership: ctx.relayMembership } : {}),
      ...(ctx.exportScopes ? { exportScopes: ctx.exportScopes } : {}),
      ...(ctx.maxDelegatedHops !== undefined ? { maxDelegatedHops: ctx.maxDelegatedHops } : {}),
    }
    const viaDaemon = await ctx.tryDaemonRequest<{
      readonly ok: true
      readonly zoneId: MeshZoneId
      readonly token: string
      readonly invite: MeshInvitePayload
    }>({
      method: 'POST',
      pathname: '/api/mesh/topology/invite',
      body,
      ...(remoteEndpoint ? { endpointOverride: remoteEndpoint } : {}),
    })
    const result = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const targetZone = ctx.zoneId ?? MESH_DEFAULT_ZONE_ID
          const minted = await service.createInvite({
            ttlMs: ctx.ttlMs,
            ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
            ...(ctx.controlDirection !== undefined
                || ctx.relayMembership !== undefined
                || ctx.exportScopes !== undefined
              ? {
                linkPolicy: {
                  zoneId: targetZone,
                  controlDirection: ctx.controlDirection ?? 'mutual',
                  exportScopes: ctx.exportScopes && ctx.exportScopes.length > 0 ? ctx.exportScopes : [targetZone],
                  relayMembership: ctx.relayMembership ?? true,
                  ...(ctx.maxDelegatedHops !== undefined ? { maxDelegatedHops: ctx.maxDelegatedHops } : {}),
                },
              }
              : {}),
          })
          return {
            ok: true as const,
            zoneId: targetZone,
            token: minted.token,
            invite: minted.invite,
          }
        } finally {
          await service.close()
        }
      })()

    if (ctx.jsonOut) return { output: JSON.stringify(result, null, 2) }
    return {
      output: [
        `Invite token (zone=${result.zoneId}, expires=${new Date(result.invite.exp).toISOString()}):`,
        result.token,
        `Run on peer: cordisx mesh topology connect "${result.token}"`,
      ].join('\n'),
    }
  }

  if (action === 'connect') {
    const token = ctx.positionals[1]?.trim()
    if (!token) {
      throw ctx.createError(
        '`cordisx mesh topology connect <token>` requires an invite token',
        'invalid-request',
      )
    }
    const body: Record<string, unknown> = {
      token,
      ...(ctx.displayName ? { displayName: ctx.displayName } : {}),
      ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
      ...(ctx.deviceKind ? { deviceKind: ctx.deviceKind } : {}),
      ...(ctx.transportKind ? { transportKind: ctx.transportKind } : {}),
      ...(ctx.controlDirection ? { controlDirection: ctx.controlDirection } : {}),
      ...(ctx.relayMembership !== undefined ? { relayMembership: ctx.relayMembership } : {}),
      ...(ctx.exportScopes ? { exportScopes: ctx.exportScopes } : {}),
      ...(ctx.maxDelegatedHops !== undefined ? { maxDelegatedHops: ctx.maxDelegatedHops } : {}),
    }
    const viaDaemon = await ctx.tryDaemonRequest<
      MeshPairJoinResponse & { readonly deviceKind?: MeshDeviceKind; readonly topology?: MeshTopologyGraphResponse }
    >({
      method: 'POST',
      pathname: '/api/mesh/topology/join',
      body,
      ...(remoteEndpoint ? { endpointOverride: remoteEndpoint } : {}),
    })
    const result = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const inviteZone = decodeMeshInviteToken(token)?.zoneId
          const targetZone = ctx.zoneId ?? inviteZone ?? MESH_DEFAULT_ZONE_ID
          const joined = await service.joinWithInviteToken({
            token,
            ...(ctx.displayName ? { displayName: ctx.displayName } : {}),
            ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
            ...(ctx.controlDirection !== undefined
                || ctx.relayMembership !== undefined
                || ctx.exportScopes !== undefined
              ? {
                linkPolicy: {
                  zoneId: targetZone,
                  controlDirection: ctx.controlDirection ?? 'mutual',
                  exportScopes: ctx.exportScopes && ctx.exportScopes.length > 0 ? ctx.exportScopes : [targetZone],
                  relayMembership: ctx.relayMembership ?? true,
                  ...(ctx.maxDelegatedHops !== undefined ? { maxDelegatedHops: ctx.maxDelegatedHops } : {}),
                },
              }
              : {}),
          })
          const inviterNodeId = joined.membershipPatch.signerNodeId
          if (ctx.deviceKind) {
            await service.topology.setDeviceKindOverride(inviterNodeId, ctx.deviceKind)
          }
          if (ctx.transportKind) {
            await service.topology.setTransportKindOverride(inviterNodeId, ctx.transportKind)
          }
          return {
            ...joined,
            ...(ctx.deviceKind ? { deviceKind: ctx.deviceKind } : {}),
            ...(ctx.transportKind ? { transportKind: ctx.transportKind } : {}),
          }
        } finally {
          await service.close()
        }
      })()

    if (ctx.jsonOut) return { output: JSON.stringify(result, null, 2) }
    const inviterId = result.membershipPatch.signerNodeId
    const inviterPeer = result.peers.find(p => p.nodeId === inviterId)
    return {
      output: `[cordisx] Connected peer ${inviterPeer?.displayName ?? inviterId} (${inviterId})${
        ctx.deviceKind ? ` [device=${ctx.deviceKind}]` : ''
      }`,
    }
  }

  if (action === 'link') {
    const nodeId = ctx.positionals[1]?.trim()
    if (!nodeId || !isValidMeshNodeId(nodeId)) {
      throw ctx.createError(
        '`cordisx mesh topology link <nodeId>` requires a valid node_<24hex> identifier',
        'invalid-request',
      )
    }
    const body: Record<string, unknown> = {
      nodeId,
      ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
      ...(ctx.controlDirection ? { controlDirection: ctx.controlDirection } : {}),
      ...(ctx.relayMembership !== undefined ? { relayMembership: ctx.relayMembership } : {}),
      ...(ctx.exportScopes ? { exportScopes: ctx.exportScopes } : {}),
      ...(ctx.maxDelegatedHops !== undefined ? { maxDelegatedHops: ctx.maxDelegatedHops } : {}),
      ...(ctx.deviceKind ? { deviceKind: ctx.deviceKind } : {}),
      ...(ctx.transportKind ? { transportKind: ctx.transportKind } : {}),
    }
    const viaDaemon = await ctx.tryDaemonRequest<{
      readonly ok: true
      readonly nodeId: string
      readonly policy?: MeshPeerLinkPolicy
      readonly deviceKind?: MeshDeviceKind
      readonly transportKind?: MeshTransportKind
      readonly topology?: MeshTopologyGraphResponse
    }>({
      method: 'PUT',
      pathname: '/api/mesh/topology/link',
      body,
      ...(remoteEndpoint ? { endpointOverride: remoteEndpoint } : {}),
    })
    const result = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) throw ctx.createError('Mesh is not initialized')
          await service.init()
          const self = await service.getSelfDescriptor()
          if (ctx.deviceKind) {
            await service.topology.setDeviceKindOverride(nodeId, ctx.deviceKind)
          }
          if (ctx.transportKind && nodeId !== self.nodeId) {
            await service.topology.setTransportKindOverride(nodeId, ctx.transportKind)
          }
          let policy: MeshPeerLinkPolicy | undefined
          if (nodeId !== self.nodeId) {
            const currentPolicy = await service.getPeerLinkPolicy(nodeId, ctx.zoneId)
            const targetZone = ctx.zoneId ?? currentPolicy?.zoneId ?? MESH_DEFAULT_ZONE_ID
            if (
              ctx.controlDirection !== undefined
              || ctx.relayMembership !== undefined
              || ctx.exportScopes !== undefined
              || ctx.maxDelegatedHops !== undefined
            ) {
              const nextPolicy: MeshPeerLinkPolicy = {
                zoneId: targetZone,
                controlDirection: ctx.controlDirection ?? currentPolicy?.controlDirection ?? 'mutual',
                exportScopes: ctx.exportScopes
                  ? [...new Set([targetZone, ...ctx.exportScopes])]
                  : (currentPolicy?.exportScopes ?? [targetZone]),
                relayMembership: ctx.relayMembership ?? currentPolicy?.relayMembership ?? true,
                ...(ctx.maxDelegatedHops !== undefined
                  ? { maxDelegatedHops: ctx.maxDelegatedHops }
                  : currentPolicy?.maxDelegatedHops !== undefined
                  ? { maxDelegatedHops: currentPolicy.maxDelegatedHops }
                  : {}),
              }
              policy = await service.setPeerLinkPolicy(nodeId, nextPolicy)
            } else {
              policy = currentPolicy
            }
          }
          return {
            ok: true as const,
            nodeId,
            ...(policy ? { policy } : {}),
            ...(ctx.deviceKind ? { deviceKind: ctx.deviceKind } : {}),
            ...(ctx.transportKind ? { transportKind: ctx.transportKind } : {}),
          }
        } finally {
          await service.close()
        }
      })()

    if (ctx.jsonOut) return { output: JSON.stringify(result, null, 2) }
    return {
      output: `[cordisx] Updated topology link for ${result.nodeId}${
        result.policy
          ? ` (zone=${result.policy.zoneId}, direction=${result.policy.controlDirection}, relay=${result.policy.relayMembership})`
          : ''
      }${result.deviceKind ? ` [device=${result.deviceKind}]` : ''}`,
    }
  }

  // disconnect
  const targetNodeId = ctx.positionals[1]?.trim()
  if (!targetNodeId || !isValidMeshNodeId(targetNodeId)) {
    throw ctx.createError(
      '`cordisx mesh topology disconnect <nodeId>` requires a valid node_<24hex> identifier',
      'invalid-request',
    )
  }
  const params = new URLSearchParams()
  if (ctx.zoneId) params.set('zoneId', ctx.zoneId)
  if (ctx.reason?.trim()) params.set('reason', ctx.reason.trim())
  const query = params.toString() ? `?${params.toString()}` : ''
  const viaDaemon = await ctx.tryDaemonRequest<{
    readonly ok: true
    readonly nodeId: string
    readonly revocation: PeerRevocationRecord
  }>({
    method: 'DELETE',
    pathname: `/api/mesh/topology/peer/${encodeURIComponent(targetNodeId)}${query}`,
    ...(remoteEndpoint ? { endpointOverride: remoteEndpoint } : {}),
  })
  const result = viaDaemon.ok
    ? viaDaemon.data
    : await (async () => {
      const service = ctx.createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (!existing) throw ctx.createError('Mesh is not initialized')
        await service.init()
        const revocation = await service.revokePeer({
          nodeId: targetNodeId,
          reason: ctx.reason?.trim() || 'Disconnected via CLI topology command',
          ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
        })
        await service.topology.clearDeviceKindOverride(targetNodeId)
        return { ok: true as const, nodeId: targetNodeId, revocation }
      } finally {
        await service.close()
      }
    })()

  if (ctx.jsonOut) return { output: JSON.stringify(result, null, 2) }
  return {
    output: `[cordisx] Disconnected peer ${result.nodeId} (revocationId=${
      result.revocation.revocationId.slice(0, 16)
    })`,
  }
}
