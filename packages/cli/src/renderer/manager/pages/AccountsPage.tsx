import { useCallback, useEffect, useState } from 'react'
import { Button, Switch } from 'tdesign-react'
import type { HomeConfigFeishuAuth, HomeConfigWebAccess } from '../../../config/home-config-web-auth.js'
import type { AccountRole, ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import type { ShareRecordPublic } from '../../../cli/manager-share-store.js'
import type { NotificationCenter } from '../../notifications/model.js'

interface AuthSettingsPayload {
  readonly webAccess: HomeConfigWebAccess
  readonly feishu: HomeConfigFeishuAuth
  readonly callbackUrl: string
  readonly channelFeishuAvailable: boolean
  readonly channelFeishuAppId: string | null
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

/** Owner management page for LAN/public web access, Feishu OAuth, accounts, and anonymous shares. */
export function AccountsPage(
  { locale, notifications }: {
    readonly locale: string
    readonly notifications?: NotificationCenter
  },
) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [copiedCallback, setCopiedCallback] = useState(false)
  const [webAccess, setWebAccess] = useState<HomeConfigWebAccess>({
    enabled: false,
    bindHost: '0.0.0.0',
    port: 19646,
  })
  const [feishu, setFeishu] = useState<HomeConfigFeishuAuth>({
    enabled: false,
    useChannelFeishuApp: true,
    allowSelfRegistration: true,
    bootstrapFirstFeishuAdmin: false,
  })
  const [callbackUrl, setCallbackUrl] = useState('')
  const [channelFeishuAppId, setChannelFeishuAppId] = useState<string | null>(null)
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
        setFeishu(data.feishu ?? { enabled: false, useChannelFeishuApp: true, allowSelfRegistration: true })
        setCallbackUrl(data.callbackUrl ?? '')
        setChannelFeishuAppId(data.channelFeishuAppId ?? null)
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
          feishu: {
            enabled: Boolean(feishu.enabled),
            useChannelFeishuApp: feishu.useChannelFeishuApp !== false,
            ...(feishu.appId?.trim() ? { appId: feishu.appId.trim() } : {}),
            ...(feishu.appSecretEnv?.trim() ? { appSecretEnv: feishu.appSecretEnv.trim() } : {}),
            allowSelfRegistration: feishu.allowSelfRegistration !== false,
            bootstrapFirstFeishuAdmin: Boolean(feishu.bootstrapFirstFeishuAdmin),
          },
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '保存失败，请检查配置格式。' : 'Failed to save settings.'))
        return
      }
      const saved = await res.json() as { callbackUrl?: string }
      if (saved.callbackUrl) setCallbackUrl(saved.callbackUrl)
      notify('success', zh ? '访问与登录配置已保存。' : 'Access and login settings saved.')
    } finally {
      setSaving(false)
    }
  }

  const copyCallback = async () => {
    if (!callbackUrl) return
    try {
      await navigator.clipboard.writeText(callbackUrl)
      setCopiedCallback(true)
      setTimeout(() => setCopiedCallback(false), 1800)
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
                ? '配置局域网或反向代理对外访问地址；非本机回环请求始终要求飞书登录或有效分享链接。'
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

      <section className="cxacc-section" data-accounts-section="feishu-oauth">
        <header className="cxacc-section-header">
          <div>
            <h2 className="cxacc-section-title">{zh ? '飞书 OAuth 登录 / 注册' : 'Feishu OAuth Login'}</h2>
            <p className="cxacc-section-desc">
              {zh
                ? '启用后，外部访客可通过飞书扫码或授权登录，新用户默认进入待审批状态。'
                : 'Allow users to sign in with Feishu. New visitors require admin approval by default.'}
            </p>
          </div>
          <Switch
            value={Boolean(feishu.enabled)}
            onChange={checked => setFeishu(prev => ({ ...prev, enabled: Boolean(checked) }))}
          />
        </header>
        <div className="cxacc-toggle-row">
          <div className="cxacc-toggle-copy">
            <span className="cxacc-label">{zh ? '使用现有飞书机器人应用' : 'Use existing Feishu channel app'}</span>
            <span className="cxacc-section-desc">
              {channelFeishuAppId
                ? (zh
                  ? `已检测到应用 ${channelFeishuAppId}（密钥仅在服务端读取）`
                  : `Detected app ${channelFeishuAppId}`)
                : (zh ? '未检测到渠道飞书应用，可手动填写 App ID 与密钥环境变量。' : 'No channel Feishu app detected.')}
            </span>
          </div>
          <Switch
            value={feishu.useChannelFeishuApp !== false}
            onChange={checked => setFeishu(prev => ({ ...prev, useChannelFeishuApp: Boolean(checked) }))}
          />
        </div>
        {feishu.useChannelFeishuApp === false
          ? (
            <div className="cxacc-grid">
              <label className="cxacc-field">
                <span className="cxacc-label">Feishu App ID</span>
                <input
                  className="cxacc-input"
                  value={feishu.appId ?? ''}
                  placeholder="cli_xxxxxxxx"
                  onChange={event => setFeishu(prev => ({ ...prev, appId: event.target.value }))}
                />
              </label>
              <label className="cxacc-field">
                <span className="cxacc-label">{zh ? 'App Secret 环境变量名' : 'App Secret env var'}</span>
                <input
                  className="cxacc-input"
                  value={feishu.appSecretEnv ?? ''}
                  placeholder="FEISHU_OAUTH_APP_SECRET"
                  onChange={event => setFeishu(prev => ({ ...prev, appSecretEnv: event.target.value }))}
                />
              </label>
            </div>
          )
          : null}
        <div className="cxacc-field">
          <span className="cxacc-label">
            {zh ? '飞书开放平台重定向 URL (Callback URL)' : 'Feishu OAuth Callback URL'}
          </span>
          <div className="cxacc-callback-box">
            <code className="cxacc-callback-url" data-feishu-callback-url="true">{callbackUrl}</code>
            <Button size="small" variant="outline" onClick={() => void copyCallback()}>
              {copiedCallback ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}
            </Button>
          </div>
        </div>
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
          ? <div className="cxacc-empty">{zh ? '暂无已注册的飞书账号。' : 'No registered accounts yet.'}</div>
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
                      {account.feishu?.openId ?? account.accountId}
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
