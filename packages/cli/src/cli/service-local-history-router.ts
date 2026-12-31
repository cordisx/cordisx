import { randomUUID } from 'node:crypto'
import type {
  CordisXChannelTaskProjection,
  CordisXPlatformCapability,
  CordisXPlatformResult,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskReadInput,
  CordisXTasksListInput,
} from '../contracts.js'
import { formatTaskId } from '../control-plane/contracts.js'
import {
  buildTimelineIndexFromTurns,
  type LocalMultiRuntimeHistoryCatalog,
  paginateInMemoryTurns,
} from '../local-history/index.js'
import type { PlatformSessionAction } from '../platform-session-actions.js'
import { parseMeshProviderId } from '../mesh/protocol-v1.js'
import { failure } from '../providers/fleet-results.js'
import { readPersistedLocalAcpSessions } from '../providers/local-acp-retained.js'
import { readRuntimeDefaultExecutionPolicy } from '../providers/runtime-default-execution-policy.js'
import type { CordisXExactProviderAdapter } from '../renderer/platform/platform-service.js'
import { resolveMeshReadProviderId } from './service-runtime-model-catalog.js'

const LARGE_TRANSCRIPT_THRESHOLD_BYTES = 512 * 1024
const SAFE_RPC_PROJECTION_BYTES = 360 * 1024
const LIVE_CONNECTION_PROBE_TIMEOUT_MS = 1_500
const MESH_LIST_FIRST_PAINT_BUDGET_MS = 1_500

export type LiveConnectionState = 'ready' | 'resume-required'

export function createCodexLocalHistoryHooks(input: {
  readonly isClosed: () => boolean
  readonly getFleet: () => { providerStatuses(): readonly { providerId: string; state: string }[] } | undefined
  readonly sessionActions: () => readonly PlatformSessionAction[] | undefined
  readonly isPairedWorkspace: (providerId: string) => boolean
  readonly hasBackendInstance: () => boolean
  readonly readThreadMetadata: (threadId: string) => Promise<unknown>
}) {
  return {
    liveControlActions: (session: {
      readonly ref: { readonly providerId: string }
      readonly runtimeId?: string
      readonly runtime?: string
    }) => {
      const fleet = input.getFleet()
      const actions = input.sessionActions()
      if (input.isClosed() || !fleet || !actions?.length) return undefined
      if (session.runtimeId !== 'codex' && session.runtime !== 'codex') return undefined
      if (input.isPairedWorkspace(session.ref.providerId) || parseMeshProviderId(session.ref.providerId) !== null) {
        return undefined
      }
      return fleet.providerStatuses().some(
          status => status.providerId === session.ref.providerId && status.state === 'ready',
        )
        ? actions
        : undefined
    },
    liveConnectionState: (session: CordisXSessionProjection) =>
      probeCodexLiveConnectionState({
        session,
        closed: input.isClosed(),
        isPairedWorkspace: input.isPairedWorkspace,
        hasBackendInstance: input.hasBackendInstance,
        readThreadMetadata: input.readThreadMetadata,
      }),
  }
}

export async function probeCodexLiveConnectionState(input: {
  readonly session: CordisXSessionProjection
  readonly closed: boolean
  readonly isPairedWorkspace: (providerId: string) => boolean
  readonly hasBackendInstance: () => boolean
  readonly readThreadMetadata: (threadId: string) => Promise<unknown>
}): Promise<LiveConnectionState | undefined> {
  if (input.closed || !input.hasBackendInstance()) return undefined
  if (input.session.runtimeId !== 'codex' && input.session.runtime !== 'codex') return undefined
  if (
    input.isPairedWorkspace(input.session.ref.providerId) || parseMeshProviderId(input.session.ref.providerId) !== null
  ) {
    return undefined
  }
  try {
    const response = await input.readThreadMetadata(input.session.ref.remoteSessionId)
    const thread = response && typeof response === 'object' && !Array.isArray(response)
      ? (response as { thread?: unknown }).thread
      : undefined
    if (!thread || typeof thread !== 'object' || Array.isArray(thread)) return undefined
    const record = thread as { id?: unknown; status?: unknown }
    if (record.id !== input.session.ref.remoteSessionId) return undefined
    const status = record.status && typeof record.status === 'object' && !Array.isArray(record.status)
      ? (record.status as { type?: unknown }).type
      : undefined
    if (status === 'notLoaded') return 'resume-required'
    if (status === 'idle' || status === 'active') return 'ready'
    return undefined
  } catch {
    return undefined
  }
}

