import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Switch } from 'tdesign-react/es/switch/index.js'
import {
  detectShortcutPlatform,
  findShortcutSceneConflicts,
  formatShortcutLabel,
  MAX_SHORTCUT_CHORDS,
  normalizeShortcutBinding,
  normalizeShortcutFromEvent,
  parseShortcutBindings,
  resolveDefaultShortcutBinding,
  resolveLocalizedShortcutText,
  type ShortcutDefinition,
} from '../../../shortcuts.js'
import { buildShortcutSearchTokens } from '../shortcut-search.js'
import type { SchemaFormFieldBadgeV1, SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { EmptyState } from '../../host-ui/EmptyState.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { LayeredScopeSwitch, type LayeredScopeValue } from '../../host-ui/LayeredScopeSwitch.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import { useHostShortcutRegistry } from '../../host-ui/shortcut-registry-sync.js'
import type { ManagerSnapshot } from '../../manager.js'
import { managerCopy } from '../../ui-copy.js'
import { ManagerBrowseResults } from '../components/ManagerBrowseResults.js'
import { ManagerBrowseSearch } from '../components/ManagerBrowseSearch.js'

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
  const containerRef = useRef<HTMLElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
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
  const [view, setView] = useState<Window | null | undefined>(
    () => (typeof window !== 'undefined' ? window : undefined),
  )
  useLayoutEffect(() => {
    const resolved = containerRef.current?.ownerDocument.defaultView
      ?? (typeof window !== 'undefined' ? window : undefined)
    setView(current => (current === resolved ? current : resolved))
  }, [])
  const platform = useMemo(() => detectShortcutPlatform(view?.navigator), [view])
  const {
    snapshot: registry,
    setOverride,
    resetOverride,
    resetAllOverrides,
    updatePlatformShortcuts,
  } = useHostShortcutRegistry(view)
  const [query, setQuery] = useState('')
  const [keySearchRecording, setKeySearchRecording] = useState(false)
  const [recordedKeyFilter, setRecordedKeyFilter] = useState<string | undefined>(undefined)
  const [editingTarget, setEditingTarget] = useState<
    { readonly id: string; readonly mode: 'edit' | 'add' } | undefined
  >(
    undefined,
  )
  const closedEditActionRef = useRef<{ readonly id: string; readonly mode: 'edit' | 'add' } | undefined>(undefined)
  const [activeScope, setActiveScope] = useState<LayeredScopeValue>('user')
  const [platformBusy, setPlatformBusy] = useState(false)

  useEffect(() => {
    if (editingTarget === undefined) return
    const doc = containerRef.current?.ownerDocument ?? document
    const win = doc.defaultView
    const ElementCtor = win?.Element
    const onWindowPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (ElementCtor !== undefined && target instanceof ElementCtor) {
        if (target.closest(`[data-shortcut-edit="${editingTarget.id}"]`) !== null) {
          closedEditActionRef.current = { id: editingTarget.id, mode: 'edit' }
          return
        }
        if (target.closest(`[data-shortcut-add="${editingTarget.id}"]`) !== null) {
          closedEditActionRef.current = { id: editingTarget.id, mode: 'add' }
          return
        }
      }
      closedEditActionRef.current = undefined
    }
    win?.addEventListener('pointerdown', onWindowPointerDown, true)
    return () => {
      win?.removeEventListener('pointerdown', onWindowPointerDown, true)
    }
  }, [editingTarget])

  useEffect(() => {
    if (!keySearchRecording) return
    const doc = containerRef.current?.ownerDocument ?? document
    const ElementCtor = doc.defaultView?.Element
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setKeySearchRecording(false)
        return
      }
      const captured = normalizeShortcutFromEvent(event, platform)
      if (captured === '') {
        event.preventDefault()
        event.stopPropagation()
        setRecordedKeyFilter(undefined)
        setQuery('')
        return
      }
      if (captured !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        setRecordedKeyFilter(captured)
        setQuery(formatShortcutLabel(captured, platform))
        return
      }
      if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      if (
        ElementCtor !== undefined
        && event.target instanceof ElementCtor
        && event.target.closest('.cxh-search-toolbar') !== null
      ) {
        return
      }
      setKeySearchRecording(false)
    }
    doc.addEventListener('keydown', onKeyDown, true)
    doc.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      doc.removeEventListener('keydown', onKeyDown, true)
      doc.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [keySearchRecording, platform])

  const canSwitchScope = registry.layeredMeta.synced && registry.layeredMeta.canManagePlatform
  const isPlatformMode = canSwitchScope && activeScope === 'platform'
  const overridesLocked = registry.layeredMeta.overridesLocked
  const controlsDisabled = isPlatformMode ? platformBusy : overridesLocked

  const copy = zh
    ? {
      pageLabel: '快捷键',
      keySearchLabel: '按快捷键搜索',
      keySearchHint: '点击后按下目标快捷键直接筛选',
      keySearchActiveHint: '正在监听快捷键，按 Backspace 清空，按 Esc 退出',
      keySearchPlaceholder: '请按下要搜索的快捷键（Esc 退出）…',
      resetAll: '恢复全部默认',
      resetPlatformAll: '清空全部平台默认',
      addAction: '添加快捷键',
      editAction: '修改 / 录入快捷键',
      deleteAction: '删除快捷键',
      clearAllAction: '清空全部快捷键',
      resetItem: '恢复默认',
      modifiedLabel: '已修改',
      platformModifiedLabel: '平台默认',
      badgeLocked: '平台已锁定',
      lockLabel: '锁定',
      lockedLabel: '已锁定',
      lockHint: '锁定后成员将无法个人覆盖快捷键',
      unlockHint: '点击解除平台锁定',
      emptyTitle: '暂无已注册的快捷键',
      emptyDesc: '安装并启用支持快捷键场景的插件后，可在此统一查看和自定义各场景的快捷键绑定。',
      noMatchTitle: '未找到匹配的快捷键',
      noMatchDesc: '尝试更换关键词，或清空搜索条件查看所有场景。',
      conflictMessage: (names: readonly string[]) => `按键冲突：同场景与「${names.join('、')}」重复`,
    }
    : {
      pageLabel: 'Shortcuts',
      keySearchLabel: 'Search by shortcut',
      keySearchHint: 'Click and press a key combination to filter',
      keySearchActiveHint: 'Listening for keys — Backspace to clear, Esc to exit',
      keySearchPlaceholder: 'Press a shortcut to filter (Esc to exit)…',
      resetAll: 'Reset all defaults',
      resetPlatformAll: 'Clear all platform defaults',
      addAction: 'Add shortcut',
      editAction: 'Edit / record shortcut',
      deleteAction: 'Remove shortcut',
      clearAllAction: 'Clear all shortcuts',
      resetItem: 'Reset to default',
      modifiedLabel: 'Modified',
      platformModifiedLabel: 'Platform default',
      badgeLocked: 'Locked by platform',
      lockLabel: 'Lock',
      lockedLabel: 'Locked',
      lockHint: 'Lock to prevent personal shortcut overrides',
      unlockHint: 'Click to unlock platform shortcuts',
      emptyTitle: 'No shortcuts registered yet',
      emptyDesc: 'Shortcuts registered by installed plugins and scenarios will appear here for customization.',
      noMatchTitle: 'No matching shortcuts',
      noMatchDesc: 'Try a different keyword or clear the search filter to view all scenes.',
      conflictMessage: (names: readonly string[]) =>
        `Shortcut conflict: also used by ${names.join(', ')} in this scene`,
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

  const activeOverrides = isPlatformMode ? registry.layeredMeta.platformOverrides : registry.overrides

  const projectedItems = useMemo<readonly ProjectedShortcutItem[]>(() => {
    return visibleDefinitions.map((definition, index) => {
      const defaultBinding = resolveDefaultShortcutBinding(definition.defaultBinding, platform)
      const hasOverride = Object.hasOwn(activeOverrides, definition.id)
      const effectiveBinding = hasOverride ? (activeOverrides[definition.id] ?? '') : defaultBinding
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
  }, [activeOverrides, locale, platform, visibleDefinitions])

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

  const filteredItems = useMemo(() => {
    if (recordedKeyFilter !== undefined) {
      return projectedItems.filter(item => parseShortcutBindings(item.effectiveBinding).includes(recordedKeyFilter))
    }
    const trimmed = query.trim()
    if (trimmed === '') return projectedItems
    const exactChord = /[+⌘⌥⇧⌃]/u.test(trimmed) ? normalizeShortcutBinding(trimmed, '') : ''
    if (exactChord) {
      const exactMatches = projectedItems.filter(item =>
        item.effectiveBinding === exactChord || parseShortcutBindings(item.effectiveBinding).includes(exactChord)
      )
      if (exactMatches.length > 0) return exactMatches
    }
    const queryTokens = trimmed.toLowerCase().split(/[\s+]+/u).filter(Boolean)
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
        ...buildShortcutSearchTokens(item.effectiveBinding, platform),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return queryTokens.every(token => haystack.includes(token))
    })
  }, [platform, projectedItems, query, recordedKeyFilter])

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

  const commitPlatformOverrides = async (next: Readonly<Record<string, string>>) => {
    setPlatformBusy(true)
    try {
      await updatePlatformShortcuts({ overrides: next })
    } finally {
      setPlatformBusy(false)
    }
  }

  const togglePlatformLock = async (locked: boolean) => {
    setPlatformBusy(true)
    try {
      await updatePlatformShortcuts({ locked })
    } finally {
      setPlatformBusy(false)
    }
  }

  const handleShortcutChange = (item: ProjectedShortcutItem, nextRaw: string) => {
    if (!isPlatformMode) {
      setOverride(item.definition.id, nextRaw, { platform })
      return
    }
    const trimmed = nextRaw.trim()
    if (trimmed === '' && item.definition.allowEmpty === false) return
    const normalized = trimmed === '' ? '' : normalizeShortcutBinding(trimmed, '__invalid__')
    if (normalized === '__invalid__') return
    const next: Record<string, string> = { ...registry.layeredMeta.platformOverrides }
    if (normalized === item.defaultBinding) delete next[item.definition.id]
    else next[item.definition.id] = normalized
    void commitPlatformOverrides(next)
  }

  const toggleKeySearch = () => {
    setKeySearchRecording(current => {
      const next = !current
      if (next) {
        queueMicrotask(() => searchInputRef.current?.focus({ preventScroll: true }))
      }
      return next
    })
  }

  const handleQueryChange = (next: string) => {
    setRecordedKeyFilter(undefined)
    if (next !== '') setKeySearchRecording(false)
    setQuery(next)
  }

  const clearSearch = () => {
    setRecordedKeyFilter(undefined)
    setKeySearchRecording(false)
    setQuery('')
  }

  const handleShortcutReset = (id: string) => {
    if (!isPlatformMode) {
      resetOverride(id)
      return
    }
    if (!Object.hasOwn(registry.layeredMeta.platformOverrides, id)) return
    const next: Record<string, string> = { ...registry.layeredMeta.platformOverrides }
    delete next[id]
    void commitPlatformOverrides(next)
  }

  const handleResetAll = () => {
    if (!isPlatformMode) {
      resetAllOverrides()
      return
    }
    void commitPlatformOverrides({})
  }

  return (
    <section
      ref={containerRef}
      className="cxh-tdesign-root cxr-page cxr-browse-page cxsc-page cxr-settings-column cxr-settings-column--browse"
      aria-label={copy.pageLabel}
      data-settings-layout="browse"
      data-manager-shortcuts-page="true"
      data-shortcuts-active-scope={isPlatformMode ? 'platform' : 'user'}
    >
      {projectedItems.length > 0
        ? (
          <ManagerBrowseSearch
            kind="shortcuts"
            locale={locale}
            value={query}
            onChange={handleQueryChange}
            inputRef={searchInputRef}
            {...(keySearchRecording
              ? { className: 'cxsc-search-recording', placeholder: copy.keySearchPlaceholder }
              : {})}
            actions={
              <>
                <IconButton
                  tag="button"
                  icon="search"
                  surfaceToken="host:keyboard"
                  label={copy.keySearchLabel}
                  description={keySearchRecording ? copy.keySearchActiveHint : copy.keySearchHint}
                  aria-pressed={keySearchRecording}
                  data-shortcuts-key-search="true"
                  className="cxsc-key-search-btn"
                  onClick={toggleKeySearch}
                />
                {hasAnyOverrides
                  ? (
                    <IconButton
                      tag="button"
                      icon="reset-configuration"
                      label={isPlatformMode ? copy.resetPlatformAll : copy.resetAll}
                      disabled={controlsDisabled}
                      data-shortcuts-reset-all="true"
                      onClick={handleResetAll}
                    />
                  )
                  : null}
              </>
            }
            trailing={canSwitchScope
              ? (
                <div className="cxsc-toolbar-scope">
                  {isPlatformMode
                    ? (
                      <span
                        className="cxsc-lock-control"
                        data-shortcuts-lock-toggle="true"
                        data-locked={overridesLocked ? 'true' : 'false'}
                        title={overridesLocked ? copy.unlockHint : copy.lockHint}
                      >
                        <span>{overridesLocked ? copy.lockedLabel : copy.lockLabel}</span>
                        <Switch
                          size="small"
                          disabled={platformBusy}
                          value={overridesLocked}
                          onChange={next => void togglePlatformLock(Boolean(next))}
                        />
                      </span>
                    )
                    : null}
                  <LayeredScopeSwitch
                    value={activeScope}
                    onChange={setActiveScope}
                    locale={locale}
                    canManagePlatform={canSwitchScope}
                    disabled={platformBusy}
                    dataAttrPrefix="shortcuts"
                  />
                </div>
              )
              : undefined}
          />
        )
        : null}

      <ManagerBrowseResults className="cxsc-results">
        {projectedItems.length === 0
          ? (
            <EmptyState
              family="plugins"
              icon="settings"
              state="empty"
              title={copy.emptyTitle}
              description={copy.emptyDesc}
            />
          )
          : pluginGroups.length === 0
          ? (
            <EmptyState
              family="plugins"
              icon="search"
              state="search"
              title={copy.noMatchTitle}
              description={copy.noMatchDesc}
              action={{
                label: managerCopy(locale, 'empty.clearSearch'),
                onClick: clearSearch,
              }}
            />
          )
          : (
            <div className="cxsc-plugin-groups">
              {pluginGroups.map(group => {
                const fields: SchemaFormFieldV1[] = []
                const formValue: Record<string, unknown> = {}
                const fieldBadges: Record<string, readonly SchemaFormFieldBadgeV1[]> = {}
                const fieldLabelActions: Record<string, ReactNode> = {}
                const fieldErrors: Record<string, string> = {}
                const renderGroupHeaderActions: Record<string, ReactNode> = {}
                const itemByFieldKey = new Map<string, ProjectedShortcutItem>()

                for (const item of group.items) {
                  const { definition } = item
                  const conflictIds = conflictsById[definition.id]
                  const conflictLabels = conflictIds?.map(id => labelById.get(id) ?? id)
                  const groupId = `${group.pluginId}::${definition.scene.id}`
                  const sceneGroup = {
                    id: groupId,
                    title: item.sceneLabel,
                  }

                  if (renderGroupHeaderActions[groupId] === undefined) {
                    renderGroupHeaderActions[groupId] = (
                      <span className="cxsc-scene-source" title={item.sceneDescription}>
                        {group.pluginLabel}
                      </span>
                    )
                  }

                  const isEditingThis = editingTarget?.id === definition.id
                  const editingModeForThis = isEditingThis ? editingTarget.mode : 'edit'
                  const chords = parseShortcutBindings(item.effectiveBinding)
                  const canAddChord = chords.length > 0 && chords.length < MAX_SHORTCUT_CHORDS
                  const deleteLabel = chords.length > 1 ? copy.clearAllAction : copy.deleteAction

                  itemByFieldKey.set(item.fieldKey, item)
                  fields.push({
                    key: item.fieldKey,
                    type: 'shortcut',
                    label: item.label,
                    ...(item.description !== undefined ? { description: item.description } : {}),
                    defaultValue: item.defaultBinding,
                    disabled: controlsDisabled,
                    group: sceneGroup,
                    shortcut: {
                      shortcutId: definition.id,
                      platform,
                      ...(definition.allowedPresets !== undefined ? { allowedPresets: definition.allowedPresets } : {}),
                      ...(definition.restrictToPresets === true ? { restrictToPresets: true } : {}),
                      allowEmpty: definition.allowEmpty !== false,
                      customized: item.customized,
                      ...(conflictLabels !== undefined ? { conflictLabels } : {}),
                      editing: isEditingThis,
                      editingMode: editingModeForThis,
                      onEditingChange: next => {
                        setEditingTarget(current => {
                          if (next) return current?.id === definition.id ? current : { id: definition.id, mode: 'edit' }
                          return current?.id === definition.id ? undefined : current
                        })
                      },
                      onEditingModeChange: mode => {
                        setEditingTarget(current =>
                          current?.id === definition.id ? { id: definition.id, mode } : { id: definition.id, mode }
                        )
                      },
                      onReset: () => handleShortcutReset(definition.id),
                    },
                  })

                  formValue[item.fieldKey] = item.effectiveBinding

                  if (conflictLabels && conflictLabels.length > 0) {
                    fieldErrors[item.fieldKey] = copy.conflictMessage(conflictLabels)
                  }

                  const allowEmpty = definition.allowEmpty !== false
                  const showModified = item.customized && (isPlatformMode || !overridesLocked)
                  if (!isPlatformMode && overridesLocked) {
                    fieldBadges[item.fieldKey] = [{ label: copy.badgeLocked, tone: 'warning' }]
                  }
                  if (showModified || !controlsDisabled) {
                    const toggleTarget = (mode: 'edit' | 'add') => {
                      const closed = closedEditActionRef.current
                      if (closed?.id === definition.id && closed.mode === mode) {
                        closedEditActionRef.current = undefined
                        setEditingTarget(current => (current?.id === definition.id ? undefined : current))
                        return
                      }
                      closedEditActionRef.current = undefined
                      setEditingTarget(current =>
                        current?.id === definition.id && current.mode === mode
                          ? undefined
                          : { id: definition.id, mode }
                      )
                    }
                    fieldLabelActions[item.fieldKey] = (
                      <span className="cxsc-label-trailing">
                        {showModified
                          ? (
                            <span className="cxsc-modified-indicator" data-shortcut-modified={definition.id}>
                              <span className="cxsc-modified-dot" aria-hidden="true" />
                              <span>{isPlatformMode ? copy.platformModifiedLabel : copy.modifiedLabel}</span>
                            </span>
                          )
                          : null}
                        {!controlsDisabled
                          ? (
                            <span
                              className="cxsc-label-actions"
                              data-shortcut-label-actions={definition.id}
                              data-editing={isEditingThis ? 'true' : undefined}
                            >
                              {canAddChord
                                ? (
                                  <button
                                    type="button"
                                    className="cxsc-label-icon-btn"
                                    aria-label={copy.addAction}
                                    aria-pressed={isEditingThis && editingModeForThis === 'add'}
                                    title={copy.addAction}
                                    data-shortcut-add={definition.id}
                                    onClick={() => toggleTarget('add')}
                                  >
                                    <HostIcon token="add" size={14} />
                                  </button>
                                )
                                : null}
                              <button
                                type="button"
                                className="cxsc-label-icon-btn"
                                aria-label={copy.editAction}
                                aria-pressed={isEditingThis && editingModeForThis === 'edit'}
                                title={copy.editAction}
                                data-shortcut-edit={definition.id}
                                onClick={() => toggleTarget('edit')}
                              >
                                <HostIcon token="edit" size={14} />
                              </button>
                              {allowEmpty && item.effectiveBinding !== ''
                                ? (
                                  <button
                                    type="button"
                                    className="cxsc-label-icon-btn"
                                    data-tone="danger"
                                    aria-label={deleteLabel}
                                    title={deleteLabel}
                                    data-shortcut-delete={definition.id}
                                    onClick={() => {
                                      setEditingTarget(current => (current?.id === definition.id ? undefined : current))
                                      handleShortcutChange(item, '')
                                    }}
                                  >
                                    <HostIcon token="delete" size={14} />
                                  </button>
                                )
                                : null}
                              {item.customized
                                ? (
                                  <button
                                    type="button"
                                    className="cxsc-label-icon-btn"
                                    aria-label={copy.resetItem}
                                    title={copy.resetItem}
                                    data-shortcut-reset={definition.id}
                                    onClick={() => {
                                      setEditingTarget(current => (current?.id === definition.id ? undefined : current))
                                      handleShortcutReset(definition.id)
                                    }}
                                  >
                                    <HostIcon token="reset-configuration" size={14} />
                                  </button>
                                )
                                : null}
                            </span>
                          )
                          : null}
                      </span>
                    )
                  }
                }

                return (
                  <div
                    key={group.pluginId}
                    className="cxsc-plugin-group"
                    data-shortcut-plugin-group={group.pluginId}
                  >
                    <SchemaForm
                      identity={`manager-shortcuts-${group.pluginId}`}
                      fields={fields}
                      value={formValue}
                      locale={locale}
                      hideFooter
                      {...(Object.keys(fieldBadges).length > 0 ? { fieldBadges } : {})}
                      {...(Object.keys(fieldLabelActions).length > 0 ? { fieldLabelActions } : {})}
                      {...(Object.keys(fieldErrors).length > 0 ? { fieldErrors } : {})}
                      renderGroupHeaderActions={renderGroupHeaderActions}
                      onChange={({ value }) => {
                        for (const [fieldKey, item] of itemByFieldKey) {
                          const nextValue = value[fieldKey]
                          if (typeof nextValue === 'string' && nextValue !== item.effectiveBinding) {
                            handleShortcutChange(item, nextValue)
                          }
                        }
                      }}
                    />
                  </div>
                )
              })}
            </div>
          )}
      </ManagerBrowseResults>
    </section>
  )
}
