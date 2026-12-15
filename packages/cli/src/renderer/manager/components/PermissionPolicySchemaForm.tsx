import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import type { DynamicPermissionCatalog, EvaluatedPermissionPolicy } from '../../../rbac-policy.js'
import type { SchemaFormFieldBadgeV1, SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'

/** Attach `HostThemeProjection` when a settings page is mounted standalone outside `ManagerApp`. */
export function useStandaloneHostThemeRef(): (node: HTMLElement | null) => void {
  const cleanupRef = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => {
    cleanupRef.current?.()
    cleanupRef.current = undefined
  }, [])
  return useCallback((node: HTMLElement | null) => {
    cleanupRef.current?.()
    cleanupRef.current = undefined
    if (!node || node.closest('[data-cordisx-app-theme]') !== null) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    cleanupRef.current = () => {
      detach()
      projection.dispose()
    }
  }, [])
}

/**
 * Lightweight SWR-style revalidation hook: revalidates silently on window focus
 * and document visibilitychange without flashing loading skeletons.
 */
export function useSwrRevalidate(revalidate: () => void | Promise<void>): void {
  const fnRef = useRef(revalidate)
  fnRef.current = revalidate
  useEffect(() => {
    const onFocus = () => {
      void fnRef.current()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void fnRef.current()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
}

export type ScopeOverrideState = 'inherit' | 'allow' | 'deny'

export function scopeToSchemaKey(scope: string): string {
  return scope.replace(/[^A-Za-z0-9_-]/gu, '__')
}

function systemCapabilityIcon(scope: string): `host:${string}` {
  if (scope === 'host.plugins.manage') return 'host:marketplace'
  if (scope === 'host.plugins.config') return 'host:settings'
  if (scope === 'host.plugins.permissions') return 'host:shield-check'
  if (scope === 'host.models.manage') return 'host:bolt'
  if (scope === 'host.channels.manage') return 'host:chat'
  if (scope === 'host.usage.read') return 'host:analytics'
  if (scope === 'host.shares.manage') return 'host:link'
  if (scope === 'host.accounts.manage') return 'host:people'
  if (scope === 'host.settings.platform') return 'host:globe'
  if (scope === 'host.tasks.write') return 'host:edit'
  return 'host:shield-check'
}

/**
 * Shared SchemaForm-backed RBAC permission policy editor used by both
 * Account Detail (`权限配置` tab) and Role Group Detail (`权限策略`).
 * Real-time auto-save — zero manual Save/Cancel footer bar.
 */
export function PermissionPolicySchemaForm({
  identity,
  mode,
  catalog,
  allowSet,
  denySet,
  effectivePolicy,
  disabled,
  locale,
  onScopeChange,
  onClearOverrides,
}: {
  readonly identity: string
  readonly mode: 'account' | 'role'
  readonly catalog: DynamicPermissionCatalog
  readonly allowSet: ReadonlySet<string>
  readonly denySet: ReadonlySet<string>
  readonly effectivePolicy: EvaluatedPermissionPolicy
  readonly disabled: boolean
  readonly locale: string
  readonly onScopeChange: (scope: string, next: ScopeOverrideState) => void
  readonly onClearOverrides?: () => void
}) {
  const zh = locale.toLowerCase().startsWith('zh')

  const triOptions = useMemo(() => [
    {
      value: 'inherit',
      label: mode === 'account' ? (zh ? '继承' : 'Inherit') : (zh ? '未设置' : 'Unset'),
      icon: 'host:layers',
    },
    {
      value: 'allow',
      label: zh ? '允许' : 'Allow',
      icon: 'host:review',
    },
    {
      value: 'deny',
      label: zh ? '拒绝' : 'Deny',
      icon: 'host:close',
    },
  ], [mode, zh])

  const { fields, valueMap, fieldBadges, scopeByKey } = useMemo(() => {
    const nextFields: SchemaFormFieldV1[] = []
    const nextValues: Record<string, unknown> = {}
    const nextBadges: Record<string, readonly SchemaFormFieldBadgeV1[]> = {}
    const keyMap = new Map<string, string>()

    const systemGroup = {
      id: 'system-capabilities',
      title: zh ? 'Host 系统能力' : 'Host System Capabilities',
      description: zh
        ? '控制后台管理接口、模型服务、频道凭据、账号与平台配置的访问边界。'
        : 'Control access to management APIs, model services, credentials, accounts, and platform configuration.',
    } as const

    const pluginGroup = {
      id: 'plugin-permissions',
      title: zh ? '插件与子页面权限' : 'Plugins & Sub-Pages',
      description: zh
        ? '按当前已安装和启用的插件及其子页面自动发现；精细控制插件可见性与运行时权限审批。'
        : 'Dynamically discovered from installed/active plugins and their sub-pages.',
    } as const

    const configGroup = {
      id: 'config-permissions',
      title: zh ? '配置命名空间权限' : 'Configuration Namespaces',
      description: zh
        ? '按插件配置命名空间独立控制只读查看与写入修改权限。'
        : 'Control read and write access for each plugin configuration namespace independently.',
    } as const

    const pushScope = (spec: {
      readonly scope: string
      readonly label: string
      readonly description: string
      readonly icon: `host:${string}`
      readonly group: { readonly id: string; readonly title: string; readonly description: string }
      readonly effectiveAllowed: boolean
    }) => {
      const key = scopeToSchemaKey(spec.scope)
      keyMap.set(key, spec.scope)
      const state: ScopeOverrideState = denySet.has(spec.scope)
        ? 'deny'
        : allowSet.has(spec.scope)
        ? 'allow'
        : 'inherit'
      nextValues[key] = state
      nextBadges[key] = [{
        label: spec.effectiveAllowed
          ? (zh ? '生效：允许' : 'Effective: Allow')
          : (zh ? '生效：拒绝' : 'Effective: Deny'),
        tone: spec.effectiveAllowed ? 'accent' : 'neutral',
      }]
      nextFields.push({
        key,
        type: 'radio',
        label: spec.label,
        description: `${spec.description} · ${spec.scope}`,
        defaultValue: 'inherit',
        disabled,
        icon: spec.icon,
        group: spec.group,
        options: triOptions,
      })
    }

    for (const cap of catalog.systemCapabilities) {
      pushScope({
        scope: cap.scope,
        label: zh ? cap.label : cap.labelEn,
        description: zh ? cap.description : cap.descriptionEn,
        icon: systemCapabilityIcon(cap.scope),
        group: systemGroup,
        effectiveAllowed: effectivePolicy.can(cap.scope),
      })
    }

    for (const plugin of catalog.plugins) {
      pushScope({
        scope: plugin.accessScope,
        label: zh ? `${plugin.title} · 访问插件` : `${plugin.title} · Access plugin`,
        description: zh ? `允许加载并访问插件 ${plugin.pluginId}` : `Load and access plugin ${plugin.pluginId}`,
        icon: 'host:marketplace',
        group: pluginGroup,
        effectiveAllowed: effectivePolicy.canAccessPlugin(plugin.pluginId),
      })
      for (const page of plugin.pages) {
        pushScope({
          scope: page.scope,
          label: zh ? `${plugin.title} · 子页面「${page.title}」` : `${plugin.title} · Page "${page.title}"`,
          description: zh ? `访问插件子页面 ${page.pageId}` : `Access sub-page ${page.pageId}`,
          icon: 'host:routes',
          group: pluginGroup,
          effectiveAllowed: effectivePolicy.canAccessPluginPage(plugin.pluginId, page.pageId),
        })
      }
      pushScope({
        scope: plugin.permissionsManageScope,
        label: zh ? `${plugin.title} · 运行时权限管理` : `${plugin.title} · Runtime permissions`,
        description: zh
          ? `审批或撤销插件 ${plugin.pluginId} 的运行时能力请求`
          : `Approve or revoke runtime capability requests for ${plugin.pluginId}`,
        icon: 'host:shield-check',
        group: pluginGroup,
        effectiveAllowed: effectivePolicy.canManagePluginPermissions(plugin.pluginId),
      })
      for (const custom of plugin.customScopes) {
        pushScope({
          scope: custom.scope,
          label: `${plugin.title} · ${zh ? custom.label : (custom.labelEn ?? custom.label)}`,
          description: zh
            ? (custom.description ?? `插件自定义权限 ${custom.scope}`)
            : (custom.descriptionEn ?? custom.description ?? `Custom plugin scope ${custom.scope}`),
          icon: 'host:key',
          group: pluginGroup,
          effectiveAllowed: effectivePolicy.can(custom.scope),
        })
      }

      pushScope({
        scope: plugin.configReadScope,
        label: zh ? `${plugin.title} · 查看配置` : `${plugin.title} · Read configuration`,
        description: zh
          ? `查看插件 ${plugin.pluginId} 的配置命名空间`
          : `Read configuration namespace for ${plugin.pluginId}`,
        icon: 'host:file',
        group: configGroup,
        effectiveAllowed: effectivePolicy.canReadPluginConfig(plugin.pluginId),
      })
      pushScope({
        scope: plugin.configWriteScope,
        label: zh ? `${plugin.title} · 修改配置` : `${plugin.title} · Write configuration`,
        description: zh
          ? `修改插件 ${plugin.pluginId} 的配置命名空间`
          : `Modify configuration namespace for ${plugin.pluginId}`,
        icon: 'host:settings',
        group: configGroup,
        effectiveAllowed: effectivePolicy.canWritePluginConfig(plugin.pluginId),
      })
    }

    return { fields: nextFields, valueMap: nextValues, fieldBadges: nextBadges, scopeByKey: keyMap }
  }, [allowSet, catalog, denySet, disabled, effectivePolicy, triOptions, zh])

  const hasOverrides = allowSet.size > 0 || denySet.size > 0
  const renderGroupHeaderActions = useMemo(() => {
    if (mode !== 'account' || disabled || !hasOverrides || !onClearOverrides) return undefined
    return {
      'system-capabilities': (
        <Button
          tag="button"
          type="button"
          size="small"
          variant="outline"
          data-rbac-reset-overrides="true"
          onClick={onClearOverrides}
        >
          {zh ? '清除个人覆盖' : 'Clear overrides'}
        </Button>
      ),
    }
  }, [disabled, hasOverrides, mode, onClearOverrides, zh])

  return (
    <div className="cxrbac-policy-form" data-rbac-policy-form={identity}>
      <SchemaForm
        identity={identity}
        fields={fields}
        value={valueMap}
        locale={locale}
        hideFooter
        fieldBadges={fieldBadges}
        {...(renderGroupHeaderActions === undefined ? {} : { renderGroupHeaderActions })}
        onChange={({ value }) => {
          if (disabled) return
          for (const [key, scope] of scopeByKey) {
            const prev = valueMap[key]
            const next = value[key]
            if (next !== prev && (next === 'inherit' || next === 'allow' || next === 'deny')) {
              onScopeChange(scope, next)
            }
          }
        }}
      />
    </div>
  )
}
