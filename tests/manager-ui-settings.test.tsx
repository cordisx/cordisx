import React, { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { managerModel, managerRouter, managerSnapshot, reactManagerFixture } from './helpers/react-manager.js'
import {
  applyManagerThemePreference,
  DEFAULT_MANAGER_UI_PREFERENCES,
  MANAGER_UI_PREFERENCES_KEY,
  moveAppRailId,
  projectAppRailItems,
  readManagerUiPreferences,
  reorderAppRailIds,
  writeManagerUiPreferences,
} from '../packages/cli/src/renderer/manager/model/ui-preferences.js'
import { managerAddress, readManagerAddress } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { parseShellNavigationItem } from '../packages/cli/src/independent-manager/shell-projection-contract.js'
import { validateItem } from '../packages/cli/src/renderer/surface-validation.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span data-mock-brand="true" />,
  createBrandMarkElement: (doc: Document) => doc.createElement('span'),
}))

function appItem(id: string, title: string, overrides: Record<string, unknown> = {}) {
  const owner = id.split(':')[0] ?? 'demo'
  return {
    id,
    owner,
    group: 'after-settings' as const,
    navigationGroup: 'collaboration' as const,
    order: 10,
    disabled: false,
    title,
    description: '',
    pageTitle: title,
    pageDescription: '',
    icon: 'host:chat' as const,
    route: { id: id.split(':')[1] ?? 'main' },
    ...overrides,
  }
}

describe('Manager UI preferences store and App Rail projection', () => {
  it('orders, folds, appends newly installed apps, and excludes settings-placed items', () => {
    const items = [
      appItem('alpha:app', 'Alpha'),
      appItem('beta:app', 'Beta'),
      appItem('gamma:app', 'Gamma'),
      appItem('alpha:settings', 'Alpha Settings', { placement: 'settings' as const }),
    ]
    const projected = projectAppRailItems(items, {
      appRailOrder: ['gamma:app', 'alpha:app'],
      appRailFolded: ['beta:app'],
    })
    expect(projected.ordered.map(item => item.id)).toEqual(['gamma:app', 'alpha:app', 'beta:app'])
    expect(projected.pinned.map(item => item.id)).toEqual(['gamma:app', 'alpha:app'])
    expect(projected.folded.map(item => item.id)).toEqual(['beta:app'])
  })

  it('reorders and moves IDs safely within bounds', () => {
    expect(reorderAppRailIds(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b'])
    expect(reorderAppRailIds(['a', 'b', 'c'], 'a', 'a')).toEqual(['a', 'b', 'c'])
    expect(moveAppRailId(['a', 'b', 'c'], 'b', 'up')).toEqual(['b', 'a', 'c'])
    expect(moveAppRailId(['a', 'b', 'c'], 'a', 'up')).toEqual(['a', 'b', 'c'])
    expect(moveAppRailId(['a', 'b', 'c'], 'b', 'down')).toEqual(['a', 'c', 'b'])
    expect(moveAppRailId(['a', 'b', 'c'], 'c', 'down')).toEqual(['a', 'b', 'c'])
  })

  it('persists and sanitizes preferences safely across reloads', () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
    } as unknown as Storage

    writeManagerUiPreferences({
      theme: 'dark',
      appRailPosition: 'top',
      appRailOrder: ['beta:app', 'alpha:app'],
      appRailFolded: ['alpha:app'],
      defaultLanding: 'beta:app',
      compactSidebarDefault: true,
    }, storage)

    expect(readManagerUiPreferences(storage)).toEqual({
      theme: 'dark',
      appRailPosition: 'top',
      appRailOrder: ['beta:app', 'alpha:app'],
      appRailFolded: ['alpha:app'],
      defaultLanding: 'beta:app',
      compactSidebarDefault: true,
    })

    writeManagerUiPreferences({
      theme: 'light',
      appRailPosition: 'bottom',
      appRailOrder: [],
      appRailFolded: [],
      defaultLanding: 'settings',
      compactSidebarDefault: false,
    }, storage)

    expect(readManagerUiPreferences(storage).appRailPosition).toBe('bottom')

    store.set(MANAGER_UI_PREFERENCES_KEY, JSON.stringify({ appRailPosition: 'right' }))
    expect(readManagerUiPreferences(storage).appRailPosition).toBe('left')

    store.set(MANAGER_UI_PREFERENCES_KEY, '{corrupt json')
    expect(readManagerUiPreferences(storage)).toEqual(DEFAULT_MANAGER_UI_PREFERENCES)
  })

  it('round-trips /manager/appearance, sessions, accounts, and general routes through browser route address helpers', () => {
    const snapshot = managerSnapshot()
    expect(managerAddress({ kind: 'appearance' }, snapshot)).toBe('/manager/appearance')
    expect(readManagerAddress('/manager/appearance')).toEqual({ kind: 'appearance' })
    expect(managerAddress({ kind: 'chat-execution' }, snapshot)).toBe('/manager/chat-execution')
    expect(readManagerAddress('/manager/chat-execution')).toEqual({ kind: 'chat-execution' })
    expect(managerAddress({ kind: 'share-links' }, snapshot)).toBe('/manager/share-links')
    expect(readManagerAddress('/manager/share-links')).toEqual({ kind: 'share-links' })
    expect(managerAddress({ kind: 'accounts' }, snapshot)).toBe('/manager/accounts')
    expect(readManagerAddress('/manager/accounts')).toEqual({ kind: 'accounts' })
    expect(managerAddress({ kind: 'auth-providers' }, snapshot)).toBe('/manager/auth-providers')
    expect(readManagerAddress('/manager/auth-providers')).toEqual({ kind: 'auth-providers' })
    expect(managerAddress({ kind: 'web-access' }, snapshot)).toBe('/manager/web-access')
    expect(readManagerAddress('/manager/web-access')).toEqual({ kind: 'web-access' })
    expect(readManagerAddress('/manager/access-sharing')).toEqual({ kind: 'web-access' })
    expect(readManagerAddress('/manager/notifications')).toEqual({ kind: 'notification-rules' })
  })
})

