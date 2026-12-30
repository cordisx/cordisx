import {
  type ControlPlaneReasoningEffortV1,
  type ControlPlaneRuntimeIdV1,
  type ControlPlaneTaskEventEnvelopeV1,
  type ControlPlaneTaskLookupV1,
  isControlPlaneEffort,
  isValidOperationId,
  parseTaskId,
} from '../control-plane/contracts.js'
import type { ControlPlaneService } from '../control-plane/service.js'
import { parseMeshProviderId } from '../mesh/protocol-v1.js'
import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import {
  asObject,
  collectProviderRefs,
  type Data,
  extractSendText,
  isAidenProviderId,
  isAidenTaskId,
  isBodyText,
  isControlPlanePrefixedId,
  isControlPlaneProviderId,
  isControlPlaneSessionCandidate,
  isMeshPrefixedId,
  isSafeText,
  isSshProviderId,
  isSshTaskId,
  mapControlPlaneError,
  matchPeerTargets,
  type NodeSelection,
  normalizeRuntimeId,
  paginateItems,
  resolveNodeArgument,
  resolveOriginSession,
  resolveTaskLookupForControlPlane,
  type Result,
  stripNodeArg,
  wrapDelegatedEnvelope,
} from './control-plane-session-helpers.js'

export { isControlPlaneSessionCandidate } from './control-plane-session-helpers.js'

export interface ControlPlaneSessionAuthority {
  readonly controlPlane?: () => ControlPlaneService | undefined
  readonly homeDir?: string
  readonly sessionTurnGuard?: (input: Record<string, unknown>, metadata?: unknown) => Promise<unknown | undefined>
}

export type ControlPlaneBridgeOutcome =
  | { readonly kind: 'handled'; readonly result: Result }
  | { readonly kind: 'fallthrough'; readonly args: Data }

interface DispatchContext {
  readonly authority: ControlPlaneSessionAuthority
  readonly controlPlane: ControlPlaneService
  readonly args: Data
  readonly safeParams: Data
  readonly metadata: Data | undefined
  readonly rawMetadata: unknown
  readonly source: string
  readonly runtimeId: ControlPlaneRuntimeIdV1
  readonly nodeSelection: NodeSelection | undefined
  readonly nodeStr: string | undefined
  readonly paramsProviderId: string | undefined
  readonly check: () => Promise<boolean>
  readonly postGuard: (isReadOnly: boolean, result: Result) => Promise<Result>
}

async function watchControlPlaneTask(
  controlPlane: ControlPlaneService,
  lookup: ControlPlaneTaskLookupV1,
  args: Data,
): Promise<Result> {
  const rawLimit = args.limit === undefined ? 50 : args.limit
  const rawTimeout = args.timeoutMs === undefined ? 0 : args.timeoutMs
  if (
    typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100
    || typeof rawTimeout !== 'number' || !Number.isInteger(rawTimeout) || rawTimeout < 0 || rawTimeout > 25_000
  ) {
    return { status: 'rejected', reason: 'invalid-session-watch' }
  }
  const limit = rawLimit
  const timeoutMs = rawTimeout

  let afterSequence: number | undefined
  if (args.cursor !== undefined) {
    if (typeof args.cursor !== 'string' || !/^\d+$/u.test(args.cursor)) {
      return { status: 'rejected', reason: 'invalid-event-cursor' }
    }
    afterSequence = Number(args.cursor)
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      return { status: 'rejected', reason: 'invalid-event-cursor' }
    }
  }

  const collected: ControlPlaneTaskEventEnvelopeV1[] = []
  let lastSequence = afterSequence
  let resolvedTaskId: string | undefined
  let resolvedRuntime: ControlPlaneRuntimeIdV1 | undefined
  let wakeWaiter: (() => void) | undefined

  const sub = await controlPlane.subscribeTaskEvents(
    { ...lookup, ...(afterSequence !== undefined ? { afterSequence } : {}) },
    event => {
      resolvedTaskId ??= event.taskId
      resolvedRuntime ??= event.runtimeId
      lastSequence = event.sequence
      if (afterSequence !== undefined && timeoutMs > 0 && event.type === 'task.snapshot') return
      if (collected.length < limit) collected.push(event)
      if (collected.length >= limit || (afterSequence !== undefined && collected.length > 0)) {
        wakeWaiter?.()
      }
    },
  )
  if (!sub.ok) return mapControlPlaneError(sub)

  try {
    if (timeoutMs > 0 && collected.length === 0) {
      await new Promise<void>(resolve => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          wakeWaiter = undefined
          resolve()
        }
        const timer = setTimeout(done, timeoutMs)
        wakeWaiter = done
        if (collected.length > 0) done()
      })
    }
  } finally {
    sub.close()
  }

  return {
    status: 'observed',
    ...(resolvedRuntime ? { runtime: resolvedRuntime } : {}),
    ...(resolvedTaskId ? { sessionId: resolvedTaskId, taskId: resolvedTaskId } : {}),
    events: collected,
    ...(lastSequence !== undefined ? { nextCursor: String(lastSequence) } : {}),
  }
}

