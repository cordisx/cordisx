// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import { CdpClient } from '../src/cdp-client.js'
import { enumerateOpenBrowserWindows } from '../src/open-windows.js'
import type { ConversationPaneRenderContext, PublicOpenBrowserWindow } from '../src/types.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpNewTabView } from '../src/ui/BrowserCdpInteractBar.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import {
  BrowserPagesSidebar,
  type BrowserPagesSidebarMode,
  COMPACT_HOVER_CLOSE_DELAY_MS,
  COMPACT_HOVER_OPEN_DELAY_MS,
  PAGES_SIDEBAR_MODE_STORAGE_KEY,
} from '../src/ui/BrowserPagesSidebar.js'
import { createBrowserCdpPaneProvider } from '../src/ui/conversation-pane-register.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('Multi-window CDP grouping (#1892) & 3-mode non-squeezing BrowserPagesSidebar (#1897/#1898/#1901)', () => {
  let container: HTMLElement
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    window.localStorage.removeItem(PAGES_SIDEBAR_MODE_STORAGE_KEY)
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    container = document.getElementById('root')!
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    document.body.innerHTML = ''
    window.localStorage.removeItem(PAGES_SIDEBAR_MODE_STORAGE_KEY)
  })

  it('resolves browserWindowId via CDP Browser.getWindowForTarget with safe fallback and propagates into open-windows', async () => {
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>(resolve => wss.once('listening', resolve))
    const { port } = wss.address() as AddressInfo

    wss.on('connection', ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
        if (msg.method === 'Target.getTargets') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                targetInfos: [
                  { targetId: 't-1', type: 'page', title: 'GitHub', url: 'https://github.com/' },
                  { targetId: 't-2', type: 'page', title: 'MDN', url: 'https://developer.mozilla.org/' },
                  { targetId: 't-3', type: 'page', title: 'NoWindow', url: 'https://example.com/' },
                ],
              },
            }),
          )
          return
        }
        if (msg.method === 'Browser.getWindowForTarget') {
          if (msg.params?.targetId === 't-1') {
            ws.send(JSON.stringify({ id: msg.id, result: { windowId: 101 } }))
            return
          }
          if (msg.params?.targetId === 't-2') {
            ws.send(JSON.stringify({ id: msg.id, result: { windowId: 202 } }))
            return
          }
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'No window for target' } }))
          return
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }))
      })
    })

    const client = new CdpClient(`ws://127.0.0.1:${port}/devtools/browser/test`)
    try {
      await client.connect()
      const targets = await client.listTargets('t-1')
      expect(targets.map(t => ({ id: t.targetId, win: t.browserWindowId }))).toEqual([
        { id: 't-1', win: 101 },
        { id: 't-2', win: 202 },
        { id: 't-3', win: undefined },
      ])

      const windows = await enumerateOpenBrowserWindows({
        sessions: [
          {
            sessionId: 'bs-win',
            profileId: 'local-chrome-discover',
            profileName: '本机 Chrome',
            status: 'connected',
            activeTargetId: 't-1',
            listTargets: activeId => client.listTargets(activeId),
          },
        ],
        localNodeId: 'self',
        allowLocalDiscovery: false,
        discoverFn: async () => [],
        cacheDiscovered: () => {},
        fetchFn: vi.fn() as unknown as typeof fetch,
      })
      expect(windows.map(w => ({ targetId: w.targetId, browserWindowId: w.browserWindowId }))).toEqual([
        { targetId: 't-1', browserWindowId: 101 },
        { targetId: 't-2', browserWindowId: 202 },
        { targetId: 't-3', browserWindowId: undefined },
      ])
    } finally {
      await client.close()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
  })

  it('auto-flattens launch targets when <= 1 window and emits subgroupId/subgroupTitle (窗口 1 / 窗口 2) when >= 2 windows', async () => {
    const singleWindowList: readonly PublicOpenBrowserWindow[] = [
      {
        id: 'w-1',
        nodeId: 'self',
        nodeLabel: '本机',
        isLocalNode: true,
        browserName: 'Google Chrome',
        sessionId: 'bs-1',
        targetId: 't-1',
        browserWindowId: 10,
        title: 'Tab A',
        url: 'https://a.example.com/',
      },
      {
        id: 'w-2',
        nodeId: 'self',
        nodeLabel: '本机',
        isLocalNode: true,
        browserName: 'Google Chrome',
        sessionId: 'bs-1',
        targetId: 't-2',
        browserWindowId: 10,
        title: 'Tab B',
        url: 'https://b.example.com/',
      },
    ]

    const providerSingle = createBrowserCdpPaneProvider({
      apiClient: { listOpenWindows: vi.fn(async () => singleWindowList) } as unknown as BrowserCdpApiClient,
    })
    const singleGroups = await providerSingle.listLaunchTargets?.({ locale: 'zh-CN' })
    expect(singleGroups).toHaveLength(1)
    expect(singleGroups?.[0]?.items.every(i => i.subgroupId === undefined && i.subgroupTitle === undefined)).toBe(true)

    const multiWindowList: readonly PublicOpenBrowserWindow[] = [
      ...singleWindowList,
      {
        id: 'w-3',
        nodeId: 'self',
        nodeLabel: '本机',
        isLocalNode: true,
        browserName: 'Google Chrome',
        sessionId: 'bs-1',
        targetId: 't-3',
        browserWindowId: 20,
        title: 'Tab C',
        url: 'https://c.example.com/',
      },
    ]

    const providerMulti = createBrowserCdpPaneProvider({
      apiClient: { listOpenWindows: vi.fn(async () => multiWindowList) } as unknown as BrowserCdpApiClient,
    })
    const multiGroups = await providerMulti.listLaunchTargets?.({ locale: 'zh-CN' })
    expect(multiGroups).toHaveLength(1)
    expect(multiGroups?.[0]?.items.map(i => ({ id: i.title, sub: i.subgroupId, title: i.subgroupTitle }))).toEqual([
      { id: 'Tab A', sub: 'window:10', title: '窗口 1' },
      { id: 'Tab B', sub: 'window:10', title: '窗口 1' },
      { id: 'Tab C', sub: 'window:20', title: '窗口 2' },
    ])

    // BrowserCdpNewTabView also flattens 1 window and shows collapsible window sub-headers for 2 windows
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpNewTabView, {
          zh: true,
          openWindows: singleWindowList,
          connecting: false,
          onAttachWindow: vi.fn(),
        }),
      )
    })
    expect(container.querySelectorAll('[data-window-subgroup]')).toHaveLength(0)

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpNewTabView, {
          zh: true,
          openWindows: multiWindowList,
          connecting: false,
          onAttachWindow: vi.fn(),
        }),
      )
    })
    const subgroups = container.querySelectorAll('[data-window-subgroup]')
    expect(subgroups).toHaveLength(2)
    expect(subgroups[0]?.textContent).toContain('窗口 1')
    expect(subgroups[1]?.textContent).toContain('窗口 2')
    const toggleBtn = subgroups[0]?.querySelector('[data-action="toggle-window-subgroup"]') as HTMLButtonElement
    await act(async () => {
      toggleBtn.click()
    })
    expect(subgroups[0]?.getAttribute('data-collapsed')).toBe('true')
  })

  it('supports compact non-squeezing hover overlay, expanded search/grouping/switch/close/new, and hidden mode via [⋮] menu', async () => {
    const onSelectPage = vi.fn()
    const onClosePage = vi.fn()
    const onNewPage = vi.fn()
    let currentMode: BrowserPagesSidebarMode = 'compact'
    const onModeChange = vi.fn((next: BrowserPagesSidebarMode) => {
      currentMode = next
    })

    const twoWindowPages = [
      {
        id: 'bs-1:t-1',
        title: 'GitHub Dashboard',
        url: 'https://github.com/',
        sessionId: 'bs-1',
        targetId: 't-1',
        browserWindowId: 11,
        active: true,
      },
      {
        id: 'bs-1:t-2',
        title: 'MDN Docs',
        url: 'https://developer.mozilla.org/',
        sessionId: 'bs-1',
        targetId: 't-2',
        browserWindowId: 11,
      },
      {
        id: 'bs-1:t-3',
        title: 'CordisX Local',
        url: 'http://127.0.0.1:57870/',
        sessionId: 'bs-1',
        targetId: 't-3',
        browserWindowId: 22,
      },
    ]

    // 1. Compact mode: fixed outer rail (`data-sidebar-mode="compact"`) NEVER changes width class on hover;
    //    hovering the inner panel activates `data-hover-expanded="true"` overlay without squeezing canvas!
    await act(async () => {
      root.render(
        React.createElement(BrowserPagesSidebar, {
          zh: true,
          mode: currentMode,
          pages: twoWindowPages,
          activePageId: 'bs-1:t-1',
          onModeChange,
          onSelectPage,
          onClosePage,
          onNewPage,
        }),
      )
    })

    const outerRail = container.querySelector('.cxb-pages-rail') as HTMLElement
    const panel = container.querySelector('[data-pages-rail-panel="true"]') as HTMLElement
    expect(outerRail.getAttribute('data-sidebar-mode')).toBe('compact')
    expect(panel.getAttribute('data-hover-expanded')).toBe('false')

    // Verify CSS contract guarantees fixed 48px outer rail (8px inset + 8px row pad = 16.0px canonical icon axis;
    // 16px + 16px icon + 16px = 48px), absolute overlay panel (zero canvas squeeze!), single-source-of-truth
    // [data-hover-expanded="true"] widening, and compact icon-only segmented sidebar-mode pills in [⋮] popover
    const sidebarCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-sidebar.css'), 'utf8')
    expect(sidebarCss).toContain('.cxb-pages-rail[data-sidebar-mode="compact"] {\n  flex: 0 0 48px;\n  width: 48px;')
    expect(sidebarCss).toContain('padding: 6px 8px;')
    expect(sidebarCss).toContain('position: absolute;')
    expect(sidebarCss).toContain('width: 212px;')
    expect(sidebarCss).not.toContain('.cxb-pages-rail-panel:hover')
    expect(sidebarCss).not.toContain('.cxb-pages-rail-panel:focus-within')
    expect(sidebarCss).toContain('[data-browser-settings-popover="true"] .cxb-browser-menu')
    expect(sidebarCss).toContain('min-width: 244px;')
    expect(sidebarCss).toContain('white-space: nowrap;')

    // Hover-intent debounce: quick < 240ms brush & pointer-pressed drag do NOT expand;
    // intentional >= 240ms hover expands cleanly, and leaving honors 150ms close grace delay!
    vi.useFakeTimers()
    try {
      // Accidental quick brush (< 240ms) -> stays compact
      await act(async () => {
        panel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, buttons: 0 }))
        vi.advanceTimersByTime(COMPACT_HOVER_OPEN_DELAY_MS - 80)
        panel.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
        vi.advanceTimersByTime(COMPACT_HOVER_OPEN_DELAY_MS)
      })
      expect(panel.getAttribute('data-hover-expanded')).toBe('false')

      // Dragging splitter across rail with mouse button pressed (`buttons: 1`) -> stays compact
      await act(async () => {
        panel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, buttons: 1 }))
        vi.advanceTimersByTime(COMPACT_HOVER_OPEN_DELAY_MS + 60)
      })
      expect(panel.getAttribute('data-hover-expanded')).toBe('false')
      await act(async () => {
        panel.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
      })

      // Intentional hover (>= 240ms) -> overlay expands while outer rail stays compact
      await act(async () => {
        panel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, buttons: 0 }))
        vi.advanceTimersByTime(COMPACT_HOVER_OPEN_DELAY_MS - 10)
      })
      expect(panel.getAttribute('data-hover-expanded')).toBe('false')
      await act(async () => {
        vi.advanceTimersByTime(20)
      })
      expect(outerRail.getAttribute('data-sidebar-mode')).toBe('compact')
      expect(panel.getAttribute('data-hover-expanded')).toBe('true')
      expect(panel.querySelector('[data-action="filter-pages-input"]')).not.toBeNull()

      // Brief leave (< 150ms) and re-enter cancels collapse so expanded panel stays steady
      await act(async () => {
        panel.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
        vi.advanceTimersByTime(COMPACT_HOVER_CLOSE_DELAY_MS - 50)
      })
      expect(panel.getAttribute('data-hover-expanded')).toBe('true')
      await act(async () => {
        panel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, buttons: 0 }))
        vi.advanceTimersByTime(COMPACT_HOVER_CLOSE_DELAY_MS + 50)
      })
      expect(panel.getAttribute('data-hover-expanded')).toBe('true')

      // Full mouse leave (>= 150ms) -> collapses overlay cleanly back to compact rail
      await act(async () => {
        panel.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
        vi.advanceTimersByTime(COMPACT_HOVER_CLOSE_DELAY_MS + 10)
      })
      expect(panel.getAttribute('data-hover-expanded')).toBe('false')
    } finally {
      vi.useRealTimers()
    }

    // Clicking search button in compact mode auto-expands to 'expanded'
    const compactSearchBtn = panel.querySelector('[data-action="sidebar-compact-search"]') as HTMLButtonElement
    expect(compactSearchBtn).not.toBeNull()
    await act(async () => {
      compactSearchBtn.click()
    })
    expect(onModeChange).toHaveBeenCalledWith('expanded')

    // 2. Expanded mode with 2 windows: collapsible window groups, search filtering, active pill, switch, close, new
    await act(async () => {
      root.render(
        React.createElement(BrowserPagesSidebar, {
          zh: true,
          mode: 'expanded',
          pages: twoWindowPages,
          activePageId: 'bs-1:t-1',
          onModeChange,
          onSelectPage,
          onClosePage,
          onNewPage,
        }),
      )
    })

    const windowGroups = container.querySelectorAll('[data-page-window-group]')
    expect(windowGroups).toHaveLength(2)
    expect(windowGroups[0]?.textContent).toContain('窗口 1')
    expect(windowGroups[1]?.textContent).toContain('窗口 2')

    // Active highlight pill on active page
    expect(container.querySelector('[data-page-option="bs-1:t-1"]')?.getAttribute('data-selected')).toBe('true')
    expect(container.querySelector('[data-page-option="bs-1:t-2"]')?.getAttribute('data-selected')).toBe('false')

    // Clicking close [×] calls onClosePage WITHOUT triggering onSelectPage
    const closeBtn = container.querySelector(
      '[data-action="close-page-option"][data-page-id="bs-1:t-2"]',
    ) as HTMLButtonElement
    await act(async () => {
      closeBtn.click()
    })
    expect(onClosePage).toHaveBeenCalledWith(twoWindowPages[1])
    expect(onSelectPage).not.toHaveBeenCalled()

    // Clicking another page calls onSelectPage
    const mdnBtn = container.querySelector('[data-page-option="bs-1:t-2"]') as HTMLButtonElement
    await act(async () => {
      mdnBtn.click()
    })
    expect(onSelectPage).toHaveBeenCalledWith(twoWindowPages[1])

    // Live search filters pages
    const searchInput = container.querySelector('.cxb-vtab-search-input input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, 'CordisX')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('[data-page-option]')).toHaveLength(1)
    expect(container.querySelector('[data-page-option="bs-1:t-3"]')).not.toBeNull()

    // Bottom `+ 新建页面` button triggers onNewPage
    const newPageBtn = container.querySelector('[data-action="sidebar-new-page"]') as HTMLButtonElement
    await act(async () => {
      newPageBtn.click()
    })
    expect(onNewPage).toHaveBeenCalledTimes(1)

    // 3. Single-window pages render flat with ZERO [data-page-window-group]
    await act(async () => {
      root.render(
        React.createElement(BrowserPagesSidebar, {
          zh: true,
          mode: 'expanded',
          pages: twoWindowPages.slice(0, 2),
          activePageId: 'bs-1:t-1',
          onModeChange,
          onSelectPage,
          onClosePage,
          onNewPage,
        }),
      )
    })
    expect(container.querySelectorAll('[data-page-window-group]')).toHaveLength(0)

    // 4. Inside BrowserCdpPane: switching 展开 / 压缩 / 隐藏 via top-right [⋮] menu (including un-hiding from hidden!)
    const paneApi = {
      listProfiles: vi.fn(async () => ({
        profiles: [],
        lockedIds: [],
        canManagePlatform: true,
        canLaunchPrivileged: true,
        canManageProfiles: true,
        canComment: true,
        canInteract: true,
        meshAttached: false,
      })),
      listMeshNodes: vi.fn(async () => [{ nodeId: 'self', displayName: '本机', isSelf: true }]),
      listOpenWindows: vi.fn(async () => []),
      listSessions: vi.fn(async () => []),
      listTargets: vi.fn(async () => [
        { targetId: 't-1', type: 'page', title: 'GitHub', url: 'https://github.com/', active: true },
      ]),
      createTarget: vi.fn(async () => [
        { targetId: 't-1', type: 'page', title: 'GitHub', url: 'https://github.com/' },
        { targetId: 't-2', type: 'page', title: 'New Tab', url: 'about:blank', active: true },
      ]),
      activateTarget: vi.fn(async () => []),
      closeTarget: vi.fn(async () => []),
      navigate: vi.fn(async () => ({ activeUrl: 'https://github.com/' })),
      setViewport: vi.fn(async () => {}),
      getFavicon: vi.fn(async () => ({})),
      interact: vi.fn(async () => {}),
      buildStreamWsUrl: () => 'ws://127.0.0.1/stream',
    } as unknown as BrowserCdpApiClient

    const ctx: ConversationPaneRenderContext = {
      pane: { paneId: 'p-sidebar', type: 'browser-cdp', title: 'GitHub', params: {}, scope: 'conversation' },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'pane-sidebar-modes',
          context: ctx,
          apiClient: paneApi,
          disableWebSocket: true,
          initialSession: {
            sessionId: 'bs-1',
            profileId: 'local-chrome-discover',
            profileName: '本机 Chrome',
            mode: 'auto-discover',
            status: 'connected',
            activeTargetId: 't-1',
            activeUrl: 'https://github.com/',
            activeTitle: 'GitHub',
            createdAt: new Date().toISOString(),
          },
        }),
      )
    })

    // Default is 'compact'
    expect(container.querySelector('[data-browser-pages-sidebar="true"]')?.getAttribute('data-sidebar-mode')).toBe(
      'compact',
    )

    // Open top-right [⋮] menu -> click 隐藏 -> sidebar completely disappears & persisted
    const settingsBtn = container.querySelector('[data-action="browser-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      settingsBtn.click()
    })
    const hideBtn = document.body.querySelector('[data-action="sidebar-mode-hidden"]') as HTMLButtonElement
    expect(hideBtn).not.toBeNull()
    await act(async () => {
      hideBtn.click()
    })
    expect(container.querySelector('[data-browser-pages-sidebar="true"]')).toBeNull()
    expect(window.localStorage.getItem(PAGES_SIDEBAR_MODE_STORAGE_KEY)).toBe('hidden')

    // Un-hide back to 展开 via [⋮] menu!
    const expandBtn = document.body.querySelector('[data-action="sidebar-mode-expanded"]') as HTMLButtonElement
    await act(async () => {
      expandBtn.click()
    })
    expect(container.querySelector('[data-browser-pages-sidebar="true"]')?.getAttribute('data-sidebar-mode')).toBe(
      'expanded',
    )
    expect(window.localStorage.getItem(PAGES_SIDEBAR_MODE_STORAGE_KEY)).toBe('expanded')
  })
})
