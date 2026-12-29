import { useEffect, useRef, useSyncExternalStore } from 'react'
import {
  detectShortcutPlatform,
  isValidShortcutId,
  MAX_SHORTCUT_CATALOG_ENTRIES,
  MAX_SHORTCUT_OVERRIDES,
  normalizeShortcutBinding,
  parseShortcutBindings,
  type PlatformShortcutDefault,
  resolveDefaultShortcutBinding,
  type ShortcutDefinition,
  type ShortcutPlatform,
} from '../../shortcuts.js'

export const HOST_SHORTCUT_OVERRIDES_STORAGE_KEY = 'cordisx.manager.shortcuts.overrides.v1'
export const HOST_SHORTCUT_CATALOG_STORAGE_KEY = 'cordisx.manager.shortcuts.catalog.v1'

export interface HostShortcutLayeredMeta {
  readonly synced: boolean
  readonly canManagePlatform: boolean
  readonly overridesLocked: boolean
  readonly overridesProvenance: 'default' | 'platform' | 'team' | 'user'
  readonly platformOverrides: Readonly<Record<string, string>>
}

export interface HostShortcutRegistrySnapshot {
  readonly revision: number
  readonly definitions: readonly ShortcutDefinition[]
  readonly liveIds: ReadonlySet<string>
  readonly overrides: Readonly<Record<string, string>>
  readonly layeredMeta: HostShortcutLayeredMeta
}

export interface UseShortcutBindingOptions {
  readonly fallback?: PlatformShortcutDefault
  readonly platform?: ShortcutPlatform
}

export interface UseShortcutBindingsOptions<Id extends string = string> {
  readonly fallbacks?: Partial<Readonly<Record<Id, PlatformShortcutDefault>>>
  readonly platform?: ShortcutPlatform
}

const DEFAULT_META: HostShortcutLayeredMeta = Object.freeze({
  synced: false,
  canManagePlatform: false,
  overridesLocked: false,
  overridesProvenance: 'default',
  platformOverrides: Object.freeze({}),
})

const getStorage = (win?: Window | null): Storage | undefined => {
  try {
    return (win ?? (typeof window !== 'undefined' ? window : undefined))?.localStorage
  } catch {
    return undefined
  }
}

function parseOverrides(raw: unknown): Readonly<Record<string, string>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  let n = 0
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidShortcutId(id) || typeof v !== 'string') continue
    const t = v.trim()
    const norm = t === '' ? '' : normalizeShortcutBinding(t, '__invalid__')
    if (norm === '__invalid__') continue
    out[id] = norm
    if (++n >= MAX_SHORTCUT_OVERRIDES) break
  }
  return out
}

function isCatalogDef(raw: unknown): raw is ShortcutDefinition {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const d = raw as Record<string, unknown>
  return isValidShortcutId(d.id) && typeof d.pluginId === 'string' && d.pluginLabel !== undefined
    && Boolean(d.scene && typeof d.scene === 'object' && typeof (d.scene as Record<string, unknown>).id === 'string')
    && d.label !== undefined && d.defaultBinding !== undefined
}

function parseCatalog(raw: unknown): Map<string, ShortcutDefinition> {
  const out = new Map<string, ShortcutDefinition>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isCatalogDef(v) && v.id === id) {
      out.set(id, v)
      if (out.size >= MAX_SHORTCUT_CATALOG_ENTRIES) break
    }
  }
  return out
}

function readJson(storage: Storage | undefined, key: string): unknown {
  try {
    const raw = storage?.getItem(key)
    return raw && raw.length <= 131_072 ? JSON.parse(raw) : undefined
  } catch {
    return undefined
  }
}

function writeJson(storage: Storage | undefined, key: string, value: unknown): void {
  try {
    storage?.setItem(key, JSON.stringify(value))
  } catch {}
}

export interface ShortcutStoreState {
  listeners: Set<() => void>
  live: Map<symbol, readonly ShortcutDefinition[]>
  staticDefs: Map<string, ShortcutDefinition>
  catalog: Map<string, ShortcutDefinition>
  overrides: Readonly<Record<string, string>>
  meta: HostShortcutLayeredMeta
  loaded: boolean
  hydrated: WeakSet<Window>
  bound: WeakSet<Window>
  timer: ReturnType<typeof setTimeout> | undefined
  rev: number
  snap: HostShortcutRegistrySnapshot | undefined
}

const KEY = '__cordisxHostShortcutRegistryV1'

function state(): ShortcutStoreState {
  const g = globalThis as unknown as Record<string, ShortcutStoreState | undefined>
  return (g[KEY] ??= {
    listeners: new Set(),
    live: new Map(),
    staticDefs: new Map(),
    catalog: new Map(),
    overrides: {},
    meta: DEFAULT_META,
    loaded: false,
    hydrated: new WeakSet(),
    bound: new WeakSet(),
    timer: undefined,
    rev: 0,
    snap: undefined,
  })
}

