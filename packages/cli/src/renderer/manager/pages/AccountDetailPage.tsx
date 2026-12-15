import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Textarea } from 'tdesign-react/es/textarea/index.js'
import type { AccountRole, ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import {
  type AccountPermissionPolicy,
  BUILTIN_ROLE_DEFINITIONS,
  type DynamicPermissionCatalog,
  evaluateEffectivePermissions,
  HOST_SYSTEM_CAPABILITIES,
  type RbacRoleDefinition,
} from '../../../rbac-policy.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostDialog } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { type ManagerTab, ManagerTabs } from '../components/ManagerTabs.js'
import {
  PermissionPolicySchemaForm,
  type ScopeOverrideState,
  useStandaloneHostThemeRef,
} from '../components/PermissionPolicySchemaForm.js'
import type { ManagerRouter } from '../model/routes.js'

type AccountDetailTab = 'overview' | 'permissions'

function withAccountPolicy(
  account: ManagerAccountRecord,
  nextPolicy: AccountPermissionPolicy | null,
  nextRole?: AccountRole,
): ManagerAccountRecord {
  const { policy: _previous, ...rest } = account
  const base = nextRole === undefined ? rest : { ...rest, role: nextRole }
  return nextPolicy ? { ...base, policy: nextPolicy } : base
}

function accountInitial(displayName: string): string {
  const trimmed = displayName.trim()
  if (!trimmed) return ''
  return [...trimmed][0]!.toUpperCase()
}

function formatIdentityProvider(providerId: string, zh: boolean): string {
  if (providerId === 'feishu') return zh ? '飞书' : 'Feishu'
  if (providerId === 'github') return 'GitHub'
  if (providerId === 'google') return 'Google'
  if (providerId === 'oidc') return 'OIDC / SSO'
  if (providerId === 'wecom') return zh ? '企业微信' : 'WeCom'
  if (providerId === 'dingtalk') return zh ? '钉钉' : 'DingTalk'
  if (providerId === 'slack') return 'Slack'
  if (providerId === 'discord') return 'Discord'
  return providerId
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

/**
 * Dedicated Account Detail secondary page (`← 账号管理 / <账号名>`, `1000px` form column).
 * Provides `概览` (SchemaForm auto-save + linked identities + danger delete) and
 * `权限配置` (full-page SchemaForm permission tree with real-time auto-save).
 */
export function AccountDetailPage({
  accountId,
  initialTab = 'overview',
  locale,
  router,
  notifications,
}: {
  readonly accountId: string
  readonly initialTab?: AccountDetailTab
  readonly locale: string
  readonly router?: ManagerRouter
  readonly notifications?: NotificationCenter
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const themeRef = useStandaloneHostThemeRef()
  const [loading, setLoading] = useState(true)
  const [account, setAccount] = useState<ManagerAccountRecord | null>(null)
  const [roles, setRoles] = useState<readonly RbacRoleDefinition[]>(BUILTIN_ROLE_DEFINITIONS)
  const [catalog, setCatalog] = useState<DynamicPermissionCatalog>(() => ({
    version: 1,
    generatedAt: '',
    systemCapabilities: HOST_SYSTEM_CAPABILITIES,
    plugins: [],
  }))
  const [tab, setTab] = useState<AccountDetailTab>(initialTab)
  const [linking, setLinking] = useState(false)
  const [linkProvider, setLinkProvider] = useState('feishu')
  const [linkCustomProvider, setLinkCustomProvider] = useState('')
  const [linkSubject, setLinkSubject] = useState('')
  const [linkDisplayName, setLinkDisplayName] = useState('')
  const [linkBusy, setLinkBusy] = useState(false)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [reviewRoleId, setReviewRoleId] = useState<string>('member')
  const [reviewBusy, setReviewBusy] = useState(false)
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false)
  const [rejectionReason, setRejectionReason] = useState('')

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:account-detail',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.accounts', type, message })
    bound?.dispose()
  }, [notifications])

  const loadDetail = useCallback(async () => {
    setLoading(true)
    try {
      const [accountsRes, catalogRes] = await Promise.all([
        fetch('/api/accounts', { credentials: 'same-origin' }),
        fetch('/api/rbac/catalog', { credentials: 'same-origin' }).catch(() => null),
      ])
      if (accountsRes.ok) {
        const data = await accountsRes.json() as { readonly accounts?: readonly ManagerAccountRecord[] }
        const matched = (data.accounts ?? []).find(item => item.accountId === accountId) ?? null
        setAccount(matched)
        if (matched) {
          setReviewRoleId(
            matched.accessRequest?.requestedRoleId
              ?? (matched.role && matched.role !== 'viewer' ? matched.role : 'member'),
          )
        }
      }
      if (catalogRes?.ok) {
        const data = await catalogRes.json() as {
          readonly catalog?: DynamicPermissionCatalog
          readonly roles?: readonly RbacRoleDefinition[]
        }
        if (data.catalog) setCatalog(data.catalog)
        if (Array.isArray(data.roles) && data.roles.length > 0) setRoles(data.roles)
      }
    } finally {
      setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    void loadDetail()
  }, [loadDetail])

  const selectTab = (next: AccountDetailTab) => {
    setTab(next)
    if (account) {
      router?.replace({
        kind: 'account-detail',
        accountId: account.accountId,
        tab: next,
        displayName: account.displayName,
      })
    }
  }

  const persistRoleAndPolicy = useCallback(async (
    nextRole: string,
    nextPolicy: AccountPermissionPolicy | null,
  ) => {
    const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/policy`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: nextRole, policy: nextPolicy }),
    })
    if (!res.ok) {
      notify('error', zh ? '更新账号权限失败，请重试。' : 'Failed to update account permissions.')
      return
    }
    const data = await res.json() as { readonly account: ManagerAccountRecord }
    setAccount(data.account)
  }, [accountId, notify, zh])

  const persistStatus = useCallback(async (status: 'active' | 'disabled') => {
    const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    })
    if (!res.ok) {
      notify('error', zh ? '更新账号状态失败。' : 'Failed to update account status.')
      return
    }
    const data = await res.json() as { readonly account: ManagerAccountRecord }
    setAccount(data.account)
  }, [accountId, notify, zh])

  const submitLinkIdentity = async () => {
    const provider = (linkProvider === 'custom' ? linkCustomProvider : linkProvider).trim().toLowerCase()
    const subject = linkSubject.trim()
    const displayName = linkDisplayName.trim()
    if (!provider || !subject) {
      notify('error', zh ? '请填写频道类型与外部身份 ID。' : 'Provider and subject are required.')
      return
    }
    setLinkBusy(true)
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/identities`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, subject, ...(displayName ? { displayName } : {}) }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string }
        notify(
          'error',
          err.error === 'IDENTITY_ALREADY_BOUND'
            ? (zh ? '该频道身份已绑定到其他账号。' : 'This channel identity is already bound to another account.')
            : (zh ? '关联频道身份失败。' : 'Failed to link channel identity.'),
        )
        return
      }
      const data = await res.json() as { readonly account: ManagerAccountRecord }
      setAccount(data.account)
      setLinking(false)
      setLinkSubject('')
      setLinkDisplayName('')
      setLinkCustomProvider('')
      notify('success', zh ? '频道身份已关联。' : 'Channel identity linked.')
    } finally {
      setLinkBusy(false)
    }
  }

  const unlinkIdentity = async (provider: string, subject: string) => {
    const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/identities`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, subject }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as { error?: string }
      notify(
        'error',
        err.error === 'CANNOT_REMOVE_LAST_IDENTITY'
          ? (zh ? '不能移除账号的唯一登录身份。' : 'Cannot remove the sole login identity.')
          : (zh ? '解除关联失败。' : 'Failed to unlink identity.'),
      )
      return
    }
    const data = await res.json() as { readonly account: ManagerAccountRecord }
    setAccount(data.account)
    notify('success', zh ? '已解除频道身份关联。' : 'Channel identity unlinked.')
  }

  const confirmDeleteAccount = async () => {
    setDeleting(true)
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      if (!res.ok) {
        notify('error', zh ? '移除账号失败。' : 'Failed to remove account.')
        return
      }
      setConfirmDeleteOpen(false)
      notify('success', zh ? '账号已移除。' : 'Account removed.')
      router?.navigate({ kind: 'accounts' })
    } finally {
      setDeleting(false)
    }
  }

  const approveAccessRequest = async () => {
    setReviewBusy(true)
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/approve`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roleId: reviewRoleId }),
      })
      if (!res.ok) {
        notify('error', zh ? '审批通过失败，请重试。' : 'Failed to approve access request.')
        return
      }
      const data = await res.json() as { readonly account: ManagerAccountRecord }
      setAccount(data.account)
      notify('success', zh ? '已批准该账号的使用申请。' : 'Access request approved.')
    } finally {
      setReviewBusy(false)
    }
  }

  const rejectAccessRequest = async () => {
    setReviewBusy(true)
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/reject`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rejectionReason: rejectionReason.trim() }),
      })
      if (!res.ok) {
        notify('error', zh ? '拒绝申请失败，请重试。' : 'Failed to reject access request.')
        return
      }
      const data = await res.json() as { readonly account: ManagerAccountRecord }
      setAccount(data.account)
      setRejectDialogOpen(false)
      setRejectionReason('')
      notify('success', zh ? '已拒绝该账号的使用申请。' : 'Access request rejected.')
    } finally {
      setReviewBusy(false)
    }
  }

  const selectedRole = useMemo(() => roles.find(item => item.id === account?.role), [account?.role, roles])
  const isImmutableAdmin = account?.role === 'admin'
  const allowSet = useMemo(() => new Set(account?.policy?.allow ?? []), [account?.policy?.allow])
  const denySet = useMemo(() => new Set(account?.policy?.deny ?? []), [account?.policy?.deny])

  const effectivePolicy = useMemo(
    () =>
      evaluateEffectivePermissions({
        isAdmin: isImmutableAdmin,
        roleId: account?.role ?? 'viewer',
        ...(selectedRole ? { role: selectedRole } : {}),
        ...(isImmutableAdmin || !account?.policy ? {} : { accountPolicy: account.policy }),
      }),
    [account?.policy, account?.role, isImmutableAdmin, selectedRole],
  )

  const handleScopeChange = useCallback((scope: string, next: ScopeOverrideState) => {
    if (!account || isImmutableAdmin) return
    const nextAllow = new Set(account.policy?.allow ?? [])
    const nextDeny = new Set(account.policy?.deny ?? [])
    if (next === 'allow') {
      nextAllow.add(scope)
      nextDeny.delete(scope)
    } else if (next === 'deny') {
      nextDeny.add(scope)
      nextAllow.delete(scope)
    } else {
      nextAllow.delete(scope)
      nextDeny.delete(scope)
    }
    const nextPolicy: AccountPermissionPolicy | null = nextAllow.size === 0 && nextDeny.size === 0
      ? null
      : { allow: [...nextAllow].sort(), deny: [...nextDeny].sort() }
    setAccount(withAccountPolicy(account, nextPolicy))
    void persistRoleAndPolicy(account.role, nextPolicy)
  }, [account, isImmutableAdmin, persistRoleAndPolicy])

  const handleClearOverrides = useCallback(() => {
    if (!account || isImmutableAdmin) return
    setAccount(withAccountPolicy(account, null))
    void persistRoleAndPolicy(account.role, null)
  }, [account, isImmutableAdmin, persistRoleAndPolicy])

  const roleOptions = useMemo(
    () =>
      roles.map(role => ({
        value: role.id,
        label: `${zh ? role.label : (role.labelEn ?? role.label)} (${role.id})`,
      })),
    [roles, zh],
  )

  const overviewFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    if (!account) return []
    const basicGroup = {
      id: 'account-basic',
      title: zh ? '账号与角色组' : 'Account & Role Group',
      description: zh
        ? '调整基础角色组与启用状态，所有修改立即自动保存。'
        : 'Adjust the base role group and active state. Changes save automatically.',
    } as const
    const identityGroup = {
      id: 'account-identity',
      title: zh ? '身份标识' : 'Identity Metadata',
      description: zh
        ? '账号唯一标识与登录凭据来源，可用于审计与外部关联。'
        : 'Unique account identifier and sign-in metadata for auditing.',
    } as const
    return [
      {
        key: 'role',
        type: 'select',
        label: zh ? '基础角色组' : 'Base role group',
        description: zh
          ? '决定该账号默认继承的权限策略，可在「权限配置」中叠加账号级覆盖。'
          : 'Determines inherited permissions. Account-level overrides can be configured in Permissions.',
        icon: 'host:layers',
        defaultValue: 'member',
        group: basicGroup,
        options: roleOptions,
      },
      {
        key: 'enabled',
        type: 'boolean',
        label: zh ? '启用账号' : 'Account enabled',
        description: zh
          ? '停用后该账号的现有会话将被拒绝访问 Web Manager 与 API。'
          : 'Disabling immediately blocks this account from Web Manager and API access.',
        icon: 'host:shield-check',
        defaultValue: true,
        group: basicGroup,
      },
      {
        key: 'accountId',
        type: 'string',
        label: zh ? '账号 ID' : 'Account ID',
        description: zh ? '系统内部唯一账号标识符。' : 'Internal unique account identifier.',
        icon: 'host:user',
        readOnly: true,
        copyable: true,
        group: identityGroup,
      },
      {
        key: 'primaryIdentity',
        type: 'string',
        label: zh ? '主登录身份' : 'Primary sign-in identity',
        description: zh ? '当前账号关联的首个外部登录身份。' : 'Primary external identity linked to this account.',
        icon: 'host:key',
        readOnly: true,
        copyable: true,
        group: identityGroup,
      },
    ]
  }, [account, roleOptions, zh])

  const overviewValue = useMemo<Readonly<Record<string, unknown>>>(() => {
    if (!account) return {}
    const primary = account.identities[0]
    return {
      role: account.role,
      enabled: account.status === 'active',
      accountId: account.accountId,
      primaryIdentity: primary
        ? `${formatIdentityProvider(primary.providerId, zh)} · ${primary.subject}`
        : account.accountId,
    }
  }, [account, zh])

  const detailTabs: readonly ManagerTab<AccountDetailTab>[] = [
    { id: 'overview', label: zh ? '概览' : 'Overview', icon: 'overview' },
    { id: 'permissions', label: zh ? '权限配置' : 'Permissions', icon: 'permissions' },
  ]

  const providerOptions = [
    { value: 'feishu', label: zh ? '飞书' : 'Feishu' },
    { value: 'wecom', label: zh ? '企业微信' : 'WeCom' },
    { value: 'dingtalk', label: zh ? '钉钉' : 'DingTalk' },
    { value: 'slack', label: 'Slack' },
    { value: 'discord', label: 'Discord' },
    { value: 'custom', label: zh ? '其他' : 'Custom' },
  ]

  if (loading) {
    return (
      <section className="cxh-tdesign-root cxr-settings-column cxr-settings-column--form" data-settings-layout="form">
        <LoadingState variant="page" label={zh ? '正在读取账号详情…' : 'Loading account details…'} />
      </section>
    )
  }

  if (!account) {
    return (
      <section className="cxh-tdesign-root cxr-settings-column cxr-settings-column--form" data-settings-layout="form">
        <EmptyState
          icon="permissions"
          state="empty"
          title={zh ? '未找到该账号' : 'Account not found'}
          description={zh ? '该账号可能已被移除，请返回账号管理列表刷新。' : 'This account may have been removed.'}
          action={router
            ? {
              label: zh ? '返回账号管理' : 'Back to accounts',
              onClick: () =>
                router.navigate({ kind: 'accounts' }),
            }
            : undefined}
        />
      </section>
    )
  }

  const initial = accountInitial(account.displayName)
  const roleLabel = selectedRole
    ? (zh ? selectedRole.label : (selectedRole.labelEn ?? selectedRole.label))
    : account.role

  return (
    <section
      ref={themeRef}
      className="cxh-tdesign-root cxrbac-detail-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-account-detail-page={account.accountId}
    >
      <header className="cxrbac-summary-card">
        <span className="cxacc-card-avatar cxrbac-summary-avatar" aria-hidden="true">
          {account.avatarUrl
            ? <img src={account.avatarUrl} alt="" />
            : initial
            ? initial
            : <HostIcon token="host:user" surfaceToken="host:user" size={18} />}
        </span>
        <div className="cxrbac-summary-main">
          <div className="cxacc-title-line">
            <h2 className="cxrbac-summary-title">{account.displayName}</h2>
            <span className="cxacc-pill" data-tone="neutral">{roleLabel}</span>
            <span
              className="cxacc-pill"
              data-tone={account.status === 'active'
                ? 'success'
                : account.status === 'pending'
                ? 'warning'
                : 'danger'}
            >
              {account.status === 'active'
                ? (zh ? '已启用' : 'Active')
                : account.status === 'pending'
                ? (zh ? '待审批' : 'Pending')
                : account.status === 'rejected'
                ? (zh ? '已拒绝' : 'Rejected')
                : (zh ? '已禁用' : 'Disabled')}
            </span>
          </div>
          <p className="cxrbac-summary-meta">
            {account.identities.map(id => `${formatIdentityProvider(id.providerId, zh)} · ${id.subject}`).join(' / ')
              || account.accountId}
          </p>
        </div>
      </header>

      <ManagerTabs
        label={zh ? '账号详情标签' : 'Account detail tabs'}
        tabs={detailTabs}
        value={tab}
        onChange={selectTab}
      />

      {tab === 'overview'
        ? (
          <div className="cxrbac-tab-panel" data-account-detail-tab-panel="overview">
            {(account.status === 'pending' || account.status === 'rejected' || account.accessRequest !== undefined)
              ? (
                <section className="cxf-section" data-account-access-request-card="true">
                  <header className="cxf-section-heading">
                    <div className="cxf-section-heading-main">
                      <h3>{zh ? '使用申请与审批' : 'Access Request Review'}</h3>
                      <p>
                        {account.status === 'pending'
                          ? (zh
                            ? '该用户已通过外部身份验证，正在等待管理员审批开通工作台访问权限。'
                            : 'This user has signed in via SSO and is waiting for administrator approval.')
                          : account.status === 'rejected'
                          ? (zh
                            ? '此账号的使用申请已被拒绝；您仍可随时重新批准启用。'
                            : 'This access request was rejected. You can still approve it at any time.')
                          : (zh
                            ? '该账号由使用申请审批流程开通，以下为申请与审批记录。'
                            : 'Historical access request details submitted by this user.')}
                      </p>
                    </div>
                  </header>
                  <div className="cxf-form-grid">
                    <div className="cxrbac-review-body">
                      <div className="cxrbac-review-meta">
                        <span>
                          {zh ? '申请时间：' : 'Requested: '}
                          {formatDateTime(account.accessRequest?.requestedAt ?? account.createdAt, zh)}
                        </span>
                        {account.accessRequest?.requestedRoleId
                          ? (
                            <span>
                              {zh ? '期望角色组：' : 'Requested role: '}
                              {roles.find(r => r.id === account.accessRequest?.requestedRoleId)?.label
                                ?? account.accessRequest.requestedRoleId}
                            </span>
                          )
                          : null}
                        {account.accessRequest?.reviewedAt
                          ? (
                            <span>
                              {zh ? '审批时间：' : 'Reviewed: '}
                              {formatDateTime(account.accessRequest.reviewedAt, zh)}
                              {account.accessRequest.reviewedBy ? ` (${account.accessRequest.reviewedBy})` : ''}
                            </span>
                          )
                          : null}
                      </div>

                      <div className="cxrbac-review-note-box" data-account-access-request-note="true">
                        <span className="cxrbac-review-label">{zh ? '申请说明' : 'Application note'}</span>
                        <p className="cxrbac-review-text">
                          {account.accessRequest?.note
                            || (zh ? '申请人未填写补充说明。' : 'No application note provided.')}
                        </p>
                      </div>

                      {account.accessRequest?.rejectionReason
                        ? (
                          <div className="cxrbac-review-note-box" data-tone="danger">
                            <span className="cxrbac-review-label">{zh ? '拒绝原因' : 'Rejection reason'}</span>
                            <p className="cxrbac-review-text">{account.accessRequest.rejectionReason}</p>
                          </div>
                        )
                        : null}

                      {(account.status === 'pending' || account.status === 'rejected')
                        ? (
                          <div className="cxrbac-review-actions">
                            <div className="cxrbac-review-role-field">
                              <span className="cxrbac-review-label">
                                {zh ? '批准后分配角色组' : 'Assign role on approval'}
                              </span>
                              <Select
                                size="small"
                                className="cxrbac-review-role-select"
                                value={reviewRoleId}
                                options={roleOptions}
                                onChange={value => setReviewRoleId(String(value))}
                                data-account-review-role-select="true"
                              />
                            </div>
                            <div className="cxrbac-review-buttons">
                              <Button
                                tag="button"
                                type="button"
                                size="small"
                                theme="primary"
                                loading={reviewBusy}
                                disabled={reviewBusy}
                                data-account-review-approve="true"
                                onClick={() => void approveAccessRequest()}
                              >
                                {zh ? '批准通过' : 'Approve'}
                              </Button>
                              {account.status === 'pending'
                                ? (
                                  <Button
                                    tag="button"
                                    type="button"
                                    size="small"
                                    theme="danger"
                                    variant="outline"
                                    disabled={reviewBusy}
                                    data-account-review-reject="true"
                                    onClick={() => setRejectDialogOpen(true)}
                                  >
                                    {zh ? '拒绝申请' : 'Reject'}
                                  </Button>
                                )
                                : null}
                            </div>
                          </div>
                        )
                        : null}
                    </div>
                  </div>
                </section>
              )
              : null}

            <SchemaForm
              identity={`account-overview-${account.accountId}`}
              fields={overviewFields}
              value={overviewValue}
              locale={locale}
              hideFooter
              onChange={({ value }) => {
                const nextRole = typeof value.role === 'string' && value.role.length > 0
                  ? (value.role as AccountRole)
                  : account.role
                const nextEnabled = value.enabled === true
                if (nextRole !== account.role) {
                  const nextPolicy = nextRole === 'admin' ? null : (account.policy ?? null)
                  setAccount(withAccountPolicy(account, nextPolicy, nextRole))
                  void persistRoleAndPolicy(nextRole, nextPolicy)
                }
                const currentEnabled = account.status === 'active'
                if (nextEnabled !== currentEnabled) {
                  const nextStatus = nextEnabled ? 'active' : 'disabled'
                  setAccount(prev => prev ? { ...prev, status: nextStatus } : prev)
                  void persistStatus(nextStatus)
                }
              }}
            />

            <section className="cxf-section">
              <header className="cxf-section-heading">
                <div className="cxf-section-heading-main">
                  <h3>{zh ? '已关联频道身份' : 'Linked Channel Identities'}</h3>
                  <p>
                    {zh
                      ? '将同一用户在飞书、企业微信等频道的外部身份关联至此账号，共享身份与权限边界。'
                      : 'Bind external channel identities so messages from those channels map to this account.'}
                  </p>
                </div>
                {!linking
                  ? (
                    <div className="cxf-section-actions">
                      <Button
                        tag="button"
                        type="button"
                        size="small"
                        variant="outline"
                        onClick={() => setLinking(true)}
                      >
                        {zh ? '关联频道身份' : 'Link identity'}
                      </Button>
                    </div>
                  )
                  : null}
              </header>
              <div className="cxf-form-grid">
                <div className="cxrbac-identities-body">
                  <div className="cxacc-identity-list">
                    {account.identities.map(identity => (
                      <span
                        key={`${identity.providerId}:${identity.subject}`}
                        className="cxacc-identity-pill"
                        data-identity-provider={identity.providerId}
                      >
                        <span>
                          {formatIdentityProvider(identity.providerId, zh)} · {identity.subject}
                          {identity.displayName ? ` (${identity.displayName})` : ''}
                        </span>
                        {account.identities.length > 1
                          ? (
                            <Button
                              tag="button"
                              type="button"
                              size="small"
                              shape="square"
                              variant="text"
                              className="cxacc-identity-remove"
                              aria-label={zh
                                ? `解除关联 ${identity.providerId} ${identity.subject}`
                                : `Unlink ${identity.providerId} ${identity.subject}`}
                              onClick={() => void unlinkIdentity(identity.providerId, identity.subject)}
                            >
                              ×
                            </Button>
                          )
                          : null}
                      </span>
                    ))}
                  </div>
                  {linking
                    ? (
                      <div className="cxacc-identity-form" data-link-identity-form={account.accountId}>
                        <Select
                          size="small"
                          className="cxacc-link-provider-select"
                          aria-label={zh ? '频道类型' : 'Channel provider'}
                          value={linkProvider}
                          options={providerOptions}
                          onChange={next => setLinkProvider(String(next))}
                        />
                        {linkProvider === 'custom'
                          ? (
                            <Input
                              size="small"
                              className="cxacc-link-input--short"
                              placeholder="provider"
                              value={linkCustomProvider}
                              onChange={next => setLinkCustomProvider(String(next))}
                            />
                          )
                          : null}
                        <Input
                          size="small"
                          className="cxacc-link-input"
                          placeholder="ou_..."
                          value={linkSubject}
                          onChange={next => setLinkSubject(String(next))}
                        />
                        <Input
                          size="small"
                          className="cxacc-link-input--short"
                          placeholder={zh ? '备注名（可选）' : 'Name (optional)'}
                          value={linkDisplayName}
                          onChange={next => setLinkDisplayName(String(next))}
                        />
                        <Button
                          tag="button"
                          type="button"
                          size="small"
                          theme="primary"
                          loading={linkBusy}
                          disabled={linkBusy}
                          onClick={() => void submitLinkIdentity()}
                        >
                          {zh ? '绑定' : 'Bind'}
                        </Button>
                        <Button
                          tag="button"
                          type="button"
                          size="small"
                          variant="text"
                          disabled={linkBusy}
                          onClick={() => setLinking(false)}
                        >
                          {zh ? '取消' : 'Cancel'}
                        </Button>
                      </div>
                    )
                    : null}
                </div>
              </div>
            </section>

            <section className="cxf-section cxrbac-danger-section">
              <header className="cxf-section-heading">
                <div className="cxf-section-heading-main">
                  <h3>{zh ? '危险操作' : 'Danger Zone'}</h3>
                  <p>
                    {zh
                      ? '移除账号将吊销其全部会话并删除关联的权限覆盖策略，此操作不可撤销。'
                      : 'Removing this account revokes all sessions and deletes its permission overrides.'}
                  </p>
                </div>
              </header>
              <div className="cxf-form-grid">
                <div className="cxrbac-danger-row">
                  <div>
                    <div className="cxrbac-danger-title">{zh ? '移除此账号' : 'Remove this account'}</div>
                    <p className="cxrbac-danger-desc">
                      {zh
                        ? '账号移除后需重新通过外部登录审批方可再次加入。'
                        : 'The user will need to sign in and be approved again.'}
                    </p>
                  </div>
                  <Button
                    tag="button"
                    type="button"
                    size="small"
                    theme="danger"
                    variant="outline"
                    data-account-remove-trigger="true"
                    onClick={() => setConfirmDeleteOpen(true)}
                  >
                    {zh ? '移除账号' : 'Remove account'}
                  </Button>
                </div>
              </div>
            </section>
          </div>
        )
        : (
          <div className="cxrbac-tab-panel" data-account-detail-tab-panel="permissions">
            {isImmutableAdmin
              ? (
                <div className="cxrbac-immutable-notice" data-rbac-admin-immutable="true">
                  {zh
                    ? '管理员角色组默认拥有通配符（*）全部系统与插件权限且不可降权。如需细粒度控制，请先在「概览」中切换为成员、只读访客或自定义角色组。'
                    : 'The Admin role group holds wildcard (*) access and cannot be restricted. Switch to Member, Viewer, or a custom role group in Overview first.'}
                </div>
              )
              : null}
            <PermissionPolicySchemaForm
              identity={`account-permissions-${account.accountId}`}
              mode="account"
              catalog={catalog}
              allowSet={allowSet}
              denySet={denySet}
              effectivePolicy={effectivePolicy}
              disabled={isImmutableAdmin}
              locale={locale}
              onScopeChange={handleScopeChange}
              onClearOverrides={handleClearOverrides}
            />
          </div>
        )}

      <HostDialog
        open={rejectDialogOpen}
        tone="danger"
        width="small"
        title={zh
          ? `拒绝「${account.displayName}」的使用申请？`
          : `Reject access request from "${account.displayName}"?`}
        description={zh
          ? '拒绝后用户将在申请页面看到状态更新与可选说明，并可补充信息后重新提交申请。'
          : 'The applicant will see the rejection status and optional reason, and may apply again.'}
        onClose={() => {
          if (!reviewBusy) setRejectDialogOpen(false)
        }}
        actions={
          <>
            <Button
              tag="button"
              type="button"
              variant="outline"
              disabled={reviewBusy}
              onClick={() => setRejectDialogOpen(false)}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              tag="button"
              type="button"
              theme="danger"
              loading={reviewBusy}
              disabled={reviewBusy}
              data-account-review-reject-confirm="true"
              onClick={() => void rejectAccessRequest()}
            >
              {zh ? '确认拒绝' : 'Reject request'}
            </Button>
          </>
        }
      >
        <div className="cxrbac-reject-dialog-body">
          <label className="cxrbac-review-label" htmlFor="cxrbac-reject-reason">
            {zh ? '拒绝原因（选填，将展示给申请人）' : 'Rejection reason (optional, shown to applicant)'}
          </label>
          <Textarea
            id="cxrbac-reject-reason"
            value={rejectionReason}
            maxlength={500}
            autosize={{ minRows: 3, maxRows: 5 }}
            placeholder={zh
              ? '例如：请先备注所属部门或联系团队负责人确认…'
              : 'e.g. Please include your team or project context…'}
            onChange={value => setRejectionReason(String(value ?? ''))}
            data-account-review-reject-reason="true"
          />
        </div>
      </HostDialog>

      <HostDialog
        open={confirmDeleteOpen}
        tone="danger"
        width="small"
        title={zh ? `移除账号「${account.displayName}」？` : `Remove account "${account.displayName}"?`}
        description={zh
          ? '该操作将立即注销该账号的所有会话并移除其权限配置，无法恢复。'
          : 'This immediately revokes all sessions and removes the account permanently.'}
        onClose={() => {
          if (!deleting) setConfirmDeleteOpen(false)
        }}
        actions={
          <>
            <Button
              tag="button"
              type="button"
              variant="outline"
              disabled={deleting}
              onClick={() => setConfirmDeleteOpen(false)}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              tag="button"
              type="button"
              theme="danger"
              loading={deleting}
              disabled={deleting}
              data-account-remove-confirm="true"
              onClick={() => void confirmDeleteAccount()}
            >
              {zh ? '确认移除' : 'Remove'}
            </Button>
          </>
        }
      />
    </section>
  )
}