async function handleList(ctx: DispatchContext): Promise<Result> {
  const { args, safeParams, nodeSelection, nodeStr, runtimeId, paramsProviderId, controlPlane } = ctx
  if (args.view !== undefined && args.view !== 'all' && args.view !== 'loaded') {
    return { status: 'rejected', reason: 'invalid-session-view' }
  }
  const providerIds: string[] = []
  if (Array.isArray(safeParams.providerIds)) {
    for (const item of safeParams.providerIds) {
      if (isSafeText(item)) providerIds.push(item)
    }
  } else if (paramsProviderId && nodeSelection?.mode !== 'peers') {
    providerIds.push(paramsProviderId)
  }

  if (nodeSelection?.mode === 'peers') {
    const runtimes = await controlPlane.listRuntimes()
    if (!runtimes.ok) return mapControlPlaneError(runtimes)
    const matched = matchPeerTargets(runtimes.targets, nodeSelection.nodeIds, runtimeId, paramsProviderId, undefined)
    const matchedIds = [...new Set(matched.map(target => target.providerId))]
    if (matchedIds.length === 0) {
      return {
        status: 'unavailable',
        reason: 'provider-unavailable',
        message: `No online ${runtimeId} provider is available on Mesh peer "${nodeStr ?? ''}"`,
      }
    }
    providerIds.push(...matchedIds)
  } else if (nodeSelection?.mode === 'local') {
    if (providerIds.some(id => parseMeshProviderId(id) !== null)) {
      return { status: 'rejected', reason: 'node-target-mismatch' }
    }
    if (providerIds.length === 0) {
      const runtimes = await controlPlane.listRuntimes()
      if (!runtimes.ok) return mapControlPlaneError(runtimes)
      const localIds = [
        ...new Set(
          runtimes.targets
            .filter(target => target.runtimeId === runtimeId && parseMeshProviderId(target.providerId) === null)
            .map(target => target.providerId),
        ),
      ]
      if (localIds.length === 0) {
        return await ctx.postGuard(true, {
          status: 'observed',
          runtime: runtimeId,
          ...(nodeStr ? { node: nodeStr } : {}),
          tasks: [],
          data: [],
        })
      }
      providerIds.push(...localIds)
    }
  }

  const limit = safeParams.limit
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500)) {
    return { status: 'rejected', reason: 'invalid-parameters' }
  }
  const cwd = typeof safeParams.cwd === 'string' && safeParams.cwd.trim() ? safeParams.cwd.trim() : undefined
  const searchTerm = typeof safeParams.searchTerm === 'string' && safeParams.searchTerm.trim()
    ? safeParams.searchTerm.trim()
    : undefined
  const cursor = typeof safeParams.cursor === 'string' && safeParams.cursor.trim()
    ? safeParams.cursor.trim()
    : undefined

  const listed = await controlPlane.listTasks({
    runtimeId,
    ...(providerIds.length > 0 ? { providerIds } : {}),
    ...(cwd ? { cwd } : {}),
    ...(searchTerm ? { searchTerm } : {}),
    ...(cursor ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
  })
  if (!listed.ok) return mapControlPlaneError(listed)
  return await ctx.postGuard(true, {
    status: 'observed',
    runtime: runtimeId,
    ...(nodeStr ? { node: nodeStr } : {}),
    tasks: listed.tasks,
    data: listed.tasks.map(task => ({
      id: task.taskId,
      taskId: task.taskId,
      sessionId: task.sessionId,
      providerId: task.providerId,
      runtimeId: task.runtimeId,
      modelId: task.modelId,
      cwd: task.cwd,
      workspace: task.workspace,
      ...(task.title ? { title: task.title } : {}),
      state: task.state,
      ...(task.turnState ? { turnState: task.turnState } : {}),
      ...(task.activeTurnId ? { activeTurnId: task.activeTurnId } : {}),
      ...(task.updatedAt ? { updatedAt: task.updatedAt } : {}),
    })),
    ...(listed.nextCursor ? { nextCursor: listed.nextCursor } : {}),
  })
}

