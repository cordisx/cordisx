import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import useSWR from 'swr'
import { Button } from 'tdesign-react/es/button/index.js'
import { Checkbox } from 'tdesign-react/es/checkbox/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import {
  type ApiKeyKind,
  type CreateApiKeyResponse,
  isApiKeyExpiredAt,
  type ListApiKeysResponse,
  type MaskedApiKeyRecord,
} from '../../../auth/api-key-contracts.js'
import {
  type DynamicPermissionCatalog,
  HOST_SYSTEM_CAPABILITIES,
  type HostCapabilityDescriptor,
} from '../../../rbac-policy.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { HostDialog } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import { type ManagerTab, ManagerTabs } from '../components/ManagerTabs.js'
import { useManagerPermissions } from '../model/rbac-client.js'
import type { ManagerRouter } from '../model/routes.js'

type ApiKeysTabId = 'user' | 'admin'
type AdminScopeMode = 'all' | 'custom'

const API_KEYS_SWR_KEY = '/api/auth/api-keys'

async function fetchApiKeysList(): Promise<ListApiKeysResponse> {
  const res = await fetch(API_KEYS_SWR_KEY, { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json() as ListApiKeysResponse
  return {
    keys: Array.isArray(data.keys) ? data.keys : [],
    canManageAdminKeys: Boolean(data.canManageAdminKeys),
  }
}

const EXPIRY_OPTIONS_ZH = [
  { value: '7', label: '7 天' },
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: '365', label: '365 天' },
  { value: 'never', label: '永不过期' },
] as const

const EXPIRY_OPTIONS_EN = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '365 days' },
  { value: 'never', label: 'Never expires' },
] as const

