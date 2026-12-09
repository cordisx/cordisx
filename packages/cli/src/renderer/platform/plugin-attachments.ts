import type { Context } from '@deepseek-ai/cordis'
import type { CordisXPlatformAttachments, CordisXPlatformWorkspace, CordisXPluginIdentity } from '../../contracts.js'

export type AttachmentsFactory = (
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
) => CordisXPlatformAttachments | undefined

export type WorkspaceFactory = (
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
) => CordisXPlatformWorkspace | undefined

const activeAttachments = new WeakMap<
  Context,
  { identity: CordisXPluginIdentity; value: CordisXPlatformAttachments }
>()
const activeWorkspace = new WeakMap<
  Context,
  { identity: CordisXPluginIdentity; value: CordisXPlatformWorkspace }
>()

export function pluginAttachments(
  ctx: Context,
  identity: CordisXPluginIdentity | undefined,
  factory: AttachmentsFactory | undefined,
): CordisXPlatformAttachments | undefined {
  if (!identity || !factory) return undefined
  const prior = activeAttachments.get(ctx)
  if (prior) {
    return prior.identity.id === identity.id && prior.identity.source === identity.source
      ? prior.value
      : undefined
  }
  const controller = new AbortController()
  const value = factory(identity, controller.signal)
  if (!value) return undefined
  activeAttachments.set(ctx, { identity, value })
  ctx.effect(() => () => {
    activeAttachments.delete(ctx)
    controller.abort()
  }, 'platform attachments')
  return value
}

export function pluginWorkspace(
  ctx: Context,
  identity: CordisXPluginIdentity | undefined,
  factory: WorkspaceFactory | undefined,
): CordisXPlatformWorkspace | undefined {
  if (!identity || !factory) return undefined
  const prior = activeWorkspace.get(ctx)
  if (prior) {
    return prior.identity.id === identity.id && prior.identity.source === identity.source
      ? prior.value
      : undefined
  }
  const controller = new AbortController()
  const value = factory(identity, controller.signal)
  if (!value) return undefined
  activeWorkspace.set(ctx, { identity, value })
  ctx.effect(() => () => {
    activeWorkspace.delete(ctx)
    controller.abort()
  }, 'platform workspace')
  return value
}
