import { useCallback, useEffect, useState } from 'react'
import type { HomeConfigAuthProviderConfig, HomeConfigWebAccess } from '../../../config/home-config-web-auth.js'
import type { AccountRole, ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import type { AuthProviderConfigFieldDescriptor, AuthProviderKind } from '../../../cli/manager-auth-providers.js'
import type { ShareRecordWithUrl } from '../../../cli/manager-share-store.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { writeTextToClipboard } from '../clipboard.js'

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

function AccountsSwitch({
  checked,
  ariaLabel,
  onChange,
}: {
  readonly checked: boolean
  readonly ariaLabel: string
  readonly onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      className="cxacc-switch"
      data-checked={checked ? 'true' : 'false'}
      onClick={() => onChange(!checked)}
    >
      <span className="cxacc-switch-thumb" aria-hidden="true" />
    </button>
  )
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
  const [copiedShareId, setCopiedShareId] = useState<string | null>(null)
  const [copiedShareJsonId, setCopiedShareJsonId] = useState<string | null>(null)
  const [webAccess, setWebAccess] = useState<HomeConfigWebAccess>({
    enabled: false,
    bindHost: '0.0.0.0',
    port: 19646,
  })
  const [providers, setProviders] = useState<readonly AuthProviderSettingsItem[]>([])
  const [providerDrafts, setProviderDrafts] = useState<Record<string, Record<string, unknown>>>({})
  const [accounts, setAccounts] = useState<readonly ManagerAccountRecord[]>([])
  const [shares, setShares] = useState<readonly ShareRecordWithUrl[]>([])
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
        const data = await sharesRes.json() as { shares: ShareRecordWithUrl[] }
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
    const copied = await writeTextToClipboard(callbackUrl)
    if (copied) {
      setCopiedProviderId(providerId)
      setTimeout(() => setCopiedProviderId(prev => prev === providerId ? null : prev), 1800)
    } else {
      notify('error', zh ? '复制失败，请手动复制。' : 'Copy failed.')
    }
  }

  const copyShareUrl = async (shareId: string, shareUrl: string) => {
    const copied = await writeTextToClipboard(shareUrl)
    if (copied) {
      setCopiedShareId(shareId)
      setTimeout(() => setCopiedShareId(prev => prev === shareId ? null : prev), 1800)
    } else {
      notify('error', zh ? '复制分享链接失败，请手动复制。' : 'Failed to copy share link.')
    }
  }

  const copyShareJsonUrl = async (shareId: string, jsonUrl: string) => {
    const copied = await writeTextToClipboard(jsonUrl)
    if (copied) {
      setCopiedShareJsonId(shareId)
      setTimeout(() => setCopiedShareJsonId(prev => prev === shareId ? null : prev), 1800)
    } else {
      notify('error', zh ? '复制 JSON 链接失败，请手动复制。' : 'Failed to copy JSON link.')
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
        <div className="cxacc-loading-card" role="status">
          {zh ? '正在读取账号与分享配置…' : 'Loading accounts & shares…'}
        </div>
      </section>
    )
  }

  return (
    <section className="cxr-page cxacc-page" data-manager-accounts-page="true">
      <section className="cxacc-section" data-accounts-section="web-access">
        <header className="cxacc-section-header">
          <div className="cxacc-section-title-group">
            <span className="cxacc-section-icon" aria-hidden="true">
              <HostIcon token="routes" size={14} />
            </span>
            <h2>{zh ? '对外访问 / 分享入口' : 'Public / LAN Web Access'}</h2>
          </div>
          <p className="cxacc-section-desc">
            {zh
              ? '配置局域网或反向代理对外访问地址；非本机回环请求始终要求已启用的账号登录或有效分享链接。'
              : 'Configure LAN or reverse-proxy access. Non-loopback clients must authenticate or redeem a share link.'}
          </p>
        </header>

        <div className="cxacc-card">
          <div className="cxacc-setting-row cxacc-setting-row--toggle">
            <div className="cxacc-row-copy">
              <span className="cxacc-field-label">
                {zh ? '启用对外访问与分享入口' : 'Enable public / LAN access'}
              </span>
              <span className="cxacc-field-help">
                {zh
                  ? '开启后监听下方地址，用于局域网协作登录或匿名分享只读访问。'
                  : 'Listen on the address below for LAN sign-in and anonymous share links.'}
              </span>
            </div>
            <div className="cxacc-control-seat cxacc-control-seat--compact">
              <AccountsSwitch
                checked={Boolean(webAccess.enabled)}
                ariaLabel={zh ? '启用对外访问与分享入口' : 'Enable public / LAN access'}
                onChange={checked => setWebAccess(prev => ({ ...prev, enabled: checked }))}
              />
            </div>
          </div>

          <div className="cxacc-setting-row">
            <div className="cxacc-row-copy">
              <label htmlFor="cxacc-bind-host" className="cxacc-field-label">
                {zh ? '监听地址' : 'Bind host'}
                <code className="cxacc-field-key">bindHost</code>
              </label>
              <span className="cxacc-field-help">
                {zh ? '默认 0.0.0.0 表示监听所有局域网网卡。' : 'Use 0.0.0.0 to bind on all LAN interfaces.'}
              </span>
            </div>
            <div className="cxacc-control-seat">
              <input
                id="cxacc-bind-host"
                className="cxacc-input"
                value={webAccess.bindHost ?? '0.0.0.0'}
                placeholder="0.0.0.0"
                onChange={event => setWebAccess(prev => ({ ...prev, bindHost: event.target.value }))}
              />
            </div>
          </div>

          <div className="cxacc-setting-row">
            <div className="cxacc-row-copy">
              <label htmlFor="cxacc-port" className="cxacc-field-label">
                {zh ? '监听端口' : 'Port'}
                <code className="cxacc-field-key">port</code>
              </label>
              <span className="cxacc-field-help">
                {zh ? '对外服务监听端口（1 – 65535）。' : 'Listening TCP port (1 – 65535).'}
              </span>
            </div>
            <div className="cxacc-control-seat cxacc-control-seat--compact">
              <input
                id="cxacc-port"
                className="cxacc-input cxacc-input--port"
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
            </div>
          </div>

          <div className="cxacc-setting-row">
            <div className="cxacc-row-copy">
              <label htmlFor="cxacc-public-origin" className="cxacc-field-label">
                {zh ? '对外访问根地址' : 'Public origin'}
                <code className="cxacc-field-key">publicOrigin</code>
              </label>
              <span className="cxacc-field-help">
                {zh
                  ? '用于生成 OAuth 回调与分享链接的完整外部访问地址。'
                  : 'External base URL used for OAuth callbacks and share links.'}
              </span>
            </div>
            <div className="cxacc-control-seat">
              <input
                id="cxacc-public-origin"
                className="cxacc-input"
                value={webAccess.publicOrigin ?? ''}
                placeholder="http://10.37.51.228:19646"
                onChange={event => setWebAccess(prev => ({ ...prev, publicOrigin: event.target.value }))}
              />
            </div>
          </div>
        </div>
      </section>

      <section className="cxacc-section" data-accounts-section="auth-providers">
        <header className="cxacc-section-header">
          <div className="cxacc-section-title-group">
            <span className="cxacc-section-icon" aria-hidden="true">
              <HostIcon token="permissions" size={14} />
            </span>
            <h2>{zh ? '可扩展登录方式' : 'Pluggable Login Providers'}</h2>
          </div>
          <p className="cxacc-section-desc">
            {zh
              ? '按需启用已注册的认证插件；外部新用户默认进入待审批状态，不会自动授予管理员权限。'
              : 'Enable registered auth providers on demand. New visitors default to pending approval.'}
          </p>
        </header>

        {providers.length === 0
          ? (
            <div className="cxacc-empty-card">
              <span className="cxacc-empty-icon" aria-hidden="true">
                <HostIcon token="permissions" size={15} />
              </span>
              <p className="cxacc-empty-text">
                {zh ? '当前未注册任何外部登录插件。' : 'No auth providers registered.'}
              </p>
            </div>
          )
          : (
            <div className="cxacc-provider-stack">
              {providers.map(provider => {
                const draft = providerDrafts[provider.id] ?? {}
                const enabled = Boolean(draft.enabled)
                const providerLabel = zh ? provider.label : (provider.labelEn ?? provider.label)
                const providerSummary = zh ? provider.summary : (provider.summaryEn ?? provider.summary)
                return (
                  <div key={provider.id} className="cxacc-card" data-auth-provider-card={provider.id}>
                    <div className="cxacc-setting-row cxacc-setting-row--toggle">
                      <div className="cxacc-row-copy">
                        <div className="cxacc-title-line">
                          <span className="cxacc-field-label">{providerLabel}</span>
                          <span className="cxacc-pill" data-tone="neutral">{provider.kind.toUpperCase()}</span>
                          <span className="cxacc-pill" data-tone={provider.configured ? 'success' : 'warning'}>
                            {provider.configured ? (zh ? '已就绪' : 'Ready') : (zh ? '待配置' : 'Needs config')}
                          </span>
                        </div>
                        {providerSummary ? <span className="cxacc-field-help">{providerSummary}</span> : null}
                      </div>
                      <div className="cxacc-control-seat cxacc-control-seat--compact">
                        <AccountsSwitch
                          checked={enabled}
                          ariaLabel={zh ? `启用 ${providerLabel}` : `Enable ${providerLabel}`}
                          onChange={checked => updateProviderField(provider.id, 'enabled', checked)}
                        />
                      </div>
                    </div>

                    {provider.callbackUrl
                      ? (
                        <div className="cxacc-setting-row cxacc-setting-row--callback">
                          <div className="cxacc-row-copy">
                            <span className="cxacc-field-label">{zh ? '回调地址' : 'Callback URL'}</span>
                            <span className="cxacc-field-help">
                              {zh
                                ? '请在认证平台应用后台将此 URL 添加至重定向白名单。'
                                : 'Add this redirect URI in your auth provider console.'}
                            </span>
                          </div>
                          <div className="cxacc-control-seat">
                            <div className="cxacc-callback-box">
                              <code className="cxacc-callback-url" data-auth-callback-url={provider.id}>
                                {provider.callbackUrl}
                              </code>
                              <button
                                type="button"
                                className="cxacc-btn cxacc-btn-ghost cxacc-copy-btn"
                                onClick={() => void copyCallback(provider.id, provider.callbackUrl!)}
                              >
                                <HostIcon token="copy" size={14} />
                                <span>
                                  {copiedProviderId === provider.id
                                    ? (zh ? '已复制' : 'Copied')
                                    : (zh ? '复制' : 'Copy')}
                                </span>
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                      : null}

                    {enabled && provider.fields && provider.fields.length > 0
                      ? provider.fields.map(field => {
                        const fieldLabel = zh ? field.label : (field.labelEn ?? field.label)
                        const fieldDesc = zh ? field.description : (field.descriptionEn ?? field.description)
                        const inputId = `cxacc-provider-${provider.id}-${field.key}`
                        return field.type === 'boolean'
                          ? (
                            <div key={field.key} className="cxacc-setting-row cxacc-setting-row--toggle">
                              <div className="cxacc-row-copy">
                                <span className="cxacc-field-label">{fieldLabel}</span>
                                {fieldDesc ? <span className="cxacc-field-help">{fieldDesc}</span> : null}
                              </div>
                              <div className="cxacc-control-seat cxacc-control-seat--compact">
                                <AccountsSwitch
                                  checked={draft[field.key] !== false}
                                  ariaLabel={fieldLabel}
                                  onChange={checked => updateProviderField(provider.id, field.key, checked)}
                                />
                              </div>
                            </div>
                          )
                          : (
                            <div key={field.key} className="cxacc-setting-row">
                              <div className="cxacc-row-copy">
                                <label htmlFor={inputId} className="cxacc-field-label">{fieldLabel}</label>
                                {fieldDesc ? <span className="cxacc-field-help">{fieldDesc}</span> : null}
                              </div>
                              <div className="cxacc-control-seat">
                                <input
                                  id={inputId}
                                  className="cxacc-input"
                                  value={typeof draft[field.key] === 'string' ? draft[field.key] as string : ''}
                                  placeholder={field.placeholder ?? ''}
                                  onChange={event => updateProviderField(provider.id, field.key, event.target.value)}
                                />
                              </div>
                            </div>
                          )
                      })
                      : null}
                  </div>
                )
              })}
            </div>
          )}

        <div className="cxacc-footer-actions">
          <button
            type="button"
            className="cxacc-btn cxacc-btn-primary"
            disabled={saving}
            onClick={() => void saveSettings()}
          >
            <HostIcon token="save-configuration" size={14} />
            <span>{saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存配置' : 'Save settings')}</span>
          </button>
        </div>
      </section>

      <section className="cxacc-section" data-accounts-section="accounts-list">
        <header className="cxacc-section-header">
          <div className="cxacc-section-title-group">
            <span className="cxacc-section-icon" aria-hidden="true">
              <HostIcon token="host:people" surfaceToken="host:people" size={14} />
            </span>
            <h2>{zh ? '账号管理' : 'Accounts'}</h2>
          </div>
          <p className="cxacc-section-desc">
            {zh
              ? '审批新用户的注册申请，调整角色或禁用账号。'
              : 'Approve pending users, change roles, or disable accounts.'}
          </p>
        </header>

        {accounts.length === 0
          ? (
            <div className="cxacc-empty-card">
              <span className="cxacc-empty-icon" aria-hidden="true">
                <HostIcon token="host:people" surfaceToken="host:people" size={15} />
              </span>
              <p className="cxacc-empty-text">
                {zh ? '暂无已注册的账号。' : 'No registered accounts yet.'}
              </p>
            </div>
          )
          : (
            <div className="cxacc-card">
              {accounts.map(account => (
                <div key={account.accountId} className="cxacc-list-row" data-account-id={account.accountId}>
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
                              <button
                                type="button"
                                className="cxacc-identity-remove"
                                aria-label={zh
                                  ? `解除关联 ${identity.providerId} ${identity.subject}`
                                  : `Unlink ${identity.providerId} ${identity.subject}`}
                                onClick={() =>
                                  void unlinkIdentity(account.accountId, identity.providerId, identity.subject)}
                              >
                                ×
                              </button>
                            )
                            : null}
                        </span>
                      ))}
                      {linkingAccountId !== account.accountId
                        ? (
                          <button
                            type="button"
                            className="cxacc-btn cxacc-btn-ghost cxacc-identity-add-btn"
                            onClick={() => openLinkIdentity(account.accountId)}
                          >
                            {zh ? '+ 关联频道身份' : '+ Link identity'}
                          </button>
                        )
                        : null}
                    </div>
                    {linkingAccountId === account.accountId
                      ? (
                        <div className="cxacc-identity-form" data-link-identity-form={account.accountId}>
                          <span className="cxacc-select-wrap">
                            <select
                              className="cxacc-select cxacc-identity-select"
                              aria-label={zh ? '频道类型' : 'Channel provider'}
                              value={linkProvider}
                              onChange={event => setLinkProvider(event.target.value)}
                            >
                              <option value="feishu">{zh ? '飞书' : 'Feishu'}</option>
                              <option value="wecom">{zh ? '企业微信' : 'WeCom'}</option>
                              <option value="dingtalk">{zh ? '钉钉' : 'DingTalk'}</option>
                              <option value="slack">Slack</option>
                              <option value="discord">Discord</option>
                              <option value="custom">{zh ? '其他' : 'Custom'}</option>
                            </select>
                            <span className="cxacc-select-chevron" aria-hidden="true">
                              <HostIcon token="marketplace-source-move-down" size={13} />
                            </span>
                          </span>
                          {linkProvider === 'custom'
                            ? (
                              <input
                                className="cxacc-input cxacc-identity-input--short"
                                aria-label={zh ? '自定义频道 ID' : 'Custom provider ID'}
                                placeholder="provider"
                                value={linkCustomProvider}
                                onChange={event => setLinkCustomProvider(event.target.value)}
                              />
                            )
                            : null}
                          <input
                            className="cxacc-input cxacc-identity-input"
                            aria-label={zh ? '频道身份 ID' : 'Channel subject ID'}
                            placeholder="ou_..."
                            value={linkSubject}
                            onChange={event =>
                              setLinkSubject(event.target.value)}
                          />
                          <input
                            className="cxacc-input cxacc-identity-input--short"
                            aria-label={zh ? '备注名称（可选）' : 'Display name (optional)'}
                            placeholder={zh ? '备注名（可选）' : 'Name (optional)'}
                            value={linkDisplayName}
                            onChange={event =>
                              setLinkDisplayName(event.target.value)}
                          />
                          <button
                            type="button"
                            className="cxacc-btn cxacc-btn-primary cxacc-btn-compact"
                            disabled={linkingBusy}
                            onClick={() =>
                              void submitLinkIdentity(account.accountId)}
                          >
                            {zh ? '绑定' : 'Bind'}
                          </button>
                          <button
                            type="button"
                            className="cxacc-btn cxacc-btn-ghost cxacc-btn-compact"
                            disabled={linkingBusy}
                            onClick={() => setLinkingAccountId(null)}
                          >
                            {zh ? '取消' : 'Cancel'}
                          </button>
                        </div>
                      )
                      : null}
                  </div>
                  <div className="cxacc-row-controls">
                    <span className="cxacc-select-wrap">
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
                      <span className="cxacc-select-chevron" aria-hidden="true">
                        <HostIcon token="marketplace-source-move-down" size={13} />
                      </span>
                    </span>
                    {account.status === 'pending'
                      ? (
                        <button
                          type="button"
                          className="cxacc-btn cxacc-btn-primary cxacc-btn-compact"
                          onClick={() => void updateAccount(account.accountId, { status: 'active' })}
                        >
                          {zh ? '审批通过' : 'Approve'}
                        </button>
                      )
                      : account.status === 'active'
                      ? (
                        <button
                          type="button"
                          className="cxacc-btn cxacc-btn-secondary cxacc-btn-compact"
                          onClick={() => void updateAccount(account.accountId, { status: 'disabled' })}
                        >
                          {zh ? '禁用' : 'Disable'}
                        </button>
                      )
                      : (
                        <button
                          type="button"
                          className="cxacc-btn cxacc-btn-secondary cxacc-btn-compact"
                          onClick={() => void updateAccount(account.accountId, { status: 'active' })}
                        >
                          {zh ? '恢复' : 'Enable'}
                        </button>
                      )}
                    <button
                      type="button"
                      className="cxacc-btn cxacc-btn-danger-ghost cxacc-btn-compact"
                      onClick={() => void deleteAccount(account.accountId)}
                    >
                      <HostIcon token="delete" size={14} />
                      <span>{zh ? '删除' : 'Delete'}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
      </section>

      <section className="cxacc-section" data-accounts-section="shares-list">
        <header className="cxacc-section-header">
          <div className="cxacc-section-title-group">
            <span className="cxacc-section-icon" aria-hidden="true">
              <HostIcon token="host:link" surfaceToken="host:link" size={14} />
            </span>
            <h2>{zh ? '已生效的匿名分享链接' : 'Active Anonymous Share Links'}</h2>
          </div>
          <p className="cxacc-section-desc">
            {zh
              ? '撤销链接将立即断开正在查看该分享的访客会话与实时流。'
              : 'Revoking a link immediately evicts active guest sessions.'}
          </p>
        </header>

        {shares.length === 0
          ? (
            <div className="cxacc-empty-card">
              <span className="cxacc-empty-icon" aria-hidden="true">
                <HostIcon token="host:link" surfaceToken="host:link" size={15} />
              </span>
              <p className="cxacc-empty-text">
                {zh ? '暂无生效中的匿名分享链接。' : 'No active anonymous share links.'}
              </p>
            </div>
          )
          : (
            <div className="cxacc-card">
              {shares.map(share => (
                <div key={share.shareId} className="cxacc-list-row" data-share-id={share.shareId}>
                  <div className="cxacc-row-main">
                    <div className="cxacc-title-line">
                      <span className="cxacc-item-title">
                        {share.title || `${share.providerId}::${share.remoteSessionId}`}
                      </span>
                      <span className="cxacc-pill" data-tone="neutral">
                        {share.allowLiveStream ? (zh ? '实时' : 'Live') : (zh ? '静态' : 'Static')}
                      </span>
                      <span className="cxacc-pill" data-tone="success">{formatExpiry(share.expiresAt, zh)}</span>
                    </div>
                    <div className="cxacc-item-meta">
                      {share.providerId}::{share.remoteSessionId} · {share.shareId}
                    </div>
                  </div>
                  <div className="cxacc-row-controls">
                    <button
                      type="button"
                      className="cxacc-btn cxacc-btn-ghost cxacc-icon-btn"
                      data-share-copy-btn={share.shareId}
                      data-copied={copiedShareId === share.shareId ? 'true' : undefined}
                      disabled={!share.url}
                      aria-label={zh ? '复制分享链接' : 'Copy share link'}
                      title={!share.url
                        ? (zh ? '旧链接未保存原文，请重新生成' : 'Legacy link has no stored URL; regenerate to copy')
                        : copiedShareId === share.shareId
                        ? (zh ? '已复制' : 'Copied')
                        : (zh ? '复制链接' : 'Copy link')}
                      onClick={() => {
                        if (share.url) void copyShareUrl(share.shareId, share.url)
                      }}
                    >
                      <HostIcon token={copiedShareId === share.shareId ? 'control.check' : 'copy'} size={14} />
                    </button>
                    {(() => {
                      const jsonUrl = share.jsonUrl ?? (share.url ? `${share.url}.json` : undefined)
                      const jsonCopied = copiedShareJsonId === share.shareId
                      return (
                        <button
                          type="button"
                          className="cxacc-btn cxacc-btn-ghost cxacc-icon-btn"
                          data-share-copy-json-btn={share.shareId}
                          data-copied={jsonCopied ? 'true' : undefined}
                          disabled={!jsonUrl}
                          aria-label={zh ? '复制 JSON 链接' : 'Copy JSON link'}
                          title={!jsonUrl
                            ? (zh
                              ? '旧链接未保存原文，请重新生成'
                              : 'Legacy link has no stored URL; regenerate to copy')
                            : jsonCopied
                            ? (zh ? '已复制' : 'Copied')
                            : (zh ? '复制 JSON 链接' : 'Copy JSON link')}
                          onClick={() => {
                            if (jsonUrl) void copyShareJsonUrl(share.shareId, jsonUrl)
                          }}
                        >
                          {jsonCopied
                            ? <HostIcon token="control.check" size={14} />
                            : (
                              <svg
                                viewBox="0 0 24 24"
                                width={14}
                                height={14}
                                fill="none"
                                stroke="currentColor"
                                strokeWidth={2}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                              >
                                <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" />
                                <path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />
                              </svg>
                            )}
                        </button>
                      )
                    })()}
                    <button
                      type="button"
                      className="cxacc-btn cxacc-btn-danger-ghost cxacc-icon-btn"
                      data-share-revoke-btn={share.shareId}
                      aria-label={zh ? '撤销分享链接' : 'Revoke share link'}
                      title={zh ? '撤销链接' : 'Revoke link'}
                      onClick={() => void revokeShare(share.shareId)}
                    >
                      <HostIcon token="delete" size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
      </section>
    </section>
  )
}
