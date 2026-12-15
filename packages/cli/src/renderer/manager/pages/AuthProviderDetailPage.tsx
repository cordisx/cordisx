import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { SchemaFormFieldV1, SchemaFormVisibleWhenV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { HostDialog, HostDialogAction } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import type { AuthProviderConfigFieldDescriptor } from '../../../cli/manager-auth-providers.js'
import {
  type AuthOnboardingRoleOption,
  type AuthSettingsPayload,
  normalizeAuthSettingsPayload,
  type NormalizedAuthLoginInstance,
} from '../model/auth-settings.js'
import type { ManagerRouter } from '../model/routes.js'

const CALLBACK_VIRTUAL_KEY = '__callbackUrl'

export function authProviderIconToken(type: string, protocol: string): `host:${string}` {
  if (protocol === 'local' || protocol === 'password') return 'host:user'
  if (protocol === 'saml') return 'host:shield-check'
  if (protocol === 'oidc' || type === 'google' || type === 'oidc') return 'host:globe'
  return 'host:key'
}

export function authProviderProtocolLabel(protocol: string): string {
  if (protocol === 'oidc') return 'OIDC'
  if (protocol === 'saml') return 'SAML'
  if (protocol === 'local' || protocol === 'password') return 'Local'
  return 'OAuth2'
}

export function authProviderStatusMeta(
  instance: Pick<NormalizedAuthLoginInstance, 'enabled' | 'ready'>,
  zh: boolean,
): { readonly label: string; readonly tone: 'success' | 'warning' | 'neutral' } {
  if (instance.enabled && instance.ready) {
    return { label: zh ? '已启用' : 'Enabled', tone: 'success' }
  }
  if (instance.enabled && !instance.ready) {
    return { label: zh ? '待配置' : 'Needs setup', tone: 'warning' }
  }
  if (!instance.ready) {
    return { label: zh ? '待配置' : 'Needs setup', tone: 'neutral' }
  }
  return { label: zh ? '已停用' : 'Disabled', tone: 'neutral' }
}

function inferFieldIcon(field: AuthProviderConfigFieldDescriptor): `host:${string}` {
  if (field.secret === true || /secret|token|key|password/iu.test(field.key)) return 'host:key'
  if (/url|origin|endpoint|issuer|domain|host/iu.test(field.key)) return 'host:globe'
  if (field.type === 'boolean') return 'host:settings'
  return 'host:info'
}

function buildInstanceDraft(instance: NormalizedAuthLoginInstance): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    ...instance.config,
    displayName: instance.displayName,
    enabled: instance.enabled,
    allowRegistration: instance.allowRegistration,
    defaultRoleId: instance.defaultRoleId ?? '',
  }
  if (instance.callbackUrl) entry[CALLBACK_VIRTUAL_KEY] = instance.callbackUrl
  for (const field of instance.fields) {
    if (entry[field.key] === undefined) {
      if (Object.hasOwn(field, 'defaultValue')) entry[field.key] = field.defaultValue
      else if (field.type === 'boolean') entry[field.key] = true
      else if (field.type === 'string') entry[field.key] = ''
    }
  }
  return entry
}

function extractInstancePatch(nextValues: Readonly<Record<string, unknown>>): {
  readonly displayName: string
  readonly enabled: boolean
  readonly allowRegistration: boolean
  readonly defaultRoleId: string | null
  readonly config: Record<string, unknown>
} {
  const config: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(nextValues)) {
    if (
      key === CALLBACK_VIRTUAL_KEY || key === 'displayName' || key === 'enabled'
      || key === 'allowRegistration' || key === 'defaultRoleId'
    ) continue
    config[key] = val
  }
  const rawRole = typeof nextValues.defaultRoleId === 'string' ? nextValues.defaultRoleId.trim() : ''
  return {
    displayName: typeof nextValues.displayName === 'string' ? nextValues.displayName.trim() : '',
    enabled: Boolean(nextValues.enabled),
    allowRegistration: nextValues.allowRegistration !== false,
    defaultRoleId: rawRole || null,
    config,
  }
}