function emit(s: ShortcutStoreState): void {
  s.rev += 1
  s.snap = undefined
  for (const fn of s.listeners) fn()
}

function ensureLoaded(s: ShortcutStoreState, win?: Window | null): void {
  const storage = getStorage(win)
  if (!s.loaded) {
    s.loaded = true
    s.overrides = parseOverrides(readJson(storage, HOST_SHORTCUT_OVERRIDES_STORAGE_KEY))
    s.catalog = parseCatalog(readJson(storage, HOST_SHORTCUT_CATALOG_STORAGE_KEY))
    s.snap = undefined
  }
  const w = win ?? (typeof window !== 'undefined' ? window : null)
  if (w && !s.bound.has(w)) {
    s.bound.add(w)
    w.addEventListener('storage', e => {
      let changed = false
      if (e.key === null || e.key === HOST_SHORTCUT_OVERRIDES_STORAGE_KEY) {
        const next = parseOverrides(readJson(getStorage(w), HOST_SHORTCUT_OVERRIDES_STORAGE_KEY))
        if (JSON.stringify(next) !== JSON.stringify(s.overrides)) {
          s.overrides = next
          changed = true
        }
      }
      if (e.key === null || e.key === HOST_SHORTCUT_CATALOG_STORAGE_KEY) {
        const next = parseCatalog(readJson(getStorage(w), HOST_SHORTCUT_CATALOG_STORAGE_KEY))
        if (JSON.stringify([...next]) !== JSON.stringify([...s.catalog])) {
          s.catalog = next
          changed = true
        }
      }
      if (changed) emit(s)
    })
  }
}

function liveMap(s: ShortcutStoreState): Map<string, ShortcutDefinition> {
  const m = new Map<string, ShortcutDefinition>()
  for (const list of s.live.values()) for (const d of list) m.set(d.id, d)
  return m
}

function subscribe(s: ShortcutStoreState, fn: () => void, win?: Window | null): () => void {
  ensureLoaded(s, win)
  s.listeners.add(fn)
  return () => {
    s.listeners.delete(fn)
  }
}

function triggerServerHydrate(win?: Window | null): void {
  const w = win ?? (typeof window !== 'undefined' ? window : null)
  if (!w || (w.location?.protocol !== 'http:' && w.location?.protocol !== 'https:')) return
  void import('./shortcut-registry-sync.js').then(m => m.hydrateShortcutsFromServer(w)).catch(() => {})
}

function persistOverrides(s: ShortcutStoreState, next: Readonly<Record<string, string>>, win?: Window | null): void {
  s.overrides = next
  writeJson(getStorage(win), HOST_SHORTCUT_OVERRIDES_STORAGE_KEY, next)
  emit(s)
  if (s.meta.synced) {
    void import('./shortcut-registry-sync.js').then(m => m.syncShortcutOverridesToServer(next, win)).catch(() => {})
  }
}

export const __shortcutStoreInternal = Object.freeze({
  state,
  emit,
  ensureLoaded,
  getStorage,
  liveMap,
  parseCatalog,
  subscribe,
  writeJson,
})

export function syncStaticManifestShortcuts(definitions: readonly ShortcutDefinition[]): void {
  const s = state()
  const next = new Map<string, ShortcutDefinition>()
  for (const def of definitions) {
    if (!isCatalogDef(def)) continue
    next.set(def.id, def)
    if (next.size >= MAX_SHORTCUT_CATALOG_ENTRIES) break
  }
  if (next.size === s.staticDefs.size) {
    let same = true
    for (const [id, def] of next) {
      if (JSON.stringify(s.staticDefs.get(id)) !== JSON.stringify(def)) {
        same = false
        break
      }
    }
    if (same) return
  }
  s.staticDefs = next
  emit(s)
}

export function registerShortcutDefinitions(definitions: readonly ShortcutDefinition[]): () => void {
  const s = state()
  ensureLoaded(s)
  const valid = definitions.filter(isCatalogDef)
  if (valid.length === 0) return () => {}
  const tok = Symbol()
  s.live.set(tok, valid)
  let catChanged = false
  for (const d of valid) {
    if (JSON.stringify(s.catalog.get(d.id)) !== JSON.stringify(d)) {
      if (s.catalog.has(d.id) || s.catalog.size < MAX_SHORTCUT_CATALOG_ENTRIES) {
        s.catalog.set(d.id, d)
        catChanged = true
      }
    }
  }
  if (catChanged) {
    writeJson(getStorage(), HOST_SHORTCUT_CATALOG_STORAGE_KEY, Object.fromEntries(s.catalog))
    if (s.meta.synced) {
      void import('./shortcut-registry-sync.js').then(m => m.scheduleShortcutCatalogSync()).catch(() => {})
    }
  }
  emit(s)
  return () => {
    if (s.live.delete(tok)) emit(s)
  }
}

