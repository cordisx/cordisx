import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerSettingsNavigationItemSnapshot, ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import { evaluateEffectivePermissions } from '../packages/cli/src/rbac-evaluator.js'
import { StandaloneNavigation } from '../packages/cli/src/renderer/manager/components/StandaloneNavigation.js'
import {
  matchesSettingsSearch,
  SETTINGS_COLLAPSED_GROUPS_STORAGE_KEY,
  StandaloneSettingsNavigation,
  tokenizeSettingsSearchQuery,
} from '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
import type { ManagerRoute, ManagerRouter } from '../packages/cli/src/renderer/manager/model/routes.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({ BrandMark: () => <span /> }))
vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({
  HostIcon: ({ token, surfaceToken }: { readonly token: string; readonly surfaceToken?: string }) => (
    <span data-host-icon-key={token} {...(surfaceToken ? { 'data-host-icon': surfaceToken } : {})} />
  ),
}))
vi.mock('../packages/cli/src/renderer/host-ui/HostBrandIcon.js', () => ({ HostBrandIcon: () => <span /> }))

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  HTMLInputElement: globalThis.HTMLInputElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  Event: globalThis.Event,
  KeyboardEvent: globalThis.KeyboardEvent,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, savedGlobals))

function createDom(compact = false) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/manager/appearance',
  })
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    attachEvent: { configurable: true, value() {} },
    detachEvent: { configurable: true, value() {} },
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: compact, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

async function setInputValue(dom: JSDOM, input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    input.focus()
    setter?.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    input.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'a', bubbles: true }))
  })
}

function visibleTabs(container: ParentNode): string[] {
  return [...container.querySelectorAll<HTMLButtonElement>('.cxr-nav-destination')]
    .map(button => button.getAttribute('data-tab') ?? button.getAttribute('data-settings-plugin-item') ?? '')
}

function visibleGroupIds(container: ParentNode): string[] {
  return [...container.querySelectorAll<HTMLElement>('[data-settings-group]')]
    .map(group => group.getAttribute('data-settings-group') ?? '')
}

function pluginItem(
  overrides: Partial<ManagerSettingsNavigationItemSnapshot> & {
    readonly id: string
    readonly title: string
    readonly path?: string
    readonly keywords?: readonly string[]
  },
): ManagerSettingsNavigationItemSnapshot {
  return {
    owner: 'demo-plugin',
    group: 'after-settings',
    navigationGroup: 'other',
    placement: 'settings',
    order: 10,
    disabled: false,
    description: '',
    pageTitle: overrides.title,
    pageDescription: '',
    icon: 'host:plugins',
    route: { id: `${overrides.id}.route` },
    ...overrides,
  }
}

