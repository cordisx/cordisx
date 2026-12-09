import type { Context } from '@deepseek-ai/cordis'
import type {
  CordisXPlatformCapability,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXPluginIdentity,
  CordisXTaskStreamEvent,
  CordisXTaskStreamSubscribeRequest,
  CordisXTaskStreamSubscribeResult,
} from '../../contracts.js'
import { isValidTaskStreamTarget } from '../../platform-task-stream.js'
import type { RequestedScope } from './platform-permission-store.js'
import type { AuthorizationGrant } from './platform-permission-types.js'

export async function authorizePluginTaskStream(
  request: CordisXTaskStreamSubscribeRequest,
  silent: boolean,
  authorize: (
    capability: CordisXPlatformCapability,
    requested: RequestedScope,
    silent: boolean,
  ) => Promise<CordisXPlatformResult<AuthorizationGrant>>,
  ensureSessionScope: (
    grant: AuthorizationGrant,
    session: CordisXPlatformSessionRef,
  ) => Promise<CordisXPlatformResult<true>>,
): Promise<
  | { readonly ok: true; readonly authorizationRequestId?: string }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
> {
  if (request.kind === 'status') {
    const grant = await authorize('tasks.catalog.read', {}, silent)
    if (!grant.ok) return { ok: false, error: grant.error }
    return {
      ok: true,
      ...(grant.value.ownerRequestId === undefined ? {} : { authorizationRequestId: grant.value.ownerRequestId }),
    }
  }
  const ref: CordisXPlatformSessionRef = {
    providerId: request.session.providerId,
    remoteSessionId: request.session.sessionId,
  }
  const grant = await authorize('tasks.content.read', { providerId: ref.providerId, session: ref }, silent)
  if (!grant.ok) return { ok: false, error: grant.error }
  const scoped = await ensureSessionScope(grant.value, ref)
  if (!scoped.ok) return { ok: false, error: scoped.error }
  return {
    ok: true,
    ...(grant.value.ownerRequestId === undefined ? {} : { authorizationRequestId: grant.value.ownerRequestId }),
  }
}

export type TaskStreamAuthorize = (
  request: CordisXTaskStreamSubscribeRequest,
  silent: boolean,
) => Promise<
  | { readonly ok: true; readonly authorizationRequestId?: string }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
>

export type TaskStreamSubscribeFn = (
  request: CordisXTaskStreamSubscribeRequest,
  listener: (event: CordisXTaskStreamEvent) => void,
) => Promise<CordisXTaskStreamSubscribeResult>

export type TaskStreamSubscribeFactory = (
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
  authorize: TaskStreamAuthorize,
) => TaskStreamSubscribeFn | undefined

const activeStreams = new WeakMap<
  Context,
  { identity: CordisXPluginIdentity; subscribe: TaskStreamSubscribeFn }
>()

/** Bind `platform.tasks.subscribe` to a plugin's lifetime and permission authority. */
export function pluginTaskStreamSubscribe(
  ctx: Context,
  identity: CordisXPluginIdentity | undefined,
  factory: TaskStreamSubscribeFactory | undefined,
  authorize: TaskStreamAuthorize,
): TaskStreamSubscribeFn | undefined {
  if (!identity || !factory) return undefined
  const prior = activeStreams.get(ctx)
  if (prior) {
    return prior.identity.id === identity.id && prior.identity.source === identity.source
      ? prior.subscribe
      : undefined
  }
  const controller = new AbortController()
  const activeUnsubs = new Set<() => void>()
  const inner = factory(identity, controller.signal, authorize)
  if (!inner) return undefined

  const subscribe: TaskStreamSubscribeFn = async (request, listener) => {
    if (controller.signal.aborted) {
      return { ok: false, error: { code: 'unavailable', message: 'Plugin context is no longer active' } }
    }
    if (!request || typeof listener !== 'function') {
      return { ok: false, error: { code: 'invalid-request', message: 'Invalid stream subscription arguments' } }
    }
    if (request.kind === 'session' && !isValidTaskStreamTarget(request.session)) {
      return { ok: false, error: { code: 'invalid-request', message: 'Invalid session stream target' } }
    }
    if (request.kind !== 'session' && request.kind !== 'status') {
      return { ok: false, error: { code: 'invalid-request', message: 'Unsupported stream subscription kind' } }
    }
    const result = await inner(request, event => {
      if (!controller.signal.aborted) listener(event)
    })
    if (!result.ok) return result
    if (controller.signal.aborted) {
      result.value.unsubscribe()
      return { ok: false, error: { code: 'unavailable', message: 'Plugin context is no longer active' } }
    }
    const wrappedUnsub = () => {
      if (!activeUnsubs.delete(wrappedUnsub)) return
      result.value.unsubscribe()
    }
    activeUnsubs.add(wrappedUnsub)
    return { ok: true, value: { unsubscribe: wrappedUnsub } }
  }

  activeStreams.set(ctx, { identity, subscribe })
  ctx.effect(() => () => {
    activeStreams.delete(ctx)
    controller.abort()
    for (const unsub of [...activeUnsubs]) unsub()
    activeUnsubs.clear()
  }, 'platform task stream')
  return subscribe
}