export function useRegisteredShortcuts(definitions: readonly ShortcutDefinition[]): void {
  const ref = useRef(definitions)
  ref.current = definitions
  const sig = JSON.stringify(definitions)
  useEffect(() => registerShortcutDefinitions(ref.current), [sig])
}

export function getShortcutBinding(id: string, options?: UseShortcutBindingOptions): string {
  const s = state()
  ensureLoaded(s)
  const platform = options?.platform ?? detectShortcutPlatform()
  if (Object.hasOwn(s.overrides, id)) return s.overrides[id] ?? ''
  const def = liveMap(s).get(id) ?? s.staticDefs.get(id) ?? s.catalog.get(id)
  if (def) return resolveDefaultShortcutBinding(def.defaultBinding, platform)
  return options?.fallback !== undefined ? resolveDefaultShortcutBinding(options.fallback, platform) : ''
}

export function useShortcutBinding(id: string, options?: UseShortcutBindingOptions): string {
  const s = state()
  useEffect(() => triggerServerHydrate(), [])
  const read = () => getShortcutBinding(id, options)
  return useSyncExternalStore(fn => subscribe(s, fn), read, read)
}

export function useShortcutBindings<const Ids extends readonly string[]>(
  ids: Ids,
  options?: UseShortcutBindingsOptions<Ids[number]>,
): Readonly<Record<Ids[number], string>> {
  const s = state()
  const ref = useRef<Readonly<Record<string, string>> | undefined>(undefined)
  useEffect(() => triggerServerHydrate(), [])
  const read = (): Readonly<Record<Ids[number], string>> => {
    const next: Record<string, string> = {}
    let changed = ref.current === undefined || Object.keys(ref.current).length !== ids.length
    for (const id of ids) {
      const fb = options?.fallbacks?.[id as Ids[number]]
      const val = getShortcutBinding(id, {
        ...(options?.platform === undefined ? {} : { platform: options.platform }),
        ...(fb === undefined ? {} : { fallback: fb }),
      })
      next[id] = val
      if (!changed && ref.current?.[id] !== val) changed = true
    }
    if (!changed && ref.current) return ref.current as Readonly<Record<Ids[number], string>>
    return (ref.current = Object.freeze(next)) as Readonly<Record<Ids[number], string>>
  }
  return useSyncExternalStore(fn => subscribe(s, fn), read, read)
}

export function setShortcutOverride(
  id: string,
  rawBinding: string,
  options?: { readonly platform?: ShortcutPlatform },
  win?: Window | null,
): void {
  const s = state()
  ensureLoaded(s, win)
  if (!isValidShortcutId(id) || s.meta.overridesLocked) return
  const def = liveMap(s).get(id) ?? s.staticDefs.get(id) ?? s.catalog.get(id)
  const trimmed = rawBinding.trim()
  let norm: string
  if (trimmed === '') {
    if (def && def.allowEmpty === false) return
    norm = ''
  } else {
    norm = normalizeShortcutBinding(trimmed, '__invalid__')
    if (norm === '__invalid__') return
    const presets = def?.restrictToPresets === true ? def.allowedPresets : undefined
    if (presets && !presets.includes(norm) && !parseShortcutBindings(norm).every(c => presets.includes(c))) return
  }
  const platform = options?.platform ?? detectShortcutPlatform()
  const defVal = def ? resolveDefaultShortcutBinding(def.defaultBinding, platform) : undefined
  const next: Record<string, string> = { ...s.overrides }
  if (defVal !== undefined && norm === defVal) delete next[id]
  else next[id] = norm
  if (JSON.stringify(next) !== JSON.stringify(s.overrides)) persistOverrides(s, next, win)
}

export function resetShortcutOverride(id: string, win?: Window | null): void {
  const s = state()
  ensureLoaded(s, win)
  if (s.meta.overridesLocked || !Object.hasOwn(s.overrides, id)) return
  const next: Record<string, string> = { ...s.overrides }
  delete next[id]
  persistOverrides(s, next, win)
}

export function resetAllShortcutOverrides(win?: Window | null): void {
  const s = state()
  ensureLoaded(s, win)
  if (s.meta.overridesLocked || Object.keys(s.overrides).length === 0) return
  persistOverrides(s, {}, win)
}

export function resetHostShortcutRegistryForTests(): void {
  const s = state()
  if (s.timer !== undefined) clearTimeout(s.timer)
  s.timer = undefined
  s.live.clear()
  s.staticDefs = new Map()
  s.catalog = new Map()
  s.overrides = {}
  s.meta = DEFAULT_META
  s.loaded = false
  s.hydrated = new WeakSet()
  s.bound = new WeakSet()
  s.rev += 1
  s.snap = undefined
}