export function mergeLocalHistoryStatus(
  localHistory: LocalMultiRuntimeHistoryCatalog | undefined,
  closed: boolean,
  capabilities: readonly CordisXPlatformCapability[],
  mode: 'unavailable' | 'read-only' | 'read-write',
): {
  readonly capabilities: readonly CordisXPlatformCapability[]
  readonly mode: 'unavailable' | 'read-only' | 'read-write'
} {
  if (!localHistory || closed) return { capabilities, mode }
  const merged = [...new Set<CordisXPlatformCapability>([...capabilities, 'tasks.catalog.read', 'tasks.content.read'])]
  return {
    capabilities: merged,
    mode: mode === 'unavailable' ? 'read-only' : mode,
  }
}

export async function listTasksViaLocalHistory(input: {
  readonly localHistory: LocalMultiRuntimeHistoryCatalog
  readonly query: CordisXTasksListInput
  readonly externalSummaries: () => readonly CordisXSessionSummary[]
  readonly shadowedAgyNativeIds?: ReadonlySet<string>
  readonly activeMeshProviderIds?: () => readonly string[]
  readonly warmFleetInBackground: () => void
  readonly fallbackList: (query: CordisXTasksListInput) => Promise<CordisXPlatformResult<CordisXSessionPage>>
}): Promise<CordisXPlatformResult<CordisXSessionPage>> {
  const requestedProviderIds = input.query.providerIds
  const requestedNodeIds = input.query.nodeIds
  const hasNodeFilter = requestedNodeIds !== undefined && requestedNodeIds.length > 0
  const nodeIncludeLocal = hasNodeFilter && requestedNodeIds.includes('local')
  const nodeRemoteSet = hasNodeFilter
    ? new Set(requestedNodeIds.filter(id => id !== 'local'))
    : undefined
  const requestedMeshOnly = (requestedProviderIds !== undefined
    && requestedProviderIds.length > 0
    && requestedProviderIds.every(id => parseMeshProviderId(id) !== null))
    || (hasNodeFilter && !nodeIncludeLocal && (nodeRemoteSet?.size ?? 0) > 0)
  if (requestedMeshOnly) {
    const activeMeshIds = input.activeMeshProviderIds?.() ?? []
    if (activeMeshIds.length > 0) {
      const activeMeshSet = new Set(activeMeshIds)
      const meshStatuses = activeMeshIds.map(providerId => ({ providerId, state: 'ready' }))
      const baseMeshCandidates = requestedProviderIds?.length
        ? requestedProviderIds
          .map(id => resolveMeshReadProviderId(id, meshStatuses))
          .filter(id => activeMeshSet.has(id))
        : activeMeshIds
      const resolvedActiveIds = [
        ...new Set(
          baseMeshCandidates.filter(id => {
            if (!nodeRemoteSet) return true
            const peerNodeId = parseMeshProviderId(id)?.nodeId
            return peerNodeId !== undefined && nodeRemoteSet.has(peerNodeId)
          }),
        ),
      ]
      if (resolvedActiveIds.length > 0) {
        const { nodeIds: _n, ...restQuery } = input.query
        return await input.fallbackList({ ...restQuery, providerIds: resolvedActiveIds })
      }
      const { cursor: _cursor, ...queryWithoutCursor } = input.query
      return {
        ok: true,
        value: {
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          query: queryWithoutCursor,
          snapshotId: randomUUID(),
          sessions: [],
          totalCount: 0,
        },
      }
    }
    if (hasNodeFilter && !nodeIncludeLocal) {
      const { cursor: _cursor, ...queryWithoutCursor } = input.query
      return {
        ok: true,
        value: {
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          query: queryWithoutCursor,
          snapshotId: randomUUID(),
          sessions: [],
          totalCount: 0,
        },
      }
    }
    return await input.fallbackList(input.query)
  }
  input.warmFleetInBackground()
  const activeMeshIds = input.activeMeshProviderIds?.() ?? []
  const meshStatuses = activeMeshIds.map(providerId => ({ providerId, state: 'ready' }))
  const requestedResolved = input.query.providerIds?.length
    ? new Set(input.query.providerIds.map(id => resolveMeshReadProviderId(id, meshStatuses)))
    : undefined
  const meshProviderIds = hasNodeFilter && nodeIncludeLocal && (nodeRemoteSet?.size ?? 0) === 0
    ? []
    : activeMeshIds.filter(id => {
      if (requestedResolved && !requestedResolved.has(id)) return false
      if (nodeRemoteSet) {
        const peerNodeId = parseMeshProviderId(id)?.nodeId
        if (!peerNodeId || !nodeRemoteSet.has(peerNodeId)) return false
      }
      return true
    })
  let meshSummaries: readonly CordisXSessionSummary[] = []
  const meshNativeGroups: NonNullable<CordisXSessionPage['nativeGroups']>[number][] = []
  const meshNativeProjects: NonNullable<CordisXSessionPage['nativeProjects']>[number][] = []
  if (meshProviderIds.length > 0 && input.query.cursor === undefined) {
    const byPeer = new Map<string, string[]>()
    for (const providerId of meshProviderIds) {
      const peerNodeId = parseMeshProviderId(providerId)?.nodeId ?? providerId
      const group = byPeer.get(peerNodeId)
      if (group) group.push(providerId)
      else byPeer.set(peerNodeId, [providerId])
    }
    const settled = await Promise.allSettled(
      [...byPeer.values()].map(providerIds => {
        const peerListPromise = input.fallbackList({
          ...input.query,
          providerIds,
        })
        let timer: ReturnType<typeof setTimeout> | undefined
        return Promise.race([
          peerListPromise.finally(() => {
            if (timer !== undefined) clearTimeout(timer)
          }),
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), MESH_LIST_FIRST_PAINT_BUDGET_MS)
            timer.unref?.()
          }),
        ])
      }),
    )
    const seen = new Set<string>()
    const deduped: CordisXSessionSummary[] = []
    for (const result of settled) {
      if (result.status !== 'fulfilled' || !result.value?.ok) continue
      if (result.value.value.nativeGroups?.length) meshNativeGroups.push(...result.value.value.nativeGroups)
      if (result.value.value.nativeProjects?.length) meshNativeProjects.push(...result.value.value.nativeProjects)
      for (const session of result.value.value.sessions) {
        const key = `${session.ref.providerId}\0${session.ref.remoteSessionId}`
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(session)
      }
    }
    meshSummaries = deduped
  }
  const page = await input.localHistory.list(
    input.query,
    [...input.externalSummaries(), ...meshSummaries],
    input.shadowedAgyNativeIds,
    meshNativeGroups.length > 0 || meshNativeProjects.length > 0
      ? { nativeGroups: meshNativeGroups, nativeProjects: meshNativeProjects }
      : undefined,
  )
  if (
    page.ok
    && (page.value.totalCount ?? page.value.sessions.length) === 0
    && input.query.cursor === undefined
    && input.query.searchTerm === undefined
  ) {
    const fallback = await input.fallbackList(input.query).catch(() => undefined)
    if (fallback?.ok && fallback.value.sessions.length > 0) {
      return {
        ok: true,
        value: {
          ...fallback.value,
          sessions: fallback.value.sessions.map(s => input.localHistory.enrichSummary(s)),
        },
      }
    }
  }
  return page
}