describe('Plugin-extensible Settings registration contract', () => {
  it('validates placement and settingsGroup (canonical ID or localized text) in surface validation and shell projection', () => {
    expect(() =>
      validateItem('manager.settings.navigation-items', {
        route: { id: 'conv-ui-settings' },
        placement: 'settings',
        settingsGroup: 'interface',
      })
    ).not.toThrow()

    expect(() =>
      validateItem('manager.settings.navigation-items', {
        route: { id: 'conv-ui-settings' },
        placement: 'settings',
        settingsGroup: { key: 'conv.settings.group', fallback: '界面' },
      })
    ).not.toThrow()

    expect(() =>
      validateItem('manager.settings.navigation-items', {
        route: { id: 'conv-ui-settings' },
        placement: 'invalid-place',
      })
    ).toThrow(/placement/)

    const parsed = parseShellNavigationItem({
      id: 'conversations:ui-settings',
      owner: 'conversations',
      group: 'after-settings',
      navigationGroup: 'collaboration',
      placement: 'settings',
      settingsGroup: 'interface',
      order: 10,
      disabled: false,
      title: '对话界面',
      description: '',
      pageTitle: '对话界面',
      pageDescription: '',
      icon: 'host:chat',
      route: { id: 'ui-settings' },
    }, false)

    expect(parsed?.placement).toBe('settings')
    expect(parsed?.settingsGroup).toBe('interface')
  })

  it('merges plugin items into built-in Settings groups and shows Plugin Settings only for uncategorized items', async () => {
    const fixture = reactManagerFixture()
    const {
      StandaloneNavigation,
      isStandaloneApplicationRoute,
      standaloneRailOnly,
    } = await import('../packages/cli/src/renderer/manager/components/StandaloneNavigation.js')
    const { resolveBuiltinSettingsGroupId } = await import(
      '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
    )
    const { managerHeaderBackRoute } = await import(
      '../packages/cli/src/renderer/manager/model/header-navigation.js'
    )

    expect(resolveBuiltinSettingsGroupId('interface')).toBe('interface')
    expect(resolveBuiltinSettingsGroupId('appearance')).toBe('interface')
    expect(resolveBuiltinSettingsGroupId('界面')).toBe('interface')
    expect(resolveBuiltinSettingsGroupId('models')).toBe('models')
    expect(resolveBuiltinSettingsGroupId('sessions')).toBe('sessions')
    expect(resolveBuiltinSettingsGroupId('conversations')).toBe('sessions')
    expect(resolveBuiltinSettingsGroupId('会话')).toBe('sessions')
    expect(resolveBuiltinSettingsGroupId('accounts')).toBe('accounts')
    expect(resolveBuiltinSettingsGroupId('connections')).toBe('connections')
    expect(resolveBuiltinSettingsGroupId('connection')).toBe('connections')
    expect(resolveBuiltinSettingsGroupId('连接')).toBe('connections')
    expect(resolveBuiltinSettingsGroupId('devices')).toBe('connections')
    expect(resolveBuiltinSettingsGroupId('mesh')).toBe('connections')
    expect(resolveBuiltinSettingsGroupId('plugins')).toBe('plugins')
    expect(resolveBuiltinSettingsGroupId('general')).toBe('general')
    expect(resolveBuiltinSettingsGroupId('notifications')).toBe('general')
    expect(resolveBuiltinSettingsGroupId('management')).toBe('general')
    expect(resolveBuiltinSettingsGroupId(undefined)).toBe('plugin-settings')
    expect(resolveBuiltinSettingsGroupId('custom-third-party')).toBe('plugin-settings')

    expect(managerHeaderBackRoute({ kind: 'chat-execution' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'share-links' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'accounts' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'auth-providers' })).toBeUndefined()
    expect(managerHeaderBackRoute({ kind: 'web-access' })).toBeUndefined()

    const appEntry = appItem('conversations:web-chat', '对话')
    const convInterfaceEntry = appItem('conversations:ui-settings', '对话界面', {
      placement: 'settings' as const,
      settingsGroup: 'interface',
    })
    const deviceClusterEntry = appItem('mesh:nodes', '节点集群', {
      placement: 'settings' as const,
      settingsGroup: 'connections',
    })
    const legacyNotificationsEntry = appItem('alerts:prefs', '告警偏好', {
      placement: 'settings' as const,
      settingsGroup: 'notifications',
    })
    const defaultGroupSettingsEntry = appItem('demo:prefs', '演示偏好', {
      placement: 'settings' as const,
    })

    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: [
        appEntry,
        convInterfaceEntry,
        deviceClusterEntry,
        legacyNotificationsEntry,
        defaultGroupSettingsEntry,
      ],
    })
    const pluginSettingsRoute = {
      kind: 'manager-content' as const,
      id: convInterfaceEntry.id,
      reference: convInterfaceEntry.route,
    }

    expect(isStandaloneApplicationRoute(state, pluginSettingsRoute)).toBe(false)
    expect(standaloneRailOnly(state, pluginSettingsRoute)).toBe(false)

    const router = managerRouter(pluginSettingsRoute)
    try {
      await fixture.render(<StandaloneNavigation snapshot={state} router={router} />)

      const appRail = fixture.element('nav[aria-label="应用"]')
      expect(appRail.querySelector('[data-application-id="conversations:web-chat"]')).not.toBeNull()
      expect(appRail.querySelector('[data-application-id="conversations:ui-settings"]')).toBeNull()
      expect(appRail.querySelector('[data-application-id="demo:prefs"]')).toBeNull()

      const settingsNav = fixture.element('nav[aria-label="设置"]')
      const groupIds = [...settingsNav.querySelectorAll<HTMLElement>('[data-settings-group]')].map(
        el => el.dataset.settingsGroup,
      )
      expect(groupIds).toEqual([
        'interface',
        'models',
        'sessions',
        'accounts',
        'connections',
        'plugins',
        'general',
        'plugin-settings',
      ])
      const connectionsGroup = settingsNav.querySelector('[data-settings-group="connections"]')!
      expect(connectionsGroup.querySelector('[data-settings-navigation-item="mesh:nodes"]')).not.toBeNull()

      // 对话界面 joined built-in 「界面」 right below 界面与导航
      const interfaceGroup = settingsNav.querySelector('[data-settings-group="interface"]')!
      expect(interfaceGroup.querySelector('[data-tab="appearance"]')).not.toBeNull()
      const convSettingsBtn = interfaceGroup.querySelector<HTMLButtonElement>(
        '[data-settings-plugin-item="conversations:ui-settings"]',
      )
      expect(convSettingsBtn).not.toBeNull()
      expect(convSettingsBtn?.getAttribute('aria-current')).toBe('page')

      // Legacy 'notifications' alias joined built-in 「通用」
      const generalGroup = settingsNav.querySelector('[data-settings-group="general"]')!
      expect(generalGroup.querySelector('[data-settings-plugin-item="alerts:prefs"]')).not.toBeNull()

      // 「会话」 has 执行与审批 + 记录与录屏 + 链接管理
      const sessionsTabs = [...settingsNav.querySelectorAll('[data-settings-group="sessions"] [data-tab]')].map(
        el => el.getAttribute('data-tab'),
      )
      expect(sessionsTabs).toEqual(['chat-execution', 'pane-observability', 'share-links'])

      // 「账号」 has 账号管理 + 角色组 + 登录方式 + API 密钥
      const accountsTabs = [...settingsNav.querySelectorAll('[data-settings-group="accounts"] [data-tab]')].map(
        el => el.getAttribute('data-tab'),
      )
      expect(accountsTabs).toEqual(['accounts', 'roles', 'auth-providers', 'api-keys'])

      // 「插件」 has 已安装 + 商店
      const pluginsTabs = [...settingsNav.querySelectorAll('[data-settings-group="plugins"] [data-tab]')].map(
        el => el.getAttribute('data-tab'),
      )
      expect(pluginsTabs).toEqual(['plugins', 'marketplace'])

      // 「通用」 has 对外访问 + 通知规则 + 扩展点 + 路由
      const generalTabs = [...settingsNav.querySelectorAll('[data-settings-group="general"] [data-tab]')].map(
        el => el.getAttribute('data-tab'),
      )
      expect(generalTabs).toEqual(['web-access', 'notification-rules', 'extension-points', 'routes'])

      // Uncategorized third-party entry falls back to 「插件设置」
      const fallbackGroup = settingsNav.querySelector('[data-settings-group="plugin-settings"]')!
      expect(fallbackGroup.querySelector('[data-settings-plugin-item="demo:prefs"]')).not.toBeNull()

      await fixture.click('[data-settings-plugin-item="demo:prefs"]')
      expect(router.navigate).toHaveBeenCalledWith({
        kind: 'manager-content',
        id: defaultGroupSettingsEntry.id,
        reference: defaultGroupSettingsEntry.route,
      })

      // Without uncategorized items, 「插件设置」 group is omitted completely
      const cleanState = managerSnapshot({
        localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
        settingsNavigationItems: [appEntry, convInterfaceEntry],
      })
      await fixture.render(<StandaloneNavigation snapshot={cleanState} router={router} />)
      expect(fixture.document.querySelector('[data-settings-group="plugin-settings"]')).toBeNull()
    } finally {
      await fixture.dispose()
    }
  })
})

