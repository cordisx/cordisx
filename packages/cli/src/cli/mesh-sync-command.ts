import { readFile } from 'node:fs/promises'
import type {
  MeshDesiredStateApplyResult,
  MeshDesiredStatePlan,
  MeshDesiredStatePublishResult,
  MeshDesiredStateZoneStatus,
  MeshNodeLocalOverrides,
} from '../mesh/desired-state-types.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import type { PublishDesiredStateInput } from '../mesh/phase2-coordinator.js'
import type { MeshZoneId } from '../mesh/protocol-v1.js'

export interface MeshSyncCliContext {
  readonly positionals: readonly string[]
  readonly zoneId?: MeshZoneId
  readonly jsonOut: boolean
  readonly filePath?: string
  readonly coreJson?: string
  readonly pluginsJson?: string
  readonly runtimesJson?: string
  readonly lockedKeysCsv?: string
  readonly rollbackFlag: boolean
  readonly tryDaemonRequest: <T>(input: {
    readonly method: 'GET' | 'POST'
    readonly pathname: string
    readonly body?: Record<string, unknown>
  }) => Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false }>
  readonly createLocalService: () => MeshNodeService
  readonly createError: (message: string, code?: string) => Error
}

function parseJsonArg<T>(raw: string, flag: string, createError: (msg: string, code?: string) => Error): T {
  try {
    return JSON.parse(raw) as T
  } catch (error) {
    throw createError(
      `Invalid JSON for ${flag}: ${error instanceof Error ? error.message : String(error)}`,
      'invalid-request',
    )
  }
}