async function withDefaultExecutionPolicy(
  result: CordisXPlatformResult<CordisXSessionProjection>,
): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
  if (!result.ok || result.value.executionPolicy || result.value.defaultExecutionPolicy) return result
  const runtimeKey = result.value.runtimeId ?? result.value.runtime ?? result.value.ref.providerId
  const defaultExecutionPolicy = await readRuntimeDefaultExecutionPolicy(runtimeKey)
  return {
    ok: true,
    value: {
      ...result.value,
      defaultExecutionPolicy,
    },
  }
}

function applyLivePaginationAndTimelineIndex(
  projection: CordisXSessionProjection,
  request: CordisXTaskReadInput,
): CordisXSessionProjection {
  const fullTurns = projection.turns
  const shouldSlice = (request.limit !== undefined || request.beforeCursor !== undefined)
    && projection.historySource !== 'raw-transcript'
    && projection.nextBeforeCursor === undefined
  const sliced = shouldSlice
    ? paginateInMemoryTurns(fullTurns, {
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.beforeCursor !== undefined ? { beforeCursor: request.beforeCursor } : {}),
    })
    : undefined
  const timelineIndex = projection.timelineIndex
    ?? (request.beforeCursor === undefined
      ? buildTimelineIndexFromTurns(fullTurns, { includeCursors: true })
      : undefined)
  return {
    ...projection,
    turns: sliced ? sliced.turns : fullTurns,
    hasOlderTurns: sliced ? sliced.hasOlderTurns : (projection.hasOlderTurns ?? false),
    ...(sliced?.nextBeforeCursor
      ? { nextBeforeCursor: sliced.nextBeforeCursor }
      : projection.nextBeforeCursor
      ? { nextBeforeCursor: projection.nextBeforeCursor }
      : {}),
    totalTurnCount: sliced ? sliced.totalTurnCount : (projection.totalTurnCount ?? fullTurns.length),
    ...(timelineIndex ? { timelineIndex } : {}),
  }
}

