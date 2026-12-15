import { useCallback, useEffect, useState } from 'react'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import { isModelReasoningEffort, type ModelReasoningEffort } from '../../../model-reasoning-capabilities.js'
import type { ModelPreferencesMap, ProviderModelPreferences } from '../../../model-service-contracts.js'

export const MANAGER_MODEL_DEFAULT_PREFERENCES_KEY = 'cordisx.manager.model-default-preferences.v1'
export const HOST_MODEL_PREFERENCES_NAMESPACE = 'host.model-preferences'

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type ModelPreferenceLayer = 'default' | 'platform' | 'team' | 'user'
export type ModelDefaultEffortPreference = '' | ModelReasoningEffort

export interface ManagerModelDefaultPreferences {
  readonly defaultProvider: string
  readonly defaultModel: string
  readonly defaultEffort: ModelDefaultEffortPreference
  readonly fastMode: boolean
  readonly providerPreferences: ModelPreferencesMap
}

export type ManagerModelDefaultPreferenceKey =
  | 'defaultProvider'
  | 'defaultModel'
  | 'defaultEffort'
  | 'fastMode'
  | 'providerPreferences'

export type ManagerModelScalarPreferenceKey =
  | 'defaultProvider'
  | 'defaultModel'
  | 'defaultEffort'
  | 'fastMode'

export interface ManagerModelLayeredMeta {
  readonly synced: boolean
  readonly canManagePlatform: boolean
  readonly platformValues: ManagerModelDefaultPreferences
  readonly provenance: Readonly<Record<ManagerModelDefaultPreferenceKey, ModelPreferenceLayer>>
  readonly locked: Readonly<Record<ManagerModelDefaultPreferenceKey, boolean>>
  readonly lockedKeys: readonly string[]
}

export const DEFAULT_MANAGER_MODEL_DEFAULT_PREFERENCES: ManagerModelDefaultPreferences = Object.freeze({
  defaultProvider: '',
  defaultModel: '',
  defaultEffort: '',
  fastMode: false,
  providerPreferences: Object.freeze({}),
})

const DEFAULT_LAYERED_META: ManagerModelLayeredMeta = Object.freeze({
  synced: false,
  canManagePlatform: false,
  platformValues: DEFAULT_MANAGER_MODEL_DEFAULT_PREFERENCES,
  provenance: Object.freeze({
    defaultProvider: 'default',
    defaultModel: 'default',
    defaultEffort: 'default',
    fastMode: 'default',
    providerPreferences: 'default',
  }),
  locked: Object.freeze({
    defaultProvider: false,
    defaultModel: false,
    defaultEffort: false,
    fastMode: false,
    providerPreferences: false,
  }),
  lockedKeys: Object.freeze([]),
})

export const MODEL_DEFAULT_PREFERENCE_KEYS: readonly ManagerModelDefaultPreferenceKey[] = [
  'defaultProvider',
  'defaultModel',
  'defaultEffort',
  'fastMode',
  'providerPreferences',
]

export const MODEL_SCALAR_PREFERENCE_KEYS: readonly ManagerModelScalarPreferenceKey[] = [
  'defaultProvider',
  'defaultModel',
  'defaultEffort',
  'fastMode',
]

interface LayeredApiPayload {
  readonly effective?: unknown
  readonly layers?: {
    readonly default?: Readonly<Record<string, unknown>>
    readonly platform?: Readonly<Record<string, unknown>>
  }
  readonly provenance?: Readonly<Record<string, unknown>>
  readonly locked?: Readonly<Record<string, unknown>>
  readonly lockedKeys?: readonly string[]
  readonly canManagePlatform?: boolean
}

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

const listeners = new Set<() => void>()
let cachedLayeredMeta: ManagerModelLayeredMeta = DEFAULT_LAYERED_META
let hydratedWindows = new WeakSet<Window>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

export function resetManagerModelDefaultLayeredSyncCache(): void {
  cachedLayeredMeta = DEFAULT_LAYERED_META
  hydratedWindows = new WeakSet()
}