export async function executeMeshSyncSubcommand(ctx: MeshSyncCliContext): Promise<{ readonly output: string }> {
  const action = ctx.positionals[0]
  if (action !== 'status' && action !== 'publish' && action !== 'plan' && action !== 'apply') {
    throw ctx.createError(
      'Usage: `cordisx mesh sync status|publish|plan|apply [--zone <zoneId>] [--file <path>] [--locked <csv>] [--json]`',
      'invalid-request',
    )
  }

  const zoneQuery = ctx.zoneId ? `?zoneId=${encodeURIComponent(ctx.zoneId)}` : ''

  if (action === 'status') {
    const viaDaemon = await ctx.tryDaemonRequest<{
      readonly ok: true
      readonly zones: readonly MeshDesiredStateZoneStatus[]
      readonly localOverrides: MeshNodeLocalOverrides
    }>({
      method: 'GET',
      pathname: `/api/mesh/sync/status${zoneQuery}`,
    })
    const status = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) {
            throw ctx.createError('Mesh is not initialized; run `cordisx mesh init` or `cordisx mesh join`')
          }
          await service.init()
          const result = await service.phase2.getSyncStatus(ctx.zoneId)
          return { ok: true as const, ...result }
        } finally {
          await service.close()
        }
      })()

    if (ctx.jsonOut) {
      return { output: JSON.stringify(status, null, 2) }
    }
    if (status.zones.length === 0) {
      return { output: '[cordisx] No Mesh zones available for desired-state sync.' }
    }
    const lines = status.zones.map(z =>
      `${z.zoneId}  status=${z.status}  rev=${z.latestRevision}  applied=${z.appliedRevision}  drift=${z.driftCount}  locked=${z.lockedKeys.length}  rollback=${
        z.hasRollbackSnapshot ? 'ready' : 'none'
      }`
    )
    return { output: lines.join('\n') }
  }

  if (action === 'publish') {
    let fileDoc: Record<string, unknown> = {}
    if (ctx.filePath) {
      const raw = await readFile(ctx.filePath, 'utf8')
      fileDoc = parseJsonArg<Record<string, unknown>>(raw, '--file', ctx.createError)
    }
    const core = ctx.coreJson
      ? parseJsonArg<PublishDesiredStateInput['core']>(ctx.coreJson, '--core', ctx.createError)
      : (fileDoc.core as PublishDesiredStateInput['core'] | undefined)
    const plugins = ctx.pluginsJson
      ? parseJsonArg<PublishDesiredStateInput['plugins']>(ctx.pluginsJson, '--plugins', ctx.createError)
      : (fileDoc.plugins as PublishDesiredStateInput['plugins'] | undefined)
    const runtimes = ctx.runtimesJson
      ? parseJsonArg<PublishDesiredStateInput['runtimes']>(ctx.runtimesJson, '--runtimes', ctx.createError)
      : (fileDoc.runtimes as PublishDesiredStateInput['runtimes'] | undefined)
    const lockedKeys = ctx.lockedKeysCsv !== undefined
      ? ctx.lockedKeysCsv.split(',').map(s => s.trim()).filter(Boolean)
      : Array.isArray(fileDoc.lockedKeys)
      ? fileDoc.lockedKeys.filter((k): k is string => typeof k === 'string')
      : undefined
    const groupOverrides = fileDoc.groupOverrides as PublishDesiredStateInput['groupOverrides'] | undefined
    const nodeOverrides = fileDoc.nodeOverrides as PublishDesiredStateInput['nodeOverrides'] | undefined

    const payloadBody: Record<string, unknown> = {
      ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}),
      ...(lockedKeys ? { lockedKeys } : {}),
      ...(core ? { core } : {}),
      ...(plugins ? { plugins } : {}),
      ...(runtimes ? { runtimes } : {}),
      ...(groupOverrides ? { groupOverrides } : {}),
      ...(nodeOverrides ? { nodeOverrides } : {}),
    }

    const viaDaemon = await ctx.tryDaemonRequest<MeshDesiredStatePublishResult>({
      method: 'POST',
      pathname: '/api/mesh/sync/publish',
      body: payloadBody,
    })
    const published = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) {
            throw ctx.createError('Mesh is not initialized; run `cordisx mesh init` or `cordisx mesh join`')
          }
          await service.init()
          return await service.phase2.publishDesiredState(payloadBody as PublishDesiredStateInput)
        } finally {
          await service.close()
        }
      })()

    if (ctx.jsonOut) {
      return { output: JSON.stringify(published, null, 2) }
    }
    return {
      output: [
        `[cordisx] Published desired state for ${published.zoneId} (rev=${published.manifest.revision})`,
        `  signer:      ${published.manifest.signerNodeId}`,
        `  contentHash: ${published.manifest.contentHash.slice(0, 16)}`,
        `  propagated:  ${published.propagatedPeers.length} peer(s)`,
      ].join('\n'),
    }
  }

  if (action === 'plan') {
    const viaDaemon = await ctx.tryDaemonRequest<{
      readonly ok: true
      readonly plans: readonly MeshDesiredStatePlan[]
    }>({
      method: 'POST',
      pathname: '/api/mesh/sync/plan',
      body: { ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}) },
    })
    const result = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) throw ctx.createError('Mesh is not initialized')
          await service.init()
          const plans = await service.phase2.planDesiredState(ctx.zoneId)
          return { ok: true as const, plans }
        } finally {
          await service.close()
        }
      })()

    if (ctx.jsonOut) {
      return { output: JSON.stringify(result, null, 2) }
    }
    const lines: string[] = []
    for (const plan of result.plans) {
      lines.push(
        `Zone ${plan.zoneId}: status=${plan.status} applied=${plan.appliedRevision} target=${plan.targetRevision} drift=${plan.driftCount}`,
      )
      for (const diff of plan.diffs) {
        const prefix = diff.action === 'add'
          ? '+'
          : diff.action === 'remove'
          ? '-'
          : diff.action === 'update'
          ? '~'
          : diff.action === 'locked'
          ? '!'
          : '·'
        lines.push(`  ${prefix} [${diff.sourceLayer}] ${diff.path}${diff.reason ? ` (${diff.reason})` : ''}`)
      }
    }
    return { output: lines.join('\n') || '[cordisx] No desired-state plans available.' }
  }

  // apply (or --rollback)
  if (ctx.rollbackFlag) {
    const viaDaemon = await ctx.tryDaemonRequest<{
      readonly ok: true
      readonly zoneId: MeshZoneId
      readonly restoredRevision: number
      readonly snapshotId: string
    }>({
      method: 'POST',
      pathname: '/api/mesh/sync/rollback',
      body: { ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}) },
    })
    const rolled = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = ctx.createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) throw ctx.createError('Mesh is not initialized')
          await service.init()
          return await service.phase2.rollbackDesiredState(ctx.zoneId)
        } finally {
          await service.close()
        }
      })()
    if (ctx.jsonOut) return { output: JSON.stringify(rolled, null, 2) }
    return {
      output:
        `[cordisx] Rolled back ${rolled.zoneId} to rev=${rolled.restoredRevision} (snapshot=${rolled.snapshotId})`,
    }
  }

  const viaDaemon = await ctx.tryDaemonRequest<MeshDesiredStateApplyResult>({
    method: 'POST',
    pathname: '/api/mesh/sync/apply',
    body: { ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}) },
  })
  const applied = viaDaemon.ok
    ? viaDaemon.data
    : await (async () => {
      const service = ctx.createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (!existing) throw ctx.createError('Mesh is not initialized')
        await service.init()
        return await service.phase2.applyDesiredState({ ...(ctx.zoneId ? { zoneId: ctx.zoneId } : {}) })
      } finally {
        await service.close()
      }
    })()

  if (ctx.jsonOut) {
    return { output: JSON.stringify(applied, null, 2) }
  }
  return {
    output: [
      `[cordisx] Applied desired state for ${applied.zoneId} (rev=${applied.appliedRevision})`,
      `  changes:  ${applied.appliedChanges}`,
      `  rollback: ${applied.rollbackSnapshotId}`,
    ].join('\n'),
  }
}
