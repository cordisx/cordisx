// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { PublicBrowserProfile } from '../src/types.js'
import { type BrowserCdpApiClient, BrowserCdpPane } from '../src/ui/index.js'

function createMockApi(overrides: Partial<BrowserCdpApiClient> = {}): BrowserCdpApiClient {
  return {
    listProfiles: vi.fn(async () => ({
      profiles: [],
      lockedIds: [],
      canManagePlatform: true,
      canLaunchPrivileged: true,
      canManageProfiles: true,
      canComment: true,
      canInteract: true,
      meshAttached: true,
      localNodeId: 'node-mac-1',
    })),
    listMeshNodes: vi.fn(async () => [
      { nodeId: 'node-mac-1', displayName: 'MacBook Pro', isSelf: true, health: 'healthy' as const },
      { nodeId: 'node-n37', displayName: 'n37-051-228', isSelf: false, health: 'healthy' as const },
    ]),
    saveProfile: vi.fn(async () => ({ profile: {} as PublicBrowserProfile })),
    deleteProfile: vi.fn(async () => {}),
    setProfileLock: vi.fn(async () => {}),
    discoverLocal: vi.fn(async () => []),
    listOpenWindows: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    startSession: vi.fn(async () => ({
      sessionId: 'bs-1',
      profileId: 'managed-qa',
      profileName: '工作 Chrome',
      mode: 'managed-launch' as const,
      status: 'connected' as const,
      activeTargetId: 't-1',
      activeUrl: 'https://cordisx.dev/app',
      activeTitle: 'CordisX App',
      targetNodeId: 'node-mac-1',
      createdAt: new Date().toISOString(),
    })),
    stopSession: vi.fn(async () => {}),
    listTargets: vi.fn(async () => []),
    createTarget: vi.fn(async () => []),
    activateTarget: vi.fn(async () => []),
    closeTarget: vi.fn(async () => []),
    navigate: vi.fn(async () => ({ activeUrl: 'https://cordisx.dev/app' })),
    setViewport: vi.fn(async () => {}),
    getFavicon: vi.fn(async () => ({
      faviconDataUrl: 'data:image/png;base64,FAVICON_PNG',
      sourceUrl: 'https://cordisx.dev/app',
    })),
    inspectPoint: vi.fn(async () => ({
      tagName: 'div',
      selector: 'div',
      textSnippet: '',
      box: { x: 0, y: 0, width: 10, height: 10 },
      keyStyles: {},
    })),
    captureScreenshot: vi.fn(async () => ({ format: 'png' as const, dataUrl: 'data:image/png;base64,AAA' })),
    interact: vi.fn(async () => {}),
    buildStreamWsUrl: () => 'ws://127.0.0.1/api/browser-cdp/stream',
    ...overrides,
  }
}

