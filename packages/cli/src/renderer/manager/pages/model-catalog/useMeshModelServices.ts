import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  MeshModelServiceDeviceConfig,
  MeshModelServiceDeviceNode,
  MeshModelServiceDeviceSummary,
  MeshModelServicesOverviewResponse,
  ModelServiceDeviceShareMode,
} from '../../../../mesh/http-routes-model-services.js'

export type {
  MeshModelServiceDeviceConfig,
  MeshModelServiceDeviceNode,
  MeshModelServiceDeviceSummary,
  MeshModelServicesOverviewResponse,
  ModelServiceDeviceShareMode,
}

export const MODEL_SERVICES_DEVICE_FILTER_STORAGE_KEY = 'cordisx.manager.model-services.device-filter.v1'

interface PrincipalWindow extends Window {
  readonly __cordisxSessionPrincipalV1?: { readonly mode?: string }
}

let cachedOverview: MeshModelServicesOverviewResponse | undefined

export function mapRuntimeOrProviderToCanonicalId(rawId: string): string {
  const clean = rawId.trim()
  if (!clean) return clean
  if (clean === 'codex') return 'openai'
  if (clean === 'agy-local' || clean === 'native:agy' || clean === 'antigravity') return 'agy'
  if (clean === 'claude-code-local' || clean === 'native:claude-code' || clean === 'claude') return 'claude-code'
  if (clean === 'acp-aiden' || clean === 'aiden-local') return 'aiden'
  for (const prefix of ['acp-agy-', 'acp-dsh-', 'acp-claude-code-']) {
    if (clean.startsWith(prefix) && clean.length > prefix.length) return clean.slice(prefix.length)
  }
  if (clean.startsWith('mesh:')) {
    const sep = clean.indexOf(':', 5)
    if (sep > 5 && sep + 1 < clean.length) return mapRuntimeOrProviderToCanonicalId(clean.slice(sep + 1))
  }
  return clean
}

export function readPersistedModelServicesDeviceFilter(win: Window | null | undefined): string {
  try {
    const val = win?.localStorage?.getItem(MODEL_SERVICES_DEVICE_FILTER_STORAGE_KEY)?.trim()
    return val && val.length > 0 ? val : 'all'
  } catch {
    return 'all'
  }
}

export function writePersistedModelServicesDeviceFilter(win: Window | null | undefined, deviceId: string): void {
  try {
    if (!deviceId || deviceId === 'all') {
      win?.localStorage?.removeItem(MODEL_SERVICES_DEVICE_FILTER_STORAGE_KEY)
    } else {
      win?.localStorage?.setItem(MODEL_SERVICES_DEVICE_FILTER_STORAGE_KEY, deviceId)
    }
  } catch {
    // Ignore storage unavailability.
  }
}

export function useMeshModelServices({
  view,
  refreshToken = 0,
}: {
  readonly view?: Window | null | undefined
  readonly refreshToken?: number
}) {
  const principalWin = (view ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
  const isGuestReadOnly = principalWin?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'
  const viewRef = useRef<PrincipalWindow | null>(principalWin)
  viewRef.current = principalWin
  const mountedRef = useRef(true)

  const [data, setData] = useState<MeshModelServicesOverviewResponse | undefined>(() =>
    isGuestReadOnly ? undefined : cachedOverview
  )
  const [loading, setLoading] = useState<boolean>(() => !isGuestReadOnly && cachedOverview === undefined)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const reload = useCallback(async () => {
    const win = (viewRef.current ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
    if (win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly') return
    const fetchFn = win?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!fetchFn) return
    try {
      const res = await fetchFn('/api/mesh/model-services', { credentials: 'same-origin' })
      if (!res.ok) {
        if (mountedRef.current) setLoading(false)
        return
      }
      const parsed = await res.json() as MeshModelServicesOverviewResponse
      if (!mountedRef.current || !parsed?.ok) return
      cachedOverview = parsed
      setData(parsed)
      setError(undefined)
    } catch {
      // Opportunistic enrichment: keep cached state when mesh is unavailable.
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (isGuestReadOnly) return
    void reload()
  }, [isGuestReadOnly, reload, refreshToken])

  useEffect(() => {
    if (isGuestReadOnly) return
    const win = viewRef.current ?? (typeof window !== 'undefined' ? window : null)
    const doc = win?.document ?? (typeof document !== 'undefined' ? document : null)
    if (!win || !doc) return
    const onFocus = () => void reload()
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') void reload()
    }
    win.addEventListener('focus', onFocus)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      win.removeEventListener('focus', onFocus)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isGuestReadOnly, reload])

  const saveServiceDevices = useCallback(async (input: {
    readonly serviceId: string
    readonly enabled: boolean
    readonly mode: ModelServiceDeviceShareMode
    readonly allowedNodeIds: readonly string[]
  }): Promise<
    { readonly ok: true; readonly config: MeshModelServiceDeviceConfig } | {
      readonly ok: false
      readonly message: string
    }
  > => {
    const win = (viewRef.current ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
    const fetchFn = win?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!fetchFn) return { ok: false, message: 'Fetch unavailable' }
    const canonicalId = mapRuntimeOrProviderToCanonicalId(input.serviceId)
    try {
      const res = await fetchFn('/api/mesh/model-services/devices', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          serviceId: canonicalId,
          enabled: input.enabled,
          mode: input.mode,
          allowedNodeIds: input.mode === 'selected-nodes' ? input.allowedNodeIds : [],
        }),
      })
      const body = await res.json().catch(() => ({})) as {
        ok?: boolean
        config?: MeshModelServiceDeviceConfig
        message?: string
        error?: string
      }
      if (!res.ok || !body.ok || !body.config) {
        return { ok: false, message: body.message ?? body.error ?? `HTTP ${res.status}` }
      }
      setData(current => {
        if (!current) return current
        const existing = current.byService[canonicalId]
        if (!existing) return current
        const updatedSummary: MeshModelServiceDeviceSummary = { ...existing, config: body.config! }
        const nextByService = { ...current.byService, [canonicalId]: updatedSummary }
        const nextServices = current.services.map(s => s.canonicalServiceId === canonicalId ? updatedSummary : s)
        const next = { ...current, byService: nextByService, services: nextServices }
        cachedOverview = next
        return next
      })
      void reload()
      return { ok: true, config: body.config }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }, [reload])

  const devices = data?.devices ?? []
  const selfNodeId = data?.selfNodeId
  const hasMeshDevices = devices.length > 1

  const getServiceSummary = useCallback((rawId: string): MeshModelServiceDeviceSummary | undefined => {
    if (!data) return undefined
    const canonicalId = mapRuntimeOrProviderToCanonicalId(rawId)
    return data.byService[canonicalId] ?? data.byService[rawId]
  }, [data])

  const matchesDevice = useCallback((rawId: string, selectedDeviceId: string): boolean => {
    if (!selectedDeviceId || selectedDeviceId === 'all' || !data) return true
    const summary = getServiceSummary(rawId)
    if (!summary) return selectedDeviceId === 'local'
    const targetNodeId = selectedDeviceId === 'local' ? data.selfNodeId : selectedDeviceId
    return summary.devices.some(d => d.nodeId === targetNodeId)
  }, [data, getServiceSummary])

  const remoteOnlyServices = useMemo(() => {
    if (!data) return []
    return data.services.filter(s => !s.devices.some(d => d.isSelf))
  }, [data])

  return {
    data,
    loading,
    error,
    reload,
    devices,
    selfNodeId,
    hasMeshDevices,
    getServiceSummary,
    matchesDevice,
    remoteOnlyServices,
    saveServiceDevices,
  }
}