function serializeLegacyProvidersUpdate(
  instanceId: string,
  nextValues: Readonly<Record<string, unknown>>,
  allInstances: readonly NormalizedAuthLoginInstance[],
): { readonly providers: Record<string, Record<string, unknown>> } {
  const serializedProviders: Record<string, Record<string, unknown>> = {}
  for (const item of allInstances) {
    if (item.id === instanceId) {
      const patch = extractInstancePatch(nextValues)
      serializedProviders[item.id] = {
        ...patch.config,
        enabled: patch.enabled,
      }
    } else {
      serializedProviders[item.id] = {
        ...item.config,
        enabled: item.enabled,
      }
    }
  }
  return { providers: serializedProviders }
}

function combineFieldVisibility(
  nestedRule?: { readonly field: string; readonly equals?: unknown; readonly notEquals?: unknown },
): SchemaFormVisibleWhenV1 {
  if (nestedRule === undefined) {
    return { field: 'enabled', equals: true }
  }
  return values => {
    if (values.enabled !== true) return false
    const actual = values[nestedRule.field]
    if (Object.hasOwn(nestedRule, 'equals') && !Object.is(actual, nestedRule.equals)) return false
    if (Object.hasOwn(nestedRule, 'notEquals') && Object.is(actual, nestedRule.notEquals)) return false
    return true
  }
}