export function subscribeManagerModelDefaultPreferences(listener: () => void, win?: Window | null): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === MANAGER_MODEL_DEFAULT_PREFERENCES_KEY) listener()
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

function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || CONTROL_CHAR_PATTERN.test(value)) return ''
  const trimmed = value.trim()
  return trimmed.length <= maxLength ? trimmed : ''
}

function sanitizeIdList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || CONTROL_CHAR_PATTERN.test(entry)) continue
    const trimmed = entry.trim()
    if (!trimmed || trimmed.length > 512 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= 256) break
  }
  return out.length > 0 ? Object.freeze(out) : undefined
}

function parseProviderPreferencesMap(raw: unknown): ModelPreferencesMap {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return Object.freeze({})
  const out: Record<string, ProviderModelPreferences> = {}
  let count = 0
  for (const [providerId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(providerId) || !providerId.trim() || providerId.length > 128) continue
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const defaultModelId = sanitizeText(rec.defaultModelId, 512) || undefined
    const pinnedModelIds = sanitizeIdList(rec.pinnedModelIds)
    const favoriteModelIds = sanitizeIdList(rec.favoriteModelIds)
    const rawHidden = sanitizeIdList(rec.hiddenModelIds)
    const hiddenFiltered = defaultModelId && rawHidden
      ? rawHidden.filter(id => id !== defaultModelId)
      : rawHidden
    const hiddenModelIds = hiddenFiltered && hiddenFiltered.length > 0 ? Object.freeze(hiddenFiltered) : undefined
    if (!defaultModelId && !pinnedModelIds && !favoriteModelIds && !hiddenModelIds) continue
    out[providerId] = Object.freeze({
      ...(defaultModelId ? { defaultModelId } : {}),
      ...(pinnedModelIds ? { pinnedModelIds } : {}),
      ...(favoriteModelIds ? { favoriteModelIds } : {}),
      ...(hiddenModelIds ? { hiddenModelIds } : {}),
    })
    count += 1
    if (count >= 64) break
  }
  return Object.freeze(out)
}

export function parseManagerModelDefaultPreferences(raw: unknown): ManagerModelDefaultPreferences {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_MANAGER_MODEL_DEFAULT_PREFERENCES
  }
  const record = raw as Record<string, unknown>
  const defaultProvider = sanitizeText(record.defaultProvider, 128)
  const defaultModel = sanitizeText(record.defaultModel, 256)
  const defaultEffort: ModelDefaultEffortPreference = isModelReasoningEffort(record.defaultEffort)
    ? record.defaultEffort
    : ''
  const fastMode = record.fastMode === true
  const providerPreferences = parseProviderPreferencesMap(record.providerPreferences)
  return Object.freeze({
    defaultProvider,
    defaultModel,
    defaultEffort,
    fastMode,
    providerPreferences,
  })
}

function normalizeLayerName(value: unknown): ModelPreferenceLayer {
  return value === 'platform' || value === 'team' || value === 'user' ? value : 'default'
}

function parseLayeredMeta(payload: LayeredApiPayload): ManagerModelLayeredMeta {
  const provenance: Record<ManagerModelDefaultPreferenceKey, ModelPreferenceLayer> = {
    defaultProvider: normalizeLayerName(payload.provenance?.defaultProvider),
    defaultModel: normalizeLayerName(payload.provenance?.defaultModel),
    defaultEffort: normalizeLayerName(payload.provenance?.defaultEffort),
    fastMode: normalizeLayerName(payload.provenance?.fastMode),
    providerPreferences: normalizeLayerName(payload.provenance?.providerPreferences),
  }
  const locked: Record<ManagerModelDefaultPreferenceKey, boolean> = {
    defaultProvider: payload.locked?.defaultProvider === true,
    defaultModel: payload.locked?.defaultModel === true,
    defaultEffort: payload.locked?.defaultEffort === true,
    fastMode: payload.locked?.fastMode === true,
    providerPreferences: payload.locked?.providerPreferences === true,
  }
  const lockedKeys = Array.isArray(payload.lockedKeys)
    ? Object.freeze(payload.lockedKeys.filter((k): k is string => typeof k === 'string'))
    : Object.freeze([])
  const platformValues = parseManagerModelDefaultPreferences({
    ...(payload.layers?.default ?? {}),
    ...(payload.layers?.platform ?? {}),
  })
  return Object.freeze({
    synced: true,
    canManagePlatform: payload.canManagePlatform === true,
    platformValues,
    provenance: Object.freeze(provenance),
    locked: Object.freeze(locked),
    lockedKeys,
  })
}

