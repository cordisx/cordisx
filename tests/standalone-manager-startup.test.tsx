import React, { act } from 'react'
import { expect, it, vi } from 'vitest'
import { createStandaloneStartup } from '../packages/cli/src/independent-manager/standalone-startup.js'
import { installStandaloneManager } from '../packages/cli/src/renderer/manager/install-standalone.js'
import { HostManagerNavigationController } from '../packages/cli/src/renderer/manager/navigation-controller.js'
import { writeStandaloneManagerRoute } from '../packages/cli/src/renderer/manager/model/standalone-route-storage.js'
import type { ManagerRoute } from '../packages/cli/src/renderer/manager/model/routes.js'
import { managerCopy } from '../packages/cli/src/renderer/ui-copy.js'
import { modelProviderCopy } from '../packages/cli/src/renderer/model-provider-copy.js'
import { managerModel, reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span />,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))

it('shows navigable Host chrome before admission and preserves the selected page during handoff', async () => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = 'zh-CN'
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  let disposeManager: (() => void) | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
    })
    const starting = () => fixture.element('[data-cordisx-manager-startup]')
    expect(starting().querySelector('[data-manager-starting][aria-busy=true]')).not.toBeNull()
    expect(starting().textContent).not.toContain('正在连接 CordisX')
    expect(starting().querySelector('[data-installed-plugin-results]')).toBeNull()
    expect(starting().querySelector('[data-standalone-settings-trigger="true"]')).not.toBeNull()
    expect(starting().querySelector('.cxr-standalone-settings')).toBeNull()
    const startingSearch = () => starting().querySelector<HTMLInputElement>('.cxr-main input[type=search]')
    expect(startingSearch()).toBeNull()

    const navigation = new HostManagerNavigationController()
    await act(async () => {
      disposeManager = installStandaloneManager(fixture.document, managerModel(), {
        navigationController: navigation,
        standaloneStyleHref: '/manager-host.css',
      })
    })
    const live = fixture.element('[data-cordisx-react-manager]')
    expect(live.hidden).toBe(true)
    await fixture.click('[data-cordisx-manager-startup] [data-standalone-settings-trigger="true"]')
    await fixture.click('[data-cordisx-manager-startup] [data-tab=model-services]')
    starting().querySelector<HTMLElement>('[data-tab=model-services]')!.focus()
    expect(starting().querySelector('.cxr-main > .cxr-header .cxr-heading')?.textContent).toContain('模型服务')
    expect(startingSearch()?.getAttribute('aria-label')).toBe(modelProviderCopy('zh-CN').search)
    expect(startingSearch()?.disabled).toBe(true)
    expect(starting().textContent).not.toContain('没有模型服务')
    expect(live.hidden).toBe(true)

    await act(async () => {
      expect(startup!.connected()).toBe(true)
    })
    expect(fixture.document.querySelector('[data-cordisx-manager-startup]')).toBeNull()
    expect(live.hidden).toBe(false)
    expect(live.querySelector('[data-tab=model-services]')?.getAttribute('aria-current')).toBe('page')
    expect(fixture.document.activeElement).toBe(live.querySelector('[data-tab=model-services]'))
    expect(live.querySelector('.cxr-main > .cxr-header .cxr-heading')?.textContent).toContain('Model services')
  } finally {
    await act(async () => {
      disposeManager?.()
      startup?.dispose()
    })
    await fixture.dispose()
  }
})

it('keeps the navigation visible and shows failure inside the Manager without fake empty data', async () => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = 'zh-CN'
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
      startup.unavailable()
    })
    expect(startup!.connected()).toBe(false)
    expect(fixture.document.querySelector('[data-standalone-settings-trigger="true"]')).not.toBeNull()
    expect(fixture.element('[data-cordisx-manager-startup] p[role=status]').textContent).toContain('连接不可用')
    expect(fixture.document.querySelector('[data-installed-plugin-results]')).toBeNull()
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})

it('shows the matching browse toolbar while each primary page is waiting', async () => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = 'zh-CN'
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
    })
    await fixture.click('[data-cordisx-manager-startup] [data-standalone-settings-trigger="true"]')
    for (
      const [trigger, page, label] of [
        ['[data-tab=plugins]', 'plugins', managerCopy('zh-CN', 'plugins.collection-search-label')],
        ['[data-tab=marketplace]', 'marketplace', '搜索插件…'],
        ['[data-tab=extension-points]', 'extension-points', managerCopy('zh-CN', 'extension.search-label')],
        ['[data-tab=routes]', 'routes', managerCopy('zh-CN', 'routes.search-label')],
      ] as const
    ) {
      await fixture.click(`[data-cordisx-manager-startup] ${trigger}`)
      const surface = fixture.element(`[data-manager-starting-page=${page}]`)
      const input = surface.querySelector<HTMLInputElement>('input[type=search]')
      expect(input?.getAttribute('aria-label')).toBe(label)
      expect(input?.disabled).toBe(true)
      expect(surface.querySelector('[data-manager-starting][aria-busy=true]')).not.toBeNull()
      expect(surface.querySelector('[data-empty-presentation]')).toBeNull()
    }
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})

it('prompts for a refresh when an idle interrupted connection can be recovered', async () => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = 'zh-CN'
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
      startup.unavailable('refresh')
    })
    expect(fixture.element('[data-cordisx-manager-startup] p[role=status]').textContent).toContain('刷新页面重试')
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})

it.each([
  ['zh-CN', '浏览器需要安全连接'],
  ['en', 'This browser requires a secure connection'],
])('explains an insecure context in %s', async (locale, message) => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = locale
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
      startup.unavailable('insecure-context')
    })
    const text = fixture.element('[data-cordisx-manager-startup] p[role=status]').textContent
    expect(text).toContain(message)
    expect(text).toContain('HTTPS')
    expect(fixture.document.querySelector('[data-standalone-settings-trigger="true"]')).not.toBeNull()
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})

