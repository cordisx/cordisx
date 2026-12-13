import { useCallback, useEffect, useState } from 'react'
import { Button, Switch } from 'tdesign-react'
import type { HomeConfigAuthProviderConfig, HomeConfigWebAccess } from '../../../config/home-config-web-auth.js'
import type { AccountRole, ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import type { AuthProviderConfigFieldDescriptor, AuthProviderKind } from '../../../cli/manager-auth-providers.js'
import type { ShareRecordPublic } from '../../../cli/manager-share-store.js'
import type { NotificationCenter } from '../../notifications/model.js'

interface AuthProviderSettingsItem {
  readonly id: string
  readonly label: string
  readonly labelEn?: string
  readonly kind: AuthProviderKind
  readonly enabled: boolean
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly fields?: readonly AuthProviderConfigFieldDescriptor[]
  readonly config: HomeConfigAuthProviderConfig
}

interface AuthSettingsPayload {
  readonly webAccess: HomeConfigWebAccess
  readonly providers: readonly AuthProviderSettingsItem[]
}

function formatExpiry(expiresAt: string | null, zh: boolean): string {
  if (!expiresAt) return zh ? '永不过期' : 'Never expires'
  const diffMs = Date.parse(expiresAt) - Date.now()
  if (!Number.isFinite(diffMs) || diffMs <= 0) return zh ? '已过期' : 'Expired'
  const hours = Math.ceil(diffMs / 3_600_000)
  if (hours < 24) return zh ? `剩余 ${hours} 小时` : `${hours}h left`
  const days = Math.ceil(hours / 24)
  return zh ? `剩余 ${days} 天` : `${days}d left`
}

/** Provider-agnostic owner page for LAN/public web access, pluggable login providers, accounts, and shares. */
export function AccountsPage(
  { locale, notifications }: {
    readonly locale: string
    readonly notifications?: NotificationCenter
  },
) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [copiedProviderId, setCopiedProviderId] = useState<string | null>(null)
  const [webAccess, setWebAccess] = useState<HomeConfigWebAccess>({
    enabled: false,
    bindHost: '0.0.0.0',
    port: 19646,
  })
  const [providers, setProviders] = useState<readonly AuthProviderSettingsItem[]>([])
  const [providerDrafts, setProviderDrafts] = useState<Record<string, Record<string, unknown>>>({})
  const [accounts, setAccounts] = useState<readonly ManagerAccountRecord[]>([])
  const [shares, setShares] = useState<readonly ShareRecordPublic[]>([])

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

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [settingsRes, accountsRes, sharesRes] = await Promise.all([
        fetch('/api/auth/settings', { credentials: 'same-origin' }),
        fetch('/api/accounts', { credentials: 'same-origin' }),
        fetch('/api/shares', { credentials: 'same-origin' }),
      ])
      if (settingsRes.ok) {
        const data = await settingsRes.json() as AuthSettingsPayload
        setWebAccess(data.webAccess ?? { enabled: false, bindHost: '0.0.0.0', port: 19646 })
        const list = data.providers ?? []
        setProviders(list)
        const drafts: Record<string, Record<string, unknown>> = {}
        for (const provider of list) {
          drafts[provider.id] = { ...provider.config, enabled: provider.enabled }
        }
        setProviderDrafts(drafts)
      }
      if (accountsRes.ok) {
        const data = await accountsRes.json() as { accounts: ManagerAccountRecord[] }
        setAccounts(data.accounts ?? [])
      }
      if (sharesRes.ok) {
        const data = await sharesRes.json() as { shares: ShareRecordPublic[] }
        setShares(data.shares ?? [])
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const updateProviderField = (providerId: string, key: string, value: unknown) => {
    setProviderDrafts(prev => ({
      ...prev,
      [providerId]: {
        ...(prev[providerId] ?? {}),
        [key]: value,
      },
    }))
  }

  const saveSettings = async () => {
    setSaving(true)
    try {
      const res = await fetch('/api/auth/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          webAccess: {
            enabled: Boolean(webAccess.enabled),
            ...(webAccess.bindHost?.trim() ? { bindHost: webAccess.bindHost.trim() } : {}),
            ...(typeof webAccess.port === 'number' && Number.isInteger(webAccess.port) ? { port: webAccess.port } : {}),
            ...(webAccess.publicOrigin?.trim() ? { publicOrigin: webAccess.publicOrigin.trim() } : {}),
          },
          providers: providerDrafts,
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '保存失败，请检查配置格式。' : 'Failed to save settings.'))
        return
      }
      const saved = await res.json() as AuthSettingsPayload
      if (Array.isArray(saved.providers)) setProviders(saved.providers)
      notify('success', zh ? '访问与登录配置已保存。' : 'Access and login settings saved.')
    } finally {
      setSaving(false)
    }
  }

  const copyCallback = async (providerId: string, callbackUrl: string) => {
    try {
      await navigator.clipboard.writeText(callbackUrl)
      setCopiedProviderId(providerId)
      setTimeout(() => setCopiedProviderId(prev => prev === providerId ? null : prev), 1800)
    } catch {
      notify('error', zh ? '复制失败，请手动复制。' : 'Copy failed.')
    }
  }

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

  const revokeShare = async (shareId: string) => {
    const res = await fetch(`/api/shares/${encodeURIComponent(shareId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    })
    if (res.ok) {
      setShares(prev => prev.filter(item => item.shareId !== shareId))
      notify('success', zh ? '分享链接已撤销，访客会话已断开。' : 'Share revoked.')
    }
  }

  if (loading) {
    return (
      <section className="cxr-page cxacc-page" data-manager-accounts-page="true">
        <div className="cxacc-empty" role="status">{zh ? '正在读取账号与分享配置…' : 'Loading accounts & shares…'}</div>
      </section>
    )
  }

  return (
    <section className="cxr-page cxacc-page" data-manager-accounts-page="true">
      <section className="cxacc-section" data-accounts-section="web-access">
        <header className="cxacc-section-header">
          <div>
            <h2 className="cxacc-section-title">{zh ? '对外访问 / 分享入口' : 'Public / LAN Web Access'}</h2>
            <p className="cxacc-section-desc">
              {zh
                ? '配置局域网或反向代理对外访问地址；非本机回环请求始终要求已启用的账号登录或有效分享链接。'
                : 'Configure LAN or reverse-proxy access. Non-loopback clients must authenticate or redeem a share link.'}
            </p>
          </div>
          <Switch
            value={Boolean(webAccess.enabled)}
            onChange={checked => setWebAccess(prev => ({ ...prev, enabled: Boolean(checked) }))}
          />
        </header>
        <div className="cxacc-grid">
          <label className="cxacc-field">
            <span className="cxacc-label">{zh ? '监听地址 (bindHost)' : 'Bind host'}</span>
            <input
              className="cxacc-input"
              value={webAccess.bindHost ?? '0.0.0.0'}
              placeholder="0.0.0.0"
              onChange={event => setWebAccess(prev => ({ ...prev, bindHost: event.target.value }))}
            />
          </label>
          <label className="cxacc-field">
            <span className="cxacc-label">{zh ? '监听端口 (port)' : 'Port'}</span>
            <input
              className="cxacc-input"
              type="number"
              min={1}
              max={65535}
              value={webAccess.port ?? 19646}
              onChange={event => {
                const parsed = Number(event.target.value)
                if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
                  setWebAccess(prev => ({ ...prev, port: parsed }))
                }
              }}
            />
          </label>
          <label className="cxacc-field cxacc-field-full">
            <span className="cxacc-label">{zh ? '对外访问根地址 (publicOrigin)' : 'Public origin'}</span>
            <input
              className="cxacc-input"
              value={webAccess.publicOrigin ?? ''}
              placeholder="http://10.37.51.228:19646"
              onChange={event => setWebAccess(prev => ({ ...prev, publicOrigin: event.target.value }))}
            />
          </label>
        </div>
      </section>

      <section className="cxacc-section" data-accounts-section="auth-providers">
        <header className="cxacc-section-header">
          <div>
            <h2 className="cxacc-section-title">{zh ? '可扩展登录方式' : 'Pluggable Login Providers'}</h2>
            <p className="cxacc-section-desc">
              {zh
                ? '按需启用已注册的认证插件；外部新用户默认进入待审批状态，不会自动授予管理员权限。'
                : 'Enable registered auth providers on demand. New visitors default to pending approval.'}
            </p>
          </div>
        </header>
        {providers.length === 0
          ? <div className="cxacc-empty">{zh ? '当前未注册任何外部登录插件。' : 'No auth providers registered.'}</div>
          : (
            <div className="cxacc-list">
              {providers.map(provider => {
                const draft = providerDrafts[provider.id] ?? {}
                const enabled = Boolean(draft.enabled)
                return (
                  <div key={provider.id} className="cxacc-row" data-auth-provider-card={provider.id}>
                    <div className="cxacc-row-main">
                      <div className="cxacc-row-title">
                        <span>{zh ? provider.label : (provider.labelEn ?? provider.label)}</span>
                        <span className="cxacc-badge cxacc-badge-live">{provider.kind.toUpperCase()}</span>
                        <span
                          className={`cxacc-badge ${
                            provider.configured ? 'cxacc-badge-active' : 'cxacc-badge-pending'
                          }`}
                        >
                          {provider.configured ? (zh ? '已就绪' : 'Ready') : (zh ? '待配置' : 'Needs config')}
                        </span>
                      </div>
                      {(zh ? provider.summary : (provider.summaryEn ?? provider.summary))
                        ? (
                          <p className="cxacc-section-desc">
                            {zh ? provider.summary : (provider.summaryEn ?? provider.summary)}
                          </p>
                        )
                        : null}
                      {provider.callbackUrl
                        ? (
                          <div className="cxacc-callback-box">
                            <code className="cxacc-callback-url" data-auth-callback-url={provider.id}>
                              {provider.callbackUrl}
                            </code>
                            <Button
                              size="small"
                              variant="outline"
                              onClick={() => void copyCallback(provider.id, provider.callbackUrl!)}
                            >
                              {copiedProviderId === provider.id ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}
                            </Button>
                          </div>
                        )
                        : null}
                      {enabled && provider.fields && provider.fields.length > 0
                        ? (
                          <div className="cxacc-grid">
                            {provider.fields.map(field =>
                              field.type === 'boolean'
                                ? (
                                  <div key={field.key} className="cxacc-toggle-row cxacc-field-full">
                                    <div className="cxacc-toggle-copy">
                                      <span className="cxacc-label">
                                        {zh ? field.label : (field.labelEn ?? field.label)}
                                      </span>
                                      {(zh ? field.description : (field.descriptionEn ?? field.description))
                                        ? (
                                          <span className="cxacc-section-desc">
                                            {zh ? field.description : (field.descriptionEn ?? field.description)}
                                          </span>
                                        )
                                        : null}
                                    </div>
                                    <Switch
                                      value={draft[field.key] !== false}
                                      onChange={checked =>
                                        updateProviderField(provider.id, field.key, Boolean(checked))}
                                    />
                                  </div>
                                )
                                : (
                                  <label key={field.key} className="cxacc-field">
                                    <span className="cxacc-label">
                                      {zh ? field.label : (field.labelEn ?? field.label)}
                                    </span>
                                    <input
                                      className="cxacc-input"
                                      value={typeof draft[field.key] === 'string' ? draft[field.key] as string : ''}
                                      placeholder={field.placeholder ?? ''}
                                      onChange={event =>
                                        updateProviderField(provider.id, field.key, event.target.value)}
                                    />
                                  </label>
                                )
                            )}
                          </div>
                        )
                        : null}
                    </div>
                    <div className="cxacc-row-controls">
                      <Switch
                        value={enabled}
                        onChange={checked => updateProviderField(provider.id, 'enabled', Boolean(checked))}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        <div className="cxacc-actions">
          <Button theme="primary" loading={saving} onClick={() => void saveSettings()}>
            {zh ? '保存配置' : 'Save settings'}
          </Button>
        </div>
      </section>

      <section className="cxacc-section" data-accounts-section="accounts-list">
        <header className="cxacc-section-header">
          <div>
            <h2 className="cxacc-section-title">{zh ? '账号管理' : 'Accounts'}</h2>
            <p className="cxacc-section-desc">
              {zh
                ? '审批新用户的注册申请，调整角色或禁用账号。'
                : 'Approve pending users, change roles, or disable accounts.'}
            </p>
          </div>
        </header>
        {accounts.length === 0
          ? <div className="cxacc-empty">{zh ? '暂无已注册的账号。' : 'No registered accounts yet.'}</div>
          : (
            <div className="cxacc-list">
              {accounts.map(account => (
                <div key={account.accountId} className="cxacc-row" data-account-id={account.accountId}>
                  <div className="cxacc-row-main">
                    <div className="cxacc-row-title">
                      <span>{account.displayName}</span>
                      <span className={`cxacc-badge cxacc-badge-${account.status}`}>
                        {account.status === 'active'
                          ? (zh ? '已启用' : 'Active')
                          : account.status === 'pending'
                          ? (zh ? '待审批' : 'Pending')
                          : (zh ? '已禁用' : 'Disabled')}
                      </span>
                    </div>
                    <div className="cxacc-row-meta">
                      {account.identities.length > 0
                        ? account.identities.map(id =>
                          `${id.providerId}:${id.subject}`
                        ).join(' · ')
                        : account.accountId}
                    </div>
                  </div>
                  <div className="cxacc-row-controls">
                    <select
                      className="cxacc-select"
                      aria-label={zh ? '账号角色' : 'Account role'}
                      value={account.role}
                      onChange={event =>
                        void updateAccount(account.accountId, { role: event.target.value as AccountRole })}
                    >
                      <option value="admin">{zh ? '管理员' : 'Admin'}</option>
                      <option value="member">{zh ? '成员' : 'Member'}</option>
                      <option value="viewer">{zh ? '只读访客' : 'Viewer'}</option>
                    </select>
                    {account.status === 'pending'
                      ? (
                        <Button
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
                          size="small"
                          variant="outline"
                          onClick={() => void updateAccount(account.accountId, { status: 'disabled' })}
                        >
                          {zh ? '禁用' : 'Disable'}
                        </Button>
                      )
                      : (
                        <Button
                          size="small"
                          variant="outline"
                          onClick={() => void updateAccount(account.accountId, { status: 'active' })}
                        >
                          {zh ? '恢复' : 'Enable'}
                        </Button>
                      )}
                    <Button
                      size="small"
                      theme="danger"
                      variant="text"
                      onClick={() =>
                        void deleteAccount(account.accountId)}
                    >
                      {zh ? '删除' : 'Delete'}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
      </section>

      <section className="cxacc-section" data-accounts-section="shares-list">
        <header className="cxacc-section-header">
          <div>
            <h2 className="cxacc-section-title">{zh ? '已生效的匿名分享链接' : 'Active Anonymous Share Links'}</h2>
            <p className="cxacc-section-desc">
              {zh
                ? '撤销链接将立即断开正在查看该分享的访客会话与实时流。'
                : 'Revoking a link immediately evicts active guest sessions.'}
            </p>
          </div>
        </header>
        {shares.length === 0
          ? <div className="cxacc-empty">{zh ? '暂无生效中的匿名分享链接。' : 'No active anonymous share links.'}</div>
          : (
            <div className="cxacc-list">
              {shares.map(share => (
                <div key={share.shareId} className="cxacc-row" data-share-id={share.shareId}>
                  <div className="cxacc-row-main">
                    <div className="cxacc-row-title">
                      <span>{share.title || `${share.providerId}::${share.remoteSessionId}`}</span>
                      <span className="cxacc-badge cxacc-badge-live">
                        {share.allowLiveStream ? (zh ? '实时' : 'Live') : (zh ? '静态' : 'Static')}
                      </span>
                      <span className="cxacc-badge cxacc-badge-active">{formatExpiry(share.expiresAt, zh)}</span>
                    </div>
                    <div className="cxacc-row-meta">
                      {share.providerId}::{share.remoteSessionId} · {share.shareId}
                    </div>
                  </div>
                  <div className="cxacc-row-controls">
                    <Button
                      size="small"
                      theme="danger"
                      variant="outline"
                      onClick={() => void revokeShare(share.shareId)}
                    >
                      {zh ? '撤销' : 'Revoke'}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
      </section>
    </section>
  )
}