function applyLayeredPayload(payload: LayeredApiPayload, storage?: Storage): ManagerModelDefaultPreferences {
  const parsed = parseManagerModelDefaultPreferences(payload.effective)
  cachedLayeredMeta = parseLayeredMeta(payload)
  return writeManagerModelDefaultPreferences(parsed, storage)
}

function canSyncWithServer(win: Window | null | undefined): win is Window {
  if (!win || typeof win.fetch !== 'function') return false
  const principal = (win as PrincipalWindow).__cordisxSessionPrincipalV1
  if (principal?.mode === 'guest-readonly') return false
  const protocol = win.location?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

export function readManagerModelDefaultPreferences(storage?: Storage): ManagerModelDefaultPreferences {
  const target = storage ?? safeStorage()
  if (!target) return DEFAULT_MANAGER_MODEL_DEFAULT_PREFERENCES
  try {
    const raw = target.getItem(MANAGER_MODEL_DEFAULT_PREFERENCES_KEY)
    if (!raw || raw.length > 65_536) return DEFAULT_MANAGER_MODEL_DEFAULT_PREFERENCES
    return parseManagerModelDefaultPreferences(JSON.parse(raw))
  } catch {
    return DEFAULT_MANAGER_MODEL_DEFAULT_PREFERENCES
  }
}

export function writeManagerModelDefaultPreferences(
  next: ManagerModelDefaultPreferences,
  storage?: Storage,
): ManagerModelDefaultPreferences {
  const normalized = parseManagerModelDefaultPreferences(next)
  const target = storage ?? safeStorage()
  try {
    target?.setItem(MANAGER_MODEL_DEFAULT_PREFERENCES_KEY, JSON.stringify(normalized))
  } catch {
    /* Storage can be disabled; in-memory listeners still update cleanly. */
  }
  emitChange()
  return normalized
}

export function hasUserModelDefaultOverrides(meta: ManagerModelLayeredMeta): boolean {
  if (!meta.synced) return false
  return MODEL_SCALAR_PREFERENCE_KEYS.some(key => meta.provenance[key] === 'user' && !meta.locked[key])
}

export function useManagerModelDefaultPreferences(win?: Window | null): {
  readonly preferences: ManagerModelDefaultPreferences
  readonly layeredMeta: ManagerModelLayeredMeta
  readonly updatePreferences: (
    patch:
      | Partial<ManagerModelDefaultPreferences>
      | ((current: ManagerModelDefaultPreferences) => ManagerModelDefaultPreferences),
  ) => void
  readonly resetPreferenceKey: (key: ManagerModelDefaultPreferenceKey) => Promise<void>
  readonly resetAllUserOverrides: () => Promise<void>
  readonly updatePlatformPreferences: (patch: {
    readonly values?: Partial<ManagerModelDefaultPreferences>
    readonly lockedKeys?: readonly string[]
  }) => Promise<boolean>
} {
  const targetWin = win ?? (typeof window !== 'undefined' ? window : null)
  const [preferences, setPreferences] = useState<ManagerModelDefaultPreferences>(() =>
    readManagerModelDefaultPreferences(safeStorage(targetWin))
  )
  const [layeredMeta, setLayeredMeta] = useState<ManagerModelLayeredMeta>(() => cachedLayeredMeta)

  useEffect(() => {
    const sync = () => {
      setPreferences(readManagerModelDefaultPreferences(safeStorage(targetWin)))
      setLayeredMeta(cachedLayeredMeta)
    }
    sync()
    return subscribeManagerModelDefaultPreferences(sync, targetWin)
  }, [targetWin])

  useEffect(() => {
    if (!canSyncWithServer(targetWin) || hydratedWindows.has(targetWin)) return
    hydratedWindows.add(targetWin)
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined
    let cancelled = false
    void (async () => {
      try {
        const res = await targetWin.fetch(`/api/config/layers/${HOST_MODEL_PREFERENCES_NAMESPACE}`, {
          credentials: 'same-origin',
          ...(controller ? { signal: controller.signal } : {}),
        })
        if (!res.ok || cancelled) return
        const payload = await res.json() as LayeredApiPayload
        if (!cancelled && payload && typeof payload === 'object' && payload.effective) {
          applyLayeredPayload(payload, safeStorage(targetWin))
        }
      } catch {
        // Offline, aborted, or non-Web host falls back cleanly to localStorage.
      }
    })()
    return () => {
      cancelled = true
      controller?.abort()
    }
  }, [targetWin])

  const updatePreferences = useCallback(
    (
      patch:
        | Partial<ManagerModelDefaultPreferences>
        | ((current: ManagerModelDefaultPreferences) => ManagerModelDefaultPreferences),
    ) => {
      const storage = safeStorage(targetWin)
      const current = readManagerModelDefaultPreferences(storage)
      const rawNext = typeof patch === 'function' ? patch(current) : { ...current, ...patch }
      const changedValues: Record<string, unknown> = {}
      const filteredNext: Record<string, unknown> = { ...current }
      for (const key of MODEL_DEFAULT_PREFERENCE_KEYS) {
        if (cachedLayeredMeta.locked[key]) continue
        if (JSON.stringify(rawNext[key]) !== JSON.stringify(current[key])) {
          filteredNext[key] = rawNext[key]
          changedValues[key] = rawNext[key]
        }
      }
      if (Object.keys(changedValues).length === 0) return
      const saved = writeManagerModelDefaultPreferences(
        filteredNext as unknown as ManagerModelDefaultPreferences,
        storage,
      )
      setPreferences(saved)

      if (cachedLayeredMeta.synced && canSyncWithServer(targetWin)) {
        void (async () => {
          try {
            const res = await targetWin.fetch(`/api/config/user/${HOST_MODEL_PREFERENCES_NAMESPACE}`, {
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
    async (key: ManagerModelDefaultPreferenceKey): Promise<void> => {
      const storage = safeStorage(targetWin)
      if (cachedLayeredMeta.synced && canSyncWithServer(targetWin)) {
        try {
          const res = await targetWin.fetch(
            `/api/config/user/${HOST_MODEL_PREFERENCES_NAMESPACE}/${encodeURIComponent(key)}`,
            {
              method: 'DELETE',
              credentials: 'same-origin',
            },
          )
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
      const current = readManagerModelDefaultPreferences(storage)
      const saved = writeManagerModelDefaultPreferences(
        { ...current, [key]: DEFAULT_MANAGER_MODEL_DEFAULT_PREFERENCES[key] },
        storage,
      )
      setPreferences(saved)
    },
    [targetWin],
  )

  const resetAllUserOverrides = useCallback(async (): Promise<void> => {
    const keysToReset = MODEL_SCALAR_PREFERENCE_KEYS.filter(
      key => cachedLayeredMeta.provenance[key] === 'user' && !cachedLayeredMeta.locked[key],
    )
    for (const key of keysToReset) {
      await resetPreferenceKey(key)
    }
  }, [resetPreferenceKey])

  const updatePlatformPreferences = useCallback(
    async (patch: {
      readonly values?: Partial<ManagerModelDefaultPreferences>
      readonly lockedKeys?: readonly string[]
    }): Promise<boolean> => {
      if (!canSyncWithServer(targetWin)) return false
      const storage = safeStorage(targetWin)
      try {
        const res = await targetWin.fetch(`/api/config/platform/${HOST_MODEL_PREFERENCES_NAMESPACE}`, {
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

  return {
    preferences,
    layeredMeta,
    updatePreferences,
    resetPreferenceKey,
    resetAllUserOverrides,
    updatePlatformPreferences,
  }
}
