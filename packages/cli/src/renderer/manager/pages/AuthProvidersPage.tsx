import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { HostDialog, HostDialogAction } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import type { NotificationCenter } from '../../notifications/model.js'
import {
  type AuthOnboardingRoleOption,
  type AuthProviderTypeDescriptor,
  type AuthSettingsPayload,
  normalizeAuthSettingsPayload,
  type NormalizedAuthLoginInstance,
  type NormalizedAuthOnboardingPolicy,
} from '../model/auth-settings.js'
import type { ManagerRouter } from '../model/routes.js'
import { AuthGlobalPolicyPage } from './AuthGlobalPolicyPage.js'
import {
  AuthProviderDetailPage,
  authProviderIconToken,
  authProviderProtocolLabel,
  authProviderStatusMeta,
} from './AuthProviderDetailPage.js'

interface PublicAuthProvidersFallback {
  readonly providers?: readonly {
    readonly id: string
    readonly type?: string
    readonly displayName?: string
    readonly label?: string
    readonly labelEn?: string
    readonly kind?: string
    readonly enabled?: boolean
    readonly allowRegistration?: boolean
    readonly configured?: boolean
    readonly summary?: string
    readonly summaryEn?: string
  }[]
}

/** Focused Settings primary page (`账号 / 登录方式`) — pure entity list mirroring ModelServicesPage. */
export function AuthProvidersPage({
  locale,
  router,
  notifications,
}: {
  readonly locale: string
  readonly router?: Pick<ManagerRouter, 'navigate' | 'back'>
  readonly notifications?: NotificationCenter
}) {
  const containerRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const node = containerRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [])

  const zh = locale.toLowerCase().startsWith('zh')
  const [loading, setLoading] = useState(true)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [pendingLastDisable, setPendingLastDisable] = useState<NormalizedAuthLoginInstance | null>(null)
  const [supportsInstances, setSupportsInstances] = useState(false)
  const [providerTypes, setProviderTypes] = useState<readonly AuthProviderTypeDescriptor[]>([])
  const [instances, setInstances] = useState<readonly NormalizedAuthLoginInstance[]>([])
  const [onboardingPolicy, setOnboardingPolicy] = useState<NormalizedAuthOnboardingPolicy | undefined>(undefined)
  const [onboardingRoles, setOnboardingRoles] = useState<readonly AuthOnboardingRoleOption[] | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [localSubpage, setLocalSubpage] = useState<{ kind: 'detail'; id: string } | { kind: 'policy' } | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createType, setCreateType] = useState('')
  const [createDisplayName, setCreateDisplayName] = useState('')
  const [createSlug, setCreateSlug] = useState('')
  const [createError, setCreateError] = useState('')

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:auth-providers',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.auth-providers', type, message })
    bound?.dispose()
  }, [notifications])

  const loadSettings = useCallback(async () => {
    setLoading(true)
    try {
      const settingsRes = await fetch('/api/auth/settings', { credentials: 'same-origin' })
      if (settingsRes.ok) {
        const data = await settingsRes.json() as AuthSettingsPayload
        const normalized = normalizeAuthSettingsPayload(data)
        setSupportsInstances(normalized.supportsInstances)
        setProviderTypes(normalized.providerTypes)
        setInstances(normalized.instances)
        setOnboardingPolicy(normalized.onboardingPolicy)
        if (Array.isArray(normalized.onboardingRoles) && normalized.onboardingRoles.length > 0) {
          setOnboardingRoles(normalized.onboardingRoles)
        }
        return
      }
      const publicRes = await fetch('/api/auth/providers', { credentials: 'same-origin' })
      if (publicRes.ok) {
        const data = await publicRes.json() as PublicAuthProvidersFallback
        const fallbackList: NormalizedAuthLoginInstance[] = (data.providers ?? []).map(item => ({
          id: item.id,
          type: item.type ?? item.id,
          typeLabel: item.label ?? item.displayName ?? item.id,
          protocol: item.kind ?? 'oauth2',
          displayName: item.displayName ?? item.label ?? item.id,
          ...(item.labelEn === undefined ? {} : { displayNameEn: item.labelEn }),
          enabled: item.enabled !== false,
          allowRegistration: item.allowRegistration ?? true,
          ready: item.configured !== false,
          ...(item.summary === undefined ? {} : { statusNote: item.summary }),
          ...(item.summaryEn === undefined ? {} : { statusNoteEn: item.summaryEn }),
          fields: [],
          config: { enabled: item.enabled !== false },
        }))
        setInstances(fallbackList)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  const openInstance = useCallback(
    (instance: Pick<NormalizedAuthLoginInstance, 'id' | 'displayName' | 'displayNameEn'>) => {
      const label = zh ? instance.displayName : (instance.displayNameEn ?? instance.displayName)
      if (router !== undefined) {
        router.navigate({ kind: 'auth-provider', providerId: instance.id, providerLabel: label })
      } else {
        setLocalSubpage({ kind: 'detail', id: instance.id })
      }
    },
    [router, zh],
  )

  const openGlobalPolicy = useCallback(() => {
    if (router !== undefined) {
      router.navigate({ kind: 'auth-global-policy' })
    } else {
      setLocalSubpage({ kind: 'policy' })
    }
  }, [router])

  const openCreateDialog = () => {
    const first = providerTypes[0]
    const defaultType = first?.type ?? ''
    const defaultName = first
      ? (zh ? (first.defaultDisplayName ?? first.label) : (first.defaultDisplayNameEn ?? first.labelEn ?? first.label))
      : ''
    setCreateType(defaultType)
    setCreateDisplayName(defaultName)
    setCreateSlug('')
    setCreateError('')
    setCreateOpen(true)
  }

  const handleSelectCreateType = (nextType: string) => {
    const prevDriver = providerTypes.find(item => item.type === createType)
    const prevDefault = prevDriver
      ? (zh
        ? (prevDriver.defaultDisplayName ?? prevDriver.label)
        : (prevDriver.defaultDisplayNameEn ?? prevDriver.labelEn ?? prevDriver.label))
      : ''
    const nextDriver = providerTypes.find(item => item.type === nextType)
    const nextDefault = nextDriver
      ? (zh
        ? (nextDriver.defaultDisplayName ?? nextDriver.label)
        : (nextDriver.defaultDisplayNameEn ?? nextDriver.labelEn ?? nextDriver.label))
      : ''
    setCreateType(nextType)
    if (!createDisplayName.trim() || createDisplayName.trim() === prevDefault) {
      setCreateDisplayName(nextDefault)
    }
    setCreateError('')
  }

  const submitCreateInstance = async () => {
    const type = createType.trim()
    const displayName = createDisplayName.trim()
    const id = createSlug.trim()
    if (!type) {
      setCreateError(zh ? '请选择登录方式类型。' : 'Select a provider type.')
      return
    }
    if (!displayName) {
      setCreateError(zh ? '请输入显示名称。' : 'Enter a display name.')
      return
    }
    if (id && !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(id)) {
      setCreateError(
        zh ? '标识 ID 仅支持小写字母、数字、短横线或下划线。' : 'ID must use lowercase letters, digits, - or _.',
      )
      return
    }
    setCreating(true)
    setCreateError('')
    try {
      const res = await fetch('/api/auth/providers/instances', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type,
          displayName,
          ...(id ? { id } : {}),
          enabled: false,
          allowRegistration: true,
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        setCreateError(err.message ?? (zh ? '创建失败，请检查配置。' : 'Failed to create sign-in method.'))
        return
      }
      const createdPayload = await res.json() as {
        readonly instance?: { readonly id: string; readonly displayName?: string }
        readonly id?: string
        readonly displayName?: string
      }
      const createdId = createdPayload.instance?.id ?? createdPayload.id
      const createdName = createdPayload.instance?.displayName ?? createdPayload.displayName ?? displayName
      setCreateOpen(false)
      await loadSettings()
      if (createdId) {
        openInstance({ id: createdId, displayName: createdName })
      }
    } finally {
      setCreating(false)
    }
  }

  const commitToggleInstanceEnabled = async (instance: NormalizedAuthLoginInstance, nextEnabled: boolean) => {
    setTogglingId(instance.id)
    try {
      if (supportsInstances) {
        const res = await fetch(`/api/auth/providers/instances/${encodeURIComponent(instance.id)}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: nextEnabled }),
        })
        if (!res.ok) {
          const err = await res.json().catch(() => ({})) as { message?: string }
          notify('error', err.message ?? (zh ? '切换启用状态失败。' : 'Failed to toggle sign-in method.'))
          return
        }
        setInstances(prev => prev.map(item => (item.id === instance.id ? { ...item, enabled: nextEnabled } : item)))
        notify(
          'success',
          nextEnabled
            ? (zh ? `已启用「${instance.displayName}」登录。` : `Enabled "${instance.displayName}" sign-in.`)
            : (zh ? `已禁止「${instance.displayName}」登录。` : `Disabled "${instance.displayName}" sign-in.`),
        )
        return
      }

      const serializedProviders: Record<string, Record<string, unknown>> = {}
      for (const item of instances) {
        serializedProviders[item.id] = {
          ...item.config,
          enabled: item.id === instance.id ? nextEnabled : item.enabled,
        }
      }
      const res = await fetch('/api/auth/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providers: serializedProviders }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '切换启用状态失败。' : 'Failed to toggle sign-in method.'))
        return
      }
      const saved = await res.json() as AuthSettingsPayload
      const normalized = normalizeAuthSettingsPayload(saved)
      setInstances(normalized.instances)
    } finally {
      setTogglingId(null)
    }
  }

  const handleToggleInstanceEnabled = (instance: NormalizedAuthLoginInstance, nextEnabled: boolean) => {
    const activeCount = instances.filter(item => item.enabled).length
    if (!nextEnabled && instance.enabled && activeCount === 1) {
      setPendingLastDisable(instance)
      return
    }
    void commitToggleInstanceEnabled(instance, nextEnabled)
  }

  const normalizedQuery = query.trim().toLowerCase()
  const filteredInstances = useMemo(() => {
    if (!normalizedQuery) return instances
    return instances.filter(item =>
      item.displayName.toLowerCase().includes(normalizedQuery)
      || (item.displayNameEn?.toLowerCase().includes(normalizedQuery) ?? false)
      || item.id.toLowerCase().includes(normalizedQuery)
      || item.type.toLowerCase().includes(normalizedQuery)
      || item.typeLabel.toLowerCase().includes(normalizedQuery)
    )
  }, [instances, normalizedQuery])

  if (localSubpage?.kind === 'detail' && router === undefined) {
    return (
      <AuthProviderDetailPage
        providerId={localSubpage.id}
        locale={locale}
        {...(notifications === undefined ? {} : { notifications })}
        initialInstances={instances}
        initialSupportsInstances={supportsInstances}
        {...(onboardingRoles === undefined ? {} : { initialRoles: onboardingRoles })}
        onBack={() => {
          setLocalSubpage(null)
          void loadSettings()
        }}
      />
    )
  }

  if (localSubpage?.kind === 'policy' && router === undefined) {
    return (
      <AuthGlobalPolicyPage
        locale={locale}
        {...(notifications === undefined ? {} : { notifications })}
        {...(onboardingPolicy === undefined ? {} : { initialPolicy: onboardingPolicy })}
        {...(onboardingRoles === undefined ? {} : { initialRoles: onboardingRoles })}
        onBack={() => {
          setLocalSubpage(null)
          void loadSettings()
        }}
      />
    )
  }

  const openMarketplace = () => {
    setCreateOpen(false)
    router?.navigate({ kind: 'primary', page: 'marketplace' })
  }

  if (loading) {
    return (
      <section
        ref={containerRef}
        className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--browse cxh-tdesign-root"
        data-settings-layout="browse"
        data-manager-auth-providers-page="true"
      >
        <LoadingState
          variant="page"
          className="cxacc-loading-state"
          label={zh ? '正在读取登录方式…' : 'Loading sign-in methods…'}
        />
      </section>
    )
  }

  const typeSelectOptions = providerTypes.map(item => ({
    value: item.type,
    label: `${zh ? item.label : (item.labelEn ?? item.label)} (${
      authProviderProtocolLabel(item.protocol ?? item.kind ?? 'oauth2')
    })`,
  }))
  const policyTooltip = zh ? '全局登录与注册策略' : 'Login & registration policy'

  return (
    <section
      ref={containerRef}
      className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--browse cxh-tdesign-root"
      data-settings-layout="browse"
      data-manager-auth-providers-page="true"
    >
      <div className="cxacc-provider-toolbar">
        <Input
          className="cxacc-provider-search"
          size="small"
          clearable
          value={query}
          placeholder={zh ? '搜索登录方式名称、类型或标识…' : 'Search sign-in methods…'}
          prefixIcon={<HostIcon token="host:search" surfaceToken="host:search" size={14} />}
          onChange={next => setQuery(String(next ?? ''))}
        />
        <div className="cxacc-provider-toolbar-actions">
          <IconButton
            icon="settings"
            size="small"
            label={policyTooltip}
            data-auth-global-policy-entry="true"
            onClick={openGlobalPolicy}
          />
          {providerTypes.length === 0
            ? null
            : (
              <IconButton
                icon="add"
                size="small"
                label={zh ? '添加登录方式' : 'Add sign-in method'}
                data-auth-providers-add="true"
                onClick={openCreateDialog}
              />
            )}
        </div>
      </div>

      {filteredInstances.length === 0
        ? (
          <section className="cxf-section" data-accounts-section="auth-providers">
            <div className="cxf-form-grid">
              <div className="cxacc-empty-row">
                <span className="cxacc-empty-icon" aria-hidden="true">
                  <HostIcon token="permissions" surfaceToken="host:key" size={15} />
                </span>
                <p className="cxacc-empty-text">
                  {normalizedQuery
                    ? (zh ? '没有匹配的登录方式。' : 'No matching sign-in methods.')
                    : (zh
                      ? '当前尚未配置任何登录方式。点击「添加登录方式」或前往插件商店安装更多认证插件。'
                      : 'No sign-in methods configured yet. Add one or install additional auth plugins from the Plugin Store.')}
                </p>
                {normalizedQuery
                  ? (
                    <Button tag="button" type="button" size="small" variant="outline" onClick={() => setQuery('')}>
                      {zh ? '清除搜索' : 'Clear search'}
                    </Button>
                  )
                  : providerTypes.length > 0
                  ? (
                    <Button tag="button" type="button" size="small" theme="primary" onClick={openCreateDialog}>
                      {zh ? '添加登录方式' : 'Add sign-in method'}
                    </Button>
                  )
                  : router !== undefined
                  ? (
                    <Button
                      tag="button"
                      type="button"
                      size="small"
                      variant="outline"
                      data-auth-providers-marketplace-link="true"
                      onClick={openMarketplace}
                    >
                      {zh ? '前往插件商店' : 'Open Plugin Store'}
                    </Button>
                  )
                  : null}
              </div>
            </div>
          </section>
        )
        : (
          <div className="cxacc-collection-list" role="list" data-accounts-section="auth-providers">
            {filteredInstances.map(instance => {
              const displayName = zh ? instance.displayName : (instance.displayNameEn ?? instance.displayName)
              const typeLabel = zh ? instance.typeLabel : (instance.typeLabelEn ?? instance.typeLabel)
              const protocol = authProviderProtocolLabel(instance.protocol)
              const status = authProviderStatusMeta(instance, zh)
              const statusNote = zh ? instance.statusNote : (instance.statusNoteEn ?? instance.statusNote)
              const iconToken = authProviderIconToken(instance.type, instance.protocol)
              const subtitle = statusNote
                ? `${typeLabel} ${protocol} · ${instance.id} · ${statusNote}`
                : `${typeLabel} ${protocol} · ${instance.id}`
              return (
                <div
                  key={instance.id}
                  role="listitem"
                  className="cxacc-collection-card cxacc-provider-card"
                  data-auth-provider-id={instance.id}
                >
                  <button
                    type="button"
                    className="cxacc-provider-row-main"
                    data-auth-provider-open={instance.id}
                    onClick={() => openInstance(instance)}
                  >
                    <span className="cxacc-card-icon" aria-hidden="true">
                      <HostIcon token={iconToken} surfaceToken={iconToken} size={17} />
                    </span>
                    <div className="cxacc-row-main">
                      <div className="cxacc-title-line">
                        <span className="cxacc-item-title">{displayName}</span>
                        <span className="cxacc-pill" data-tone={status.tone}>{status.label}</span>
                        {instance.enabled && !instance.allowRegistration
                          ? (
                            <span
                              className="cxacc-pill"
                              data-tone="warning"
                              data-auth-provider-reg-closed={instance.id}
                            >
                              {zh ? '仅限已有账号' : 'Existing accounts only'}
                            </span>
                          )
                          : null}
                      </div>
                      <p className="cxacc-provider-subtitle">{subtitle}</p>
                    </div>
                  </button>
                  <div
                    className="cxacc-provider-row-actions"
                    onClick={event => event.stopPropagation()}
                  >
                    <Switch
                      size="small"
                      value={instance.enabled}
                      loading={togglingId === instance.id}
                      disabled={togglingId !== null && togglingId !== instance.id}
                      aria-label={zh ? `允许或禁止 ${displayName} 登录` : `Toggle ${displayName} sign-in`}
                      data-auth-provider-toggle={instance.id}
                      onChange={next => handleToggleInstanceEnabled(instance, Boolean(next))}
                    />
                    <button
                      type="button"
                      className="cxacc-provider-chevron"
                      aria-label={zh ? `配置 ${displayName}` : `Configure ${displayName}`}
                      onClick={() => openInstance(instance)}
                    >
                      <HostIcon token="host:chevron-right" surfaceToken="host:chevron-right" size={15} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

      <HostDialog
        open={createOpen}
        width="small"
        title={zh ? '添加登录方式' : 'Add sign-in method'}
        description={zh
          ? '选择认证驱动类型并命名该登录实例；创建后进入详情页完成凭证与回调地址配置。'
          : 'Choose an auth provider type and name this instance; complete credentials on the detail page.'}
        onClose={() => {
          if (!creating) setCreateOpen(false)
        }}
        actions={
          <>
            <HostDialogAction variant="secondary" disabled={creating} onClick={() => setCreateOpen(false)}>
              {zh ? '取消' : 'Cancel'}
            </HostDialogAction>
            <HostDialogAction
              variant="primary"
              disabled={creating}
              data-auth-provider-create-submit="true"
              onClick={() => void submitCreateInstance()}
            >
              {zh ? '创建并配置' : 'Create & configure'}
            </HostDialogAction>
          </>
        }
      >
        <div className="cxacc-dialog-form">
          <label className="cxacc-dialog-field">
            <span className="cxacc-dialog-label">{zh ? '登录类型' : 'Provider type'}</span>
            <Select
              size="small"
              value={createType}
              options={typeSelectOptions}
              onChange={next => handleSelectCreateType(String(next ?? ''))}
            />
          </label>
          <label className="cxacc-dialog-field">
            <span className="cxacc-dialog-label">{zh ? '显示名称' : 'Display name'}</span>
            <Input
              size="small"
              value={createDisplayName}
              placeholder={zh ? '例如：公司飞书 / 个人 GitHub' : 'e.g. Work Feishu / Personal GitHub'}
              data-auth-provider-create-name="true"
              onChange={next => setCreateDisplayName(String(next ?? ''))}
            />
          </label>
          <label className="cxacc-dialog-field">
            <span className="cxacc-dialog-label">{zh ? '标识 ID（可选）' : 'Instance ID (optional)'}</span>
            <Input
              size="small"
              value={createSlug}
              placeholder={zh ? '留空自动生成，如 feishu-2' : 'Auto-generated if blank, e.g. github-2'}
              data-auth-provider-create-id="true"
              onChange={next => setCreateSlug(String(next ?? ''))}
            />
          </label>
          {createError ? <p className="cxf-error" role="alert">{createError}</p> : null}
          <div className="cxacc-dialog-hint">
            <span>
              {zh ? '更多登录类型可从插件商店安装认证插件。' : 'Install more auth types from the Plugin Store.'}
            </span>
            {router === undefined
              ? null
              : (
                <Button
                  tag="button"
                  type="button"
                  size="small"
                  variant="text"
                  data-auth-providers-marketplace-link="true"
                  onClick={openMarketplace}
                >
                  {zh ? '浏览插件商店' : 'Browse Plugin Store'}
                </Button>
              )}
          </div>
        </div>
      </HostDialog>

      <HostDialog
        open={pendingLastDisable !== null}
        tone="danger"
        width="small"
        title={zh ? '禁止最后一个已启用的登录方式？' : 'Disable the last active sign-in method?'}
        description={pendingLastDisable
          ? (zh
            ? `停用「${pendingLastDisable.displayName}」后，所有外部成员（含已有账号与新用户）都将无法通过任何外部入口登录（本机 loopback 管理员不受影响）。`
            : `Disabling "${pendingLastDisable.displayName}" blocks all external sign-ins until another method is enabled. Loopback admin remains accessible.`)
          : ''}
        onClose={() => setPendingLastDisable(null)}
        actions={
          <>
            <HostDialogAction variant="secondary" onClick={() => setPendingLastDisable(null)}>
              {zh ? '取消' : 'Cancel'}
            </HostDialogAction>
            <HostDialogAction
              variant="primary"
              data-auth-providers-confirm-last-disable="true"
              onClick={() => {
                const target = pendingLastDisable
                setPendingLastDisable(null)
                if (target) void commitToggleInstanceEnabled(target, false)
              }}
            >
              {zh ? '确认禁止登录' : 'Disable sign-in'}
            </HostDialogAction>
          </>
        }
      />
    </section>
  )
}
