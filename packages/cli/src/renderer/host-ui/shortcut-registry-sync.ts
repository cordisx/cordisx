import { useEffect, useSyncExternalStore } from 'react'
import type { CordisXSessionPrincipalV1 } from '../../cli/manager-auth-principal.js'
import {
  isValidShortcutId,
  MAX_SHORTCUT_CATALOG_ENTRIES,
  MAX_SHORTCUT_OVERRIDES,
  normalizeShortcutBinding,
  type ShortcutDefinition,
  type ShortcutPlatform,
} from '../../shortcuts.js'
import {
  __shortcutStoreInternal,
  HOST_SHORTCUT_CATALOG_STORAGE_KEY,
  HOST_SHORTCUT_OVERRIDES_STORAGE_KEY,
  type HostShortcutLayeredMeta,
  type HostShortcutRegistrySnapshot,
  resetAllShortcutOverrides,
  resetShortcutOverride,
  setShortcutOverride,
} from './shortcut-registry.js'

type PrincipalWindow = Window & { readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1 }
type LayeredPayload = {
  readonly effective?: { readonly overrides?: unknown; readonly catalog?: unknown }
  readonly provenance?: Readonly<Record<string, unknown>>
  readonly locked?: Readonly<Record<string, unknown>>
  readonly layers?: { readonly platform?: { readonly overrides?: unknown } }
  readonly canManagePlatform?: boolean
}

const canSync = (win?: Window | null): win is Window =>
  Boolean(
    win && typeof win.fetch === 'function'
      && (win as PrincipalWindow).__cordisxSessionPrincipalV1?.mode !== 'guest-readonly'
      && (win.location?.protocol === 'http:' || win.location?.protocol === 'https:'),
  )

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

function applyPayload(payload: LayeredPayload, storage: Storage | undefined): void {
  const s = __shortcutStoreInternal.state()
  const nextOv = parseOverrides(payload.effective?.overrides)
  let catChanged = false
  for (const [id, d] of __shortcutStoreInternal.parseCatalog(payload.effective?.catalog)) {
    if (!s.catalog.has(id) && s.catalog.size < MAX_SHORTCUT_CATALOG_ENTRIES) {
      s.catalog.set(id, d)
      catChanged = true
    }
  }
  const prov = payload.provenance?.overrides
  const nextMeta: HostShortcutLayeredMeta = Object.freeze({
    synced: true,
    canManagePlatform: payload.canManagePlatform === true,
    overridesLocked: payload.locked?.overrides === true,
    overridesProvenance: prov === 'platform' || prov === 'team' || prov === 'user' ? prov : 'default',
    platformOverrides: parseOverrides(payload.layers?.platform?.overrides),
  })
  const ovChanged = JSON.stringify(nextOv) !== JSON.stringify(s.overrides)
  const metaChanged = JSON.stringify(nextMeta) !== JSON.stringify(s.meta)
  s.overrides = nextOv
  s.meta = nextMeta
  if (ovChanged) __shortcutStoreInternal.writeJson(storage, HOST_SHORTCUT_OVERRIDES_STORAGE_KEY, nextOv)
  if (catChanged) {
    __shortcutStoreInternal.writeJson(storage, HOST_SHORTCUT_CATALOG_STORAGE_KEY, Object.fromEntries(s.catalog))
  }
  if (ovChanged || catChanged || metaChanged) __shortcutStoreInternal.emit(s)
}

export function hydrateShortcutsFromServer(win?: Window | null): void {
  const s = __shortcutStoreInternal.state()
  __shortcutStoreInternal.ensureLoaded(s, win)
  const w = win ?? (typeof window !== 'undefined' ? window : null)
  if (!canSync(w) || s.hydrated.has(w)) return
  s.hydrated.add(w)
  void w.fetch('/api/config/layers/host.shortcuts', { credentials: 'same-origin' })
    .then(r => (r.ok ? r.json() as Promise<LayeredPayload> : undefined))
    .then(p => {
      if (p && typeof p === 'object') applyPayload(p, __shortcutStoreInternal.getStorage(w))
    })
    .catch(() => {})
}