function withPreservedControlActions(
  result: CordisXPlatformResult<CordisXSessionProjection>,
  liveControlActions?: (session: CordisXSessionProjection) => readonly PlatformSessionAction[] | undefined,
  preferredActions?: readonly PlatformSessionAction[],
): CordisXPlatformResult<CordisXSessionProjection> {
  if (!result.ok || result.value.supportedControlActions?.length) return result
  const actions = preferredActions?.length ? preferredActions : liveControlActions?.(result.value)
  if (!actions?.length) return result
  return {
    ok: true,
    value: {
      ...result.value,
      supportedControlActions: [...actions],
    },
  }
}

async function withLiveConnectionState(
  result: CordisXPlatformResult<CordisXSessionProjection>,
  liveConnectionState?: (session: CordisXSessionProjection) => Promise<LiveConnectionState | undefined>,
  preferredState?: LiveConnectionState,
): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
  if (!result.ok || result.value.connectionState !== undefined) return result
  const probed = preferredState
    ?? (liveConnectionState
      ? await Promise.race([
        liveConnectionState(result.value).catch(() => undefined),
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), LIVE_CONNECTION_PROBE_TIMEOUT_MS)),
      ])
      : undefined)
  if (probed !== 'resume-required') return result
  return {
    ok: true,
    value: {
      ...result.value,
      connectionState: 'resume-required',
    },
  }
}

