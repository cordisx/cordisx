import { callerThreadId } from './agent-bridge-context.js'
import type { NativeAgentModelsAuthority } from './native-agent-models.js'

type Data = Record<string, unknown>
type Result = Readonly<Record<string, unknown>>
const object = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512

/** Route the unified surface through the same source and Channel guards as existing controls. */
export async function dispatchUnifiedSession(
  authority: NativeAgentModelsAuthority,
  operation: string,
  input: unknown,
  metadata: unknown,
  beforeEffect: (() => Promise<boolean>) | undefined,
  selectProvider: (input: Data) => Promise<unknown>,
): Promise<unknown> {
  const suite = authority.sessionTools
  const args = object(input)
  const source = callerThreadId(metadata)
  if (!args || !source || object(metadata)?.['cordisx/channelContext'] !== undefined) {
    return { status: 'rejected', reason: 'session-source-unavailable' }
  }
  if (args.runtime !== 'codex') {
    return { status: 'unavailable', reason: 'runtime-session-operations-unavailable' }
  }
  if (!suite) return { status: 'unavailable', reason: 'session-operations-unavailable' }
  const defaults = ['execution-defaults', 'model-defaults'].includes(String(args.view ?? args.action))
  if (defaults && args.sessionId !== undefined) {
    return { status: 'rejected', reason: 'defaults-are-not-session-settings' }
  }
  const target = defaults
    ? undefined
    : args.sessionId ?? (operation === 'create' || operation === 'list' ? undefined : source)
  if (target !== undefined && !id(target)) return { status: 'rejected', reason: 'invalid-session-id' }
  const normalized: Data = { ...args, ...(target === undefined ? {} : { sessionId: target }) }
  const params = object(args.params) ?? {}
  if (args.params !== undefined && !object(args.params)) return { status: 'rejected', reason: 'invalid-parameters' }
  if (
    params.sessionId !== undefined && params.sessionId !== target
    || params.threadId !== undefined && target !== undefined && params.threadId !== target
  ) {
    return { status: 'rejected', reason: 'session-target-mismatch' }
  }
  const guard = async (value = normalized) => await authority.sessionTurnGuard?.(value, metadata)
  const check = async () => (beforeEffect === undefined || await beforeEffect()) && await guard() === undefined
  try {
    const denied = await guard()
    if (denied !== undefined) return denied
    if (operation === 'list') {
      return await suite.list(normalized, async sessionId => await guard({ ...normalized, sessionId }) === undefined)
    }
    if (operation === 'watch') {
      const result = await suite.watch(normalized)
      return await guard() ?? result
    }
    if (operation === 'requests') {
      const confirmation = object(metadata)?.['cordisx/humanSessionRequestConfirmation']
      return await suite.requests(normalized, confirmation, source, check)
    }
    if (operation === 'read') {
      const view = String(args.view)
      const request = defaults ? params : { ...params, sessionId: target }
      if (view === 'execution' || view === 'execution-defaults') {
        return await authority.execution?.(
          view === 'execution' ? 'execution-settings' : 'execution-defaults',
          request,
          metadata,
        )
          ?? { status: 'unavailable', reason: 'execution-settings-unavailable' }
      }
      if (['fast', 'project', 'model-defaults'].includes(view)) {
        return await authority.configuration?.(view, request, metadata)
          ?? { status: 'unavailable', reason: 'session-settings-unavailable' }
      }
      return await suite.read(normalized)
    }
    if (operation === 'interrupt') return await suite.interrupt(normalized, source, check)
    if (operation === 'send') return await suite.send(normalized, source, check)
    if (operation === 'manage') return await suite.manage(normalized, source, check)
    if (operation === 'create') {
      return await suite.once('create', normalized, source, async () => {
        if (args.kind === 'native') return await suite.nativeEffect('thread/start', normalized, source, check)
        if (args.kind !== 'task' || !authority.createTask) {
          return { status: 'unavailable', reason: 'task-creation-unavailable' }
        }
        if (!await check()) return { status: 'rejected', reason: 'session-authority-changed' }
        const result = await authority.createTask({ ...params, operationId: args.operationId }, metadata)
        return object(result) ?? { status: 'unavailable', reason: 'task-creation-unavailable' }
      })
    }
    if (operation === 'update') {
      const action = String(args.action)
      if (['settings', 'turn-settings', 'goal-set', 'goal-clear'].includes(action)) {
        return await suite.updateNative(normalized, source, check)
      }
      return await suite.once('update', normalized, source, async (): Promise<Result> => {
        if (!await check()) return { status: 'rejected', reason: 'session-authority-changed' }
        let result: unknown
        if (action === 'provider') result = await selectProvider({ ...params, threadId: target })
        else if (action === 'execution' || action === 'execution-defaults') {
          result = await authority.execution?.(
            action === 'execution' ? 'execution-settings-set' : 'execution-defaults-set',
            defaults ? params : { ...params, sessionId: target },
            metadata,
          )
        } else if (['fast', 'project', 'model-defaults'].includes(action)) {
          result = await authority.configuration?.(
            `${action}-set`,
            defaults ? params : { ...params, sessionId: target },
            metadata,
          )
        } else return { status: 'rejected', reason: 'invalid-session-action' }
        return object(result) ?? { status: 'unavailable', reason: 'session-settings-unavailable' }
      })
    }
    return { status: 'rejected', reason: 'invalid-session-operation' }
  } catch {
    return { status: 'unavailable', reason: 'session-operations-unavailable' }
  }
}
