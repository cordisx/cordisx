import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import type { ManagerAccountRecord } from '../../../cli/manager-account-store.js'
import { BUILTIN_ROLE_DEFINITIONS, type RbacRoleDefinition, ROLE_ID_PATTERN } from '../../../rbac-policy.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostDialog } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import { useStandaloneHostThemeRef, useSwrRevalidate } from '../components/PermissionPolicySchemaForm.js'
import type { ManagerRouter } from '../model/routes.js'

function deriveRoleIdFromName(label: string): string {
  const ascii = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  if (ascii.length >= 2 && ROLE_ID_PATTERN.test(ascii)) return ascii.slice(0, 32)
  return `role-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Top-level Settings page `账号 / 角色组` (`1000px` unified browse item-list).
 * Lists built-in and custom role groups with member counts and navigates to
 * `← 角色组 / <角色名>` on click.
 */
export function RoleGroupsPage({
  locale,
  router,
  notifications,
}: {
  readonly locale: string
  readonly router?: ManagerRouter
  readonly notifications?: NotificationCenter
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const themeRef = useStandaloneHostThemeRef()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [query, setQuery] = useState('')
  const [roles, setRoles] = useState<readonly RbacRoleDefinition[]>(BUILTIN_ROLE_DEFINITIONS)
  const [accounts, setAccounts] = useState<readonly ManagerAccountRecord[]>([])
  const [createOpen, setCreateOpen] = useState(false)
  const [newLabel, setNewLabel] = useState('')
  const [newRoleId, setNewRoleId] = useState('')
  const [baseTemplateId, setBaseTemplateId] = useState('member')
  const [creating, setCreating] = useState(false)
  const hasLoadedRef = useRef(false)

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:roles',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.roles', type, message })
    bound?.dispose()
  }, [notifications])

  const loadRoles = useCallback(async (opts?: { readonly background?: boolean }) => {
    if (!opts?.background && !hasLoadedRef.current) setLoading(true)
    try {
      const [rolesRes, accountsRes] = await Promise.all([
        fetch('/api/rbac/roles', { credentials: 'same-origin' }),
        fetch('/api/accounts', { credentials: 'same-origin' }).catch(() => null),
      ])
      if (rolesRes.ok) {
        const data = await rolesRes.json() as { readonly roles?: readonly RbacRoleDefinition[] }
        if (Array.isArray(data.roles) && data.roles.length > 0) setRoles(data.roles)
        setLoadError(false)
        hasLoadedRef.current = true
      } else if (!hasLoadedRef.current) {
        setLoadError(true)
      }
      if (accountsRes?.ok) {
        const data = await accountsRes.json() as { readonly accounts?: readonly ManagerAccountRecord[] }
        setAccounts(data.accounts ?? [])
      }
    } catch {
      if (!hasLoadedRef.current) setLoadError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadRoles()
  }, [loadRoles])

  useSwrRevalidate(() => loadRoles({ background: true }))

  const memberCountByRole = useMemo(() => {
    const counts = new Map<string, number>()
    for (const account of accounts) {
      counts.set(account.role, (counts.get(account.role) ?? 0) + 1)
    }
    return counts
  }, [accounts])

  const openRoleDetail = (role: RbacRoleDefinition) => {
    router?.navigate({
      kind: 'role-detail',
      roleId: role.id,
      label: zh ? role.label : (role.labelEn ?? role.label),
    })
  }

  const createRoleGroup = async () => {
    const label = newLabel.trim()
    const id = (newRoleId.trim() || deriveRoleIdFromName(label)).toLowerCase()
    if (!label || !ROLE_ID_PATTERN.test(id)) {
      notify('error', zh ? '请填写有效的角色组名称与标识（字母/数字/-/_）。' : 'Enter a valid role group name and ID.')
      return
    }
    const baseRole = roles.find(item => item.id === baseTemplateId)
    const initialAllow = baseRole && baseRole.id !== 'admin' ? baseRole.allow : []
    const initialDeny = baseRole && baseRole.id !== 'admin' ? baseRole.deny : []
    setCreating(true)
    try {
      const res = await fetch('/api/rbac/roles', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id,
          label,
          allow: initialAllow,
          deny: initialDeny,
        }),
      })
      if (!res.ok) {
        notify('error', zh ? '创建角色组失败，请检查标识是否重复。' : 'Failed to create role group.')
        return
      }
      const data = await res.json() as { readonly role: RbacRoleDefinition }
      setRoles(prev => [...prev.filter(item => item.id !== data.role.id), data.role])
      setCreateOpen(false)
      setNewLabel('')
      setNewRoleId('')
      setBaseTemplateId('member')
      notify('success', zh ? `已创建角色组「${data.role.label}」。` : `Role group "${data.role.label}" created.`)
      openRoleDetail(data.role)
    } finally {
      setCreating(false)
    }
  }

  const normalized = query.trim().toLocaleLowerCase()
  const filteredRoles = useMemo(
    () =>
      roles.filter(role => {
        if (normalized === '') return true
        return `${role.id} ${role.label} ${role.labelEn ?? ''} ${role.description ?? ''} ${role.descriptionEn ?? ''}`
          .toLocaleLowerCase()
          .includes(normalized)
      }),
    [normalized, roles],
  )

  const templateOptions = useMemo(
    () => [
      { value: 'none', label: zh ? '空白模板（默认无额外授权）' : 'Blank (no initial grants)' },
      ...roles.filter(role => role.id !== 'admin').map(role => ({
        value: role.id,
        label: zh ? `复制自「${role.label}」` : `Copy from ${role.labelEn ?? role.label}`,
      })),
    ],
    [roles, zh],
  )

  return (
    <section
      ref={themeRef}
      className="cxh-tdesign-root cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
      data-manager-roles-page="true"
    >
      <SearchToolbar
        value={query}
        onChange={setQuery}
        placeholder={zh ? '搜索角色组名称、标识或说明…' : 'Search role groups by name, ID, or description…'}
        aria-label={zh ? '搜索角色组' : 'Search role groups'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
        actions={
          <IconButton
            tag="button"
            icon="add"
            label={zh ? '新建角色组' : 'Create role group'}
            data-create-role-group-btn="true"
            onClick={() => setCreateOpen(true)}
          />
        }
      />

      <ManagerBrowseResults
        className="cxacc-collection-list"
        role="list"
        data-roles-section="roles-list"
      >
        {loading
          ? (
            <LoadingState
              variant="page"
              className="cxacc-loading-state"
              label={zh ? '正在读取角色组…' : 'Loading role groups…'}
            />
          )
          : loadError && roles.length === 0
          ? (
            <EmptyState
              icon="outlets"
              state="empty"
              title={zh ? '读取角色组失败' : 'Failed to load role groups'}
              description={zh ? '请检查网络连接或服务端状态后重试。' : 'Check connectivity and try again.'}
              action={{ label: zh ? '重试' : 'Retry', onClick: () => void loadRoles() }}
            />
          )
          : filteredRoles.length === 0
          ? (
            <EmptyState
              icon="outlets"
              state={normalized ? 'search' : 'empty'}
              title={normalized
                ? (zh ? '没有匹配的角色组' : 'No matching role groups')
                : (zh ? '暂无角色组' : 'No role groups')}
              description={normalized
                ? (zh ? '尝试更换关键词或清除筛选条件。' : 'Try a different keyword or clear the search filter.')
                : (zh
                  ? '创建自定义角色组并分配给成员账号。'
                  : 'Create custom role groups and assign them to accounts.')}
              action={normalized
                ? { label: zh ? '清除搜索' : 'Clear search', onClick: () => setQuery('') }
                : undefined}
            />
          )
          : filteredRoles.map(role => {
            const label = zh ? role.label : (role.labelEn ?? role.label)
            const description = zh
              ? (role.description
                ?? (role.allow.length > 0 ? `默认授予 ${role.allow.length} 项权限规则` : '默认仅可访问个人偏好设置'))
              : (role.descriptionEn ?? role.description
                ?? (role.allow.length > 0
                  ? `${role.allow.length} default permission rules`
                  : 'Personal preferences only'))
            const count = memberCountByRole.get(role.id) ?? 0

            return (
              <div
                key={role.id}
                className="cxacc-collection-card cxrbac-browse-row"
                role="listitem"
                tabIndex={0}
                data-role-group-item={role.id}
                onClick={() => openRoleDetail(role)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    openRoleDetail(role)
                  }
                }}
              >
                <span className="cxacc-card-icon" aria-hidden="true">
                  <HostIcon
                    token={role.id === 'admin' ? 'host:shield-check' : 'host:layers'}
                    surfaceToken={role.id === 'admin' ? 'host:shield-check' : 'host:layers'}
                    size={16}
                  />
                </span>
                <div className="cxacc-row-main">
                  <div className="cxacc-title-line">
                    <span className="cxacc-item-title">{label}</span>
                    <code className="cxacc-field-key">{role.id}</code>
                    <span className="cxacc-pill" data-tone={role.builtin ? 'neutral' : 'success'}>
                      {role.builtin ? (zh ? '内置' : 'Built-in') : (zh ? '自定义' : 'Custom')}
                    </span>
                    <span className="cxacc-pill" data-tone="neutral">
                      {zh ? `${count} 位成员` : `${count} member${count === 1 ? '' : 's'}`}
                    </span>
                  </div>
                  <p className="cxrbac-row-subtitle">{description}</p>
                </div>
                <div className="cxrbac-row-trailing">
                  <span className="cxrbac-row-chevron" aria-hidden="true">›</span>
                </div>
              </div>
            )
          })}
      </ManagerBrowseResults>

      <HostDialog
        open={createOpen}
        width="small"
        className="cxh-tdesign-root"
        data-create-role-dialog="true"
        title={zh ? '新建角色组' : 'New Role Group'}
        description={zh
          ? '创建自定义角色组后将自动进入详情页配置具体权限策略。'
          : 'You will be taken to the role group detail page to configure permissions.'}
        onClose={() => {
          if (!creating) setCreateOpen(false)
        }}
        actions={
          <>
            <Button
              tag="button"
              type="button"
              variant="outline"
              disabled={creating}
              onClick={() => setCreateOpen(false)}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              tag="button"
              type="button"
              theme="primary"
              loading={creating}
              disabled={creating || newLabel.trim().length === 0}
              data-create-role-submit="true"
              onClick={() => void createRoleGroup()}
            >
              {zh ? '创建并配置权限' : 'Create & configure'}
            </Button>
          </>
        }
      >
        <div className="cxrbac-dialog-fields">
          <div className="cxrbac-dialog-field">
            <label className="cxrbac-dialog-label">
              {zh ? '角色组名称' : 'Role group name'}
            </label>
            <Input
              placeholder={zh ? '例如：运维配置员' : 'e.g. Ops Editor'}
              value={newLabel}
              onChange={value => setNewLabel(String(value))}
            />
          </div>
          <div className="cxrbac-dialog-field">
            <label className="cxrbac-dialog-label">
              {zh ? '角色标识（可选，默认自动生成）' : 'Role ID (optional)'}
            </label>
            <Input
              placeholder={zh ? '例如：ops-editor' : 'e.g. ops-editor'}
              value={newRoleId}
              onChange={value => setNewRoleId(String(value))}
            />
          </div>
          <div className="cxrbac-dialog-field">
            <label className="cxrbac-dialog-label">
              {zh ? '初始权限模板' : 'Base permission template'}
            </label>
            <Select
              value={baseTemplateId}
              options={templateOptions}
              onChange={next => setBaseTemplateId(String(next))}
            />
          </div>
        </div>
      </HostDialog>
    </section>
  )
}
