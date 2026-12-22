import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ManagerSettingsNavigationItemSnapshot, ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import {
  standaloneApplication,
  StandaloneNavigation,
  standaloneNavigationSection,
  standaloneRailOnly,
} from '../packages/cli/src/renderer/manager/components/StandaloneNavigation.js'
import { ManagerFrame } from '../packages/cli/src/renderer/manager/components/ManagerFrame.js'
import { ManagerHeader } from '../packages/cli/src/renderer/manager/components/ManagerHeader.js'
import { StandaloneSettingsNavigation } from '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
import type { ManagerModel } from '../packages/cli/src/renderer/manager.js'
import type { ManagerRoute, ManagerRouter } from '../packages/cli/src/renderer/manager/model/routes.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({ BrandMark: () => <span /> }))
vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({
  HostIcon: ({ token, surfaceToken }: { readonly token: string; readonly surfaceToken?: string }) => (
    <span data-host-icon-key={token} {...(surfaceToken ? { 'data-host-icon': surfaceToken } : {})} />
  ),
}))
vi.mock('../packages/cli/src/renderer/host-ui/HostBrandIcon.js', () => ({ HostBrandIcon: () => <span /> }))

const globals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}
afterEach(() => Object.assign(globalThis, globals))

const item = (id: string, owner: string): ManagerSettingsNavigationItemSnapshot => ({
  id,
  owner,
  group: 'after-settings',
  navigationGroup: 'collaboration',
  order: 10,
  disabled: false,
  title: id,
  description: '',
  pageTitle: id,
  pageDescription: '',
  icon: 'host:chat',
  route: { id: 'page' },
})
const one = item('first:page', 'first')
const two = {
  ...item('second:page', 'second'),
  permissionReview: { capability: 'ui.extension-points.render' as const, fingerprint: 'review-2' },
}
const snapshot = {
  localization: { locale: 'zh-CN' },
  settingsNavigationItems: [one, two],
} as unknown as ManagerSnapshot

