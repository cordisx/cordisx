import { useCallback, useEffect, useMemo, useState } from 'react'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import type { HomeConfigAuthProviderConfig, HomeConfigWebAccess } from '../../../config/home-config-web-auth.js'
import type { AccountRole, ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import type { AuthProviderConfigFieldDescriptor, AuthProviderKind } from '../../../cli/manager-auth-providers.js'
import type { ShareRecordWithUrl } from '../../../cli/manager-share-store.js'
import type { CordisXConfigFormIcon } from '../../../contracts.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { writeTextToClipboard } from '../clipboard.js'

interface AuthProviderSettingsItem {
  readonly id: string
  readonly displayName?: string
  readonly displayNameEn?: string
  readonly label: string
  readonly labelEn?: string
  readonly protocol?: AuthProviderKind
  readonly kind: AuthProviderKind
  readonly icon?: string
  readonly badgeColor?: string
  readonly enabled: boolean
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly configFields?: readonly AuthProviderConfigFieldDescriptor[]
  readonly fields?: readonly AuthProviderConfigFieldDescriptor[]
  readonly config: HomeConfigAuthProviderConfig
}

interface AuthSettingsPayload {
  readonly webAccess: HomeConfigWebAccess
  readonly providers: readonly AuthProviderSettingsItem[]
}

const CALLBACK_VIRTUAL_KEY = '__callbackUrl'

function formatExpiry(expiresAt: string | null, zh: boolean): string {
  if (!expiresAt) return zh ? '永不过期' : 'Never expires'
  const diffMs = Date.parse(expiresAt) - Date.now()
  if (!Number.isFinite(diffMs) || diffMs <= 0) return zh ? '已过期' : 'Expired'
  const hours = Math.ceil(diffMs / 3_600_000)
  if (hours < 24) return zh ? `剩余 ${hours} 小时` : `${hours}h left`
  const days = Math.ceil(hours / 24)
  return zh ? `剩余 ${days} 天` : `${days}d left`
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function defaultIconForProviderField(field: AuthProviderConfigFieldDescriptor): CordisXConfigFormIcon {
  if (field.icon !== undefined) return field.icon
  if (field.secret === true || /secret|token|key/iu.test(field.key)) return 'host:key'
  if (field.type === 'boolean') return 'host:settings'
  return 'host:info'
}

function buildSettingsFormValue(
  webAccess: HomeConfigWebAccess,
  providers: readonly AuthProviderSettingsItem[],
): Record<string, unknown> {
  const providerEntries: Record<string, Record<string, unknown>> = {}
  for (const provider of providers) {
    const entry: Record<string, unknown> = {
      ...provider.config,
      enabled: provider.enabled,
    }
    if (provider.callbackUrl) entry[CALLBACK_VIRTUAL_KEY] = provider.callbackUrl
    const providerFields = provider.configFields ?? provider.fields ?? []
    for (const field of providerFields) {
      if (entry[field.key] === undefined) {
        if (Object.hasOwn(field, 'defaultValue')) entry[field.key] = field.defaultValue
        else if (field.type === 'boolean') entry[field.key] = true
        else if (field.type === 'string') entry[field.key] = ''
      }
    }
    providerEntries[provider.id] = entry
  }
  return {
    webAccess: {
      enabled: Boolean(webAccess.enabled),
      bindHost: webAccess.bindHost ?? '0.0.0.0',
      port: webAccess.port ?? 19646,
      publicOrigin: webAccess.publicOrigin ?? '',
    },
    providers: providerEntries,
  }
}

function serializeSettingsDraft(
  draft: Readonly<Record<string, unknown>>,
  providers: readonly AuthProviderSettingsItem[],
): {
  readonly webAccess: HomeConfigWebAccess
  readonly providers: Record<string, Record<string, unknown>>
} {
  const rawWeb = asRecord(draft.webAccess)
  const bindHost = typeof rawWeb.bindHost === 'string' ? rawWeb.bindHost.trim() : ''
  const publicOrigin = typeof rawWeb.publicOrigin === 'string' ? rawWeb.publicOrigin.trim() : ''
  const port = typeof rawWeb.port === 'number' && Number.isInteger(rawWeb.port) ? rawWeb.port : undefined
  const rawProviders = asRecord(draft.providers)
  const serializedProviders: Record<string, Record<string, unknown>> = {}
  for (const provider of providers) {
    const source = asRecord(rawProviders[provider.id])
    const cleaned: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(source)) {
      if (key === CALLBACK_VIRTUAL_KEY) continue
      cleaned[key] = val
    }
    cleaned.enabled = Boolean(source.enabled)
    serializedProviders[provider.id] = cleaned
  }
  return {
    webAccess: {
      enabled: Boolean(rawWeb.enabled),
      ...(bindHost ? { bindHost } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(publicOrigin ? { publicOrigin } : {}),
    },
    providers: serializedProviders,
  }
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
  const [formRevision, setFormRevision] = useState(0)
  const [copiedShareId, setCopiedShareId] = useState<string | null>(null)
  const [copiedShareJsonId, setCopiedShareJsonId] = useState<string | null>(null)
  const [providers, setProviders] = useState<readonly AuthProviderSettingsItem[]>([])
  const [settingsDraft, setSettingsDraft] = useState<Record<string, unknown>>(() =>
    buildSettingsFormValue({ enabled: false, bindHost: '0.0.0.0', port: 19646 }, [])
  )
  const [settingsBaseline, setSettingsBaseline] = useState<Record<string, unknown>>(() =>
    buildSettingsFormValue({ enabled: false, bindHost: '0.0.0.0', port: 19646 }, [])
  )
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
        const webAccess = data.webAccess ?? { enabled: false, bindHost: '0.0.0.0', port: 19646 }
        const list = data.providers ?? []
        const initialValue = buildSettingsFormValue(webAccess, list)
        setProviders(list)
        setSettingsDraft(initialValue)
        setSettingsBaseline(structuredClone(initialValue))
        setFormRevision(prev => prev + 1)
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

  const settingsFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const webAccessGroup = {
      id: 'web-access',
      title: zh ? '对外访问与匿名分享' : 'Public / LAN Web Access',
      description: zh
        ? '配置局域网或反向代理对外访问地址；非本机回环请求始终要求已启用的账号登录或有效分享链接。'
        : 'Configure LAN or reverse-proxy access. Non-loopback clients must authenticate or redeem a share link.',
    } as const

    const list: SchemaFormFieldV1[] = [
      {
        key: 'webAccess.enabled',
        type: 'boolean',
        label: zh ? '启用对外访问与分享入口' : 'Enable public / LAN access',
        description: zh
          ? '开启后监听下方地址，用于局域网协作登录或匿名分享只读访问。'
          : 'Listen on the address below for LAN sign-in and anonymous share links.',
        defaultValue: false,
        icon: 'host:settings',
        group: webAccessGroup,
      },
      {
        key: 'webAccess.bindHost',
        type: 'string',
        label: zh ? '监听地址' : 'Bind host',
        description: zh ? '默认 0.0.0.0 表示监听所有局域网网卡。' : 'Use 0.0.0.0 to bind on all LAN interfaces.',
        placeholder: '0.0.0.0',
        defaultValue: '0.0.0.0',
        icon: 'host:info',
        group: webAccessGroup,
      },
      {
        key: 'webAccess.port',
        type: 'integer',
        label: zh ? '监听端口' : 'Port',
        description: zh ? '对外服务监听端口（1 – 65535）。' : 'Listening TCP port (1 – 65535).',
        defaultValue: 19646,
        min: 1,
        max: 65535,
        step: 1,
        icon: 'host:tags',
        group: webAccessGroup,
      },
      {
        key: 'webAccess.publicOrigin',
        type: 'string',
        label: zh ? '对外访问根地址' : 'Public origin',
        description: zh
          ? '用于生成 OAuth 回调与分享链接的完整外部访问地址。'
          : 'External base URL used for OAuth callbacks and share links.',
        placeholder: 'http://10.37.51.228:19646',
        defaultValue: '',
        icon: 'host:files',
        group: webAccessGroup,
      },
    ]

    const providerDrafts = asRecord(settingsDraft.providers)
    for (const provider of providers) {
      const zhLabel = provider.displayName ?? provider.label
      const enLabel = provider.displayNameEn ?? provider.labelEn ?? zhLabel
      const providerLabel = zh ? zhLabel : enLabel
      const providerProtocol = provider.protocol ?? provider.kind
      const providerSummary = zh ? provider.summary : (provider.summaryEn ?? provider.summary)
      const statusText = provider.configured ? (zh ? '已就绪' : 'Ready') : (zh ? '待配置' : 'Needs config')
      const providerGroup = {
        id: `provider-${provider.id}`,
        title: `${
          zh ? '登录方式配置' : 'Login Provider'
        } · ${providerLabel} (${providerProtocol.toUpperCase()} · ${statusText})`,
        description: providerSummary
          ?? (zh
            ? '按需启用已注册的认证插件；外部新用户默认进入待审批状态，不会自动授予管理员权限。'
            : 'Enable registered auth providers on demand. New visitors default to pending approval.'),
      } as const

      const providerDraft = asRecord(providerDrafts[provider.id])
      const enabled = Boolean(providerDraft.enabled)
      const declaredFields = provider.configFields ?? provider.fields

      list.push({
        key: `providers.${provider.id}.enabled`,
        type: 'boolean',
        label: zh ? `启用 ${providerLabel}` : `Enable ${providerLabel}`,
        ...(providerSummary ? { description: providerSummary } : {}),
        defaultValue: false,
        icon: 'host:key',
        group: providerGroup,
      })

      if (provider.callbackUrl) {
        list.push({
          key: `providers.${provider.id}.${CALLBACK_VIRTUAL_KEY}`,
          type: 'string',
          label: zh ? '回调地址' : 'Callback URL',
          description: zh
            ? '请在认证平台应用后台将此 URL 添加至重定向白名单。'
            : 'Add this redirect URI in your auth provider console.',
          readOnly: true,
          copyable: true,
          icon: 'host:files',
          group: providerGroup,
        })
      }

      if (enabled && declaredFields && declaredFields.length > 0) {
        for (const field of declaredFields) {
          const fieldLabel = zh ? field.label : (field.labelEn ?? field.label)
          const fieldDesc = zh ? field.description : (field.descriptionEn ?? field.description)
          const options = field.options?.map(option => ({
            value: option.value,
            label: zh ? option.label : (option.labelEn ?? option.label),
          }))
          const visibleWhen = field.visibleWhen
            ? {
              ...field.visibleWhen,
              field: field.visibleWhen.field.includes('.')
                ? field.visibleWhen.field
                : `providers.${provider.id}.${field.visibleWhen.field}`,
            }
            : undefined
          list.push({
            key: `providers.${provider.id}.${field.key}`,
            type: field.type,
            label: fieldLabel,
            ...(fieldDesc === undefined ? {} : { description: fieldDesc }),
            ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
            ...(field.required === undefined ? {} : { required: field.required }),
            ...(field.secret === undefined ? {} : { secret: field.secret }),
            ...(field.readOnly === undefined ? {} : { readOnly: field.readOnly }),
            ...(field.copyable === undefined ? {} : { copyable: field.copyable }),
            ...(Object.hasOwn(field, 'defaultValue')
              ? { defaultValue: field.defaultValue }
              : field.type === 'boolean'
              ? { defaultValue: true }
              : {}),
            ...(field.min === undefined ? {} : { min: field.min }),
            ...(field.max === undefined ? {} : { max: field.max }),
            ...(field.step === undefined ? {} : { step: field.step }),
            ...(options === undefined ? {} : { options }),
            ...(visibleWhen === undefined ? {} : { visibleWhen }),
            icon: defaultIconForProviderField(field),
            group: providerGroup,
          })
        }
      }
    }

    return list
  }, [providers, settingsDraft.providers, zh])

  const saveSettings = async (nextDraft: Readonly<Record<string, unknown>>) => {
    setSaving(true)
    try {
      const payload = serializeSettingsDraft(nextDraft, providers)
      const res = await fetch('/api/auth/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '保存失败，请检查配置格式。' : 'Failed to save settings.'))
        return
      }
      const saved = await res.json() as AuthSettingsPayload
      const nextProviders = Array.isArray(saved.providers) ? saved.providers : providers
      const nextWebAccess = saved.webAccess ?? payload.webAccess
      const committed = buildSettingsFormValue(nextWebAccess, nextProviders)
      setProviders(nextProviders)
      setSettingsDraft(committed)
      setSettingsBaseline(structuredClone(committed))
      setFormRevision(prev => prev + 1)
      notify('success', zh ? '访问与登录配置已保存。' : 'Access and login settings saved.')
    } finally {
      setSaving(false)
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
    const registered = providers.find(item => item.id === providerId)
    if (registered) {
      const zhLabel = registered.displayName ?? registered.label
      return zh ? zhLabel : (registered.displayNameEn ?? registered.labelEn ?? zhLabel)
    }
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
        <LoadingState
          variant="page"
          className="cxacc-loading-state"
          label={zh ? '正在读取账号与分享配置…' : 'Loading accounts & shares…'}
        />
      </section>
    )
  }

  return (
    <section className="cxr-page cxacc-page" data-manager-accounts-page="true">
      <div className="cxacc-schema-form" data-accounts-section="settings-form">
        <SchemaForm
          identity={`manager-accounts-settings-${formRevision}`}
          fields={settingsFields}
          value={settingsDraft}
          baseline={settingsBaseline}
          locale={locale}
          saving={saving}
          onChange={({ value }) => setSettingsDraft(value as Record<string, unknown>)}
          onReset={() => setSettingsDraft(structuredClone(settingsBaseline))}
          onSubmit={({ value }) => void saveSettings(value)}
        />
      </div>

      {providers.length === 0
        ? (
          <section className="cxf-section" data-accounts-section="auth-providers">
            <header className="cxf-section-heading">
              <h3>{zh ? '登录方式配置' : 'Pluggable Login Providers'}</h3>
              <p>
                {zh
                  ? '按需启用已注册的认证插件；外部新用户默认进入待审批状态，不会自动授予管理员权限。'
                  : 'Enable registered auth providers on demand. New visitors default to pending approval.'}
              </p>
            </header>
            <div className="cxf-form-grid">
              <div className="cxacc-empty-row">
                <span className="cxacc-empty-icon" aria-hidden="true">
                  <HostIcon token="permissions" size={15} />
                </span>
                <p className="cxacc-empty-text">
                  {zh ? '当前未注册任何外部登录插件。' : 'No auth providers registered.'}
                </p>
              </div>
            </div>
          </section>
        )
        : null}

      <section className="cxf-section" data-accounts-section="accounts-list">
        <header className="cxf-section-heading">
          <h3>{zh ? '账号管理' : 'Accounts'}</h3>
          <p>
            {zh
              ? '审批新用户的注册申请，调整角色或禁用账号。'
              : 'Approve pending users, change roles, or disable accounts.'}
          </p>
        </header>

        {accounts.length === 0
          ? (
            <div className="cxf-form-grid">
              <div className="cxacc-empty-row">
                <span className="cxacc-empty-icon" aria-hidden="true">
                  <HostIcon token="host:people" surfaceToken="host:people" size={15} />
                </span>
                <p className="cxacc-empty-text">
                  {zh ? '暂无已注册的账号。' : 'No registered accounts yet.'}
                </p>
              </div>
            </div>
          )
          : (
            <div className="cxf-form-grid">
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

      <section className="cxf-section" data-accounts-section="shares-list">
        <header className="cxf-section-heading">
          <h3>{zh ? '已生效的匿名分享链接' : 'Active Anonymous Share Links'}</h3>
          <p>
            {zh
              ? '撤销链接将立即断开正在查看该分享的访客会话与实时流。'
              : 'Revoking a link immediately evicts active guest sessions.'}
          </p>
        </header>

        {shares.length === 0
          ? (
            <div className="cxf-form-grid">
              <div className="cxacc-empty-row">
                <span className="cxacc-empty-icon" aria-hidden="true">
                  <HostIcon token="host:link" surfaceToken="host:link" size={15} />
                </span>
                <p className="cxacc-empty-text">
                  {zh ? '暂无生效中的匿名分享链接。' : 'No active anonymous share links.'}
                </p>
              </div>
            </div>
          )
          : (
            <div className="cxf-form-grid">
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
