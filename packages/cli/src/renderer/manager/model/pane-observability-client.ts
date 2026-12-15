import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConfigLayerName } from '../../../config/layered-config.js'
import {
  DEFAULT_PANE_OBSERVABILITY_CONFIG,
  PANE_OBSERVABILITY_KEYS,
  type PaneObservabilityConfig,
  type PaneObservabilityConfigKey,
  unflattenPaneObservabilityConfig,
} from '../../../config/layered-config-pane-observability.js'
import type {
  PaneActivityEvent,
  PaneObservabilityStoragePaths,
  PaneObservabilityStorageStats,
  PaneRecordingManifest,
} from '../../../pane-observability/types.js'

export interface PaneObservabilityClientSnapshot {
  readonly synced: boolean
  readonly loading: boolean
  readonly error?: string | undefined
  readonly canManagePlatform: boolean
  readonly config: PaneObservabilityConfig
  readonly platformConfig: PaneObservabilityConfig
  readonly resolvedStorage: PaneObservabilityStoragePaths
  readonly storageStats?: PaneObservabilityStorageStats | undefined
  readonly provenance: Readonly<Record<string, ConfigLayerName>>
  readonly locked: Readonly<Record<string, boolean>>
  readonly lockedKeys: readonly string[]
  readonly recentEvents: readonly PaneActivityEvent[]
  readonly recentRecordings: readonly PaneRecordingManifest[]
}

const DEFAULT_RESOLVED_STORAGE: PaneObservabilityStoragePaths = Object.freeze({
  baseDir: DEFAULT_PANE_OBSERVABILITY_CONFIG.storage.baseDir,
  logsDir:
    `${DEFAULT_PANE_OBSERVABILITY_CONFIG.storage.baseDir}/${DEFAULT_PANE_OBSERVABILITY_CONFIG.storage.logsSubdir}`,
  recordingsDir:
    `${DEFAULT_PANE_OBSERVABILITY_CONFIG.storage.baseDir}/${DEFAULT_PANE_OBSERVABILITY_CONFIG.storage.recordingsSubdir}`,
})

const INITIAL_SNAPSHOT: PaneObservabilityClientSnapshot = Object.freeze({
  synced: false,
  loading: false,
  canManagePlatform: false,
  config: DEFAULT_PANE_OBSERVABILITY_CONFIG,
  platformConfig: DEFAULT_PANE_OBSERVABILITY_CONFIG,
  resolvedStorage: DEFAULT_RESOLVED_STORAGE,
  provenance: Object.freeze({}),
  locked: Object.freeze({}),
  lockedKeys: Object.freeze([]),
  recentEvents: Object.freeze([]),
  recentRecordings: Object.freeze([]),
})

interface ConfigApiResponse {
  readonly config?: PaneObservabilityConfig
  readonly resolvedStorage?: PaneObservabilityStoragePaths
  readonly storageStats?: PaneObservabilityStorageStats
  readonly layers?: {
    readonly platform?: Readonly<Record<string, unknown>>
  }
  readonly provenance?: Readonly<Record<string, ConfigLayerName>>
  readonly locked?: Readonly<Record<string, boolean>>
  readonly lockedKeys?: readonly string[]
  readonly canManagePlatform?: boolean
  readonly error?: string
  readonly message?: string
}

let cachedSnapshot: PaneObservabilityClientSnapshot = INITIAL_SNAPSHOT
const listeners = new Set<() => void>()

function emitSnapshot(next: PaneObservabilityClientSnapshot): void {
  cachedSnapshot = next
  for (const listener of listeners) listener()
}

export function resetPaneObservabilityClientCache(): void {
  cachedSnapshot = INITIAL_SNAPSHOT
}

export function hasPaneObservabilityUserOverrides(snapshot: PaneObservabilityClientSnapshot): boolean {
  if (!snapshot.synced) return false
  return PANE_OBSERVABILITY_KEYS.some(key => snapshot.provenance[key] === 'user' && !snapshot.locked[key])
}

function getFetcher(win?: Window | null): typeof fetch | undefined {
  if (win && typeof win.fetch === 'function') return win.fetch.bind(win)
  if (typeof globalThis.fetch === 'function') return globalThis.fetch.bind(globalThis)
  return undefined
}

function applyConfigResponse(
  prev: PaneObservabilityClientSnapshot,
  data: ConfigApiResponse,
): PaneObservabilityClientSnapshot {
  const platformConfig = unflattenPaneObservabilityConfig(data.layers?.platform)
  return Object.freeze({
    ...prev,
    synced: true,
    loading: false,
    error: undefined,
    canManagePlatform: Boolean(data.canManagePlatform),
    config: data.config ?? prev.config,
    platformConfig,
    resolvedStorage: data.resolvedStorage ?? prev.resolvedStorage,
    storageStats: data.storageStats ?? prev.storageStats,
    provenance: data.provenance ?? prev.provenance,
    locked: data.locked ?? prev.locked,
    lockedKeys: Array.isArray(data.lockedKeys) ? Object.freeze([...data.lockedKeys]) : prev.lockedKeys,
  })
}

/**
 * Stale-While-Revalidate hook for `host.pane-observability` config, storage stats,
 * recent sidebar activity events, and recent recordings.
 * Automatically revalidates on mount, window focus, visibilitychange, and post-mutation.
 */
