import { LazyShortcutRecorder } from './host-ui/LazyRuntimePrimitives.js'
import {
  getShortcutBinding,
  registerShortcutDefinitions,
  resetAllShortcutOverrides,
  resetShortcutOverride,
  setShortcutOverride,
  useRegisteredShortcuts,
  useShortcutBinding,
  useShortcutBindings,
} from './host-ui/shortcut-registry.js'
import {
  detectShortcutPlatform,
  findShortcutSceneConflicts,
  formatShortcutLabel,
  formatShortcutTokens,
  matchesShortcutEvent,
  normalizeShortcutBinding,
  normalizeShortcutFromEvent,
  parseShortcutBinding,
  parseShortcutBindings,
  resolveDefaultShortcutBinding,
  resolveLocalizedShortcutText,
} from '../shortcuts.js'

export const SHARED_REACT_SHORTCUT_UI = Object.freeze({
  ShortcutRecorder: LazyShortcutRecorder,
  registerShortcutDefinitions,
  useRegisteredShortcuts,
  getShortcutBinding,
  useShortcutBinding,
  useShortcutBindings,
  setShortcutOverride,
  resetShortcutOverride,
  resetAllShortcutOverrides,
  detectShortcutPlatform,
  findShortcutSceneConflicts,
  formatShortcutLabel,
  formatShortcutTokens,
  matchesShortcutEvent,
  normalizeShortcutBinding,
  normalizeShortcutFromEvent,
  parseShortcutBinding,
  parseShortcutBindings,
  resolveDefaultShortcutBinding,
  resolveLocalizedShortcutText,
})

export type SharedReactShortcutUi = typeof SHARED_REACT_SHORTCUT_UI
