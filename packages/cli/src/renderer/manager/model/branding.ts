import { useCallback, useEffect, useState } from 'react'
import {
  applyDocumentBranding,
  type BrandingKey,
  type BrandingLayerName,
  type BrandingMutationScope,
  canFetchManagerBranding,
  commitManagerBranding,
  DEFAULT_MANAGER_BRANDING,
  ensureManagerBrandingHydrated,
  fetchAndApplyManagerBranding,
  getManagerBrandingSnapshot,
  type ManagerBrandingState,
  type ManagerBrandingValues,
  parseManagerBrandingPayload,
  resetManagerBrandingClientCache,
  subscribeManagerBranding,
} from './branding-core.js'

export {
  applyDocumentBranding,
  type BrandingKey,
  type BrandingLayerName,
  type BrandingMutationScope,
  DEFAULT_MANAGER_BRANDING,
  type ManagerBrandingState,
  type ManagerBrandingValues,
  parseManagerBrandingPayload,
  resetManagerBrandingClientCache,
}

export interface BrandingMutationResult {
  readonly ok: boolean
  readonly error?: string
  readonly message?: string
}

async function readErrorPayload(res: Response): Promise<{ readonly error?: string; readonly message?: string }> {
  try {
    const raw = await res.json() as unknown
    const parsed = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : undefined
    return {
      ...(typeof parsed?.error === 'string' ? { error: parsed.error } : {}),
      ...(typeof parsed?.message === 'string' ? { message: parsed.message } : {}),
    }
  } catch {
    return {}
  }
}

export function useManagerBranding(win?: Window | null): {
  readonly branding: ManagerBrandingState
  readonly refreshBranding: () => Promise<void>
  readonly updateAppName: (appName: string, scope?: BrandingMutationScope) => Promise<BrandingMutationResult>
  readonly resetAppName: (scope?: BrandingMutationScope) => Promise<BrandingMutationResult>
  readonly uploadIcon: (file: File | Blob, scope?: BrandingMutationScope) => Promise<BrandingMutationResult>
  readonly resetIcon: (scope?: BrandingMutationScope) => Promise<BrandingMutationResult>
  readonly setPlatformLockedKeys: (lockedKeys: readonly string[]) => Promise<BrandingMutationResult>
} {
  const targetWin = win ?? (typeof window !== 'undefined' ? window : null)
  const [branding, setBranding] = useState<ManagerBrandingState>(() => getManagerBrandingSnapshot())

  useEffect(() => {
    const sync = () => setBranding(getManagerBrandingSnapshot())
    sync()
    return subscribeManagerBranding(sync)
  }, [])

  const refreshBranding = useCallback(async () => {
    await fetchAndApplyManagerBranding(targetWin)
  }, [targetWin])

  useEffect(() => {
    ensureManagerBrandingHydrated(targetWin)
  }, [targetWin])

  const updateAppName = useCallback(
    async (appName: string, scope: BrandingMutationScope = 'user'): Promise<BrandingMutationResult> => {
      if (!canFetchManagerBranding(targetWin)) return { ok: false, error: 'UNAVAILABLE' }
      const trimmed = appName.trim()
      if (!trimmed || trimmed.length > 64) {
        return { ok: false, error: 'INVALID_CONFIG_VALUE' }
      }
      try {
        const endpoint = scope === 'platform'
          ? '/api/config/platform/host.branding'
          : '/api/config/user/host.branding'
        const res = await targetWin.fetch(endpoint, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ values: { appName: trimmed } }),
        })
        if (!res.ok) {
          return { ok: false, ...(await readErrorPayload(res)) }
        }
        const payload = await res.json() as unknown
        commitManagerBranding(parseManagerBrandingPayload(payload), targetWin)
        return { ok: true }
      } catch {
        return { ok: false, error: 'NETWORK_ERROR' }
      }
    },
    [targetWin],
  )

  const resetAppName = useCallback(
    async (scope: BrandingMutationScope = 'user'): Promise<BrandingMutationResult> => {
      if (!canFetchManagerBranding(targetWin)) return { ok: false, error: 'UNAVAILABLE' }
      try {
        const res = scope === 'platform'
          ? await targetWin.fetch('/api/config/platform/host.branding', {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ unsetKeys: ['appName'] }),
          })
          : await targetWin.fetch('/api/config/user/host.branding/appName', {
            method: 'DELETE',
            credentials: 'same-origin',
          })
        if (!res.ok) {
          return { ok: false, ...(await readErrorPayload(res)) }
        }
        const payload = await res.json() as unknown
        commitManagerBranding(parseManagerBrandingPayload(payload), targetWin)
        return { ok: true }
      } catch {
        return { ok: false, error: 'NETWORK_ERROR' }
      }
    },
    [targetWin],
  )

  const uploadIcon = useCallback(
    async (file: File | Blob, scope: BrandingMutationScope = 'user'): Promise<BrandingMutationResult> => {
      if (!canFetchManagerBranding(targetWin)) return { ok: false, error: 'UNAVAILABLE' }
      try {
        const bytes = await file.arrayBuffer()
        const res = await targetWin.fetch(`/api/branding/icon?scope=${encodeURIComponent(scope)}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': file.type || 'application/octet-stream' },
          body: bytes,
        })
        if (!res.ok) {
          return { ok: false, ...(await readErrorPayload(res)) }
        }
        const payload = await res.json() as unknown
        commitManagerBranding(parseManagerBrandingPayload(payload), targetWin)
        return { ok: true }
      } catch {
        return { ok: false, error: 'NETWORK_ERROR' }
      }
    },
    [targetWin],
  )

  const resetIcon = useCallback(
    async (scope: BrandingMutationScope = 'user'): Promise<BrandingMutationResult> => {
      if (!canFetchManagerBranding(targetWin)) return { ok: false, error: 'UNAVAILABLE' }
      try {
        const res = await targetWin.fetch(`/api/branding/icon?scope=${encodeURIComponent(scope)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
        })
        if (!res.ok) {
          return { ok: false, ...(await readErrorPayload(res)) }
        }
        const payload = await res.json() as unknown
        commitManagerBranding(parseManagerBrandingPayload(payload), targetWin)
        return { ok: true }
      } catch {
        return { ok: false, error: 'NETWORK_ERROR' }
      }
    },
    [targetWin],
  )

  const setPlatformLockedKeys = useCallback(
    async (lockedKeys: readonly string[]): Promise<BrandingMutationResult> => {
      if (!canFetchManagerBranding(targetWin)) return { ok: false, error: 'UNAVAILABLE' }
      try {
        const res = await targetWin.fetch('/api/config/platform/host.branding', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ lockedKeys }),
        })
        if (!res.ok) {
          return { ok: false, ...(await readErrorPayload(res)) }
        }
        const payload = await res.json() as unknown
        commitManagerBranding(parseManagerBrandingPayload(payload), targetWin)
        return { ok: true }
      } catch {
        return { ok: false, error: 'NETWORK_ERROR' }
      }
    },
    [targetWin],
  )

  return {
    branding,
    refreshBranding,
    updateAppName,
    resetAppName,
    uploadIcon,
    resetIcon,
    setPlatformLockedKeys,
  }
}