export function usePaneObservabilityState(win?: Window | null) {
  const [snapshot, setSnapshot] = useState<PaneObservabilityClientSnapshot>(cachedSnapshot)
  const inFlight = useRef(false)

  useEffect(() => {
    const onChange = () => setSnapshot(cachedSnapshot)
    listeners.add(onChange)
    setSnapshot(cachedSnapshot)
    return () => {
      listeners.delete(onChange)
    }
  }, [])

  const revalidate = useCallback(async () => {
    const fetcher = getFetcher(win)
    if (!fetcher || inFlight.current) return
    inFlight.current = true
    if (!cachedSnapshot.synced) {
      emitSnapshot({ ...cachedSnapshot, loading: true })
    }
    try {
      const [cfgRes, evRes, recRes] = await Promise.all([
        fetcher('/api/pane-observability/config', { credentials: 'same-origin' }),
        fetcher('/api/pane-observability/events?limit=8', { credentials: 'same-origin' }),
        fetcher('/api/pane-observability/recordings?limit=6', { credentials: 'same-origin' }),
      ])

      let next = cachedSnapshot
      if (cfgRes.ok) {
        const cfgData = (await cfgRes.json()) as ConfigApiResponse
        next = applyConfigResponse(next, cfgData)
      } else {
        const errBody = (await cfgRes.json().catch(() => ({}))) as { message?: string; error?: string }
        next = {
          ...next,
          loading: false,
          error: errBody.message ?? errBody.error ?? `HTTP ${cfgRes.status}`,
        }
      }

      if (evRes.ok) {
        const evData = (await evRes.json()) as { readonly events?: readonly PaneActivityEvent[] }
        if (Array.isArray(evData.events)) {
          next = { ...next, recentEvents: Object.freeze([...evData.events].reverse()) }
        }
      }
      if (recRes.ok) {
        const recData = (await recRes.json()) as { readonly recordings?: readonly PaneRecordingManifest[] }
        if (Array.isArray(recData.recordings)) {
          next = { ...next, recentRecordings: Object.freeze([...recData.recordings]) }
        }
      }
      emitSnapshot(next)
    } catch (err) {
      emitSnapshot({
        ...cachedSnapshot,
        loading: false,
        error: err instanceof Error ? err.message : 'Failed to load observability settings',
      })
    } finally {
      inFlight.current = false
    }
  }, [win])

  // SWR automatic revalidation on mount, focus, and visibilitychange.
  useEffect(() => {
    void revalidate()
    const targetWin = win ?? (typeof window !== 'undefined' ? window : undefined)
    if (!targetWin) return
    const onFocus = () => {
      void revalidate()
    }
    const onVisibility = () => {
      if (targetWin.document?.visibilityState === 'visible') {
        void revalidate()
      }
    }
    targetWin.addEventListener('focus', onFocus)
    targetWin.document?.addEventListener('visibilitychange', onVisibility)
    return () => {
      targetWin.removeEventListener('focus', onFocus)
      targetWin.document?.removeEventListener('visibilitychange', onVisibility)
    }
  }, [revalidate, win])

  const mutateConfig = useCallback(
    async (payload: Record<string, unknown>): Promise<{ readonly ok: boolean; readonly error?: string }> => {
      const fetcher = getFetcher(win)
      if (!fetcher) return { ok: false, error: 'Fetch unavailable' }
      try {
        const res = await fetcher('/api/pane-observability/config', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = (await res.json().catch(() => ({}))) as ConfigApiResponse
        if (!res.ok) {
          const message = data.message ?? data.error ?? `HTTP ${res.status}`
          emitSnapshot({ ...cachedSnapshot, error: message })
          return { ok: false, error: message }
        }
        emitSnapshot(applyConfigResponse(cachedSnapshot, data))
        return { ok: true }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Save failed'
        emitSnapshot({ ...cachedSnapshot, error: message })
        return { ok: false, error: message }
      }
    },
    [win],
  )

  const updateUserValues = useCallback(
    (values: Readonly<Record<string, unknown>>) => mutateConfig({ scope: 'user', values }),
    [mutateConfig],
  )

  const resetUserKey = useCallback(
    (key: PaneObservabilityConfigKey) => mutateConfig({ scope: 'user', resetKey: key }),
    [mutateConfig],
  )

  const resetAllUserOverrides = useCallback(
    () => mutateConfig({ scope: 'user', resetAll: true }),
    [mutateConfig],
  )

  const updatePlatformConfig = useCallback(
    (patch: {
      readonly values?: Readonly<Record<string, unknown>>
      readonly lockedKeys?: readonly string[]
      readonly unsetKeys?: readonly string[]
    }) => mutateConfig({ scope: 'platform', ...patch }),
    [mutateConfig],
  )

  const deleteRecording = useCallback(
    async (recordingId: string): Promise<boolean> => {
      const fetcher = getFetcher(win)
      if (!fetcher) return false
      const res = await fetcher(`/api/pane-observability/recordings/${encodeURIComponent(recordingId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => undefined)
      if (!res?.ok) return false
      await revalidate()
      return true
    },
    [revalidate, win],
  )

  return {
    snapshot,
    revalidate,
    updateUserValues,
    resetUserKey,
    resetAllUserOverrides,
    updatePlatformConfig,
    deleteRecording,
  }
}
