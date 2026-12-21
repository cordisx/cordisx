import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { CordisXSessionPrincipalV1 } from '../../../../cli/manager-auth-principal.js'
import type { RuntimeProfileLoginJob, RuntimeProfileSummary } from '../../../../quota/types.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import {
  clampBarWidth,
  formatQuotaBalance,
  formatQuotaResetCompact,
  quotaErrorNote,
  quotaRuntimeBrand,
  quotaRuntimeLabel,
  quotaStatusLabel,
  quotaStatusTone,
  quotaWindowTone,
} from '../../components/quota-format.js'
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
  readonly onSelectProfile?: (profile: RuntimeProfileSummary) => void
  readonly onProfilesLoaded?: (profiles: readonly RuntimeProfileSummary[]) => void
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const sectionRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(sectionRef.current?.ownerDocument.defaultView)
  const canManage = policy.can('host.models.manage')

  const [profiles, setProfiles] = useState<readonly RuntimeProfileSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busyKey, setBusyKey] = useState<string | undefined>(undefined)
  const [loginJobs, setLoginJobs] = useState<Readonly<Record<string, RuntimeProfileLoginJob>>>({})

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

  // SWR: fetch on mount and when refreshToken bumps (e.g. after registering a profile).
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

  // Poll active login jobs until completion/failure/timeout.
  useEffect(() => {
    const active = Object.values(loginJobs).filter(
      job => job.state === 'starting' || job.state === 'awaiting-user',
    )
    if (active.length === 0) return
    const timer = setInterval(() => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      for (const job of active) {
        void (async () => {
          try {
            const res = await fetchFn(
              `/api/runtime-profiles/${encodeURIComponent(job.runtime)}/${encodeURIComponent(job.profileId)}/login`,
              { credentials: 'same-origin' },
            )
            if (!res.ok) return
            const payload = await res.json() as { readonly job?: RuntimeProfileLoginJob }
            if (!payload.job) return
            const nextJob = payload.job
            setLoginJobs(current => ({ ...current, [`${nextJob.runtime}:${nextJob.profileId}`]: nextJob }))
            if (nextJob.state === 'succeeded') {
              void loadProfiles(true)
            }
          } catch {
            // Keep polling until next interval.
          }
        })()
      }
    }, 2_000)
    return () => clearInterval(timer)
  }, [loginJobs, loadProfiles])

  if (isGuestReadOnly) return null

  const handleSetDefault = async (profile: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = profileKey(profile)
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(profile.runtime)}/${encodeURIComponent(profile.id)}/default`,
        { method: 'POST', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `切换默认账号失败 (HTTP ${res.status})` : `Failed to set default (HTTP ${res.status})`)
        return
      }
      await loadProfiles(false)
    } finally {
      setBusyKey(undefined)
    }
  }

  const handleDelete = async (profile: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = profileKey(profile)
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(profile.runtime)}/${encodeURIComponent(profile.id)}`,
        { method: 'DELETE', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `删除账号失败 (HTTP ${res.status})` : `Failed to delete profile (HTTP ${res.status})`)
        return
      }
      await loadProfiles(false)
    } finally {
      setBusyKey(undefined)
    }
  }

  const handleStartLogin = async (profile: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = profileKey(profile)
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(profile.runtime)}/${encodeURIComponent(profile.id)}/login`,
        { method: 'POST', credentials: 'same-origin' },
      )
      const payload = await res.json().catch(() => ({})) as {
        readonly job?: RuntimeProfileLoginJob
        readonly message?: string
        readonly error?: string
      }
      if (!res.ok) {
        setError(payload.message ?? payload.error ?? `HTTP ${res.status}`)
        return
      }
      if (payload.job) {
        setLoginJobs(current => ({ ...current, [key]: payload.job! }))
      }
    } finally {
      setBusyKey(undefined)
    }
  }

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

      {profiles.length === 0 && loading
        ? <p className="cxr-quota-note">{zh ? '正在读取订阅与账号...' : 'Loading subscriptions...'}</p>
        : (
          <div className="cxms-subscriptions-list">
            {profiles.map(profile => {
              const key = profileKey(profile)
              const quota = profile.quota
              const note = quota ? quotaErrorNote(quota, zh) : undefined
              const job = loginJobs[key]
              const isBusy = busyKey === key
              const canDelete = canManage && profile.runtime === 'codex' && profile.id !== 'default'
                && !profile.isDefault
              const canSetDefault = canManage && profile.runtime === 'codex' && !profile.isDefault
              const canLogin = canManage && profile.runtime === 'codex'
              const modeLabel = profile.dataMode === 'host-isolated'
                ? (zh ? '独立' : 'isolated')
                : (zh ? '共享' : 'shared')
              return (
                <article
                  key={key}
                  className="cxms-sub-row"
                  data-runtime-profile-card={key}
                >
                  <div className="cxms-sub-row-main">
                    <button
                      type="button"
                      className="cxms-sub-row-body"
                      data-runtime-profile-open={key}
                      onClick={() => onSelectProfile?.(profile)}
                    >
                      <span className="cxms-sub-icon-box" aria-hidden="true">
                        <ModelBrandIcon brand={quotaRuntimeBrand(profile.runtime)} kind="provider" />
                      </span>
                      <div className="cxms-sub-info">
                        <div className="cxms-sub-title-row">
                          <span className="cxms-sub-name">
                            {quotaRuntimeLabel(profile.runtime)} · {profile.displayName}
                          </span>
                          {profile.isDefault
                            ? <span className="cxr-quota-badge">{zh ? '默认' : 'Default'}</span>
                            : null}
                          {profile.planLabel ? <span className="cxr-quota-plan-pill">{profile.planLabel}</span> : null}
                          {profile.runtime === 'codex'
                            ? <span className="cxr-quota-badge">{modeLabel}</span>
                            : null}
                          {quota
                            ? (
                              <span className="cxr-quota-status-chip" data-tone={quotaStatusTone(quota.status)}>
                                <span className="cxr-quota-status-dot" aria-hidden="true" />
                                {quotaStatusLabel(quota.status, zh)}
                              </span>
                            )
                            : null}
                        </div>
                        <div className="cxms-sub-meta-row">
                          <span>
                            {profile.accountLabel ?? (profile.id === 'default' ? 'default' : profile.id)}
                          </span>
                          {quota?.balance
                            ? (
                              <span className="cxr-quota-window-val">
                                {quota.balance.label ? `${quota.balance.label} ` : ''}
                                {formatQuotaBalance(quota.balance)}
                              </span>
                            )
                            : null}
                          {quota && quota.windows.length > 0
                            ? (
                              <span className="cxms-sub-quota-strip">
                                {quota.windows.map(win => {
                                  const resetCompact = formatQuotaResetCompact(win.resetAt, zh)
                                  return (
                                    <span key={win.id} className="cxms-sub-mini-window">
                                      <span>{win.label}</span>
                                      <span
                                        className="cxms-sub-mini-bar"
                                        role="progressbar"
                                        aria-label={`${profile.displayName} ${win.label}`}
                                        aria-valuemin={0}
                                        aria-valuemax={100}
                                        aria-valuenow={Math.round(clampBarWidth(win.usedPercent))}
                                      >
                                        <span
                                          className="cxr-quota-bar-fill"
                                          data-tone={quotaWindowTone(win.usedPercent)}
                                          style={{ width: `${clampBarWidth(win.usedPercent)}%` }}
                                        />
                                      </span>
                                      <span className="cxr-quota-window-val">{Math.round(win.usedPercent)}%</span>
                                      {resetCompact ? <span>· {resetCompact}</span> : null}
                                    </span>
                                  )
                                })}
                              </span>
                            )
                            : note
                            ? <span>{note}</span>
                            : null}
                        </div>
                      </div>
                    </button>

                    <div className="cxms-sub-row-actions">
                      {canSetDefault
                        ? (
                          <Button
                            tag="button"
                            size="small"
                            variant="outline"
                            disabled={isBusy}
                            data-profile-set-default={key}
                            onClick={() => void handleSetDefault(profile)}
                          >
                            {zh ? '设为默认' : 'Set default'}
                          </Button>
                        )
                        : null}
                      {canLogin
                        ? (
                          <Button
                            tag="button"
                            size="small"
                            variant="outline"
                            disabled={isBusy || job?.state === 'starting' || job?.state === 'awaiting-user'}
                            data-profile-login={key}
                            onClick={() => void handleStartLogin(profile)}
                          >
                            {zh ? '登录账号' : 'Sign in'}
                          </Button>
                        )
                        : null}
                      {canDelete
                        ? (
                          <IconButton
                            tag="button"
                            icon="delete"
                            theme="danger"
                            label={zh ? `删除 ${profile.displayName}` : `Delete ${profile.displayName}`}
                            disabled={isBusy}
                            data-profile-delete={key}
                            onClick={() => void handleDelete(profile)}
                          />
                        )
                        : null}
                      {onSelectProfile ? <span className="cxms-sub-chevron" aria-hidden="true" /> : null}
                    </div>
                  </div>

                  {job && job.state !== 'idle'
                    ? (
                      <div className="cxms-profile-login-box" data-profile-login-state={job.state}>
                        <span>
                          {job.state === 'starting'
                            ? (zh ? '正在启动登录流程...' : 'Starting login flow...')
                            : job.state === 'awaiting-user'
                            ? (zh ? '请在浏览器完成授权：' : 'Complete authorization in browser:')
                            : job.state === 'succeeded'
                            ? (zh ? '登录成功' : 'Signed in successfully')
                            : (job.message ?? (zh ? '登录失败' : 'Login failed'))}
                        </span>
                        {job.verificationUrl
                          ? (
                            <a
                              className="cxr-quota-console-link"
                              href={job.verificationUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              <span>{job.verificationUrl}</span>
                              <HostIcon token="external-link" size={11} />
                            </a>
                          )
                          : null}
                        {job.userCode
                          ? <span className="cxms-profile-login-code">{job.userCode}</span>
                          : null}
                      </div>
                    )
                    : null}
                </article>
              )
            })}
          </div>
        )}
    </section>
  )
}
