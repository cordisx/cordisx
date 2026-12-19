import { useCallback, useEffect, useState } from 'react'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import type { ManagerSettingsNavigationItemSnapshot } from '../../manager.js'

export const MANAGER_UI_PREFERENCES_KEY = 'cordisx.manager.ui-preferences.v1'
const MAX_STORED_IDS = 64
const MAX_ID_LENGTH = 160
const SAFE_PREF_ID = /^[\w@][\w@.:/-]{0,159}$/u

export type ManagerThemePreference = 'system' | 'dark' | 'light'
export type ManagerNavRailPosition = 'left' | 'top' | 'bottom'
export type UiPreferenceLayer = 'default' | 'platform' | 'team' | 'user'

export interface ManagerUiPreferences {
  readonly theme: ManagerThemePreference
  /** Outer application navigation bar placement ('left' vertical rail, 'top' horizontal bar, or 'bottom' horizontal bar). */
  readonly appRailPosition: ManagerNavRailPosition
  /** Ordered list of App Rail contribution IDs. Unlisted items append in default Host order. */
  readonly appRailOrder: readonly string[]
  /** App Rail contribution IDs folded into the "更多" (More) overflow popover. */
  readonly appRailFolded: readonly string[]
  /** Default landing view when opening Web Manager without an explicit URL. */
  readonly defaultLanding: 'last-visited' | 'settings' | string
  /** Whether the desktop Settings sidebar starts collapsed by default. */
  readonly compactSidebarDefault: boolean
}

export type ManagerUiPreferenceKey = keyof ManagerUiPreferences

export interface ManagerUiLayeredMeta {
  readonly synced: boolean
  readonly canManagePlatform: boolean
  readonly provenance: Readonly<Record<ManagerUiPreferenceKey, UiPreferenceLayer>>
  readonly locked: Readonly<Record<ManagerUiPreferenceKey, boolean>>
  readonly lockedKeys: readonly string[]
  readonly platformValues: ManagerUiPreferences
}

export const DEFAULT_MANAGER_UI_PREFERENCES: ManagerUiPreferences = Object.freeze({
  theme: 'system',
  appRailPosition: 'left',
  appRailOrder: Object.freeze([]),
  appRailFolded: Object.freeze([]),
  defaultLanding: 'last-visited',
  compactSidebarDefault: false,
})

const DEFAULT_LAYERED_META: ManagerUiLayeredMeta = Object.freeze({
  synced: false,
  canManagePlatform: false,
  provenance: Object.freeze({
    theme: 'default',
    appRailPosition: 'default',
    appRailOrder: 'default',
    appRailFolded: 'default',
    defaultLanding: 'default',
    compactSidebarDefault: 'default',
  }),
  locked: Object.freeze({
    theme: false,
    appRailPosition: false,
    appRailOrder: false,
    appRailFolded: false,
    defaultLanding: false,
    compactSidebarDefault: false,
  }),
  lockedKeys: Object.freeze([]),
  platformValues: DEFAULT_MANAGER_UI_PREFERENCES,
})

const PREFERENCE_KEYS: readonly ManagerUiPreferenceKey[] = [
  'theme',
  'appRailPosition',
  'appRailOrder',
  'appRailFolded',
  'defaultLanding',
  'compactSidebarDefault',
]

interface LayeredApiPayload {
  readonly effective?: unknown
  readonly provenance?: Readonly<Record<string, unknown>>
  readonly locked?: Readonly<Record<string, unknown>>
  readonly lockedKeys?: readonly string[]
  readonly layers?: {
    readonly default?: unknown
    readonly platform?: unknown
    readonly team?: unknown
    readonly user?: unknown
  }
  readonly canManagePlatform?: boolean
}

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

const listeners = new Set<() => void>()
let cachedLayeredMeta: ManagerUiLayeredMeta = DEFAULT_LAYERED_META
let hydratedWindows = new WeakSet<Window>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

export function resetManagerUiLayeredSyncCache(): void {
  cachedLayeredMeta = DEFAULT_LAYERED_META
  hydratedWindows = new WeakSet()
}

export function subscribeManagerUiPreferences(listener: () => void, win?: Window | null): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === MANAGER_UI_PREFERENCES_KEY) listener()
  }
  win?.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    win?.removeEventListener('storage', onStorage)
  }
}

function safeStorage(win?: Window | null): Storage | undefined {
  try {
    return (win ?? (typeof window !== 'undefined' ? window : undefined))?.localStorage
  } catch {
    return undefined
  }
}

