import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import type { CordisXSessionPrincipalV1 } from '../../../../cli/manager-auth-principal.js'
import type { RuntimeProfileDataMode, RuntimeProfileLoginJob, RuntimeProfileSummary } from '../../../../quota/types.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import {
  clampBarWidth,
  formatQuotaBalance,
  formatQuotaReset,
  quotaErrorNote,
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

export function RuntimeSubscriptionsSection({ locale }: { readonly locale: string }) {
  const zh = locale.toLowerCase().startsWith('zh')
  const sectionRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(sectionRef.current?.ownerDocument.defaultView)
  const canManage = policy.can('host.models.manage')

  const [profiles, setProfiles] = useState<readonly RuntimeProfileSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [showCreate, setShowCreate] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [profileId, setProfileId] = useState('')
  const [dataMode, setDataMode] = useState<RuntimeProfileDataMode>('host-isolated')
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
      }
    } catch {
      setError(zh ? '运行时账号接口暂不可用' : 'Runtime profiles endpoint unavailable')
    } finally {
      setLoading(false)
    }
  }, [isGuestReadOnly, zh])

  useEffect(() => {
    if (isGuestReadOnly) return
    void loadProfiles(false)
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

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault()
    const fetchFn = getFetch()
    if (!fetchFn) return
    const trimmedName = displayName.trim()
    const trimmedId = profileId.trim().toLowerCase()
    if (!trimmedName || !trimmedId) {
      setError(zh ? '请填写显示名称和 Profile ID' : 'Display name and profile ID are required')
      return
    }
    setBusyKey('create')
    setError(undefined)
    try {
      const res = await fetchFn('/api/runtime-profiles', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runtime: 'codex',
          id: trimmedId,
          displayName: trimmedName,
          dataMode,
        }),
      })
      const payload = await res.json().catch(() => ({})) as { readonly error?: string; readonly message?: string }
      if (!res.ok) {
        setError(payload.message ?? payload.error ?? `HTTP ${res.status}`)
        return
      }
      setDisplayName('')
      setProfileId('')
      setDataMode('host-isolated')
      setShowCreate(false)
      await loadProfiles(true)
    } finally {
      setBusyKey(undefined)
    }
  }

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
      <div className="cxms-subscriptions-header">
        <h3 className="cxms-subscriptions-title">
          {zh ? '运行时订阅与多账号' : 'Runtime subscriptions & accounts'}
        </h3>
        <div className="cxms-subscriptions-actions">
          <IconButton
            tag="button"
            icon="reload-plugin"
            label={zh ? '刷新订阅额度' : 'Refresh subscription quotas'}
            loading={loading}
            onClick={() => void loadProfiles(true)}
          />
          {canManage
            ? (
              <Button
                tag="button"
                size="small"
                variant="outline"
                data-register-profile-toggle="true"
                onClick={() => setShowCreate(open => !open)}
              >
                {showCreate
                  ? (zh ? '取消' : 'Cancel')
                  : (zh ? '注册新账号 Profile' : 'Register new profile')}
              </Button>
            )
            : null}
        </div>
      </div>

      {error ? <p className="cxms-profile-error" role="alert">{error}</p> : null}

      {showCreate && canManage
        ? (
          <form className="cxms-profile-form" data-register-profile-form="true" onSubmit={e => void handleCreate(e)}>
            <label className="cxms-profile-field">
              <span>{zh ? '显示名称' : 'Display name'}</span>
              <Input
                value={displayName}
                placeholder={zh ? '例如：工作账号' : 'e.g. Work account'}
                data-profile-display-name="true"
                onChange={value => setDisplayName(String(value))}
              />
            </label>
            <label className="cxms-profile-field">
              <span>{zh ? 'Profile ID (slug)' : 'Profile ID (slug)'}</span>
              <Input
                value={profileId}
                placeholder="work"
                data-profile-id-input="true"
                onChange={value => setProfileId(String(value))}
              />
            </label>
            <label className="cxms-profile-field">
              <span>{zh ? '数据模式' : 'Data mode'}</span>
              <Select
                value={dataMode}
                options={[
                  { label: zh ? '隔离账号 (host-isolated)' : 'Isolated (host-isolated)', value: 'host-isolated' },
                  { label: zh ? '共享本机 (shared)' : 'Shared (shared)', value: 'shared' },
                ]}
                onChange={value => setDataMode(value === 'shared' ? 'shared' : 'host-isolated')}
              />
            </label>
            <div className="cxms-profile-form-actions">
              <Button
                tag="button"
                type="submit"
                size="small"
                theme="primary"
                loading={busyKey === 'create'}
                data-profile-create-submit="true"
              >
                {zh ? '注册' : 'Register'}
              </Button>
            </div>
          </form>
        )
        : null}

      {profiles.length === 0 && loading
        ? <p className="cxr-quota-note">{zh ? '正在读取订阅与账号...' : 'Loading subscriptions...'}</p>
        : (
          <div className="cxms-subscriptions-grid">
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
              return (
                <article
                  key={key}
                  className="cxms-profile-card"
                  data-runtime-profile-card={key}
                >
                  <div className="cxms-profile-header">
                    <div className="cxms-profile-identity">
                      <span className="cxms-profile-name">
                        {quotaRuntimeLabel(profile.runtime)} · {profile.displayName}
                      </span>
                      <span className="cxms-profile-sub">
                        {profile.accountLabel ?? (profile.id === 'default' ? 'default' : profile.id)}
                      </span>
                    </div>
                    {quota
                      ? (
                        <span className="cxr-quota-badge" data-tone={quotaStatusTone(quota.status)}>
                          {quotaStatusLabel(quota.status, zh)}
                        </span>
                      )
                      : null}
                  </div>
                  <div className="cxms-profile-badges">
                    {profile.isDefault
                      ? <span className="cxr-quota-badge">{zh ? '默认' : 'Default'}</span>
                      : null}
                    {profile.planLabel ? <span className="cxr-quota-badge">{profile.planLabel}</span> : null}
                    {profile.runtime === 'codex'
                      ? <span className="cxr-quota-badge">{profile.dataMode}</span>
                      : null}
                  </div>
                  {quota?.balance
                    ? (
                      <div className="cxr-quota-balance-row">
                        <span className="cxr-quota-note">{quota.balance.label ?? (zh ? '余额' : 'Balance')}</span>
                        <span className="cxr-quota-balance-amount">{formatQuotaBalance(quota.balance)}</span>
                      </div>
                    )
                    : null}
                  {quota?.windows.map(win => {
                    const resetLabel = formatQuotaReset(win.resetAt, zh)
                    return (
                      <div key={win.id} className="cxr-quota-window">
                        <div className="cxr-quota-window-row">
                          <span>{win.label}{resetLabel ? ` · ${resetLabel}` : ''}</span>
                          <span className="cxr-quota-window-val">{Math.round(win.usedPercent)}%</span>
                        </div>
                        <div
                          className="cxr-quota-bar"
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
                        </div>
                      </div>
                    )
                  })}
                  {note ? <p className="cxr-quota-note">{note}</p> : null}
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
                  <div className="cxms-profile-actions">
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
                    {quota?.dashboardUrl && (quota.status === 'unsupported' || quota.status === 'unauthenticated')
                      ? (
                        <a
                          className="cxr-quota-console-link"
                          href={quota.dashboardUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <span>{zh ? '控制台' : 'Console'}</span>
                          <HostIcon token="external-link" size={11} />
                        </a>
                      )
                      : null}
                  </div>
                </article>
              )
            })}
          </div>
        )}
    </section>
  )
}
