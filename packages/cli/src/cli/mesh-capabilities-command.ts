import { isValidCapabilityId } from '../mesh/capabilities.js'
import {
  invokeNodeCapabilityViaMesh,
  listNodeCapabilitiesViaMesh,
  type MeshCapabilityInvokeApiResponse,
  type MeshNodeCapabilitiesResponse,
} from '../mesh/http-routes-capabilities.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import { isValidMeshNodeId, type MeshZoneId } from '../mesh/protocol-v1.js'

export interface MeshCapabilitiesCliContext {
  readonly subcommand: 'capabilities' | 'invoke'
  readonly positionals: readonly string[]
  readonly zoneId?: MeshZoneId
  readonly viaNodeId?: string
  readonly paramsJson?: string
  readonly timeoutMs?: number
  readonly jsonOut: boolean
  readonly endpointOverride?: string
  readonly tryDaemonRequest: <T>(input: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    readonly pathname: string
    readonly body?: Record<string, unknown>
    readonly endpointOverride?: string
    readonly strictHttpErrors?: boolean
  }) => Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false }>
  readonly createLocalService: () => MeshNodeService
  readonly createError: (message: string, code?: string) => Error
}

function formatCapabilitiesText(res: MeshNodeCapabilitiesResponse): string {
  const header = [
    `Node: ${res.displayName} (${res.nodeId})${res.isSelf ? ' [local]' : ''}${res.zoneId ? ` zone=${res.zoneId}` : ''}${
      res.cached ? ' [cached]' : ''
    }`,
  ]
  if (res.capabilities.length === 0) {
    header.push('  (no capabilities registered)')
  } else {
    for (const entry of res.capabilities) {
      const status = entry.descriptor.available ? 'available' : 'unavailable'
      const access = entry.effectiveAccessLevel
      const carrier = entry.descriptor.carrier ? ` via=${entry.descriptor.carrier}` : ''
      const zones = entry.policy.allowedSourceZones?.length
        ? ` zones=${entry.policy.allowedSourceZones.join(',')}`
        : ''
      header.push(
        `  - ${entry.descriptor.id} (${entry.descriptor.label}) [${status} · access=${access}${carrier}${zones}]`,
      )
      header.push(`    actions: ${entry.descriptor.actions.join(', ')}`)
    }
  }
  if (res.deviceEndpoints.length > 0) {
    header.push(`Attached endpoints (${res.deviceEndpoints.length}):`)
    for (const ep of res.deviceEndpoints) {
      header.push(
        `  - ${ep.displayName} (${ep.id}) [${ep.deviceClass}/${ep.kind} · carrier=${ep.carrier}${
          ep.capabilityId ? ` · cap=${ep.capabilityId}` : ''
        }]`,
      )
    }
  }
  return header.join('\n')
}

