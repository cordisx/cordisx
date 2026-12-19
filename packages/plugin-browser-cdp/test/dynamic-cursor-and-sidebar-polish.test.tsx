// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import { ALLOWED_BROWSER_CURSORS, sanitizeRemoteCursor } from '../src/cursor-utils.js'
import { attachBrowserCdpWebSocket } from '../src/http-routes.js'
import { BrowserCdpSessionService } from '../src/session-service.js'
import { reconcileStableTargetOrder } from '../src/target-order.js'
import type { ConversationPaneRenderContext, PublicBrowserProfile, PublicBrowserSessionSummary } from '../src/types.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpNewTabView } from '../src/ui/BrowserCdpInteractBar.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import { BrowserCdpToolbar } from '../src/ui/BrowserCdpToolbar.js'
import { BrowserPagesSidebar, PAGES_SIDEBAR_MODE_STORAGE_KEY } from '../src/ui/BrowserPagesSidebar.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FULL_POLICY = { isAdmin: true, can: () => true }

describe('Dynamic remote cursor, BrowserPagesSidebar 2-row/56px alignment, favicons, stable order & toolbar icons', () => {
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
    vi.restoreAllMocks()
  })

  it('sanitizes remote cursors against strict allowlist and removes hardcoded cursor: pointer on interact stage', () => {
    for (const allowed of ALLOWED_BROWSER_CURSORS) {
      expect(sanitizeRemoteCursor(allowed)).toBe(allowed)
      expect(sanitizeRemoteCursor(`  ${allowed.toUpperCase()}  `)).toBe(allowed)
    }
    expect(sanitizeRemoteCursor('url("https://evil.example/a.cur"), pointer')).toBe('pointer')
    expect(sanitizeRemoteCursor('url("https://evil.example/a.cur"), grab')).toBe('grab')
    expect(sanitizeRemoteCursor('url("https://evil.example/a.cur")')).toBe('default')
    expect(sanitizeRemoteCursor('auto')).toBe('default')
    expect(sanitizeRemoteCursor('pointer; background: red')).toBe('default')
    expect(sanitizeRemoteCursor(null)).toBe('default')
    expect(sanitizeRemoteCursor(123)).toBe('default')

    const css = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')
    expect(css).toContain('.cxb-stage[data-mode="interact"] {\n  cursor: default;')
    expect(css).not.toContain('.cxb-stage[data-mode="interact"] {\n  cursor: pointer;')
    expect(css).toContain('.cxb-stage[data-mode="review"] {\n  cursor: crosshair;')
  })

  it('evaluates remote cursor over /api/browser-cdp/stream WS and emits { type: "cursor" } ONLY when changed', async () => {
    let cursorResponse = 'pointer'
    const cdpWss = new WebSocketServer({ port: 0 })
    await new Promise<void>(resolve => cdpWss.once('listening', resolve))
    const cdpPort = (cdpWss.address() as AddressInfo).port

    cdpWss.on('connection', ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string }
        if (msg.method === 'Target.getTargets') {
          ws.send(JSON.stringify({
            id: msg.id,
            result: { targetInfos: [{ targetId: 't-1', type: 'page', title: 'Demo', url: 'https://demo.test/' }] },
          }))
          return
        }
        if (msg.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'cdp-s1' } }))
          return
        }
        if (msg.method === 'Runtime.evaluate') {
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value: cursorResponse } } }))
          return
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }))
      })
    })

    const service = new BrowserCdpSessionService({
      discoverFn: async () => [],
      fetchFn: vi.fn() as unknown as typeof fetch,
    })
    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    const httpPort = (httpServer.address() as AddressInfo).port

    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({
        principal: { accountId: 'owner', role: 'admin' },
        policy: FULL_POLICY,
      }),
    })

    try {
      await service.profileStore.upsertProfile({
        accountId: 'owner',
        layer: 'user',
        profile: {
          id: 'manual-cursor',
          name: 'Chrome Cursor Test',
          mode: 'manual-cdp',
          enabled: true,
          cdpUrl: `ws://127.0.0.1:${cdpPort}/devtools/browser/test`,
        },
        policy: FULL_POLICY,
      })
      const session = await service.startSession({
        accountId: 'owner',
        policy: FULL_POLICY,
        profileId: 'manual-cursor',
      })

      const clientWs = new WebSocket(
        `ws://127.0.0.1:${httpPort}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1`,
      )
      await new Promise<void>(resolve => clientWs.once('open', resolve))

      const cursorEvents: string[] = []
      clientWs.on('message', raw => {
        const parsed = JSON.parse(String(raw)) as { type?: string; cursor?: string }
        if (parsed.type === 'cursor' && parsed.cursor) cursorEvents.push(parsed.cursor)
      })

      // 1. First hover -> 'pointer' emitted
      clientWs.send(JSON.stringify({ type: 'hover', x: 120, y: 80 }))
      await new Promise(r => setTimeout(r, 80))
      expect(cursorEvents).toEqual(['pointer'])

      // 2. Second hover still 'pointer' -> ZERO duplicate message emitted!
      clientWs.send(JSON.stringify({ type: 'hover', x: 125, y: 82 }))
      await new Promise(r => setTimeout(r, 80))
      expect(cursorEvents).toEqual(['pointer'])

      // 3. Hover over text input -> 'text' emitted
      cursorResponse = 'text'
      clientWs.send(JSON.stringify({ type: 'hover', x: 240, y: 150 }))
      await new Promise(r => setTimeout(r, 80))
      expect(cursorEvents).toEqual(['pointer', 'text'])

      // 4. Malicious / non-allowlisted cursor value -> sanitized to 'default'
      cursorResponse = 'url(https://evil.example/c.png)'
      clientWs.send(JSON.stringify({ type: 'hover', x: 10, y: 10 }))
      await new Promise(r => setTimeout(r, 80))
      expect(cursorEvents).toEqual(['pointer', 'text', 'default'])

      clientWs.close()
    } finally {
      await wsController.close()
      await service.close()
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
      await new Promise<void>(resolve => cdpWss.close(() => resolve()))
    }
  })

  it('applies WS { type: "cursor" } on BrowserCdpPane canvas, throttles WS hover, and preserves crosshair in annotate mode', async () => {
    const sentMessages: string[] = []
    let socketInstance: {
      readyState: number
      send: (data: string) => void
      close: () => void
      onmessage: ((ev: { data: string }) => void) | null
      onclose: (() => void) | null
      onerror: (() => void) | null
    } | null = null

    class FakeBrowserWebSocket {
      static readonly OPEN = 1
      readonly OPEN = 1
      readyState = 1
      onmessage: ((ev: { data: string }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(_url: string) {
        socketInstance = this
      }
      send(data: string) {
        sentMessages.push(data)
      }
      close() {
        this.readyState = 3
      }
    }

    const origWs = globalThis.WebSocket
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeBrowserWebSocket

    const interactSpy = vi.fn(async () => {})
    const api = {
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
        { targetId: 't-1', type: 'page', title: 'Docs', url: 'https://docs.example.com/', active: true },
      ]),
      createTarget: vi.fn(async () => []),
      activateTarget: vi.fn(async () => []),
      closeTarget: vi.fn(async () => []),
      navigate: vi.fn(async () => ({ activeUrl: 'https://docs.example.com/' })),
      setViewport: vi.fn(async () => {}),
      getFavicon: vi.fn(async () => ({})),
      interact: interactSpy,
      buildStreamWsUrl: () => 'ws://127.0.0.1/api/browser-cdp/stream?sessionId=bs-cursor',
    } as unknown as BrowserCdpApiClient

    const ctx: ConversationPaneRenderContext = {
      pane: { paneId: 'p-cursor', type: 'browser-cdp', title: 'Docs', params: {}, scope: 'conversation' },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    try {
      await act(async () => {
        root.render(
          React.createElement(BrowserCdpPane, {
            context: ctx,
            apiClient: api,
            disableWebSocket: false,
            initialSession: {
              sessionId: 'bs-cursor',
              profileName: 'Chrome',
              mode: 'auto-discover',
              status: 'connected',
              activeTargetId: 't-1',
              activeUrl: 'https://docs.example.com/',
              activeTitle: 'Docs',
              createdAt: new Date().toISOString(),
            },
            initialTargets: [
              { targetId: 't-1', type: 'page', title: 'Docs', url: 'https://docs.example.com/', active: true },
            ],
          }),
        )
      })

      const stage = container.querySelector('.cxb-stage') as HTMLDivElement
      const canvas = container.querySelector('canvas.cxb-canvas') as HTMLCanvasElement
      expect(canvas.style.cursor).toBe('default')

      // Mock stage bounding rect so pointer coordinates land inside painted viewport
      vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 1280,
        bottom: 800,
        width: 1280,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })

      // Pointermove sends lightweight WS hover message and NEVER spams HTTP api.interact!
      await act(async () => {
        stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 300, clientY: 200 }))
      })
      expect(interactSpy).not.toHaveBeenCalled()
      expect(sentMessages.some(m => m.includes('"type":"hover"'))).toBe(true)

      // Incoming WS cursor update applies to canvas
      await act(async () => {
        socketInstance?.onmessage?.({ data: JSON.stringify({ type: 'cursor', cursor: 'pointer' }) })
      })
      expect(canvas.style.cursor).toBe('pointer')
      expect(canvas.getAttribute('data-remote-cursor')).toBe('pointer')

      await act(async () => {
        socketInstance?.onmessage?.({ data: JSON.stringify({ type: 'cursor', cursor: 'text' }) })
      })
      expect(canvas.style.cursor).toBe('text')

      // Switching to annotate mode ALWAYS forces 'crosshair' precedence on canvas!
      const annotateBtn = container.querySelector('[data-action="toggle-annotate-mode"]') as HTMLButtonElement
      await act(async () => {
        annotateBtn.click()
      })
      expect(canvas.style.cursor).toBe('crosshair')
      expect(canvas.getAttribute('data-remote-cursor')).toBe('crosshair')

      // Switching back to interact mode restores default/remote cursor
      await act(async () => {
        annotateBtn.click()
      })
      expect(canvas.style.cursor).toBe('default')
    } finally {
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs
    }
  })

  it('enforces 2-row top header in BOTH compact and expanded modes, 56px/12px alignment, and all-tab favicon lazy-loading + same-origin 0ms cache hit', async () => {
    const pages = [
      {
        id: 'bs-1:t-1',
        title: 'GitHub Repo',
        url: 'https://github.com/cordisx/cordisx',
        sessionId: 'bs-1',
        targetId: 't-1',
        active: true,
      },
      {
        id: 'bs-1:t-2',
        title: 'GitHub PRs',
        url: 'https://github.com/cordisx/cordisx/pulls',
        sessionId: 'bs-1',
        targetId: 't-2',
      },
    ]

    for (const mode of ['compact', 'expanded'] as const) {
      await act(async () => {
        root.render(
          React.createElement(BrowserPagesSidebar, {
            zh: true,
            mode,
            pages,
            activePageId: 'bs-1:t-1',
            onModeChange: vi.fn(),
            onSelectPage: vi.fn(),
            onNewPage: vi.fn(),
          }),
        )
      })
      const head = container.querySelector('.cxb-pages-sidebar-head')!
      expect(head.getAttribute('data-sidebar-head-rows')).toBe('2')
      expect(head.querySelector('[data-sidebar-head-row="toggle"]')).not.toBeNull()
      expect(head.querySelector('[data-sidebar-head-row="search"]')).not.toBeNull()
    }

    // All-tab favicon lazy loading + same-origin 0ms cache hit + no retry on miss
    const githubIcon = 'data:image/png;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    const mdnIcon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwHw'
    const getFavicon = vi.fn(async (_sid: string, targetId?: string) => {
      if (targetId === 't-1') return { faviconDataUrl: githubIcon, sourceUrl: 'https://github.com/cordisx/cordisx' }
      if (targetId === 't-3') return { faviconDataUrl: mdnIcon, sourceUrl: 'https://developer.mozilla.org/en-US/' }
      return {} // miss on t-4 -> should NEVER retry
    })

    const api = {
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
      listTargets: vi.fn(async () => []),
      createTarget: vi.fn(async () => []),
      activateTarget: vi.fn(async () => []),
      closeTarget: vi.fn(async () => []),
      navigate: vi.fn(async () => ({})),
      setViewport: vi.fn(async () => {}),
      getFavicon,
      interact: vi.fn(async () => {}),
      buildStreamWsUrl: () => 'ws://127.0.0.1/stream',
    } as unknown as BrowserCdpApiClient

    const ctx: ConversationPaneRenderContext = {
      pane: { paneId: 'p-fav', type: 'browser-cdp', title: 'GitHub', params: {}, scope: 'conversation' },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane: vi.fn(),
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: ctx,
          apiClient: api,
          disableWebSocket: true,
          initialSession: {
            sessionId: 'bs-fav',
            profileName: 'Chrome',
            mode: 'auto-discover',
            status: 'connected',
            activeTargetId: 't-1',
            activeUrl: 'https://github.com/cordisx/cordisx',
            activeTitle: 'GitHub Repo',
            createdAt: new Date().toISOString(),
          },
          initialTargets: [
            {
              targetId: 't-1',
              type: 'page',
              title: 'GitHub Repo',
              url: 'https://github.com/cordisx/cordisx',
              active: true,
            },
            { targetId: 't-2', type: 'page', title: 'GitHub PRs', url: 'https://github.com/cordisx/cordisx/pulls' },
            { targetId: 't-3', type: 'page', title: 'MDN Docs', url: 'https://developer.mozilla.org/en-US/' },
            { targetId: 't-4', type: 'page', title: 'No Icon Site', url: 'https://noicon.example.org/' },
          ],
        }),
      )
    })
    await act(async () => {
      await new Promise(r => setTimeout(r, 30))
    })

    // Active tab t-1 AND non-active same-origin sibling t-2 BOTH display githubIcon (0ms cache hit for t-2!)
    const t1Img = container.querySelector('[data-page-option="bs-fav:t-1"] img.cxb-vtab-favicon') as HTMLImageElement
    const t2Img = container.querySelector('[data-page-option="bs-fav:t-2"] img.cxb-vtab-favicon') as HTMLImageElement
    const t3Img = container.querySelector('[data-page-option="bs-fav:t-3"] img.cxb-vtab-favicon') as HTMLImageElement
    expect(t1Img?.src).toBe(githubIcon)
    expect(t2Img?.src).toBe(githubIcon)
    expect(t3Img?.src).toBe(mdnIcon)
    // t-2 shared origin with in-flight/cached t-1 so getFavicon was NEVER redundantly called for t-2!
    const calledTargetIds = getFavicon.mock.calls.map(call => call[1])
    expect(calledTargetIds).toContain('t-1')
    expect(calledTargetIds).toContain('t-3')
    expect(calledTargetIds).toContain('t-4')
    expect(calledTargetIds).not.toContain('t-2')
    // t-4 missed once and was NEVER retried
    expect(calledTargetIds.filter(id => id === 't-4')).toHaveLength(1)
  })

  it('maintains stable per-session target order across jumbled CDP refreshes and appends newly created targets to the bottom', async () => {
    // 1. Pure order reconciliation check
    const initial = [
      { targetId: 't-a', type: 'page', title: 'A', url: 'https://a.test/' },
      { targetId: 't-b', type: 'page', title: 'B', url: 'https://b.test/' },
      { targetId: 't-c', type: 'page', title: 'C', url: 'https://c.test/' },
    ]
    const first = reconcileStableTargetOrder([], initial)
    expect(first.ordered.map(t => t.targetId)).toEqual(['t-a', 't-b', 't-c'])

    // CDP returns jumbled order with t-b closed and new t-new inserted in the middle -> preserves A, C and appends t-new to end!
    const jumbled = [
      { targetId: 't-c', type: 'page', title: 'C', url: 'https://c.test/' },
      { targetId: 't-new', type: 'page', title: 'New Tab', url: 'about:blank' },
      { targetId: 't-a', type: 'page', title: 'A', url: 'https://a.test/' },
    ]
    const second = reconcileStableTargetOrder(first.nextOrder, jumbled, ['t-new'])
    expect(second.ordered.map(t => t.targetId)).toEqual(['t-a', 't-c', 't-new'])

    // 2. End-to-end BrowserCdpSessionService stable ordering + createTarget appends to end
    let cdpTargetList = [
      { targetId: 't-1', type: 'page', title: 'First', url: 'https://one.test/' },
      { targetId: 't-2', type: 'page', title: 'Second', url: 'https://two.test/' },
      { targetId: 't-3', type: 'page', title: 'Third', url: 'https://three.test/' },
    ]
    const cdpWss = new WebSocketServer({ port: 0 })
    await new Promise<void>(resolve => cdpWss.once('listening', resolve))
    const cdpPort = (cdpWss.address() as AddressInfo).port
    cdpWss.on('connection', ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw)) as {
          id: number
          method: string
          params?: { targetId?: string; url?: string }
        }
        if (msg.method === 'Target.getTargets') {
          ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: cdpTargetList } }))
          return
        }
        if (msg.method === 'Target.createTarget') {
          // Simulate Chromium inserting the newly created target into the MIDDLE of its internal map!
          cdpTargetList = [
            cdpTargetList[2]!,
            { targetId: 't-new', type: 'page', title: 'New Tab', url: msg.params?.url ?? 'about:blank' },
            cdpTargetList[0]!,
            cdpTargetList[1]!,
          ]
          ws.send(JSON.stringify({ id: msg.id, result: { targetId: 't-new' } }))
          return
        }
        if (msg.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `s-${msg.params?.targetId ?? 'x'}` } }))
          return
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }))
      })
    })

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    try {
      await service.profileStore.upsertProfile({
        accountId: 'owner',
        layer: 'user',
        profile: {
          id: 'manual-order',
          name: 'Chrome Order',
          mode: 'manual-cdp',
          enabled: true,
          cdpUrl: `ws://127.0.0.1:${cdpPort}/devtools/browser/test`,
        },
        policy: FULL_POLICY,
      })
      const session = await service.startSession({
        accountId: 'owner',
        policy: FULL_POLICY,
        profileId: 'manual-order',
      })

      // Jumble Chromium map order before activateTarget -> order MUST stay [t-1, t-2, t-3]!
      cdpTargetList = [cdpTargetList[2]!, cdpTargetList[0]!, cdpTargetList[1]!]
      const afterActivate = await service.activateTarget(session.sessionId, 't-2')
      expect(afterActivate.map(t => t.targetId)).toEqual(['t-1', 't-2', 't-3'])

      // Create new tab (Chromium inserts it at index 1!) -> MUST append to the bottom [t-1, t-2, t-3, t-new]!
      const afterCreate = await service.createTarget(session.sessionId, 'about:blank')
      expect(afterCreate.map(t => t.targetId)).toEqual(['t-1', 't-2', 't-3', 't-new'])
    } finally {
      await service.close()
      await new Promise<void>(resolve => cdpWss.close(() => resolve()))
    }
  })

  it('renders icon-only 3-mode sidebar buttons in [⋮] menu and 3-tier far-left toolbar icon fallback (avatar -> browserBrand -> GlobeIcon)', async () => {
    const baseProps = {
      zh: true,
      nodes: [{ nodeId: 'self', displayName: '本机', isSelf: true }],
      selectedNodeId: 'self',
      discovered: [],
      pagesSidebarMode: 'compact' as const,
      urlInput: 'https://github.com/',
      mode: 'interact' as const,
      viewportMode: 'fit-pane' as const,
      zoomPercent: 100,
      isFullscreen: false,
      historyEntries: [],
      onSelectNode: vi.fn(),
      onSelectSource: vi.fn(),
      onPagesSidebarModeChange: vi.fn(),
      onNavigate: vi.fn(),
      onCopyUrl: vi.fn(),
      onOpenExternalUrl: vi.fn(),
      onOpenHistoryUrl: vi.fn(),
      onOpenAllHistory: vi.fn(),
      onZoomChange: vi.fn(),
      onToggleFullscreen: vi.fn(),
      onUrlInputChange: vi.fn(),
      onModeChange: vi.fn(),
      onToggleViewportMode: vi.fn(),
      onNavigateToSettings: vi.fn(),
    }

    const avatarUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwHw'
    const profileWithAvatar: PublicBrowserProfile = {
      id: 'p-avatar',
      name: 'Google Chrome Work',
      mode: 'auto-discover',
      enabled: true,
      hasCdpUrl: false,
      viewportMode: 'fit-pane',
      accountLabel: 'Alice',
      accountAvatarUrl: avatarUrl,
      meshAccessLevel: 'interact',
      layer: 'user',
      locked: false,
      overridden: false,
    }
    const profileBrowserOnly: PublicBrowserProfile = {
      ...profileWithAvatar,
      id: 'p-safari',
      name: 'Safari Profile',
      accountLabel: undefined,
      accountAvatarUrl: undefined,
    }
    const profileGeneric: PublicBrowserProfile = {
      ...profileWithAvatar,
      id: 'p-generic',
      name: 'Workspace Default',
      accountLabel: undefined,
      accountAvatarUrl: undefined,
    }
    const sessionBase: PublicBrowserSessionSummary = {
      sessionId: 'bs-tb',
      profileId: 'p-avatar',
      profileName: 'Google Chrome Work',
      mode: 'auto-discover',
      status: 'connected',
      createdAt: new Date().toISOString(),
    }

    // Tier 1: Account avatar takes top priority
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpToolbar, {
          ...baseProps,
          profiles: [profileWithAvatar],
          selectedSource: 'profile:p-avatar',
          session: { ...sessionBase, accountAvatarUrl: avatarUrl, browserVersion: 'Chrome/134.0' },
        }),
      )
    })
    const avatarEl = container.querySelector(
      '[data-action="browser-instance-menu"] [data-toolbar-identity-icon="avatar"]',
    ) as HTMLImageElement
    expect(avatarEl).not.toBeNull()
    expect(avatarEl.src).toBe(avatarUrl)

    // Verify top-right [⋮] menu renders 3 icon-only segmented buttons with ZERO text labels inside them
    const moreBtn = container.querySelector('[data-action="browser-settings-menu"]') as HTMLButtonElement
    await act(async () => {
      moreBtn.click()
    })
    for (const action of ['sidebar-mode-expanded', 'sidebar-mode-compact', 'sidebar-mode-hidden'] as const) {
      const pill = document.body.querySelector(`[data-action="${action}"]`) as HTMLButtonElement
      expect(pill).not.toBeNull()
      expect(pill.querySelector('svg')).not.toBeNull()
      expect(pill.textContent?.trim()).toBe('')
      expect(pill.getAttribute('title')).toBeTruthy()
      expect(pill.getAttribute('aria-label')).toBeTruthy()
    }

    // Tier 2: No avatar -> known browser brand icon (Safari)
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpToolbar, {
          ...baseProps,
          profiles: [profileBrowserOnly],
          selectedSource: 'profile:p-safari',
          session: {
            ...sessionBase,
            profileId: 'p-safari',
            profileName: 'Safari Profile',
            browserVersion: 'Safari/18.0',
          },
        }),
      )
    })
    const brandEl = container.querySelector(
      '[data-action="browser-instance-menu"] [data-toolbar-identity-icon="browser"]',
    )
    expect(brandEl).not.toBeNull()
    expect(brandEl?.getAttribute('data-browser-brand')).toBe('safari')

    // Tier 3: No avatar AND no recognized browser brand -> default GlobeIcon
    await act(async () => {
      root.render(
        React.createElement(BrowserCdpToolbar, {
          ...baseProps,
          profiles: [profileGeneric],
          selectedSource: 'profile:p-generic',
          session: {
            ...sessionBase,
            profileId: 'p-generic',
            profileName: 'Workspace Default',
            browserVersion: undefined,
          },
        }),
      )
    })
    expect(
      container.querySelector('[data-action="browser-instance-menu"] [data-toolbar-identity-icon="globe"]'),
    ).not.toBeNull()
  })

  it('renders BrowserCdpNewTabView with compact 1/2/3-col container grid, exact 4-row per-group scroll, and progressive 4-row lazy-load', async () => {
    const settingsCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-settings.css'), 'utf8')
    expect(settingsCss).toContain('.cxb-newtab {\n  container-type: inline-size;')
    expect(settingsCss).toContain('--cxb-card-height: 62px;')
    expect(settingsCss).toContain('--cxb-card-gap: 8px;')
    expect(settingsCss).toContain('max-height: calc(4 * var(--cxb-card-height) + 3 * var(--cxb-card-gap));')
    expect(settingsCss).toContain('grid-auto-rows: var(--cxb-card-height);')
    expect(settingsCss).toContain('overflow-y: auto;\n  overscroll-behavior: contain;')
    expect(settingsCss).toContain('@container (min-width: 500px)')
    expect(settingsCss).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));')
    expect(settingsCss).toContain('@container (min-width: 800px)')
    expect(settingsCss).toContain('grid-template-columns: repeat(3, minmax(0, 1fr));')

    vi.useFakeTimers()
    let intersectCb: ((entries: Array<{ isIntersecting: boolean }>) => void) | undefined
    const origIo = globalThis.IntersectionObserver
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        intersectCb = cb
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = FakeIntersectionObserver

    const manyWindows = Array.from({ length: 28 }, (_, idx) => ({
      id: `win-${idx + 1}`,
      nodeId: 'self',
      nodeLabel: '本机',
      isLocalNode: true,
      browserName: 'Google Chrome',
      title: `Page ${idx + 1}`,
      url: `https://example.com/page-${idx + 1}`,
    }))

    try {
      await act(async () => {
        root.render(
          React.createElement(BrowserCdpNewTabView, {
            zh: true,
            openWindows: manyWindows,
            connecting: false,
            onAttachWindow: vi.fn(),
          }),
        )
      })

      // Initial cap: 12 cards (3 cols × 4 rows) rendered inside exact 4-row per-group scroll container
      const scrollEl = container.querySelector('[data-group-scroll="true"]') as HTMLElement
      expect(scrollEl).not.toBeNull()
      expect(scrollEl.getAttribute('data-page-size')).toBe('12')
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(12)
      const loadMoreBtn = container.querySelector('[data-action="load-more-windows"]') as HTMLButtonElement
      expect(loadMoreBtn?.textContent).toContain('剩余 16 个')

      // Trigger IntersectionObserver -> enters brief loading state, then reveals +12 (24 visible)
      await act(async () => {
        intersectCb?.([{ isIntersecting: true }])
      })
      expect(scrollEl.getAttribute('data-loading-more')).toBe('true')
      await act(async () => {
        vi.advanceTimersByTime(160)
      })
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(24)
      expect(container.querySelector('[data-action="load-more-windows"]')?.textContent).toContain('剩余 4 个')

      // Clicking fallback button loads remaining 4 (28 visible, sentinel & button removed)
      const loadMoreBtn2 = container.querySelector('[data-action="load-more-windows"]') as HTMLButtonElement
      await act(async () => {
        loadMoreBtn2.click()
      })
      await act(async () => {
        vi.advanceTimersByTime(160)
      })
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(28)
      expect(container.querySelector('[data-action="load-more-windows"]')).toBeNull()

      // Changing search query resets lazy window back to 12 items (1st 4 rows)
      const searchInput = container.querySelector('.cxb-newtab-search-bar input') as HTMLInputElement
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(searchInput, 'Page')
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(12)
    } finally {
      ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = origIo
      vi.useRealTimers()
    }
  })
})