/** Secondary detail page (`← 登录方式 / <displayName>`) for configuring one concrete login instance via SchemaForm. */
export function AuthProviderDetailPage({
  providerId,
  locale,
  router,
  notifications,
  onBack,
  initialInstances,
  initialSupportsInstances,
  initialRoles,
}: {
  readonly providerId: string
  readonly locale: string
  readonly router?: Pick<ManagerRouter, 'navigate' | 'back'>
  readonly notifications?: NotificationCenter
  readonly onBack?: () => void
  readonly initialInstances?: readonly NormalizedAuthLoginInstance[]
  readonly initialSupportsInstances?: boolean
  readonly initialRoles?: readonly AuthOnboardingRoleOption[]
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
  const [loading, setLoading] = useState(initialInstances === undefined)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [pendingLastDisable, setPendingLastDisable] = useState<Readonly<Record<string, unknown>> | null>(null)
  const [supportsInstances, setSupportsInstances] = useState(initialSupportsInstances ?? false)
  const [allInstances, setAllInstances] = useState<readonly NormalizedAuthLoginInstance[]>(initialInstances ?? [])
  const [roles, setRoles] = useState<readonly AuthOnboardingRoleOption[] | undefined>(initialRoles)
  const [draft, setDraft] = useState<Record<string, unknown>>(() => {
    const match = initialInstances?.find(item => item.id === providerId)
    return match ? buildInstanceDraft(match) : {}
  })
  const [baseline, setBaseline] = useState<Record<string, unknown>>(() => {
    const match = initialInstances?.find(item => item.id === providerId)
    return match ? structuredClone(buildInstanceDraft(match)) : {}
  })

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
      const res = await fetch('/api/auth/settings', { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as AuthSettingsPayload
        const normalized = normalizeAuthSettingsPayload(data)
        setSupportsInstances(normalized.supportsInstances)
        setAllInstances(normalized.instances)
        if (Array.isArray(normalized.onboardingRoles) && normalized.onboardingRoles.length > 0) {
          setRoles(normalized.onboardingRoles)
        }
        const target = normalized.instances.find(item => item.id === providerId)
        if (target) {
          const initialValue = buildInstanceDraft(target)
          setDraft(initialValue)
          setBaseline(structuredClone(initialValue))
        }
      }
    } finally {
      setLoading(false)
    }
  }, [providerId])

  useEffect(() => {
    if (initialInstances !== undefined) {
      setAllInstances(initialInstances)
      setSupportsInstances(initialSupportsInstances ?? false)
      setRoles(initialRoles)
      const target = initialInstances.find(item => item.id === providerId)
      if (target) {
        const initialValue = buildInstanceDraft(target)
        setDraft(initialValue)
        setBaseline(structuredClone(initialValue))
      }
      setLoading(false)
      return
    }
    void loadSettings()
  }, [initialInstances, initialRoles, initialSupportsInstances, loadSettings, providerId])

  const instance = useMemo(
    () => allInstances.find(item => item.id === providerId),
    [allInstances, providerId],
  )
  const isLastActiveInstance = useMemo(
    () => instance?.enabled === true && allInstances.filter(item => item.enabled).length === 1,
    [allInstances, instance],
  )

  const roleOptions = useMemo(() => {
    const base = roles && roles.length > 0
      ? roles.map(role => ({ value: role.id, label: zh ? role.label : (role.labelEn ?? role.label) }))
      : [
        { value: 'member', label: zh ? '成员' : 'Member' },
        { value: 'viewer', label: zh ? '只读访客' : 'Viewer' },
        { value: 'admin', label: zh ? '管理员' : 'Admin' },
      ]
    return [{ value: '', label: zh ? '继承全局默认' : 'Inherit global default' }, ...base]
  }, [roles, zh])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    if (!instance) return []
    const displayName = zh ? instance.displayName : (instance.displayNameEn ?? instance.displayName)
    const group = {
      id: `provider-${instance.id}`,
    } as const
    const list: SchemaFormFieldV1[] = []

    if (supportsInstances) {
      list.push({
        key: 'displayName',
        type: 'string',
        label: zh ? '显示名称' : 'Display name',
        description: zh
          ? '显示在登录页按钮上的名称（例如「公司飞书」「个人 GitHub」）。'
          : 'Label shown on the sign-in button (e.g. "Work Feishu", "Personal GitHub").',
        required: true,
        icon: 'host:edit',
        group,
      })
    }

    list.push({
      key: 'enabled',
      type: 'boolean',
      label: supportsInstances
        ? (zh ? '允许登录' : 'Allow sign-in')
        : (zh ? `启用${displayName}登录` : `Enable ${displayName} sign-in`),
      description: zh
        ? '关闭后将禁止所有账号（含已有账号与新用户）通过此方式登录。'
        : 'When off, blocks both existing accounts and new users from signing in via this method.',
      defaultValue: false,
      icon: 'host:key',
      group,
    })

    if (supportsInstances) {
      list.push({
        key: 'allowRegistration',
        type: 'boolean',
        label: zh ? '允许新用户注册' : 'Allow new registrations',
        description: zh
          ? '关闭后仅限已绑定的已有账号正常登录，新用户将被拒绝且不创建待审批记录。'
          : 'When off, existing bound accounts still sign in while unbound new users are rejected.',
        defaultValue: true,
        icon: 'host:user',
        visibleWhen: { field: 'enabled', equals: true },
        group,
      })
      list.push({
        key: 'defaultRoleId',
        type: 'select',
        label: zh ? '默认角色组' : 'Default role group',
        description: zh
          ? '可选：覆盖全局默认角色组（留空则继承全局准入与注册策略）。'
          : 'Optional override for new accounts registered via this instance (leave blank to inherit global default).',
        defaultValue: '',
        icon: 'host:layers',
        options: roleOptions,
        visibleWhen: values => values.enabled === true && values.allowRegistration === true,
        group,
      })
    }

    if (instance.callbackUrl) {
      list.push({
        key: CALLBACK_VIRTUAL_KEY,
        type: 'string',
        label: zh ? '回调地址' : 'Callback URL',
        description: zh
          ? '请将此地址添加至认证平台应用的重定向白名单。'
          : 'Add this URL to your authentication app redirect allowlist.',
        readOnly: true,
        copyable: true,
        icon: 'host:link',
        visibleWhen: { field: 'enabled', equals: true },
        group,
      })
    }

    for (const field of instance.fields) {
      const fieldLabel = zh ? field.label : (field.labelEn ?? field.label)
      const fieldDesc = zh ? field.description : (field.descriptionEn ?? field.description)
      const options = field.options?.map(option => ({
        value: option.value,
        label: zh ? option.label : (option.labelEn ?? option.label),
      }))
      list.push({
        key: field.key,
        type: field.type,
        label: fieldLabel,
        icon: inferFieldIcon(field),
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
        visibleWhen: combineFieldVisibility(field.visibleWhen),
        group,
      })
    }
    return list
  }, [instance, roleOptions, supportsInstances, zh])

  const commitSaveInstance = async (nextValues: Readonly<Record<string, unknown>>) => {
    if (!instance) return
    setSaving(true)
    try {
      if (supportsInstances) {
        const patch = extractInstancePatch(nextValues)
        const res = await fetch(`/api/auth/providers/instances/${encodeURIComponent(instance.id)}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(patch.displayName ? { displayName: patch.displayName } : {}),
            enabled: patch.enabled,
            allowRegistration: patch.allowRegistration,
            defaultRoleId: patch.defaultRoleId,
            config: patch.config,
          }),
        })
        if (!res.ok) {
          const err = await res.json().catch(() => ({})) as { message?: string }
          notify('error', err.message ?? (zh ? '保存失败，请检查配置格式。' : 'Failed to save sign-in settings.'))
          return
        }
        const saved = await res.json() as {
          readonly instances?: AuthSettingsPayload['instances']
        }
        if (Array.isArray(saved.instances)) {
          const normalized = normalizeAuthSettingsPayload({ instances: saved.instances })
          setAllInstances(normalized.instances)
          const updated = normalized.instances.find(item => item.id === instance.id)
          if (updated) setBaseline(structuredClone(buildInstanceDraft(updated)))
        } else {
          const updatedLocal: NormalizedAuthLoginInstance = {
            ...instance,
            displayName: patch.displayName || instance.displayName,
            enabled: patch.enabled,
            allowRegistration: patch.allowRegistration,
            ...(patch.defaultRoleId === null ? {} : { defaultRoleId: patch.defaultRoleId }),
            config: patch.config,
          }
          setAllInstances(prev => prev.map(item => (item.id === instance.id ? updatedLocal : item)))
          setBaseline(structuredClone(buildInstanceDraft(updatedLocal)))
        }
        notify('success', zh ? '登录方式配置已保存。' : 'Sign-in settings saved.')
        return
      }

      const payload = serializeLegacyProvidersUpdate(instance.id, nextValues, allInstances)
      const res = await fetch('/api/auth/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '保存失败，请检查配置格式。' : 'Failed to save sign-in settings.'))
        return
      }
      const saved = await res.json() as AuthSettingsPayload
      const normalized = normalizeAuthSettingsPayload(saved)
      setAllInstances(normalized.instances)
      const updated = normalized.instances.find(item => item.id === instance.id)
      if (updated) {
        setBaseline(structuredClone(buildInstanceDraft(updated)))
      }
      notify('success', zh ? '登录方式配置已保存。' : 'Sign-in settings saved.')
    } finally {
      setSaving(false)
    }
  }

  const saveInstance = async (nextValues: Readonly<Record<string, unknown>>) => {
    if (supportsInstances && isLastActiveInstance && nextValues.enabled === false) {
      setPendingLastDisable(nextValues)
      return
    }
    await commitSaveInstance(nextValues)
  }

  const handleBackToList = () => {
    if (onBack) onBack()
    else router?.navigate({ kind: 'auth-providers' })
  }

  const deleteInstance = async () => {
    if (!instance) return
    setDeleting(true)
    try {
      const res = await fetch(`/api/auth/providers/instances/${encodeURIComponent(instance.id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '删除失败，请稍后重试。' : 'Failed to delete sign-in method.'))
        return
      }
      setConfirmDeleteOpen(false)
      notify('success', zh ? '已删除该登录方式。' : 'Sign-in method deleted.')
      handleBackToList()
    } finally {
      setDeleting(false)
    }
  }

  if (loading) {
    return (
      <section
        ref={containerRef}
        className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--form cxh-tdesign-root"
        data-settings-layout="form"
        data-manager-auth-provider-detail-page={providerId}
      >
        <LoadingState
          variant="page"
          className="cxacc-loading-state"
          label={zh ? '正在读取登录方式配置…' : 'Loading sign-in method…'}
        />
      </section>
    )
  }

  if (!instance) {
    return (
      <section
        className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--form cxh-tdesign-root"
        data-settings-layout="form"
        data-manager-auth-provider-detail-page={providerId}
      >
        <div className="cxacc-collection-card">
          <div className="cxacc-row-main">
            <div className="cxacc-title-line">
              <span className="cxacc-item-title">
                {zh ? `未找到登录方式「${providerId}」` : `Sign-in method "${providerId}" not found`}
              </span>
            </div>
            <p className="cxacc-empty-text">
              {zh
                ? '该登录方式可能已被删除，或对应认证插件已停用。'
                : 'This sign-in method may have been deleted or its auth plugin disabled.'}
            </p>
          </div>
          <Button tag="button" type="button" size="small" variant="outline" onClick={handleBackToList}>
            {zh ? '返回登录方式' : 'Back to sign-in methods'}
          </Button>
        </div>
      </section>
    )
  }

  const displayName = zh ? instance.displayName : (instance.displayNameEn ?? instance.displayName)
  const typeLabel = zh ? instance.typeLabel : (instance.typeLabelEn ?? instance.typeLabel)
  const statusNote = zh ? instance.statusNote : (instance.statusNoteEn ?? instance.statusNote)
  const status = authProviderStatusMeta(instance, zh)
  const iconToken = authProviderIconToken(instance.type, instance.protocol)
  const protocolText = authProviderProtocolLabel(instance.protocol)

  return (
    <section
      ref={containerRef}
      className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--form cxh-tdesign-root"
      data-settings-layout="form"
      data-manager-auth-provider-detail-page={instance.id}
    >
      {onBack === undefined
        ? null
        : (
          <div className="cxacc-inline-breadcrumb" data-auth-provider-inline-back="true">
            <Button
              tag="button"
              type="button"
              size="small"
              variant="text"
              icon={<HostIcon token="back" size={14} />}
              onClick={handleBackToList}
            >
              {zh ? '登录方式' : 'Sign-in methods'}
            </Button>
            <span className="cxacc-inline-breadcrumb-sep" aria-hidden="true">/</span>
            <span className="cxacc-inline-breadcrumb-current">{displayName}</span>
          </div>
        )}

      <div className="cxacc-provider-summary" data-auth-provider-summary={instance.id}>
        <span className="cxacc-card-icon" aria-hidden="true">
          <HostIcon token={iconToken} surfaceToken={iconToken} size={18} />
        </span>
        <div className="cxacc-row-main">
          <div className="cxacc-title-line">
            <h3 className="cxacc-provider-summary-title">{displayName}</h3>
            <span className="cxacc-pill" data-tone="neutral">{typeLabel} · {protocolText}</span>
            <code className="cxacc-field-key">{instance.id}</code>
            <span className="cxacc-pill" data-tone={status.tone}>{status.label}</span>
            {instance.enabled && !instance.allowRegistration
              ? (
                <span className="cxacc-pill" data-tone="warning" data-auth-provider-reg-closed={instance.id}>
                  {zh ? '仅限已有账号' : 'Existing accounts only'}
                </span>
              )
              : null}
          </div>
          {statusNote ? <p className="cxacc-provider-subtitle">{statusNote}</p> : null}
        </div>
      </div>

      <div className="cxacc-schema-form" data-accounts-section="auth-provider-detail">
        <SchemaForm
          identity={`manager-auth-provider-${instance.id}`}
          fields={fields}
          value={draft}
          baseline={baseline}
          locale={locale}
          saving={saving}
          onChange={({ value }) => setDraft(value as Record<string, unknown>)}
          onSubmit={({ value }) => saveInstance(value)}
        />
      </div>

      {supportsInstances
        ? (
          <section className="cxf-section" data-accounts-section="auth-provider-danger">
            <header className="cxf-section-heading">
              <h3>{zh ? '危险操作' : 'Danger zone'}</h3>
            </header>
            <div className="cxacc-danger-card">
              <div className="cxacc-row-main">
                <span className="cxacc-item-title">
                  {zh ? '删除此登录方式' : 'Delete this sign-in method'}
                </span>
                <p className="cxacc-provider-subtitle">
                  {zh
                    ? '删除后将移除此登录实例及其回调地址；已有账号记录不会被删除。'
                    : 'Removes this sign-in instance and its callback URL; existing account records remain.'}
                </p>
              </div>
              <Button
                tag="button"
                type="button"
                size="small"
                theme="danger"
                variant="outline"
                data-auth-provider-delete="true"
                onClick={() => setConfirmDeleteOpen(true)}
              >
                {zh ? '删除此登录方式' : 'Delete sign-in method'}
              </Button>
            </div>

            <HostDialog
              open={confirmDeleteOpen}
              tone="danger"
              width="small"
              title={zh ? `删除「${displayName}」？` : `Delete "${displayName}"?`}
              description={isLastActiveInstance
                ? (zh
                  ? `警告：「${displayName}」是当前最后一个已启用的登录方式。删除后，所有外部成员将无法登录（仅本机 loopback 管理员仍可访问）。`
                  : `Warning: "${displayName}" is the last active sign-in method. Deleting it will prevent external members from signing in (loopback admin remains accessible).`)
                : (zh
                  ? `实例标识 ${instance.id} 将被移除，成员将无法再通过该入口登录。`
                  : `Instance "${instance.id}" will be removed and members will no longer be able to sign in through it.`)}
              onClose={() => {
                if (!deleting) setConfirmDeleteOpen(false)
              }}
              actions={
                <>
                  <HostDialogAction
                    variant="secondary"
                    disabled={deleting}
                    onClick={() => setConfirmDeleteOpen(false)}
                  >
                    {zh ? '取消' : 'Cancel'}
                  </HostDialogAction>
                  <HostDialogAction
                    variant="primary"
                    disabled={deleting}
                    data-auth-provider-confirm-delete="true"
                    onClick={() => void deleteInstance()}
                  >
                    {zh ? '确认删除' : 'Delete'}
                  </HostDialogAction>
                </>
              }
            />
          </section>
        )
        : null}

      <HostDialog
        open={pendingLastDisable !== null}
        tone="danger"
        width="small"
        title={zh ? '禁止最后一个已启用的登录方式？' : 'Disable the last active sign-in method?'}
        description={zh
          ? `停用「${displayName}」后，所有外部成员（含已有账号与新用户）都将无法通过任何外部入口登录（本机 loopback 管理员不受影响）。`
          : `Disabling "${displayName}" blocks all external sign-ins (existing and new users) until another method is enabled. Loopback admin access remains available.`}
        onClose={() => {
          setPendingLastDisable(null)
          setDraft(structuredClone(baseline))
        }}
        actions={
          <>
            <HostDialogAction
              variant="secondary"
              onClick={() => {
                setPendingLastDisable(null)
                setDraft(structuredClone(baseline))
              }}
            >
              {zh ? '取消' : 'Cancel'}
            </HostDialogAction>
            <HostDialogAction
              variant="primary"
              data-auth-provider-confirm-last-disable="true"
              onClick={() => {
                const candidate = pendingLastDisable
                setPendingLastDisable(null)
                if (candidate) void commitSaveInstance(candidate)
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
