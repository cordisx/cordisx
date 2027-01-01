import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { QuotaHistoryPoint, RuntimeProfileSummary } from '../../../../quota/types.js'
import { writeCachedRuntimeProfiles } from '../../components/quota-client-cache.js'

const QUOTA_STALE_AGE_MS = 60_000
const VISIBLE_POLL_INTERVAL_MS = 5 * 60_000

interface RuntimeProfilesPayload {
  readonly profiles?: readonly RuntimeProfileSummary[]
  readonly stale?: boolean
}

function fetchedAtMs(profile: RuntimeProfileSummary | undefined): number {
  const raw = profile?.quota?.fetchedAt
  if (!raw) return NaN
  return Date.parse(raw)
}

function isQuotaStale(profile: RuntimeProfileSummary | undefined, nowMs = Date.now()): boolean {
  const ts = fetchedAtMs(profile)
  if (!Number.isFinite(ts)) return true
  return nowMs - ts >= QUOTA_STALE_AGE_MS
}

function mergeProfileUpdate(
  current: RuntimeProfileSummary,
  incoming: RuntimeProfileSummary,
): RuntimeProfileSummary {
  const curMs = fetchedAtMs(current)
  const nextMs = fetchedAtMs(incoming)
  const keepCurrentQuota = Number.isFinite(curMs) && (!Number.isFinite(nextMs) || nextMs < curMs)
  if (keepCurrentQuota) {
    if (
      current.accountLabel === incoming.accountLabel
      && current.planLabel === incoming.planLabel
      && current.isDefault === incoming.isDefault
      && current.displayName === incoming.displayName
      && current.authStatus === incoming.authStatus
    ) {
      return current
    }
    return {
      ...incoming,
      quota: current.quota!,
    }
  }
  return incoming
}

function mergeGroupUpdate(
  current: readonly RuntimeProfileSummary[],
  incoming: readonly RuntimeProfileSummary[],
): readonly RuntimeProfileSummary[] {
  if (incoming.length === 0) return current
  const currentByKey = new Map(current.map(item => [`${item.runtime}:${item.id}`, item]))
  let changed = incoming.length !== current.length
  const next = incoming.map((item, idx) => {
    const existing = currentByKey.get(`${item.runtime}:${item.id}`)
    const merged = existing ? mergeProfileUpdate(existing, item) : item
    if (!changed && current[idx] !== merged) changed = true
    return merged
  })
  return changed ? next : current
}

