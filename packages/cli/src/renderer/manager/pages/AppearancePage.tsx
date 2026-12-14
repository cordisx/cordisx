import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type { SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { ManagerSnapshot } from '../../manager.js'
import { sortManagerSettingsNavigationItems } from '../../manager-settings-navigation.js'
import {
  applyManagerThemePreference,
  type ManagerThemePreference,
  moveAppRailId,
  projectAppRailItems,
  reorderAppRailIds,
  useManagerUiPreferences,
} from '../model/ui-preferences.js'

function isThemePreference(value: unknown): value is ManagerThemePreference {
  return value === 'system' || value === 'light' || value === 'dark'
}

/** Host-owned settings page for Web Manager appearance preferences and App Rail ordering/folding. */
export function AppearancePage({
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
  const { preferences, updatePreferences, resetAppRail } = useManagerUiPreferences(view)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)

  const allItems = sortManagerSettingsNavigationItems(snapshot.settingsNavigationItems ?? [])
  const { ordered } = projectAppRailItems(allItems, preferences)
  const orderedIds = ordered.map(item => item.id)
  const foldedSet = new Set(preferences.appRailFolded)
  const railCustomized = preferences.appRailOrder.length > 0 || preferences.appRailFolded.length > 0

  const copy = zh
    ? {
      railTitle: '应用导航栏',
      railDesc: '调整左侧应用栏入口的显示顺序，或将低频入口收起到「更多」菜单中。',
      resetDefault: '恢复默认',
      railEmpty: '当前没有可定制的应用入口。安装提供管理器页面的插件后将在此显示。',
      pinned: '常驻显示',
      folded: '已收起至「更多」',
      pinLabel: '常驻应用栏',
      moveUp: (name: string) => `上移 ${name}`,
      moveDown: (name: string) => `下移 ${name}`,
      dragHint: '拖拽或使用上下箭头调整顺序',
      appearanceTitle: '外观与通用偏好',
      appearanceDesc: '自定义 Web Manager 的主题模式、默认打开页面与侧边栏行为。',
      themeLabel: '主题模式',
      themeDesc: '切换深色、浅色或自动跟随系统外观。',
      themeSystem: '跟随系统',
      themeLight: '浅色',
      themeDark: '深色',
      landingLabel: '默认进入页面',
      landingDesc: '直接访问 Web Manager 根路径时优先打开的目标。',
      landingLast: '上次访问的页面',
      landingSettings: '设置',
      sidebarLabel: '桌面端默认收起设置侧边栏',
      sidebarDesc: '在宽屏模式下进入设置页时，默认收起中间导航列以留出更大内容区域。',
    }
    : {
      railTitle: 'Application Rail',
      railDesc: 'Reorder entries in the left application rail or fold less-used apps into the More menu.',
      resetDefault: 'Reset to default',
      railEmpty:
        'No application rail entries are currently available. Install a plugin with a Manager page to customize it here.',
      pinned: 'Pinned',
      folded: 'In More menu',
      pinLabel: 'Pin to rail',
      moveUp: (name: string) => `Move ${name} up`,
      moveDown: (name: string) => `Move ${name} down`,
      dragHint: 'Drag or use arrow buttons to reorder',
      appearanceTitle: 'Appearance & General',
      appearanceDesc: 'Customize Web Manager theme mode, default landing view, and sidebar behavior.',
      themeLabel: 'Theme mode',
      themeDesc: 'Switch between light, dark, or follow your system appearance.',
      themeSystem: 'System',
      themeLight: 'Light',
      themeDark: 'Dark',
      landingLabel: 'Default landing view',
      landingDesc: 'Where to land when opening Web Manager without a specific URL.',
      landingLast: 'Last visited page',
      landingSettings: 'Settings',
      sidebarLabel: 'Collapse Settings sidebar by default',
      sidebarDesc: 'Start with the middle Settings column collapsed on desktop viewports.',
    }

  const landingOptions = useMemo(() => [
    { value: 'last-visited', label: copy.landingLast },
    { value: 'settings', label: copy.landingSettings },
    ...ordered.map(item => ({ value: item.id, label: item.title })),
  ], [copy.landingLast, copy.landingSettings, ordered])

  const fields = useMemo<readonly SchemaFormFieldV1[]>(() => {
    const group = {
      id: 'appearance',
      title: copy.appearanceTitle,
      description: copy.appearanceDesc,
    } as const
    return [
      {
        key: 'theme',
        type: 'radio',
        label: copy.themeLabel,
        description: copy.themeDesc,
        defaultValue: 'system',
        required: true,
        icon: 'host:palette',
        group,
        options: [
          { value: 'system', label: copy.themeSystem },
          { value: 'light', label: copy.themeLight },
          { value: 'dark', label: copy.themeDark },
        ],
      },
      {
        key: 'defaultLanding',
        type: 'select',
        label: copy.landingLabel,
        description: copy.landingDesc,
        defaultValue: 'last-visited',
        required: true,
        icon: 'host:folder',
        group,
        options: landingOptions,
      },
      {
        key: 'compactSidebarDefault',
        type: 'boolean',
        label: copy.sidebarLabel,
        description: copy.sidebarDesc,
        defaultValue: false,
        icon: 'host:settings',
        group,
      },
    ]
  }, [
    copy.appearanceDesc,
    copy.appearanceTitle,
    copy.landingDesc,
    copy.landingLabel,
    copy.sidebarDesc,
    copy.sidebarLabel,
    copy.themeDark,
    copy.themeDesc,
    copy.themeLabel,
    copy.themeLight,
    copy.themeSystem,
    landingOptions,
  ])

  const formValue = useMemo<Readonly<Record<string, unknown>>>(() => ({
    theme: preferences.theme,
    defaultLanding: preferences.defaultLanding,
    compactSidebarDefault: preferences.compactSidebarDefault,
  }), [preferences.compactSidebarDefault, preferences.defaultLanding, preferences.theme])

  const commitOrder = (nextOrder: readonly string[]) => {
    updatePreferences(current => ({
      ...current,
      appRailOrder: nextOrder,
    }))
  }

  const toggleFolded = (id: string, pinned: boolean) => {
    updatePreferences(current => {
      const nextFolded = new Set(current.appRailFolded)
      if (pinned) nextFolded.delete(id)
      else nextFolded.add(id)
      return {
        ...current,
        appRailFolded: [...nextFolded],
      }
    })
  }

  return (
    <div ref={containerRef} className="cxh-tdesign-root cxap-page" data-manager-appearance-page="true">
      <SchemaForm
        identity="manager-appearance"
        fields={fields}
        value={formValue}
        locale={locale}
        hideFooter
        onChange={({ value }) => {
          const nextTheme = isThemePreference(value.theme) ? value.theme : preferences.theme
          const nextLanding = typeof value.defaultLanding === 'string' && value.defaultLanding !== ''
            ? value.defaultLanding
            : preferences.defaultLanding
          const nextCompact = typeof value.compactSidebarDefault === 'boolean'
            ? value.compactSidebarDefault
            : preferences.compactSidebarDefault
          updatePreferences({
            theme: nextTheme,
            defaultLanding: nextLanding,
            compactSidebarDefault: nextCompact,
          })
          if (nextTheme !== preferences.theme) {
            applyManagerThemePreference(containerRef.current?.ownerDocument ?? document, nextTheme)
          }
        }}
      />

      <section className="cxf-section cxap-rail-section" aria-labelledby="cxap-rail-heading">
        <header className="cxf-section-heading cxap-rail-heading">
          <div>
            <h3 id="cxap-rail-heading">{copy.railTitle}</h3>
            <p>{copy.railDesc}</p>
          </div>
          <Button
            size="small"
            variant="outline"
            disabled={!railCustomized}
            data-rail-reset="true"
            onClick={resetAppRail}
          >
            {copy.resetDefault}
          </Button>
        </header>

        {ordered.length === 0
          ? (
            <div className="cxf-form-grid">
              <div className="cxap-empty">{copy.railEmpty}</div>
            </div>
          )
          : (
            <div className="cxf-form-grid cxap-rail-list" role="list" aria-label={copy.railTitle}>
              {ordered.map((item, index) => {
                const isFolded = foldedSet.has(item.id)
                const isDragging = draggingId === item.id
                const isDropTarget = dropTargetId === item.id && draggingId !== null && draggingId !== item.id
                return (
                  <div
                    key={item.id}
                    role="listitem"
                    className="cxap-rail-row"
                    draggable
                    data-rail-config-item={item.id}
                    data-dragging={isDragging ? 'true' : undefined}
                    data-drop-target={isDropTarget ? 'true' : undefined}
                    data-folded={isFolded ? 'true' : 'false'}
                    onDragStart={event => {
                      setDraggingId(item.id)
                      event.dataTransfer?.setData('text/plain', item.id)
                      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragOver={event => {
                      event.preventDefault()
                      if (draggingId && draggingId !== item.id) setDropTargetId(item.id)
                    }}
                    onDragLeave={() => {
                      setDropTargetId(current => current === item.id ? null : current)
                    }}
                    onDrop={event => {
                      event.preventDefault()
                      const sourceId = draggingId ?? event.dataTransfer?.getData('text/plain')
                      if (sourceId && sourceId !== item.id) {
                        commitOrder(reorderAppRailIds(orderedIds, sourceId, item.id))
                      }
                      setDraggingId(null)
                      setDropTargetId(null)
                    }}
                    onDragEnd={() => {
                      setDraggingId(null)
                      setDropTargetId(null)
                    }}
                  >
                    <span className="cxap-drag-handle" aria-hidden="true" title={copy.dragHint}>
                      <HostIcon token="move" size={14} />
                    </span>
                    <span className="cxap-rail-icon">
                      <HostBrandIcon icon={item.icon} />
                    </span>
                    <div className="cxap-rail-meta">
                      <span className="cxap-rail-name">{item.title}</span>
                      <span className="cxap-rail-state" data-folded={isFolded ? 'true' : 'false'}>
                        {isFolded ? copy.folded : copy.pinned}
                      </span>
                    </div>
                    <div className="cxap-rail-controls">
                      <button
                        type="button"
                        className="cxr-ui-icon-action cxap-move-btn"
                        aria-label={copy.moveUp(item.title)}
                        title={copy.moveUp(item.title)}
                        disabled={index === 0}
                        data-rail-move-up={item.id}
                        onClick={() => commitOrder(moveAppRailId(orderedIds, item.id, 'up'))}
                      >
                        <HostIcon token="marketplace-source-move-up" size={14} />
                      </button>
                      <button
                        type="button"
                        className="cxr-ui-icon-action cxap-move-btn"
                        aria-label={copy.moveDown(item.title)}
                        title={copy.moveDown(item.title)}
                        disabled={index === ordered.length - 1}
                        data-rail-move-down={item.id}
                        onClick={() => commitOrder(moveAppRailId(orderedIds, item.id, 'down'))}
                      >
                        <HostIcon token="marketplace-source-move-down" size={14} />
                      </button>
                      <label className="cxap-pin-toggle">
                        <span className="cxap-pin-toggle-label">{copy.pinLabel}</span>
                        <Switch
                          size="small"
                          value={!isFolded}
                          onChange={value => toggleFolded(item.id, Boolean(value))}
                          data-rail-pin-toggle={item.id}
                        />
                      </label>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
      </section>
    </div>
  )
}
