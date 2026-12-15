import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { RadioGroup } from 'tdesign-react/es/radio/index.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import type { ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import { BUILTIN_ROLE_DEFINITIONS, type RbacRoleDefinition } from '../../../rbac-policy.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import { useStandaloneHostThemeRef, useSwrRevalidate } from '../components/PermissionPolicySchemaForm.js'
import type { ManagerRouter } from '../model/routes.js'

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

type AccountStatusFilter = 'all' | 'pending' | 'rejected'

/**
 * Clean unified browse item-list for `账号 / 账号管理` (`1000px` centered column).
 * Clicking any account row navigates to the dedicated secondary page `← 账号管理 / <账号名>`.
 */
export function AccountsPage(
  { locale, router, notifications }: {
    readonly locale: string
    readonly router?: ManagerRouter
    readonly notifications?: NotificationCenter
  },
) {
  const zh = locale.toLowerCase().startsWith('zh')
  const themeRef = useStandaloneHostThemeRef()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<AccountStatusFilter>('all')
  const [accounts, setAccounts] = useState<readonly ManagerAccountRecord[]>([])
  const [roles, setRoles] = useState<readonly RbacRoleDefinition[]>(BUILTIN_ROLE_DEFINITIONS)
  const [approvingId, setApprovingId] = useState<string | null>(null)
  const hasLoadedRef = useRef(false)

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:accounts',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.accounts', type, message })
    bound?.dispose()
  }, [notifications])

  const loadAccounts = useCallback(async (opts?: { readonly background?: boolean }) => {
    if (!opts?.background && !hasLoadedRef.current) setLoading(true)
    try {
      const [accountsRes, rolesRes] = await Promise.all([
        fetch('/api/accounts', { credentials: 'same-origin' }),
        fetch('/api/rbac/roles', { credentials: 'same-origin' }).catch(() => null),
      ])
      if (accountsRes.ok) {
        const data = await accountsRes.json() as { accounts: ManagerAccountRecord[] }
        setAccounts(data.accounts ?? [])
        setLoadError(false)
        hasLoadedRef.current = true
      } else if (!hasLoadedRef.current) {
        setLoadError(true)
      }
      if (rolesRes?.ok) {
        const data = await rolesRes.json() as { roles?: readonly RbacRoleDefinition[] }
        if (Array.isArray(data.roles) && data.roles.length > 0) setRoles(data.roles)
      }
    } catch {
      if (!hasLoadedRef.current) setLoadError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAccounts()
  }, [loadAccounts])

  useSwrRevalidate(() => loadAccounts({ background: true }))

  const roleLabelById = useMemo(() => {
    const map = new Map<string, string>()
    for (const role of roles) {
      map.set(role.id, zh ? role.label : (role.labelEn ?? role.label))
    }
    return map
  }, [roles, zh])

  const approveAccount = async (accountId: string) => {
    setApprovingId(accountId)
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/approve`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (res.ok) {
        const data = await res.json() as { account: ManagerAccountRecord }
        setAccounts(prev => prev.map(item => item.accountId === accountId ? data.account : item))
        notify('success', zh ? '账号已审批启用。' : 'Account approved.')
        void loadAccounts({ background: true })
      }
    } finally {
      setApprovingId(null)
    }
  }

  const openAccountDetail = (account: ManagerAccountRecord) => {
    router?.navigate({
      kind: 'account-detail',
      accountId: account.accountId,
      tab: 'overview',
      displayName: account.displayName,
    })
  }

  const pendingCount = useMemo(
    () => accounts.filter(account => account.status === 'pending').length,
    [accounts],
  )
  const rejectedCount = useMemo(
    () => accounts.filter(account => account.status === 'rejected').length,
    [accounts],
  )

  const normalized = query.trim().toLocaleLowerCase()
  const filteredAccounts = useMemo(
    () =>
      accounts.filter(account => {
        if (statusFilter === 'pending' && account.status !== 'pending') return false
        if (statusFilter === 'rejected' && account.status !== 'rejected') return false
        if (normalized === '') return true
        const roleLabel = roleLabelById.get(account.role) ?? account.role
        return `${account.displayName} ${account.accountId} ${account.role} ${roleLabel} ${account.status} ${
          account.accessRequest?.note ?? ''
        } ${account.identities.map(id => `${id.providerId} ${id.subject} ${id.displayName ?? ''}`).join(' ')}`
          .toLocaleLowerCase()
          .includes(normalized)
      }),
    [accounts, normalized, roleLabelById, statusFilter],
  )

  const filterOptions = useMemo(() => {
    const items: Array<{ readonly value: AccountStatusFilter; readonly label: string }> = [
      { value: 'all', label: zh ? `全部 (${accounts.length})` : `All (${accounts.length})` },
      {
        value: 'pending',
        label: pendingCount > 0
          ? (zh ? `待审批 (${pendingCount})` : `Pending (${pendingCount})`)
          : (zh ? '待审批' : 'Pending'),
      },
    ]
    if (rejectedCount > 0 || statusFilter === 'rejected') {
      items.push({
        value: 'rejected',
        label: zh ? `已拒绝 (${rejectedCount})` : `Rejected (${rejectedCount})`,
      })
    }
    return items
  }, [accounts.length, pendingCount, rejectedCount, statusFilter, zh])

  return (
    <section
      ref={themeRef}
      className="cxh-tdesign-root cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
      data-manager-accounts-page="true"
    >
      <SearchToolbar
        value={query}
        onChange={setQuery}
        placeholder={zh ? '搜索账号名称、ID、角色组或频道身份…' : 'Search account name, ID, role group, or identity…'}
        aria-label={zh ? '搜索账号' : 'Search accounts'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
      />

      {accounts.length > 0 && (pendingCount > 0 || rejectedCount > 0 || statusFilter !== 'all')
        ? (
          <div className="cxrbac-filter-bar" data-accounts-status-filter="true">
            <RadioGroup
              className="cxf-segmented"
              variant="default-filled"
              size="small"
              value={statusFilter}
              options={filterOptions}
              onChange={value => setStatusFilter(String(value) as AccountStatusFilter)}
            />
            {pendingCount > 0
              ? (
                <span className="cxacc-pill" data-tone="warning" data-accounts-pending-count={String(pendingCount)}>
                  {zh ? `${pendingCount} 条待审批申请` : `${pendingCount} pending`}
                </span>
              )
              : null}
          </div>
        )
        : null}

      <ManagerBrowseResults
        className="cxacc-collection-list"
        role="list"
        data-accounts-section="accounts-list"
      >
        {loading
          ? (
            <LoadingState
              variant="page"
              className="cxacc-loading-state"
              label={zh ? '正在读取账号列表…' : 'Loading accounts…'}
            />
          )
          : loadError && accounts.length === 0
          ? (
            <EmptyState
              icon="permissions"
              state="empty"
              title={zh ? '读取账号列表失败' : 'Failed to load accounts'}
              description={zh ? '请检查网络连接或服务端状态后重试。' : 'Check connectivity and try again.'}
              action={{ label: zh ? '重试' : 'Retry', onClick: () => void loadAccounts() }}
            />
          )
          : filteredAccounts.length === 0
          ? (
            <EmptyState
              icon="permissions"
              state={normalized ? 'search' : 'empty'}
              title={normalized
                ? (zh ? '没有匹配的账号' : 'No matching accounts')
                : (zh ? '暂无已注册的账号' : 'No registered accounts yet')}
              description={normalized
                ? (zh ? '尝试更换关键词或清除筛选条件。' : 'Try a different keyword or clear the search filter.')
                : (zh
                  ? '新用户通过外部登录方式访问后，将显示在这里等待审批与管理。'
                  : 'Users who sign in through an authentication provider appear here for approval and role management.')}
              action={normalized
                ? { label: zh ? '清除搜索' : 'Clear search', onClick: () => setQuery('') }
                : undefined}
            />
          )
          : filteredAccounts.map(account => {
            const initial = accountInitial(account.displayName)
            const roleLabel = roleLabelById.get(account.role) ?? account.role
            const hasCustomPolicy = Boolean(account.policy?.allow?.length || account.policy?.deny?.length)
            const primaryIdentity = account.identities[0]
            const identitySubtitle = primaryIdentity
              ? `${formatIdentityProvider(primaryIdentity.providerId, zh)} · ${primaryIdentity.subject}${
                account.identities.length > 1
                  ? (zh ? ` 等 ${account.identities.length} 个身份` : ` +${account.identities.length - 1}`)
                  : ''
              }`
              : account.accountId

            return (
              <div
                key={account.accountId}
                className="cxacc-collection-card cxrbac-browse-row"
                role="listitem"
                tabIndex={0}
                data-account-id={account.accountId}
                data-account-row-link={account.accountId}
                onClick={() => openAccountDetail(account)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    openAccountDetail(account)
                  }
                }}
              >
                <span className="cxacc-card-avatar" aria-hidden="true">
                  {account.avatarUrl
                    ? <img src={account.avatarUrl} alt="" />
                    : initial
                    ? initial
                    : <HostIcon token="host:user" surfaceToken="host:user" size={16} />}
                </span>
                <div className="cxacc-row-main">
                  <div className="cxacc-title-line">
                    <span className="cxacc-item-title">{account.displayName}</span>
                    <span className="cxacc-pill" data-tone="neutral" data-account-role-badge={account.role}>
                      {roleLabel}
                    </span>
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
                    {hasCustomPolicy
                      ? (
                        <span className="cxacc-pill" data-tone="neutral">
                          {zh ? '自定义权限' : 'Custom policy'}
                        </span>
                      )
                      : null}
                  </div>
                  <p className="cxrbac-row-subtitle">
                    {identitySubtitle}
                    {(account.status === 'pending' || account.status === 'rejected') && account.accessRequest?.note
                      ? ` · ${zh ? '申请说明：' : 'Note: '}${account.accessRequest.note}`
                      : ''}
                  </p>
                </div>
                <div className="cxrbac-row-trailing">
                  {account.status === 'pending'
                    ? (
                      <Button
                        tag="button"
                        type="button"
                        size="small"
                        theme="primary"
                        loading={approvingId === account.accountId}
                        data-account-approve={account.accountId}
                        onClick={event => {
                          event.stopPropagation()
                          void approveAccount(account.accountId)
                        }}
                      >
                        {zh ? '审批通过' : 'Approve'}
                      </Button>
                    )
                    : null}
                  <span className="cxrbac-row-chevron" aria-hidden="true">›</span>
                </div>
              </div>
            )
          })}
      </ManagerBrowseResults>
    </section>
  )
}