it('consolidates bottom rail utilities into one Settings entry while preserving all four destinations and top apps', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const navigate = vi.fn()
  const router: ManagerRouter = {
    route: { kind: 'primary', page: 'plugins' },
    navigate,
    replace: vi.fn(),
    openDetail: vi.fn(),
    back: vi.fn(),
  }
  const filters = { officialOnly: false, certifiedOnly: false }
  const onFiltersChange = vi.fn()
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () =>
      root.render(
        <StandaloneNavigation
          snapshot={snapshot}
          router={router}
          filters={filters}
          onFiltersChange={onFiltersChange}
        />,
      )
    )
    await vi.waitFor(() =>
      expect(dom.window.document.querySelector('[data-application-id="first:page"]')).not.toBeNull()
    )

    // Bottom rail utility area has Quota, Account Avatar, and Settings triggers.
    const utilityButtons = [...dom.window.document.querySelectorAll<HTMLButtonElement>(
      '.cxr-application-utilities button',
    )]
    expect(utilityButtons).toHaveLength(3)
    expect(utilityButtons[0]!.getAttribute('data-standalone-quota-trigger')).toBe('true')
    expect(utilityButtons[1]!.getAttribute('data-standalone-account-trigger')).toBe('true')
    const settingsBtn = utilityButtons[2]!
    expect(settingsBtn.getAttribute('data-standalone-settings-trigger')).toBe('true')
    expect(settingsBtn.getAttribute('aria-label')).toBe('设置')
    expect(settingsBtn.getAttribute('aria-current')).toBe('page')
    expect(settingsBtn.querySelector('[data-host-icon-key="settings"]')).not.toBeNull()

    // Unified Settings nav merges Installed Plugins + Plugin Store into one single Plugins entry,
    // keeps Model Services as a single entry, and excludes app/about leakage.
    const settingsPanel = dom.window.document.querySelector('.cxr-standalone-settings')!
    expect(settingsPanel).not.toBeNull()
    expect(settingsPanel.querySelector('.cxr-nav-title')?.textContent).toBe('设置')
    expect(settingsPanel.textContent).toContain('模型服务')
    expect(settingsPanel.textContent).not.toContain('全部模型服务')
    expect(settingsPanel.textContent).not.toContain('执行配置与审批')
    expect(settingsPanel.textContent).toContain('插件')
    expect(settingsPanel.textContent).not.toContain('插件管理')
    expect(settingsPanel.textContent).not.toContain('插件商店')
    expect(settingsPanel.textContent).not.toContain('全部插件')
    expect(settingsPanel.textContent).not.toContain('商店来源')
    expect(settingsPanel.textContent).toContain('通知规则')
    expect(settingsPanel.textContent).toContain('通用')
    expect(settingsPanel.textContent).toContain('账号管理')
    expect(settingsPanel.textContent).toContain('登录方式')
    expect(settingsPanel.textContent).toContain('执行与审批')
    expect(settingsPanel.textContent).toContain('链接管理')
    expect(settingsPanel.textContent).toContain('对外访问')
    expect(settingsPanel.textContent).toContain('已安装')
    expect(settingsPanel.textContent).toContain('商店')
    expect(settingsPanel.textContent).not.toContain('first:page')
    expect(settingsPanel.textContent).not.toContain('关于 CordisX')

    const pluginGroup = settingsPanel.querySelector('[role="group"][aria-label="插件"]')!
    expect(pluginGroup).not.toBeNull()
    expect(
      [...pluginGroup.querySelectorAll<HTMLButtonElement>('.cxr-nav-destination')].map(b => b.getAttribute('data-tab')),
    ).toEqual(['plugins', 'marketplace'])

    const navTabs = [...settingsPanel.querySelectorAll<HTMLButtonElement>('.cxr-nav-destination')]
    expect(navTabs.map(b => b.getAttribute('data-tab')).filter(Boolean)).toEqual([
      'appearance',
      'model-services',
      'model-usage',
      'chat-execution',
      'pane-observability',
      'share-links',
      'accounts',
      'roles',
      'auth-providers',
      'api-keys',
      'mesh',
      'mesh-topology',
      'plugins',
      'marketplace',
      'web-access',
      'notification-rules',
      'extension-points',
      'routes',
    ])
    const pluginsTab = settingsPanel.querySelector<HTMLButtonElement>('[data-tab="plugins"]')!
    expect(pluginsTab.getAttribute('aria-current')).toBe('page')

    // Keyboard roving inside unified Settings navigation.
    navTabs[0]?.focus()
    navTabs[0]?.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    )
    expect(dom.window.document.activeElement).toBe(navTabs[1])

    // Compact mobile drawer toggles on Settings click and closes cleanly on Escape returning focus.
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('false')
    await act(async () => settingsBtn.click())
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('true')
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('false')
    expect(dom.window.document.activeElement).toBe(settingsBtn)

    // Clicking destinations inside Settings routes directly to the original Host routes.
    await act(async () => settingsPanel.querySelector<HTMLButtonElement>('[data-tab="model-services"]')!.click())
    expect(navigate).toHaveBeenLastCalledWith({ kind: 'primary', page: 'model-services' })
    await act(async () => settingsPanel.querySelector<HTMLButtonElement>('[data-tab="plugins"]')!.click())
    expect(navigate).toHaveBeenLastCalledWith({ kind: 'primary', page: 'plugins' })
    await act(async () => settingsPanel.querySelector<HTMLButtonElement>('[data-tab="notification-rules"]')!.click())
    expect(navigate).toHaveBeenLastCalledWith({ kind: 'notification-rules' })

    // Top contributed application rail entries remain intact and keyboard-navigable (including ArrowLeft/ArrowRight on narrow bottom bar).
    const rail = dom.window.document.querySelector<HTMLElement>('nav[aria-label="应用"]')!
    expect(rail.getAttribute('data-rail-orientation')).toBe('horizontal')
    const first = dom.window.document.querySelector<HTMLButtonElement>('[data-application-id="first:page"]')!
    const second = dom.window.document.querySelector<HTMLButtonElement>('[data-application-id="second:page"]')!
    expect(second.getAttribute('aria-label')).toContain('权限')
    first.focus()
    first.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(dom.window.document.activeElement).toBe(second)
    second.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
    )
    expect(dom.window.document.activeElement).toBe(first)
    first.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    )
    expect(dom.window.document.activeElement).toBe(second)
    await act(async () => second.click())
    expect(navigate).toHaveBeenCalledWith({
      kind: 'permission',
      pluginId: 'second',
      capability: 'ui.extension-points.render',
      fingerprint: 'review-2',
    })
    await act(async () => first.click())
    expect(navigate).toHaveBeenCalledWith({ kind: 'manager-content', id: one.id, reference: one.route })

    // On an application page, Settings panel hides and Settings rail button returns to the last settings route.
    const appRouter = { ...router, route: { kind: 'manager-content', id: one.id, reference: one.route } as const }
    await act(async () =>
      root.render(
        <StandaloneNavigation
          snapshot={snapshot}
          router={appRouter}
          filters={filters}
          onFiltersChange={onFiltersChange}
        />,
      )
    )
    await vi.waitFor(() => expect(dom.window.document.querySelector('.cxr-standalone-settings')).toBeNull())
    expect(dom.window.document.querySelector('[data-application-id="first:page"]')?.getAttribute('aria-current'))
      .toBe('page')
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[aria-label="设置"]')!.click())
    expect(navigate).toHaveBeenLastCalledWith({ kind: 'primary', page: 'plugins' })

    // On notification-rules, Settings stays active and keeps its unified middle nav accessible.
    const notificationsRouter = { ...router, route: { kind: 'notification-rules' } as const }
    await act(async () =>
      root.render(
        <StandaloneNavigation
          snapshot={snapshot}
          router={notificationsRouter}
          filters={filters}
          onFiltersChange={onFiltersChange}
        />,
      )
    )
    expect(dom.window.document.querySelector('.cxr-standalone-settings')).not.toBeNull()
    expect(standaloneRailOnly(snapshot, notificationsRouter.route)).toBe(false)
    expect(dom.window.document.querySelector('[aria-label="设置"]')?.getAttribute('aria-current')).toBe('page')
    expect(dom.window.document.querySelector('[data-tab="notification-rules"]')?.getAttribute('aria-current'))
      .toBe('page')

    // Marketplace routes keep the dedicated Store Settings entry active, and Desktop pane mode expands the app rail on app pages.
    const storeRouter = { ...router, route: { kind: 'primary', page: 'marketplace' } as const }
    await act(async () =>
      root.render(
        <StandaloneNavigation
          surface="pane"
          snapshot={snapshot}
          router={storeRouter}
          filters={filters}
          onFiltersChange={onFiltersChange}
        />,
      )
    )
    expect(dom.window.document.querySelector('[data-tab="marketplace"]')?.getAttribute('aria-current')).toBe('page')
    expect(dom.window.document.querySelector('[data-tab="plugins"]')?.getAttribute('aria-current')).toBeNull()
    expect(dom.window.document.querySelector('.cxr-standalone-navigation')?.getAttribute('data-rail-expanded'))
      .toBeNull()

    const paneAppRouter = { ...router, route: { kind: 'manager-content', id: one.id, reference: one.route } as const }
    await act(async () =>
      root.render(
        <StandaloneNavigation
          surface="pane"
          snapshot={snapshot}
          router={paneAppRouter}
          filters={filters}
          onFiltersChange={onFiltersChange}
        />,
      )
    )
    expect(dom.window.document.querySelector('.cxr-standalone-navigation')?.getAttribute('data-rail-expanded'))
      .toBe('true')
    expect(dom.window.document.querySelector('[data-application-id="first:page"] .cxr-application-label')?.textContent)
      .toBe('first:page')

    // About remains rail-only.
    const aboutRouter = { ...router, route: { kind: 'primary', page: 'about' } as const }
    await act(async () =>
      root.render(
        <StandaloneNavigation
          snapshot={snapshot}
          router={aboutRouter}
          filters={filters}
          onFiltersChange={onFiltersChange}
        />,
      )
    )
    expect(dom.window.document.querySelector('.cxr-standalone-settings')).toBeNull()
    expect(dom.window.document.querySelector('[aria-label="关于 CordisX"]')?.getAttribute('aria-current')).toBe('page')
    expect(standaloneRailOnly(snapshot, aboutRouter.route)).toBe(true)
    expect(standaloneRailOnly(snapshot, { kind: 'about-acknowledgements' })).toBe(true)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('keeps a contributed application associated with its Host permission review', () => {
  const review = { ...one, permissionReview: { capability: 'ui.extension-points.render' as const, fingerprint: 'r1' } }
  const withReview = { ...snapshot, settingsNavigationItems: [review] }
  expect(standaloneApplication(withReview, {
    kind: 'permission',
    pluginId: one.owner,
    capability: 'ui.extension-points.render',
    fingerprint: 'r1',
  })).toBe(review)
  expect(standaloneApplication(withReview, { kind: 'primary', page: 'plugins' })).toBeUndefined()
})

