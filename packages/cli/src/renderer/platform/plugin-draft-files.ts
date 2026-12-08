import type { Context } from '@deepseek-ai/cordis'
import type { CordisXPlatformDraftFiles, CordisXPluginIdentity } from '../../contracts.js'

export type DraftFilesFactory = (
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
) => CordisXPlatformDraftFiles | undefined
const active = new WeakMap<Context, { identity: CordisXPluginIdentity; value: CordisXPlatformDraftFiles }>()

export function pluginDraftFiles(
  ctx: Context,
  identity: CordisXPluginIdentity | undefined,
  factory: DraftFilesFactory | undefined,
): CordisXPlatformDraftFiles | undefined {
  if (!identity || !factory) return undefined
  const prior = active.get(ctx)
  if (prior) {
    return prior.identity.id === identity.id && prior.identity.source === identity.source
      ? prior.value
      : undefined
  }
  const controller = new AbortController()
  const value = factory(identity, controller.signal)
  if (!value) return undefined
  active.set(ctx, { identity, value })
  ctx.effect(() => () => {
    active.delete(ctx)
    controller.abort()
  }, 'platform draft files')
  return value
}