export function useRuntimeSubscriptionSync({
  initialProfile,
  initialGroupedProfiles,
  pageRef,
  zh,
}: {
  readonly initialProfile: RuntimeProfileSummary
  readonly initialGroupedProfiles?: readonly RuntimeProfileSummary[] | undefined
  readonly pageRef: RefObject<HTMLElement | null>
  readonly zh: boolean
}) {
  const [profile, setProfile] = useState<RuntimeProfileSummary>(initialProfile)
  const [groupProfiles, setGroupProfiles] = useState<readonly RuntimeProfileSummary[]>(
    initialGroupedProfiles && initialGroupedProfiles.length > 0 ? initialGroupedProfiles : [initialProfile],
  )
  const [history, setHistory] = useState<readonly QuotaHistoryPoint[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const runtimeRef = useRef(initialProfile.runtime)
  const profileIdRef = useRef(initialProfile.id)
  const keyChanged = runtimeRef.current !== initialProfile.runtime || profileIdRef.current !== initialProfile.id
  runtimeRef.current = initialProfile.runtime
  profileIdRef.current = initialProfile.id

  const mountedRef = useRef(true)
  const refreshingRef = useRef(false)
  const genRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const initialGroupKey = (initialGroupedProfiles ?? [initialProfile])
    .map(p =>
      `${p.runtime}:${p.id}:${p.quota?.fetchedAt ?? ''}:${p.quota?.status ?? ''}:${p.accountLabel ?? ''}:${
        p.planLabel ?? ''
      }:${p.isDefault ? '1' : '0'}:${p.authStatus}`
    )
    .join('|')

  useEffect(() => {
    const nextGroup = initialGroupedProfiles && initialGroupedProfiles.length > 0
      ? initialGroupedProfiles
      : [initialProfile]
    if (keyChanged) {
      setProfile(initialProfile)
      setGroupProfiles(nextGroup)
      setError(undefined)
      return
    }
    setProfile(current => mergeProfileUpdate(current, initialProfile))
    setGroupProfiles(current => mergeGroupUpdate(current, nextGroup))
  }, [
    initialProfile.runtime,
    initialProfile.id,
    initialProfile.quota?.fetchedAt,
    initialProfile.quota?.status,
    initialProfile.accountLabel,
    initialProfile.planLabel,
    initialProfile.isDefault,
    initialProfile.authStatus,
    initialGroupKey,
    keyChanged,
  ])

  const entryId = profile.quota?.id ?? `runtime:${profile.runtime}:${profile.id}`
  const entryIdRef = useRef(entryId)
  entryIdRef.current = entryId
  const getView = useCallback(() => {
    return pageRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
  }, [pageRef])
  const getFetch = useCallback(() => {
    const view = getView()
    return view?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
  }, [getView])

  const loadHistory = useCallback(async () => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    try {
      const res = await fetchFn(`/api/quotas/history?entryId=${encodeURIComponent(entryIdRef.current)}`, {
        credentials: 'same-origin',
      })
      if (!res.ok || !mountedRef.current) return
      const payload = await res.json() as { readonly points?: readonly QuotaHistoryPoint[] }
      if (mountedRef.current && Array.isArray(payload.points)) {
        setHistory(payload.points)
      }
    } catch {
      // Ignore transient history fetch errors; main quota refresh surfaces failures.
    }
  }, [getFetch])

  const applyProfilesPayload = useCallback((profiles: readonly RuntimeProfileSummary[]) => {
    if (profiles.length === 0) return undefined
    const targetRuntime = runtimeRef.current
    const targetId = profileIdRef.current
    const matched = profiles.find(p => p.runtime === targetRuntime && p.id === targetId)
    if (matched) {
      setProfile(current => mergeProfileUpdate(current, matched))
    }
    setGroupProfiles(current =>
      current.map(item => {
        const updated = profiles.find(p => p.runtime === item.runtime && p.id === item.id)
        return updated ? mergeProfileUpdate(item, updated) : item
      })
    )
    writeCachedRuntimeProfiles(getView(), profiles)
    return matched
  }, [getView])

  const refreshProfile = useCallback(async (forceRefresh = false) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const targetRuntime = runtimeRef.current
    const gen = ++genRef.current
    refreshingRef.current = true
    setRefreshing(true)
    setError(undefined)
    const targetedUrl = `/api/runtime-profiles?runtime=${encodeURIComponent(targetRuntime)}&refresh=1`
    try {
      if (forceRefresh) {
        const res = await fetchFn(targetedUrl, { credentials: 'same-origin' })
        if (!mountedRef.current || genRef.current !== gen) return
        if (!res.ok) {
          setError(zh ? `额度刷新失败 (HTTP ${res.status})` : `Failed to refresh quota (HTTP ${res.status})`)
          return
        }
        const data = await res.json() as RuntimeProfilesPayload
        if (!mountedRef.current || genRef.current !== gen) return
        if (Array.isArray(data.profiles)) {
          applyProfilesPayload(data.profiles)
        }
        await loadHistory()
        return
      }

      const res = await fetchFn('/api/runtime-profiles', { credentials: 'same-origin' })
      if (!mountedRef.current || genRef.current !== gen) return
      if (!res.ok) {
        setError(zh ? `无法获取最新额度 (HTTP ${res.status})` : `Unable to fetch latest quota (HTTP ${res.status})`)
        return
      }
      const data = await res.json() as RuntimeProfilesPayload
      if (!mountedRef.current || genRef.current !== gen) return
      const profiles = Array.isArray(data.profiles) ? data.profiles : []
      const matched = applyProfilesPayload(profiles)
      const shouldRevalidate = data.stale === true || (matched !== undefined && isQuotaStale(matched))
      if (shouldRevalidate) {
        const freshRes = await fetchFn(targetedUrl, { credentials: 'same-origin' })
        if (!mountedRef.current || genRef.current !== gen) return
        if (!freshRes.ok) {
          setError(
            zh
              ? `额度自动刷新失败 (HTTP ${freshRes.status})`
              : `Background quota refresh failed (HTTP ${freshRes.status})`,
          )
          return
        }
        const freshData = await freshRes.json() as RuntimeProfilesPayload
        if (!mountedRef.current || genRef.current !== gen) return
        if (Array.isArray(freshData.profiles)) {
          applyProfilesPayload(freshData.profiles)
        }
      }
      await loadHistory()
    } catch {
      if (mountedRef.current && genRef.current === gen) {
        setError(zh ? '刷新失败，请稍后重试' : 'Refresh failed')
      }
    } finally {
      if (genRef.current === gen) {
        refreshingRef.current = false
        if (mountedRef.current) setRefreshing(false)
      }
    }
  }, [applyProfilesPayload, getFetch, loadHistory, zh])

  useEffect(() => {
    void loadHistory()
    void refreshProfile(false)
    const win = getView()
    const doc = win?.document ?? (typeof document !== 'undefined' ? document : null)
    if (!win || !doc) return
    const onFocus = () => void refreshProfile(false)
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') void refreshProfile(false)
    }
    win.addEventListener('focus', onFocus)
    doc.addEventListener('visibilitychange', onVisibility)
    const timer = win.setInterval(() => {
      if (doc.visibilityState === 'visible' && !refreshingRef.current) {
        void refreshProfile(false)
      }
    }, VISIBLE_POLL_INTERVAL_MS)
    return () => {
      win.removeEventListener('focus', onFocus)
      doc.removeEventListener('visibilitychange', onVisibility)
      win.clearInterval(timer)
    }
  }, [initialProfile.runtime, initialProfile.id, getView, loadHistory, refreshProfile])

  return {
    profile,
    setProfile,
    groupProfiles,
    setGroupProfiles,
    history,
    refreshing,
    error,
    setError,
    loadHistory,
    refreshProfile,
  }
}
