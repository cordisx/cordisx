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
  AnimatedBrandMark: () => <span />,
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

describe('Configurable outer app navigation rail placement (left | top | bottom)', () => {
  it('defaults to left, switches left -> top -> bottom -> left, and persists across remount in ManagerApp', async () => {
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
      expect(menu?.querySelector('[data-nav-position-option="bottom"]')?.getAttribute('aria-checked')).toBe('false')
      expect(menu?.querySelector('[data-host-icon="host:panel-left"]')).not.toBeNull()
      expect(menu?.querySelector('[data-host-icon="host:panel-top"]')).not.toBeNull()
      expect(menu?.querySelector('[data-host-icon="host:panel-bottom"]')).not.toBeNull()

      await act(async () => {
        menu?.querySelector<HTMLButtonElement>('[data-nav-position-option="top"]')?.click()
      })

      expect(fixture.document.body.querySelector('[data-nav-position-context-menu="true"]')).toBeNull()
      expect(dialog.dataset.navPosition).toBe('top')
      expect(rail.dataset.navPosition).toBe('top')
      expect(rail.dataset.railOrientation).toBe('horizontal')
      expect(readManagerUiPreferences(fixture.dom.window.localStorage).appRailPosition).toBe('top')

      // Switch from top -> bottom via right-click context menu
      await act(async () => {
        ctxEvent = dispatchContextMenu(rail, 320, 24)
      })
      expect(ctxEvent.defaultPrevented).toBe(true)
      const topMenu = fixture.document.body.querySelector<HTMLElement>('[data-nav-position-context-menu="true"]')
      expect(topMenu?.querySelector('[data-nav-position-option="top"]')?.getAttribute('aria-checked')).toBe('true')
      await act(async () => {
        topMenu?.querySelector<HTMLButtonElement>('[data-nav-position-option="bottom"]')?.click()
      })

      expect(dialog.dataset.navPosition).toBe('bottom')
      expect(rail.dataset.navPosition).toBe('bottom')
      expect(rail.dataset.railOrientation).toBe('horizontal')
      expect(readManagerUiPreferences(fixture.dom.window.localStorage).appRailPosition).toBe('bottom')

      // Remount fresh ManagerApp instance with same localStorage -> stays in 'bottom' mode
      const savedRaw = fixture.dom.window.localStorage.getItem(MANAGER_UI_PREFERENCES_KEY)
      expect(savedRaw).toContain('"appRailPosition":"bottom"')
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
      expect(remountedDialog.dataset.navPosition).toBe('bottom')
      expect(remountedRail.dataset.navPosition).toBe('bottom')
      expect(remountedRail.dataset.railOrientation).toBe('horizontal')

      // Right-click blank area of bottom bar -> menu clamps upward and switches back to left
      await act(async () => {
        ctxEvent = dispatchContextMenu(remountedRail, 320, 744)
      })
      expect(ctxEvent.defaultPrevented).toBe(true)
      const bottomMenu = fixture.document.body.querySelector<HTMLElement>('[data-nav-position-context-menu="true"]')
      expect(bottomMenu).not.toBeNull()
      expect(bottomMenu?.dataset.popoverPlacement).toBe('top')
      expect(bottomMenu?.querySelector('[data-nav-position-option="bottom"]')?.getAttribute('aria-checked')).toBe(
        'true',
      )
      expect(Number.parseInt(bottomMenu?.style.top ?? '9999', 10)).toBeLessThanOrEqual(768 - 148 - 8)

      await act(async () => {
        bottomMenu?.querySelector<HTMLButtonElement>('[data-nav-position-option="left"]')?.click()
      })
      expect(remountedDialog.dataset.navPosition).toBe('left')
      expect(remountedRail.dataset.navPosition).toBe('left')
      expect(remountedRail.dataset.railOrientation).toBe('vertical')
      expect(readManagerUiPreferences(fixture.dom.window.localStorage).appRailPosition).toBe('left')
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

      // ArrowDown moves focus cleanly across all 3 radio items (left -> top -> bottom -> left)
      const leftOption = menu!.querySelector<HTMLButtonElement>('[data-nav-position-option="left"]')!
      const topOption = menu!.querySelector<HTMLButtonElement>('[data-nav-position-option="top"]')!
      const bottomOption = menu!.querySelector<HTMLButtonElement>('[data-nav-position-option="bottom"]')!
      expect(fixture.document.activeElement).toBe(leftOption)
      await act(async () => {
        leftOption.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(fixture.document.activeElement).toBe(topOption)
      await act(async () => {
        topOption.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(fixture.document.activeElement).toBe(bottomOption)
      await act(async () => {
        bottomOption.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      expect(fixture.document.activeElement).toBe(leftOption)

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
      expect(field.querySelector('[data-host-icon="host:panel-bottom"]')).not.toBeNull()
      expect(rail.dataset.navPosition).toBe('left')

      // Toggle via Settings UI -> rail immediately switches to top, then bottom
      await fixture.click('[data-config-path="appRailPosition"] [data-choice-value="top"]')
      expect(rail.dataset.navPosition).toBe('top')
      expect(rail.dataset.railOrientation).toBe('horizontal')
      expect(readManagerUiPreferences(fixture.dom.window.localStorage).appRailPosition).toBe('top')

      await fixture.click('[data-config-path="appRailPosition"] [data-choice-value="bottom"]')
      expect(rail.dataset.navPosition).toBe('bottom')
      expect(rail.dataset.railOrientation).toBe('horizontal')
      expect(readManagerUiPreferences(fixture.dom.window.localStorage).appRailPosition).toBe('bottom')

      // Horizontal arrow-key navigation works in bottom bar mode
      const brandBtn = rail.querySelector<HTMLButtonElement>('[data-tab="about"]')!
      const appBtn = rail.querySelector<HTMLButtonElement>('[data-application-id="conversations:web-chat"]')!
      brandBtn.focus()
      await act(async () => {
        brandBtn.dispatchEvent(new fixture.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      })
      expect(fixture.document.activeElement).toBe(appBtn)

      // Toggle back via right-click context menu -> Settings UI reflects 'left' immediately
      await act(async () => {
        dispatchContextMenu(rail, 360, 744)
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

  it('opens AppRailOverflowPopover, AccountMenuPopover, and context menu upward in bottom mode so nothing clips the bottom edge', async () => {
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
      appRailPosition: 'bottom',
      appRailOrder: [],
      appRailFolded: ['beta:app'],
      defaultLanding: 'last-visited',
      compactSidebarDefault: false,
    }, fixture.dom.window.localStorage)

    try {
      await fixture.render(<StandaloneNavigation snapshot={state} router={router} />)

      const rail = fixture.element('nav[aria-label="应用"]')
      expect(rail.dataset.navPosition).toBe('bottom')
      expect(rail.dataset.railOrientation).toBe('horizontal')

      const overflowTrigger = fixture.element<HTMLButtonElement>('[data-application-overflow-trigger="true"]')
      vi.spyOn(overflowTrigger, 'getBoundingClientRect').mockReturnValue({
        x: 120,
        y: 726,
        top: 726,
        left: 120,
        right: 156,
        bottom: 762,
        width: 36,
        height: 36,
        toJSON: () => ({}),
      })
      await fixture.click('[data-application-overflow-trigger="true"]')

      const overflowPopover = fixture.document.body.querySelector<HTMLElement>(
        '[data-application-overflow-popover="true"]',
      )!
      expect(overflowPopover).not.toBeNull()
      expect(overflowPopover.dataset.popoverPlacement).toBe('top')
      expect(Number.parseInt(overflowPopover.style.bottom, 10)).toBeGreaterThanOrEqual(48)
      expect(overflowPopover.style.top).toBe('')

      const accountTrigger = fixture.element<HTMLButtonElement>('[data-standalone-account-trigger="true"]')
      vi.spyOn(accountTrigger, 'getBoundingClientRect').mockReturnValue({
        x: 920,
        y: 726,
        top: 726,
        left: 920,
        right: 956,
        bottom: 762,
        width: 36,
        height: 36,
        toJSON: () => ({}),
      })
      await fixture.click('[data-standalone-account-trigger="true"]')

      await vi.waitFor(() => {
        const accountPopover = fixture.document.body.querySelector<HTMLElement>('[data-account-menu-popover="true"]')
        expect(accountPopover).not.toBeNull()
        expect(accountPopover?.dataset.popoverPlacement).toBe('top')
        expect(Number.parseInt(accountPopover?.style.bottom ?? '0', 10)).toBeGreaterThanOrEqual(48)
        expect(accountPopover?.style.top).toBe('')
      })

      // Right-clicking near bottom edge clamps context menu cleanly upward
      await act(async () => {
        dispatchContextMenu(rail, 480, 744)
      })
      const ctxMenu = fixture.document.body.querySelector<HTMLElement>('[data-nav-position-context-menu="true"]')
      expect(ctxMenu).not.toBeNull()
      expect(ctxMenu?.dataset.popoverPlacement).toBe('top')
      const ctxTop = Number.parseInt(ctxMenu?.style.top ?? '9999', 10)
      expect(ctxTop).toBeGreaterThanOrEqual(8)
      expect(ctxTop).toBeLessThanOrEqual(768 - 148 - 8)
    } finally {
      await fixture.dispose()
    }
  })

  it('enforces layered schema validation, Host --cx-* CSS tokens, and dark/light icons', async () => {
    const spec = HOST_UI_CONFIG_NAMESPACE.keys.appRailPosition!
    expect(spec.defaultValue).toBe('left')
    expect(spec.validate('left')).toBe(true)
    expect(spec.validate('top')).toBe(true)
    expect(spec.validate('bottom')).toBe(true)
    expect(spec.validate('right')).toBe(false)
    expect(spec.validate(123)).toBe(false)

    const css = await readFile(
      new URL('../packages/cli/src/renderer/manager/manager-nav-rail-position.css', import.meta.url),
      'utf8',
    )
    expect(css).toContain('@media (min-width: 761px)')
    expect(css).toContain('[data-nav-position="top"]')
    expect(css).toContain('[data-nav-position="bottom"]')
    expect(css).toContain('grid-template-rows: minmax(0, 1fr) auto;')
    expect(css).toContain('border-top: 1px solid var(--cx-border);')
    expect(css).toContain('--cx-rail-action-size: var(--cx-header-control-size, 32px);')
    expect(css).toContain('padding: 0 var(--cx-column-inset, 12px);')
    expect(css).toContain('var(--cx-border)')
    expect(css).toContain('var(--cx-surface)')
    expect(css).toContain('var(--cx-surface-raised)')
    expect(css).toContain('var(--cx-text)')
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u)
    expect(css).not.toMatch(/\brgba?\(/u)
    expect(css).not.toContain('!important')

    const fixture = reactManagerFixture()
    try {
      for (const token of ['host:layout', 'host:panel-left', 'host:panel-top', 'host:panel-bottom'] as const) {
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