function sanitizeIdList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([])
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_ID_LENGTH) continue
    if (!SAFE_PREF_ID.test(entry) || seen.has(entry)) continue
    seen.add(entry)
    result.push(entry)
    if (result.length >= MAX_STORED_IDS) break
  }
  return Object.freeze(result)
}

export function parseManagerUiPreferences(raw: unknown): ManagerUiPreferences {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_MANAGER_UI_PREFERENCES
  }
  const record = raw as Record<string, unknown>
  const theme: ManagerThemePreference = record.theme === 'dark' || record.theme === 'light' || record.theme === 'system'
    ? record.theme
    : 'system'
  const appRailPosition: ManagerNavRailPosition =
    record.appRailPosition === 'top' || record.appRailPosition === 'bottom'
      ? record.appRailPosition
      : 'left'
  const appRailOrder = sanitizeIdList(record.appRailOrder)
  const appRailFolded = sanitizeIdList(record.appRailFolded)
  const defaultLanding = typeof record.defaultLanding === 'string'
      && (record.defaultLanding === 'last-visited'
        || record.defaultLanding === 'settings'
        || SAFE_PREF_ID.test(record.defaultLanding))
    ? record.defaultLanding
    : 'last-visited'
  const compactSidebarDefault = record.compactSidebarDefault === true
  return Object.freeze({
    theme,
    appRailPosition,
    appRailOrder,
    appRailFolded,
    defaultLanding,
    compactSidebarDefault,
  })
}

function normalizeLayerName(value: unknown): UiPreferenceLayer {
  return value === 'platform' || value === 'team' || value === 'user' ? value : 'default'
}

function parseLayeredMeta(payload: LayeredApiPayload): ManagerUiLayeredMeta {
  const provenance: Record<ManagerUiPreferenceKey, UiPreferenceLayer> = {
    theme: normalizeLayerName(payload.provenance?.theme),
    appRailPosition: normalizeLayerName(payload.provenance?.appRailPosition),
    appRailOrder: normalizeLayerName(payload.provenance?.appRailOrder),
    appRailFolded: normalizeLayerName(payload.provenance?.appRailFolded),
    defaultLanding: normalizeLayerName(payload.provenance?.defaultLanding),
    compactSidebarDefault: normalizeLayerName(payload.provenance?.compactSidebarDefault),
  }
  const locked: Record<ManagerUiPreferenceKey, boolean> = {
    theme: payload.locked?.theme === true,
    appRailPosition: payload.locked?.appRailPosition === true,
    appRailOrder: payload.locked?.appRailOrder === true,
    appRailFolded: payload.locked?.appRailFolded === true,
    defaultLanding: payload.locked?.defaultLanding === true,
    compactSidebarDefault: payload.locked?.compactSidebarDefault === true,
  }
  const lockedKeys = Array.isArray(payload.lockedKeys)
    ? Object.freeze(payload.lockedKeys.filter((k): k is string => typeof k === 'string'))
    : Object.freeze([])
  const rawPlatform = payload.layers?.platform
  const platformValues = rawPlatform !== null && typeof rawPlatform === 'object' && !Array.isArray(rawPlatform)
    ? parseManagerUiPreferences({ ...DEFAULT_MANAGER_UI_PREFERENCES, ...(rawPlatform as Record<string, unknown>) })
    : parseManagerUiPreferences(payload.effective)
  return Object.freeze({
    synced: true,
    canManagePlatform: payload.canManagePlatform === true,
    provenance: Object.freeze(provenance),
    locked: Object.freeze(locked),
    lockedKeys,
    platformValues,
  })
}

function applyLayeredPayload(payload: LayeredApiPayload, storage?: Storage): ManagerUiPreferences {
  const parsed = parseManagerUiPreferences(payload.effective)
  cachedLayeredMeta = parseLayeredMeta(payload)
  return writeManagerUiPreferences(parsed, storage)
}

