import React, { act } from 'react'
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { HOST_UI_CONFIG_NAMESPACE } from '../packages/cli/src/config/layered-config.js'
import { renderHostSurfaceIconSvg } from '../packages/cli/src/renderer/icons.js'
import {
  MANAGER_UI_PREFERENCES_KEY,
  readManagerUiPreferences,
  resetManagerUiLayeredSyncCache,
  writeManagerUiPreferences,
} from '../packages/cli/src/renderer/manager/model/ui-preferences.js'
import { managerModel, managerRouter, managerSnapshot, reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  BrandMark: () => <span data-mock-brand="true" />,
  createBrandMarkElement: (doc: Document) => doc.createElement('span'),
}))

function appItem(id: string, title: string, order = 10) {
  const owner = id.split(':')[0] ?? 'demo'
  return {
    id,
    owner,
    group: 'after-settings' as const,
    navigationGroup: 'collaboration' as const,
    order,
    disabled: false,
    title,
    description: '',
    pageTitle: title,
    pageDescription: '',
    icon: 'host:chat' as const,
    route: { id: id.split(':')[1] ?? 'main' },
  }
}

function dispatchContextMenu(target: Element, x = 240, y = 24): MouseEvent {
  const view = target.ownerDocument.defaultView!
  const event = new view.MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: 2,
  })
  target.dispatchEvent(event)
  return event
}

