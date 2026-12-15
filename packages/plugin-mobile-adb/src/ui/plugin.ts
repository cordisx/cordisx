import type { MobileAdbClient } from '../mobile-adb-client.js'
import type { ConversationPaneRegistryV1 } from '../types.js'
import { registerMobileAdbPaneProvider } from './conversation-pane-register.js'

export const name = 'mobile-adb'
export const inject = [] as const

export interface MobileAdbRendererPluginContext {
  readonly effect?: (callback: () => (() => void) | void, label?: string) => unknown
}

export interface MobileAdbPluginApplyOptions {
  readonly client?: MobileAdbClient | undefined
  readonly registry?: ConversationPaneRegistryV1 | undefined
}

/**
 * CordisX Web Manager UI entry for `@cordisx/plugin-mobile-adb`.
 *
 * Registers `MobileAdbPane` into `cordisx.conversation-pane/v1` (with startup queue fallback).
 * Strictly reversible on fiber disposal.
 */
export function apply(
  ctx?: MobileAdbRendererPluginContext,
  options: MobileAdbPluginApplyOptions = {},
): () => void {
  const disposeProvider = registerMobileAdbPaneProvider({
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

  ctx?.effect?.(() => dispose, 'cordisx: plugin-mobile-adb')
  return dispose
}