it('classifies all consolidated Settings destinations under settings and excludes rail-only pages', () => {
  expect(standaloneNavigationSection(snapshot, { kind: 'primary', page: 'model-services' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'chat-execution' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'model-connection-create' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'primary', page: 'marketplace' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'marketplace-sources' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'notification-rules' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'primary', page: 'plugins' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'plugin', pluginId: 'demo', page: 'readme' })).toBe('settings')
  expect(standaloneNavigationSection(snapshot, { kind: 'primary', page: 'about' })).toBeUndefined()
  expect(standaloneNavigationSection(snapshot, { kind: 'about-acknowledgements' })).toBeUndefined()
  expect(standaloneNavigationSection(snapshot, { kind: 'manager-content', id: one.id, reference: one.route }))
    .toBeUndefined()
})

it('supports unified middle-column collapse and expand across Settings without leaking to About or narrow viewports', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  let compact = false
  const listeners = new Set<() => void>()
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({
      get matches() {
        return compact
      },
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const model = { managerContentPresentation: () => undefined } as unknown as Pick<
    ManagerModel,
    'managerContentPresentation'
  >

  function Harness({ initialRoute }: { readonly initialRoute: ManagerRoute }) {
    const [route, setRoute] = React.useState<ManagerRoute>(initialRoute)
    const [isCompact, setIsCompact] = React.useState(compact)
    const [collapsedSections, setCollapsedSections] = React.useState({ settings: false })
    const [mobileNavOpen, setMobileNavOpen] = React.useState(false)
    const mobileNavTriggerRef = React.useRef<HTMLButtonElement | null>(null)
    React.useEffect(() => {
      const listener = () => setIsCompact(compact)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }, [])
    const section = standaloneNavigationSection(snapshot, route)
    const collapsed = section !== undefined && !isCompact && collapsedSections[section]
    const mobileNavAvailable = section !== undefined && isCompact
    const effectiveMobileNavOpen = mobileNavAvailable && mobileNavOpen
    React.useEffect(() => {
      if (!mobileNavAvailable && mobileNavOpen) setMobileNavOpen(false)
    }, [mobileNavAvailable, mobileNavOpen])
    const router = {
      route,
      navigate: setRoute,
      replace: setRoute,
      openDetail: (_root: ManagerRoute, detail: ManagerRoute) => setRoute(detail),
      back: () => setRoute({ kind: 'primary', page: 'model-services' }),
      capture: () => [route],
      restore: (history: readonly ManagerRoute[]) => setRoute(history.at(-1) ?? { kind: 'primary', page: 'plugins' }),
    }
    const collapse = section === undefined
      ? undefined
      : () => {
        setCollapsedSections(current => ({ ...current, [section]: true }))
        queueMicrotask(() => {
          dom.window.document.querySelector<HTMLElement>('.cxr-main > .cxr-header .cxr-column-expand')?.focus()
        })
      }
    const expand = section === undefined
      ? undefined
      : () => {
        setCollapsedSections(current => ({ ...current, [section]: false }))
        queueMicrotask(() => {
          dom.window.document.querySelector<HTMLElement>(
            '.cxr-standalone-settings .cxr-header .cxr-column-collapse',
          )?.focus()
        })
      }
    return (
      <ManagerFrame
        standaloneMode
        standaloneApplication={standaloneRailOnly(snapshot, route)}
        standaloneNavigationCollapsed={collapsed}
        mobileNavOpen={effectiveMobileNavOpen}
        onCloseMobileNav={() => setMobileNavOpen(false)}
        workspaceMode={false}
        open
        surface="modal"
        locale={snapshot.localization.locale}
        sidebar={
          <StandaloneNavigation
            snapshot={snapshot}
            router={router}
            navigationCollapsed={collapsed}
            {...(collapse === undefined ? {} : { onCollapseNavigation: collapse })}
            {...(expand === undefined ? {} : { onExpandNavigation: expand })}
            mobileNavOpen={effectiveMobileNavOpen}
            onMobileNavOpenChange={setMobileNavOpen}
            mobileNavTriggerRef={mobileNavTriggerRef}
          />
        }
        header={
          <ManagerHeader
            router={router}
            snapshot={snapshot}
            model={model}
            surface="modal"
            standaloneMode
            workspaceMode={false}
            navigationCollapsed={collapsed}
            {...(expand === undefined ? {} : { onExpandNavigation: expand })}
            mobileNavAvailable={mobileNavAvailable}
            mobileNavOpen={effectiveMobileNavOpen}
            onToggleMobileNav={trigger => {
              mobileNavTriggerRef.current = trigger
              setMobileNavOpen(open => !open)
            }}
          />
        }
      >
        <div className="cxr-content">
          <button
            type="button"
            data-open-subpage
            onClick={() => setRoute({ kind: 'model-connection-create' })}
          >
            Add connection
          </button>
        </div>
      </ManagerFrame>
    )
  }

  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => root.render(<Harness initialRoute={{ kind: 'primary', page: 'model-services' }} />))

    const collapseBtn = dom.window.document.querySelector<HTMLButtonElement>(
      '.cxr-standalone-settings .cxr-header .cxr-column-collapse',
    )
    expect(collapseBtn).not.toBeNull()
    expect(collapseBtn?.getAttribute('aria-label')).toBe('收起导航栏')
    expect(dom.window.document.querySelector('.cxr-main > .cxr-header .cxr-column-expand')).toBeNull()

    // Collapse Settings -> middle column hidden, expand button appears in main header & gets focus.
    await act(async () => collapseBtn!.click())
    expect(dom.window.document.querySelector('.cxr-dialog')?.getAttribute('data-standalone-nav-collapsed')).toBe('true')
    expect(dom.window.document.querySelector('.cxr-standalone-settings')?.hasAttribute('hidden')).toBe(true)
    const expandBtn = dom.window.document.querySelector<HTMLButtonElement>(
      '.cxr-main > .cxr-header .cxr-column-expand',
    )
    expect(expandBtn).not.toBeNull()
    expect(expandBtn?.getAttribute('aria-expanded')).toBe('false')
    expect(dom.window.document.activeElement).toBe(expandBtn)

    // Subpage inside collapsed Settings preserves both Expand and Back controls.
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[data-open-subpage]')!.click())
    const leadingSeat = dom.window.document.querySelector<HTMLElement>('.cxr-main > .cxr-header .cxr-header-seat')!
    expect(leadingSeat.getAttribute('data-leading-group')).toBe('true')
    expect(leadingSeat.querySelector('.cxr-column-expand')).not.toBeNull()
    expect(leadingSeat.querySelector('[aria-label="返回"]')).not.toBeNull()

    // Clicking active Settings rail icon while collapsed expands it cleanly.
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[aria-label="设置"]')!.click())
    expect(dom.window.document.querySelector('.cxr-dialog')?.getAttribute('data-standalone-nav-collapsed')).toBeNull()

    // Notification rules participates in Settings collapse/expand too.
    await act(async () =>
      dom.window.document.querySelector<HTMLButtonElement>('[data-tab="notification-rules"]')!.click()
    )
    expect(dom.window.document.querySelector('.cxr-standalone-settings .cxr-column-collapse')).not.toBeNull()

    // Rail-only pages (About) never render collapse/expand buttons.
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[aria-label="关于 CordisX"]')!.click())
    expect(dom.window.document.querySelector('.cxr-column-collapse')).toBeNull()
    expect(dom.window.document.querySelector('.cxr-column-expand')).toBeNull()

    // Narrow viewport hides desktop collapse, exposes the mobile left drawer toggle, and wires the push-drawer + scrim.
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[aria-label="设置"]')!.click())
    compact = true
    await act(async () => {
      for (const listener of listeners) listener()
    })
    expect(dom.window.document.querySelector('.cxr-column-collapse')).toBeNull()
    const mobileToggle = dom.window.document.querySelector<HTMLButtonElement>(
      '.cxr-main > .cxr-header .cxr-column-expand[data-mobile-nav-toggle="true"]',
    )
    expect(mobileToggle).not.toBeNull()
    expect(mobileToggle?.getAttribute('aria-expanded')).toBe('false')
    expect(mobileToggle?.getAttribute('aria-controls')).toBe('cordisx-standalone-settings')
    expect(dom.window.document.querySelector('.cxr-dialog')?.getAttribute('data-mobile-nav-open')).toBeNull()
    expect(dom.window.document.querySelector('.cxr-mobile-nav-scrim')).toBeNull()

    // Open drawer via left header toggle -> dialog pushes main, scrim appears, pointerdown on toggle does not double-toggle.
    await act(async () => mobileToggle!.click())
    expect(dom.window.document.querySelector('.cxr-dialog')?.getAttribute('data-mobile-nav-open')).toBe('true')
    expect(dom.window.document.querySelector('.cxr-standalone-settings')?.getAttribute('data-mobile-open')).toBe('true')
    expect(mobileToggle?.getAttribute('aria-expanded')).toBe('true')
    const scrim = dom.window.document.querySelector<HTMLElement>('.cxr-mobile-nav-scrim')
    expect(scrim).not.toBeNull()

    // Clicking scrim closes drawer cleanly.
    await act(async () => scrim!.click())
    expect(dom.window.document.querySelector('.cxr-dialog')?.getAttribute('data-mobile-nav-open')).toBeNull()
    expect(dom.window.document.querySelector('.cxr-standalone-settings')?.getAttribute('data-mobile-open')).toBe(
      'false',
    )
    expect(dom.window.document.querySelector('.cxr-mobile-nav-scrim')).toBeNull()

    // Opening via toggle and pressing Escape closes drawer and restores focus to toggle.
    await act(async () => mobileToggle!.click())
    expect(mobileToggle?.getAttribute('aria-expanded')).toBe('true')
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(mobileToggle?.getAttribute('aria-expanded')).toBe('false')
    expect(dom.window.document.activeElement).toBe(mobileToggle)

    // Selecting a nav item closes the drawer.
    await act(async () => mobileToggle!.click())
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[data-tab="plugins"]')!.click())
    expect(dom.window.document.querySelector('.cxr-dialog')?.getAttribute('data-mobile-nav-open')).toBeNull()

    // Switching from an App route to Settings on mobile lands with drawer CLOSED.
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[aria-label="关于 CordisX"]')!.click())
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[aria-label="设置"]')!.click())
    expect(dom.window.document.querySelector('.cxr-standalone-settings')?.getAttribute('data-mobile-open')).toBe(
      'false',
    )
    expect(dom.window.document.querySelector('.cxr-dialog')?.getAttribute('data-mobile-nav-open')).toBeNull()

    // Sub-page on compact Settings renders BOTH the mobile drawer toggle and Back button.
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('[data-open-subpage]')!.click())
    const compactLeadingSeat = dom.window.document.querySelector<HTMLElement>(
      '.cxr-main > .cxr-header .cxr-header-seat',
    )!
    expect(compactLeadingSeat.getAttribute('data-leading-group')).toBe('true')
    expect(compactLeadingSeat.querySelector('[data-mobile-nav-toggle="true"]')).not.toBeNull()
    expect(compactLeadingSeat.querySelector('[aria-label="返回"]')).not.toBeNull()

    // Desktop embedded pane surface never renders the mobile drawer toggle even at compact widths.
    const paneRouter: ManagerRouter = {
      route: { kind: 'primary', page: 'marketplace' },
      navigate: () => {},
      replace: () => {},
      openDetail: () => {},
      back: () => {},
      capture: () => [{ kind: 'primary', page: 'marketplace' }],
    }
    const paneRootEl = dom.window.document.createElement('div')
    const paneRoot = createRoot(paneRootEl)
    try {
      await act(async () =>
        paneRoot.render(
          <ManagerHeader
            router={paneRouter}
            snapshot={snapshot}
            model={model}
            surface="pane"
            standaloneMode={false}
            workspaceMode={false}
            mobileNavAvailable
            mobileNavOpen={false}
            onToggleMobileNav={() => {}}
          />,
        )
      )
      expect(paneRootEl.querySelector('[data-mobile-nav-toggle="true"]')).toBeNull()
    } finally {
      await act(async () => paneRoot.unmount())
    }
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('unifies standalone header inset, static icon seat, and action sizing across Settings and right main headers', () => {
  const standaloneCss = readFileSync(
    new URL('../packages/cli/src/renderer/manager/manager-standalone.css', import.meta.url),
    'utf8',
  )
  const contentCss = readFileSync(
    new URL('../packages/cli/src/renderer/manager/manager-content.css', import.meta.url),
    'utf8',
  )
  const detailsCss = readFileSync(
    new URL('../packages/cli/src/renderer/manager/manager-details.css', import.meta.url),
    'utf8',
  )
  expect(standaloneCss).toContain('--cx-page-inset: var(--cx-column-inset, 12px);')
  expect(standaloneCss).toContain('--cx-content-inset: var(--cx-page-inset);')
  expect(standaloneCss).toContain(
    '.cxr-standalone-layer .cxr-content,\n.cxr-backdrop .cxr-content {\n  scrollbar-gutter: auto;\n}',
  )
  expect(standaloneCss).toContain(':is(.cxr-standalone-layer, .cxr-backdrop) .cxr-header')
  expect(standaloneCss).toContain('.cxr-header:has(> .cxr-header-seat[data-leading-group="true"])')
  expect(standaloneCss).toContain('padding: var(--cx-header-padding-block, 10px) var(--cx-column-inset, 12px);')
  expect(standaloneCss).toContain(
    '.cxr-standalone-settings\n  .cxr-header\n  > .cxr-header-seat:not(:has(> button, > .t-button))',
  )
  expect(contentCss).toContain('.cxr-content:has(> .cxmp-management, > .cxms-transfer-page-host)')
  expect(contentCss).toContain('.cxr-titlebar-actions .cxr-ui-icon-action')
  expect(contentCss).toContain('line-height: 0;')
  expect(detailsCss).not.toContain('width: min(680px, 100%);')
  expect(standaloneCss).toContain('--cx-bottom-nav-height: calc(49px + env(safe-area-inset-bottom, 0px));')
  expect(standaloneCss).toContain('grid-template-rows: minmax(0, 1fr) auto;')
  expect(standaloneCss).toContain('padding: 0 var(--cx-column-inset, 12px) env(safe-area-inset-bottom, 0px);')
  expect(standaloneCss).not.toContain('.cxr-application-list\n    > :first-child')
  expect(standaloneCss).not.toContain('.cxr-application-list\n    > :last-child')
  expect(standaloneCss).toContain('--cx-mobile-drawer-width: min(272px, 82vw);')
  expect(standaloneCss).toContain('.cxr-column-expand:not([data-mobile-nav-toggle="true"])')
  expect(standaloneCss).toContain('data-mobile-nav-open="true"')
  expect(standaloneCss).toContain('.cxr-mobile-nav-scrim')
  expect(standaloneCss).toContain(
    '[data-workspace-mode="narrow"]:not([data-workspace-keepalive-hidden="true"])',
  )
  expect(contentCss).toContain(
    '@media (max-width: 760px) {\n  .cxr-root[data-manager-surface="standalone"] .cxr-content {\n    --cx-settings-column-padding-inline: 0px;\n  }\n}',
  )
})

it('matches main header icon with left settings sidebar icon across all settings sections', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>')
  globalThis.window = dom.window as unknown as typeof globalThis.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Element = dom.window.Element
  const root = createRoot(dom.window.document.getElementById('root')!)
  const cases: readonly { readonly route: ManagerRoute; readonly navTab: string; readonly expectedIcon: string }[] = [
    { route: { kind: 'primary', page: 'model-services' }, navTab: 'model-services', expectedIcon: 'models-read' },
    { route: { kind: 'primary', page: 'plugins' }, navTab: 'plugins', expectedIcon: 'plugins' },
    { route: { kind: 'notification-rules' }, navTab: 'notification-rules', expectedIcon: 'host:bell' },
    { route: { kind: 'accounts' }, navTab: 'accounts', expectedIcon: 'host:people' },
    { route: { kind: 'primary', page: 'extension-points' }, navTab: 'extension-points', expectedIcon: 'outlets' },
    { route: { kind: 'primary', page: 'routes' }, navTab: 'routes', expectedIcon: 'routes' },
    { route: { kind: 'mesh' }, navTab: 'mesh', expectedIcon: 'host:cluster' },
    { route: { kind: 'mesh-topology' }, navTab: 'mesh-topology', expectedIcon: 'host:nodes' },
  ]
  const snapshot = {
    localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
    plugins: [],
    settingsNavigationItems: [],
  } as unknown as ManagerSnapshot
  try {
    for (const entry of cases) {
      const router = {
        route: entry.route,
        navigate: () => {},
        replace: () => {},
        openDetail: () => {},
        back: () => {},
        capture: () => [entry.route],
      } as unknown as ManagerRouter
      await act(async () => {
        root.render(
          <div>
            <StandaloneSettingsNavigation locale="zh-CN" route={entry.route} onSelect={() => {}} />
            <main>
              <ManagerHeader
                router={router}
                snapshot={snapshot}
                model={{} as ManagerModel}
                surface="modal"
                standaloneMode
                workspaceMode={false}
              />
            </main>
          </div>,
        )
      })
      const navIcon = dom.window.document.querySelector(`button[data-tab="${entry.navTab}"] [data-host-icon-key]`)
      const headerIcon = dom.window.document.querySelector('main > header > span [data-host-icon-key]')
      expect(navIcon?.getAttribute('data-host-icon-key')).toBe(entry.expectedIcon)
      expect(headerIcon?.getAttribute('data-host-icon-key')).toBe(entry.expectedIcon)
      expect(headerIcon?.getAttribute('data-host-icon')).toBe(navIcon?.getAttribute('data-host-icon'))
    }
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('defines unified 1000px Settings column width, resizable sidebar, and adaptive container tiers', () => {
  const contentCss = readFileSync(
    new URL('../packages/cli/src/renderer/manager/manager-content.css', import.meta.url),
    'utf8',
  )
  const standaloneCss = readFileSync(
    new URL('../packages/cli/src/renderer/manager/manager-standalone.css', import.meta.url),
    'utf8',
  )
  const browseCss = readFileSync(
    new URL('../packages/cli/src/renderer/manager/manager-browse.css', import.meta.url),
    'utf8',
  )
  expect(contentCss).toContain('--cx-settings-max-width: 1000px;')
  expect(contentCss).toContain('--cx-settings-max-width-form: var(--cx-settings-max-width);')
  expect(contentCss).toContain('--cx-settings-max-width-browse: var(--cx-settings-max-width);')
  expect(contentCss).toContain('--cx-settings-column-padding-inline: 0px;')
  expect(contentCss).not.toContain('--cx-settings-column-padding-inline: 24px;')
  expect(contentCss).not.toContain('--cx-settings-column-padding-inline: 12px;')
  expect(contentCss).toContain('container-type: inline-size;')
  expect(contentCss).toContain('container-name: cxr-settings-column;')
  expect(contentCss).toContain('.cxr-settings-column--form')
  expect(contentCss).toContain('.cxr-settings-column--browse')
  expect(standaloneCss).toContain('--cx-settings-sidebar-width, 220px')
  expect(standaloneCss).toContain('.cxr-settings-resize-handle')
  expect(browseCss).toContain('@container cxr-settings-column (min-width: 900px)')
  expect(browseCss).toContain('@container cxr-settings-column (min-width: 640px) and (max-width: 899px)')
  expect(browseCss).toContain('@container cxr-settings-column (max-width: 639px)')
})

it('supports keyboard resizing and double-click reset on the Settings sidebar resizer', async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div class="cxr-dialog"><div id="root"></div></div></body></html>',
    {
      url: 'http://127.0.0.1:19645/manager/appearance',
    },
  )
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const router: ManagerRouter = {
    route: { kind: 'appearance' },
    navigate: vi.fn(),
    replace: vi.fn(),
    openDetail: vi.fn(),
    back: vi.fn(),
  }
  const snap = {
    version: '1.0.0',
    plugins: [],
    registrations: [],
    commands: [],
    navigation: { routes: [], pages: [], outlets: [] },
    localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
    localeCatalogs: [],
    localizationDiagnostics: [],
    permissions: [],
    settingsNavigationItems: [],
  } as unknown as ManagerSnapshot
  try {
    await act(async () => root.render(<StandaloneNavigation snapshot={snap} router={router} />))
    const resizer = dom.window.document.querySelector<HTMLElement>('[data-settings-sidebar-resizer="true"]')!
    expect(resizer).not.toBeNull()
    expect(resizer.getAttribute('aria-valuenow')).toBe('220')

    await act(async () => {
      resizer.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(resizer.getAttribute('aria-valuenow')).toBe('232')
    expect(dom.window.localStorage.getItem('cordisx.manager.settings-sidebar-width.v1')).toBe('232')

    await act(async () => {
      resizer.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }))
    })
    expect(resizer.getAttribute('aria-valuenow')).toBe('220')
    expect(dom.window.localStorage.getItem('cordisx.manager.settings-sidebar-width.v1')).toBe('220')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('round-trips /manager/auth-providers/:id secondary detail routes with parent back navigation', async () => {
  const { readManagerAddress } = await import('../packages/cli/src/independent-manager/manager-document-address.js')
  const { managerAddress } = await import('../packages/cli/src/renderer/manager/model/browser-route.js')
  const { managerHeaderBackRoute } = await import('../packages/cli/src/renderer/manager/model/header-navigation.js')

  const parsed = readManagerAddress('/manager/auth-providers/feishu-corp')
  expect(parsed).toEqual({ kind: 'auth-provider', providerId: 'feishu-corp' })
  expect(
    managerAddress(
      { kind: 'auth-provider', providerId: 'feishu-corp', providerLabel: '公司飞书' },
      {
        version: '1.0.0',
        plugins: [],
        registrations: [],
        commands: [],
        navigation: { routes: [], pages: [], outlets: [] },
        localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
        localeCatalogs: [],
        localizationDiagnostics: [],
        permissions: [],
      } as unknown as ManagerSnapshot,
    ),
  ).toBe('/manager/auth-providers/feishu-corp')
  expect(managerHeaderBackRoute({ kind: 'auth-provider', providerId: 'feishu-corp' })).toEqual({
    kind: 'auth-providers',
  })
  expect(readManagerAddress('/manager/auth-providers/policy')).toEqual({ kind: 'auth-global-policy' })
  expect(
    managerAddress(
      { kind: 'auth-global-policy' },
      {
        version: '1.0.0',
        plugins: [],
        registrations: [],
        commands: [],
        navigation: { routes: [], pages: [], outlets: [] },
        localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
        localeCatalogs: [],
        localizationDiagnostics: [],
        permissions: [],
      } as unknown as ManagerSnapshot,
    ),
  ).toBe('/manager/auth-providers/policy')
  expect(managerHeaderBackRoute({ kind: 'auth-global-policy' })).toEqual({ kind: 'auth-providers' })
})

it('remembers each application tab sub-route across switches and resets to root when re-tapping the active tab', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const third = item('third:page', 'third')
  const appSnapshot = {
    localization: { locale: 'zh-CN' },
    settingsNavigationItems: [one, third, two],
  } as unknown as ManagerSnapshot
  const navigate = vi.fn()
  const renderAt = (route: ManagerRoute) => (
    <StandaloneNavigation
      snapshot={appSnapshot}
      router={{ route, navigate, replace: vi.fn(), openDetail: vi.fn(), back: vi.fn() }}
    />
  )
  const firstDefaultRoute: ManagerRoute = { kind: 'manager-content', id: one.id, reference: one.route }
  const firstSubRoute: ManagerRoute = {
    kind: 'manager-content',
    id: one.id,
    reference: { id: 'sub-a', params: { item: '1' } },
  }
  const thirdDefaultRoute: ManagerRoute = { kind: 'manager-content', id: third.id, reference: third.route }
  const thirdSubRoute: ManagerRoute = {
    kind: 'manager-content',
    id: third.id,
    reference: { id: 'sub-b', params: { item: '2' } },
  }
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => root.render(renderAt(firstSubRoute)))
    const firstBtn = () => dom.window.document.querySelector<HTMLButtonElement>('[data-application-id="first:page"]')!
    const thirdBtn = () => dom.window.document.querySelector<HTMLButtonElement>('[data-application-id="third:page"]')!
    const secondBtn = () => dom.window.document.querySelector<HTMLButtonElement>('[data-application-id="second:page"]')!

    // Switching to an unvisited tab navigates to its default root route.
    await act(async () => thirdBtn().click())
    expect(navigate).toHaveBeenLastCalledWith(thirdDefaultRoute)

    // Navigate into a sub-route on the third tab, then switch back to the first tab: restores first's remembered sub-route.
    await act(async () => root.render(renderAt(thirdSubRoute)))
    await act(async () => firstBtn().click())
    expect(navigate).toHaveBeenLastCalledWith(firstSubRoute)

    // Switch through Settings and back to the third tab: restores third's remembered sub-route.
    await act(async () => root.render(renderAt({ kind: 'primary', page: 'plugins' })))
    await act(async () => thirdBtn().click())
    expect(navigate).toHaveBeenLastCalledWith(thirdSubRoute)

    // Re-tapping the already-active tab navigates back to its default root route and clears its remembered sub-route.
    await act(async () => root.render(renderAt(thirdSubRoute)))
    await act(async () => thirdBtn().click())
    expect(navigate).toHaveBeenLastCalledWith(thirdDefaultRoute)

    // Switching away before a route update and returning uses the cleared default root route.
    await act(async () => root.render(renderAt(firstSubRoute)))
    await act(async () => thirdBtn().click())
    expect(navigate).toHaveBeenLastCalledWith(thirdDefaultRoute)

    // Re-tapping active first tab resets it to its default root route too.
    await act(async () => firstBtn().click())
    expect(navigate).toHaveBeenLastCalledWith(firstDefaultRoute)

    // Permission-review tabs continue to route to their permission review screen.
    await act(async () => secondBtn().click())
    expect(navigate).toHaveBeenLastCalledWith({
      kind: 'permission',
      pluginId: 'second',
      capability: 'ui.extension-points.render',
      fingerprint: 'review-2',
    })
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
