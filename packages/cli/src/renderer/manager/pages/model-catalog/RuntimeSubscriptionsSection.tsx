import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { CordisXSessionPrincipalV1 } from '../../../../cli/manager-auth-principal.js'
import type { RuntimeProfileSummary } from '../../../../quota/types.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import {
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

function profileKey(profile: Pick<RuntimeProfileSummary, 'runtime' | 'id'>): string {
  return `${profile.runtime}:${profile.id}`
}

export function RuntimeSubscriptionsSection({
  locale,
  refreshToken = 0,
  onSelectProfile,
  onProfilesLoaded,
}: {
  readonly locale: string
  readonly refreshToken?: number
  readonly onSelectProfile?: (profile: RuntimeProfileSummary, groupedProfiles: readonly RuntimeProfileSummary[]) => void
  readonly onProfilesLoaded?: (profiles: readonly RuntimeProfileSummary[]) => void
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const sectionRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(sectionRef.current?.ownerDocument.defaultView)
  const canManage = policy.can('host.models.manage')

  const [profiles, setProfiles] = useState<readonly RuntimeProfileSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const win = (sectionRef.current?.ownerDocument.defaultView
    ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
  const isGuestReadOnly = win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'

  const getFetch = () => {
    const view = sectionRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    return view?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
  }

  const loadProfiles = useCallback(async (forceRefresh = false) => {
    const fetchFn = getFetch()
    if (!fetchFn || isGuestReadOnly) return
    setLoading(true)
    setError(undefined)
    try {
      if (forceRefresh) {
        await fetchFn('/api/quotas?refresh=1', { credentials: 'same-origin' }).catch(() => undefined)
      }
      const res = await fetchFn('/api/runtime-profiles', { credentials: 'same-origin' })
      if (!res.ok) {
        setError(
          zh ? `无法读取运行时账号列表 (HTTP ${res.status})` : `Failed to load runtime profiles (HTTP ${res.status})`,
        )
        return
      }
      const data = await res.json() as { readonly profiles?: readonly RuntimeProfileSummary[] }
      if (Array.isArray(data.profiles)) {
        setProfiles(data.profiles)
        onProfilesLoaded?.(data.profiles)
      }
    } catch {
      setError(zh ? '运行时账号接口暂不可用' : 'Runtime profiles endpoint unavailable')
    } finally {
      setLoading(false)
    }
  }, [isGuestReadOnly, onProfilesLoaded, zh])

  // SWR: fetch on mount and when refreshToken bumps (e.g. after registering or mutating a profile).
  useEffect(() => {
    if (isGuestReadOnly) return
    void loadProfiles(refreshToken > 0)
  }, [isGuestReadOnly, loadProfiles, refreshToken])

  // SWR: revalidate automatically on window focus and tab visibility change.
  useEffect(() => {
    if (isGuestReadOnly) return
    const view = sectionRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const doc = sectionRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    if (!view || !doc) return
    const onFocus = () => void loadProfiles(false)
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') void loadProfiles(false)
    }
    view.addEventListener('focus', onFocus)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      view.removeEventListener('focus', onFocus)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isGuestReadOnly, loadProfiles])

  const aggregated = useMemo(() => aggregateRuntimeProfiles(profiles), [profiles])

  if (isGuestReadOnly) return null

  return (
    <section
      ref={sectionRef}
      className="cxms-subscriptions"
      aria-label={zh ? '运行时订阅与多账号' : 'Runtime subscriptions & accounts'}
      data-runtime-subscriptions-section="true"
    >
      {error
        ? (
          <div className="cxms-subscriptions-actions">
            <p className="cxms-profile-error" role="alert">{error}</p>
            <Button tag="button" size="small" variant="text" onClick={() => void loadProfiles(true)}>
              {zh ? '重试' : 'Retry'}
            </Button>
          </div>
        )
        : null}

      {aggregated.length === 0 && loading
        ? <p className="cxr-quota-note">{zh ? '正在读取订阅与账号...' : 'Loading subscriptions...'}</p>
        : (
          <div className="cxms-subscriptions-list">
            {aggregated.map(group => {
              const profile = group.primary
              const key = profileKey(profile)
              const quota = profile.quota
              const effectiveStatus = quota?.status
                ?? (profile.authStatus === 'authenticated' ? 'ok' : 'unauthenticated')
              const tone = quotaStatusTone(effectiveStatus)
              const unauthenticated = effectiveStatus === 'unauthenticated'
              const title = formatRuntimeCardTitle(profile)
              const subtitle = formatQuotaEntrySubtitle(
                {
                  ...(profile.accountLabel ? { accountLabel: profile.accountLabel } : {}),
                  status: effectiveStatus,
                  authStatus: profile.authStatus,
                },
                zh,
              )
              const groupNames = group.profiles.map(p => p.displayName).join(', ')
              const canLogin = canManage && profile.runtime === 'codex'
              return (
                <article
                  key={group.key}
                  className="cxms-sub-row"
                  data-runtime-profile-card={key}
                  data-runtime-group-count={group.profiles.length}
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
                        <ModelBrandIcon brand={quotaRuntimeBrand(profile.runtime)} kind="provider" />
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
                        </div>
                        <div className="cxms-sub-meta-row">
                          {subtitle ? <span>{subtitle}</span> : null}
                          {quota && (quota.windows.length > 0 || quota.balance)
                            ? <QuotaWindowChips windows={quota.windows} balance={quota.balance} zh={zh} />
                            : null}
                        </div>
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
            })}
          </div>
        )}
    </section>
  )
}