export function syncShortcutOverridesToServer(next: Readonly<Record<string, string>>, win?: Window | null): void {
  const s = __shortcutStoreInternal.state()
  const w = win ?? (typeof window !== 'undefined' ? window : null)
  if (!s.meta.synced || !canSync(w)) return
  const storage = __shortcutStoreInternal.getStorage(w)
  void w.fetch('/api/config/user/host.shortcuts', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ values: { overrides: next } }),
  })
    .then(r => (r.ok ? r.json() as Promise<LayeredPayload> : undefined))
    .then(p => {
      if (p && typeof p === 'object') applyPayload(p, storage)
    })
    .catch(() => {})
}

export async function updatePlatformShortcuts(
  patch: {
    readonly overrides?: Readonly<Record<string, string>>
    readonly locked?: boolean
  },
  win?: Window | null,
): Promise<boolean> {
  const w = win ?? (typeof window !== 'undefined' ? window : null)
  if (!canSync(w)) return false
  const body: {
    values?: { readonly overrides: Readonly<Record<string, string>> }
    lockedKeys?: readonly string[]
  } = {}
  if (patch.overrides !== undefined) body.values = { overrides: patch.overrides }
  if (patch.locked !== undefined) body.lockedKeys = patch.locked ? ['overrides'] : []
  try {
    const res = await w.fetch('/api/config/platform/host.shortcuts', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) return false
    const payload = await res.json() as LayeredPayload
    if (payload && typeof payload === 'object') applyPayload(payload, __shortcutStoreInternal.getStorage(w))
    return true
  } catch {
    return false
  }
}

export function scheduleShortcutCatalogSync(): void {
  const s = __shortcutStoreInternal.state()
  const w = typeof window !== 'undefined' ? window : null
  if (!s.meta.synced || !canSync(w)) return
  if (s.timer !== undefined) clearTimeout(s.timer)
  s.timer = setTimeout(() => {
    s.timer = undefined
    void w.fetch('/api/config/user/host.shortcuts', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: { catalog: Object.fromEntries(s.catalog) } }),
    }).catch(() => {})
  }, 400)
}

function sortDefs(a: ShortcutDefinition, b: ShortcutDefinition): number {
  if (a.pluginId !== b.pluginId) {
    return a.pluginId === 'host' ? -1 : b.pluginId === 'host' ? 1 : a.pluginId.localeCompare(b.pluginId)
  }
  const so = (a.scene.order ?? 1000) - (b.scene.order ?? 1000)
  if (so !== 0) return so
  if (a.scene.id !== b.scene.id) return a.scene.id.localeCompare(b.scene.id)
  const o = (a.order ?? 1000) - (b.order ?? 1000)
  return o !== 0 ? o : a.id.localeCompare(b.id)
}

function readSnapshot(win?: Window | null): HostShortcutRegistrySnapshot {
  const s = __shortcutStoreInternal.state()
  __shortcutStoreInternal.ensureLoaded(s, win)
  if (s.snap) return s.snap
  const lm = __shortcutStoreInternal.liveMap(s)
  const merged = new Map<string, ShortcutDefinition>(s.catalog)
  for (const [id, d] of s.staticDefs) merged.set(id, d)
  for (const [id, d] of lm) merged.set(id, d)
  const activeIds = new Set<string>([...s.staticDefs.keys(), ...lm.keys()])
  return (s.snap = Object.freeze({
    revision: s.rev,
    definitions: Object.freeze([...merged.values()].sort(sortDefs)),
    liveIds: activeIds,
    overrides: s.overrides,
    layeredMeta: s.meta,
  }))
}

/** Host Settings hook returning the full sorted catalog, user overrides, and mutators. */
export function useHostShortcutRegistry(win?: Window | null) {
  const s = __shortcutStoreInternal.state()
  useEffect(() => hydrateShortcutsFromServer(win), [win])
  const snapshot = useSyncExternalStore(
    fn => __shortcutStoreInternal.subscribe(s, fn, win),
    () => readSnapshot(win),
    () => readSnapshot(win),
  )
  return {
    snapshot,
    setOverride: (id: string, binding: string, options?: { readonly platform?: ShortcutPlatform }) =>
      setShortcutOverride(id, binding, options, win),
    resetOverride: (id: string) => resetShortcutOverride(id, win),
    resetAllOverrides: () => resetAllShortcutOverrides(win),
    updatePlatformShortcuts: (patch: {
      readonly overrides?: Readonly<Record<string, string>>
      readonly locked?: boolean
    }) => updatePlatformShortcuts(patch, win),
  }
}