async function handleRead(ctx: DispatchContext): Promise<Result> {
  const { args, safeParams, runtimeId, paramsProviderId, nodeSelection, nodeStr, controlPlane } = ctx
  const view = String(args.view)
  if (!['thread', 'turn-status', 'turns', 'items'].includes(view)) {
    return { status: 'unavailable', reason: 'runtime-session-view-unsupported' }
  }
  const resolved = await resolveTaskLookupForControlPlane({
    rawSessionId: args.sessionId,
    runtimeId,
    paramsProviderId,
    nodeSelection,
    nodeLabel: nodeStr,
    controlPlane,
  })
  if (!resolved.ok) return resolved.result
  const detail = await controlPlane.getTask(resolved.lookup)
  if (!detail.ok) return mapControlPlaneError(detail)
  const task = detail.task

  if (view === 'thread') {
    return await ctx.postGuard(true, {
      status: 'observed',
      runtime: task.runtimeId,
      sessionId: task.taskId,
      taskId: task.taskId,
      task,
      session: task,
    })
  }
  if (view === 'turn-status') {
    if (safeParams.turnId !== undefined && !isSafeText(safeParams.turnId)) {
      return { status: 'rejected', reason: 'invalid-session-read' }
    }
    const activeTurn = [...task.turns].reverse().find(turn => turn.state === 'in-progress')
    const selectedTurn = typeof safeParams.turnId === 'string'
      ? task.turns.find(turn => turn.id === safeParams.turnId)
      : task.turns.at(-1)
    return await ctx.postGuard(true, {
      status: 'observed',
      runtime: task.runtimeId,
      sessionId: task.taskId,
      taskId: task.taskId,
      turnState: task.turnState ?? (activeTurn ? 'in-progress' : 'idle'),
      ...(activeTurn ? { activeTurnId: activeTurn.id } : {}),
      turn: selectedTurn ?? null,
    })
  }
  if (view === 'turns') {
    const paged = paginateItems(task.turns, safeParams)
    if (!paged) return { status: 'rejected', reason: 'invalid-session-page' }
    return await ctx.postGuard(true, {
      status: 'observed',
      runtime: task.runtimeId,
      sessionId: task.taskId,
      taskId: task.taskId,
      turns: paged.items,
      ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
    })
  }
  const turnFilter = typeof safeParams.turnId === 'string' ? safeParams.turnId : undefined
  const allItems = task.turns
    .filter(turn => !turnFilter || turn.id === turnFilter)
    .flatMap(turn => turn.items.map(item => ({ turnId: turn.id, ...item })))
  const paged = paginateItems(allItems, safeParams)
  if (!paged) return { status: 'rejected', reason: 'invalid-session-page' }
  return await ctx.postGuard(true, {
    status: 'observed',
    runtime: task.runtimeId,
    sessionId: task.taskId,
    taskId: task.taskId,
    items: paged.items,
    ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
  })
}

