import { setTimeout as delay } from 'node:timers/promises'
import type { MeshNodeService } from '../mesh/node-service.js'
import { isValidMeshNodeId } from '../mesh/protocol-v1.js'
import {
  isValidHostVersionSpec,
  type MeshFleetUpdateBatch,
  type MeshFleetUpdateStatusResponse,
  type MeshSystemUpdateRequest,
  validateMeshSystemUpdateRequest,
} from '../mesh/system-update.js'

export interface MeshUpdateCliContext {
  readonly rawArgs: readonly string[]
  readonly tryDaemonRequest: <T>(input: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    readonly pathname: string
    readonly body?: Record<string, unknown>
    readonly strictHttpErrors?: boolean
  }) => Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false }>
  readonly createLocalService: () => MeshNodeService
  readonly createError: (message: string, code?: string) => Error
  readonly pollIntervalMs?: number
  readonly maxWaitMs?: number
}

const UPDATE_USAGE =
  'Usage: `cordisx mesh update [--status] [--nodes <csv|all>] [--host [version]] [--plugins <csv|all>] [--no-restart] [--watch] [--profile <id>] [--json]`'

function formatFleetUpdateStatusText(status: MeshFleetUpdateStatusResponse): string {
  const lines = [
    `Latest Host version: ${status.latestHostVersion ?? 'unknown'}`,
    `Nodes (${status.nodes.length}):`,
  ]
  for (const node of status.nodes) {
    const tag = node.isSelf ? ' [self]' : ''
    const support = node.updateSupported
      ? 'ready'
      : `unavailable:${node.unsupportedReason ?? 'unsupported'}`
    const plugins = node.plugins.length > 0
      ? ` plugins=${node.plugins.map(p => `${p.id}@${p.version}`).join(',')}`
      : ''
    const active = node.activeJob ? ` active=${node.activeJob.phase}` : ''
    lines.push(
      `  ${node.nodeId}  ${node.displayName}${tag}  v${node.cordisxVersion}  [${node.health}/${support}]${plugins}${active}`,
    )
  }
  return lines.join('\n')
}

function formatBatchText(batch: MeshFleetUpdateBatch): string {
  const lines = [
    `Batch ${batch.batchId} [${batch.status}] (${batch.nodes.length} node(s)):`,
  ]
  for (const node of batch.nodes) {
    const tag = node.isSelf ? ' [self]' : ''
    const ver = node.targetHostVersion
      ? ` ${node.currentHostVersion ?? '?'} -> ${node.targetHostVersion}`
      : (node.currentHostVersion ? ` v${node.currentHostVersion}` : '')
    const host = node.hostStatus ? ` host=${node.hostStatus}` : ''
    const plugins = node.plugins.length > 0
      ? ` plugins=${node.plugins.map(p => `${p.id}:${p.status}`).join(',')}`
      : ''
    const err = node.error ? ` error=${node.error}` : ''
    lines.push(`  ${node.nodeId}  ${node.displayName}${tag}  [${node.phase}]${ver}${host}${plugins}${err}`)
  }
  return lines.join('\n')
}

function parseMeshUpdateArgs(
  rawArgs: readonly string[],
  createError: (message: string, code?: string) => Error,
): {
  readonly statusMode: boolean
  readonly jsonOut: boolean
  readonly watch: boolean
  readonly nodesRaw?: string
  readonly updateHost: boolean
  readonly hostVersion?: string
  readonly updatePlugins?: boolean | readonly string[]
  readonly restartService: boolean
} {
  let statusMode = false
  let jsonOut = false
  let watch = false
  let nodesRaw: string | undefined
  let updateHost = false
  let hostVersion: string | undefined
  let updatePlugins: boolean | readonly string[] | undefined
  let restartService = true

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i]!
    if (arg === '--json') {
      jsonOut = true
    } else if (arg === '--status') {
      statusMode = true
    } else if (arg === '--watch') {
      watch = true
    } else if (arg === '--no-restart') {
      restartService = false
    } else if (arg === '--profile') {
      const next = rawArgs[i + 1]
      if (!next || next.startsWith('--')) throw createError('Missing value for --profile', 'invalid-request')
      i += 1
    } else if (arg === '--nodes') {
      const next = rawArgs[i + 1]
      if (!next || next.startsWith('--')) throw createError('Missing value for --nodes', 'invalid-request')
      nodesRaw = next.trim()
      i += 1
    } else if (arg === '--host') {
      updateHost = true
      const next = rawArgs[i + 1]
      if (next && !next.startsWith('--')) {
        if (!isValidHostVersionSpec(next.trim())) {
          throw createError(`Invalid --host version "${next}" (expected latest or semver)`, 'invalid-request')
        }
        hostVersion = next.trim()
        i += 1
      }
    } else if (arg === '--plugins') {
      const next = rawArgs[i + 1]
      if (!next || next.startsWith('--')) {
        updatePlugins = true
      } else {
        const trimmed = next.trim()
        if (trimmed === 'all' || trimmed === '*') {
          updatePlugins = true
        } else {
          updatePlugins = trimmed.split(',').map(s => s.trim()).filter(Boolean)
        }
        i += 1
      }
    } else if (arg === '--help' || arg === '-h') {
      throw createError(UPDATE_USAGE, 'help')
    } else {
      throw createError(`Unknown option for \`cordisx mesh update\`: ${arg}\n${UPDATE_USAGE}`, 'invalid-request')
    }
  }

  return {
    statusMode,
    jsonOut,
    watch,
    ...(nodesRaw !== undefined ? { nodesRaw } : {}),
    updateHost,
    ...(hostVersion !== undefined ? { hostVersion } : {}),
    ...(updatePlugins !== undefined ? { updatePlugins } : {}),
    restartService,
  }
}