describe('Configurable outer app navigation rail placement (left | top)', () => {
  it('defaults to left, switches to top, and persists across remount in ManagerApp', async () => {
    resetManagerUiLayeredSyncCache()
    const fixture = reactManagerFixture()
    const { ManagerApp } = await import('../packages/cli/src/renderer/manager/ManagerApp.js')
    const triggerSeat = fixture.document.createElement('div')
    fixture.document.body.append(triggerSeat)
    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: [
        appItem('conversations:web-chat', '对话', 1),
        appItem('channel:inbox', '渠道', 2),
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

      const dialog = fixture.element('.cxr-dialog')
      const rail = fixture.element('nav[aria-label="应用"]')
      expect(dialog.dataset.navPosition).toBe('left')
      expect(rail.dataset.navPosition).toBe('left')
      expect(rail.dataset.railOrientation).toBe('vertical')

      // Right-click blank area inside nav -> switch to top
      let ctxEvent!: MouseEvent
      await act(async () => {
        ctxEvent = dispatchContextMenu(rail, 32, 320)
      })
      expect(ctxEvent.defaultPrevented).toBe(true)

      const menu = fixture.document.body.querySelector<HTMLElement>('[data-nav-position-context-menu="true"]')
      expect(menu).not.toBeNull()
      expect(menu?.textContent).toContain('导航栏位置')
      expect(menu?.querySelector('[data-nav-position-option="left"]')?.getAttribute('aria-checked')).toBe('true')
      expect(menu?.querySelector('[data-nav-position-option="top"]')?.getAttribute('aria-checked')).toBe('false')

      await act(async () => {
        menu?.querySelector<HTMLButtonElement>('[data-nav-position-option="top"]')?.click()
      })

      expect(fixture.document.body.querySelector('[data-nav-position-context-menu="true"]')).toBeNull()
      expect(dialog.dataset.navPosition).toBe('top')
      expect(rail.dataset.navPosition).toBe('top')
      expect(rail.dataset.railOrientation).toBe('horizontal')
      expect(readManagerUiPreferences(fixture.dom.window.localStorage).appRailPosition).toBe('top')

      // Remount fresh ManagerApp instance with same localStorage -> stays in 'top' mode
      const savedRaw = fixture.dom.window.localStorage.getItem(MANAGER_UI_PREFERENCES_KEY)
      expect(savedRaw).toContain('"appRailPosition":"top"')
      await fixture.render(<div />)
      await fixture.render(
        <ManagerApp
          model={model}
          marketplace={marketplace}
          triggerSeat={triggerSeat}
          presentationMode="standalone"
        />,
      )

      const remountedDialog = fixture.element('.cxr-dialog')
      const remountedRail = fixture.element('nav[aria-label="应用"]')
      expect(remountedDialog.dataset.navPosition).toBe('top')
      expect(remountedRail.dataset.navPosition).toBe('top')
      expect(remountedRail.dataset.railOrientation).toBe('horizontal')
    } finally {
      await fixture.dispose()
    }
  })

  it('opens context menu only on blank rail area and never hijacks interactive links or buttons', async () => {
    resetManagerUiLayeredSyncCache()
    const fixture = reactManagerFixture()
    const { StandaloneNavigation } = await import(
      '../packages/cli/src/renderer/manager/components/StandaloneNavigation.js'
    )
    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: [appItem('conversations:web-chat', '对话', 1)],
    })
    const router = managerRouter({ kind: 'appearance' })

    try {
      await fixture.render(<StandaloneNavigation snapshot={state} router={router} />)
      const rail = fixture.element('nav[aria-label="应用"]')
      const appButton = rail.querySelector<HTMLButtonElement>('[data-application-id="conversations:web-chat"]')!
      const settingsButton = rail.querySelector<HTMLButtonElement>('[data-standalone-settings-trigger="true"]')!

      // Interactive <button> must NOT open context menu or preventDefault
      let buttonEvent!: MouseEvent
      await act(async () => {
        buttonEvent = dispatchContextMenu(appButton, 20, 80)
      })
      expect(buttonEvent.defaultPrevented).toBe(false)
      expect(fixture.document.body.querySelector('[data-nav-position-context-menu="true"]')).toBeNull()

      let settingsEvent!: MouseEvent
      await act(async () => {
        settingsEvent = dispatchContextMenu(settingsButton, 20, 500)
      })
      expect(settingsEvent.defaultPrevented).toBe(false)
      expect(fixture.document.body.querySelector('[data-nav-position-context-menu="true"]')).toBeNull()

      // Interactive <a href> inside rail must NOT be hijacked either
      const injectedLink = fixture.document.createElement('a')
      injectedLink.href = 'https://cordisx.dev'
      injectedLink.textContent = 'Docs'
      rail.append(injectedLink)
      let linkEvent!: MouseEvent
      await act(async () => {
        linkEvent = dispatchContextMenu(injectedLink, 20, 140)
      })
      expect(linkEvent.defaultPrevented).toBe(false)
      expect(fixture.document.body.querySelector('[data-nav-position-context-menu="true"]')).toBeNull()
      injectedLink.remove()

      // Blank space inside .cxr-application-list opens context menu and supports Escape dismissal
      const list = rail.querySelector<HTMLElement>('.cxr-application-list')!
      let blankEvent!: MouseEvent
      await act(async () => {
        blankEvent = dispatchContextMenu(list, 28, 260)
      })
      expect(blankEvent.defaultPrevented).toBe(true)
      const menu = fixture.document.body.querySelector<HTMLElement>('[data-nav-position-context-menu="true"]')
      expect(menu).not.toBeNull()

      // ArrowDown moves focus cleanly across radio items
      const topOption = menu!.querySelector<HTMLButtonElement>('[data-nav-position-option="top"]')!
      const leftOption = menu!.querySelector<HTMLButtonElement>('[data-nav-position-option="left"]')!
      expect(fixture.document.activeElement).toBe(leftOption)
      await act(async () => {
        leftOption.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(fixture.document.activeElement).toBe(topOption)

      // Escape dismisses the context menu
      await act(async () => {
        fixture.document.dispatchEvent(
          new fixture.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        )
      })
      expect(fixture.document.body.querySelector('[data-nav-position-context-menu="true"]')).toBeNull()

      // Pane surface (Codex Desktop native sidebar) does not switch or open context menu
      await fixture.render(<StandaloneNavigation surface="pane" snapshot={state} router={router} />)
      const paneRail = fixture.element('nav[aria-label="应用"]')
      expect(paneRail.dataset.navPosition).toBe('left')
      let paneEvent!: MouseEvent
      await act(async () => {
        paneEvent = dispatchContextMenu(paneRail, 20, 200)
      })
      expect(paneEvent.defaultPrevented).toBe(false)
      expect(fixture.document.body.querySelector('[data-nav-position-context-menu="true"]')).toBeNull()
    } finally {
      await fixture.dispose()
    }
  })

  it('keeps AppearancePage setting and right-click context menu 100% synchronized', async () => {
    resetManagerUiLayeredSyncCache()
    const fixture = reactManagerFixture()
    const { StandaloneNavigation } = await import(
      '../packages/cli/src/renderer/manager/components/StandaloneNavigation.js'
    )
    const { AppearancePage } = await import('../packages/cli/src/renderer/manager/pages/AppearancePage.js')
    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: [appItem('conversations:web-chat', '对话', 1)],
    })
    const router = managerRouter({ kind: 'appearance' })

    try {
      await fixture.render(
        <>
          <StandaloneNavigation snapshot={state} router={router} />
          <AppearancePage snapshot={state} />
        </>,
      )

      const rail = fixture.element('nav[aria-label="应用"]')
      const field = fixture.element('[data-config-path="appRailPosition"]')
      expect(field.querySelector('[data-host-icon="host:panel-left"]')).not.toBeNull()
      expect(field.querySelector('[data-host-icon="host:panel-top"]')).not.toBeNull()
      expect(rail.dataset.navPosition).toBe('left')

      // Toggle via Settings UI -> rail immediately switches to top
      await fixture.click('[data-config-path="appRailPosition"] [data-choice-value="top"]')
      expect(rail.dataset.navPosition).toBe('top')
      expect(rail.dataset.railOrientation).toBe('horizontal')
      expect(readManagerUiPreferences(fixture.dom.window.localStorage).appRailPosition).toBe('top')

      // Toggle back via right-click context menu -> Settings UI reflects 'left' immediately
      await act(async () => {
        dispatchContextMenu(rail, 360, 22)
      })
      const leftItem = fixture.document.body.querySelector<HTMLButtonElement>(
        '[data-nav-position-context-menu="true"] [data-nav-position-option="left"]',
      )!
      await act(async () => {
        leftItem.click()
      })
      expect(rail.dataset.navPosition).toBe('left')
      expect(rail.dataset.railOrientation).toBe('vertical')
      expect(
        fixture.element('[data-config-path="appRailPosition"] [data-choice-value="left"] input').hasAttribute('checked')
          || (fixture.element(
            '[data-config-path="appRailPosition"] [data-choice-value="left"] input',
          ) as HTMLInputElement)
            .checked,
      ).toBe(true)
    } finally {
      await fixture.dispose()
    }
  })

  it('opens AppRailOverflowPopover and AccountMenuPopover downward in top mode so nothing clips the top edge', async () => {
    resetManagerUiLayeredSyncCache()
    const fixture = reactManagerFixture()
    const { StandaloneNavigation } = await import(
      '../packages/cli/src/renderer/manager/components/StandaloneNavigation.js'
    )
    const state = managerSnapshot({
      localization: { locale: 'zh-CN' } as ReturnType<typeof managerSnapshot>['localization'],
      settingsNavigationItems: [
        appItem('alpha:app', 'Alpha', 1),
        appItem('beta:app', 'Beta', 2),
      ],
    })
    const router = managerRouter({ kind: 'appearance' })

    writeManagerUiPreferences({
      theme: 'system',
      appRailPosition: 'top',
      appRailOrder: [],
      appRailFolded: ['beta:app'],
      defaultLanding: 'last-visited',
      compactSidebarDefault: false,
    }, fixture.dom.window.localStorage)

    try {
      await fixture.render(<StandaloneNavigation snapshot={state} router={router} />)

      const overflowTrigger = fixture.element<HTMLButtonElement>('[data-application-overflow-trigger="true"]')
      vi.spyOn(overflowTrigger, 'getBoundingClientRect').mockReturnValue({
        x: 120,
        y: 6,
        top: 6,
        left: 120,
        right: 156,
        bottom: 42,
        width: 36,
        height: 36,
        toJSON: () => ({}),
      })
      await fixture.click('[data-application-overflow-trigger="true"]')

      const overflowPopover = fixture.document.body.querySelector<HTMLElement>(
        '[data-application-overflow-popover="true"]',
      )!
      expect(overflowPopover).not.toBeNull()
      expect(overflowPopover.dataset.popoverPlacement).toBe('bottom')
      expect(Number.parseInt(overflowPopover.style.top, 10)).toBeGreaterThanOrEqual(48)

      const accountTrigger = fixture.element<HTMLButtonElement>('[data-standalone-account-trigger="true"]')
      vi.spyOn(accountTrigger, 'getBoundingClientRect').mockReturnValue({
        x: 920,
        y: 6,
        top: 6,
        left: 920,
        right: 956,
        bottom: 42,
        width: 36,
        height: 36,
        toJSON: () => ({}),
      })
      await fixture.click('[data-standalone-account-trigger="true"]')

      await vi.waitFor(() => {
        const accountPopover = fixture.document.body.querySelector<HTMLElement>('[data-account-menu-popover="true"]')
        expect(accountPopover).not.toBeNull()
        expect(accountPopover?.dataset.popoverPlacement).toBe('bottom')
        expect(Number.parseInt(accountPopover?.style.top ?? '0', 10)).toBeGreaterThanOrEqual(48)
      })
    } finally {
      await fixture.dispose()
    }
  })

  it('enforces layered schema validation, Host --cx-* CSS tokens, and dark/light icons', async () => {
    const spec = HOST_UI_CONFIG_NAMESPACE.keys.appRailPosition!
    expect(spec.defaultValue).toBe('left')
    expect(spec.validate('left')).toBe(true)
    expect(spec.validate('top')).toBe(true)
    expect(spec.validate('bottom')).toBe(false)
    expect(spec.validate(123)).toBe(false)

    const css = await readFile(
      new URL('../packages/cli/src/renderer/manager/manager-nav-rail-position.css', import.meta.url),
      'utf8',
    )
    expect(css).toContain('@media (min-width: 761px)')
    expect(css).toContain('[data-nav-position="top"]')
    expect(css).toContain('var(--cx-border)')
    expect(css).toContain('var(--cx-surface)')
    expect(css).toContain('var(--cx-surface-raised)')
    expect(css).toContain('var(--cx-text)')
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u)
    expect(css).not.toMatch(/\brgba?\(/u)
    expect(css).not.toContain('!important')

    const fixture = reactManagerFixture()
    try {
      for (const token of ['host:layout', 'host:panel-left', 'host:panel-top'] as const) {
        for (const theme of ['dark', 'light'] as const) {
          const rendered = renderHostSurfaceIconSvg(fixture.document, token, { theme })
          expect(rendered.resolution.fallback, `${token}:${theme}`).toBe('none')
          expect(rendered.svg.querySelector('path'), `${token}:${theme}`).not.toBeNull()
        }
      }
    } finally {
      await fixture.dispose()
    }
  })
})
