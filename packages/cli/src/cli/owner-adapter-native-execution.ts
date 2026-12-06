import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'

type ExecutionOwner = { executionControl(value: Record<string, unknown>): Promise<unknown> }
type Captures = { readonly ids: Set<string>; readonly owner: ExecutionOwner; tail: Promise<void> }
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const project = (value: unknown, fields: readonly string[]): Record<string, unknown> => {
  const source = object(value)
  return Object.fromEntries(fields.flatMap(field => source[field] === undefined ? [] : [[field, source[field]]]))
}
const executionFields = [
  'threadId',
  'model',
  'modelProvider',
  'serviceTier',
  'runtimeWorkspaceRoots',
  'cwd',
  'approvalPolicy',
  'sandbox',
  'sandboxPolicy',
  'effort',
  'collaborationMode',
  'permissions',
] as const
const observedFields = [
  'id',
  'model',
  'modelProvider',
  'cwd',
  'approvalPolicy',
  'approvalsReviewer',
  'sandbox',
  'sandboxPolicy',
  'activePermissionProfile',
  'serviceTier',
  'effort',
  'reasoningEffort',
  'collaborationMode',
] as const

/** No message input, image bytes, credential, or arbitrary native result crosses the owner bridge. */
export function projectNativeExecutionRequest(value: Record<string, unknown>): Record<string, unknown> {
  const type = value.type
  if (type === 'execution-prepare') {
    const params = project(value.params, executionFields)
    const config = project(object(value.params).config, [
      'model_reasoning_effort',
      'sandbox_workspace_write.network_access',
      'service_tier',
      'sandbox_workspace_write.writable_roots',
      'sandbox_workspace_write.exclude_tmpdir_env_var',
      'sandbox_workspace_write.exclude_slash_tmp',
    ])
    if (Object.keys(config).length) params.config = config
    return {
      type,
      method: value.method,
      params,
      ...(value.context ? { context: project(value.context, observedFields) } : {}),
    }
  }
  if (type === 'execution-observed') {
    return { type, threadId: value.threadId, settings: project(value.settings, observedFields) }
  }
  if (type === 'execution-complete') {
    const result = project(value.result, observedFields)
    const original = object(value.result)
    if (original.thread) result.thread = project(original.thread, observedFields)
    if (original.turn) result.turn = project(original.turn, ['id'])
    return { type, captureId: value.captureId, accepted: value.accepted, result }
  }
  return { type, captureId: value.captureId }
}

/** Keep execution captures with the authenticated adapter generation that created them. */
export function createOwnerAdapterNativeExecution(input: {
  owner(): ExecutionOwner | undefined
}) {
  const sessions = new Map<string, Captures>()
  return async (value: unknown, context: OwnerAdapterManagementContext): Promise<unknown> => {
    if (!context.live() || !context.current(true) || !value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('EXECUTION_OWNER_UNAVAILABLE')
    }
    const request = projectNativeExecutionRequest(value as Record<string, unknown>)
    const type = request.type
    if (
      ![
        'execution-prepare',
        'execution-complete',
        'execution-abandon',
        'execution-uncertain',
        'execution-queue-pin',
        'execution-queue-unpin',
        'execution-observed',
      ].includes(String(type))
    ) {
      throw new Error('EXECUTION_REQUEST_INVALID')
    }
    if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024) throw new Error('EXECUTION_REQUEST_INVALID')
    let state = sessions.get(context.rendererId)
    while (state && input.owner() !== state.owner) {
      const retiring = state
      const retired = retiring.tail.then(async () => {
        if (sessions.get(context.rendererId) !== retiring) return
        for (const captureId of retiring.ids) {
          try {
            await retiring.owner.executionControl({ type: 'execution-uncertain', captureId })
          } catch {
            throw new Error('EXECUTION_OWNER_RESULT_UNKNOWN')
          }
        }
        retiring.ids.clear()
        sessions.delete(context.rendererId)
      })
      retiring.tail = retired.then(() => undefined, () => undefined)
      await retired
      state = sessions.get(context.rendererId)
    }
    if (!state) {
      const owner = input.owner()
      if (!owner) throw new Error('EXECUTION_OWNER_UNAVAILABLE')
      state = { ids: new Set(), owner, tail: Promise.resolve() }
      sessions.set(context.rendererId, state)
      const owned = state
      context.signal.addEventListener('abort', () => {
        void owned.tail.then(async () => {
          for (const captureId of owned.ids) {
            await owned.owner.executionControl({ type: 'execution-uncertain', captureId }).catch(() => undefined)
          }
          owned.ids.clear()
          if (sessions.get(context.rendererId) === owned) sessions.delete(context.rendererId)
        })
      }, { once: true })
    }
    const owned = state
    const operation = owned.tail.then(async () => {
      if (!context.live() || !context.current(true) || input.owner() !== owned.owner) {
        throw new Error('EXECUTION_OWNER_UNAVAILABLE')
      }
      const captureId = request.captureId
      if (
        type !== 'execution-prepare' && type !== 'execution-observed'
        && (typeof captureId !== 'string' || !owned.ids.has(captureId))
      ) {
        throw new Error('EXECUTION_CAPTURE_UNAVAILABLE')
      }
      const result = await owned.owner.executionControl(request)
      if (type === 'execution-prepare' && result && typeof result === 'object') {
        const capture = (result as { captureId?: unknown }).captureId
        if (typeof capture === 'string') owned.ids.add(capture)
      }
      if (type === 'execution-complete' || type === 'execution-abandon' || type === 'execution-uncertain') {
        owned.ids.delete(captureId as string)
      }
      if (!context.live() || !context.current(true) || input.owner() !== owned.owner) {
        throw new Error('EXECUTION_OWNER_UNAVAILABLE')
      }
      return result
    })
    owned.tail = operation.then(() => undefined, () => undefined)
    return await operation
  }
}
