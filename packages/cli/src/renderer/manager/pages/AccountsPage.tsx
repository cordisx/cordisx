import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import type { AccountRole, ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'

function accountInitial(displayName: string): string {
  const trimmed = displayName.trim()
  if (!trimmed) return ''
  return [...trimmed][0]!.toUpperCase()
}

/** Owner page for managing registered accounts, roles, approval status, and channel identity bindings. */
export function AccountsPage(
  { locale, notifications }: {
    readonly locale: string
    readonly notifications?: NotificationCenter
  },
) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [accounts, setAccounts] = useState<readonly ManagerAccountRecord[]>([])
  const [linkingAccountId, setLinkingAccountId] = useState<string | null>(null)
  const [linkProvider, setLinkProvider] = useState('feishu')
  const [linkCustomProvider, setLinkCustomProvider] = useState('')
  const [linkSubject, setLinkSubject] = useState('')
  const [linkDisplayName, setLinkDisplayName] = useState('')
  const [linkingBusy, setLinkingBusy] = useState(false)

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

  const loadAccounts = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/accounts', { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as { accounts: ManagerAccountRecord[] }
        setAccounts(data.accounts ?? [])
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAccounts()
  }, [loadAccounts])

  const updateAccount = async (accountId: string, patch: { role?: AccountRole; status?: 'active' | 'disabled' }) => {
    const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (res.ok) {
      const data = await res.json() as { account: ManagerAccountRecord }
      setAccounts(prev => prev.map(item => item.accountId === accountId ? data.account : item))
      notify('success', zh ? '账号状态已更新。' : 'Account updated.')
    }
  }

  const deleteAccount = async (accountId: string) => {
    const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    })
    if (res.ok) {
      setAccounts(prev => prev.filter(item => item.accountId !== accountId))
      notify('success', zh ? '账号已删除。' : 'Account deleted.')
    }
  }

  const formatIdentityProvider = (providerId: string): string => {
    if (providerId === 'feishu') return zh ? '飞书' : 'Feishu'
    if (providerId === 'wecom') return zh ? '企业微信' : 'WeCom'
    if (providerId === 'dingtalk') return zh ? '钉钉' : 'DingTalk'
    if (providerId === 'slack') return 'Slack'
    if (providerId === 'discord') return 'Discord'
    return providerId
  }

  const openLinkIdentity = (accountId: string) => {
    setLinkingAccountId(accountId)
    setLinkProvider('feishu')
    setLinkCustomProvider('')
    setLinkSubject('')
    setLinkDisplayName('')
  }

  const submitLinkIdentity = async (accountId: string) => {
    const provider = (linkProvider === 'custom' ? linkCustomProvider : linkProvider).trim().toLowerCase()
    const subject = linkSubject.trim()
    const displayName = linkDisplayName.trim()
    if (!provider || !subject) {
      notify('error', zh ? '请填写频道类型与外部身份 ID。' : 'Provider and subject are required.')
      return
    }
    setLinkingBusy(true)
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/identities`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider,
          subject,
          ...(displayName ? { displayName } : {}),
        }),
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
      const data = await res.json() as { account: ManagerAccountRecord }
      setAccounts(prev => prev.map(item => item.accountId === accountId ? data.account : item))
      setLinkingAccountId(null)
      notify('success', zh ? '频道身份已关联。' : 'Channel identity linked.')
    } finally {
      setLinkingBusy(false)
    }
  }

  const unlinkIdentity = async (accountId: string, provider: string, subject: string) => {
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
    const data = await res.json() as { account: ManagerAccountRecord }
    setAccounts(prev => prev.map(item => item.accountId === accountId ? data.account : item))
    notify('success', zh ? '已解除频道身份关联。' : 'Channel identity unlinked.')
  }

  const normalized = query.trim().toLocaleLowerCase()
  const filteredAccounts = useMemo(
    () =>
      accounts.filter(account =>
        normalized === ''
        || `${account.displayName} ${account.accountId} ${account.role} ${account.status} ${
          account.identities.map(id => `${id.providerId} ${id.subject} ${id.displayName ?? ''}`).join(' ')
        }`
          .toLocaleLowerCase()
          .includes(normalized)
      ),
    [accounts, normalized],
  )

  return (
    <section
      className="cxh-tdesign-root cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
      data-manager-accounts-page="true"
    >
      <SearchToolbar
        value={query}
        onChange={setQuery}
        placeholder={zh ? '搜索账号名称、ID、角色或频道身份…' : 'Search account name, ID, role, or identity…'}
        aria-label={zh ? '搜索账号' : 'Search accounts'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
        actions={
          <IconButton
            tag="button"
            icon="reload-plugin"
            label={zh ? '刷新账号列表' : 'Refresh accounts'}
            loading={loading}
            onClick={() => void loadAccounts()}
          />
        }
      />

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
            const roleOptions = [
              { value: 'admin', label: zh ? '管理员' : 'Admin' },
              { value: 'member', label: zh ? '成员' : 'Member' },
              { value: 'viewer', label: zh ? '只读访客' : 'Viewer' },
            ]
            const providerOptions = [
              { value: 'feishu', label: zh ? '飞书' : 'Feishu' },
              { value: 'wecom', label: zh ? '企业微信' : 'WeCom' },
              { value: 'dingtalk', label: zh ? '钉钉' : 'DingTalk' },
              { value: 'slack', label: 'Slack' },
              { value: 'discord', label: 'Discord' },
              { value: 'custom', label: zh ? '其他' : 'Custom' },
            ]
            return (
              <div
                key={account.accountId}
                className="cxacc-collection-card"
                role="listitem"
                data-account-id={account.accountId}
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
                    <code className="cxacc-field-key">{account.accountId}</code>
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
                        : (zh ? '已禁用' : 'Disabled')}
                    </span>
                  </div>
                  <div className="cxacc-identity-list">
                    {account.identities.map(identity => (
                      <span
                        key={`${identity.providerId}:${identity.subject}`}
                        className="cxacc-identity-pill"
                        data-identity-provider={identity.providerId}
                      >
                        <span>
                          {formatIdentityProvider(identity.providerId)} · {identity.subject}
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
                              onClick={() =>
                                void unlinkIdentity(account.accountId, identity.providerId, identity.subject)}
                            >
                              ×
                            </Button>
                          )
                          : null}
                      </span>
                    ))}
                    {linkingAccountId !== account.accountId
                      ? (
                        <Button
                          tag="button"
                          type="button"
                          size="small"
                          variant="text"
                          className="cxacc-identity-add-btn"
                          onClick={() => openLinkIdentity(account.accountId)}
                        >
                          {zh ? '+ 关联频道身份' : '+ Link identity'}
                        </Button>
                      )
                      : null}
                  </div>
                  {linkingAccountId === account.accountId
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
                              aria-label={zh ? '自定义频道 ID' : 'Custom provider ID'}
                              placeholder="provider"
                              value={linkCustomProvider}
                              onChange={next => setLinkCustomProvider(String(next))}
                            />
                          )
                          : null}
                        <Input
                          size="small"
                          className="cxacc-link-input"
                          aria-label={zh ? '频道身份 ID' : 'Channel subject ID'}
                          placeholder="ou_..."
                          value={linkSubject}
                          onChange={next => setLinkSubject(String(next))}
                        />
                        <Input
                          size="small"
                          className="cxacc-link-input--short"
                          aria-label={zh ? '备注名称（可选）' : 'Display name (optional)'}
                          placeholder={zh ? '备注名（可选）' : 'Name (optional)'}
                          value={linkDisplayName}
                          onChange={next => setLinkDisplayName(String(next))}
                        />
                        <Button
                          tag="button"
                          type="button"
                          size="small"
                          theme="primary"
                          disabled={linkingBusy}
                          onClick={() => void submitLinkIdentity(account.accountId)}
                        >
                          {zh ? '绑定' : 'Bind'}
                        </Button>
                        <Button
                          tag="button"
                          type="button"
                          size="small"
                          variant="text"
                          disabled={linkingBusy}
                          onClick={() => setLinkingAccountId(null)}
                        >
                          {zh ? '取消' : 'Cancel'}
                        </Button>
                      </div>
                    )
                    : null}
                </div>
                <div className="cxacc-row-controls">
                  <Select
                    size="small"
                    className="cxacc-role-select"
                    aria-label={zh ? '账号角色' : 'Account role'}
                    value={account.role}
                    options={roleOptions}
                    onChange={next => void updateAccount(account.accountId, { role: String(next) as AccountRole })}
                  />
                  {account.status === 'pending'
                    ? (
                      <Button
                        tag="button"
                        type="button"
                        size="small"
                        theme="primary"
                        onClick={() => void updateAccount(account.accountId, { status: 'active' })}
                      >
                        {zh ? '审批通过' : 'Approve'}
                      </Button>
                    )
                    : account.status === 'active'
                    ? (
                      <Button
                        tag="button"
                        type="button"
                        size="small"
                        variant="outline"
                        onClick={() => void updateAccount(account.accountId, { status: 'disabled' })}
                      >
                        {zh ? '禁用' : 'Disable'}
                      </Button>
                    )
                    : (
                      <Button
                        tag="button"
                        type="button"
                        size="small"
                        variant="outline"
                        onClick={() => void updateAccount(account.accountId, { status: 'active' })}
                      >
                        {zh ? '恢复' : 'Enable'}
                      </Button>
                    )}
                  <IconButton
                    tag="button"
                    icon="delete"
                    label={zh ? '删除' : 'Delete'}
                    onClick={() => void deleteAccount(account.accountId)}
                  />
                </div>
              </div>
            )
          })}
      </ManagerBrowseResults>
    </section>
  )
}
