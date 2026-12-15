import type { DesktopCuaPaneClient } from '../cua-pane-client.js'
import type { ConversationPaneRegistryV1 } from '../types.js'
import { registerDesktopCuaPaneProvider } from './conversation-pane-register.js'

export const name = 'desktop-cua'
export const inject = [] as const

export interface DesktopCuaRendererPluginContext {
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
}

export interface DesktopCuaPluginApplyOptions {
  readonly client?: DesktopCuaPaneClient | undefined
  readonly registry?: ConversationPaneRegistryV1 | undefined
}

/**
 * CordisX Web Manager UI entry for `@cordisx/plugin-desktop-cua`.
 *
 * Registers `DesktopCuaPane` into `cordisx.conversation-pane/v1` (with startup queue fallback).
 * Strictly reversible on fiber disposal.
 */
export function apply(
  ctx?: DesktopCuaRendererPluginContext,
  options: DesktopCuaPluginApplyOptions = {},
): () => void {
  const disposeProvider = registerDesktopCuaPaneProvider({
    client: options.client,
    registry: options.registry,
  })

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    try {
      disposeProvider()
    } catch {
      // Best-effort reversible cleanup.
    }
  }

  ctx?.effect?.(() => dispose, 'cordisx: plugin-desktop-cua')
  return dispose
}
