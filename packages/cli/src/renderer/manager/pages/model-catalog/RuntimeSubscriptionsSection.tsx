import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { CordisXSessionPrincipalV1 } from '../../../../cli/manager-auth-principal.js'
import type { QuotaEntry, QuotaSnapshot, RuntimeProfileSummary } from '../../../../quota/types.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import {
  DEFAULT_RUNTIME_PLACEHOLDERS,
  readCachedQuotaSnapshot,
  readCachedRuntimeProfiles,
  writeCachedQuotaSnapshot,
  writeCachedRuntimeProfiles,
} from '../../components/quota-client-cache.js'
import {
  type AggregatedRuntimeGroup,
  aggregateRuntimeProfiles,
  formatQuotaEntrySubtitle,
  formatRuntimeCardTitle,
  quotaRuntimeBrand,
  quotaStatusTone,
} from '../../components/quota-format.js'
import { QuotaWindowChips } from '../../components/QuotaWindowChips.js'
import { useManagerPermissions } from '../../model/rbac-client.js'

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

interface RuntimeProfilesResponse {
  readonly profiles?: readonly RuntimeProfileSummary[]
  readonly cached?: boolean
  readonly stale?: boolean
}

function profileKey(profile: Pick<RuntimeProfileSummary, 'runtime' | 'id'>): string {
  return `${profile.runtime}:${profile.id}`
}

function mergeFastProfiles(
  fast: readonly RuntimeProfileSummary[],
  current: readonly RuntimeProfileSummary[],
): readonly RuntimeProfileSummary[] {
  if (current.length === 0) return fast
  const existingByKey = new Map(current.map(p => [profileKey(p), p]))
  return fast.map(item => {
    const existing = existingByKey.get(profileKey(item))
    if (!existing?.quota) return item
    return {
      ...item,
      quota: existing.quota,
      ...(existing.accountLabel && !item.accountLabel ? { accountLabel: existing.accountLabel } : {}),
      ...(existing.planLabel && !item.planLabel ? { planLabel: existing.planLabel } : {}),
    }
  })
}

export interface UseRuntimeProfilesResult {
  readonly profiles: readonly RuntimeProfileSummary[]
  readonly displayProfiles: readonly RuntimeProfileSummary[]
  readonly isPlaceholder: boolean
  readonly loading: boolean
  readonly error: string | undefined
  readonly reload: (forceRefresh?: boolean) => Promise<void>
}

