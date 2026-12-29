import {
  isValidShortcutId,
  MAX_SHORTCUT_CATALOG_ENTRIES,
  MAX_SHORTCUT_OVERRIDES,
  normalizeShortcutBinding,
  type ShortcutDefinition,
} from '../shortcuts.js'
import { sanitizeShortcutDefinition } from '../shortcuts-catalog.js'
import type { LayeredConfigNamespaceSpec } from './layered-config.js'

export const HOST_SHORTCUTS_NAMESPACE = 'host.shortcuts'

export function isValidShortcutOverridesMap(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_SHORTCUT_OVERRIDES) return false
  for (const [id, rawBinding] of entries) {
    if (!isValidShortcutId(id)) return false
    if (typeof rawBinding !== 'string') return false
    const trimmed = rawBinding.trim()
    if (trimmed !== '' && normalizeShortcutBinding(trimmed, '__invalid__') === '__invalid__') {
      return false
    }
  }
  return true
}

export function normalizeShortcutOverridesMap(value: unknown): Readonly<Record<string, string>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return Object.freeze({})
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  let count = 0
  for (const [id, rawBinding] of Object.entries(value as Record<string, unknown>)) {
    if (!isValidShortcutId(id) || typeof rawBinding !== 'string') continue
    const trimmed = rawBinding.trim()
    if (trimmed === '') {
      out[id] = ''
    } else {
      const normalized = normalizeShortcutBinding(trimmed, '__invalid__')
      if (normalized === '__invalid__') continue
      out[id] = normalized
    }
    count += 1
    if (count >= MAX_SHORTCUT_OVERRIDES) break
  }
  return Object.freeze({ ...out })
}

export function isValidShortcutCatalogMap(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_SHORTCUT_CATALOG_ENTRIES) return false
  for (const [id, rawDef] of entries) {
    if (!isValidShortcutId(id)) return false
    const sanitized = sanitizeShortcutDefinition(rawDef)
    if (!sanitized || sanitized.id !== id) return false
  }
  return true
}

export function normalizeShortcutCatalogMap(value: unknown): Readonly<Record<string, ShortcutDefinition>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return Object.freeze({})
  const out: Record<string, ShortcutDefinition> = Object.create(null) as Record<string, ShortcutDefinition>
  let count = 0
  for (const [id, rawDef] of Object.entries(value as Record<string, unknown>)) {
    if (!isValidShortcutId(id)) continue
    const sanitized = sanitizeShortcutDefinition(rawDef)
    if (!sanitized || sanitized.id !== id) continue
    out[id] = sanitized
    count += 1
    if (count >= MAX_SHORTCUT_CATALOG_ENTRIES) break
  }
  return Object.freeze({ ...out })
}

/**
 * Canonical Host keyboard shortcuts namespace (`host.shortcuts`).
 * Persists per-user (and optional platform-layer) shortcut overrides and last-seen
 * plugin-registered shortcut descriptor metadata across reloads and sessions.
 */
export const HOST_SHORTCUTS_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: HOST_SHORTCUTS_NAMESPACE,
  keys: Object.freeze({
    overrides: Object.freeze({
      defaultValue: Object.freeze({} as Readonly<Record<string, string>>),
      scope: 'user-overridable' as const,
      validate: isValidShortcutOverridesMap,
      normalize: normalizeShortcutOverridesMap,
    }),
    catalog: Object.freeze({
      defaultValue: Object.freeze({} as Readonly<Record<string, ShortcutDefinition>>),
      scope: 'user-overridable' as const,
      validate: isValidShortcutCatalogMap,
      normalize: normalizeShortcutCatalogMap,
    }),
  }),
})