function canSyncWithServer(win: Window | null | undefined): win is Window {
  if (!win || typeof win.fetch !== 'function') return false
  const principal = (win as PrincipalWindow).__cordisxSessionPrincipalV1
  if (principal?.mode === 'guest-readonly') return false
  const protocol = win.location?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

export function readManagerUiPreferences(storage?: Storage): ManagerUiPreferences {
  const target = storage ?? safeStorage()
  if (!target) return DEFAULT_MANAGER_UI_PREFERENCES
  try {
    const raw = target.getItem(MANAGER_UI_PREFERENCES_KEY)
    if (!raw || raw.length > 16_384) return DEFAULT_MANAGER_UI_PREFERENCES
    return parseManagerUiPreferences(JSON.parse(raw))
  } catch {
    return DEFAULT_MANAGER_UI_PREFERENCES
  }
}

export function writeManagerUiPreferences(
  next: ManagerUiPreferences,
  storage?: Storage,
): ManagerUiPreferences {
  const normalized = parseManagerUiPreferences(next)
  const target = storage ?? safeStorage()
  try {
    target?.setItem(MANAGER_UI_PREFERENCES_KEY, JSON.stringify(normalized))
  } catch {
    /* Storage can be disabled; in-memory listeners still update cleanly. */
  }
  emitChange()
  return normalized
}

export function applyManagerThemePreference(doc: Document | null | undefined, theme: ManagerThemePreference): void {
  const root = doc?.documentElement
  if (!root) return
  if (theme === 'dark' || theme === 'light') {
    root.setAttribute('data-theme', theme)
  } else {
    root.removeAttribute('data-theme')
  }
}

export interface ProjectedAppRail<T extends Pick<ManagerSettingsNavigationItemSnapshot, 'id' | 'placement'>> {
  readonly ordered: readonly T[]
  readonly pinned: readonly T[]
  readonly folded: readonly T[]
}

/** Order App Rail entries by user preference (appending new entries in default order) and split pinned vs folded. */
export function projectAppRailItems<T extends Pick<ManagerSettingsNavigationItemSnapshot, 'id' | 'placement'>>(
  items: readonly T[],
  preferences: Pick<ManagerUiPreferences, 'appRailOrder' | 'appRailFolded'>,
): ProjectedAppRail<T> {
  const appItems = items.filter(item => item.placement !== 'settings')
  const byId = new Map(appItems.map(item => [item.id, item]))
  const ordered: T[] = []
  const placed = new Set<string>()
  for (const id of preferences.appRailOrder) {
    const found = byId.get(id)
    if (found && !placed.has(id)) {
      ordered.push(found)
      placed.add(id)
    }
  }
  for (const item of appItems) {
    if (!placed.has(item.id)) {
      ordered.push(item)
      placed.add(item.id)
    }
  }
  const foldedSet = new Set(preferences.appRailFolded)
  const pinned: T[] = []
  const folded: T[] = []
  for (const item of ordered) {
    if (foldedSet.has(item.id)) folded.push(item)
    else pinned.push(item)
  }
  return { ordered, pinned, folded }
}

/** Move `sourceId` to the position of `targetId` within `orderedIds`. */
export function reorderAppRailIds(
  orderedIds: readonly string[],
  sourceId: string,
  targetId: string,
): readonly string[] {
  if (sourceId === targetId) return orderedIds
  const from = orderedIds.indexOf(sourceId)
  const to = orderedIds.indexOf(targetId)
  if (from < 0 || to < 0) return orderedIds
  const next = [...orderedIds]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  return Object.freeze(next)
}

/** Move `id` one step up or down within `orderedIds`. */
export function moveAppRailId(
  orderedIds: readonly string[],
  id: string,
  direction: 'up' | 'down',
): readonly string[] {
  const index = orderedIds.indexOf(id)
  if (index < 0) return orderedIds
  const target = direction === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= orderedIds.length) return orderedIds
  const next = [...orderedIds]
  const temp = next[target]!
  next[target] = next[index]!
  next[index] = temp
  return Object.freeze(next)
}