/** Progressive SWR loader for runtime profiles backed by per-window `localStorage` and cold-start placeholders. */
export function useRuntimeProfiles({
  view,
  refreshToken = 0,
  onProfilesLoaded,
  zh,
}: {
  readonly view: Window | null | undefined
  readonly refreshToken?: number
  readonly onProfilesLoaded?: ((profiles: readonly RuntimeProfileSummary[]) => void) | undefined
  readonly zh: boolean
}): UseRuntimeProfilesResult {
  const principalWin = (view ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
  const isGuestReadOnly = principalWin?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'
  const viewRef = useRef<PrincipalWindow | null>(principalWin)
  viewRef.current = principalWin
  const onProfilesLoadedRef = useRef(onProfilesLoaded)
  onProfilesLoadedRef.current = onProfilesLoaded

  const [profiles, setProfiles] = useState<readonly RuntimeProfileSummary[]>(() => {
    if (isGuestReadOnly) return []
    return readCachedRuntimeProfiles(principalWin) ?? []
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const hasLiveDataRef = useRef(profiles.length > 0)
  if (profiles.length > 0) hasLiveDataRef.current = true
  const fullLandedGenRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Immediately expose cached profiles to parent (e.g. instant ?subscription= deep-link opening).
  const notifiedInitialCacheRef = useRef(false)
  useEffect(() => {
    if (notifiedInitialCacheRef.current || profiles.length === 0) return
    notifiedInitialCacheRef.current = true
    onProfilesLoadedRef.current?.(profiles)
  }, [profiles])

  const getFetch = () => {
    const win = viewRef.current ?? (typeof window !== 'undefined' ? window : null)
    return win?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
  }

  const loadProfiles = useCallback(async (forceRefresh = false) => {
    const win = (viewRef.current ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
    if (win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly') return
    const fetchFn = getFetch()
    if (!fetchFn) return

    const gen = ++fullLandedGenRef.current
    setLoading(true)
    setError(undefined)

    // Fast path on cold start (no cache yet): fetch local profiles without waiting for quota probes.
    if (!hasLiveDataRef.current && !forceRefresh) {
      void fetchFn('/api/runtime-profiles?includeQuotas=0', { credentials: 'same-origin' })
        .then(async res => {
          if (!res.ok || !mountedRef.current || fullLandedGenRef.current !== gen) return
          const data = await res.json() as RuntimeProfilesResponse
          if (!mountedRef.current || fullLandedGenRef.current !== gen) return
          if (Array.isArray(data.profiles) && data.profiles.length > 0) {
            setProfiles(prev => {
              if (prev.some(p => p.quota !== undefined)) return prev
              const next = mergeFastProfiles(data.profiles!, prev)
              hasLiveDataRef.current = true
              onProfilesLoadedRef.current?.(next)
              return next
            })
          }
        })
        .catch(() => undefined)
    }

    try {
      const url = forceRefresh ? '/api/runtime-profiles?refresh=1' : '/api/runtime-profiles'
      const res = await fetchFn(url, { credentials: 'same-origin' })
      if (!mountedRef.current) return
      if (!res.ok) {
        setError(
          zh ? `无法读取运行时账号列表 (HTTP ${res.status})` : `Failed to load runtime profiles (HTTP ${res.status})`,
        )
        return
      }
      const data = await res.json() as RuntimeProfilesResponse
      if (!mountedRef.current) return
      if (Array.isArray(data.profiles)) {
        fullLandedGenRef.current = gen + 1
        hasLiveDataRef.current = true
        setProfiles(data.profiles)
        writeCachedRuntimeProfiles(win, data.profiles)
        onProfilesLoadedRef.current?.(data.profiles)

        // Optimistic SWR: when backend returned a stale disk/memory cache while refreshing, revalidate once silently.
        if (data.stale === true && !forceRefresh) {
          void fetchFn('/api/runtime-profiles?refresh=1', { credentials: 'same-origin' })
            .then(async freshRes => {
              if (!freshRes.ok || !mountedRef.current) return
              const freshData = await freshRes.json() as RuntimeProfilesResponse
              if (!mountedRef.current || !Array.isArray(freshData.profiles)) return
              setProfiles(freshData.profiles)
              writeCachedRuntimeProfiles(win, freshData.profiles)
              onProfilesLoadedRef.current?.(freshData.profiles)
            })
            .catch(() => undefined)
        }
      }
    } catch {
      if (mountedRef.current) {
        setError(zh ? '运行时账号接口暂不可用' : 'Runtime profiles endpoint unavailable')
      }
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [zh])

  useEffect(() => {
    if (isGuestReadOnly) return
    void loadProfiles(refreshToken > 0)
  }, [isGuestReadOnly, loadProfiles, refreshToken])

  useEffect(() => {
    if (isGuestReadOnly) return
    const win = viewRef.current ?? (typeof window !== 'undefined' ? window : null)
    const doc = win?.document ?? (typeof document !== 'undefined' ? document : null)
    if (!win || !doc) return
    const onFocus = () => void loadProfiles(false)
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') void loadProfiles(false)
    }
    win.addEventListener('focus', onFocus)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      win.removeEventListener('focus', onFocus)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isGuestReadOnly, loadProfiles])

  const displayProfiles = profiles.length > 0
    ? profiles
    : loading
    ? DEFAULT_RUNTIME_PLACEHOLDERS
    : []

  return {
    profiles,
    displayProfiles,
    isPlaceholder: profiles.length === 0 && displayProfiles.length > 0,
    loading,
    error,
    reload: loadProfiles,
  }
}

/** Cached + SWR loader for live model-service quota entries keyed by `providerId`. */
export function useProviderQuotas({
  view,
  refreshToken = 0,
}: {
  readonly view: Window | null | undefined
  readonly refreshToken?: number
}): ReadonlyMap<string, QuotaEntry> {
  const principalWin = (view ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
  const isGuestReadOnly = principalWin?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'
  const viewRef = useRef<PrincipalWindow | null>(principalWin)
  viewRef.current = principalWin
  const mountedRef = useRef(true)

  const [snapshot, setSnapshot] = useState<QuotaSnapshot | undefined>(() =>
    isGuestReadOnly ? undefined : readCachedQuotaSnapshot(principalWin)
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadQuotas = useCallback(async (forceRefresh = false) => {
    const win = (viewRef.current ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
    if (win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly') return
    const fetchFn = win?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!fetchFn) return
    try {
      const url = forceRefresh ? '/api/quotas?refresh=1' : '/api/quotas'
      const res = await fetchFn(url, { credentials: 'same-origin' })
      if (!res.ok || !mountedRef.current) return
      const data = await res.json() as QuotaSnapshot
      if (!mountedRef.current || !data || !Array.isArray(data.entries)) return
      setSnapshot(data)
      writeCachedQuotaSnapshot(win, data)
      if (data.stale === true && !forceRefresh) {
        void fetchFn('/api/quotas?refresh=1', { credentials: 'same-origin' })
          .then(async freshRes => {
            if (!freshRes.ok || !mountedRef.current) return
            const freshData = await freshRes.json() as QuotaSnapshot
            if (!mountedRef.current || !freshData || !Array.isArray(freshData.entries)) return
            setSnapshot(freshData)
            writeCachedQuotaSnapshot(win, freshData)
          })
          .catch(() => undefined)
      }
    } catch {
      // Inline quota chips are opportunistic; detail views surface per-provider errors.
    }
  }, [])

  useEffect(() => {
    if (isGuestReadOnly) return
    void loadQuotas(refreshToken > 0)
  }, [isGuestReadOnly, loadQuotas, refreshToken])

  useEffect(() => {
    if (isGuestReadOnly) return
    const win = viewRef.current ?? (typeof window !== 'undefined' ? window : null)
    const doc = win?.document ?? (typeof document !== 'undefined' ? document : null)
    if (!win || !doc) return
    const onFocus = () => void loadQuotas(false)
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') void loadQuotas(false)
    }
    win.addEventListener('focus', onFocus)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      win.removeEventListener('focus', onFocus)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isGuestReadOnly, loadQuotas])

  return useMemo(() => {
    const map = new Map<string, QuotaEntry>()
    for (const entry of snapshot?.entries ?? []) {
      if (entry.kind === 'model-service' && entry.providerId) {
        map.set(entry.providerId, entry)
      }
    }
    return map
  }, [snapshot])
}

export function RuntimeSubscriptionRow({
  group,
  isPlaceholder,
  canManage,
  zh,
  deviceBadge,
  onSelectProfile,
}: {
  readonly group: AggregatedRuntimeGroup
  readonly isPlaceholder: boolean
  readonly canManage: boolean
  readonly zh: boolean
  readonly deviceBadge?: ReactNode
  readonly onSelectProfile?:
    | ((profile: RuntimeProfileSummary, groupedProfiles: readonly RuntimeProfileSummary[]) => void)
    | undefined
}) {
  const profile = group.primary
  const key = profileKey(profile)
  const quota = profile.quota
  const effectiveStatus = quota?.status
    ?? (profile.authStatus === 'authenticated'
      ? 'ok'
      : profile.authStatus === 'unauthenticated'
      ? 'unauthenticated'
      : 'unsupported')
  const rowPlaceholder = isPlaceholder || (!quota && profile.authStatus === 'unknown')
  const tone = rowPlaceholder ? 'neutral' : quotaStatusTone(effectiveStatus)
  const unauthenticated = effectiveStatus === 'unauthenticated'
  const title = formatRuntimeCardTitle(profile)
  const accountLabel = !rowPlaceholder ? profile.accountLabel?.trim() || undefined : undefined
  const fallbackSubtitle = rowPlaceholder
    ? (zh ? '同步中…' : 'Syncing…')
    : !accountLabel
    ? formatQuotaEntrySubtitle({ status: effectiveStatus, authStatus: profile.authStatus }, zh)
    : undefined
  const groupNames = group.profiles.map(p => p.displayName).join(', ')
  const canLogin = canManage && profile.runtime === 'codex' && !rowPlaceholder
  const ownerBrand = quotaRuntimeBrand(profile.runtime)
  return (
    <article
      className="cxms-sub-row"
      data-runtime-profile-card={key}
      data-runtime-group-count={group.profiles.length}
      data-runtime-placeholder={rowPlaceholder ? 'true' : undefined}
      data-unauthenticated={unauthenticated ? 'true' : undefined}
    >
      <div className="cxms-sub-row-main">
        <button
          type="button"
          className="cxms-sub-row-body"
          data-runtime-profile-open={key}
          onClick={() => onSelectProfile?.(profile, group.profiles)}
        >
          <span className="cxms-sub-icon-box" aria-hidden="true">
            <ModelBrandIcon brand={ownerBrand} kind="provider" />
            <span className="cxr-quota-tile-dot" data-tone={tone} />
          </span>
          <div className="cxms-sub-info">
            <div className="cxms-sub-title-row">
              <span className="cxms-sub-name">{title}</span>
              {profile.planLabel ? <span className="cxr-quota-plan-pill">{profile.planLabel}</span> : null}
              {group.profiles.length > 1
                ? (
                  <span
                    className="cxr-quota-count-chip"
                    data-profile-count-chip={key}
                    title={groupNames}
                  >
                    <HostIcon token="runtime" size={11} />
                    <span>{group.profiles.length}</span>
                  </span>
                )
                : null}
              {accountLabel
                ? (
                  <span
                    className="cxr-quota-account-tag"
                    data-runtime-account-tag={key}
                    title={accountLabel}
                  >
                    {accountLabel}
                  </span>
                )
                : null}
              {deviceBadge}
            </div>
            {(fallbackSubtitle || (quota && (quota.windows.length > 0 || quota.balance)))
              ? (
                <div className="cxms-sub-meta-row">
                  {fallbackSubtitle ? <span>{fallbackSubtitle}</span> : null}
                  {quota && (quota.windows.length > 0 || quota.balance)
                    ? (
                      <QuotaWindowChips
                        windows={quota.windows}
                        balance={quota.balance}
                        ownerBrand={ownerBrand}
                        zh={zh}
                      />
                    )
                    : null}
                </div>
              )
              : null}
          </div>
        </button>

        <div className="cxms-sub-row-actions">
          {canLogin
            ? (
              <div className="cxms-sub-hover-actions">
                <IconButton
                  tag="button"
                  icon="permissions"
                  label={zh ? '登录或管理账号' : 'Sign in or manage account'}
                  data-profile-login={key}
                  onClick={() => onSelectProfile?.(profile, group.profiles)}
                />
              </div>
            )
            : null}
          {onSelectProfile ? <span className="cxms-sub-chevron" aria-hidden="true" /> : null}
        </div>
      </div>
    </article>
  )
}

export function RuntimeSubscriptionsSection({
  locale,
  refreshToken = 0,
  onSelectProfile,
  onProfilesLoaded,
  groups: controlledGroups,
  loading: controlledLoading,
  isPlaceholder: controlledPlaceholder,
  error: controlledError,
  onRetry,
  placement = 'all',
  ariaLabel,
}: {
  readonly locale: string
  readonly refreshToken?: number
  readonly onSelectProfile?: (profile: RuntimeProfileSummary, groupedProfiles: readonly RuntimeProfileSummary[]) => void
  readonly onProfilesLoaded?: (profiles: readonly RuntimeProfileSummary[]) => void
  readonly groups?: readonly AggregatedRuntimeGroup[]
  readonly loading?: boolean
  readonly isPlaceholder?: boolean
  readonly error?: string | undefined
  readonly onRetry?: (() => void) | undefined
  readonly placement?: 'all' | 'active' | 'unauthenticated'
  readonly ariaLabel?: string | undefined
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const sectionRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(sectionRef.current?.ownerDocument.defaultView)
  const canManage = policy.can('host.models.manage')

  const win = (sectionRef.current?.ownerDocument.defaultView
    ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
  const isGuestReadOnly = win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'

  const controlled = controlledGroups !== undefined
  const hookState = useRuntimeProfiles({
    view: controlled ? null : win,
    refreshToken: controlled ? 0 : refreshToken,
    onProfilesLoaded: controlled ? undefined : onProfilesLoaded,
    zh,
  })

  const aggregated = useMemo(
    () => controlledGroups ?? aggregateRuntimeProfiles(hookState.displayProfiles),
    [controlledGroups, hookState.displayProfiles],
  )
  const loading = controlled ? (controlledLoading ?? false) : hookState.loading
  const isPlaceholder = controlled ? (controlledPlaceholder ?? false) : hookState.isPlaceholder
  const error = controlled ? controlledError : hookState.error
  const handleRetry = controlled ? onRetry : () => void hookState.reload(true)

  if (isGuestReadOnly) return null
  if (aggregated.length === 0 && !error) return null

  return (
    <section
      ref={sectionRef}
      className="cxms-subscriptions"
      aria-label={ariaLabel ?? (zh ? '运行时订阅与多账号' : 'Runtime subscriptions & accounts')}
      data-runtime-subscriptions-section="true"
      data-runtime-section-placement={placement}
      aria-busy={loading || undefined}
    >
      {error
        ? (
          <div className="cxms-subscriptions-actions">
            <p className="cxms-profile-error" role="alert">{error}</p>
            {handleRetry
              ? (
                <Button tag="button" size="small" variant="text" onClick={handleRetry}>
                  {zh ? '重试' : 'Retry'}
                </Button>
              )
              : null}
          </div>
        )
        : null}

      {aggregated.length > 0
        ? (
          <div className="cxms-subscriptions-list">
            {aggregated.map(group => (
              <RuntimeSubscriptionRow
                key={group.key}
                group={group}
                isPlaceholder={isPlaceholder}
                canManage={canManage}
                zh={zh}
                onSelectProfile={onSelectProfile}
              />
            ))}
          </div>
        )
        : null}
    </section>
  )
}
