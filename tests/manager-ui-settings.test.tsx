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
      appRailOrder: ['beta:app', 'alpha:app'],
      appRailFolded: ['alpha:app'],
      defaultLanding: 'beta:app',
      compactSidebarDefault: true,
    }, storage)

    expect(readManagerUiPreferences(storage)).toEqual({
      theme: 'dark',
      appRailOrder: ['beta:app', 'alpha:app'],
      appRailFolded: ['alpha:app'],
      defaultLanding: 'beta:app',
      compactSidebarDefault: true,
    })

    store.set(MANAGER_UI_PREFERENCES_KEY, '{corrupt json')
    expect(readManagerUiPreferences(storage)).toEqual(DEFAULT_MANAGER_UI_PREFERENCES)
  })

  it('round-trips /manager/appearance through browser route address helpers', () => {
    const snapshot = managerSnapshot()
    expect(managerAddress({ kind: 'appearance' }, snapshot)).toBe('/manager/appearance')
    expect(readManagerAddress('/manager/appearance')).toEqual({ kind: 'appearance' })
  })
})

describe('Plugin-extensible Settings registration contract', () => {
  it('validates placement and settingsGroup in surface validation and shell projection', () => {
    expect(() =>
      validateItem('manager.settings.navigation-items', {
        route: { id: 'conv-ui-settings' },
        placement: 'settings',
        settingsGroup: { key: 'conv.settings.group', fallback: '对话设置' },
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
      settingsGroup: '对话设置',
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
    expect(parsed?.settingsGroup).toBe('对话设置')
  })

  it('renders settings-placed plugin items inside Settings nav (not App Rail) and keeps Settings sidebar open', async () => {
    const fixture = reactManagerFixture()
    const {
      StandaloneNavigation,
      isStandaloneApplicationRoute,
      standaloneRailOnly,
    } = await import('../packages/cli/src/renderer/manager/components/StandaloneNavigation.js')

    const appEntry = appItem('conversations:web-chat', '对话')
    const pluginSettingsEntry = appItem('conversations:ui-settings', '对话界面', {
      placement: 'settings' as const,
      settingsGroup: '对话设置',
    })
    const defaultGroupSettingsEntry = appItem('demo:prefs', '演示偏好', {
      placement: 'settings' as const,
    })

    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: [appEntry, pluginSettingsEntry, defaultGroupSettingsEntry],
    })
    const pluginSettingsRoute = {
      kind: 'manager-content' as const,
      id: pluginSettingsEntry.id,
      reference: pluginSettingsEntry.route,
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
      const convSettingsBtn = settingsNav.querySelector<HTMLButtonElement>(
        '[data-settings-plugin-item="conversations:ui-settings"]',
      )
      const defaultGroupBtn = settingsNav.querySelector<HTMLButtonElement>(
        '[data-settings-plugin-item="demo:prefs"]',
      )
      expect(convSettingsBtn).not.toBeNull()
      expect(convSettingsBtn?.getAttribute('aria-current')).toBe('page')
      expect(settingsNav.querySelector('[role="group"][aria-label="对话设置"]')).not.toBeNull()
      expect(settingsNav.querySelector('[role="group"][aria-label="插件设置"]')).not.toBeNull()
      expect(defaultGroupBtn).not.toBeNull()

      await fixture.click('[data-settings-plugin-item="demo:prefs"]')
      expect(router.navigate).toHaveBeenCalledWith({
        kind: 'manager-content',
        id: defaultGroupSettingsEntry.id,
        reference: defaultGroupSettingsEntry.route,
      })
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