export async function readTaskWithLocalHistoryFallback(input: {
  readonly localHistory: LocalMultiRuntimeHistoryCatalog | undefined
  readonly request: CordisXTaskReadInput
  readonly fleetWarm: boolean
  readonly liveRead?: (request: CordisXTaskReadInput) => Promise<CordisXPlatformResult<CordisXSessionProjection>>
  readonly liveControlActions?: (session: CordisXSessionProjection) => readonly PlatformSessionAction[] | undefined
  readonly liveConnectionState?: (session: CordisXSessionProjection) => Promise<LiveConnectionState | undefined>
}): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
  const { localHistory, request, fleetWarm, liveRead, liveControlActions, liveConnectionState } = input
  if (!localHistory || parseMeshProviderId(request.session.providerId) !== null) {
    if (!liveRead) return failure('adapter-unavailable', 'The task provider is unavailable')
    const live = await liveRead(request)
    if (!live.ok) return live
    return await withDefaultExecutionPolicy({
      ok: true,
      value: applyLivePaginationAndTimelineIndex(live.value, request),
    })
  }

  let indexed = localHistory.findSummary(request.session)
  if (!indexed) {
    await localHistory.ensureFresh()
    indexed = localHistory.findSummary(request.session)
  }
  const skipEnsureFresh = indexed !== undefined
  const skipLiveConnectionState = request.beforeCursor !== undefined
  const isAcpProvider = request.session.providerId === 'agy-local'
    || request.session.providerId === 'claude-code-local'
    || request.session.providerId === 'acp-aiden'
    || request.session.providerId.startsWith('acp-')
  const preferDirectRaw = request.beforeCursor !== undefined
    || request.limit !== undefined
    || !fleetWarm
    || !liveRead
    || (!isAcpProvider && localHistory.shouldPreferRawRead(request.session, LARGE_TRANSCRIPT_THRESHOLD_BYTES))

  if (preferDirectRaw) {
    const direct = await localHistory.read(request, skipEnsureFresh ? { skipEnsureFresh: true } : undefined)
    if (direct) {
      return await withDefaultExecutionPolicy(
        await withLiveConnectionState(
          withPreservedControlActions(direct, liveControlActions),
          isAcpProvider || skipLiveConnectionState ? undefined : liveConnectionState,
        ),
      )
    }
    if (!liveRead) return failure('task-not-found', `Session ${request.session.remoteSessionId} was not found`)
  }

  if (liveRead) {
    const hasLocal = indexed !== undefined
    const livePromise = liveRead({ session: request.session }).catch(() => undefined)
    const liveResult = hasLocal
      ? await Promise.race([
        livePromise,
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 600)),
      ])
      : await livePromise

    if (liveResult?.ok) {
      const enrichedSummary = localHistory.enrichSummary(liveResult.value)
      const liveContextSources = !liveResult.value.contextSources && request.beforeCursor === undefined
        ? await localHistory.readContextSources?.(request.session).catch(() => undefined)
        : undefined
      const enriched = applyLivePaginationAndTimelineIndex(
        {
          ...liveResult.value,
          ...enrichedSummary,
          ref: liveResult.value.ref,
          model: liveResult.value.model,
          turns: liveResult.value.turns,
          ...(liveContextSources?.length ? { contextSources: liveContextSources } : {}),
        },
        request,
      )
      if (Buffer.byteLength(JSON.stringify(enriched)) <= SAFE_RPC_PROJECTION_BYTES) {
        return await withDefaultExecutionPolicy({ ok: true, value: enriched })
      }
    }

    const fallbackRaw = await localHistory.read(request, skipEnsureFresh ? { skipEnsureFresh: true } : undefined)
    if (fallbackRaw) {
      return await withDefaultExecutionPolicy(
        await withLiveConnectionState(
          withPreservedControlActions(
            fallbackRaw,
            liveControlActions,
            liveResult?.ok ? liveResult.value.supportedControlActions : undefined,
          ),
          isAcpProvider || skipLiveConnectionState ? undefined : liveConnectionState,
          liveResult?.ok ? liveResult.value.connectionState : undefined,
        ),
      )
    }
    if (liveResult) return await withDefaultExecutionPolicy(liveResult)
  }

  const fallback = await localHistory.read(request, skipEnsureFresh ? { skipEnsureFresh: true } : undefined)
  return fallback
    ? await withDefaultExecutionPolicy(withPreservedControlActions(fallback, liveControlActions))
    : failure('task-not-found', `Session ${request.session.remoteSessionId} was not found`)
}

export function wrapExactAdapterWithLocalHistory(
  base: CordisXExactProviderAdapter,
  localHistory: LocalMultiRuntimeHistoryCatalog | undefined,
  isFleetWarm: () => boolean,
  liveControlActions?: (session: CordisXSessionProjection) => readonly PlatformSessionAction[] | undefined,
  liveConnectionState?: (session: CordisXSessionProjection) => Promise<LiveConnectionState | undefined>,
): CordisXExactProviderAdapter {
  if (!localHistory) return base
  return {
    ...base,
    readTask: async value =>
      await readTaskWithLocalHistoryFallback({
        localHistory,
        request: value,
        fleetWarm: isFleetWarm(),
        liveRead: req => base.readTask(req),
        ...(liveControlActions ? { liveControlActions } : {}),
        ...(liveConnectionState ? { liveConnectionState } : {}),
      }),
  }
}

export function createReadOnlyLocalHistoryAdapter(
  localHistory: LocalMultiRuntimeHistoryCatalog,
): CordisXExactProviderAdapter {
  const readOnly = async () =>
    failure('adapter-read-only', 'This local conversation history is read-only on the current runtime connection')
  const unavailable = async () =>
    failure('adapter-unavailable', 'Model listing is unavailable for this local transcript archive')
  return {
    listModels: unavailable,
    readTask: async value =>
      await localHistory.read(value)
        ?? failure('task-not-found', `Session ${value.session.remoteSessionId} was not found`),
    createTask: readOnly,
    controlTask: readOnly,
    submitTurn: readOnly,
    controlTurn: readOnly,
  }
}

export function enrichSummaryWithChannelTask<T extends CordisXSessionSummary>(
  summary: T,
  projections: ReadonlyMap<string, CordisXChannelTaskProjection> | undefined,
): T {
  if (!projections || projections.size === 0 || summary.channelTask) return summary
  const exact = projections.get(formatTaskId(summary.ref.providerId, summary.ref.remoteSessionId))
    ?? projections.get(summary.ref.remoteSessionId)
  return exact ? { ...summary, channelTask: exact } : summary
}