function formatShortDate(iso: string | null, locale: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  return date.toLocaleDateString(locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

function summarizeScopes(record: MaskedApiKeyRecord, zh: boolean): string {
  if (record.kind === 'user') {
    if (record.scopes.includes('*')) return zh ? '个人能力' : 'Personal'
    return zh ? `${record.scopes.length} 项个人能力` : `${record.scopes.length} personal scopes`
  }
  if (record.scopes.includes('*')) return zh ? '全部平台管理' : 'Full platform admin'
  return zh ? `${record.scopes.length} 项平台权限` : `${record.scopes.length} admin scopes`
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below
  }
  return false
}

/**
 * Unified Settings page `账号 / API 密钥` (`1000px` centered browse column).
 * - Non-admins see and manage their own personal `cxk_usr_…` keys.
 * - Admins switch cleanly between `个人密钥` (`cxk_usr_…`) and `平台管理密钥` (`cxk_adm_…`).
 */
export function ApiKeysPage({
  locale,
  router,
  notifications,
}: {
  readonly locale: string
  readonly router?: ManagerRouter
  readonly notifications?: NotificationCenter
}) {
  const zh = locale.toLowerCase().startsWith('zh')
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
  const policy = useManagerPermissions()
  const {
    data: keysResponse,
    error: loadError,
    isLoading,
    mutate: mutateKeys,
  } = useSWR<ListApiKeysResponse>(API_KEYS_SWR_KEY, fetchApiKeysList, {
    keepPreviousData: true,
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
    dedupingInterval: 2_000,
  })
  const keys = useMemo<readonly MaskedApiKeyRecord[]>(() => keysResponse?.keys ?? [], [keysResponse])
  const serverCanManageAdmin = Boolean(keysResponse?.canManageAdminKeys)
  const [activeTab, setActiveTab] = useState<ApiKeysTabId>('user')
  const [query, setQuery] = useState('')
  const [togglingId, setTogglingId] = useState<string | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [createKind, setCreateKind] = useState<ApiKeyKind>('user')
  const [createName, setCreateName] = useState('')
  const [createExpiry, setCreateExpiry] = useState<string>('90')
  const [adminScopeMode, setAdminScopeMode] = useState<AdminScopeMode>('all')
  const [selectedScopes, setSelectedScopes] = useState<readonly string[]>(['host.models.manage', 'host.usage.read'])
  const [creating, setCreating] = useState(false)
  const [capabilities, setCapabilities] = useState<readonly HostCapabilityDescriptor[]>(HOST_SYSTEM_CAPABILITIES)

  const [revealed, setRevealed] = useState<CreateApiKeyResponse | null>(null)
  const [copiedTarget, setCopiedTarget] = useState<'key' | 'curl' | null>(null)

  const canManageAdminKeys = serverCanManageAdmin || policy.isAdmin || policy.can('host.accounts.manage')

  useEffect(() => {
    const ownerDoc = containerRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
    const ownerWin = ownerDoc?.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
    if (!ownerDoc || !ownerWin) return
    const onFocus = () => {
      void mutateKeys()
    }
    const onVisibilityChange = () => {
      if (ownerDoc.visibilityState === 'visible') void mutateKeys()
    }
    ownerWin.addEventListener('focus', onFocus)
    ownerDoc.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      ownerWin.removeEventListener('focus', onFocus)
      ownerDoc.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [mutateKeys])

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:api-keys',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.api-keys', type, message })
    bound?.dispose()
  }, [notifications])

  const loadCatalog = useCallback(async () => {
    if (!canManageAdminKeys) return
    try {
      const res = await fetch('/api/rbac/catalog', { credentials: 'same-origin' })
      if (!res.ok) return
      const data = await res.json() as { readonly catalog?: DynamicPermissionCatalog }
      if (data.catalog?.systemCapabilities?.length) {
        setCapabilities(data.catalog.systemCapabilities)
      }
    } catch {
      // Fallback to built-in HOST_SYSTEM_CAPABILITIES
    }
  }, [canManageAdminKeys])

  const effectiveTab: ApiKeysTabId = canManageAdminKeys ? activeTab : 'user'

  const openCreateDialog = (kind: ApiKeyKind) => {
    setCreateKind(kind)
    setCreateName('')
    setCreateExpiry('90')
    setAdminScopeMode('all')
    setSelectedScopes(['host.models.manage', 'host.usage.read'])
    setCreateOpen(true)
    if (kind === 'admin') void loadCatalog()
  }

  const toggleScope = useCallback((scope: string, checked: boolean) => {
    setSelectedScopes(prev => {
      const set = new Set(prev)
      if (checked) set.add(scope)
      else set.delete(scope)
      return [...set]
    })
  }, [])

  const submitCreate = async () => {
    const name = createName.trim()
    if (!name) return
    const expiresInDays = createExpiry === 'never' ? null : Number(createExpiry)
    const scopes = createKind === 'admin'
      ? (adminScopeMode === 'all' ? ['*'] : selectedScopes)
      : undefined
    if (createKind === 'admin' && adminScopeMode === 'custom' && selectedScopes.length === 0) {
      notify('error', zh ? '请至少选择一项平台权限。' : 'Select at least one platform scope.')
      return
    }
    setCreating(true)
    try {
      const res = await fetch('/api/auth/api-keys', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: createKind,
          name,
          ...(scopes !== undefined ? { scopes } : {}),
          expiresInDays,
        }),
      })
      if (!res.ok) {
        notify('error', zh ? '创建 API 密钥失败，请检查输入与权限。' : 'Failed to create API key.')
        return
      }
      const created = await res.json() as CreateApiKeyResponse
      void mutateKeys(
        current => ({
          keys: [created.key, ...(current?.keys ?? []).filter(item => item.id !== created.key.id)],
          canManageAdminKeys: current?.canManageAdminKeys ?? serverCanManageAdmin,
        }),
        { revalidate: true },
      )
      setCreateOpen(false)
      setCopiedTarget(null)
      setRevealed(created)
    } finally {
      setCreating(false)
    }
  }

  const handleToggleEnabled = async (record: MaskedApiKeyRecord, nextEnabled: boolean) => {
    setTogglingId(record.id)
    try {
      const res = await fetch(`/api/auth/api-keys/${encodeURIComponent(record.id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      })
      if (!res.ok) {
        notify('error', zh ? '更新密钥状态失败。' : 'Failed to update key state.')
        return
      }
      const data = await res.json() as { readonly key: MaskedApiKeyRecord }
      void mutateKeys(
        current => ({
          keys: (current?.keys ?? []).map(item => (item.id === record.id ? data.key : item)),
          canManageAdminKeys: current?.canManageAdminKeys ?? serverCanManageAdmin,
        }),
        { revalidate: true },
      )
      notify(
        'success',
        nextEnabled
          ? (zh ? `已启用密钥「${record.name}」。` : `Enabled "${record.name}".`)
          : (zh ? `已停用密钥「${record.name}」。` : `Disabled "${record.name}".`),
      )
    } finally {
      setTogglingId(null)
    }
  }

  const openKeyDetail = (record: MaskedApiKeyRecord) => {
    router?.navigate({
      kind: 'api-key-detail',
      keyId: record.id,
      name: record.name,
    })
  }

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredKeys = useMemo(
    () =>
      keys.filter(record => {
        if (record.kind !== effectiveTab) return false
        if (!normalizedQuery) return true
        return `${record.name} ${record.prefix} ${record.scopes.join(' ')}`
          .toLocaleLowerCase()
          .includes(normalizedQuery)
      }),
    [effectiveTab, keys, normalizedQuery],
  )

  const tabs: readonly ManagerTab<ApiKeysTabId>[] = useMemo(
    () => [
      {
        id: 'user',
        label: zh ? '个人密钥' : 'Personal Keys',
        icon: 'overview',
        surfaceToken: 'host:user',
      },
      {
        id: 'admin',
        label: zh ? '平台管理密钥' : 'Platform Admin Keys',
        icon: 'permissions',
        surfaceToken: 'host:shield-check',
      },
    ],
    [zh],
  )

  const createFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const fields: SchemaFormFieldV1[] = [
      {
        key: 'name',
        type: 'string',
        label: zh ? '密钥名称' : 'Key name',
        placeholder: createKind === 'admin'
          ? (zh ? '例如：CI 自动化部署 / 模型运维脚本' : 'e.g. CI Deploy / Model Ops')
          : (zh ? '例如：本机 CLI / 个人 Skill 工具' : 'e.g. Local CLI / Personal Skill'),
        icon: 'host:key',
      },
      {
        key: 'expiry',
        type: 'select',
        label: zh ? '有效期' : 'Expiration',
        icon: 'host:clock',
        defaultValue: '90',
        options: zh ? [...EXPIRY_OPTIONS_ZH] : [...EXPIRY_OPTIONS_EN],
      },
    ]
    if (createKind === 'admin') {
      fields.push(
        {
          key: 'scopeMode',
          type: 'radio',
          label: zh ? '权限范围' : 'Permission scope',
          icon: 'host:shield-check',
          defaultValue: 'all',
          options: [
            { value: 'all', label: zh ? '全部平台管理' : 'Full platform admin' },
            { value: 'custom', label: zh ? '指定能力子集' : 'Select specific scopes' },
          ],
        },
        {
          key: 'scopes',
          type: 'custom',
          label: zh ? '授予的平台能力' : 'Granted capabilities',
          description: zh
            ? '按最小权限原则勾选允许该管理员密钥调用的平台管理能力。'
            : 'Grant only the platform capabilities required by this automation.',
          visibleWhen: { field: 'scopeMode', equals: 'custom' },
        },
      )
    }
    return fields
  }, [createKind, zh])

  const createFieldControls = useMemo(
    () => ({
      scopes: () => (
        <div className="cxak-scope-checklist" data-api-key-scope-selector="true">
          {capabilities.map(cap => {
            const checked = selectedScopes.includes(cap.scope)
            return (
              <Checkbox
                key={cap.scope}
                checked={checked}
                onChange={next => toggleScope(cap.scope, Boolean(next))}
              >
                <div className="cxak-scope-option">
                  <div className="cxak-scope-option-head">
                    <span className="cxak-scope-option-label">{zh ? cap.label : cap.labelEn}</span>
                    <code className="cxacc-field-key">{cap.scope}</code>
                  </div>
                  <span className="cxak-scope-option-desc">{zh ? cap.description : cap.descriptionEn}</span>
                </div>
              </Checkbox>
            )
          })}
        </div>
      ),
    }),
    [capabilities, selectedScopes, toggleScope, zh],
  )

  const createFormValue = useMemo<Readonly<Record<string, unknown>>>(
    () => ({
      name: createName,
      expiry: createExpiry,
      scopeMode: adminScopeMode,
      scopes: selectedScopes,
    }),
    [adminScopeMode, createExpiry, createName, selectedScopes],
  )

  const origin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : 'http://127.0.0.1:19646'

  const revealCurlSnippet = revealed
    ? `curl -H "Authorization: Bearer ${revealed.rawKey}" "${origin}/api/auth/me"`
    : ''

  return (
    <section
      ref={containerRef}
      className="cxh-tdesign-root cxr-page cxr-browse-page cxr-settings-column cxr-settings-column--browse"
      data-settings-layout="browse"
      data-manager-api-keys-page="true"
    >
      {canManageAdminKeys
        ? (
          <ManagerTabs
            label={zh ? 'API 密钥类型' : 'API key kind'}
            tabs={tabs}
            value={effectiveTab}
            onChange={setActiveTab}
          />
        )
        : null}

      <SearchToolbar
        value={query}
        onChange={setQuery}
        placeholder={zh ? '搜索密钥名称、前缀或权限…' : 'Search keys by name, prefix, or scope…'}
        aria-label={zh ? '搜索 API 密钥' : 'Search API keys'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
        actions={
          <IconButton
            tag="button"
            icon="add"
            label={effectiveTab === 'admin'
              ? (zh ? '创建管理员密钥' : 'Create admin key')
              : (zh ? '创建个人密钥' : 'Create personal key')}
            data-create-api-key-btn={effectiveTab}
            onClick={() => openCreateDialog(effectiveTab)}
          />
        }
      />

      <p className="cxak-tab-hint" data-api-key-boundary={effectiveTab}>
        {effectiveTab === 'admin'
          ? (zh
            ? '平台管理密钥（cxk_adm_…）仅管理员可管理，按 RBAC 权限范围授权运维脚本与自动化集成。'
            : 'Platform admin keys (cxk_adm_…) are admin-managed and scoped to RBAC capabilities for automation.')
          : (zh
            ? '个人密钥（cxk_usr_…）继承您的个人账号能力，不包含平台管理权限。'
            : 'Personal keys (cxk_usr_…) inherit your account permissions and exclude platform-admin scopes.')}
      </p>

      <ManagerBrowseResults
        className="cxacc-collection-list cxak-results"
        role="list"
        data-api-keys-section={effectiveTab}
      >
        {isLoading && keysResponse === undefined
          ? (
            <LoadingState
              variant="page"
              className="cxacc-loading-state"
              label={zh ? '正在读取 API 密钥…' : 'Loading API keys…'}
            />
          )
          : loadError && keysResponse === undefined
          ? (
            <div className="cxak-empty-card" role="alert" data-empty-state="error" data-api-keys-error="true">
              <span className="cxak-empty-badge" aria-hidden="true">
                <HostIcon token="host:warning" surfaceToken="host:warning" size={20} />
              </span>
              <p className="cxak-empty-title">
                {zh ? '读取 API 密钥失败' : 'Failed to load API keys'}
              </p>
              <p className="cxak-empty-desc">
                {zh ? '请检查网络连接或服务状态后重试。' : 'Check your connection or service status and try again.'}
              </p>
              <Button
                tag="button"
                type="button"
                size="small"
                variant="outline"
                className="cxak-empty-action"
                data-api-keys-retry-btn="true"
                onClick={() => void mutateKeys()}
              >
                {zh ? '重试' : 'Retry'}
              </Button>
            </div>
          )
          : filteredKeys.length === 0
          ? (
            <div
              className="cxak-empty-card"
              role="status"
              data-empty-state={normalizedQuery ? 'search' : 'empty'}
              data-api-keys-empty={effectiveTab}
            >
              <span className="cxak-empty-badge" aria-hidden="true">
                <HostIcon
                  token={normalizedQuery ? 'host:search' : effectiveTab === 'admin' ? 'host:shield-check' : 'host:key'}
                  surfaceToken={normalizedQuery
                    ? 'host:search'
                    : effectiveTab === 'admin'
                    ? 'host:shield-check'
                    : 'host:key'}
                  size={20}
                />
              </span>
              <p className="cxak-empty-title">
                {normalizedQuery
                  ? (zh ? '没有匹配的 API 密钥' : 'No matching API keys')
                  : effectiveTab === 'admin'
                  ? (zh ? '暂无平台管理密钥' : 'No platform admin keys')
                  : (zh ? '暂无个人 API 密钥' : 'No personal API keys')}
              </p>
              <p className="cxak-empty-desc">
                {normalizedQuery
                  ? (zh ? '尝试更换关键词或清除筛选条件。' : 'Try a different keyword or clear the search filter.')
                  : effectiveTab === 'admin'
                  ? (zh
                    ? '可用于运维脚本、CI 或自动化服务按范围调用平台管理 API。'
                    : 'Use scoped platform admin keys for CI, ops scripts, and service integrations.')
                  : (zh
                    ? '可用于本机 CLI、桌面应用或外部 Skill 安全调用个人能力 API。'
                    : 'Use personal keys from local CLIs, apps, or skills to access your account APIs.')}
              </p>
              {normalizedQuery
                ? (
                  <Button
                    tag="button"
                    type="button"
                    size="small"
                    variant="outline"
                    className="cxak-empty-action"
                    onClick={() => setQuery('')}
                  >
                    {zh ? '清除搜索' : 'Clear search'}
                  </Button>
                )
                : null}
            </div>
          )
          : filteredKeys.map(record => {
            const expired = isApiKeyExpiredAt(record.expiresAt)
            const expiryText = record.expiresAt
              ? (expired
                ? (zh
                  ? `已于 ${formatShortDate(record.expiresAt, locale)} 过期`
                  : `Expired ${formatShortDate(record.expiresAt, locale)}`)
                : (zh
                  ? `有效期至 ${formatShortDate(record.expiresAt, locale)}`
                  : `Expires ${formatShortDate(record.expiresAt, locale)}`))
              : (zh ? '永不过期' : 'Never expires')
            const lastUsedText = record.lastUsedAt
              ? (zh
                ? `最近使用：${formatShortDate(record.lastUsedAt, locale)}`
                : `Last used: ${formatShortDate(record.lastUsedAt, locale)}`)
              : (zh ? '尚未使用' : 'Never used')

            return (
              <div
                key={record.id}
                className="cxacc-collection-card cxrbac-browse-row"
                role="listitem"
                tabIndex={0}
                data-api-key-item={record.id}
                data-api-key-kind={record.kind}
                onClick={() => openKeyDetail(record)}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    openKeyDetail(record)
                  }
                }}
              >
                <span className="cxacc-card-icon" aria-hidden="true">
                  <HostIcon
                    token={record.kind === 'admin' ? 'host:shield-check' : 'host:key'}
                    surfaceToken={record.kind === 'admin' ? 'host:shield-check' : 'host:key'}
                    size={16}
                  />
                </span>
                <div className="cxacc-row-main">
                  <div className="cxacc-title-line">
                    <span className="cxacc-item-title">{record.name}</span>
                    <code className="cxacc-field-key">{record.prefix}</code>
                    <span className="cxacc-pill" data-tone={record.kind === 'admin' ? 'warning' : 'neutral'}>
                      {record.kind === 'admin' ? (zh ? '平台管理' : 'Platform Admin') : (zh ? '个人密钥' : 'Personal')}
                    </span>
                    <span className="cxacc-pill" data-tone="neutral">
                      {summarizeScopes(record, zh)}
                    </span>
                    {!record.enabled
                      ? (
                        <span className="cxacc-pill" data-tone="danger">
                          {zh ? '已停用' : 'Disabled'}
                        </span>
                      )
                      : expired
                      ? (
                        <span className="cxacc-pill" data-tone="danger">
                          {zh ? '已过期' : 'Expired'}
                        </span>
                      )
                      : null}
                  </div>
                  <p className="cxrbac-row-subtitle">
                    {expiryText} · {lastUsedText}
                  </p>
                </div>
                <div className="cxrbac-row-trailing">
                  <span
                    className="cxak-switch-wrap"
                    onClick={event => event.stopPropagation()}
                    onKeyDown={event => event.stopPropagation()}
                  >
                    <Switch
                      size="small"
                      value={record.enabled}
                      loading={togglingId === record.id}
                      disabled={togglingId === record.id}
                      aria-label={zh ? `启用或停用 ${record.name}` : `Toggle ${record.name}`}
                      onChange={next => void handleToggleEnabled(record, Boolean(next))}
                    />
                  </span>
                  <span className="cxrbac-row-chevron" aria-hidden="true">›</span>
                </div>
              </div>
            )
          })}
      </ManagerBrowseResults>

      <HostDialog
        open={createOpen}
        width="medium"
        className="cxh-tdesign-root"
        data-create-api-key-dialog="true"
        title={createKind === 'admin'
          ? (zh ? '创建平台管理 API 密钥' : 'Create Platform Admin API Key')
          : (zh ? '创建个人 API 密钥' : 'Create Personal API Key')}
        description={createKind === 'admin'
          ? (zh
            ? '生成 cxk_adm_… 平台管理密钥，密钥明文仅在创建成功时展示一次。'
            : 'Generates a cxk_adm_… platform admin key. The full key is shown only once.')
          : (zh
            ? '生成 cxk_usr_… 个人能力密钥（不包含平台管理权限），明文仅展示一次。'
            : 'Generates a cxk_usr_… personal key (excludes platform-admin scopes). Shown only once.')}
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
              disabled={creating || createName.trim().length === 0
                || (createKind === 'admin' && adminScopeMode === 'custom' && selectedScopes.length === 0)}
              data-create-api-key-submit="true"
              onClick={() => void submitCreate()}
            >
              {zh ? '创建密钥' : 'Create key'}
            </Button>
          </>
        }
      >
        <div className="cxak-dialog-form">
          <SchemaForm
            identity={`create-api-key-${createKind}`}
            fields={createFields}
            value={createFormValue}
            renderFieldControls={createFieldControls}
            locale={locale}
            hideFooter
            onChange={({ value }) => {
              if (typeof value.name === 'string') setCreateName(value.name)
              if (typeof value.expiry === 'string') setCreateExpiry(value.expiry)
              if (value.scopeMode === 'all' || value.scopeMode === 'custom') setAdminScopeMode(value.scopeMode)
            }}
          />
        </div>
      </HostDialog>

      <HostDialog
        open={revealed !== null}
        width="medium"
        className="cxh-tdesign-root"
        data-reveal-api-key-dialog="true"
        title={zh ? 'API 密钥已创建' : 'API Key Created'}
        description={revealed ? revealed.key.name : undefined}
        onClose={() => setRevealed(null)}
        actions={
          <Button
            tag="button"
            type="button"
            theme="primary"
            data-reveal-api-key-close="true"
            onClick={() => setRevealed(null)}
          >
            {zh ? '我已妥善保存' : 'I have saved this key'}
          </Button>
        }
      >
        {revealed
          ? (
            <div className="cxak-reveal-body">
              <div className="cxak-reveal-warning" role="alert" data-reveal-warning="true">
                <HostIcon token="host:warning" surfaceToken="host:warning" size={16} />
                <span>
                  {zh
                    ? '此密钥仅展示这一次，关闭后无法再次查看，请立即复制并妥善保管。'
                    : 'This key is shown only once and cannot be viewed again after closing this dialog.'}
                </span>
              </div>

              <div>
                <p className="cxak-reveal-label">{zh ? '完整密钥' : 'API Key'}</p>
                <div className="cxak-code-box">
                  <code className="cxak-code-text" data-revealed-raw-key="true">{revealed.rawKey}</code>
                  <Button
                    tag="button"
                    type="button"
                    size="small"
                    variant="outline"
                    data-copy-revealed-key="true"
                    onClick={() => {
                      void copyText(revealed.rawKey).then(ok => {
                        setCopiedTarget('key')
                        if (ok) notify('success', zh ? '已复制完整 API 密钥。' : 'API key copied.')
                      })
                    }}
                  >
                    {copiedTarget === 'key' ? (zh ? '已复制' : 'Copied') : (zh ? '复制密钥' : 'Copy key')}
                  </Button>
                </div>
              </div>

              <div>
                <p className="cxak-reveal-label">{zh ? '快速验证命令（cURL）' : 'Quick cURL snippet'}</p>
                <div className="cxak-code-box">
                  <code className="cxak-code-text" data-revealed-curl="true">{revealCurlSnippet}</code>
                  <Button
                    tag="button"
                    type="button"
                    size="small"
                    variant="outline"
                    data-copy-revealed-curl="true"
                    onClick={() => {
                      void copyText(revealCurlSnippet).then(ok => {
                        setCopiedTarget('curl')
                        if (ok) notify('success', zh ? '已复制 cURL 示例。' : 'cURL snippet copied.')
                      })
                    }}
                  >
                    {copiedTarget === 'curl' ? (zh ? '已复制' : 'Copied') : (zh ? '复制命令' : 'Copy')}
                  </Button>
                </div>
              </div>
            </div>
          )
          : null}
      </HostDialog>
    </section>
  )
}
