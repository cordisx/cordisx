import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Textarea } from 'tdesign-react/es/textarea/index.js'
import { BrandMark } from '../host-ui/BrandMark.js'
import { HostIcon } from '../host-ui/HostIcon.js'
import { LoadingState } from '../host-ui/BrandLoader.js'
import { productLocale } from '../ui-copy.js'

export interface AccessRequestIdentitySummary {
  readonly providerId: string
  readonly providerLabel: string
  readonly providerLabelEn?: string
  readonly subject: string
  readonly displayName?: string
}

export interface AccessRequestRoleOption {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly description?: string
}

export interface AccessRequestPayload {
  readonly authenticated: true
  readonly accountId: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly role: string
  readonly status: 'active' | 'pending' | 'rejected' | 'disabled'
  readonly accessRequest?: {
    readonly note?: string
    readonly requestedRoleId?: string
    readonly requestedAt: string
    readonly reviewedAt?: string
    readonly reviewedBy?: string
    readonly rejectionReason?: string
  }
  readonly identities: readonly AccessRequestIdentitySummary[]
  readonly branding: {
    readonly appName: string
    readonly iconUrl: string
  }
  readonly onboardingPolicy: {
    readonly mode: 'approval' | 'auto-approve' | 'invite-only'
    readonly defaultRoleId: string
    readonly requireApplicationNote: boolean
  }
  readonly availableRoles: readonly AccessRequestRoleOption[]
  readonly activated?: boolean
  readonly redirectUrl?: string
}

export interface AccessRequestPageProps {
  readonly locale?: string
  /** Polling interval in ms while waiting for admin approval. Set to 0 to disable auto-polling in tests. */
  readonly pollIntervalMs?: number
  readonly onNavigate?: (url: string) => void
  readonly fetchImpl?: typeof fetch
}

function formatDateTime(iso: string | undefined, zh: boolean): string {
  if (!iso) return '—'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  try {
    return new Date(ts).toLocaleString(zh ? 'zh-CN' : 'en-US', { hour12: false })
  } catch {
    return iso
  }
}

function initialsFor(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '?'
  return trimmed.slice(0, 1).toUpperCase()
}