export async function executeMeshUpdateSubcommand(
  ctx: MeshUpdateCliContext,
): Promise<{ readonly output: string }> {
  const parsed = parseMeshUpdateArgs(ctx.rawArgs, ctx.createError)
  if (parsed.statusMode) {
    const viaDaemon = await ctx.tryDaemonRequest<MeshFleetUpdateStatusResponse>({
      method: 'GET',
      pathname: '/api/mesh/updates/status',
    })
    const status = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) throw ctx.createError('Mesh is not initialized')
          await service.init()
          return await service.fleetUpdate.getFleetStatus(service)
        } finally {
          await service.close()
        }
      })()
    return {
      output: parsed.jsonOut ? JSON.stringify(status, null, 2) : formatFleetUpdateStatusText(status),
    }
  }

  if (!parsed.nodesRaw) {
    throw ctx.createError(UPDATE_USAGE, 'invalid-request')
  }

  const requestCandidate: MeshSystemUpdateRequest = {
    updateHost: parsed.updateHost,
    ...(parsed.hostVersion ? { hostVersion: parsed.hostVersion } : {}),
    ...(parsed.updatePlugins !== undefined ? { updatePlugins: parsed.updatePlugins } : {}),
    restartService: parsed.restartService,
  }
  const validated = validateMeshSystemUpdateRequest(requestCandidate)
  if (!validated.ok) {
    throw ctx.createError(`Invalid update request (${validated.reason}).\n${UPDATE_USAGE}`, 'invalid-request')
  }

  const isAll = parsed.nodesRaw === 'all' || parsed.nodesRaw === '*'
  let targetNodeIds: string[] = []
  if (!isAll) {
    targetNodeIds = [...new Set(parsed.nodesRaw.split(',').map(s => s.trim()).filter(Boolean))]
    if (targetNodeIds.length === 0 || targetNodeIds.some(id => !isValidMeshNodeId(id))) {
      throw ctx.createError(
        `Invalid --nodes value "${parsed.nodesRaw}" (expected "all" or comma-separated node_<24hex> IDs)`,
        'invalid-request',
      )
    }
  }

  const viaDaemonStatus = isAll
    ? await ctx.tryDaemonRequest<MeshFleetUpdateStatusResponse>({
      method: 'GET',
      pathname: '/api/mesh/updates/status',
    })
    : ({ ok: false } as const)

  if (isAll && viaDaemonStatus.ok) {
    targetNodeIds = viaDaemonStatus.data.nodes
      .filter(n => n.health !== 'offline' && n.updateSupported)
      .map(n => n.nodeId)
    if (targetNodeIds.length === 0) {
      throw ctx.createError('No online update-capable Mesh nodes found', 'no-targets')
    }
  }

  const daemonRun = !isAll || viaDaemonStatus.ok
    ? await ctx.tryDaemonRequest<{ readonly ok: true; readonly batch: MeshFleetUpdateBatch }>({
      method: 'POST',
      pathname: '/api/mesh/updates/run',
      body: {
        nodeIds: targetNodeIds,
        ...validated.request,
      },
      strictHttpErrors: true,
    })
    : ({ ok: false } as const)

  let batch: MeshFleetUpdateBatch
  let localService: MeshNodeService | undefined
  try {
    if (daemonRun.ok) {
      batch = daemonRun.data.batch
    } else {
      localService = ctx.createLocalService()
      const existing = await localService.identityStore.load()
      if (!existing) throw ctx.createError('Mesh is not initialized')
      await localService.init()
      if (isAll) {
        const fleetStatus = await localService.fleetUpdate.getFleetStatus(localService)
        targetNodeIds = fleetStatus.nodes
          .filter(n => n.health !== 'offline' && n.updateSupported)
          .map(n => n.nodeId)
        if (targetNodeIds.length === 0) {
          throw ctx.createError('No online update-capable Mesh nodes found', 'no-targets')
        }
      }
      const started = await localService.fleetUpdate.startBatch(localService, {
        nodeIds: targetNodeIds,
        request: validated.request,
      })
      if (!started.ok) throw ctx.createError(`Failed to start update batch: ${started.reason}`, 'invalid-request')
      batch = started.batch
    }

    if (parsed.watch) {
      const pollMs = ctx.pollIntervalMs ?? 2_000
      const deadline = Date.now() + (ctx.maxWaitMs ?? 10 * 60_000)
      while (batch.status === 'running' && Date.now() < deadline) {
        await delay(pollMs)
        if (daemonRun.ok) {
          const polled = await ctx.tryDaemonRequest<{ readonly ok: true; readonly batch: MeshFleetUpdateBatch }>({
            method: 'GET',
            pathname: `/api/mesh/updates/batches/${encodeURIComponent(batch.batchId)}`,
          })
          if (polled.ok) batch = polled.data.batch
        } else if (localService) {
          const polled = await localService.fleetUpdate.getBatch(localService, batch.batchId)
          if (polled) batch = polled
        }
      }
    }
  } finally {
    await localService?.close()
  }

  return {
    output: parsed.jsonOut ? JSON.stringify({ ok: true, batch }, null, 2) : formatBatchText(batch),
  }
}