describe('AppearancePage, App Rail reordering/folding, overflow popover, and guest mode', () => {
  it('live-updates App Rail order, folds into More popover with active indicator, switches theme, and resets', async () => {
    const fixture = reactManagerFixture()
    const { StandaloneNavigation } = await import(
      '../packages/cli/src/renderer/manager/components/StandaloneNavigation.js'
    )
    const { AppearancePage } = await import('../packages/cli/src/renderer/manager/pages/AppearancePage.js')

    const items = [
      appItem('alpha:app', 'Alpha App', { order: 1 }),
      appItem('beta:app', 'Beta App', { order: 2 }),
      appItem('gamma:app', 'Gamma App', { order: 3 }),
    ]
    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: items,
    })
    const router = managerRouter({ kind: 'appearance' })

    try {
      await fixture.render(
        <>
          <StandaloneNavigation snapshot={state} router={router} />
          <AppearancePage snapshot={state} />
        </>,
      )

      const appRailIds = () =>
        [...fixture.element('nav[aria-label="应用"]').querySelectorAll<HTMLElement>('[data-application-id]')].map(
          el => el.dataset.applicationId,
        )

      expect(appRailIds()).toEqual(['alpha:app', 'beta:app', 'gamma:app'])
      expect(fixture.document.querySelector('[data-application-overflow-trigger="true"]')).toBeNull()

      // Move Beta App up -> should immediately become first in App Rail
      await fixture.click('[data-rail-move-up="beta:app"]')
      expect(appRailIds()).toEqual(['beta:app', 'alpha:app', 'gamma:app'])

      // Fold Gamma App into "更多"
      const gammaToggle = fixture.element('[data-rail-config-item="gamma:app"] .t-switch')
      await act(async () => {
        gammaToggle.click()
      })
      expect(appRailIds()).toEqual(['beta:app', 'alpha:app'])
      const overflowTrigger = fixture.element('[data-application-overflow-trigger="true"]')
      expect(overflowTrigger).not.toBeNull()

      // Open overflow popover and click Gamma App
      await fixture.click('[data-application-overflow-trigger="true"]')
      const popover = fixture.document.body.querySelector('[data-application-overflow-popover="true"]')
      expect(popover).not.toBeNull()
      const foldedGamma = popover?.querySelector<HTMLButtonElement>('[data-application-id="gamma:app"]')
      expect(foldedGamma).not.toBeNull()
      await act(async () => {
        foldedGamma?.click()
      })
      expect(router.navigate).toHaveBeenCalledWith({
        kind: 'manager-content',
        id: 'gamma:app',
        reference: { id: 'app' },
      })

      // Re-render with Gamma App active -> "更多" trigger shows active indicator
      const activeRouter = managerRouter({
        kind: 'manager-content',
        id: 'gamma:app',
        reference: { id: 'app' },
      })
      await fixture.render(
        <>
          <StandaloneNavigation snapshot={state} router={activeRouter} />
          <AppearancePage snapshot={state} />
        </>,
      )
      const activeTrigger = fixture.element('[data-application-overflow-trigger="true"]')
      expect(activeTrigger.getAttribute('aria-current')).toBe('page')
      expect(activeTrigger.dataset.containsActive).toBe('true')

      // Theme switching via unified SchemaForm updates documentElement data-theme
      expect(fixture.document.querySelector('[data-schema-form="manager-appearance"] .cxf-form-grid')).not.toBeNull()
      await fixture.click('[data-config-path="theme"] [data-choice-value="dark"]')
      expect(fixture.document.documentElement.getAttribute('data-theme')).toBe('dark')
      await fixture.click('[data-config-path="theme"] [data-choice-value="light"]')
      expect(fixture.document.documentElement.getAttribute('data-theme')).toBe('light')
      await fixture.click('[data-config-path="theme"] [data-choice-value="system"]')
      expect(fixture.document.documentElement.getAttribute('data-theme')).toBeNull()

      // Reset to default restores order and unfolds all items
      await fixture.click('[data-rail-reset="true"]')
      expect(appRailIds()).toEqual(['alpha:app', 'beta:app', 'gamma:app'])
      expect(fixture.document.querySelector('[data-application-overflow-trigger="true"]')).toBeNull()

      // Verify applyManagerThemePreference directly as well
      applyManagerThemePreference(fixture.document, 'dark')
      expect(fixture.document.documentElement.getAttribute('data-theme')).toBe('dark')
    } finally {
      await fixture.dispose()
    }
  })

  it('keeps guest read-only mode free of App Rail and Settings chrome (no #825 regression)', async () => {
    const fixture = reactManagerFixture()
    const { ManagerApp } = await import('../packages/cli/src/renderer/manager/ManagerApp.js')
    const triggerSeat = fixture.document.createElement('div')
    fixture.document.body.append(triggerSeat)
    ;(fixture.dom.window as unknown as { __cordisxSessionPrincipalV1?: unknown }).__cordisxSessionPrincipalV1 = {
      mode: 'guest-readonly',
      accountId: 'guest',
      displayName: 'Guest',
      role: 'guest',
      scope: { providerId: 'codex', remoteSessionId: 'sess-1' },
    }
    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: [
        appItem('conversations:web-chat', '对话'),
        appItem('conversations:ui-settings', '对话界面', { placement: 'settings' as const }),
      ],
    })
    const model = managerModel(state)
    const marketplace = {
      snapshot: () => ({ sources: [], plugins: [], loading: false }),
      subscribe: () => () => {},
      refresh: async () => {},
    } as unknown as Parameters<typeof ManagerApp>[0]['marketplace']

    try {
      await fixture.render(
        <ManagerApp
          model={model}
          marketplace={marketplace}
          triggerSeat={triggerSeat}
          presentationMode="standalone"
        />,
      )
      expect(fixture.document.querySelector('nav[aria-label="应用"]')).toBeNull()
      expect(fixture.document.querySelector('nav[aria-label="设置"]')).toBeNull()
    } finally {
      await fixture.dispose()
    }
  })
})
