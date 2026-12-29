import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  detectShortcutPlatform,
  findShortcutSceneConflicts,
  formatShortcutLabel,
  resolveDefaultShortcutBinding,
  resolveLocalizedShortcutText,
  type ShortcutDefinition,
} from '../../../shortcuts.js'
import type { SchemaFormCustomControlContextV1, SchemaFormFieldBadgeV1, SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import { SearchToolbar } from '../../host-ui/SearchToolbar.js'
import { useHostShortcutRegistry } from '../../host-ui/shortcut-registry-sync.js'
import type { ManagerSnapshot } from '../../manager.js'
import { ShortcutKeyRecorder } from '../components/ShortcutKeyRecorder.js'

interface ProjectedShortcutItem {
  readonly definition: ShortcutDefinition
  readonly fieldKey: string
  readonly pluginLabel: string
  readonly sceneLabel: string
  readonly sceneDescription: string | undefined
  readonly label: string
  readonly description: string | undefined
  readonly defaultBinding: string
  readonly effectiveBinding: string
  readonly customized: boolean
}

interface PluginShortcutGroup {
  readonly pluginId: string
  readonly pluginLabel: string
  readonly items: readonly ProjectedShortcutItem[]
}

function encodeFieldKey(index: number): string {
  return `shortcut_${index}`
}

/** Host-owned Settings page for scenario-based keyboard shortcuts across Host and plugins. */
export function ShortcutsPage({
  snapshot,
}: {
  readonly snapshot: ManagerSnapshot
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

  const locale = snapshot.localization.locale
  const zh = locale.toLowerCase().startsWith('zh')
  const view = containerRef.current?.ownerDocument.defaultView
  const platform = useMemo(() => detectShortcutPlatform(view?.navigator), [view])
  const { snapshot: registry, setOverride, resetOverride, resetAllOverrides } = useHostShortcutRegistry(view)
  const [query, setQuery] = useState('')

  const copy = zh
    ? {
      searchPlaceholder: '搜索快捷键、场景、插件或按键…',
      searchLabel: '搜索快捷键',
      clearSearch: '清除搜索',
      resetAll: '全部恢复默认',
      resetItem: '恢复默认',
      badgeCustomized: '已自定义',
      badgeConflict: '按键冲突',
      badgeLocked: '平台已锁定',
      emptyTitle: '暂无已注册的快捷键',
      emptyDesc: '安装并启用支持快捷键场景的插件后，可在此统一查看和自定义各场景的快捷键绑定。',
      noMatchTitle: '未找到匹配的快捷键',
      noMatchDesc: '尝试更换关键词，或清空搜索条件查看所有场景。',
      conflictPrefix: '同场景冲突：',
    }
    : {
      searchPlaceholder: 'Search shortcuts, scenes, plugins, or keys…',
      searchLabel: 'Search shortcuts',
      clearSearch: 'Clear search',
      resetAll: 'Reset all to defaults',
      resetItem: 'Reset to default',
      badgeCustomized: 'Customized',
      badgeConflict: 'Conflict',
      badgeLocked: 'Locked by platform',
      emptyTitle: 'No shortcuts registered yet',
      emptyDesc: 'Shortcuts registered by installed plugins and scenarios will appear here for customization.',
      noMatchTitle: 'No matching shortcuts',
      noMatchDesc: 'Try a different keyword or clear the search filter to view all scenes.',
      conflictPrefix: 'Conflicts in scene with: ',
    }

  const installedPluginIds = useMemo(() => {
    if (snapshot.plugins.length === 0) return undefined
    const ids = new Set<string>(['host'])
    for (const plugin of snapshot.plugins) ids.add(plugin.id)
    return ids
  }, [snapshot.plugins])

  const visibleDefinitions = useMemo(() => {
    if (!installedPluginIds) return registry.definitions
    return registry.definitions.filter(def => registry.liveIds.has(def.id) || installedPluginIds.has(def.pluginId))
  }, [installedPluginIds, registry.definitions, registry.liveIds])

  const projectedItems = useMemo<readonly ProjectedShortcutItem[]>(() => {
    return visibleDefinitions.map((definition, index) => {
      const defaultBinding = resolveDefaultShortcutBinding(definition.defaultBinding, platform)
      const hasOverride = Object.hasOwn(registry.overrides, definition.id)
      const effectiveBinding = hasOverride ? (registry.overrides[definition.id] ?? '') : defaultBinding
      const customized = hasOverride && effectiveBinding !== defaultBinding
      return {
        definition,
        fieldKey: encodeFieldKey(index),
        pluginLabel: resolveLocalizedShortcutText(definition.pluginLabel, locale) || definition.pluginId,
        sceneLabel: resolveLocalizedShortcutText(definition.scene.label, locale) || definition.scene.id,
        sceneDescription: resolveLocalizedShortcutText(definition.scene.description, locale) || undefined,
        label: resolveLocalizedShortcutText(definition.label, locale) || definition.id,
        description: resolveLocalizedShortcutText(definition.description, locale) || undefined,
        defaultBinding,
        effectiveBinding,
        customized,
      }
    })
  }, [locale, platform, registry.overrides, visibleDefinitions])

  const conflictsById = useMemo(() => {
    return findShortcutSceneConflicts(
      projectedItems.map(item => ({
        id: item.definition.id,
        pluginId: item.definition.pluginId,
        sceneId: item.definition.scene.id,
        binding: item.effectiveBinding,
      })),
    )
  }, [projectedItems])

  const labelById = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of projectedItems) map.set(item.definition.id, item.label)
    return map
  }, [projectedItems])

  const tokens = useMemo(() => {
    const trimmed = query.trim().toLowerCase()
    return trimmed === '' ? [] : trimmed.split(/\s+/u)
  }, [query])

  const filteredItems = useMemo(() => {
    if (tokens.length === 0) return projectedItems
    return projectedItems.filter(item => {
      const haystack = [
        item.pluginLabel,
        item.definition.pluginId,
        item.sceneLabel,
        item.sceneDescription,
        item.definition.scene.id,
        item.label,
        item.description,
        item.definition.id,
        item.effectiveBinding,
        formatShortcutLabel(item.effectiveBinding, platform),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return tokens.every(token => haystack.includes(token))
    })
  }, [platform, projectedItems, tokens])

  const pluginGroups = useMemo<readonly PluginShortcutGroup[]>(() => {
    const byPlugin = new Map<string, { pluginLabel: string; items: ProjectedShortcutItem[] }>()
    for (const item of filteredItems) {
      let bucket = byPlugin.get(item.definition.pluginId)
      if (!bucket) {
        bucket = { pluginLabel: item.pluginLabel, items: [] }
        byPlugin.set(item.definition.pluginId, bucket)
      }
      bucket.items.push(item)
    }
    return [...byPlugin.entries()].map(([pluginId, bucket]) => ({
      pluginId,
      pluginLabel: bucket.pluginLabel,
      items: bucket.items,
    }))
  }, [filteredItems])

  const hasAnyOverrides = projectedItems.some(item => item.customized)
  const overridesLocked = registry.layeredMeta.overridesLocked

  return (
    <div
      ref={containerRef}
      className="cxh-tdesign-root cxsc-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-manager-shortcuts-page="true"
    >
      {projectedItems.length > 0
        ? (
          <SearchToolbar
            value={query}
            onChange={setQuery}
            placeholder={copy.searchPlaceholder}
            aria-label={copy.searchLabel}
            clearLabel={copy.clearSearch}
            actions={
              <IconButton
                tag="button"
                icon="reset-configuration"
                label={copy.resetAll}
                disabled={!hasAnyOverrides || overridesLocked}
                data-shortcuts-reset-all="true"
                onClick={resetAllOverrides}
              />
            }
          />
        )
        : null}

      {projectedItems.length === 0
        ? (
          <div className="cxsc-empty-wrap">
            <EmptyState
              family="plugins"
              icon="settings"
              title={copy.emptyTitle}
              description={copy.emptyDesc}
            />
          </div>
        )
        : pluginGroups.length === 0
        ? (
          <div className="cxsc-empty-wrap">
            <EmptyState
              family="plugins"
              icon="search"
              state="search"
              title={copy.noMatchTitle}
              description={copy.noMatchDesc}
              action={{ label: copy.clearSearch, onClick: () => setQuery('') }}
            />
          </div>
        )
        : (
          <div className="cxsc-plugin-groups">
            {pluginGroups.map(group => {
              const fields: SchemaFormFieldV1[] = []
              const formValue: Record<string, unknown> = {}
              const fieldBadges: Record<string, readonly SchemaFormFieldBadgeV1[]> = {}
              const fieldLabelActions: Record<string, ReactNode> = {}
              const renderFieldControls: Record<string, (context: SchemaFormCustomControlContextV1) => ReactNode> = {}

              for (const item of group.items) {
                const { definition } = item
                const conflictIds = conflictsById[definition.id]
                const conflictLabels = conflictIds?.map(id => labelById.get(id) ?? id)
                const sceneGroup = {
                  id: `${group.pluginId}::${definition.scene.id}`,
                  title: item.sceneLabel,
                  ...(item.sceneDescription !== undefined ? { description: item.sceneDescription } : {}),
                }

                const descWithConflict = conflictLabels && conflictLabels.length > 0
                  ? item.description
                    ? `${item.description} · ${copy.conflictPrefix}${conflictLabels.join(zh ? '、' : ', ')}`
                    : `${copy.conflictPrefix}${conflictLabels.join(zh ? '、' : ', ')}`
                  : item.description

                fields.push({
                  key: item.fieldKey,
                  type: 'custom',
                  label: item.label,
                  ...(descWithConflict !== undefined ? { description: descWithConflict } : {}),
                  defaultValue: item.defaultBinding,
                  disabled: overridesLocked,
                  group: sceneGroup,
                })

                formValue[item.fieldKey] = item.effectiveBinding

                const badges: SchemaFormFieldBadgeV1[] = []
                if (conflictLabels && conflictLabels.length > 0) {
                  badges.push({ label: copy.badgeConflict, tone: 'warning' })
                }
                if (overridesLocked) {
                  badges.push({ label: copy.badgeLocked, tone: 'warning' })
                } else if (item.customized) {
                  badges.push({ label: copy.badgeCustomized, tone: 'accent' })
                }
                if (badges.length > 0) fieldBadges[item.fieldKey] = badges

                if (item.customized && !overridesLocked) {
                  fieldLabelActions[item.fieldKey] = (
                    <IconButton
                      tag="button"
                      size="small"
                      icon="reset-configuration"
                      label={copy.resetItem}
                      data-shortcut-reset={definition.id}
                      onClick={() => resetOverride(definition.id)}
                    />
                  )
                }

                renderFieldControls[item.fieldKey] = ({ disabled }) => (
                  <ShortcutKeyRecorder
                    shortcutId={definition.id}
                    value={item.effectiveBinding}
                    platform={platform}
                    locale={locale}
                    label={item.label}
                    {...(definition.allowedPresets !== undefined ? { allowedPresets: definition.allowedPresets } : {})}
                    {...(definition.restrictToPresets === true ? { restrictToPresets: true } : {})}
                    {...(definition.allowEmpty === true ? { allowEmpty: true } : {})}
                    disabled={disabled}
                    {...(conflictLabels !== undefined ? { conflictLabels } : {})}
                    onChange={next => setOverride(definition.id, next, { platform })}
                  />
                )
              }

              return (
                <section
                  key={group.pluginId}
                  className="cxsc-plugin-group"
                  data-shortcut-plugin-group={group.pluginId}
                >
                  <header className="cxsc-plugin-header">
                    <span className="cxsc-plugin-icon" aria-hidden="true">
                      <HostIcon
                        token={group.pluginId === 'host' ? 'host:keyboard' : 'plugins'}
                        {...(group.pluginId === 'host' ? { surfaceToken: 'host:keyboard' } : {})}
                        size={14}
                      />
                    </span>
                    <span className="cxsc-plugin-title">{group.pluginLabel}</span>
                  </header>
                  <SchemaForm
                    identity={`manager-shortcuts-${group.pluginId}`}
                    fields={fields}
                    value={formValue}
                    locale={locale}
                    hideFooter
                    {...(Object.keys(fieldBadges).length > 0 ? { fieldBadges } : {})}
                    {...(Object.keys(fieldLabelActions).length > 0 ? { fieldLabelActions } : {})}
                    renderFieldControls={renderFieldControls}
                    onChange={() => {}}
                  />
                </section>
              )
            })}
          </div>
        )}
    </div>
  )
}
