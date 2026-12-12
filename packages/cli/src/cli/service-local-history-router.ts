import type {
  CordisXPlatformCapability,
  CordisXPlatformResult,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskReadInput,
  CordisXTasksListInput,
} from '../contracts.js'
import {
  buildTimelineIndexFromTurns,
  type LocalMultiRuntimeHistoryCatalog,
  paginateInMemoryTurns,
} from '../local-history/index.js'
import type { PlatformSessionAction } from '../platform-session-actions.js'
import { failure } from '../providers/fleet-results.js'
import { readRuntimeDefaultExecutionPolicy } from '../providers/runtime-default-execution-policy.js'
import type { CordisXExactProviderAdapter } from '../renderer/platform/platform-service.js'

const LARGE_TRANSCRIPT_THRESHOLD_BYTES = 512 * 1024
const SAFE_RPC_PROJECTION_BYTES = 360 * 1024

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
  readonly warmFleetInBackground: () => void
  readonly fallbackList: (query: CordisXTasksListInput) => Promise<CordisXPlatformResult<CordisXSessionPage>>
}): Promise<CordisXPlatformResult<CordisXSessionPage>> {
  input.warmFleetInBackground()
  const page = await input.localHistory.list(input.query, input.externalSummaries())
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

export async function readTaskWithLocalHistoryFallback(input: {
  readonly localHistory: LocalMultiRuntimeHistoryCatalog | undefined
  readonly request: CordisXTaskReadInput
  readonly fleetWarm: boolean
  readonly liveRead?: (request: CordisXTaskReadInput) => Promise<CordisXPlatformResult<CordisXSessionProjection>>
  readonly liveControlActions?: (session: CordisXSessionProjection) => readonly PlatformSessionAction[] | undefined
}): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
  const { localHistory, request, fleetWarm, liveRead, liveControlActions } = input
  if (!localHistory) {
    if (!liveRead) return failure('adapter-unavailable', 'The task provider is unavailable')
    const live = await liveRead(request)
    if (!live.ok) return live
    return await withDefaultExecutionPolicy({
      ok: true,
      value: applyLivePaginationAndTimelineIndex(live.value, request),
    })
  }

  await localHistory.ensureFresh()
  const indexed = localHistory.findSummary(request.session)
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
    const direct = await localHistory.read(request)
    if (direct) return await withDefaultExecutionPolicy(withPreservedControlActions(direct, liveControlActions))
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
      const enriched = applyLivePaginationAndTimelineIndex(
        {
          ...liveResult.value,
          ...enrichedSummary,
          ref: liveResult.value.ref,
          model: liveResult.value.model,
          turns: liveResult.value.turns,
        },
        request,
      )
      if (Buffer.byteLength(JSON.stringify(enriched)) <= SAFE_RPC_PROJECTION_BYTES) {
        return await withDefaultExecutionPolicy({ ok: true, value: enriched })
      }
    }

    const fallbackRaw = await localHistory.read(request)
    if (fallbackRaw) {
      return await withDefaultExecutionPolicy(
        withPreservedControlActions(
          fallbackRaw,
          liveControlActions,
          liveResult?.ok ? liveResult.value.supportedControlActions : undefined,
        ),
      )
    }
    if (liveResult) return await withDefaultExecutionPolicy(liveResult)
  }

  const fallback = await localHistory.read(request)
  return fallback
    ? await withDefaultExecutionPolicy(withPreservedControlActions(fallback, liveControlActions))
    : failure('task-not-found', `Session ${request.session.remoteSessionId} was not found`)
}

export function wrapExactAdapterWithLocalHistory(
  base: CordisXExactProviderAdapter,
  localHistory: LocalMultiRuntimeHistoryCatalog | undefined,
  isFleetWarm: () => boolean,
  liveControlActions?: (session: CordisXSessionProjection) => readonly PlatformSessionAction[] | undefined,
): CordisXExactProviderAdapter {
  if (!localHistory) return base
  return {
    ...base,
    readTask: async value =>
      await readTaskWithLocalHistoryFallback({
        localHistory,
        request: value,
        fleetWarm: isFleetWarm(),
        liveRead: req => base.readTask({ session: req.session }),
        ...(liveControlActions ? { liveControlActions } : {}),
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