export function enrichPageWithChannelTasks(
  page: CordisXPlatformResult<CordisXSessionPage>,
  projections: ReadonlyMap<string, CordisXChannelTaskProjection> | undefined,
): CordisXPlatformResult<CordisXSessionPage> {
  if (!page.ok || !projections || projections.size === 0) return page
  return {
    ok: true,
    value: {
      ...page.value,
      sessions: page.value.sessions.map(session => enrichSummaryWithChannelTask(session, projections)),
    },
  }
}

export function enrichReadWithChannelTask(
  result: CordisXPlatformResult<CordisXSessionProjection>,
  projections: ReadonlyMap<string, CordisXChannelTaskProjection> | undefined,
): CordisXPlatformResult<CordisXSessionProjection> {
  if (!result.ok || !projections || projections.size === 0) return result
  return {
    ok: true,
    value: enrichSummaryWithChannelTask(result.value, projections),
  }
}

function enrichPageWithLiveControlActions(
  page: CordisXPlatformResult<CordisXSessionPage>,
  liveControlActions?: (session: CordisXSessionSummary) => readonly PlatformSessionAction[] | undefined,
): CordisXPlatformResult<CordisXSessionPage> {
  if (!page.ok || !liveControlActions) return page
  let changed = false
  const sessions = page.value.sessions.map(session => {
    if (session.supportedControlActions?.length) return session
    const actions = liveControlActions(session)
    if (!actions?.length) return session
    changed = true
    return {
      ...session,
      supportedControlActions: [...actions],
    }
  })
  return changed
    ? {
      ok: true,
      value: {
        ...page.value,
        sessions,
      },
    }
    : page
}

export async function listServicePlatformTasks(input: {
  readonly localHistory: LocalMultiRuntimeHistoryCatalog | undefined
  readonly query: CordisXTasksListInput
  readonly externalSummaries: () => readonly CordisXSessionSummary[]
  readonly localAcpStateRoot?: string
  readonly shadowedAgyNativeIds?: ReadonlySet<string>
  readonly activeMeshProviderIds: () => readonly string[]
  readonly warmFleetInBackground: () => void
  readonly fallbackList: (query: CordisXTasksListInput) => Promise<CordisXPlatformResult<CordisXSessionPage>>
  readonly liveControlActions?: (session: CordisXSessionSummary) => readonly PlatformSessionAction[] | undefined
  readonly projections?: ReadonlyMap<string, CordisXChannelTaskProjection> | undefined
}): Promise<CordisXPlatformResult<CordisXSessionPage>> {
  const persistedAcp = input.localAcpStateRoot
    ? await readPersistedLocalAcpSessions(input.localAcpStateRoot)
    : undefined
  const mergedShadowedIds = persistedAcp?.shadowedAgyNativeIds.size
    ? (input.shadowedAgyNativeIds?.size
      ? new Set([...input.shadowedAgyNativeIds, ...persistedAcp.shadowedAgyNativeIds])
      : persistedAcp.shadowedAgyNativeIds)
    : input.shadowedAgyNativeIds
  const mergedExternalSummaries = () => {
    const base = input.externalSummaries()
    if (!persistedAcp?.sessions.length) return base
    const seen = new Set<string>()
    const deduped: CordisXSessionSummary[] = []
    for (const summary of [...base, ...persistedAcp.sessions]) {
      const compositeKey = `${summary.ref.providerId}\0${summary.ref.remoteSessionId}`
      if (seen.has(compositeKey)) continue
      seen.add(compositeKey)
      deduped.push(summary)
    }
    return deduped
  }
  const page = input.localHistory
    ? await listTasksViaLocalHistory({
      localHistory: input.localHistory,
      query: input.query,
      externalSummaries: mergedExternalSummaries,
      ...(mergedShadowedIds ? { shadowedAgyNativeIds: mergedShadowedIds } : {}),
      activeMeshProviderIds: input.activeMeshProviderIds,
      warmFleetInBackground: input.warmFleetInBackground,
      fallbackList: input.fallbackList,
    })
    : await input.fallbackList(input.query)
  return enrichPageWithChannelTasks(
    enrichPageWithLiveControlActions(page, input.liveControlActions),
    input.projections,
  )
}