describe('settings sidebar search', () => {
  it('tokenizes whitespace-separated queries and applies case-insensitive AND matching', () => {
    expect(tokenizeSettingsSearchQuery('   ')).toEqual([])
    expect(tokenizeSettingsSearchQuery('  Model   TOKEN  ')).toEqual(['model', 'token'])
    expect(matchesSettingsSearch(['model', 'token'], ['Model Usage', 'token cost'])).toBe(true)
    expect(matchesSettingsSearch(['model', 'feishu'], ['Model Usage', 'token cost'])).toBe(false)
  })

  it('filters by item label, group title, route/keywords, multi-term queries, and auto-hides empty groups', async () => {
    const dom = createDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const onSelect = vi.fn()
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'appearance' }}
            onSelect={onSelect}
          />,
        )
      })

      const input = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      expect(input).not.toBeNull()
      expect(input.getAttribute('placeholder')).toBe('搜索设置…')
      expect(dom.window.document.querySelector('.cxh-search-clear')).toBeNull()

      // 1. Item label substring match
      await setInputValue(dom, input, '消耗')
      expect(visibleTabs(dom.window.document)).toEqual(['model-usage'])
      expect(visibleGroupIds(dom.window.document)).toEqual(['models'])
      expect(dom.window.document.querySelector('.cxh-search-clear')).not.toBeNull()

      // Active item filtered out must NOT trigger navigation while typing.
      expect(onSelect).not.toHaveBeenCalled()

      // 2. Group title match shows all items in that group
      await setInputValue(dom, input, '模型')
      expect(visibleTabs(dom.window.document)).toEqual(['model-services', 'model-usage'])
      expect(visibleGroupIds(dom.window.document)).toEqual(['models'])

      await setInputValue(dom, input, '账号')
      expect(visibleTabs(dom.window.document)).toEqual(['accounts', 'roles', 'auth-providers', 'api-keys'])
      expect(visibleGroupIds(dom.window.document)).toEqual(['accounts'])

      await setInputValue(dom, input, 'rbac')
      expect(visibleTabs(dom.window.document)).toEqual(['roles'])

      // 3. Bilingual keyword & route aliases (case-insensitive)
      await setInputValue(dom, input, 'PWA')
      expect(visibleTabs(dom.window.document)).toEqual(['appearance'])

      await setInputValue(dom, input, 'FEISHU')
      expect(visibleTabs(dom.window.document)).toEqual(['auth-providers'])

      await setInputValue(dom, input, '拓扑')
      expect(visibleTabs(dom.window.document)).toEqual(['mesh-topology'])

      await setInputValue(dom, input, '节点')
      expect(visibleTabs(dom.window.document)).toEqual(['mesh'])

      await setInputValue(dom, input, 'proxy')
      expect(visibleTabs(dom.window.document)).toEqual(['web-access'])

      await setInputValue(dom, input, '匿名')
      expect(visibleTabs(dom.window.document)).toEqual(['share-links'])

      await setInputValue(dom, input, '计价')
      expect(visibleTabs(dom.window.document)).toEqual(['model-usage'])

      await setInputValue(dom, input, 'API 密钥')
      expect(visibleTabs(dom.window.document)).toEqual(['api-keys'])

      await setInputValue(dom, input, 'cxk')
      expect(visibleTabs(dom.window.document)).toEqual(['api-keys'])

      // 4. Multi-term space-separated AND matching across group + item keywords
      await setInputValue(dom, input, '模型 token')
      expect(visibleTabs(dom.window.document)).toEqual(['model-usage'])
      expect(visibleGroupIds(dom.window.document)).toEqual(['models'])

      await setInputValue(dom, input, '账号 sso')
      expect(visibleTabs(dom.window.document)).toEqual(['auth-providers'])

      // 5. Clicking a matched item navigates while preserving the query for quick inspection
      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('[data-tab="auth-providers"]')!.click()
      })
      expect(onSelect).toHaveBeenLastCalledWith({ kind: 'auth-providers' })
      expect(input.value).toBe('账号 sso')

      // 6. Inline clear button resets query and restores focus to input
      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('.cxh-search-clear')!.click()
      })
      expect(input.value).toBe('')
      expect(dom.window.document.activeElement).toBe(input)
      expect(visibleGroupIds(dom.window.document)).toEqual([
        'interface',
        'models',
        'sessions',
        'accounts',
        'connections',
        'plugins',
        'general',
      ])
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders a calm empty state with a reset button when nothing matches (zh-CN and en)', async () => {
    const dom = createDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation locale="zh-CN" route={{ kind: 'appearance' }} onSelect={vi.fn()} />,
        )
      })
      const toggleBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-settings-search-toggle="true"]')!
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
      await act(async () => toggleBtn.click())
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')

      const input = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      await setInputValue(dom, input, '不存在的配置xyz')

      const empty = dom.window.document.querySelector('.cxr-standalone-settings-empty')
      expect(empty).not.toBeNull()
      expect(empty?.textContent).toContain('未找到匹配的设置项')
      expect(visibleGroupIds(dom.window.document)).toEqual([])

      const resetButton = dom.window.document.querySelector<HTMLButtonElement>('.cxr-standalone-settings-empty-clear')!
      expect(resetButton.textContent).toBe('清空搜索')
      await act(async () => resetButton.click())
      expect(input.value).toBe('')
      expect(dom.window.document.activeElement).toBe(input)
      expect(dom.window.document.querySelector('.cxr-standalone-settings-empty')).toBeNull()
      expect(visibleTabs(dom.window.document).length).toBeGreaterThanOrEqual(14)

      // English locale check
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation locale="en-US" route={{ kind: 'appearance' }} onSelect={vi.fn()} />,
        )
      })
      const enInput = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      expect(enInput.getAttribute('placeholder')).toBe('Search settings…')
      await setInputValue(dom, enInput, 'nonexistent-xyz')
      expect(dom.window.document.querySelector('.cxr-standalone-settings-empty')?.textContent).toContain(
        'No matching settings',
      )
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('supports Escape clear, Enter select first match (skipping IME composition and disabled items), and ArrowDown focus', async () => {
    const dom = createDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const onSelect = vi.fn()
    const disabledPlugin = pluginItem({
      id: 'acme:disabled-bridge',
      title: 'Bridge Disabled',
      settingsGroup: 'plugin-settings',
      disabled: true,
      disabledReason: 'Unavailable',
    })
    const activePlugin = pluginItem({
      id: 'acme:active-bridge',
      title: 'Bridge Active',
      settingsGroup: 'plugin-settings',
      route: { id: 'acme.bridge' },
    })
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'appearance' }}
            settingsItems={[disabledPlugin, activePlugin]}
            onSelect={onSelect}
          />,
        )
      })

      const input = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      input.focus()

      // Enter while query is empty does nothing
      await act(async () => {
        input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(onSelect).not.toHaveBeenCalled()

      // Enter during IME composition does NOT navigate
      await setInputValue(dom, input, 'mesh')
      await act(async () => {
        const composingEnter = new dom.window.KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        })
        Object.defineProperty(composingEnter, 'isComposing', { value: true })
        input.dispatchEvent(composingEnter)
      })
      expect(onSelect).not.toHaveBeenCalled()

      // Normal Enter navigates to first matched item
      await act(async () => {
        input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(onSelect).toHaveBeenCalledWith({ kind: 'mesh' })

      // Enter skips disabled first match and selects the first enabled match
      onSelect.mockClear()
      await setInputValue(dom, input, 'bridge')
      expect(visibleTabs(dom.window.document)).toEqual(['acme:disabled-bridge', 'acme:active-bridge'])
      await act(async () => {
        input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      expect(onSelect).toHaveBeenCalledWith({
        kind: 'manager-content',
        id: 'acme:active-bridge',
        reference: { id: 'acme.bridge' },
      })

      // ArrowDown moves focus from search input to first enabled destination
      input.focus()
      await act(async () => {
        input.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
        )
      })
      expect(dom.window.document.activeElement?.getAttribute('data-settings-plugin-item')).toBe('acme:active-bridge')

      // Escape clears search query while keeping input focused
      input.focus()
      await act(async () => {
        input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(input.value).toBe('')
      expect(dom.window.document.activeElement).toBe(input)
      expect(visibleTabs(dom.window.document)).toContain('appearance')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('filters dynamically contributed plugin settings items across built-in and fallback groups', async () => {
    const dom = createDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const onSelect = vi.fn()
    const channelItem = pluginItem({
      id: '@cordisx/channel:connectors',
      owner: '@cordisx/channel',
      title: '频道连接器',
      description: '配置飞书与钉钉机器人回调',
      settingsGroup: 'connections',
      route: { id: 'channel.connectors' },
      keywords: ['bot', 'webhook'],
    })
    const customItem = pluginItem({
      id: 'community:telemetry',
      owner: 'community-telemetry',
      title: '遥测导出',
      description: 'OpenTelemetry 链路追踪',
      settingsGroup: 'custom-observability',
      route: { id: 'telemetry.otel' },
      path: '/settings/otel',
    })
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'appearance' }}
            settingsItems={[channelItem, customItem]}
            onSelect={onSelect}
          />,
        )
      })
      const input = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!

      // Matches by plugin description
      await setInputValue(dom, input, '钉钉')
      expect(visibleTabs(dom.window.document)).toEqual(['@cordisx/channel:connectors'])
      expect(visibleGroupIds(dom.window.document)).toEqual(['connections'])

      // Matches by group title (includes built-in mesh + mesh-topology and plugin channelItem)
      await setInputValue(dom, input, '连接')
      expect(visibleTabs(dom.window.document)).toEqual(['mesh', 'mesh-topology', '@cordisx/channel:connectors'])

      // Matches by plugin route id / path / fallback plugin-settings group
      await setInputValue(dom, input, 'otel')
      expect(visibleTabs(dom.window.document)).toEqual(['community:telemetry'])
      expect(visibleGroupIds(dom.window.document)).toEqual(['plugin-settings'])

      await setInputValue(dom, input, '插件设置')
      expect(visibleTabs(dom.window.document)).toEqual(['community:telemetry'])

      // Selecting matched plugin item routes cleanly
      await act(async () => {
        dom.window.document.querySelector<HTMLButtonElement>('[data-settings-plugin-item="community:telemetry"]')!
          .click()
      })
      expect(onSelect).toHaveBeenCalledWith({
        kind: 'manager-content',
        id: 'community:telemetry',
        reference: { id: 'telemetry.otel' },
      })
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('clears search on first Escape in compact mobile drawer before closing on second Escape', async () => {
    const dom = createDom(true)
    const root = createRoot(dom.window.document.getElementById('root')!)
    const snapshot = {
      localization: { locale: 'zh-CN' },
      settingsNavigationItems: [],
    } as unknown as ManagerSnapshot
    const router: ManagerRouter = {
      route: { kind: 'appearance' },
      navigate: vi.fn(),
      replace: vi.fn(),
      openDetail: vi.fn(),
      back: vi.fn(),
    }
    try {
      await act(async () => {
        root.render(<StandaloneNavigation snapshot={snapshot} router={router} />)
      })
      const settingsBtn = dom.window.document.querySelector<HTMLButtonElement>(
        '[data-standalone-settings-trigger="true"]',
      )!
      await act(async () => settingsBtn.click())
      expect(settingsBtn.getAttribute('aria-expanded')).toBe('true')

      const toggleBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-settings-search-toggle="true"]')!
      await act(async () => toggleBtn.click())
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')

      const input = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      input.focus()
      await setInputValue(dom, input, '模型')

      // First Escape clears query without closing search bar or mobile drawer
      await act(async () => {
        input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(input.value).toBe('')
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
      expect(settingsBtn.getAttribute('aria-expanded')).toBe('true')

      // Second Escape (query now empty) collapses the search bar without closing mobile drawer
      await act(async () => {
        input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
      expect(settingsBtn.getAttribute('aria-expanded')).toBe('true')

      // Third Escape closes the mobile drawer and returns focus to Settings trigger
      await act(async () => {
        toggleBtn.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      expect(settingsBtn.getAttribute('aria-expanded')).toBe('false')
      expect(dom.window.document.activeElement).toBe(settingsBtn)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('never leaks RBAC-restricted Settings items through sidebar search for non-admin accounts', async () => {
    const dom = createDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const memberPolicy = evaluateEffectivePermissions({ roleId: 'member' })
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'appearance' }}
            policy={memberPolicy}
            onSelect={vi.fn()}
          />,
        )
      })
      const input = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      await setInputValue(dom, input, 'feishu')
      expect(visibleTabs(dom.window.document)).toEqual([])
      expect(dom.window.document.querySelector('.cxr-standalone-settings-empty')).not.toBeNull()

      await setInputValue(dom, input, 'rbac')
      expect(visibleTabs(dom.window.document)).toEqual([])

      await setInputValue(dom, input, 'cxk')
      expect(visibleTabs(dom.window.document)).toEqual(['api-keys'])

      await setInputValue(dom, input, 'pwa')
      expect(visibleTabs(dom.window.document)).toEqual(['appearance'])

      // Guest role must not see API keys either
      const guestPolicy = evaluateEffectivePermissions({ roleId: 'guest' })
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'appearance' }}
            policy={guestPolicy}
            onSelect={vi.fn()}
          />,
        )
      })
      await setInputValue(dom, input, 'cxk')
      expect(visibleTabs(dom.window.document)).toEqual([])
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders collapsible directory tree with localStorage persistence, search auto-expand, and active-route auto-expand', async () => {
    const dom = createDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation locale="zh-CN" route={{ kind: 'appearance' }} onSelect={vi.fn()} />,
        )
      })

      // Search bar is collapsed by default; header toggle opens/closes it cleanly
      const searchToggle = dom.window.document.querySelector<HTMLButtonElement>('[data-settings-search-toggle="true"]')!
      const searchBar = dom.window.document.querySelector<HTMLElement>('.cxr-standalone-settings-search')!
      expect(searchToggle.getAttribute('aria-expanded')).toBe('false')
      expect(searchBar.getAttribute('data-open')).toBe('false')

      // Zero numeric count badges beside category labels
      const labels = [...dom.window.document.querySelectorAll('.cxh-nav-tree-group-label')].map(el => el.textContent)
      expect(labels).toEqual(['界面', '模型', '会话', '账号', '连接', '插件', '通用'])
      for (const text of labels) expect(text).not.toMatch(/\d/u)

      // Collapse 'accounts' and 'general' -> persisted to localStorage
      const accountsToggle = dom.window.document.querySelector<HTMLButtonElement>('[data-nav-tree-toggle="accounts"]')!
      const generalToggle = dom.window.document.querySelector<HTMLButtonElement>('[data-nav-tree-toggle="general"]')!
      await act(async () => {
        accountsToggle.click()
        generalToggle.click()
      })
      expect(accountsToggle.getAttribute('aria-expanded')).toBe('false')
      expect(dom.window.document.querySelector('[data-settings-group="accounts"]')?.getAttribute('data-expanded')).toBe(
        'false',
      )
      expect(dom.window.document.querySelector('[data-tab="api-keys"]')?.getAttribute('data-tree-collapsed')).toBe(
        'true',
      )
      const persisted = JSON.parse(dom.window.localStorage.getItem(SETTINGS_COLLAPSED_GROUPS_STORAGE_KEY) ?? '[]')
      expect(persisted).toEqual(expect.arrayContaining(['accounts', 'general']))

      // Open search & type 'cxk' -> auto-expands 'accounts' WITHOUT clobbering saved collapse state!
      await act(async () => searchToggle.click())
      const input = dom.window.document.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      await setInputValue(dom, input, 'cxk')
      expect(dom.window.document.querySelector('[data-settings-group="accounts"]')?.getAttribute('data-expanded')).toBe(
        'true',
      )
      expect(dom.window.document.querySelector('[data-tab="api-keys"]')?.getAttribute('data-tree-collapsed')).toBeNull()
      expect(JSON.parse(dom.window.localStorage.getItem(SETTINGS_COLLAPSED_GROUPS_STORAGE_KEY) ?? '[]')).toEqual(
        expect.arrayContaining(['accounts', 'general']),
      )

      // Clear search -> 'accounts' and 'general' restore their exact saved collapsed state!
      await setInputValue(dom, input, '')
      expect(dom.window.document.querySelector('[data-settings-group="accounts"]')?.getAttribute('data-expanded')).toBe(
        'false',
      )
      expect(dom.window.document.querySelector('[data-settings-group="general"]')?.getAttribute('data-expanded')).toBe(
        'false',
      )

      // Navigating externally to a route inside a collapsed group auto-expands that group
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation locale="zh-CN" route={{ kind: 'api-keys' }} onSelect={vi.fn()} />,
        )
      })
      expect(dom.window.document.querySelector('[data-settings-group="accounts"]')?.getAttribute('data-expanded')).toBe(
        'true',
      )
      expect(dom.window.document.querySelector('[data-settings-group="general"]')?.getAttribute('data-expanded')).toBe(
        'false',
      )

      // Remounting preserves persisted collapsed state ('general' remains collapsed)
      await act(async () => root.unmount())
      const root2 = createRoot(dom.window.document.getElementById('root')!)
      await act(async () => {
        root2.render(
          <StandaloneSettingsNavigation locale="zh-CN" route={{ kind: 'appearance' }} onSelect={vi.fn()} />,
        )
      })
      expect(dom.window.document.querySelector('[data-settings-group="general"]')?.getAttribute('data-expanded')).toBe(
        'false',
      )
      await act(async () => root2.unmount())
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('keeps Settings search stylesheet monochrome, sticky-grid wired, and free of TDesign default blue', () => {
    const searchCss = readFileSync(
      new URL('../packages/cli/src/renderer/manager/manager-settings-search.css', import.meta.url),
      'utf8',
    )
    const hostSearchCss = readFileSync(
      new URL('../packages/cli/src/renderer/host-ui/search.css', import.meta.url),
      'utf8',
    )
    const stylesTs = readFileSync(
      new URL('../packages/cli/src/renderer/manager/styles.ts', import.meta.url),
      'utf8',
    )
    const buildStyles = readFileSync(
      new URL('../packages/cli/scripts/build-manager-styles.mjs', import.meta.url),
      'utf8',
    )
    expect(searchCss).toContain('grid-template-rows: auto auto minmax(0, 1fr);')
    expect(searchCss).toContain('border-radius: var(--cx-action-radius, 8px);')
    expect(searchCss.toLowerCase()).not.toContain('#0052d9')
    expect(searchCss).not.toContain('#2f7cff')
    expect(hostSearchCss.toLowerCase()).not.toContain('#0052d9')
    expect(hostSearchCss).not.toContain('#2f7cff')
    expect(hostSearchCss).not.toContain('border-radius: 9px')
    expect(stylesTs).toContain("import managerSettingsSearchCss from './manager-settings-search.css?inline'")
    expect(buildStyles).toContain('src/renderer/manager/manager-settings-search.css')
  })
})