describe('BrowserCdpPane composite iconStack, fit-pane ResizeObserver & 2-path New Browser Tab', () => {
  let root: Root
  let container: HTMLElement
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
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
  })

  it('emits 4-layer iconStack for signed-in profiles, omits account layer for incognito, and syncs viewport on ResizeObserver', async () => {
    vi.useFakeTimers()
    let resizeCb: ResizeObserverCallback | undefined
    const OriginalRO = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb
      }
      observe() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver

    try {
      const signedInProfile: PublicBrowserProfile = {
        id: 'managed-qa',
        name: '工作 Chrome',
        mode: 'managed-launch',
        enabled: true,
        hasCdpUrl: false,
        viewportMode: 'fit-pane',
        accountLabel: '工作账号',
        accountAvatarUrl: 'https://avatars.example.com/work.png',
        incognito: false,
        meshAccessLevel: 'interact',
        layer: 'user',
        locked: false,
        overridden: false,
      }
      const anonProfile: PublicBrowserProfile = { ...signedInProfile, id: 'anon-1', incognito: true }
      const api = createMockApi({
        listProfiles: vi.fn(async () => ({
          profiles: [signedInProfile, anonProfile],
          lockedIds: [],
          canManagePlatform: true,
          canLaunchPrivileged: true,
          canManageProfiles: true,
          canComment: true,
          canInteract: true,
          meshAttached: true,
          localNodeId: 'node-mac-1',
        })),
      })
      const updatePaneSignedIn = vi.fn()

      await act(async () => {
        root.render(
          React.createElement(BrowserCdpPane, {
            context: {
              pane: { paneId: 'pane-stack-1', type: 'browser-cdp', title: '浏览器', params: {}, scope: 'conversation' },
              activeConversationId: 'conv-1',
              locale: 'zh-CN',
              updatePane: updatePaneSignedIn,
              closePane: vi.fn(),
              submitReviewComment: vi.fn(async () => {}),
            },
            apiClient: api,
            disableWebSocket: true,
            initialNodes: [{ nodeId: 'node-mac-1', displayName: 'MacBook Pro', isSelf: true }],
            initialProfiles: [signedInProfile],
            initialSession: {
              sessionId: 'bs-stack-1',
              profileId: 'managed-qa',
              profileName: '工作 Chrome',
              mode: 'managed-launch',
              status: 'connected',
              activeTargetId: 't-1',
              activeUrl: 'https://cordisx.dev/app',
              activeTitle: 'CordisX App',
              browserVersion: 'Chrome/136',
              targetNodeId: 'node-mac-1',
              createdAt: new Date().toISOString(),
            },
          }),
        )
      })
      await act(async () => {
        await Promise.resolve()
      })

      const signedInPatch = updatePaneSignedIn.mock.calls.at(-1)?.[0] as {
        iconStack?: Array<{ kind: string; imageUrl?: string; icon?: string }>
      }
      expect(signedInPatch.iconStack?.map(l => l.kind)).toEqual(['favicon', 'account', 'browser', 'device'])
      expect(signedInPatch.iconStack?.[0]?.imageUrl).toBe('data:image/png;base64,FAVICON_PNG')
      expect(signedInPatch.iconStack?.[1]?.imageUrl).toBe('https://avatars.example.com/work.png')
      expect(signedInPatch.iconStack?.[2]?.icon).toBe('chrome')
      expect(signedInPatch.iconStack?.[3]?.icon).toBe('laptop') // Debounced ResizeObserver syncs fit-pane viewport on drag-resize
      ;(api.setViewport as ReturnType<typeof vi.fn>).mockClear()
      await act(async () => {
        resizeCb?.(
          [{ contentRect: { width: 520, height: 680 } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
        vi.advanceTimersByTime(120)
      })
      expect(api.setViewport).toHaveBeenCalledWith(
        'bs-stack-1',
        expect.objectContaining({ mode: 'fit-pane', width: 520, height: 680 }),
      )

      // Incognito profile strictly omits account avatar layer (3 layers: favicon -> browser -> device) & detects Firefox/Safari
      const updatePaneAnon = vi.fn()
      await act(async () => {
        root.render(
          React.createElement(BrowserCdpPane, {
            key: 'incognito-pane',
            context: {
              pane: { paneId: 'pane-stack-2', type: 'browser-cdp', title: '浏览器', params: {}, scope: 'conversation' },
              activeConversationId: 'conv-1',
              locale: 'zh-CN',
              updatePane: updatePaneAnon,
              closePane: vi.fn(),
              submitReviewComment: vi.fn(async () => {}),
            },
            apiClient: api,
            disableWebSocket: true,
            initialNodes: [{ nodeId: 'node-n37', displayName: 'n37-051-228', isSelf: false }],
            initialProfiles: [anonProfile],
            initialSession: {
              sessionId: 'bs-stack-2',
              profileId: 'anon-1',
              profileName: '无痕浏览器',
              mode: 'managed-launch',
              status: 'connected',
              activeTargetId: 't-1',
              activeUrl: 'https://cordisx.dev/app',
              activeTitle: 'CordisX App',
              browserVersion: 'Firefox/134',
              targetNodeId: 'node-n37',
              createdAt: new Date().toISOString(),
            },
          }),
        )
      })
      await act(async () => {
        await Promise.resolve()
      })
      const anonPatch = updatePaneAnon.mock.calls.at(-1)?.[0] as {
        iconStack?: Array<{ kind: string; icon?: string }>
      }
      expect(anonPatch.iconStack?.map(l => l.kind)).toEqual(['favicon', 'browser', 'device'])
      expect(anonPatch.iconStack?.[1]?.icon).toBe('firefox')
      expect(anonPatch.iconStack?.[2]?.icon).toBe('server')
    } finally {
      ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = OriginalRO
      vi.useRealTimers()
    }
  })

  it('renders 2-path New Browser Tab: silent open-windows direct attach + URL bar open without manual discovery button', async () => {
    const openWindows = [
      {
        id: 'session:bs-live:t-gh',
        nodeId: 'node-mac-1',
        nodeLabel: '本机 · MacBook Pro',
        isLocalNode: true,
        browserName: 'Chrome',
        accountLabel: '工作账号',
        sessionId: 'bs-live',
        profileId: 'managed-qa',
        targetId: 't-gh',
        title: 'GitHub - cordisx/cordisx',
        url: 'https://github.com/cordisx/cordisx',
      },
      {
        id: 'discovered:ep-1:t-mdn',
        nodeId: 'node-studio',
        nodeLabel: '远端 · Studio Mac',
        isLocalNode: false,
        browserName: 'Safari',
        accountLabel: '日常浏览器',
        discoveredEndpointId: 'ep-1',
        targetId: 't-mdn',
        title: 'MDN Web Docs',
        url: 'https://developer.mozilla.org/zh-CN/',
      },
    ]
    const api = createMockApi({
      listOpenWindows: vi.fn(async () => openWindows),
      listSessions: vi.fn(async () => [
        {
          sessionId: 'bs-live',
          profileId: 'managed-qa',
          profileName: '工作 Chrome',
          mode: 'managed-launch' as const,
          status: 'connected' as const,
          activeTargetId: 't-gh',
          activeUrl: 'https://github.com/cordisx/cordisx',
          activeTitle: 'GitHub - cordisx/cordisx',
          targetNodeId: 'node-mac-1',
          createdAt: new Date().toISOString(),
        },
      ]),
      activateTarget: vi.fn(async () => [
        {
          targetId: 't-gh',
          type: 'page',
          title: 'GitHub - cordisx/cordisx',
          url: 'https://github.com/cordisx/cordisx',
          active: true,
        },
      ]),
    })
    const updatePane = vi.fn()
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: {
            pane: { paneId: 'pane-newtab', type: 'browser-cdp', title: '新标签页', params: {}, scope: 'conversation' },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane,
            closePane: vi.fn(),
            submitReviewComment: vi.fn(async () => {}),
          },
          apiClient: api,
          disableWebSocket: true,
        }),
      )
    })
    await act(async () => {
      await Promise.resolve()
    })

    // 1. Address bar is enabled on New Tab (Path 1), NO manual "自动发现" button, NO redundant "已打开的窗口" heading,
    //    centered sticky search input, collapsible + draggable device groups, and visual cards with avatar ONLY on right
    const urlInput = container.querySelector('.cxb-url-input input') as HTMLInputElement
    expect(urlInput.disabled).toBe(false)
    expect(container.textContent).not.toContain('自动发现本机 Chrome')
    expect(container.textContent).not.toContain('已打开的窗口')
    expect(container.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()
    expect(container.querySelector('.cxh-sidebar-search-bar.cxb-newtab-search-bar input')).not.toBeNull()
    expect(container.querySelector('.cxb-newtab-row-badge')).toBeNull()
    const ghRow = container.querySelector('[data-open-window-item="session:bs-live:t-gh"]') as HTMLButtonElement
    expect(ghRow).not.toBeNull()
    expect(ghRow.querySelector('.cxb-newtab-thumb')).not.toBeNull()
    expect(ghRow.querySelector('[data-account-avatar="true"]')).not.toBeNull()

    // Collapse + expand device group persists cleanly
    const macGroupToggle = container.querySelector('[data-group-key="node-mac-1"]') as HTMLButtonElement
    await act(async () => {
      macGroupToggle.click()
    })
    expect(container.querySelector('[data-open-window-item="session:bs-live:t-gh"]')).toBeNull()
    await act(async () => {
      macGroupToggle.click()
    })
    const reopenedGhRow = container.querySelector('[data-open-window-item="session:bs-live:t-gh"]') as HTMLButtonElement
    expect(reopenedGhRow).not.toBeNull()

    // 2. Clicking an open window attaches directly to existing session/target WITHOUT calling startSession
    await act(async () => {
      reopenedGhRow.click()
    })
    expect(api.startSession).not.toHaveBeenCalled()
    expect(api.activateTarget).toHaveBeenCalledWith('bs-live', 't-gh')
    expect(updatePane).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'GitHub - cordisx/cordisx',
        params: expect.objectContaining({ sessionId: 'bs-live', targetId: 't-gh' }),
      }),
    )
  })

  it('evaluates per-pane canDetachHide dynamically (ONLY live connected browser tabs, NEVER manage/history/new-tab) and closes real CDP target only on mode="close"', async () => {
    const { createBrowserCdpPaneProvider } = await import('../src/ui/conversation-pane-register.js')
    const closeTarget = vi.fn(async () => [])
    const api = createMockApi({ closeTarget })
    const provider = createBrowserCdpPaneProvider({ apiClient: api })

    expect(provider.supportsDetachHide).toBeUndefined()
    expect(typeof provider.canDetachHide).toBe('function')
    expect(typeof provider.onClosePane).toBe('function')

    const livePane = {
      paneId: 'pane-live',
      type: 'browser-cdp',
      title: 'GitHub',
      params: { sessionId: 'bs-live', targetId: 't-gh', supportsDetachHide: true },
      scope: 'conversation' as const,
    }
    const managePane = {
      paneId: 'pane-manage',
      type: 'browser-cdp',
      title: '账号管理',
      params: { view: 'manage', supportsDetachHide: false },
      scope: 'conversation' as const,
    }
    const managePagesPane = {
      paneId: 'pane-manage-pages',
      type: 'browser-cdp',
      title: '页面管理',
      params: { view: 'manage-pages', supportsDetachHide: false },
      scope: 'conversation' as const,
    }
    const manageAccountsPane = {
      paneId: 'pane-manage-accounts',
      type: 'browser-cdp',
      title: '账号管理',
      params: { view: 'manage-accounts', supportsDetachHide: false },
      scope: 'conversation' as const,
    }
    const manageDevicesPane = {
      paneId: 'pane-manage-devices',
      type: 'browser-cdp',
      title: '设备管理',
      params: { view: 'manage-devices', supportsDetachHide: false },
      scope: 'conversation' as const,
    }
    const historyPane = {
      paneId: 'pane-history',
      type: 'browser-cdp',
      title: '历史记录',
      params: { view: 'history', supportsDetachHide: false },
      scope: 'conversation' as const,
    }
    const blankPane = {
      paneId: 'pane-blank',
      type: 'browser-cdp',
      title: '新标签页',
      params: {},
      scope: 'conversation' as const,
    }

    // Only actively connected browser pages are hideable; manage views, history, and unconnected New Tab are NEVER hideable
    expect(provider.canDetachHide?.(livePane)).toBe(true)
    expect(provider.canDetachHide?.(managePane)).toBe(false)
    expect(provider.canDetachHide?.(managePagesPane)).toBe(false)
    expect(provider.canDetachHide?.(manageAccountsPane)).toBe(false)
    expect(provider.canDetachHide?.(manageDevicesPane)).toBe(false)
    expect(provider.canDetachHide?.(historyPane)).toBe(false)
    expect(provider.canDetachHide?.(blankPane)).toBe(false)

    // Hide: leaves the real Chrome tab/window untouched
    await provider.onClosePane?.(livePane, 'hide')
    expect(closeTarget).not.toHaveBeenCalled()

    // Close: closes the real Chrome tab/window via CDP closeTarget
    await provider.onClosePane?.(livePane, 'close')
    expect(closeTarget).toHaveBeenCalledTimes(1)
    expect(closeTarget).toHaveBeenCalledWith('bs-live', 't-gh')

    // New/blank tab without sessionId/targetId is a safe no-op
    closeTarget.mockClear()
    await provider.onClosePane?.(blankPane, 'close')
    expect(closeTarget).not.toHaveBeenCalled()
  })

  it('supports Chrome-style Zoom (−/100%/+), Fullscreen + Esc exit, and CordisX-internal History submenu & searchable view', async () => {
    const { clearBrowserHistory, loadBrowserHistory, recordBrowserHistory } = await import(
      '../src/ui/browser-history-store.js'
    )
    clearBrowserHistory()
    recordBrowserHistory({
      url: 'https://github.com/cordisx/cordisx',
      title: 'GitHub - cordisx/cordisx',
      deviceLabel: 'MacBook Pro',
      accountLabel: '工作账号',
    })
    expect(loadBrowserHistory()).toHaveLength(1)

    const api = createMockApi()
    const updatePane = vi.fn()
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: {
            pane: { paneId: 'pane-zoom', type: 'browser-cdp', title: 'CordisX', params: {}, scope: 'conversation' },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane,
            closePane: vi.fn(),
            submitReviewComment: vi.fn(async () => {}),
          },
          apiClient: api,
          disableWebSocket: true,
          initialSession: {
            sessionId: 'bs-zoom-1',
            profileId: 'managed-qa',
            profileName: '工作 Chrome',
            mode: 'managed-launch',
            status: 'connected',
            activeTargetId: 't-1',
            activeUrl: 'https://cordisx.dev/docs',
            activeTitle: 'CordisX Docs',
            targetNodeId: 'node-mac-1',
            createdAt: new Date().toISOString(),
          },
        }),
      )
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Visiting activeUrl automatically records into CordisX-internal history store (newest first)
    expect(loadBrowserHistory()[0]?.url).toBe('https://cordisx.dev/docs')

    // Open far-right [⋮] menu -> test Zoom (+ -> 110%, reset -> 100%) + Fullscreen + History submenu
    const menuBtn = container.querySelector('[data-action="browser-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      menuBtn.click()
    })

    const zoomInBtn = document.body.querySelector('[data-action="zoom-in"]') as HTMLButtonElement
    const zoomResetBtn = document.body.querySelector('[data-action="zoom-reset"]') as HTMLButtonElement
    expect(zoomResetBtn.textContent).toBe('100%')
    await act(async () => {
      zoomInBtn.click()
    })
    expect(zoomResetBtn.textContent).toBe('110%')
    expect(api.setViewport).toHaveBeenCalledWith('bs-zoom-1', expect.objectContaining({ pageScaleFactor: 1.1 }))
    expect(updatePane).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ zoomPercent: 110 }) }),
    )

    await act(async () => {
      zoomResetBtn.click()
    })
    expect(zoomResetBtn.textContent).toBe('100%')

    // History cascading submenu shows sticky "全部历史记录" + recent CordisX history items
    const historyTrigger = document.body.querySelector('[data-action="menu-history-trigger"]') as HTMLButtonElement
    await act(async () => {
      historyTrigger.click()
    })
    const historySubmenu = document.body.querySelector('[data-browser-history-submenu="true"]')
    expect(historySubmenu).not.toBeNull()
    expect(historySubmenu?.textContent).toContain('全部历史记录')
    expect(historySubmenu?.textContent).toContain('CordisX Docs')
    expect(historySubmenu?.textContent).toContain('GitHub - cordisx/cordisx')

    // Fullscreen toggle + Escape exits fullscreen
    const fsBtn = document.body.querySelector('[data-action="toggle-fullscreen"]') as HTMLButtonElement
    await act(async () => {
      fsBtn.click()
    })
    const paneEl = container.querySelector('[data-browser-cdp-pane="true"]') as HTMLElement
    expect(paneEl.getAttribute('data-fullscreen')).toBe('true')
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(paneEl.getAttribute('data-fullscreen')).toBe('false')

    // Render searchable view: 'history' and clear history
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          key: 'history-view',
          context: {
            pane: {
              paneId: 'pane-hist',
              type: 'browser-cdp',
              title: '历史记录',
              params: { view: 'history' },
              scope: 'conversation',
            },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane: vi.fn(),
            closePane: vi.fn(),
            submitReviewComment: vi.fn(async () => {}),
          },
          apiClient: api,
          disableWebSocket: true,
        }),
      )
    })
    expect(container.querySelector('[data-browser-history-view="true"]')).not.toBeNull()
    const clearBtn = container.querySelector('[data-action="clear-browser-history"]') as HTMLButtonElement
    await act(async () => {
      clearBtn.click()
    })
    expect(loadBrowserHistory()).toHaveLength(0)
  })

  it('lazy-loads & renders faviconDataUrl (img.cxb-newtab-favicon) and thumbnailDataUrl (img.cxb-newtab-thumb-img) on New Tab cards without retry loops on miss', async () => {
    const openWindows = [
      {
        id: 'session:bs-1:t-hit',
        nodeId: 'node-mac-1',
        nodeLabel: '本机',
        isLocalNode: true,
        browserName: 'Chrome',
        accountLabel: '工作账号',
        sessionId: 'bs-1',
        targetId: 't-hit',
        title: 'GitHub',
        url: 'https://github.com/cordisx/cordisx',
      },
      {
        id: 'session:bs-1:t-miss',
        nodeId: 'node-mac-1',
        nodeLabel: '本机',
        isLocalNode: true,
        browserName: 'Chrome',
        accountLabel: '工作账号',
        sessionId: 'bs-1',
        targetId: 't-miss',
        title: 'Docs Without Thumb',
        url: 'https://docs.example.com/guide',
      },
      {
        id: 'session:bs-1:t-preloaded',
        nodeId: 'node-mac-1',
        nodeLabel: '本机',
        isLocalNode: true,
        browserName: 'Chrome',
        accountLabel: '工作账号',
        sessionId: 'bs-1',
        targetId: 't-preloaded',
        title: 'Preloaded Page',
        url: 'https://preloaded.example.com/',
        faviconDataUrl: 'data:image/png;base64,PRELOADED_FAV',
        thumbnailDataUrl: 'data:image/jpeg;base64,PRELOADED_THUMB',
      },
    ]

    const getFavicon = vi.fn(async (_sessionId: string, targetId?: string) => {
      if (targetId === 't-hit') return { faviconDataUrl: 'data:image/png;base64,LAZY_GH_FAV' }
      if (targetId === 't-miss') return { faviconDataUrl: 'data:image/png;base64,LAZY_DOCS_FAV' }
      return {}
    })
    const getThumbnail = vi.fn(async (_sessionId: string, targetId?: string) => {
      if (targetId === 't-hit') return { thumbnailDataUrl: 'data:image/jpeg;base64,LAZY_GH_THUMB' }
      return {}
    })
    const api = createMockApi({
      listOpenWindows: vi.fn(async () => openWindows),
      getFavicon,
      getThumbnail,
    })

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: {
            pane: {
              paneId: 'pane-lazy-media',
              type: 'browser-cdp',
              title: '新标签页',
              params: {},
              scope: 'conversation',
            },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane: vi.fn(),
            closePane: vi.fn(),
            submitReviewComment: vi.fn(async () => {}),
          },
          apiClient: api,
          disableWebSocket: true,
        }),
      )
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // 1. Lazy-loaded card renders real favicon next to title AND thumbnail in left preview box
    const hitCard = container.querySelector('[data-open-window-item="session:bs-1:t-hit"]') as HTMLButtonElement
    const hitFavicon = hitCard.querySelector('img.cxb-newtab-favicon') as HTMLImageElement | null
    const hitThumb = hitCard.querySelector('img.cxb-newtab-thumb-img') as HTMLImageElement | null
    expect(hitFavicon?.getAttribute('src')).toBe('data:image/png;base64,LAZY_GH_FAV')
    expect(hitThumb?.getAttribute('src')).toBe('data:image/jpeg;base64,LAZY_GH_THUMB')

    // 2. Card whose thumbnail missed uses lazy-loaded favicon in BOTH title row and thumb fallback
    const missCard = container.querySelector('[data-open-window-item="session:bs-1:t-miss"]') as HTMLButtonElement
    expect(missCard.querySelector('img.cxb-newtab-favicon')?.getAttribute('src')).toBe(
      'data:image/png;base64,LAZY_DOCS_FAV',
    )
    expect(missCard.querySelector('img.cxb-newtab-thumb-img')).toBeNull()
    expect(missCard.querySelector('img.cxb-newtab-thumb-icon')?.getAttribute('src')).toBe(
      'data:image/png;base64,LAZY_DOCS_FAV',
    )

    // 3. Preloaded card uses backend-provided favicon & thumbnail without extra API calls
    const preloadedCard = container.querySelector(
      '[data-open-window-item="session:bs-1:t-preloaded"]',
    ) as HTMLButtonElement
    expect(preloadedCard.querySelector('img.cxb-newtab-favicon')?.getAttribute('src')).toBe(
      'data:image/png;base64,PRELOADED_FAV',
    )
    expect(preloadedCard.querySelector('img.cxb-newtab-thumb-img')?.getAttribute('src')).toBe(
      'data:image/jpeg;base64,PRELOADED_THUMB',
    )

    // 4. Each missing window was fetched exactly once (ZERO retry loop on miss, ZERO calls for preloaded card)
    expect(getFavicon).toHaveBeenCalledTimes(2)
    expect(getFavicon).toHaveBeenCalledWith('bs-1', 't-hit')
    expect(getFavicon).toHaveBeenCalledWith('bs-1', 't-miss')
    expect(getThumbnail).toHaveBeenCalledTimes(2)
    expect(getThumbnail).toHaveBeenCalledWith('bs-1', 't-hit')
    expect(getThumbnail).toHaveBeenCalledWith('bs-1', 't-miss')
  })
})