async function handleCreate(ctx: DispatchContext): Promise<Result> {
  const { args, safeParams, runtimeId, paramsProviderId, nodeSelection, nodeStr, controlPlane } = ctx
  if (!isValidOperationId(args.operationId)) return { status: 'rejected', reason: 'invalid-operation-id' }
  if (args.kind !== 'task' && args.kind !== 'native') return { status: 'rejected', reason: 'invalid-session-kind' }
  const promptRaw = safeParams.prompt
  if (promptRaw !== undefined && !isBodyText(promptRaw)) return { status: 'rejected', reason: 'invalid-parameters' }
  const sshWorkspaceId = safeParams.sshWorkspaceId !== undefined
    ? (isSafeText(safeParams.sshWorkspaceId, 256) ? safeParams.sshWorkspaceId.trim() : null)
    : undefined
  if (sshWorkspaceId === null) return { status: 'rejected', reason: 'invalid-parameters' }
  if (sshWorkspaceId && nodeSelection?.mode === 'peers') {
    return {
      status: 'rejected',
      reason: 'invalid-parameters',
      message: 'Cannot combine remote Mesh node targeting with local sshWorkspaceId.',
    }
  }
  const requestedModel = typeof safeParams.modelId === 'string' && safeParams.modelId.trim()
    ? safeParams.modelId.trim()
    : typeof safeParams.model === 'string' && safeParams.model.trim()
    ? safeParams.model.trim()
    : undefined
  const serviceId = typeof safeParams.serviceId === 'string' && safeParams.serviceId.trim()
    ? safeParams.serviceId.trim()
    : undefined
  const cwd = typeof safeParams.cwd === 'string' && safeParams.cwd.trim() ? safeParams.cwd.trim() : undefined
  const title = typeof safeParams.title === 'string' && safeParams.title.trim() ? safeParams.title.trim() : undefined
  const fastMode = typeof safeParams.fastMode === 'boolean'
    ? safeParams.fastMode
    : typeof safeParams.fast === 'boolean'
    ? safeParams.fast
    : undefined
  let effort: ControlPlaneReasoningEffortV1 | undefined
  if (safeParams.effort !== undefined) {
    if (!isControlPlaneEffort(safeParams.effort)) return { status: 'rejected', reason: 'invalid-parameters' }
    effort = safeParams.effort
  }

  let targetProviderId = paramsProviderId
  if (nodeSelection?.mode === 'peers') {
    const runtimes = await controlPlane.listRuntimes()
    if (!runtimes.ok) return mapControlPlaneError(runtimes)
    const matched = matchPeerTargets(
      runtimes.targets,
      nodeSelection.nodeIds,
      runtimeId,
      paramsProviderId,
      requestedModel,
    )
    if (matched.length === 0) {
      return {
        status: 'unavailable',
        reason: 'provider-unavailable',
        message: `No online ${runtimeId} provider is available on Mesh peer "${nodeStr ?? ''}"`,
      }
    }
    targetProviderId = matched[0]!.providerId
  }

  if (!await ctx.check()) return { status: 'rejected', reason: 'session-authority-changed' }

  const isRemoteMeshTarget = targetProviderId !== undefined && parseMeshProviderId(targetProviderId) !== null
  let wrappedPrompt: string | undefined
  if (typeof promptRaw === 'string') {
    const originSession = await resolveOriginSession({
      source: ctx.source,
      turnId: callerTurnId(ctx.rawMetadata),
      metadata: ctx.metadata,
      controlPlane,
      homeDir: ctx.authority.homeDir,
      isRemoteMeshTarget,
    })
    wrappedPrompt = wrapDelegatedEnvelope({
      operationId: args.operationId,
      originSession,
      body: promptRaw,
      includeContext: true,
    })
  }

  const created = await controlPlane.createTask({
    operationId: args.operationId,
    runtimeId,
    ...(targetProviderId ? { providerId: targetProviderId } : {}),
    ...(serviceId ? { serviceId } : {}),
    ...(requestedModel ? { modelId: requestedModel } : {}),
    ...(cwd ? { cwd } : {}),
    ...(sshWorkspaceId ? { sshWorkspaceId } : {}),
    ...(wrappedPrompt !== undefined ? { prompt: wrappedPrompt } : {}),
    ...(effort ? { effort } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(title ? { title } : {}),
  })
  if (!created.ok) return await ctx.postGuard(false, mapControlPlaneError(created))
  if (created.status === 'created-initial-turn-failed') {
    return await ctx.postGuard(false, {
      status: 'reconciliation-required',
      reason: created.initialTurnError?.code ?? 'initial-turn-failed',
      ...(created.initialTurnError?.message ? { message: created.initialTurnError.message } : {}),
      runtime: created.task.runtimeId,
      sessionId: created.task.taskId,
      taskId: created.task.taskId,
      providerId: created.task.providerId,
      remoteSessionId: created.task.sessionId,
      task: created.task,
      operationId: created.operationId,
      ...(created.repeated ? { repeated: true } : {}),
    })
  }
  return await ctx.postGuard(false, {
    status: 'accepted',
    runtime: created.task.runtimeId,
    sessionId: created.task.taskId,
    taskId: created.task.taskId,
    providerId: created.task.providerId,
    remoteSessionId: created.task.sessionId,
    task: created.task,
    ...(created.turnId ? { turnId: created.turnId } : {}),
    operationId: created.operationId,
    ...(wrappedPrompt !== undefined ? { origin: 'agent-delegated' } : {}),
    ...(created.repeated ? { repeated: true } : {}),
  })
}

async function handleSend(ctx: DispatchContext): Promise<Result> {
  const { args, safeParams, runtimeId, paramsProviderId, nodeSelection, nodeStr, controlPlane } = ctx
  if (!isValidOperationId(args.operationId)) return { status: 'rejected', reason: 'invalid-operation-id' }
  if (args.mode !== 'start' && args.mode !== 'steer') return { status: 'rejected', reason: 'invalid-session-send' }
  if (args.turnId !== undefined && !isSafeText(args.turnId)) {
    return { status: 'rejected', reason: 'invalid-session-send' }
  }
  const message = extractSendText(safeParams.input)
  if (!message) return { status: 'rejected', reason: 'invalid-session-send' }

  const resolved = await resolveTaskLookupForControlPlane({
    rawSessionId: args.sessionId,
    runtimeId,
    paramsProviderId,
    nodeSelection,
    nodeLabel: nodeStr,
    controlPlane,
  })
  if (!resolved.ok) return resolved.result

  const isRemoteMeshTarget = (resolved.providerId !== undefined && parseMeshProviderId(resolved.providerId) !== null)
    || nodeSelection?.mode === 'peers'
  const targetSession = resolved.lookup.sessionId ?? parseTaskId(resolved.lookup.taskId ?? '')?.sessionId
  if (!isRemoteMeshTarget && targetSession && targetSession === ctx.source) {
    return { status: 'rejected', reason: 'invalid-session-send' }
  }
  if (!await ctx.check()) return { status: 'rejected', reason: 'session-authority-changed' }

  const originSession = await resolveOriginSession({
    source: ctx.source,
    turnId: callerTurnId(ctx.rawMetadata),
    metadata: ctx.metadata,
    controlPlane,
    homeDir: ctx.authority.homeDir,
    isRemoteMeshTarget,
  })
  const wrappedMessage = wrapDelegatedEnvelope({
    operationId: args.operationId,
    originSession,
    body: message,
    includeContext: false,
  })

  const sent = args.mode === 'steer'
    ? await controlPlane.steerTask({
      ...resolved.lookup,
      operationId: args.operationId,
      ...(typeof args.turnId === 'string' ? { turnId: args.turnId } : {}),
      message: wrappedMessage,
    })
    : await controlPlane.sendTask({
      ...resolved.lookup,
      operationId: args.operationId,
      message: wrappedMessage,
    })

  if (!sent.ok) return await ctx.postGuard(false, mapControlPlaneError(sent))
  return await ctx.postGuard(false, {
    status: 'accepted',
    runtime: sent.runtimeId,
    sessionId: sent.taskId,
    taskId: sent.taskId,
    providerId: sent.providerId,
    remoteSessionId: sent.sessionId,
    turnId: sent.turnId,
    operationId: sent.operationId,
    origin: 'agent-delegated',
    ...(sent.repeated ? { repeated: true } : {}),
  })
}

async function handleInterrupt(ctx: DispatchContext): Promise<Result> {
  const { args, runtimeId, paramsProviderId, nodeSelection, nodeStr, controlPlane } = ctx
  if (args.operationId !== undefined && !isValidOperationId(args.operationId)) {
    return { status: 'rejected', reason: 'invalid-operation-id' }
  }
  if (args.turnId !== undefined && !isSafeText(args.turnId)) {
    return { status: 'rejected', reason: 'invalid-session-interrupt' }
  }
  const resolved = await resolveTaskLookupForControlPlane({
    rawSessionId: args.sessionId,
    runtimeId,
    paramsProviderId,
    nodeSelection,
    nodeLabel: nodeStr,
    controlPlane,
  })
  if (!resolved.ok) return resolved.result
  if (!await ctx.check()) return { status: 'rejected', reason: 'session-authority-changed' }
  const interrupted = await controlPlane.interruptTask({
    ...resolved.lookup,
    ...(typeof args.operationId === 'string' ? { operationId: args.operationId } : {}),
    ...(typeof args.turnId === 'string' ? { turnId: args.turnId } : {}),
  })
  if (!interrupted.ok) return await ctx.postGuard(false, mapControlPlaneError(interrupted))
  return await ctx.postGuard(false, {
    status: 'interrupted',
    runtime: interrupted.runtimeId,
    sessionId: interrupted.taskId,
    taskId: interrupted.taskId,
    providerId: interrupted.providerId,
    remoteSessionId: interrupted.sessionId,
    turnId: interrupted.turnId,
    ...(interrupted.operationId ? { operationId: interrupted.operationId } : {}),
    ...(interrupted.repeated ? { repeated: true } : {}),
  })
}

async function handleManage(ctx: DispatchContext): Promise<Result> {
  const { args, runtimeId, paramsProviderId, nodeSelection, nodeStr, controlPlane } = ctx
  if (args.action !== 'resume') {
    return {
      status: 'unavailable',
      reason: 'control-plane-operation-unsupported',
      message: `Control Plane sessions only support manage action="resume" (requested "${String(args.action)}").`,
    }
  }
  if (args.operationId !== undefined && !isValidOperationId(args.operationId)) {
    return { status: 'rejected', reason: 'invalid-operation-id' }
  }
  const resolved = await resolveTaskLookupForControlPlane({
    rawSessionId: args.sessionId,
    runtimeId,
    paramsProviderId,
    nodeSelection,
    nodeLabel: nodeStr,
    controlPlane,
  })
  if (!resolved.ok) return resolved.result
  if (!await ctx.check()) return { status: 'rejected', reason: 'session-authority-changed' }
  const resumed = await controlPlane.resumeTask({
    ...resolved.lookup,
    ...(typeof args.operationId === 'string' ? { operationId: args.operationId } : {}),
  })
  if (!resumed.ok) return await ctx.postGuard(false, mapControlPlaneError(resumed))
  return await ctx.postGuard(false, {
    status: 'accepted',
    action: 'resume',
    runtime: resumed.task.runtimeId,
    sessionId: resumed.task.taskId,
    taskId: resumed.task.taskId,
    providerId: resumed.task.providerId,
    remoteSessionId: resumed.task.sessionId,
    task: resumed.task,
    ...(resumed.operationId ? { operationId: resumed.operationId } : {}),
    ...(resumed.repeated ? { repeated: true } : {}),
  })
}

/**
 * Route Control Plane targets (Mesh `node`, `aiden`, paired `sshWorkspaceId`, `mesh:`/`aiden::`/`ssh-*::` IDs)
 * through the unified `ControlPlaneService` while preserving all session/Channel trust boundaries.
 */
export async function tryDispatchControlPlaneSession(
  authority: ControlPlaneSessionAuthority,
  operation: string,
  args: Data,
  metadata: unknown,
  beforeEffect: (() => Promise<boolean>) | undefined,
): Promise<ControlPlaneBridgeOutcome | undefined> {
  if (!isControlPlaneSessionCandidate(operation, args)) return undefined

  const meta = asObject(metadata)
  const params = asObject(args.params)
  if (args.params !== undefined && !params) {
    return { kind: 'handled', result: { status: 'rejected', reason: 'invalid-parameters' } }
  }
  const safeParams = params ?? {}

  let initial: unknown
  try {
    initial = await authority.sessionTurnGuard?.(args, metadata)
  } catch {
    return { kind: 'handled', result: { status: 'unavailable', reason: 'session-operations-unavailable' } }
  }

  const isChannel = meta?.['cordisx/channelContext'] !== undefined
    || asObject(initial)?.code === 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE'

  if (isChannel && initial !== undefined && asObject(initial)?.code !== 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE') {
    return { kind: 'handled', result: asObject(initial) ?? { status: 'rejected', reason: 'channel-session-rejected' } }
  }
  if (!isChannel && initial !== undefined) {
    return { kind: 'handled', result: asObject(initial) ?? { status: 'rejected', reason: 'session-guard-rejected' } }
  }

  const nodeStr = typeof args.node === 'string' ? args.node.trim() : undefined
  const isLocalLiteralNode = nodeStr === 'local' || nodeStr === 'self'
  const providerRefs = collectProviderRefs(safeParams)

  // CRITICAL SECURITY BOUNDARY: Channel-scoped callers fail closed on remote Mesh peers,
  // paired SSH workspaces, and owner-scoped Control Plane runtimes (`aiden`).
  if (isChannel) {
    if (
      (args.node !== undefined && !isLocalLiteralNode)
      || isMeshPrefixedId(args.sessionId)
      || providerRefs.some(isMeshPrefixedId)
    ) {
      return {
        kind: 'handled',
        result: {
          status: 'rejected',
          reason: 'channel-remote-node-unauthorized',
          message: 'Channel-scoped sessions cannot target remote Mesh nodes.',
        },
      }
    }
    if (
      (operation === 'create' && safeParams.sshWorkspaceId !== undefined)
      || isSshTaskId(args.sessionId)
      || providerRefs.some(ref => isSshTaskId(ref) || isSshProviderId(ref))
    ) {
      return {
        kind: 'handled',
        result: {
          status: 'rejected',
          reason: 'channel-ssh-workspace-unauthorized',
          message: 'Channel-scoped sessions cannot target paired SSH workspaces.',
        },
      }
    }
    if (
      args.runtime === 'aiden'
      || isAidenTaskId(args.sessionId)
      || providerRefs.some(ref => isAidenTaskId(ref) || isAidenProviderId(ref))
    ) {
      return {
        kind: 'handled',
        result: {
          status: 'rejected',
          reason: 'channel-control-plane-unauthorized',
          message: 'Channel-scoped sessions cannot access owner-scoped Aiden Control Plane sessions.',
        },
      }
    }
    return { kind: 'fallthrough', args: stripNodeArg(args) }
  }

  let nodeSelection: NodeSelection | undefined
  if (args.node !== undefined) {
    const resolvedNode = await resolveNodeArgument(args.node, authority.homeDir)
    if (!resolvedNode.ok) return { kind: 'handled', result: resolvedNode.result }
    nodeSelection = resolvedNode.selection
    if (nodeSelection.mode === 'all' && operation !== 'list') {
      return {
        kind: 'handled',
        result: {
          status: 'rejected',
          reason: 'invalid-node-selector',
          message: 'node="all" is only supported on session_list.',
        },
      }
    }
  }

  const requiresControlPlane = args.runtime === 'aiden'
    || (operation === 'create' && safeParams.sshWorkspaceId !== undefined)
    || isControlPlanePrefixedId(args.sessionId)
    || providerRefs.some(ref => isControlPlaneProviderId(ref) || isControlPlanePrefixedId(ref))
    || nodeSelection?.mode === 'peers'
    || nodeSelection?.mode === 'all'

  if (!requiresControlPlane) return { kind: 'fallthrough', args: stripNodeArg(args) }

  const source = callerThreadId(metadata)
  if (!source) return { kind: 'handled', result: { status: 'rejected', reason: 'session-source-unavailable' } }

  const runtimeId = normalizeRuntimeId(args.runtime)
  if (!runtimeId) return { kind: 'handled', result: { status: 'rejected', reason: 'invalid-runtime' } }

  const controlPlane = authority.controlPlane?.()
  if (!controlPlane) {
    return {
      kind: 'handled',
      result: {
        status: 'unavailable',
        reason: 'control-plane-unavailable',
        message: 'CordisX Control Plane service is unavailable.',
      },
    }
  }

  const guard = async (value = args) => await authority.sessionTurnGuard?.(value, metadata)
  const check = async () => (beforeEffect === undefined || await beforeEffect()) && await guard() === undefined
  const postGuard = async (isReadOnly: boolean, result: Result): Promise<Result> => {
    const changed = await guard()
    if (changed === undefined) return result
    return isReadOnly
      ? asObject(changed) ?? { status: 'rejected', reason: 'session-authority-changed' }
      : { status: 'reconciliation-required', reason: 'session-authority-changed-after-effect' }
  }
  const paramsProviderId = typeof safeParams.providerId === 'string' && safeParams.providerId.trim()
    ? safeParams.providerId.trim()
    : undefined

  const ctx: DispatchContext = {
    authority,
    controlPlane,
    args,
    safeParams,
    metadata: meta,
    rawMetadata: metadata,
    source,
    runtimeId,
    nodeSelection,
    nodeStr,
    paramsProviderId,
    check,
    postGuard,
  }

  try {
    if (operation === 'list') return { kind: 'handled', result: await handleList(ctx) }
    if (operation === 'read') return { kind: 'handled', result: await handleRead(ctx) }
    if (operation === 'watch') {
      const resolved = await resolveTaskLookupForControlPlane({
        rawSessionId: args.sessionId,
        runtimeId,
        paramsProviderId,
        nodeSelection,
        nodeLabel: nodeStr,
        controlPlane,
      })
      if (!resolved.ok) return { kind: 'handled', result: resolved.result }
      return {
        kind: 'handled',
        result: await postGuard(true, await watchControlPlaneTask(controlPlane, resolved.lookup, args)),
      }
    }
    if (operation === 'create') return { kind: 'handled', result: await handleCreate(ctx) }
    if (operation === 'send') return { kind: 'handled', result: await handleSend(ctx) }
    if (operation === 'interrupt') return { kind: 'handled', result: await handleInterrupt(ctx) }
    if (operation === 'manage') return { kind: 'handled', result: await handleManage(ctx) }
    return {
      kind: 'handled',
      result: {
        status: 'unavailable',
        reason: 'control-plane-operation-unsupported',
        message: `Operation "${operation}" is not supported on Control Plane targets.`,
      },
    }
  } catch {
    return { kind: 'handled', result: { status: 'unavailable', reason: 'control-plane-operation-failed' } }
  }
}
