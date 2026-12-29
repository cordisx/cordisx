import type * as React from 'react'
import type { ShortcutDefinition, ShortcutPlatform } from './shortcuts.js'
import type { ShortcutRecorderProps } from './renderer/host-ui/ShortcutRecorder.js'
import type { UseShortcutBindingOptions, UseShortcutBindingsOptions } from './renderer/host-ui/shortcut-registry.js'

export type {
  LocalizedShortcutText,
  ParsedShortcutBinding,
  PlatformShortcutDefault,
  ShortcutConflictEntry,
  ShortcutDefinition,
  ShortcutKeyboardEventLike,
  ShortcutPlatform,
  ShortcutSceneDescriptor,
} from './shortcuts.js'
export {
  detectShortcutPlatform,
  findShortcutSceneConflicts,
  formatShortcutLabel,
  formatShortcutTokens,
  matchesShortcutEvent,
  MAX_SHORTCUT_CHORDS,
  normalizeShortcutBinding,
  normalizeShortcutFromEvent,
  parseShortcutBinding,
  parseShortcutBindings,
  resolveDefaultShortcutBinding,
  resolveLocalizedShortcutText,
} from './shortcuts.js'
export type { ShortcutRecorderProps, UseShortcutBindingOptions, UseShortcutBindingsOptions }

function sharedUiComponent<Props>(name: string): React.ComponentType<Props> {
  return function UnavailableHostShortcutComponent(props: Props): React.ReactElement {
    const runtime = (globalThis as unknown as {
      readonly __cordisxSharedReactRuntime?: {
        readonly React?: { readonly createElement: (type: unknown, props?: unknown) => React.ReactElement }
        readonly ui?: Readonly<Record<string, unknown>>
      }
    }).__cordisxSharedReactRuntime
    const Impl = runtime?.ui?.[name]
    if (typeof Impl === 'function' && typeof runtime?.React?.createElement === 'function') {
      return runtime.React.createElement(Impl, props)
    }
    throw new Error(`${name} is available only inside the CordisX renderer Host`)
  }
}

export const ShortcutRecorder: React.ComponentType<ShortcutRecorderProps> = sharedUiComponent<ShortcutRecorderProps>(
  'ShortcutRecorder',
)

function sharedUiFunction<Fn extends (...args: never[]) => unknown>(name: string): Fn {
  return ((...args: Parameters<Fn>): ReturnType<Fn> => {
    const runtime = (globalThis as unknown as {
      readonly __cordisxSharedReactRuntime?: {
        readonly ui?: Readonly<Record<string, unknown>>
      }
    }).__cordisxSharedReactRuntime
    const impl = runtime?.ui?.[name]
    if (typeof impl === 'function') {
      return (impl as (...callArgs: Parameters<Fn>) => ReturnType<Fn>)(...args)
    }
    throw new Error(`${name} is available only inside the CordisX renderer Host`)
  }) as Fn
}

export const registerShortcutDefinitions: (definitions: readonly ShortcutDefinition[]) => () => void = sharedUiFunction(
  'registerShortcutDefinitions',
)

export const useRegisteredShortcuts: (definitions: readonly ShortcutDefinition[]) => void = sharedUiFunction(
  'useRegisteredShortcuts',
)

export const getShortcutBinding: (id: string, options?: UseShortcutBindingOptions) => string = sharedUiFunction(
  'getShortcutBinding',
)

export const useShortcutBinding: (id: string, options?: UseShortcutBindingOptions) => string = sharedUiFunction(
  'useShortcutBinding',
)

export const useShortcutBindings = <const Ids extends readonly string[]>(
  ids: Ids,
  options?: UseShortcutBindingsOptions<Ids[number]>,
): Readonly<Record<Ids[number], string>> =>
  sharedUiFunction<
    (ids: readonly string[], options?: UseShortcutBindingsOptions) => Readonly<Record<string, string>>
  >('useShortcutBindings')(ids, options) as Readonly<Record<Ids[number], string>>

export const setShortcutOverride: (
  id: string,
  binding: string,
  options?: { readonly platform?: ShortcutPlatform },
) => void = sharedUiFunction('setShortcutOverride')

export const resetShortcutOverride: (id: string) => void = sharedUiFunction('resetShortcutOverride')

export const resetAllShortcutOverrides: () => void = sharedUiFunction('resetAllShortcutOverrides')
