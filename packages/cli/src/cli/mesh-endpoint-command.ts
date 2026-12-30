import type { MeshNodeService } from '../mesh/node-service.js'
import {
  isValidMeshEndpoint,
  isValidMeshNodeId,
  type MeshEndpoint,
  type MeshStatusResponse,
  type MeshTransport,
  type MeshZoneId,
} from '../mesh/protocol-v1.js'

export const MESH_COMMAND_HELP = `Usage:
  cordisx mesh init [--name <name>] [--groups <csv>] [--zone <zoneId>] [--json]
  cordisx mesh invite [--ttl <dur>] [--groups <csv>] [--endpoint <url>] [--zone <zoneId>] [--direction <dir>] [--export-scopes <csv>] [--relay-membership <true|false>] [--max-delegated-hops <n>] [--profile <id>] [--json]
  cordisx mesh join <token> [--name <name>] [--endpoint <url>] [--groups <csv>] [--zone <zoneId>] [--direction <dir>] [--export-scopes <csv>] [--relay-membership <true|false>] [--max-delegated-hops <n>] [--profile <id>] [--json]
  cordisx mesh peers [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh status [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh zones [--profile <id>] [--json]
  cordisx mesh policy show <nodeId> [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh policy set <nodeId> --zone <zoneId> [--direction <dir>] [--export-scopes <csv>] [--relay-membership <true|false>] [--max-delegated-hops <n>] [--profile <id>] [--json]
  cordisx mesh endpoint <set|clear> <nodeId> [url...] [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh sync status [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh sync publish [--file <path>] [--core <json>] [--plugins <json>] [--runtimes <json>] [--locked <csv>] [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh sync plan [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh sync apply [--zone <zoneId>] [--rollback] [--profile <id>] [--json]
  cordisx mesh topology show [--zone <zoneId>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology invite [--zone <zoneId>] [--direction <dir>] [--relay <true|false>] [--export <scopes>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology connect <token> [--device <kind>] [--transport <kind>] [--direction <dir>] [--relay <true|false>] [--export <scopes>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology link <nodeId> [--zone <zoneId>] [--direction <dir>] [--relay <true|false>] [--export <scopes>] [--device <kind>] [--transport <kind>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology disconnect <nodeId> [--zone <zoneId>] [--reason <text>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh capabilities [nodeId] [--zone <zoneId>] [--via <nodeId>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh invoke <nodeId> <capabilityId> <action> [--params <json>] [--zone <zoneId>] [--via <nodeId>] [--timeout <ms>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh discover-ssh [--profile <id>] [--json]
  cordisx mesh update --status [--profile <id>] [--json]
  cordisx mesh update --nodes <csv|all> [--host [version]] [--plugins <csv|all>] [--no-restart] [--watch] [--profile <id>] [--json]
  cordisx mesh revoke <nodeId> [--zone <zoneId>] [--reason <text>] [--profile <id>] [--json]

Symmetric Peer-to-Peer Mesh management (@cordisx/protocol/mesh/v1).`

export function formatMeshPeersText(status: MeshStatusResponse): string {
  if (status.peers.length === 0) {
    return `[cordisx] No paired Mesh peers (self=${status.self.nodeId}).`
  }
  return status.peers
    .map(peer => {
      const groupsBadge = peer.groups.length > 0 ? ` groups=${peer.groups.join(',')}` : ''
      const policy = status.peerLinkPolicies?.[peer.nodeId]
      const zoneBadge = policy
        ? ` zone=${policy.zoneId}(${policy.controlDirection})`
        : (peer.zoneId ? ` zone=${peer.zoneId}` : '')
      const overrides = status.peerEndpointOverrides?.[peer.nodeId]
      const url = peer.endpoints[0]?.url ?? '-'
      const overrideBadge = overrides && overrides.length > 0 ? ' [override]' : ''
      return `${peer.nodeId}  ${peer.displayName}  [${peer.health}]${zoneBadge}${groupsBadge}  sessions=${peer.activeSessionCount}  endpoint=${url}${overrideBadge}`
    })
    .join('\n')
}

export function formatMeshStatusText(status: MeshStatusResponse): string {
  const onlineCount = status.peers.filter(p => p.health !== 'offline').length
  const overrideCount = Object.keys(status.peerEndpointOverrides ?? {}).length
  return [
    `Mesh: ${status.meshId}${status.zoneId ? ` (${status.zoneId})` : ''}`,
    `Self: ${status.self.nodeId} (${status.self.displayName}) [${status.self.health}]`,
    ...(status.zones && status.zones.length > 0 ? [`Zones: ${status.zones.map(z => z.zoneId).join(', ')}`] : []),
    `Peers: ${status.peers.length} total (${onlineCount} online, ${status.peers.length - onlineCount} offline)`,
    ...(overrideCount > 0 ? [`Endpoint overrides: ${overrideCount} peer(s)`] : []),
    `Revoked: ${status.revokedNodeIds.length}`,
  ].join('\n')
}