export function useManagerUiPreferences(win?: Window | null): {
  readonly preferences: ManagerUiPreferences
  readonly layeredMeta: ManagerUiLayeredMeta
  readonly updatePreferences: (
    patch: Partial<ManagerUiPreferences> | ((current: ManagerUiPreferences) => ManagerUiPreferences),
  ) => void
  readonly resetPreferenceKey: (key: ManagerUiPreferenceKey) => Promise<void>
  readonly updatePlatformPreferences: (patch: {
    readonly values?: Partial<ManagerUiPreferences>
    readonly lockedKeys?: readonly string[]
  }) => Promise<boolean>
  readonly resetAppRail: () => void
  readonly resetAll: () => void
} {
  const targetWin = win ?? (typeof window !== 'undefined' ? window : null)
  const [preferences, setPreferences] = useState<ManagerUiPreferences>(() =>
    readManagerUiPreferences(safeStorage(targetWin))
  )
  const [layeredMeta, setLayeredMeta] = useState<ManagerUiLayeredMeta>(() => cachedLayeredMeta)

  useEffect(() => {
    const sync = () => {
      setPreferences(readManagerUiPreferences(safeStorage(targetWin)))
      setLayeredMeta(cachedLayeredMeta)
    }
    sync()
    return subscribeManagerUiPreferences(sync, targetWin)
  }, [targetWin])

  useEffect(() => {
    if (!canSyncWithServer(targetWin) || hydratedWindows.has(targetWin)) return
    hydratedWindows.add(targetWin)
    let cancelled = false
    void (async () => {
      try {
        const res = await targetWin.fetch('/api/config/layers/host.ui', { credentials: 'same-origin' })
        if (!res.ok || cancelled) return
        const payload = await res.json() as LayeredApiPayload
        if (!cancelled && payload && typeof payload === 'object' && payload.effective) {
          applyLayeredPayload(payload, safeStorage(targetWin))
        }
      } catch {
        // Offline or non-Web host falls back cleanly to localStorage.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [targetWin])

  const updatePreferences = useCallback(
    (patch: Partial<ManagerUiPreferences> | ((current: ManagerUiPreferences) => ManagerUiPreferences)) => {
      const storage = safeStorage(targetWin)
      const current = readManagerUiPreferences(storage)
      const rawNext = typeof patch === 'function' ? patch(current) : { ...current, ...patch }
      const changedValues: Record<string, unknown> = {}
      const filteredNext: Record<string, unknown> = { ...current }
      for (const key of PREFERENCE_KEYS) {
        if (cachedLayeredMeta.locked[key]) continue
        if (JSON.stringify(rawNext[key]) !== JSON.stringify(current[key])) {
          filteredNext[key] = rawNext[key]
          changedValues[key] = rawNext[key]
        }
      }
      if (Object.keys(changedValues).length === 0) return
      const saved = writeManagerUiPreferences(filteredNext as unknown as ManagerUiPreferences, storage)
      setPreferences(saved)

      if (cachedLayeredMeta.synced && canSyncWithServer(targetWin)) {
        void (async () => {
          try {
            const res = await targetWin.fetch('/api/config/user/host.ui', {
              method: 'PUT',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ values: changedValues }),
            })
            if (res.ok) {
              const payload = await res.json() as LayeredApiPayload
              if (payload.effective) applyLayeredPayload(payload, storage)
            }
          } catch {
            // Keep optimistic localStorage value when offline.
          }
        })()
      }
    },
    [targetWin],
  )

  const resetPreferenceKey = useCallback(
    async (key: ManagerUiPreferenceKey): Promise<void> => {
      const storage = safeStorage(targetWin)
      if (cachedLayeredMeta.synced && canSyncWithServer(targetWin)) {
        try {
          const res = await targetWin.fetch(`/api/config/user/host.ui/${encodeURIComponent(key)}`, {
            method: 'DELETE',
            credentials: 'same-origin',
          })
          if (res.ok) {
            const payload = await res.json() as LayeredApiPayload
            if (payload.effective) {
              applyLayeredPayload(payload, storage)
              return
            }
          }
        } catch {
          // Fall back to local default reset.
        }
      }
      const current = readManagerUiPreferences(storage)
      const saved = writeManagerUiPreferences(
        { ...current, [key]: DEFAULT_MANAGER_UI_PREFERENCES[key] },
        storage,
      )
      setPreferences(saved)
    },
    [targetWin],
  )

  const updatePlatformPreferences = useCallback(
    async (patch: {
      readonly values?: Partial<ManagerUiPreferences>
      readonly lockedKeys?: readonly string[]
    }): Promise<boolean> => {
      if (!canSyncWithServer(targetWin)) return false
      const storage = safeStorage(targetWin)
      try {
        const res = await targetWin.fetch('/api/config/platform/host.ui', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        })
        if (!res.ok) return false
        const payload = await res.json() as LayeredApiPayload
        if (payload.effective) applyLayeredPayload(payload, storage)
        return true
      } catch {
        return false
      }
    },
    [targetWin],
  )

  const resetAppRail = useCallback(() => {
    if (cachedLayeredMeta.synced) {
      void Promise.all([resetPreferenceKey('appRailOrder'), resetPreferenceKey('appRailFolded')])
      return
    }
    updatePreferences(current => ({
      ...current,
      appRailOrder: [],
      appRailFolded: [],
    }))
  }, [resetPreferenceKey, updatePreferences])

  const resetAll = useCallback(() => {
    const saved = writeManagerUiPreferences(DEFAULT_MANAGER_UI_PREFERENCES, safeStorage(targetWin))
    setPreferences(saved)
  }, [targetWin])

  return {
    preferences,
    layeredMeta,
    updatePreferences,
    resetPreferenceKey,
    updatePlatformPreferences,
    resetAppRail,
    resetAll,
  }
}
