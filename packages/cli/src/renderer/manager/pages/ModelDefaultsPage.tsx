import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import { isModelReasoningEffort, modelReasoningEfforts } from '../../../model-reasoning-capabilities.js'
import type { SchemaFormFieldBadgeV1, SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { LayeredScopeSwitch, type LayeredScopeValue } from '../../host-ui/LayeredScopeSwitch.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { CatalogClientState } from '../../model-catalog-client.js'
import type { ModelProviderRegistry, ModelProviderSnapshot } from '../../model-providers.js'
import {
  hasUserModelDefaultOverrides,
  type ManagerModelDefaultPreferences,
  type ManagerModelScalarPreferenceKey,
  type ModelDefaultEffortPreference,
  useManagerModelDefaultPreferences,
} from '../model/model-default-preferences.js'
import pageCss from './model-catalog/layered-model-preferences.css?inline'

const emptySnapshot: ModelProviderSnapshot = { providers: [], entries: [], loading: false }
const emptyCatalog: CatalogClientState = { epoch: '', sequence: 0, views: [], connected: false, loading: false }
const noop = () => () => {}

const MODEL_PREF_KEYS: readonly ManagerModelScalarPreferenceKey[] = [
  'defaultProvider',
  'defaultModel',
  'defaultEffort',
  'fastMode',
]

interface ProviderOptionGroup {
  readonly providerId: string
  readonly title: string
  readonly models: readonly { readonly id: string; readonly label: string }[]
}

const EFFORT_LABELS_ZH: Readonly<Record<string, string>> = {
  '': '跟随模型默认',
  none: '关闭推理',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '极致',
}

const EFFORT_LABELS_EN: Readonly<Record<string, string>> = {
  '': 'Follow model default',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}

function normalizeEffort(value: unknown): ModelDefaultEffortPreference {
  return typeof value === 'string' && isModelReasoningEffort(value) ? value : ''
}

/**
 * Dedicated secondary settings page (`1000px` form column) for layered Default Model Preferences
 * (`host.model-preferences`: `default -> platform -> [team] -> user`), rendered 100% via `SchemaForm`.
 */
export function ModelDefaultsPage({
  registry,
  locale,
}: {
  readonly registry: ModelProviderRegistry | undefined
  readonly locale: string
}) {
  const containerRef = useRef<HTMLDivElement>(null)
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

  const state = useSyncExternalStore(registry?.subscribe ?? noop, registry?.snapshot ?? (() => emptySnapshot))
  const client = registry?.management
  const catalog = useSyncExternalStore(client?.subscribe ?? noop, client?.snapshot ?? (() => emptyCatalog))
  useEffect(() => {
    void registry?.refresh()
  }, [registry])

  const zh = locale.toLowerCase().startsWith('zh')
  const view = containerRef.current?.ownerDocument.defaultView
  const {
    preferences,
    layeredMeta,
    updatePreferences,
    resetPreferenceKey,
    resetAllUserOverrides,
    updatePlatformPreferences,
  } = useManagerModelDefaultPreferences(view)

  const [scope, setScope] = useState<LayeredScopeValue>('user')
  const [platformBusy, setPlatformBusy] = useState(false)
  const canManagePlatform = layeredMeta.synced && layeredMeta.canManagePlatform
  const editingPlatform = scope === 'platform' && canManagePlatform
  const activeValues: ManagerModelDefaultPreferences = editingPlatform ? layeredMeta.platformValues : preferences

  const providers = useMemo<readonly ProviderOptionGroup[]>(() => {
    const byId = new Map<string, ProviderOptionGroup>()
    for (const item of catalog.views) {
      byId.set(item.providerId, {
        providerId: item.providerId,
        title: item.title || item.providerId,
        models: item.rows.filter(row => row.present).map(row => ({ id: row.id, label: row.label || row.id })),
      })
    }
    for (const provider of state.providers) {
      if (byId.has(provider.providerId)) continue
      byId.set(provider.providerId, {
        providerId: provider.providerId,
        title: provider.title || provider.providerId,
        models: provider.models.map(model => ({ id: model.id, label: model.label || model.id })),
      })
    }
    return [...byId.values()]
  }, [catalog.views, state.providers])

  const copy = useMemo(() =>
    zh
      ? {
        desc: '配置新建会话时默认选中的模型服务、模型、推理强度与快速模式，修改实时生效。',
        descPlatform: '编辑所有用户的平台默认模型配置，可按项锁定以防止个人覆盖。',
        providerLabel: '默认模型服务',
        providerDesc: '新建会话时默认选中的模型服务提供方。',
        modelLabel: '默认模型',
        modelDesc: '新建会话时默认选中的模型标识。',
        effortLabel: '默认推理强度',
        effortDesc: '支持推理强度的模型在新建会话时默认使用的档位。',
        fastLabel: '默认启用快速模式',
        fastDesc: '当所选模型支持快速通道（Priority）时默认开启。',
        autoOption: '跟随平台默认',
        systemAutoOption: '系统自动选择',
        userOverride: '个人覆盖',
        teamOverride: '团队默认',
        lockedBadge: '平台已锁定',
        resetToPlatform: '恢复平台默认',
        lockLabel: '锁定',
        lockedLabel: '已锁定',
        lockHint: '锁定后普通用户不可覆盖此项',
        unlockHint: '解锁后允许用户自定义此项',
      }
      : {
        desc:
          'Configure default provider, model, reasoning effort, and fast mode for new sessions. Changes save automatically.',
        descPlatform: 'Configure platform-wide model defaults for all users and optionally lock individual keys.',
        providerLabel: 'Default provider',
        providerDesc: 'Model service provider pre-selected for new conversations.',
        modelLabel: 'Default model',
        modelDesc: 'Model pre-selected for new conversations.',
        effortLabel: 'Default reasoning effort',
        effortDesc: 'Default reasoning effort level for models that support it.',
        fastLabel: 'Enable fast mode by default',
        fastDesc: 'Prefer priority fast tier by default when supported by the model.',
        autoOption: 'Follow platform default',
        systemAutoOption: 'System automatic',
        userOverride: 'Personal override',
        teamOverride: 'Team default',
        lockedBadge: 'Locked by platform',
        resetToPlatform: 'Reset to platform default',
        lockLabel: 'Lock',
        lockedLabel: 'Locked',
        lockHint: 'Prevent users from overriding this key',
        unlockHint: 'Allow users to customize this key',
      }, [zh])

  const autoLabel = editingPlatform ? copy.systemAutoOption : copy.autoOption

  const providerOptions = useMemo(() => {
    const options: { value: string; label: string }[] = [{ value: '', label: autoLabel }]
    const seen = new Set<string>([''])
    for (const provider of providers) {
      if (seen.has(provider.providerId)) continue
      seen.add(provider.providerId)
      options.push({
        value: provider.providerId,
        label: provider.title && provider.title !== provider.providerId
          ? `${provider.title} (${provider.providerId})`
          : provider.providerId,
      })
    }
    if (activeValues.defaultProvider && !seen.has(activeValues.defaultProvider)) {
      options.push({ value: activeValues.defaultProvider, label: activeValues.defaultProvider })
    }
    return options
  }, [activeValues.defaultProvider, autoLabel, providers])

  const modelOptions = useMemo(() => {
    const options: { value: string; label: string }[] = [{ value: '', label: autoLabel }]
    const seen = new Set<string>([''])
    const scopedProviders = activeValues.defaultProvider
      ? providers.filter(provider => provider.providerId === activeValues.defaultProvider)
      : providers
    const sourceProviders = scopedProviders.length > 0 ? scopedProviders : providers
    for (const provider of sourceProviders) {
      for (const model of provider.models) {
        if (seen.has(model.id)) continue
        seen.add(model.id)
        options.push({
          value: model.id,
          label: model.label && model.label !== model.id ? `${model.label} (${model.id})` : model.id,
        })
      }
    }
    if (activeValues.defaultModel && !seen.has(activeValues.defaultModel)) {
      options.push({ value: activeValues.defaultModel, label: activeValues.defaultModel })
    }
    return options
  }, [activeValues.defaultModel, activeValues.defaultProvider, autoLabel, providers])

  const effortOptions = useMemo(() => {
    const labels = zh ? EFFORT_LABELS_ZH : EFFORT_LABELS_EN
    return ['', ...modelReasoningEfforts].map(value => ({
      value,
      label: labels[value] ?? value,
    }))
  }, [zh])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'model-defaults',
      description: editingPlatform ? copy.descPlatform : copy.desc,
    } as const
    const isDisabled = (key: ManagerModelScalarPreferenceKey) =>
      editingPlatform ? platformBusy : (layeredMeta.synced && layeredMeta.locked[key])
    return [
      {
        key: 'defaultProvider',
        type: 'select',
        label: copy.providerLabel,
        description: copy.providerDesc,
        defaultValue: '',
        disabled: isDisabled('defaultProvider'),
        icon: 'host:cluster',
        group,
        options: providerOptions,
      },
      {
        key: 'defaultModel',
        type: 'select',
        label: copy.modelLabel,
        description: copy.modelDesc,
        defaultValue: '',
        disabled: isDisabled('defaultModel'),
        icon: 'host:layers',
        group,
        options: modelOptions,
      },
      {
        key: 'defaultEffort',
        type: 'select',
        label: copy.effortLabel,
        description: copy.effortDesc,
        defaultValue: '',
        disabled: isDisabled('defaultEffort'),
        icon: 'host:settings',
        group,
        options: effortOptions,
      },
      {
        key: 'fastMode',
        type: 'boolean',
        label: copy.fastLabel,
        description: copy.fastDesc,
        defaultValue: false,
        disabled: isDisabled('fastMode'),
        icon: 'host:bolt',
        group,
      },
    ]
  }, [
    copy,
    editingPlatform,
    effortOptions,
    layeredMeta.locked,
    layeredMeta.synced,
    modelOptions,
    platformBusy,
    providerOptions,
  ])

  const formValue = useMemo<Readonly<Record<string, unknown>>>(() => ({
    defaultProvider: activeValues.defaultProvider,
    defaultModel: activeValues.defaultModel,
    defaultEffort: activeValues.defaultEffort,
    fastMode: activeValues.fastMode,
  }), [activeValues.defaultEffort, activeValues.defaultModel, activeValues.defaultProvider, activeValues.fastMode])

  const commitChange = (patch: Partial<ManagerModelDefaultPreferences>) => {
    if (editingPlatform) {
      setPlatformBusy(true)
      void updatePlatformPreferences({ values: patch }).finally(() => setPlatformBusy(false))
      return
    }
    updatePreferences(patch)
  }

  const togglePlatformLock = (key: ManagerModelScalarPreferenceKey) => {
    setPlatformBusy(true)
    const nextLocked = new Set(layeredMeta.lockedKeys)
    if (nextLocked.has(key)) nextLocked.delete(key)
    else nextLocked.add(key)
    void updatePlatformPreferences({ lockedKeys: [...nextLocked] }).finally(() => setPlatformBusy(false))
  }

  const hasOverrides = !editingPlatform && hasUserModelDefaultOverrides(layeredMeta)

  const fieldBadges = useMemo(() => {
    if (!layeredMeta.synced || editingPlatform) return undefined
    const badges: Record<string, readonly SchemaFormFieldBadgeV1[]> = {}
    for (const key of MODEL_PREF_KEYS) {
      if (layeredMeta.locked[key]) {
        badges[key] = [{ label: copy.lockedBadge, tone: 'warning' }]
      } else if (layeredMeta.provenance[key] === 'user') {
        badges[key] = [{ label: copy.userOverride, tone: 'accent' }]
      } else if (layeredMeta.provenance[key] === 'team') {
        badges[key] = [{ label: copy.teamOverride, tone: 'neutral' }]
      }
    }
    return Object.keys(badges).length > 0 ? badges : undefined
  }, [copy.lockedBadge, copy.teamOverride, copy.userOverride, editingPlatform, layeredMeta])

  const fieldLabelActions = useMemo(() => {
    if (!layeredMeta.synced || editingPlatform) return undefined
    const actions: Record<string, ReactNode> = {}
    for (const key of MODEL_PREF_KEYS) {
      if (!layeredMeta.locked[key] && layeredMeta.provenance[key] === 'user') {
        actions[key] = (
          <IconButton
            tag="button"
            size="small"
            icon="reset-configuration"
            label={copy.resetToPlatform}
            data-layered-reset-key={key}
            onClick={() => void resetPreferenceKey(key)}
          />
        )
      }
    }
    return Object.keys(actions).length > 0 ? actions : undefined
  }, [copy.resetToPlatform, editingPlatform, layeredMeta, resetPreferenceKey])

  const fieldControlTrailers = useMemo(() => {
    if (!editingPlatform) return undefined
    const trailers: Record<string, ReactNode> = {}
    for (const key of MODEL_PREF_KEYS) {
      const isLocked = layeredMeta.locked[key]
      trailers[key] = (
        <span
          className="cxmd-lock-trailer"
          data-layered-lock-toggle={key}
          data-locked={isLocked ? 'true' : 'false'}
          title={isLocked ? copy.unlockHint : copy.lockHint}
        >
          <span>{isLocked ? copy.lockedLabel : copy.lockLabel}</span>
          <Switch
            size="small"
            disabled={platformBusy}
            value={isLocked}
            onChange={() => togglePlatformLock(key)}
          />
        </span>
      )
    }
    return trailers
  }, [copy.lockHint, copy.lockLabel, copy.lockedLabel, copy.unlockHint, editingPlatform, layeredMeta, platformBusy])

  const renderGroupHeaderActions = useMemo(() => {
    if (!hasOverrides && !canManagePlatform) return undefined
    return {
      'model-defaults': (
        <div className="cxmd-header-actions">
          {hasOverrides
            ? (
              <Button
                size="small"
                variant="outline"
                data-layered-reset-all="true"
                onClick={() => void resetAllUserOverrides()}
              >
                {copy.resetToPlatform}
              </Button>
            )
            : null}
          <LayeredScopeSwitch
            value={scope}
            onChange={setScope}
            locale={locale}
            canManagePlatform={canManagePlatform}
            disabled={platformBusy}
            dataAttrPrefix="model-defaults"
          />
        </div>
      ),
    }
  }, [canManagePlatform, copy.resetToPlatform, hasOverrides, locale, platformBusy, resetAllUserOverrides, scope])

  return (
    <div
      ref={containerRef}
      className="cxh-tdesign-root cxmd-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-model-defaults-page="true"
      data-layered-config-panel="host.model-preferences"
      data-layered-scope={editingPlatform ? 'platform' : 'user'}
    >
      <style>{pageCss}</style>

      <SchemaForm
        identity="manager-model-defaults"
        fields={fields}
        value={formValue}
        locale={locale}
        hideFooter
        {...(renderGroupHeaderActions === undefined ? {} : { renderGroupHeaderActions })}
        {...(fieldBadges === undefined ? {} : { fieldBadges })}
        {...(fieldLabelActions === undefined ? {} : { fieldLabelActions })}
        {...(fieldControlTrailers === undefined ? {} : { fieldControlTrailers })}
        onChange={({ value }) => {
          const nextProvider = typeof value.defaultProvider === 'string' ? value.defaultProvider : ''
          const nextModel = typeof value.defaultModel === 'string' ? value.defaultModel : ''
          const nextEffort = normalizeEffort(value.defaultEffort)
          const nextFast = typeof value.fastMode === 'boolean' ? value.fastMode : activeValues.fastMode

          const patch: {
            defaultProvider?: string
            defaultModel?: string
            defaultEffort?: ModelDefaultEffortPreference
            fastMode?: boolean
          } = {}
          if (nextProvider !== activeValues.defaultProvider) {
            patch.defaultProvider = nextProvider
            const targetProvider = providers.find(provider => provider.providerId === nextProvider)
            const keepModel = nextProvider === ''
              || (targetProvider !== undefined && targetProvider.models.some(model => model.id === nextModel))
            if (!keepModel && activeValues.defaultModel !== '') patch.defaultModel = ''
          } else if (nextModel !== activeValues.defaultModel) {
            patch.defaultModel = nextModel
          }
          if (nextEffort !== activeValues.defaultEffort) patch.defaultEffort = nextEffort
          if (nextFast !== activeValues.fastMode) patch.fastMode = nextFast
          if (Object.keys(patch).length > 0) commitChange(patch)
        }}
      />
    </div>
  )
}
