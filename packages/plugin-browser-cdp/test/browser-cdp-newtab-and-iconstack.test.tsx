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

    // 1. Address bar is enabled on New Tab (Path 1), NO manual "自动发现" button exists, and open windows list renders grouped by device (Path 2)
    const urlInput = container.querySelector('.cxb-url-input input') as HTMLInputElement
    expect(urlInput.disabled).toBe(false)
    expect(container.textContent).not.toContain('自动发现本机 Chrome')
    expect(container.querySelector('[data-browser-new-tab="true"]')).not.toBeNull()
    const ghRow = container.querySelector('[data-open-window-item="session:bs-live:t-gh"]') as HTMLButtonElement
    expect(ghRow).not.toBeNull()

    // 2. Clicking an open window attaches directly to existing session/target WITHOUT calling startSession
    await act(async () => {
      ghRow.click()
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

  it('declares supportsDetachHide and only closes the real Chrome CDP target on mode="close", never on mode="hide"', async () => {
    const { createBrowserCdpPaneProvider } = await import('../src/ui/conversation-pane-register.js')
    const closeTarget = vi.fn(async () => [])
    const api = createMockApi({ closeTarget })
    const provider = createBrowserCdpPaneProvider({ apiClient: api })

    expect(provider.supportsDetachHide).toBe(true)
    expect(typeof provider.onClosePane).toBe('function')

    const livePane = {
      paneId: 'pane-live',
      type: 'browser-cdp',
      title: 'GitHub',
      params: { sessionId: 'bs-live', targetId: 't-gh' },
      scope: 'conversation' as const,
    }

    // Hide: leaves the real Chrome tab/window untouched
    await provider.onClosePane?.(livePane, 'hide')
    expect(closeTarget).not.toHaveBeenCalled()

    // Close: closes the real Chrome tab/window via CDP closeTarget
    await provider.onClosePane?.(livePane, 'close')
    expect(closeTarget).toHaveBeenCalledTimes(1)
    expect(closeTarget).toHaveBeenCalledWith('bs-live', 't-gh')

    // New/blank tab without sessionId/targetId is a safe no-op
    closeTarget.mockClear()
    await provider.onClosePane?.(
      { paneId: 'pane-blank', type: 'browser-cdp', title: '新标签页', params: {}, scope: 'conversation' },
      'close',
    )
    expect(closeTarget).not.toHaveBeenCalled()
  })
})
