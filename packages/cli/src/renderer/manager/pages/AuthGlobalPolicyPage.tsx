import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import {
  type AuthOnboardingRoleOption,
  type AuthSettingsPayload,
  normalizeAuthSettingsPayload,
  type NormalizedAuthOnboardingPolicy,
  normalizeOnboardingPolicy,
} from '../model/auth-settings.js'
import type { ManagerRouter } from '../model/routes.js'

const DEFAULT_POLICY: NormalizedAuthOnboardingPolicy = {
  allowLogin: true,
  allowRegistration: true,
  approvalMode: 'approval',
  defaultRoleId: 'member',
  requireApplicationNote: false,
}

function onboardingToRecord(policy: NormalizedAuthOnboardingPolicy): Record<string, unknown> {
  return {
    allowLogin: policy.allowLogin,
    allowRegistration: policy.allowRegistration,
    approvalMode: policy.approvalMode,
    defaultRoleId: policy.defaultRoleId,
    requireApplicationNote: policy.requireApplicationNote,
  }
}

/** Dedicated secondary page (`← 登录方式 / 全局登录与注册策略`) for global sign-in & registration policy via SchemaForm. */
export function AuthGlobalPolicyPage({
  locale,
  router,
  notifications,
  onBack,
  initialPolicy,
  initialRoles,
}: {
  readonly locale: string
  readonly router?: Pick<ManagerRouter, 'navigate' | 'back'>
  readonly notifications?: NotificationCenter
  readonly onBack?: () => void
  readonly initialPolicy?: NormalizedAuthOnboardingPolicy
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
  const [loading, setLoading] = useState(initialPolicy === undefined)
  const [saving, setSaving] = useState(false)
  const [roles, setRoles] = useState<readonly AuthOnboardingRoleOption[] | undefined>(initialRoles)
  const [draft, setDraft] = useState<Record<string, unknown>>(() => onboardingToRecord(initialPolicy ?? DEFAULT_POLICY))
  const [baseline, setBaseline] = useState<Record<string, unknown>>(() =>
    structuredClone(onboardingToRecord(initialPolicy ?? DEFAULT_POLICY))
  )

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

  const loadPolicy = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/auth/settings', { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as AuthSettingsPayload
        const normalized = normalizeAuthSettingsPayload(data)
        const resolved = normalized.onboardingPolicy ?? DEFAULT_POLICY
        const record = onboardingToRecord(resolved)
        setDraft(record)
        setBaseline(structuredClone(record))
        if (Array.isArray(normalized.onboardingRoles) && normalized.onboardingRoles.length > 0) {
          setRoles(normalized.onboardingRoles)
        }
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (initialPolicy !== undefined) {
      const record = onboardingToRecord(initialPolicy)
      setDraft(record)
      setBaseline(structuredClone(record))
      setRoles(initialRoles)
      setLoading(false)
      return
    }
    void loadPolicy()
  }, [initialPolicy, initialRoles, loadPolicy])

  const roleOptions = useMemo(() => {
    if (roles && roles.length > 0) {
      return roles.map(role => ({
        value: role.id,
        label: zh ? role.label : (role.labelEn ?? role.label),
      }))
    }
    return [
      { value: 'member', label: zh ? '成员' : 'Member' },
      { value: 'viewer', label: zh ? '只读访客' : 'Viewer' },
      { value: 'admin', label: zh ? '管理员' : 'Admin' },
    ]
  }, [roles, zh])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'onboarding-policy',
      description: zh
        ? '独立控制外部账号登录开关与新用户注册开关；关闭注册时，已有账号仍可正常登录。'
        : 'Independently control external sign-in and new user registration. Disabling registration keeps existing accounts working.',
    } as const
    return [
      {
        key: 'allowLogin',
        type: 'boolean',
        label: zh ? '允许外部账号登录' : 'Allow external sign-in',
        description: zh
          ? '关闭后将全局暂停所有外部 SSO 登录（适合维护或临时封控；本机 loopback 管理员不受影响）。'
          : 'When off, pauses all external SSO sign-ins globally for maintenance or lockdown (loopback admin remains available).',
        icon: 'host:shield-check',
        defaultValue: true,
        group,
      },
      {
        key: 'allowRegistration',
        type: 'boolean',
        label: zh ? '允许新用户注册' : 'Allow new user registrations',
        description: zh
          ? '关闭后全局禁止通过任何登录方式注册或申请新账号，已有活跃账号仍可正常登录。'
          : 'When off, blocks all new registrations and access requests across every provider while active accounts continue signing in.',
        icon: 'host:user',
        defaultValue: true,
        group,
      },
      {
        key: 'approvalMode',
        type: 'radio',
        label: zh ? '新用户审核方式' : 'New user approval',
        icon: 'host:settings',
        defaultValue: 'approval',
        visibleWhen: { field: 'allowRegistration', equals: true },
        group,
        options: [
          { value: 'approval', label: zh ? '需管理员审批' : 'Require approval', icon: 'host:shield-check' },
          { value: 'auto-approve', label: zh ? '自动通过' : 'Auto-approve', icon: 'host:user' },
        ],
      },
      {
        key: 'defaultRoleId',
        type: 'select',
        label: zh ? '默认角色组' : 'Default role group',
        description: zh
          ? '新账号审批通过或自动激活时默认分配的角色组（可被单个登录方式覆盖）。'
          : 'Default role group assigned to newly approved or auto-activated accounts (can be overridden per instance).',
        icon: 'host:layers',
        defaultValue: 'member',
        options: roleOptions,
        visibleWhen: { field: 'allowRegistration', equals: true },
        group,
      },
      {
        key: 'requireApplicationNote',
        type: 'boolean',
        label: zh ? '申请说明必填' : 'Require application note',
        description: zh
          ? '要求待审批用户在「申请使用」页面填写使用场景或备注说明。'
          : 'Require pending users to include a note when submitting an access request.',
        icon: 'host:info',
        defaultValue: false,
        visibleWhen: values => values.allowRegistration === true && values.approvalMode === 'approval',
        group,
      },
    ]
  }, [roleOptions, zh])

  const savePolicy = async (nextDraft: Readonly<Record<string, unknown>>) => {
    setSaving(true)
    try {
      const allowLogin = nextDraft.allowLogin !== false
      const allowRegistration = nextDraft.allowRegistration !== false
      const approvalMode: 'approval' | 'auto-approve' = nextDraft.approvalMode === 'auto-approve'
        ? 'auto-approve'
        : 'approval'
      const defaultRoleId = typeof nextDraft.defaultRoleId === 'string' && nextDraft.defaultRoleId.trim()
        ? nextDraft.defaultRoleId.trim()
        : 'member'
      const requireApplicationNote = Boolean(nextDraft.requireApplicationNote)
      const mode = allowRegistration ? approvalMode : 'invite-only'
      const res = await fetch('/api/auth/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          onboardingPolicy: {
            allowLogin,
            allowRegistration,
            approvalMode,
            mode,
            defaultRoleId,
            requireApplicationNote,
          },
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '策略保存失败。' : 'Failed to save policy.'))
        return
      }
      const saved = await res.json() as AuthSettingsPayload
      const committed = saved.onboardingPolicy
        ? normalizeOnboardingPolicy(saved.onboardingPolicy)
        : { allowLogin, allowRegistration, approvalMode, defaultRoleId, requireApplicationNote }
      setBaseline(structuredClone(onboardingToRecord(committed)))
      notify('success', zh ? '全局登录与注册策略已保存。' : 'Global sign-in & registration policy saved.')
    } finally {
      setSaving(false)
    }
  }

  const handleBack = () => {
    if (onBack) onBack()
    else router?.navigate({ kind: 'auth-providers' })
  }

  if (loading) {
    return (
      <section
        ref={containerRef}
        className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--form cxh-tdesign-root"
        data-settings-layout="form"
        data-manager-auth-global-policy-page="true"
      >
        <LoadingState
          variant="page"
          className="cxacc-loading-state"
          label={zh ? '正在读取全局策略…' : 'Loading global policy…'}
        />
      </section>
    )
  }

  return (
    <section
      ref={containerRef}
      className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--form cxh-tdesign-root"
      data-settings-layout="form"
      data-manager-auth-global-policy-page="true"
    >
      {onBack === undefined
        ? null
        : (
          <div className="cxacc-inline-breadcrumb" data-auth-global-policy-inline-back="true">
            <Button
              tag="button"
              type="button"
              size="small"
              variant="text"
              icon={<HostIcon token="back" size={14} />}
              onClick={handleBack}
            >
              {zh ? '登录方式' : 'Sign-in methods'}
            </Button>
            <span className="cxacc-inline-breadcrumb-sep" aria-hidden="true">/</span>
            <span className="cxacc-inline-breadcrumb-current">
              {zh ? '全局登录与注册策略' : 'Login & registration policy'}
            </span>
          </div>
        )}

      <div className="cxacc-schema-form" data-accounts-section="onboarding-policy">
        <SchemaForm
          identity="manager-auth-onboarding-policy"
          fields={fields}
          value={draft}
          baseline={baseline}
          locale={locale}
          saving={saving}
          onChange={({ value }) => setDraft(value as Record<string, unknown>)}
          onSubmit={({ value }) => savePolicy(value)}
        />
      </div>
    </section>
  )
}