export async function executeMeshCapabilitiesSubcommand(
  ctx: MeshCapabilitiesCliContext,
): Promise<{ readonly output: string }> {
  const { subcommand, positionals, zoneId, viaNodeId, jsonOut, endpointOverride } = ctx

  if (subcommand === 'capabilities') {
    if (positionals.length > 1) {
      throw ctx.createError(
        'Usage: `cordisx mesh capabilities [nodeId] [--zone <zoneId>] [--via <nodeId>] [--json]`',
        'invalid-request',
      )
    }
    const targetNodeId = positionals[0]?.trim() || 'self'
    if (targetNodeId !== 'self' && targetNodeId !== 'local' && !isValidMeshNodeId(targetNodeId)) {
      throw ctx.createError(`Invalid nodeId "${targetNodeId}"`, 'invalid-request')
    }
    const query = new URLSearchParams()
    if (zoneId) query.set('zoneId', zoneId)
    if (viaNodeId) query.set('viaNodeId', viaNodeId)
    const qs = query.toString() ? `?${query.toString()}` : ''
    const pathname = `/api/mesh/nodes/${encodeURIComponent(targetNodeId)}/capabilities${qs}`

    const viaDaemon = await ctx.tryDaemonRequest<MeshNodeCapabilitiesResponse>({
      method: 'GET',
      pathname,
      ...(endpointOverride ? { endpointOverride } : {}),
      strictHttpErrors: true,
    })
    const result = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) {
            throw ctx.createError('Mesh is not initialized; run `cordisx mesh init` or `cordisx mesh join`')
          }
          await service.init()
          const listed = await listNodeCapabilitiesViaMesh({
            service,
            nodeId: targetNodeId,
            ...(zoneId ? { zoneId } : {}),
            ...(viaNodeId ? { viaNodeId } : {}),
          })
          if (!listed.ok) {
            throw ctx.createError(listed.reason, listed.code)
          }
          return listed.data
        } finally {
          await service.close()
        }
      })()

    if (jsonOut) {
      return { output: JSON.stringify(result, null, 2) }
    }
    return { output: formatCapabilitiesText(result) }
  }

  // `cordisx mesh invoke <nodeId> <capabilityId> <action> [--params <json>] [--zone <zoneId>] [--via <nodeId>] [--json]`
  const [rawNodeId, rawCapId, rawAction] = positionals
  if (!rawNodeId || !rawCapId || !rawAction || positionals.length > 3) {
    throw ctx.createError(
      'Usage: `cordisx mesh invoke <nodeId> <capabilityId> <action> [--params <json>] [--zone <zoneId>] [--via <nodeId>] [--json]`',
      'invalid-request',
    )
  }
  const targetNodeId = rawNodeId.trim()
  const capabilityId = rawCapId.trim()
  const action = rawAction.trim()
  if (targetNodeId !== 'self' && targetNodeId !== 'local' && !isValidMeshNodeId(targetNodeId)) {
    throw ctx.createError(`Invalid nodeId "${targetNodeId}"`, 'invalid-request')
  }
  if (!isValidCapabilityId(capabilityId)) {
    throw ctx.createError(`Invalid capabilityId "${capabilityId}"`, 'invalid-request')
  }

  let params: Record<string, unknown> = {}
  if (ctx.paramsJson !== undefined) {
    try {
      const parsed: unknown = JSON.parse(ctx.paramsJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('must be a JSON object')
      }
      params = parsed as Record<string, unknown>
    } catch (error) {
      throw ctx.createError(
        `Invalid --params JSON: ${error instanceof Error ? error.message : String(error)}`,
        'invalid-request',
      )
    }
  }

  const pathname = `/api/mesh/nodes/${encodeURIComponent(targetNodeId)}/capabilities/${
    encodeURIComponent(capabilityId)
  }/invoke`
  const viaDaemon = await ctx.tryDaemonRequest<MeshCapabilityInvokeApiResponse>({
    method: 'POST',
    pathname,
    body: {
      action,
      params,
      ...(zoneId ? { zoneId } : {}),
      ...(viaNodeId ? { viaNodeId } : {}),
      ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    },
    ...(endpointOverride ? { endpointOverride } : {}),
    strictHttpErrors: true,
  })

  const invoked = viaDaemon.ok
    ? viaDaemon.data
    : await (async () => {
      const service = ctx.createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (!existing) {
          throw ctx.createError('Mesh is not initialized; run `cordisx mesh init` or `cordisx mesh join`')
        }
        await service.init()
        const res = await invokeNodeCapabilityViaMesh({
          service,
          nodeId: targetNodeId,
          capabilityId,
          action,
          params,
          ...(zoneId ? { zoneId } : {}),
          ...(viaNodeId ? { viaNodeId } : {}),
          ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        })
        if (!res.ok) {
          throw ctx.createError(res.reason, res.code)
        }
        return res.data
      } finally {
        await service.close()
      }
    })()

  if (!invoked.result.ok) {
    if (jsonOut) {
      return { output: JSON.stringify(invoked, null, 2) }
    }
    throw ctx.createError(
      invoked.result.errorMessage ?? invoked.result.errorCode ?? 'Capability invocation failed',
      invoked.result.errorCode ?? 'capability-failed',
    )
  }

  if (jsonOut) {
    return { output: JSON.stringify(invoked, null, 2) }
  }
  const renderedData = typeof invoked.result.data === 'string'
    ? invoked.result.data
    : JSON.stringify(invoked.result.data ?? { ok: true }, null, 2)
  return {
    output: [
      `[cordisx] ${invoked.nodeId} :: ${invoked.capabilityId}.${invoked.action} (${invoked.result.durationMs ?? 0}ms)`,
      renderedData,
    ].join('\n'),
  }
}