it('renders clean rail-only app-shell loading state on unresolved manager-content without Settings sidebar or generic Page title', async () => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = 'zh-CN'
  const route: ManagerRoute = { kind: 'manager-content', id: 'example:manager', reference: { id: 'root' } }
  writeStandaloneManagerRoute(fixture.dom.window.sessionStorage, route)
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  let adopted: ManagerRoute | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
    })
    const root = fixture.element('[data-cordisx-manager-startup]')
    expect(root.querySelector('[data-standalone-application="true"]')).not.toBeNull()
    expect(root.querySelector('.cxr-standalone-settings')).toBeNull()
    expect(root.querySelector('[data-standalone-settings-trigger="true"]')?.getAttribute('aria-current')).toBeNull()
    expect(root.querySelector('[data-manager-starting-app="true"][aria-busy="true"]')).not.toBeNull()
    const heading = fixture.element('[data-cordisx-manager-startup] .cxr-main > .cxr-header .cxr-heading')
    expect(heading.textContent).toBe('')
    expect(heading.textContent).not.toContain('页面')
    expect(heading.textContent).not.toContain('example:manager')
    await act(async () => {
      startup!.stage(next => adopted = next)
      expect(startup!.connected()).toBe(true)
    })
    expect(adopted).toEqual(route)
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})

it('hydrates frame-0 rail icons and localized app title from embedded JSON manifest and live open updates', async () => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = 'zh-CN'
  const route: ManagerRoute = { kind: 'manager-content', id: 'conversations:open-web', reference: { id: 'web-chat' } }
  writeStandaloneManagerRoute(fixture.dom.window.sessionStorage, route)
  const manifestScript = fixture.document.createElement('script')
  manifestScript.id = 'cordisx-shell-manifest'
  manifestScript.type = 'application/json'
  manifestScript.textContent = JSON.stringify({
    version: 1,
    profileId: 'default',
    settingsNavigationItems: [{
      id: 'conversations:open-web',
      owner: 'conversations',
      group: 'after-settings',
      navigationGroup: 'collaboration',
      order: 10,
      disabled: false,
      title: '对话',
      description: '',
      pageTitle: '对话',
      pageDescription: '',
      icon: 'host:chat',
      route: { id: 'web-chat' },
    }],
    routes: [{
      id: 'web-chat',
      owner: 'conversations',
      qualifiedId: 'conversations:web-chat',
      path: '/web-chat',
      page: 'web-chat',
      outlet: 'manager.content',
      title: '对话',
      authorized: true,
      valid: true,
    }],
    pages: [{
      id: 'web-chat',
      owner: 'conversations',
      qualifiedId: 'conversations:web-chat',
      title: '对话',
      icon: 'host:chat',
      contentInset: 'none',
    }],
  })
  fixture.document.head.append(manifestScript)
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
    })
    const root = fixture.element('[data-cordisx-manager-startup]')
    expect(root.querySelector('[data-standalone-application="true"]')).not.toBeNull()
    expect(root.querySelector('.cxr-standalone-settings')).toBeNull()
    const appBtn = root.querySelector('[data-application-id="conversations:open-web"]')
    expect(appBtn?.getAttribute('aria-current')).toBe('page')
    expect(root.querySelector('.cxr-main > .cxr-header .cxr-heading')?.textContent).toBe('对话')

    await act(async () => {
      startup!.hydrateShellProjection?.({
        version: 1,
        profileId: 'default',
        settingsNavigationItems: [{
          id: 'conversations:open-web',
          owner: 'conversations',
          group: 'after-settings',
          navigationGroup: 'collaboration',
          order: 10,
          disabled: false,
          title: 'Conversations',
          description: '',
          pageTitle: 'Conversations',
          pageDescription: '',
          icon: 'host:chat',
          route: { id: 'web-chat' },
        }],
        routes: [],
        pages: [],
      })
    })
    expect(root.querySelector('.cxr-main > .cxr-header .cxr-heading')?.textContent).toBe('Conversations')
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})

it('does not expose an unresolved plugin route while starting in en', async () => {
  const fixture = reactManagerFixture()
  fixture.document.documentElement.lang = 'en'
  const route: ManagerRoute = { kind: 'plugin', pluginId: 'example-plugin', page: 'config' }
  writeStandaloneManagerRoute(fixture.dom.window.sessionStorage, route)
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  let adopted: ManagerRoute | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
    })
    const heading = fixture.element('[data-cordisx-manager-startup] .cxr-main > .cxr-header .cxr-heading')
    expect(heading.textContent).toContain('Page')
    expect(heading.textContent).not.toContain('example-plugin')
    await act(async () => {
      startup!.stage(next => adopted = next)
      expect(startup!.connected()).toBe(true)
    })
    expect(adopted).toEqual(route)
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})

it('preserves cached appRailPosition from localStorage on the startup shell frame', async () => {
  const fixture = reactManagerFixture()
  fixture.dom.window.localStorage.setItem(
    'cordisx.manager.ui-preferences.v1',
    JSON.stringify({ appRailPosition: 'top' }),
  )
  let startup: ReturnType<typeof createStandaloneStartup> | undefined
  try {
    await act(async () => {
      startup = createStandaloneStartup(fixture.document)
    })
    const dialog = fixture.element('[data-cordisx-manager-startup] .cxr-dialog')
    expect(dialog.getAttribute('data-nav-position')).toBe('top')
  } finally {
    await act(async () => startup?.dispose())
    await fixture.dispose()
  }
})
