import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import {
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
import {
  PermissionPolicySchemaForm,
  type ScopeOverrideState,
  useStandaloneHostThemeRef,
} from '../components/PermissionPolicySchemaForm.js'
import type { ManagerRouter } from '../model/routes.js'

/**
 * Dedicated Role Group Detail secondary page (`← 角色组 / <角色名>`, `1000px` form column).
 * Built-in roles are clearly read-only; custom roles support real-time auto-save for
 * basic info (`名称`, `描述`) and the full dynamic permission policy tree via `SchemaForm`.
 */
export function RoleGroupDetailPage({
  roleId,
  locale,
  router,
  notifications,
}: {
  readonly roleId: string
  readonly locale: string
  readonly router?: ManagerRouter
  readonly notifications?: NotificationCenter
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const themeRef = useStandaloneHostThemeRef()
  const [loading, setLoading] = useState(true)
  const [role, setRole] = useState<RbacRoleDefinition | null>(null)
  const [memberCount, setMemberCount] = useState(0)
  const [catalog, setCatalog] = useState<DynamicPermissionCatalog>(() => ({
    version: 1,
    generatedAt: '',
    systemCapabilities: HOST_SYSTEM_CAPABILITIES,
    plugins: [],
  }))
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:role-detail',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.roles', type, message })
    bound?.dispose()
  }, [notifications])

  const loadDetail = useCallback(async () => {
    setLoading(true)
    try {
      const [catalogRes, accountsRes] = await Promise.all([
        fetch('/api/rbac/catalog', { credentials: 'same-origin' }),
        fetch('/api/accounts', { credentials: 'same-origin' }).catch(() => null),
      ])
      if (catalogRes.ok) {
        const data = await catalogRes.json() as {
          readonly catalog?: DynamicPermissionCatalog
          readonly roles?: readonly RbacRoleDefinition[]
        }
        if (data.catalog) setCatalog(data.catalog)
        const matched = (data.roles ?? []).find(item => item.id === roleId) ?? null
        setRole(matched)
      }
      if (accountsRes?.ok) {
        const data = await accountsRes.json() as { readonly accounts?: readonly ManagerAccountRecord[] }
        setMemberCount((data.accounts ?? []).filter(item => item.role === roleId).length)
      }
    } finally {
      setLoading(false)
    }
  }, [roleId])

  useEffect(() => {
    void loadDetail()
  }, [loadDetail])

  const persistRole = useCallback(async (patch: {
    readonly label?: string
    readonly description?: string
    readonly allow?: readonly string[]
    readonly deny?: readonly string[]
  }) => {
    const res = await fetch(`/api/rbac/roles/${encodeURIComponent(roleId)}`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (!res.ok) {
      notify('error', zh ? '保存角色组变更失败。' : 'Failed to save role group changes.')
      return
    }
    const data = await res.json() as { readonly role: RbacRoleDefinition }
    setRole(data.role)
  }, [notify, roleId, zh])

  const deleteRole = async () => {
    setDeleting(true)
    try {
      const res = await fetch(`/api/rbac/roles/${encodeURIComponent(roleId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      if (!res.ok) {
        notify('error', zh ? '删除角色组失败。' : 'Failed to delete role group.')
        return
      }
      setConfirmDeleteOpen(false)
      notify('success', zh ? '角色组已删除。' : 'Role group deleted.')
      router?.navigate({ kind: 'roles' })
    } finally {
      setDeleting(false)
    }
  }

  const isBuiltin = role?.builtin === true
  const allowSet = useMemo(() => new Set(role?.allow ?? []), [role?.allow])
  const denySet = useMemo(() => new Set(role?.deny ?? []), [role?.deny])

  const effectivePolicy = useMemo(
    () =>
      evaluateEffectivePermissions({
        isAdmin: role?.id === 'admin',
        roleId: role?.id ?? roleId,
        ...(role ? { role } : {}),
      }),
    [role, roleId],
  )

  const handleScopeChange = useCallback((scope: string, next: ScopeOverrideState) => {
    if (!role || role.builtin) return
    const nextAllow = new Set(role.allow)
    const nextDeny = new Set(role.deny)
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
    const allow = [...nextAllow].sort()
    const deny = [...nextDeny].sort()
    setRole({ ...role, allow, deny })
    void persistRole({ allow, deny })
  }, [persistRole, role])

  const basicFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'role-basic',
      title: zh ? '基本信息' : 'Basic Information',
      description: isBuiltin
        ? (zh
          ? '内置角色组由系统维护，不可修改名称或默认权限。'
          : 'Built-in role groups are system-managed and read-only.')
        : (zh
          ? '修改角色组名称与说明，变更立即自动保存。'
          : 'Edit role group name and description. Changes save automatically.'),
    } as const
    return [
      {
        key: 'label',
        type: 'string',
        label: zh ? '角色组名称' : 'Name',
        description: zh ? '展示在账号管理与权限选择器中的名称。' : 'Display name shown across account management.',
        icon: 'host:layers',
        readOnly: isBuiltin,
        disabled: isBuiltin,
        group,
      },
      {
        key: 'description',
        type: 'string',
        label: zh ? '说明' : 'Description',
        description: zh ? '简述该角色组的职责范围与适用成员。' : 'Briefly describe the scope of this role group.',
        icon: 'host:file',
        readOnly: isBuiltin,
        disabled: isBuiltin,
        group,
      },
    ]
  }, [isBuiltin, zh])

  const basicValue = useMemo<Readonly<Record<string, unknown>>>(() => ({
    label: role ? (zh ? role.label : (role.labelEn ?? role.label)) : '',
    description: role ? (zh ? (role.description ?? '') : (role.descriptionEn ?? role.description ?? '')) : '',
  }), [role, zh])

  if (loading) {
    return (
      <section className="cxh-tdesign-root cxr-settings-column cxr-settings-column--form" data-settings-layout="form">
        <LoadingState variant="page" label={zh ? '正在读取角色组详情…' : 'Loading role group…'} />
      </section>
    )
  }

  if (!role) {
    return (
      <section className="cxh-tdesign-root cxr-settings-column cxr-settings-column--form" data-settings-layout="form">
        <EmptyState
          icon="outlets"
          state="empty"
          title={zh ? '未找到该角色组' : 'Role group not found'}
          description={zh ? '该角色组可能已被删除，请返回角色组列表查看。' : 'This role group may have been deleted.'}
          action={router
            ? {
              label: zh ? '返回角色组' : 'Back to role groups',
              onClick: () =>
                router.navigate({ kind: 'roles' }),
            }
            : undefined}
        />
      </section>
    )
  }

  const displayLabel = zh ? role.label : (role.labelEn ?? role.label)

  return (
    <section
      ref={themeRef}
      className="cxh-tdesign-root cxrbac-detail-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-role-detail-page={role.id}
    >
      <header className="cxrbac-summary-card">
        <span className="cxacc-card-icon cxrbac-summary-icon" aria-hidden="true">
          <HostIcon
            token={role.id === 'admin' ? 'host:shield-check' : 'host:layers'}
            surfaceToken={role.id === 'admin' ? 'host:shield-check' : 'host:layers'}
            size={18}
          />
        </span>
        <div className="cxrbac-summary-main">
          <div className="cxacc-title-line">
            <h2 className="cxrbac-summary-title">{displayLabel}</h2>
            <code className="cxacc-field-key">{role.id}</code>
            <span className="cxacc-pill" data-tone={isBuiltin ? 'neutral' : 'success'}>
              {isBuiltin ? (zh ? '内置' : 'Built-in') : (zh ? '自定义' : 'Custom')}
            </span>
            <span className="cxacc-pill" data-tone="neutral">
              {zh ? `${memberCount} 位成员` : `${memberCount} member${memberCount === 1 ? '' : 's'}`}
            </span>
          </div>
          {role.description
            ? <p className="cxrbac-summary-meta">{zh ? role.description : (role.descriptionEn ?? role.description)}</p>
            : null}
        </div>
      </header>

      {isBuiltin
        ? (
          <div className="cxrbac-immutable-notice" data-rbac-builtin-readonly="true">
            {zh
              ? '此角色组为内置默认模板（只读）。如需调整权限组合，请在「角色组」列表中基于此模板新建自定义角色组。'
              : 'This built-in role group is read-only. Create a custom role group from it to customize permissions.'}
          </div>
        )
        : null}

      <SchemaForm
        identity={`role-basic-${role.id}`}
        fields={basicFields}
        value={basicValue}
        locale={locale}
        hideFooter
        onChange={({ value }) => {
          if (isBuiltin) return
          const nextLabel = typeof value.label === 'string' && value.label.trim() ? value.label.trim() : role.label
          const nextDesc = typeof value.description === 'string' ? value.description : (role.description ?? '')
          if (nextLabel !== role.label || nextDesc !== (role.description ?? '')) {
            setRole({ ...role, label: nextLabel, description: nextDesc })
            void persistRole({ label: nextLabel, description: nextDesc })
          }
        }}
      />

      <PermissionPolicySchemaForm
        identity={`role-permissions-${role.id}`}
        mode="role"
        catalog={catalog}
        allowSet={allowSet}
        denySet={denySet}
        effectivePolicy={effectivePolicy}
        disabled={isBuiltin}
        locale={locale}
        onScopeChange={handleScopeChange}
      />

      {!isBuiltin
        ? (
          <section className="cxf-section cxrbac-danger-section">
            <header className="cxf-section-heading">
              <div className="cxf-section-heading-main">
                <h3>{zh ? '危险操作' : 'Danger Zone'}</h3>
                <p>
                  {zh
                    ? '删除自定义角色组后，原属于该角色组的成员将回退为最小权限，需重新分配角色组。'
                    : 'Deleting a custom role group removes its template; assigned members should be moved to another role.'}
                </p>
              </div>
            </header>
            <div className="cxf-form-grid">
              <div className="cxrbac-danger-row">
                <div>
                  <div className="cxrbac-danger-title">{zh ? '删除角色组' : 'Delete role group'}</div>
                  <p className="cxrbac-danger-desc">
                    {zh
                      ? `当前关联 ${memberCount} 位成员。此操作不可撤销。`
                      : `${memberCount} assigned member(s). Cannot be undone.`}
                  </p>
                </div>
                <Button
                  tag="button"
                  type="button"
                  size="small"
                  theme="danger"
                  variant="outline"
                  data-role-delete-trigger="true"
                  onClick={() => setConfirmDeleteOpen(true)}
                >
                  {zh ? '删除角色组' : 'Delete role group'}
                </Button>
              </div>
            </div>
          </section>
        )
        : null}

      <HostDialog
        open={confirmDeleteOpen}
        tone="danger"
        width="small"
        title={zh ? `删除角色组「${displayLabel}」？` : `Delete role group "${displayLabel}"?`}
        description={zh
          ? '删除后无法恢复。请确认不再需要此自定义角色组模板。'
          : 'This action cannot be undone.'}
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
              data-role-delete-confirm="true"
              onClick={() => void deleteRole()}
            >
              {zh ? '确认删除' : 'Delete'}
            </Button>
          </>
        }
      />
    </section>
  )
}
