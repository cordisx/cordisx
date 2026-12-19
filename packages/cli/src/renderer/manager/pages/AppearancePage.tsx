import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type { SchemaFormFieldBadgeV1, SchemaFormFieldV1 } from '../../../ui.js'
import { HostThemeProjection } from '../../host-theme.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { LayeredScopeSwitch, type LayeredScopeValue } from '../../host-ui/LayeredScopeSwitch.js'
import { RowActionButton, RowActions } from '../../host-ui/RowActions.js'
import { SchemaForm } from '../../host-ui/SchemaForm.js'
import type { ManagerSnapshot } from '../../manager.js'
import { sortManagerSettingsNavigationItems } from '../../manager-settings-navigation.js'
import { AppearanceBrandingSection } from '../components/AppearanceBrandingSection.js'
import {
  applyManagerThemePreference,
  type ManagerNavRailPosition,
  type ManagerThemePreference,
  type ManagerUiPreferenceKey,
  moveAppRailId,
  projectAppRailItems,
  reorderAppRailIds,
  useManagerUiPreferences,
} from '../model/ui-preferences.js'

const APPEARANCE_KEYS = ['theme', 'appRailPosition', 'defaultLanding', 'compactSidebarDefault'] as const

function isThemePreference(value: unknown): value is ManagerThemePreference {
  return value === 'system' || value === 'light' || value === 'dark'
}

