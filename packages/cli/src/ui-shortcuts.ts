import type { ShortcutDefinition, ShortcutPlatform } from './shortcuts.js'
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
  normalizeShortcutBinding,
  normalizeShortcutFromEvent,
  parseShortcutBinding,
  resolveDefaultShortcutBinding,
  resolveLocalizedShortcutText,
} from './shortcuts.js'
export type { UseShortcutBindingOptions, UseShortcutBindingsOptions }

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
