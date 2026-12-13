import { useCallback, useEffect, useState } from 'react'
import type { ManagerSettingsNavigationItemSnapshot } from '../../manager.js'

export const MANAGER_UI_PREFERENCES_KEY = 'cordisx.manager.ui-preferences.v1'
const MAX_STORED_IDS = 64
const MAX_ID_LENGTH = 160
const SAFE_PREF_ID = /^[\w@][\w@.:/-]{0,159}$/u

export type ManagerThemePreference = 'system' | 'dark' | 'light'

export interface ManagerUiPreferences {
  readonly theme: ManagerThemePreference
  /** Ordered list of App Rail contribution IDs. Unlisted items append in default Host order. */
  readonly appRailOrder: readonly string[]
  /** App Rail contribution IDs folded into the "更多" (More) overflow popover. */
  readonly appRailFolded: readonly string[]
  /** Default landing view when opening Web Manager without an explicit URL. */
  readonly defaultLanding: 'last-visited' | 'settings' | string
  /** Whether the desktop Settings sidebar starts collapsed by default. */
  readonly compactSidebarDefault: boolean
}

export const DEFAULT_MANAGER_UI_PREFERENCES: ManagerUiPreferences = Object.freeze({
  theme: 'system',
  appRailOrder: Object.freeze([]),
  appRailFolded: Object.freeze([]),
  defaultLanding: 'last-visited',
  compactSidebarDefault: false,
})

const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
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
    appRailOrder,
    appRailFolded,
    defaultLanding,
    compactSidebarDefault,
  })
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
  readonly updatePreferences: (
    patch: Partial<ManagerUiPreferences> | ((current: ManagerUiPreferences) => ManagerUiPreferences),
  ) => void
  readonly resetAppRail: () => void
  readonly resetAll: () => void
} {
  const [preferences, setPreferences] = useState<ManagerUiPreferences>(() => readManagerUiPreferences(safeStorage(win)))

  useEffect(() => {
    const sync = () => setPreferences(readManagerUiPreferences(safeStorage(win)))
    sync()
    return subscribeManagerUiPreferences(sync, win)
  }, [win])

  const updatePreferences = useCallback(
    (patch: Partial<ManagerUiPreferences> | ((current: ManagerUiPreferences) => ManagerUiPreferences)) => {
      const storage = safeStorage(win)
      const current = readManagerUiPreferences(storage)
      const next = typeof patch === 'function' ? patch(current) : { ...current, ...patch }
      const saved = writeManagerUiPreferences(next, storage)
      setPreferences(saved)
    },
    [win],
  )

  const resetAppRail = useCallback(() => {
    updatePreferences(current => ({
      ...current,
      appRailOrder: [],
      appRailFolded: [],
    }))
  }, [updatePreferences])

  const resetAll = useCallback(() => {
    const saved = writeManagerUiPreferences(DEFAULT_MANAGER_UI_PREFERENCES, safeStorage(win))
    setPreferences(saved)
  }, [win])

  return { preferences, updatePreferences, resetAppRail, resetAll }
}
