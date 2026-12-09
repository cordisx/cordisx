import type { Context } from '@deepseek-ai/cordis'
import type { CordisXPlatformMcpApps, CordisXPluginIdentity } from '../../contracts.js'

export type McpAppsFactory = (
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
) => CordisXPlatformMcpApps | undefined

const active = new WeakMap<Context, { identity: CordisXPluginIdentity; value: CordisXPlatformMcpApps }>()

export function pluginMcpApps(
  ctx: Context,
  identity: CordisXPluginIdentity | undefined,
  factory: McpAppsFactory | undefined,
): CordisXPlatformMcpApps | undefined {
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
  }, 'platform mcp apps')
  return value
}
