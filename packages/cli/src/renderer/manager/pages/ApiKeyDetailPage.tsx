import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { isApiKeyExpiredAt, type MaskedApiKeyRecord } from '../../../auth/api-key-contracts.js'
import { HOST_SYSTEM_CAPABILITIES } from '../../../rbac-policy.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostDialog } from '../../host-ui/HostDialog.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import type { ManagerRouter } from '../model/routes.js'

const CAPABILITY_MAP = new Map(HOST_SYSTEM_CAPABILITIES.map(item => [item.scope, item]))

function formatDateTime(iso: string | null, locale: string, fallback: string): string {
  if (!iso) return fallback
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  return date.toLocaleString(locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Ignore clipboard unavailability
  }
  return false
}

/**
 * Dedicated API Key Detail secondary page (`← API 密钥 / <密钥名>`, `1000px` form column).
 * Displays scopes, usage metadata, copyable CLI/HTTP header usage examples, auto-saving
 * name & enable toggle via `SchemaForm`, and irreversible revocation with confirmation dialog.
 */
export function ApiKeyDetailPage({
  keyId,
  locale,
  router,
  notifications,
}: {
  readonly keyId: string
  readonly locale: string
  readonly router?: ManagerRouter
  readonly notifications?: NotificationCenter
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const containerRef = useRef<HTMLElement>(null)
  const [loading, setLoading] = useState(true)
  const [record, setRecord] = useState<MaskedApiKeyRecord | null>(null)
  const [draftName, setDraftName] = useState('')
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [copiedSnippet, setCopiedSnippet] = useState<'bearer' | 'header' | null>(null)
  const renameTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useLayoutEffect(() => {
    const node = containerRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [loading, record?.id])

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:api-key-detail',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.api-keys', type, message })
    bound?.dispose()
  }, [notifications])

  const loadDetail = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`/api/auth/api-keys/${encodeURIComponent(keyId)}`, { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as { readonly key?: MaskedApiKeyRecord }
        setRecord(data.key ?? null)
        setDraftName(data.key?.name ?? '')
      } else {
        setRecord(null)
      }
    } finally {
      setLoading(false)
    }
  }, [keyId])

  useEffect(() => {
    void loadDetail()
    return () => {
      if (renameTimer.current) clearTimeout(renameTimer.current)
    }
  }, [loadDetail])

  const persistPatch = useCallback(async (patch: { readonly name?: string; readonly enabled?: boolean }) => {
    const res = await fetch(`/api/auth/api-keys/${encodeURIComponent(keyId)}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (!res.ok) {
      notify('error', zh ? '保存密钥变更失败。' : 'Failed to save API key changes.')
      return
    }
    const data = await res.json() as { readonly key: MaskedApiKeyRecord }
    setRecord(data.key)
  }, [keyId, notify, zh])

  const revokeKey = async () => {
    setRevoking(true)
    try {
      const res = await fetch(`/api/auth/api-keys/${encodeURIComponent(keyId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      if (!res.ok) {
        notify('error', zh ? '吊销密钥失败。' : 'Failed to revoke API key.')
        return
      }
      setConfirmRevokeOpen(false)
      notify('success', zh ? 'API 密钥已永久吊销。' : 'API key permanently revoked.')
      router?.navigate({ kind: 'api-keys' })
    } finally {
      setRevoking(false)
    }
  }

  const basicFields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'api-key-basic',
      title: zh ? '密钥配置与状态' : 'Key Configuration & Status',
      description: zh
        ? '修改名称或启停状态将立即自动保存；密钥明文已采用 SHA-256 摘要存储，无法再次查看。'
        : 'Changes to name and enabled state save automatically. Raw keys are hashed with SHA-256 and never shown again.',
    } as const
    return [
      {
        key: 'name',
        type: 'string',
        label: zh ? '密钥名称' : 'Key name',
        icon: 'host:edit',
        group,
      },
      {
        key: 'enabled',
        type: 'boolean',
        label: zh ? '启用此密钥' : 'Key enabled',
        description: zh
          ? '停用后使用此密钥的所有外部请求将立即返回 401，可随时重新启用。'
          : 'Disabling immediately rejects API requests with 401; can be re-enabled anytime.',
        icon: 'host:shield-check',
        defaultValue: true,
        group,
      },
      {
        key: 'prefix',
        type: 'string',
        label: zh ? '密钥前缀' : 'Key prefix',
        icon: 'host:key',
        readOnly: true,
        copyable: true,
        group,
      },
      {
        key: 'expiresAt',
        type: 'string',
        label: zh ? '过期时间' : 'Expiration',
        icon: 'host:clock',
        readOnly: true,
        group,
      },
      {
        key: 'lastUsed',
        type: 'string',
        label: zh ? '最近使用记录' : 'Last used',
        icon: 'host:history',
        readOnly: true,
        group,
      },
    ]
  }, [zh])

  const basicValue = useMemo<Readonly<Record<string, unknown>>>(() => {
    if (!record) return {}
    const lastUsedTime = formatDateTime(record.lastUsedAt, locale, zh ? '尚未使用' : 'Never used')
    const lastUsed = record.lastUsedIp ? `${lastUsedTime} · ${record.lastUsedIp}` : lastUsedTime
    return {
      name: draftName,
      enabled: record.enabled,
      prefix: record.prefix,
      expiresAt: formatDateTime(record.expiresAt, locale, zh ? '永不过期' : 'Never expires'),
      lastUsed,
    }
  }, [draftName, locale, record, zh])

  if (loading) {
    return (
      <section
        ref={containerRef}
        className="cxh-tdesign-root cxr-settings-column cxr-settings-column--form"
        data-settings-layout="form"
      >
        <LoadingState variant="page" label={zh ? '正在读取密钥详情…' : 'Loading API key details…'} />
      </section>
    )
  }

  if (!record) {
    return (
      <section
        ref={containerRef}
        className="cxh-tdesign-root cxr-settings-column cxr-settings-column--form"
        data-settings-layout="form"
      >
        <EmptyState
          icon="permissions"
          state="empty"
          title={zh ? '未找到该 API 密钥' : 'API key not found'}
          description={zh
            ? '该密钥可能已被吊销或您无权访问。'
            : 'This API key may have been revoked or is inaccessible.'}
          action={router
            ? {
              label: zh ? '返回 API 密钥' : 'Back to API keys',
              onClick: () => router.navigate({ kind: 'api-keys' }),
            }
            : undefined}
        />
      </section>
    )
  }

  const expired = isApiKeyExpiredAt(record.expiresAt)
  const origin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : 'http://127.0.0.1:19646'
  const keyPlaceholder = record.kind === 'admin' ? 'cxk_adm_<YOUR_KEY>' : 'cxk_usr_<YOUR_KEY>'
  const bearerSnippet = `curl -H "Authorization: Bearer ${keyPlaceholder}" "${origin}/api/auth/me"`
  const headerSnippet = `curl -H "X-CordisX-Api-Key: ${keyPlaceholder}" "${origin}/api/auth/me"`

  return (
    <section
      ref={containerRef}
      className="cxh-tdesign-root cxrbac-detail-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-api-key-detail-page={record.id}
    >
      <header className="cxrbac-summary-card">
        <span className="cxacc-card-icon cxrbac-summary-icon" aria-hidden="true">
          <HostIcon
            token={record.kind === 'admin' ? 'host:shield-check' : 'host:key'}
            surfaceToken={record.kind === 'admin' ? 'host:shield-check' : 'host:key'}
            size={18}
          />
        </span>
        <div className="cxrbac-summary-main">
          <div className="cxacc-title-line">
            <h2 className="cxrbac-summary-title">{record.name}</h2>
            <code className="cxacc-field-key">{record.prefix}</code>
            <span className="cxacc-pill" data-tone={record.kind === 'admin' ? 'warning' : 'neutral'}>
              {record.kind === 'admin'
                ? (zh ? '平台管理密钥' : 'Platform Admin Key')
                : (zh ? '个人密钥' : 'Personal Key')}
            </span>
            <span className="cxacc-pill" data-tone={record.enabled && !expired ? 'success' : 'danger'}>
              {!record.enabled
                ? (zh ? '已停用' : 'Disabled')
                : expired
                ? (zh ? '已过期' : 'Expired')
                : (zh ? '生效中' : 'Active')}
            </span>
          </div>
          <p className="cxrbac-summary-meta">
            {zh ? '创建于 ' : 'Created '}
            {formatDateTime(record.createdAt, locale, '-')}
          </p>
        </div>
      </header>

      <SchemaForm
        identity={`api-key-basic-${record.id}`}
        fields={basicFields}
        value={basicValue}
        locale={locale}
        hideFooter
        onChange={({ value }) => {
          if (typeof value.enabled === 'boolean' && value.enabled !== record.enabled) {
            setRecord({ ...record, enabled: value.enabled })
            void persistPatch({ enabled: value.enabled })
          }
          if (typeof value.name === 'string' && value.name !== draftName) {
            setDraftName(value.name)
            const trimmed = value.name.trim()
            if (renameTimer.current) clearTimeout(renameTimer.current)
            if (trimmed.length > 0 && trimmed !== record.name) {
              renameTimer.current = setTimeout(() => {
                void persistPatch({ name: trimmed })
              }, 500)
            }
          }
        }}
      />

      <section className="cxf-section" data-api-key-scopes-section="true">
        <header className="cxf-section-heading">
          <div className="cxf-section-heading-main">
            <h3>{zh ? '能力与权限边界' : 'Capability & Scope Boundary'}</h3>
            <p>
              {record.kind === 'admin'
                ? (zh
                  ? '此密钥在平台管理接口调用时受以下 RBAC 权限范围约束。'
                  : 'Platform API calls authenticated with this key are bounded to the scopes below.')
                : (zh
                  ? '此个人密钥仅限个人日常能力，严格排除账号、插件、模型服务、频道凭据、Mesh 与平台级配置等管理权限。'
                  : 'Personal keys inherit owner capabilities while explicitly excluding platform-admin management scopes.')}
            </p>
          </div>
        </header>
        <div className="cxf-form-grid">
          <div className="cxak-scopes-grid">
            {record.scopes.includes('*')
              ? (
                <span className="cxacc-pill" data-tone={record.kind === 'admin' ? 'warning' : 'success'}>
                  {record.kind === 'admin'
                    ? (zh ? '全部平台管理权限 (*)' : 'Full Platform Admin (*)')
                    : (zh ? '全部个人能力（不含平台管理权限）' : 'All Personal Scopes (No Admin)')}
                </span>
              )
              : record.scopes.map(scope => {
                const desc = CAPABILITY_MAP.get(scope)
                return (
                  <span key={scope} className="cxacc-pill" data-tone="neutral">
                    {desc ? (zh ? `${desc.label} (${scope})` : `${desc.labelEn} (${scope})`) : scope}
                  </span>
                )
              })}
          </div>
        </div>
      </section>

      <section className="cxf-section" data-api-key-usage-section="true">
        <header className="cxf-section-heading">
          <div className="cxf-section-heading-main">
            <h3>{zh ? 'CLI 与 HTTP 调用示例' : 'CLI & HTTP Usage'}</h3>
            <p>
              {zh
                ? '在请求头中携带 Authorization: Bearer 或 X-CordisX-Api-Key 即可跳过浏览器 Cookie 与 CSRF 校验。'
                : 'Pass the key via Authorization: Bearer or X-CordisX-Api-Key header from any CLI, app, or skill.'}
            </p>
          </div>
        </header>
        <div className="cxf-form-grid">
          <div className="cxak-usage-body">
            <div>
              <p className="cxak-reveal-label">Authorization Bearer</p>
              <div className="cxak-code-box">
                <code className="cxak-code-text">{bearerSnippet}</code>
                <Button
                  tag="button"
                  type="button"
                  size="small"
                  variant="outline"
                  onClick={() => {
                    void copyText(bearerSnippet).then(ok => {
                      setCopiedSnippet('bearer')
                      if (ok) notify('success', zh ? '已复制 Bearer 调用示例。' : 'Bearer snippet copied.')
                    })
                  }}
                >
                  {copiedSnippet === 'bearer' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}
                </Button>
              </div>
            </div>
            <div>
              <p className="cxak-reveal-label">X-CordisX-Api-Key</p>
              <div className="cxak-code-box">
                <code className="cxak-code-text">{headerSnippet}</code>
                <Button
                  tag="button"
                  type="button"
                  size="small"
                  variant="outline"
                  onClick={() => {
                    void copyText(headerSnippet).then(ok => {
                      setCopiedSnippet('header')
                      if (ok) notify('success', zh ? '已复制 Header 调用示例。' : 'Header snippet copied.')
                    })
                  }}
                >
                  {copiedSnippet === 'header' ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="cxf-section cxrbac-danger-section">
        <header className="cxf-section-heading">
          <div className="cxf-section-heading-main">
            <h3>{zh ? '危险操作' : 'Danger Zone'}</h3>
            <p>
              {zh
                ? '永久吊销后此密钥将立即失效且不可恢复，请确认相关 CLI 或自动化任务已更换新密钥。'
                : 'Revoking permanently invalidates this key and cannot be undone.'}
            </p>
          </div>
        </header>
        <div className="cxf-form-grid">
          <div className="cxrbac-danger-row">
            <div>
              <div className="cxrbac-danger-title">{zh ? '吊销并删除密钥' : 'Revoke & delete key'}</div>
              <p className="cxrbac-danger-desc">
                {zh ? `前缀：${record.prefix} · 此操作不可撤销。` : `Prefix: ${record.prefix} · Cannot be undone.`}
              </p>
            </div>
            <Button
              tag="button"
              type="button"
              size="small"
              theme="danger"
              variant="outline"
              data-api-key-revoke-trigger="true"
              onClick={() => setConfirmRevokeOpen(true)}
            >
              {zh ? '吊销并删除' : 'Revoke & delete'}
            </Button>
          </div>
        </div>
      </section>

      <HostDialog
        open={confirmRevokeOpen}
        tone="danger"
        width="small"
        data-api-key-revoke-dialog="true"
        title={zh ? `吊销并删除「${record.name}」？` : `Revoke "${record.name}"?`}
        description={zh
          ? '吊销后使用此密钥的所有请求将立即收到 401 API_KEY_REVOKED，且无法恢复。'
          : 'All requests using this key will immediately fail with 401 API_KEY_REVOKED. This cannot be undone.'}
        onClose={() => {
          if (!revoking) setConfirmRevokeOpen(false)
        }}
        actions={
          <>
            <Button
              tag="button"
              type="button"
              variant="outline"
              disabled={revoking}
              onClick={() => setConfirmRevokeOpen(false)}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              tag="button"
              type="button"
              theme="danger"
              loading={revoking}
              disabled={revoking}
              data-api-key-revoke-confirm="true"
              onClick={() => void revokeKey()}
            >
              {zh ? '确认吊销' : 'Confirm revoke'}
            </Button>
          </>
        }
      />
    </section>
  )
}