export interface MeshEndpointCliContext {
  readonly positionals: readonly string[]
  readonly zoneId?: MeshZoneId
  readonly jsonOut: boolean
  readonly tryDaemonRequest: <T>(input: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    readonly pathname: string
    readonly body?: Record<string, unknown>
    readonly strictHttpErrors?: boolean
  }) => Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false }>
  readonly createLocalService: () => MeshNodeService
  readonly createError: (message: string, code?: string) => Error
}

const USAGE = 'Usage: `cordisx mesh endpoint <set|clear> <nodeId> [url...] [--zone <zoneId>] [--profile <id>] [--json]`'

function inferMeshTransport(url: string): MeshTransport {
  if (url.startsWith('https://') || url.startsWith('wss://')) return 'https'
  if (url.startsWith('ssh://')) return 'ssh-tunnel'
  return 'lan-http'
}

export function parseMeshEndpointOverrideUrls(
  urls: readonly string[],
  createError: (message: string, code?: string) => Error,
): readonly MeshEndpoint[] {
  const out: MeshEndpoint[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    const trimmed = raw.trim().replace(/\/+$/u, '')
    const candidate: MeshEndpoint = {
      transport: inferMeshTransport(trimmed),
      url: trimmed,
      priority: out.length,
    }
    if (!isValidMeshEndpoint(candidate)) {
      throw createError(
        `Invalid endpoint URL "${raw}" (expected http://, https://, ws://, wss://, or ssh:// URL)`,
        'invalid-request',
      )
    }
    if (seen.has(candidate.url)) continue
    seen.add(candidate.url)
    out.push(candidate)
  }
  return out
}

export async function executeMeshEndpointSubcommand(
  ctx: MeshEndpointCliContext,
): Promise<{ readonly output: string }> {
  const action = ctx.positionals[0]
  const targetNodeId = ctx.positionals[1]
  if ((action !== 'set' && action !== 'clear') || !targetNodeId || !isValidMeshNodeId(targetNodeId)) {
    throw ctx.createError(USAGE, 'invalid-request')
  }

  if (action === 'clear') {
    if (ctx.positionals.length > 2) {
      throw ctx.createError('`cordisx mesh endpoint clear <nodeId>` does not accept URL arguments', 'invalid-request')
    }
    const viaDaemon = await ctx.tryDaemonRequest<{
      readonly ok: true
      readonly nodeId: string
      readonly endpointOverrides: readonly MeshEndpoint[] | null
    }>({
      method: 'POST',
      pathname: '/api/mesh/endpoint',
      body: {
        action: 'clear',
        nodeId: targetNodeId,
        ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
      },
    })
    if (!viaDaemon.ok) {
      const service = ctx.createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (!existing) throw ctx.createError('Mesh is not initialized')
        await service.init()
        await service.setPeerEndpointOverrides(targetNodeId, undefined, ctx.zoneId)
      } finally {
        await service.close()
      }
    }
    if (ctx.jsonOut) {
      return { output: JSON.stringify({ ok: true, nodeId: targetNodeId, endpointOverrides: null }, null, 2) }
    }
    return {
      output: `[cordisx] Cleared endpoint overrides for ${targetNodeId} (reverted to advertised endpoints)`,
    }
  }

  const rawUrls = ctx.positionals.slice(2)
  if (rawUrls.length === 0) {
    throw ctx.createError(
      '`cordisx mesh endpoint set <nodeId> <url...>` requires at least one endpoint URL',
      'invalid-request',
    )
  }
  const endpoints = parseMeshEndpointOverrideUrls(rawUrls, ctx.createError)

  const viaDaemon = await ctx.tryDaemonRequest<{
    readonly ok: true
    readonly nodeId: string
    readonly endpointOverrides: readonly MeshEndpoint[] | null
  }>({
    method: 'POST',
    pathname: '/api/mesh/endpoint',
    body: {
      action: 'set',
      nodeId: targetNodeId,
      endpoints,
      ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
    },
  })
  const saved = viaDaemon.ok
    ? (viaDaemon.data.endpointOverrides ?? endpoints)
    : await (async () => {
      const service = ctx.createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (!existing) throw ctx.createError('Mesh is not initialized')
        await service.init()
        return (await service.setPeerEndpointOverrides(targetNodeId, endpoints, ctx.zoneId)) ?? endpoints
      } finally {
        await service.close()
      }
    })()

  if (ctx.jsonOut) {
    return { output: JSON.stringify({ ok: true, nodeId: targetNodeId, endpointOverrides: saved }, null, 2) }
  }
  return {
    output: `[cordisx] Pinned endpoint override(s) for ${targetNodeId}: ${saved.map(ep => ep.url).join(', ')}`,
  }
}