function isNavRailPosition(value: unknown): value is ManagerNavRailPosition {
  return value === 'left' || value === 'top' || value === 'bottom'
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
  const {
    preferences,
    layeredMeta,
    updatePreferences,
    resetPreferenceKey,
    updatePlatformPreferences,
    resetAppRail,
  } = useManagerUiPreferences(view)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [activeScope, setActiveScope] = useState<LayeredScopeValue>('user')
  const [platformBusy, setPlatformBusy] = useState(false)

  const canSwitchScope = layeredMeta.synced && layeredMeta.canManagePlatform
  const isPlatformMode = canSwitchScope && activeScope === 'platform'

  const allItems = sortManagerSettingsNavigationItems(snapshot.settingsNavigationItems ?? [])
  const { ordered } = projectAppRailItems(allItems, preferences)
  const orderedIds = ordered.map(item => item.id)
  const foldedSet = new Set(preferences.appRailFolded)
  const railCustomized = preferences.appRailOrder.length > 0 || preferences.appRailFolded.length > 0
  const railLocked = layeredMeta.locked.appRailOrder || layeredMeta.locked.appRailFolded

  const copy = zh
    ? {
      railTitle: '应用导航栏',
      railDesc: '调整应用导航栏入口的显示顺序，或将低频入口收起到「更多」菜单中。',
      resetDefault: '恢复默认',
      resetPlatformDefault: '恢复平台默认',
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
      navPositionLabel: '导航栏位置',
      navPositionDesc: '选择应用导航栏放在界面左侧、顶部或底部；也可在导航栏空白处右键快速切换。',
      navPositionLeft: '左侧',
      navPositionTop: '顶部',
      navPositionBottom: '底部',
      landingLabel: '默认进入页面',
      landingDesc: '直接访问 Web Manager 根路径时优先打开的目标。',
      landingLast: '上次访问的页面',
      landingSettings: '设置',
      sidebarLabel: '桌面端默认收起设置侧边栏',
      sidebarDesc: '在宽屏模式下进入设置页时，默认收起中间导航列以留出更大内容区域。',
      badgePersonal: '个人覆盖',
      badgeLocked: '平台已锁定',
      badgeTeam: '团队策略',
      lockLabel: '锁定',
      lockedLabel: '已锁定',
      lockHint: '锁定后成员将无法个人覆盖此项',
      unlockHint: '点击解除平台锁定',
    }
    : {
      railTitle: 'Application Rail',
      railDesc: 'Reorder entries in the application navigation bar or fold less-used apps into the More menu.',
      resetDefault: 'Reset to default',
      resetPlatformDefault: 'Reset to platform default',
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
      navPositionLabel: 'Navigation bar position',
      navPositionDesc:
        'Place the application navigation bar on the left, at the top, or at the bottom; you can also right-click its blank area to switch.',
      navPositionLeft: 'Left',
      navPositionTop: 'Top',
      navPositionBottom: 'Bottom',
      landingLabel: 'Default landing view',
      landingDesc: 'Where to land when opening Web Manager without a specific URL.',
      landingLast: 'Last visited page',
      landingSettings: 'Settings',
      sidebarLabel: 'Collapse Settings sidebar by default',
      sidebarDesc: 'Start with the middle Settings column collapsed on desktop viewports.',
      badgePersonal: 'Personal',
      badgeLocked: 'Locked by platform',
      badgeTeam: 'Team',
      lockLabel: 'Lock',
      lockedLabel: 'Locked',
      lockHint: 'Lock to prevent personal overrides',
      unlockHint: 'Click to unlock at platform layer',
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
        disabled: isPlatformMode ? platformBusy : layeredMeta.locked.theme,
        icon: 'host:palette',
        group,
        options: [
          { value: 'system', label: copy.themeSystem, icon: 'host:monitor' },
          { value: 'light', label: copy.themeLight, icon: 'host:sun' },
          { value: 'dark', label: copy.themeDark, icon: 'host:moon' },
        ],
      },
      {
        key: 'appRailPosition',
        type: 'radio',
        label: copy.navPositionLabel,
        description: copy.navPositionDesc,
        defaultValue: 'left',
        disabled: isPlatformMode ? platformBusy : layeredMeta.locked.appRailPosition,
        icon: 'host:layout',
        group,
        options: [
          { value: 'left', label: copy.navPositionLeft, icon: 'host:panel-left' },
          { value: 'top', label: copy.navPositionTop, icon: 'host:panel-top' },
          { value: 'bottom', label: copy.navPositionBottom, icon: 'host:panel-bottom' },
        ],
      },
      {
        key: 'defaultLanding',
        type: 'select',
        label: copy.landingLabel,
        description: copy.landingDesc,
        defaultValue: 'last-visited',
        disabled: isPlatformMode ? platformBusy : layeredMeta.locked.defaultLanding,
        icon: 'host:routes',
        group,
        options: landingOptions,
      },
      {
        key: 'compactSidebarDefault',
        type: 'boolean',
        label: copy.sidebarLabel,
        description: copy.sidebarDesc,
        defaultValue: false,
        disabled: isPlatformMode ? platformBusy : layeredMeta.locked.compactSidebarDefault,
        icon: 'host:sidebar-collapse',
        group,
      },
    ]
  }, [
    copy.appearanceDesc,
    copy.appearanceTitle,
    copy.landingDesc,
    copy.landingLabel,
    copy.navPositionDesc,
    copy.navPositionLabel,
    copy.navPositionLeft,
    copy.navPositionTop,
    copy.navPositionBottom,
    copy.sidebarDesc,
    copy.sidebarLabel,
    copy.themeDark,
    copy.themeDesc,
    copy.themeLabel,
    copy.themeLight,
    copy.themeSystem,
    isPlatformMode,
    landingOptions,
    layeredMeta.locked.appRailPosition,
    layeredMeta.locked.compactSidebarDefault,
    layeredMeta.locked.defaultLanding,
    layeredMeta.locked.theme,
    platformBusy,
  ])

  const activeSource = isPlatformMode ? layeredMeta.platformValues : preferences
  const formValue = useMemo<Readonly<Record<string, unknown>>>(() => ({
    theme: activeSource.theme,
    appRailPosition: activeSource.appRailPosition,
    defaultLanding: activeSource.defaultLanding,
    compactSidebarDefault: activeSource.compactSidebarDefault,
  }), [
    activeSource.appRailPosition,
    activeSource.compactSidebarDefault,
    activeSource.defaultLanding,
    activeSource.theme,
  ])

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

  const togglePlatformLock = async (key: ManagerUiPreferenceKey) => {
    setPlatformBusy(true)
    try {
      const nextLocked = new Set(layeredMeta.lockedKeys)
      if (nextLocked.has(key)) nextLocked.delete(key)
      else nextLocked.add(key)
      await updatePlatformPreferences({ lockedKeys: [...nextLocked] })
    } finally {
      setPlatformBusy(false)
    }
  }

  const commitPlatformValues = async (
    patch: Partial<{
      readonly theme: ManagerThemePreference
      readonly appRailPosition: ManagerNavRailPosition
      readonly defaultLanding: string
      readonly compactSidebarDefault: boolean
    }>,
  ) => {
    setPlatformBusy(true)
    try {
      const ok = await updatePlatformPreferences({ values: patch })
      if (ok && patch.theme !== undefined && (layeredMeta.provenance.theme !== 'user' || layeredMeta.locked.theme)) {
        applyManagerThemePreference(containerRef.current?.ownerDocument ?? document, patch.theme)
      }
    } finally {
      setPlatformBusy(false)
    }
  }

  const fieldBadges = useMemo(() => {
    if (!layeredMeta.synced || isPlatformMode) return undefined
    const badges: Record<string, readonly SchemaFormFieldBadgeV1[]> = {}
    for (const key of APPEARANCE_KEYS) {
      if (layeredMeta.locked[key]) {
        badges[key] = [{ label: copy.badgeLocked, tone: 'warning' }]
      } else if (layeredMeta.provenance[key] === 'user') {
        badges[key] = [{ label: copy.badgePersonal, tone: 'accent' }]
      } else if (layeredMeta.provenance[key] === 'team') {
        badges[key] = [{ label: copy.badgeTeam, tone: 'neutral' }]
      }
    }
    return Object.keys(badges).length > 0 ? badges : undefined
  }, [copy.badgeLocked, copy.badgePersonal, copy.badgeTeam, isPlatformMode, layeredMeta])

  const fieldLabelActions = useMemo(() => {
    if (!layeredMeta.synced || isPlatformMode) return undefined
    const actions: Record<string, import('react').ReactNode> = {}
    for (const key of APPEARANCE_KEYS) {
      if (!layeredMeta.locked[key] && layeredMeta.provenance[key] === 'user') {
        actions[key] = (
          <IconButton
            tag="button"
            size="small"
            icon="reset-configuration"
            label={copy.resetPlatformDefault}
            data-layered-reset-key={key}
            onClick={() => void resetPreferenceKey(key)}
          />
        )
      }
    }
    return Object.keys(actions).length > 0 ? actions : undefined
  }, [copy.resetPlatformDefault, isPlatformMode, layeredMeta, resetPreferenceKey])

  const fieldControlTrailers = useMemo(() => {
    if (!isPlatformMode) return undefined
    const trailers: Record<string, import('react').ReactNode> = {}
    for (const key of APPEARANCE_KEYS) {
      const isLocked = layeredMeta.locked[key]
      trailers[key] = (
        <span
          className="cxap-lock-trailer"
          data-layered-lock-toggle={key}
          data-locked={isLocked ? 'true' : 'false'}
          title={isLocked ? copy.unlockHint : copy.lockHint}
        >
          <span>{isLocked ? copy.lockedLabel : copy.lockLabel}</span>
          <Switch
            size="small"
            disabled={platformBusy}
            value={isLocked}
            onChange={() => void togglePlatformLock(key)}
          />
        </span>
      )
    }
    return trailers
  }, [copy.lockHint, copy.lockLabel, copy.lockedLabel, copy.unlockHint, isPlatformMode, layeredMeta, platformBusy])

  const renderGroupHeaderActions = useMemo(
    () =>
      canSwitchScope
        ? {
          appearance: (
            <LayeredScopeSwitch
              value={activeScope}
              onChange={setActiveScope}
              locale={locale}
              canManagePlatform={canSwitchScope}
              disabled={platformBusy}
              dataAttrPrefix="appearance"
            />
          ),
        }
        : undefined,
    [activeScope, canSwitchScope, locale, platformBusy],
  )

  return (
    <div
      ref={containerRef}
      className="cxh-tdesign-root cxap-page cxr-settings-column cxr-settings-column--form"
      data-settings-layout="form"
      data-manager-appearance-page="true"
      data-appearance-active-scope={isPlatformMode ? 'platform' : 'user'}
    >
      <SchemaForm
        identity="manager-appearance"
        fields={fields}
        value={formValue}
        locale={locale}
        hideFooter
        {...(renderGroupHeaderActions === undefined ? {} : { renderGroupHeaderActions })}
        {...(fieldBadges === undefined ? {} : { fieldBadges })}
        {...(fieldLabelActions === undefined ? {} : { fieldLabelActions })}
        {...(fieldControlTrailers === undefined ? {} : { fieldControlTrailers })}
        onChange={({ value }) => {
          const nextTheme = isThemePreference(value.theme) ? value.theme : activeSource.theme
          const nextPosition = isNavRailPosition(value.appRailPosition)
            ? value.appRailPosition
            : activeSource.appRailPosition
          const nextLanding = typeof value.defaultLanding === 'string' && value.defaultLanding !== ''
            ? value.defaultLanding
            : activeSource.defaultLanding
          const nextCompact = typeof value.compactSidebarDefault === 'boolean'
            ? value.compactSidebarDefault
            : activeSource.compactSidebarDefault
          if (isPlatformMode) {
            const patch: {
              theme?: ManagerThemePreference
              appRailPosition?: ManagerNavRailPosition
              defaultLanding?: string
              compactSidebarDefault?: boolean
            } = {}
            if (nextTheme !== layeredMeta.platformValues.theme) patch.theme = nextTheme
            if (nextPosition !== layeredMeta.platformValues.appRailPosition) patch.appRailPosition = nextPosition
            if (nextLanding !== layeredMeta.platformValues.defaultLanding) patch.defaultLanding = nextLanding
            if (nextCompact !== layeredMeta.platformValues.compactSidebarDefault) {
              patch.compactSidebarDefault = nextCompact
            }
            if (Object.keys(patch).length > 0) void commitPlatformValues(patch)
            return
          }
          updatePreferences({
            theme: nextTheme,
            appRailPosition: nextPosition,
            defaultLanding: nextLanding,
            compactSidebarDefault: nextCompact,
          })
          if (!layeredMeta.locked.theme && nextTheme !== preferences.theme) {
            applyManagerThemePreference(containerRef.current?.ownerDocument ?? document, nextTheme)
          }
        }}
      />

      <AppearanceBrandingSection
        locale={locale}
        view={view}
        activeScope={isPlatformMode ? 'platform' : 'user'}
        hasPageScopeSwitch={canSwitchScope}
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
            disabled={!railCustomized || railLocked}
            data-rail-reset="true"
            onClick={resetAppRail}
          >
            {layeredMeta.provenance.appRailOrder === 'user' || layeredMeta.provenance.appRailFolded === 'user'
              ? copy.resetPlatformDefault
              : copy.resetDefault}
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
                      <RowActions reveal="always" label={zh ? '排序操作' : 'Reorder actions'}>
                        <RowActionButton
                          icon="marketplace-source-move-up"
                          label={copy.moveUp(item.title)}
                          disabled={index === 0 || railLocked}
                          data-rail-move-up={item.id}
                          onClick={() => commitOrder(moveAppRailId(orderedIds, item.id, 'up'))}
                        />
                        <RowActionButton
                          icon="marketplace-source-move-down"
                          label={copy.moveDown(item.title)}
                          disabled={index === ordered.length - 1 || railLocked}
                          data-rail-move-down={item.id}
                          onClick={() => commitOrder(moveAppRailId(orderedIds, item.id, 'down'))}
                        />
                      </RowActions>
                      <label className="cxap-pin-toggle">
                        <span className="cxap-pin-toggle-label">{copy.pinLabel}</span>
                        <Switch
                          size="small"
                          disabled={railLocked}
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
