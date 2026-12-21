import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HomeConfigWebAccess } from '../../../config/home-config-web-auth.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { LoadingState } from '../../host-ui/BrandLoader.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { NotificationCenter } from '../../notifications/model.js'
import { asRecord, type AuthSettingsPayload } from '../model/auth-settings.js'

function parseAdditionalOriginsInput(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean)
  }
  if (typeof raw !== 'string') return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of raw.split(/[\r\n,]+/u)) {
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function buildWebAccessFormValue(webAccess: HomeConfigWebAccess): Record<string, unknown> {
  return {
    webAccess: {
      enabled: Boolean(webAccess.enabled),
      bindHost: webAccess.bindHost ?? '0.0.0.0',
      port: webAccess.port ?? 19646,
      publicOrigin: webAccess.publicOrigin ?? '',
      additionalOrigins: (webAccess.additionalOrigins ?? []).join('\n'),
    },
  }
}

function serializeWebAccessDraft(draft: Readonly<Record<string, unknown>>): {
  readonly webAccess: HomeConfigWebAccess
} {
  const rawWeb = asRecord(draft.webAccess)
  const bindHost = typeof rawWeb.bindHost === 'string' ? rawWeb.bindHost.trim() : ''
  const publicOrigin = typeof rawWeb.publicOrigin === 'string' ? rawWeb.publicOrigin.trim() : ''
  const port = typeof rawWeb.port === 'number' && Number.isInteger(rawWeb.port) ? rawWeb.port : undefined
  const additionalOrigins = parseAdditionalOriginsInput(rawWeb.additionalOrigins)
    .filter(origin => origin !== publicOrigin)
  return {
    webAccess: {
      enabled: Boolean(rawWeb.enabled),
      ...(bindHost ? { bindHost } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(publicOrigin ? { publicOrigin } : {}),
      ...(additionalOrigins.length > 0 ? { additionalOrigins } : {}),
    },
  }
}

/** Focused Settings page for configuring external web access entrypoints (real-time auto-save). */
export function WebAccessPage(
  { locale, notifications }: {
    readonly locale: string
    readonly notifications?: NotificationCenter
  },
) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<Record<string, unknown>>(() =>
    buildWebAccessFormValue({ enabled: false, bindHost: '0.0.0.0', port: 19646 })
  )
  const [baseline, setBaseline] = useState<Record<string, unknown>>(() =>
    buildWebAccessFormValue({ enabled: false, bindHost: '0.0.0.0', port: 19646 })
  )

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    const bound = notifications?.bind({
      key: 'host:web-access',
      pluginId: 'host',
      active: () => true,
      presentation: () => ({ name: 'CordisX' }),
    })
    bound?.api.show({ kind: 'host.web-access', type, message })
    bound?.dispose()
  }, [notifications])

  const loadSettings = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/auth/settings', { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as AuthSettingsPayload
        const webAccess = data.webAccess ?? { enabled: false, bindHost: '0.0.0.0', port: 19646 }
        const initialValue = buildWebAccessFormValue(webAccess)
        setDraft(initialValue)
        setBaseline(structuredClone(initialValue))
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const webAccessGroup = {
      id: 'web-access',
      description: zh
        ? '配置局域网或反向代理访问地址；非本机请求始终要求登录或有效分享链接。'
        : 'Configure LAN or reverse-proxy access. Non-loopback clients must sign in or use a share link.',
    } as const

    return [
      {
        key: 'webAccess.enabled',
        type: 'boolean',
        label: zh ? '启用对外访问' : 'Enable external access',
        description: zh
          ? '关闭时仅允许本机地址访问。'
          : 'When disabled, only localhost requests are accepted.',
        defaultValue: false,
        group: webAccessGroup,
      },
      {
        key: 'webAccess.bindHost',
        type: 'string',
        label: zh ? '监听地址' : 'Bind host',
        description: zh ? '默认 0.0.0.0 表示监听所有局域网网卡。' : 'Use 0.0.0.0 to listen on all LAN interfaces.',
        placeholder: '0.0.0.0',
        defaultValue: '0.0.0.0',
        visibleWhen: { field: 'webAccess.enabled', equals: true },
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
        visibleWhen: { field: 'webAccess.enabled', equals: true },
        group: webAccessGroup,
      },
      {
        key: 'webAccess.publicOrigin',
        type: 'string',
        label: zh ? '对外访问根地址' : 'Public origin',
        description: zh
          ? '用于生成登录回调与分享链接的完整外部访问地址。'
          : 'External base URL used for sign-in callbacks and share links.',
        placeholder: 'http://10.37.51.228:19646',
        defaultValue: '',
        visibleWhen: { field: 'webAccess.enabled', equals: true },
        group: webAccessGroup,
      },
      {
        key: 'webAccess.additionalOrigins',
        type: 'string',
        role: 'textarea',
        label: zh ? '附加访问根地址' : 'Additional origins',
        description: zh
          ? '逗号或换行分隔的反向代理 / HTTPS 访问地址；列出的地址会自动生成对应的 OAuth 回调地址。'
          : 'Comma- or newline-separated reverse-proxy / HTTPS origins. Listed origins automatically receive matching OAuth callback URLs.',
        placeholder: 'https://example.org:25979',
        defaultValue: '',
        visibleWhen: { field: 'webAccess.enabled', equals: true },
        group: webAccessGroup,
      },
    ]
  }, [zh])

  const saveWebAccess = async (nextDraft: Readonly<Record<string, unknown>>) => {
    setSaving(true)
    try {
      const payload = serializeWebAccessDraft(nextDraft)
      const res = await fetch('/api/auth/settings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string }
        notify('error', err.message ?? (zh ? '保存失败，请检查配置格式。' : 'Failed to save access settings.'))
        return
      }
      const saved = await res.json() as AuthSettingsPayload
      const committed = buildWebAccessFormValue(saved.webAccess ?? payload.webAccess)
      setBaseline(structuredClone(committed))
      notify('success', zh ? '对外访问配置已保存。' : 'External access settings saved.')
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <section
        className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--form"
        data-settings-layout="form"
        data-manager-web-access-page="true"
      >
        <LoadingState
          variant="page"
          className="cxacc-loading-state"
          label={zh ? '正在读取对外访问配置…' : 'Loading external access settings…'}
        />
      </section>
    )
  }

  return (
    <section
      className="cxr-page cxacc-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-manager-web-access-page="true"
    >
      <div className="cxacc-schema-form" data-accounts-section="web-access">
        <SchemaForm
          identity="manager-web-access"
          fields={fields}
          value={draft}
          baseline={baseline}
          locale={locale}
          saving={saving}
          onChange={({ value }) => setDraft(value as Record<string, unknown>)}
          onSubmit={({ value }) => saveWebAccess(value)}
        />
      </div>
    </section>
  )
}
