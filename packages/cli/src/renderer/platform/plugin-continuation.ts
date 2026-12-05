import type { Context } from '@deepseek-ai/cordis'
import type { CordisXPlatform, CordisXPlatformSessionRef, CordisXPluginIdentity } from '../../contracts.js'

type Continuation = NonNullable<CordisXPlatform['tasks']['continuation']>
type AuthorizeRead = (source: CordisXPlatformSessionRef) => Promise<string | undefined>
export type ContinuationFactory = (
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
  authorizeRead: AuthorizeRead,
) => Continuation | undefined

const active = new WeakMap<Context, { identity: CordisXPluginIdentity; continuation: Continuation }>()

/** Keep the disclosure and its trusted review inside the same plugin lifetime. */
export function pluginContinuation(
  ctx: Context,
  identity: CordisXPluginIdentity | undefined,
  factory: ContinuationFactory | undefined,
  authorizeRead: AuthorizeRead,
): Continuation | undefined {
  if (!identity || !factory) return undefined
  const current = active.get(ctx)
  if (current) {
    return current.identity.id === identity.id && current.identity.source === identity.source
      ? current.continuation
      : undefined
  }
  const controller = new AbortController()
  const continuation = factory(identity, controller.signal, authorizeRead)
  if (!continuation) return undefined
  active.set(ctx, { identity, continuation })
  ctx.effect(() => () => {
    active.delete(ctx)
    controller.abort()
  }, 'platform continuation')
  return continuation
}
