import { attachedMessageCurrent, type NativeMessageScopeCheck } from './attached-codex-messages.js'
import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import { tryDispatchControlPlaneSession } from './control-plane-session-bridge.js'
import type { NativeAgentModelsAuthority } from './native-agent-models.js'
import { dispatchChannelAgentCodexSession } from './channel-agent-codex-dispatch.js'

type Data = Record<string, unknown>
type Result = Readonly<Record<string, unknown>>
const object = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512

/** Route the unified surface through the same source and Channel guards as existing controls. */
export async function dispatchUnifiedSession(
  authority: Pick<
    NativeAgentModelsAuthority,
    | 'sessionTools'
    | 'externalSessionOnce'
    | 'externalSessionTools'
    | 'channelCodexSessionTools'
    | 'sessionTurnGuard'
    | 'channel'
    | 'execution'
    | 'configuration'
    | 'createTask'
    | 'controlPlane'
    | 'homeDir'
  >,
  operation: string,
  input: unknown,
  metadata: unknown,
  beforeEffect: (() => Promise<boolean>) | undefined,
  selectProvider: (input: Data) => Promise<unknown>,
  attachedScope?: NativeMessageScopeCheck,
): Promise<unknown> {
  const suite = authority.sessionTools
  let args = object(input)
  let source = callerThreadId(metadata)
  const meta = object(metadata)
  if (!args) {
    return { status: 'rejected', reason: 'session-source-unavailable' }
  }
  const controlPlaneRouted = await tryDispatchControlPlaneSession(authority, operation, args, metadata, beforeEffect)
  if (controlPlaneRouted?.kind === 'handled') return controlPlaneRouted.result
  if (controlPlaneRouted?.kind === 'fallthrough') args = controlPlaneRouted.args
  if (args.runtime !== 'codex') {
    const once = authority.externalSessionOnce ?? suite
    if (!once) return { status: 'unavailable', reason: 'session-operations-unavailable' }
    if (!['claude', 'claude-code', 'agy', 'dsh'].includes(String(args.runtime)) || !authority.externalSessionTools) {
      return { status: 'unavailable', reason: 'runtime-session-operations-unavailable' }
    }
    try {
      const initial = await authority.sessionTurnGuard?.(args, metadata)
      const isChannel = meta?.['cordisx/channelContext'] !== undefined
        || object(initial)?.code === 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE'
      if (isChannel && initial !== undefined && object(initial)?.code !== 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE') {
        return initial
      }
      let channel: import('./session-acp-operations.js').ChannelAgentSessionScope | undefined
      let channelTurn: string | undefined
      let guard: () => Promise<unknown | undefined>
      if (isChannel) {
        const read = async () =>
          object(await authority.channel?.('agent-session-authority', { action: 'resolve' }, metadata))
        const origin = await read()
        if (
          origin?.status !== 'ok' || !id(origin.threadId) || !id(origin.turnId) || !id(origin.owner)
          || !object(origin.sourceSelection) || !Number.isSafeInteger(origin.taskRevision)
          || !Number.isSafeInteger(origin.policyRevision)
        ) return origin ?? { status: 'rejected', reason: 'channel-session-authority-unavailable' }
        source = origin.threadId
        channelTurn = origin.turnId
        const captured = {
          owner: origin.owner,
          taskRevision: origin.taskRevision,
          policyRevision: origin.policyRevision,
        }
        channel = {
          owner: origin.owner,
          sourceSelection: object(origin.sourceSelection)!,
          metadata: typeof meta?.['cordisx/channelContext'] === 'string'
            ? { 'cordisx/channelContext': meta['cordisx/channelContext'] }
            : {},
          validate: async selection =>
            object(
              await authority.channel?.('agent-session-authority', {
                action: 'check',
                ...captured,
                selection,
              }, metadata),
            )?.status === 'ok',
        }
        guard = async () => {
          const now = await read()
          return now?.status === 'ok' && now.owner === captured.owner && now.threadId === source
              && now.turnId === channelTurn && now.taskRevision === captured.taskRevision
              && now.policyRevision === captured.policyRevision
            ? undefined
            : { status: 'rejected', reason: 'channel-session-authority-changed' }
        }
      } else {
        if (initial !== undefined) return initial
        guard = async () => await authority.sessionTurnGuard?.(args, metadata)
      }
      if (!source) return { status: 'rejected', reason: 'session-source-unavailable' }
      const target = args.sessionId ?? (operation === 'create' || operation === 'list' ? undefined : source)
      if (target !== undefined && !id(target)) return { status: 'rejected', reason: 'invalid-session-id' }
      const normalized = { ...args, ...(target === undefined ? {} : { sessionId: target }) }
      if (!channel) guard = async () => await authority.sessionTurnGuard?.(normalized, metadata)
      const check = async () => (beforeEffect === undefined || await beforeEffect()) && await guard() === undefined
      const denied = await guard()
      if (denied !== undefined) return denied
      const external = await authority.externalSessionTools()
      if (!external) return { status: 'unavailable', reason: 'runtime-session-operations-unavailable' }
      const delegation = meta?.['cordisx/delegatedRuntimeSession'] === undefined
          && meta?.['cordisx/delegatedRuntimeToken'] === undefined
        ? undefined
        : { session: meta?.['cordisx/delegatedRuntimeSession'], token: meta?.['cordisx/delegatedRuntimeToken'] }
      const run = () =>
        external.call(operation, normalized, source!, channelTurn ?? callerTurnId(metadata), check, delegation, channel)
      const result = ['create', 'update', 'manage', 'send', 'interrupt'].includes(operation)
        ? await once.once(
          `external-${operation}`,
          {
            operationId: args.operationId,
            request: normalized,
            sourceThread: source,
            sourceTurn: channelTurn ?? callerTurnId(metadata),
          },
          channel ? `channel:${JSON.stringify([channel.owner, source])}` : `desktop:${source}`,
          run,
        )
        : await run()
      const changed = await guard()
      if (changed === undefined) return result
      return ['list', 'read', 'watch'].includes(operation) || operation === 'requests' && args.action === 'list'
        ? changed
        : { status: 'reconciliation-required', reason: 'session-authority-changed-after-effect' }
    } catch {
      return { status: 'unavailable', reason: 'runtime-session-operations-unavailable' }
    }
  }
  let initial: unknown
  try {
    initial = await authority.sessionTurnGuard?.(args, metadata)
  } catch {
    return { status: 'unavailable', reason: 'session-operations-unavailable' }
  }
  if (
    meta?.['cordisx/channelContext'] !== undefined
    || object(initial)?.code === 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE'
  ) {
    if (initial !== undefined && object(initial)?.code !== 'CHANNEL_SESSION_TURN_CONTROL_UNAVAILABLE') return initial
    if (!authority.channel || !authority.channelCodexSessionTools) {
      return { status: 'rejected', reason: 'session-source-unavailable' }
    }
    try {
      return await dispatchChannelAgentCodexSession(authority, operation, args, metadata, beforeEffect)
    } catch {
      return { status: 'unavailable', reason: 'channel-codex-sessions-unavailable' }
    }
  }
  if (initial !== undefined) return initial
  if (!suite) return { status: 'unavailable', reason: 'session-operations-unavailable' }
  if (!source || meta?.['cordisx/channelContext'] !== undefined) {
    return { status: 'rejected', reason: 'session-source-unavailable' }
  }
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
      return await suite.requests(normalized, check)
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
    if (operation === 'send') {
      // Channel-originated operations already passed through their own owner above.
      if (!attachedScope) return await suite.send(normalized, source, check)
      const current = attachedMessageCurrent(attachedScope, target, metadata, beforeEffect && check)
      if (!await current()) return { status: 'rejected', reason: 'session-scope-unavailable' }
      return await suite.send(normalized, source, current)
    }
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