export function AccessRequestPage({
  locale = 'zh-CN',
  pollIntervalMs = 10_000,
  onNavigate,
  fetchImpl = window.fetch.bind(window),
}: AccessRequestPageProps) {
  const zh = productLocale(locale) === 'zh-CN'
  const [data, setData] = useState<AccessRequestPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [checking, setChecking] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState('')
  const [requestedRoleId, setRequestedRoleId] = useState<string>('')
  const [iconLoadFailed, setIconLoadFailed] = useState(false)

  const navigateTo = useCallback((target: string) => {
    if (onNavigate) {
      onNavigate(target)
      return
    }
    try {
      window.location.replace(target)
    } catch {
      // Synthetic test environments may restrict location updates.
    }
  }, [onNavigate])

  const loadStatus = useCallback(async (opts: { readonly silent?: boolean; readonly syncForm?: boolean } = {}) => {
    if (!opts.silent) setChecking(true)
    try {
      const response = await fetchImpl('/api/auth/access-request', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (response.status === 401) {
        navigateTo('/login')
        return
      }
      if (!response.ok) {
        if (!opts.silent) setError(zh ? '无法读取申请状态，请稍后重试。' : 'Failed to load access request status.')
        return
      }
      const payload = await response.json() as AccessRequestPayload
      setData(payload)
      setError(null)
      if (opts.syncForm) {
        setNote(payload.accessRequest?.note ?? '')
        setRequestedRoleId(
          payload.accessRequest?.requestedRoleId
            ?? payload.onboardingPolicy.defaultRoleId
            ?? payload.availableRoles[0]?.id
            ?? '',
        )
      }
      if (payload.status === 'active') {
        navigateTo(payload.redirectUrl ?? '/')
      }
    } catch {
      if (!opts.silent) setError(zh ? '网络异常，无法连接服务。' : 'Network error while checking status.')
    } finally {
      setLoading(false)
      if (!opts.silent) setChecking(false)
    }
  }, [fetchImpl, navigateTo, zh])

  useEffect(() => {
    void loadStatus({ silent: true, syncForm: true })
  }, [loadStatus])

  const isWaitingForApproval = data?.status === 'pending' && data.accessRequest !== undefined && !editing

  useEffect(() => {
    if (!isWaitingForApproval || pollIntervalMs <= 0) return
    const timer = window.setInterval(() => {
      void loadStatus({ silent: true })
    }, pollIntervalMs)
    return () => window.clearInterval(timer)
  }, [isWaitingForApproval, loadStatus, pollIntervalMs])

  const roleOptions = useMemo(() => {
    if (!data) return []
    return data.availableRoles.map(role => ({
      value: role.id,
      label: zh ? role.label : (role.labelEn ?? role.label),
    }))
  }, [data, zh])

  const requestedRoleName = useMemo(() => {
    const id = data?.accessRequest?.requestedRoleId
    if (!id || !data) return undefined
    const matched = data.availableRoles.find(role => role.id === id)
    return matched ? (zh ? matched.label : (matched.labelEn ?? matched.label)) : id
  }, [data, zh])

  const handleSubmit = async () => {
    if (!data) return
    const trimmed = note.trim()
    if (data.onboardingPolicy.requireApplicationNote && trimmed.length === 0) {
      setError(zh ? '请填写申请说明后再提交。' : 'Please enter an application note before submitting.')
      return
    }
    setSubmitting(true)
    setError(null)
    setStatusMessage(null)
    try {
      const response = await fetchImpl('/api/auth/access-request', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          note: trimmed,
          ...(requestedRoleId ? { requestedRoleId } : {}),
        }),
      })
      const payload = await response.json().catch(() => ({})) as {
        readonly error?: string
        readonly message?: string
        readonly status?: AccessRequestPayload['status']
        readonly accessRequest?: AccessRequestPayload['accessRequest']
      }
      if (response.status === 401) {
        navigateTo('/login')
        return
      }
      if (!response.ok) {
        setError(
          payload.message
            ?? (payload.error === 'NOTE_REQUIRED'
              ? (zh ? '请填写申请说明后再提交。' : 'Please provide an application note.')
              : (zh ? '提交申请失败，请稍后重试。' : 'Failed to submit access request.')),
        )
        return
      }
      setData(prev =>
        prev
          ? {
            ...prev,
            status: payload.status ?? 'pending',
            ...(payload.accessRequest ? { accessRequest: payload.accessRequest } : {}),
          }
          : prev
      )
      setEditing(false)
      setStatusMessage(zh ? '申请已提交，等待管理员审批。' : 'Application submitted and awaiting review.')
    } catch {
      setError(zh ? '网络异常，提交失败。' : 'Network error while submitting request.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleLogout = async () => {
    setLoggingOut(true)
    try {
      const response = await fetchImpl('/api/auth/access-request/logout', {
        method: 'POST',
        credentials: 'same-origin',
      })
      const payload = await response.json().catch(() => ({})) as { readonly redirectTo?: string }
      navigateTo(payload.redirectTo ?? '/login?status=logged-out')
    } catch {
      navigateTo('/login')
    } finally {
      setLoggingOut(false)
    }
  }

  const primaryIdentity = data?.identities[0]
  const identitySubtitle = primaryIdentity
    ? `${
      zh ? primaryIdentity.providerLabel : (primaryIdentity.providerLabelEn ?? primaryIdentity.providerLabel)
    } · ${primaryIdentity.subject}`
    : data?.accountId ?? ''

  const showForm = data !== null
    && ((data.status === 'pending' && (data.accessRequest === undefined || editing))
      || (data.status === 'rejected' && editing))

  const showCustomIcon = data !== null
    && Boolean(data.branding.iconUrl)
    && data.branding.iconUrl !== '/pwa-icon-192.png'
    && !iconLoadFailed

  return (
    <div className="cxar-shell" data-cordisx-access-request-page="true" data-account-status={data?.status ?? 'loading'}>
      <main className="cxar-card">
        <header className="cxar-brand-row">
          <div className="cxar-brand">
            {showCustomIcon
              ? (
                <img
                  className="cxar-brand-icon"
                  src={data.branding.iconUrl}
                  alt={data.branding.appName}
                  onError={() => setIconLoadFailed(true)}
                />
              )
              : (
                <span className="cxar-brand-mark" aria-hidden="true">
                  <BrandMark className="cxar-brand-svg" />
                </span>
              )}
            <div className="cxar-brand-copy">
              <h1 className="cxar-brand-title">{data?.branding.appName ?? 'CordisX'}</h1>
              <p className="cxar-brand-subtitle">
                {zh ? '工作台访问申请' : 'Workspace access request'}
              </p>
            </div>
          </div>
          {data && (
            <Button
              size="small"
              variant="outline"
              theme="default"
              loading={loggingOut}
              onClick={() => void handleLogout()}
              data-access-request-logout="true"
            >
              {zh ? '退出登录' : 'Sign out'}
            </Button>
          )}
        </header>

        {loading
          ? (
            <div className="cxar-loading">
              <LoadingState variant="panel" label={zh ? '正在加载账号状态…' : 'Loading account status…'} />
            </div>
          )
          : data === null
          ? (
            <div className="cxar-alert" data-tone="danger" role="alert">
              {error ?? (zh ? '当前登录状态已失效，请重新登录。' : 'Your session has expired. Please sign in again.')}
            </div>
          )
          : (
            <>
              <section className="cxar-user-badge" data-access-request-user="true">
                {data.avatarUrl
                  ? <img className="cxar-user-avatar" src={data.avatarUrl} alt={data.displayName} />
                  : (
                    <span className="cxar-user-avatar cxar-user-avatar--fallback" aria-hidden="true">
                      {initialsFor(data.displayName)}
                    </span>
                  )}
                <div className="cxar-user-meta">
                  <span className="cxar-user-name">{data.displayName}</span>
                  <span className="cxar-user-identity">{identitySubtitle}</span>
                </div>
                <span
                  className="cxacc-pill"
                  data-tone={data.status === 'active'
                    ? 'success'
                    : data.status === 'pending'
                    ? 'warning'
                    : 'danger'}
                  data-access-request-status-pill={data.status}
                >
                  {data.status === 'active'
                    ? (zh ? '已通过' : 'Active')
                    : data.status === 'pending'
                    ? (zh ? '待审批' : 'Pending')
                    : data.status === 'rejected'
                    ? (zh ? '未通过' : 'Rejected')
                    : (zh ? '已停用' : 'Disabled')}
                </span>
              </section>

              {error && (
                <div className="cxar-alert" data-tone="danger" role="alert" data-access-request-error="true">
                  {error}
                </div>
              )}

              {statusMessage && !error && (
                <div className="cxar-alert" data-tone="info" role="status" data-access-request-feedback="true">
                  {statusMessage}
                </div>
              )}

              {data.status === 'active' && (
                <div className="cxar-status-panel" data-tone="success" data-access-request-state="active">
                  <div className="cxar-status-head">
                    <HostIcon token="host:shield-check" surfaceToken="host:shield-check" size={16} />
                    <span>{zh ? '审批已通过，正在进入工作台…' : 'Access approved. Opening workspace…'}</span>
                  </div>
                  <div className="cxar-actions">
                    <Button
                      theme="primary"
                      onClick={() =>
                        navigateTo(data.redirectUrl ?? '/')}
                    >
                      {zh ? '立即进入工作台' : 'Open workspace'}
                    </Button>
                  </div>
                </div>
              )}

              {data.status === 'disabled' && (
                <div className="cxar-status-panel" data-tone="danger" data-access-request-state="disabled">
                  <div className="cxar-status-head">
                    <HostIcon token="host:shield-check" surfaceToken="host:shield-check" size={16} />
                    <span>{zh ? '当前账号已被停用' : 'This account is disabled'}</span>
                  </div>
                  <p className="cxar-body-copy">
                    {zh
                      ? '管理员已停用此账号的访问权限。如需恢复使用，请联系工作台管理员。'
                      : 'An administrator has disabled access for this account. Contact your administrator to restore access.'}
                  </p>
                </div>
              )}

              {data.status === 'rejected' && !editing && (
                <div className="cxar-status-panel" data-tone="danger" data-access-request-state="rejected">
                  <div className="cxar-status-head">
                    <HostIcon token="host:close" surfaceToken="host:close" size={16} />
                    <span>{zh ? '使用申请未通过' : 'Access request not approved'}</span>
                  </div>
                  {data.accessRequest?.rejectionReason
                    ? (
                      <div className="cxar-detail-box" data-access-request-rejection-reason="true">
                        <span className="cxar-detail-label">{zh ? '管理员说明' : 'Reviewer note'}</span>
                        <p className="cxar-detail-text">{data.accessRequest.rejectionReason}</p>
                      </div>
                    )
                    : (
                      <p className="cxar-body-copy">
                        {zh
                          ? '管理员未批准此前的访问申请。您可以补充说明后重新提交申请。'
                          : 'Your previous request was not approved. You can update your note and apply again.'}
                      </p>
                    )}
                  {data.accessRequest?.reviewedAt && (
                    <p className="cxar-timestamp">
                      {zh
                        ? `审批时间：${formatDateTime(data.accessRequest.reviewedAt, zh)}`
                        : `Reviewed: ${formatDateTime(data.accessRequest.reviewedAt, zh)}`}
                    </p>
                  )}
                  <div className="cxar-actions">
                    <Button
                      theme="primary"
                      onClick={() => {
                        setNote(data.accessRequest?.note ?? '')
                        setRequestedRoleId(
                          data.accessRequest?.requestedRoleId ?? data.onboardingPolicy.defaultRoleId ?? 'member',
                        )
                        setEditing(true)
                        setError(null)
                        setStatusMessage(null)
                      }}
                      data-access-request-reapply="true"
                    >
                      {zh ? '重新申请' : 'Apply again'}
                    </Button>
                  </div>
                </div>
              )}

              {isWaitingForApproval && data.accessRequest && (
                <div className="cxar-status-panel" data-tone="warning" data-access-request-state="pending-submitted">
                  <div className="cxar-status-head">
                    <HostIcon token="host:shield-check" surfaceToken="host:shield-check" size={16} />
                    <span>{zh ? '已提交申请，等待管理员审批' : 'Request submitted, awaiting admin approval'}</span>
                  </div>
                  <div className="cxar-detail-box">
                    <div className="cxar-detail-meta-row">
                      <span>{zh ? '提交时间' : 'Submitted'}</span>
                      <span>{formatDateTime(data.accessRequest.requestedAt, zh)}</span>
                    </div>
                    {requestedRoleName && (
                      <div className="cxar-detail-meta-row">
                        <span>{zh ? '期望角色组' : 'Requested role'}</span>
                        <span>{requestedRoleName}</span>
                      </div>
                    )}
                    {data.accessRequest.note && (
                      <div className="cxar-detail-note" data-access-request-submitted-note="true">
                        <span className="cxar-detail-label">{zh ? '申请说明' : 'Application note'}</span>
                        <p className="cxar-detail-text">{data.accessRequest.note}</p>
                      </div>
                    )}
                  </div>
                  <p className="cxar-hint">
                    {zh
                      ? '页面每 10 秒自动检查审批进度；管理员通过后将自动进入工作台。'
                      : 'Approval status refreshes automatically every 10 seconds and enters the workspace once approved.'}
                  </p>
                  <div className="cxar-actions">
                    <Button
                      variant="outline"
                      theme="default"
                      onClick={() => {
                        setNote(data.accessRequest?.note ?? '')
                        setRequestedRoleId(
                          data.accessRequest?.requestedRoleId ?? data.onboardingPolicy.defaultRoleId ?? 'member',
                        )
                        setEditing(true)
                        setError(null)
                      }}
                      data-access-request-edit="true"
                    >
                      {zh ? '修改说明' : 'Edit note'}
                    </Button>
                    <Button
                      theme="primary"
                      loading={checking}
                      onClick={() =>
                        void loadStatus({ silent: false })}
                      data-access-request-refresh="true"
                    >
                      {zh ? '刷新审批状态' : 'Refresh status'}
                    </Button>
                  </div>
                </div>
              )}

              {showForm && (
                <form
                  className="cxar-form"
                  data-access-request-form="true"
                  onSubmit={event => {
                    event.preventDefault()
                    void handleSubmit()
                  }}
                >
                  <p className="cxar-body-copy">
                    {data.status === 'rejected'
                      ? (zh
                        ? '请补充说明您的使用场景或团队信息，重新向管理员发起访问申请。'
                        : 'Update your usage context and submit a new request for administrator approval.')
                      : (zh
                        ? '您的账号已完成身份验证。请提交使用申请，管理员审批通过后即可进入工作台。'
                        : 'Your identity is verified. Submit an access request so an administrator can approve your account.')}
                  </p>

                  {roleOptions.length > 1 && (
                    <div className="cxar-field">
                      <span className="cxar-field-label">
                        {zh ? '期望角色组' : 'Requested role'}
                      </span>
                      <Select
                        value={requestedRoleId}
                        options={roleOptions}
                        placeholder={zh ? '选择期望角色组' : 'Select a role'}
                        onChange={value => setRequestedRoleId(typeof value === 'string' ? value : '')}
                        data-access-request-role-select="true"
                      />
                    </div>
                  )}

                  <div className="cxar-field">
                    <label className="cxar-field-label" htmlFor="cxar-note-textarea">
                      {zh ? '申请说明 / 使用场景' : 'Application note / use case'}
                      {data.onboardingPolicy.requireApplicationNote
                        ? <span className="cxar-required-mark" aria-hidden="true">*</span>
                        : <span className="cxar-optional-mark">{zh ? '（选填）' : ' (Optional)'}</span>}
                    </label>
                    <Textarea
                      id="cxar-note-textarea"
                      value={note}
                      maxlength={500}
                      autosize={{ minRows: 3, maxRows: 6 }}
                      placeholder={zh
                        ? '例如：所在团队、需要使用的插件或协作项目说明…'
                        : 'e.g. your team, projects, or tools you plan to use…'}
                      onChange={value =>
                        setNote(String(value ?? ''))}
                      data-access-request-note="true"
                    />
                  </div>

                  <div className="cxar-actions">
                    {(editing && (data.accessRequest !== undefined || data.status === 'rejected')) && (
                      <Button
                        variant="outline"
                        theme="default"
                        onClick={() => {
                          setEditing(false)
                          setError(null)
                        }}
                      >
                        {zh ? '取消' : 'Cancel'}
                      </Button>
                    )}
                    <Button
                      theme="primary"
                      type="submit"
                      loading={submitting}
                      data-access-request-submit="true"
                    >
                      {data.status === 'rejected'
                        ? (zh ? '重新提交申请' : 'Resubmit request')
                        : data.accessRequest
                        ? (zh ? '保存申请说明' : 'Save request note')
                        : (zh ? '提交使用申请' : 'Submit access request')}
                    </Button>
                  </div>
                </form>
              )}
            </>
          )}
      </main>
    </div>
  )
}
