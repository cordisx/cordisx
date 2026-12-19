// @vitest-environment jsdom
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import React, { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import {
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  CdpClient,
  createWsHoverCoordinator,
  CURSOR_PROBE_THROTTLE_MS,
  performLightInteraction,
} from '../src/index.js'
import type { CdpTargetInfo, ConversationPaneRenderContext, PublicBrowserSessionSummary } from '../src/types.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import { useBrowserWsHoverSender } from '../src/ui/use-browser-stage-input.js'

const FULL_POLICY = { isAdmin: true, can: () => true }

interface MockTargetRecord {
  targetId: string
  type: string
  title: string
  url: string
}

async function createTargetLifecycleMockCdp() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: Array<{
    readonly method: string
    readonly params: Record<string, unknown>
    readonly sessionId?: string | undefined
  }> = []
  let activeSocket: WebSocket | undefined
  let targets: MockTargetRecord[] = [
    { targetId: 't-1', type: 'page', title: 'Origin Page', url: 'https://origin.test/' },
  ]
  let createdSeq = 0

  wss.on('connection', ws => {
    activeSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      calls.push({ method: msg.method, params: msg.params ?? {}, sessionId: msg.sessionId })
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))

      if (msg.method === 'Target.getTargets') {
        return reply({ targetInfos: targets })
      }
      if (msg.method === 'Target.createTarget') {
        createdSeq += 1
        const newId = `t-created-${createdSeq}`
        const url = String(msg.params?.url ?? 'about:blank')
        targets = [...targets, { targetId: newId, type: 'page', title: 'New Tab', url }]
        return reply({ targetId: newId })
      }
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: `cdp-sess-${String(msg.params?.targetId ?? 'unknown')}` })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from('jpeg-shot').toString('base64') })
      }
      if (msg.method === 'Runtime.evaluate') {
        return reply({ result: { value: 'pointer' } })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/lifecycle`,
    calls,
    addTarget(target: MockTargetRecord) {
      targets = [...targets, target]
    },
    pushEvent(method: string, params: Record<string, unknown>) {
      activeSocket?.send(JSON.stringify({ method, params }))
    },
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('Browser CDP auto-switch on new pages & hover/click latency reductions', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('auto-switches activeTargetId, rebinds WS stream, and emits targetSwitched on matching openerId Target.targetCreated while ignoring non-page / devtools / extension / unrelated targets', async () => {
    const mock = await createTargetLifecycleMockCdp()
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'auto-switch-profile',
        name: 'Auto Switch Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'auto-switch-profile',
    })

    // Connecting CDP client enables Target.setDiscoverTargets({ discover: true }) best-effort.
    expect(
      mock.calls.some(c => c.method === 'Target.setDiscoverTargets' && c.params.discover === true),
    ).toBe(true)

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({
        principal: { accountId: 'owner', role: 'admin' },
        policy: FULL_POLICY,
      }),
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&binary=1`,
    )
    const switchedEvents: Array<{
      readonly targetId: string
      readonly url?: string
      readonly title?: string
      readonly targets?: readonly CdpTargetInfo[]
    }> = []
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return
      const msg = JSON.parse(String(raw)) as {
        type?: string
        targetId?: string
        url?: string
        title?: string
        targets?: readonly CdpTargetInfo[]
      }
      if (msg.type === 'targetSwitched' && msg.targetId) {
        switchedEvents.push({ targetId: msg.targetId, url: msg.url, title: msg.title, targets: msg.targets })
      }
    })
    await new Promise<void>(resolve => ws.once('open', resolve))
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    })
    await new Promise(r => setTimeout(r, 45))

    // Initial Page.startScreencast uses everyNthFrame: 1
    const initialStart = mock.calls.find(c => c.method === 'Page.startScreencast')
    expect(initialStart?.params.everyNthFrame).toBe(1)

    // 1. Non-page targets, devtools://, chrome-extension://, and unrelated openerId MUST be ignored!
    mock.pushEvent('Target.targetCreated', {
      targetInfo: { targetId: 'sw-1', type: 'service_worker', url: 'https://origin.test/sw.js', openerId: 't-1' },
    })
    mock.pushEvent('Target.targetCreated', {
      targetInfo: {
        targetId: 'dt-1',
        type: 'page',
        url: 'devtools://devtools/bundled/inspector.html',
        openerId: 't-1',
      },
    })
    mock.pushEvent('Target.targetCreated', {
      targetInfo: {
        targetId: 'ext-1',
        type: 'page',
        url: 'chrome-extension://abcdef/offscreen.html',
        openerId: 't-1',
      },
    })
    mock.pushEvent('Target.targetCreated', {
      targetInfo: {
        targetId: 't-unrelated',
        type: 'page',
        title: 'Unrelated',
        url: 'https://unrelated.test/',
        openerId: 't-other-tab',
      },
    })
    mock.pushEvent('Target.targetCreated', {
      targetInfo: {
        targetId: 't-no-opener',
        type: 'page',
        title: 'External',
        url: 'https://external.test/',
      },
    })
    await new Promise(r => setTimeout(r, 40))

    expect(switchedEvents).toHaveLength(0)
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-1')

    // 2. target="_blank" / window.open() page whose openerId matches current stream target 't-1' auto-switches!
    mock.addTarget({
      targetId: 't-child',
      type: 'page',
      title: 'Child Blank Tab',
      url: 'https://child.test/docs',
    })
    mock.pushEvent('Target.targetCreated', {
      targetInfo: {
        targetId: 't-child',
        type: 'page',
        title: 'Child Blank Tab',
        url: 'https://child.test/docs',
        openerId: 't-1',
      },
    })
    await new Promise(r => setTimeout(r, 60))

    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-child')
    // Attached/headed sessions MUST NOT call Target.activateTarget (prevents macOS/OS focus stealing);
    // instead they attach + enable Emulation.setFocusEmulationEnabled(true) so background tabs render live.
    expect(mock.calls.some(c => c.method === 'Target.activateTarget')).toBe(false)
    expect(
      mock.calls.some(
        c =>
          c.method === 'Emulation.setFocusEmulationEnabled'
          && c.sessionId === 'cdp-sess-t-child'
          && c.params.enabled === true,
      ),
    ).toBe(true)
    expect(
      mock.calls.some(c => c.method === 'Page.startScreencast' && c.sessionId === 'cdp-sess-t-child'),
    ).toBe(true)
    expect(switchedEvents).toHaveLength(1)
    expect(switchedEvents[0]?.targetId).toBe('t-child')
    expect(switchedEvents[0]?.url).toBe('https://child.test/docs')
    expect(switchedEvents[0]?.title).toBe('Child Blank Tab')
    expect(switchedEvents[0]?.targets?.find(t => t.targetId === 't-child')?.active).toBe(true)

    // 3. Explicit createTarget ([+] New Tab) also auto-switches activeTargetId, rebinds stream, and emits targetSwitched!
    const createdTargets = await service.createTarget(session.sessionId, 'about:blank')
    await new Promise(r => setTimeout(r, 60))

    expect(createdTargets.find(t => t.targetId === 't-created-1')?.active).toBe(true)
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-created-1')
    expect(mock.calls.some(c => c.method === 'Target.activateTarget')).toBe(false)
    expect(
      mock.calls.some(c => c.method === 'Target.createTarget' && c.params.background === true),
    ).toBe(true)
    expect(
      mock.calls.some(c => c.method === 'Page.startScreencast' && c.sessionId === 'cdp-sess-t-created-1'),
    ).toBe(true)
    expect(switchedEvents).toHaveLength(2)
    expect(switchedEvents[1]?.targetId).toBe('t-created-1')
  })

  it('updates BrowserCdpPane active tab highlight, URL bar, and pane binding on WS targetSwitched without reconnecting WS', async () => {
    document.body.innerHTML = '<div id="pane-root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.getElementById('pane-root')!
    const sharedRuntime = installSharedReactRuntime(document)
    const root: Root = createRoot(container)

    let wsOpenCount = 0
    const sentMessages: string[] = []
    let socketInstance: {
      onmessage: ((ev: { data: string }) => void) | null
      onopen: (() => void) | null
      close: () => void
    } | null = null

    class FakeSwitchWebSocket {
      static readonly OPEN = 1
      readonly OPEN = 1
      readyState = 1
      onmessage: ((ev: { data: string }) => void) | null = null
      onopen: (() => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(_url: string) {
        wsOpenCount += 1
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
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSwitchWebSocket
    cleanups.push(async () => {
      await act(async () => root.unmount())
      sharedRuntime.dispose()
      document.body.innerHTML = ''
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs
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
      listTargets: vi.fn(async () => [
        { targetId: 't-1', type: 'page', title: 'Origin', url: 'https://origin.test/', active: true },
      ]),
      createTarget: vi.fn(async () => [
        { targetId: 't-1', type: 'page', title: 'Origin', url: 'https://origin.test/', active: false },
        { targetId: 't-plus', type: 'page', title: 'New Tab', url: 'about:blank', active: true },
      ]),
      activateTarget: vi.fn(async () => []),
      closeTarget: vi.fn(async () => []),
      navigate: vi.fn(async () => ({})),
      setViewport: vi.fn(async () => {}),
      getFavicon: vi.fn(async () => ({})),
      interact: vi.fn(async () => {}),
      buildStreamWsUrl: () => 'ws://127.0.0.1/api/browser-cdp/stream?sessionId=bs-ui-switch',
    } as unknown as BrowserCdpApiClient

    const updatePane = vi.fn()
    const ctx: ConversationPaneRenderContext = {
      pane: { paneId: 'p-sw', type: 'browser-cdp', title: 'Origin', params: {}, scope: 'conversation' },
      activeConversationId: 'conv-1',
      locale: 'zh-CN',
      updatePane,
      closePane: vi.fn(),
      submitReviewComment: vi.fn(async () => {}),
    }

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: ctx,
          apiClient: api,
          disableWebSocket: false,
          disableEffectsStream: true,
          initialSession: {
            sessionId: 'bs-ui-switch',
            profileName: 'Chrome',
            mode: 'auto-discover',
            status: 'connected',
            activeTargetId: 't-1',
            activeUrl: 'https://origin.test/',
            activeTitle: 'Origin',
            createdAt: new Date().toISOString(),
          },
          initialTargets: [
            { targetId: 't-1', type: 'page', title: 'Origin', url: 'https://origin.test/', active: true },
          ],
        }),
      )
    })

    expect(wsOpenCount).toBe(1)

    // Server emits targetSwitched for a newly opened target="_blank" page
    await act(async () => {
      socketInstance?.onmessage?.({
        data: JSON.stringify({
          type: 'targetSwitched',
          targetId: 't-2',
          url: 'https://opened.test/guide',
          title: 'Opened Guide',
          targets: [
            { targetId: 't-1', type: 'page', title: 'Origin', url: 'https://origin.test/', active: false },
            { targetId: 't-2', type: 'page', title: 'Opened Guide', url: 'https://opened.test/guide', active: true },
          ],
        }),
      })
    })

    // ZERO redundant WS reconnects & ZERO redundant switchTarget echo back to server!
    expect(wsOpenCount).toBe(1)
    expect(sentMessages.some(m => m.includes('"type":"switchTarget"'))).toBe(false)

    // URL bar + BrowserPagesSidebar active tab highlight updated immediately!
    const urlInput = container.querySelector('.cxb-url-input input') as HTMLInputElement
    expect(urlInput.value).toBe('https://opened.test/guide')
    const tab1 = container.querySelector('[data-page-option="bs-ui-switch:t-1"]') as HTMLElement
    const tab2 = container.querySelector('[data-page-option="bs-ui-switch:t-2"]') as HTMLElement
    expect(tab1?.getAttribute('data-selected')).toBe('false')
    expect(tab2?.getAttribute('data-selected')).toBe('true')
    expect(tab2?.getAttribute('aria-current')).toBe('page')
    expect(updatePane).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Opened Guide',
        params: expect.objectContaining({ targetId: 't-2', url: 'https://opened.test/guide' }),
      }),
    )

    // Clicking [+] New Page creates a tab, switches highlight to t-plus, clears about:blank URL bar, and keeps same WS!
    const newPageBtn = container.querySelector('[data-action="sidebar-new-page"]') as HTMLButtonElement
    await act(async () => {
      newPageBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.createTarget).toHaveBeenCalledWith('bs-ui-switch', 'about:blank')
    const tabPlus = container.querySelector('[data-page-option="bs-ui-switch:t-plus"]') as HTMLElement
    expect(tabPlus?.getAttribute('data-selected')).toBe('true')
    expect(tabPlus?.getAttribute('aria-current')).toBe('page')
    expect(urlInput.value).toBe('')
    expect(wsOpenCount).toBe(1)
    expect(sentMessages).toContain(JSON.stringify({ type: 'switchTarget', targetId: 't-plus' }))
  })

  it('coalesces client WS hover at ~60Hz rAF (16ms) while server throttles Runtime.evaluate cursor probes to <= 12Hz (85ms) and converges resting cursor', async () => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div id="hover-root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.getElementById('hover-root')!
    const root: Root = createRoot(container)

    const sentHovers: Array<{ x: number; y: number }> = []
    const fakeWs = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => {
        const parsed = JSON.parse(raw) as { type: string; x: number; y: number }
        if (parsed.type === 'hover') sentHovers.push({ x: parsed.x, y: parsed.y })
      },
    } as unknown as WebSocket

    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(Date.now()), 16)
    ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (id: number) =>
      window.clearTimeout(id)

    cleanups.push(async () => {
      await act(async () => root.unmount())
      document.body.innerHTML = ''
      ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = origRaf
      ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = origCancelRaf
    })

    const session: PublicBrowserSessionSummary = {
      sessionId: 'bs-hover-60hz',
      profileName: 'Chrome',
      mode: 'manual-cdp',
      status: 'connected',
      activeTargetId: 't-1',
      createdAt: new Date().toISOString(),
    }

    let sendHoverFn!: (x: number, y: number, inViewport: boolean) => void
    function HoverHarness() {
      const wsRef = useRef<WebSocket | null>(fakeWs)
      const { sendHover } = useBrowserWsHoverSender({
        wsRef,
        session,
        resetRemoteCursor: () => {},
      })
      sendHoverFn = sendHover
      return React.createElement('div')
    }

    await act(async () => {
      root.render(React.createElement(HoverHarness))
    })

    // 1. Feed 120Hz pointermoves (every 8ms for 500ms = 62 raw events) -> coalesces to ~60Hz (~31 WS sends)!
    for (let i = 0; i < 62; i += 1) {
      sendHoverFn(100 + i * 2, 200 + i, true)
      vi.advanceTimersByTime(8)
    }
    vi.advanceTimersByTime(16)
    expect(sentHovers.length).toBeGreaterThanOrEqual(28)
    expect(sentHovers.length).toBeLessThanOrEqual(34)

    // 2. Server coordinator: feed 30 hovers at 16ms intervals (480ms = ~60Hz)
    let nowMs = 10_000
    let mouseMoveCount = 0
    let cursorProbeCount = 0
    const receivedCursors: string[] = []
    let cursorForProbe: 'default' | 'pointer' | 'text' = 'default'

    const coordinator = createWsHoverCoordinator({
      dispatch: async input => {
        if (!input.skipMouseMove) mouseMoveCount += 1
        if (!input.skipCursorProbe) {
          cursorProbeCount += 1
          return cursorForProbe
        }
        return undefined
      },
      onCursor: c => receivedCursors.push(c),
      cursorProbeThrottleMs: CURSOR_PROBE_THROTTLE_MS,
      now: () => nowMs,
    })

    for (let frame = 0; frame < 30; frame += 1) {
      if (frame === 29) cursorForProbe = 'pointer'
      coordinator.enqueue({ x: 50 + frame * 5, y: 120, targetId: 't-1' })
      await Promise.resolve()
      await Promise.resolve()
      nowMs += 16
      vi.advanceTimersByTime(16)
    }

    // All 30 mouseMoved dispatches fired at 60Hz, while Runtime.evaluate cursor probes stayed <= 12Hz (<= 6 in 480ms)!
    expect(mouseMoveCount).toBe(30)
    expect(cursorProbeCount).toBeLessThanOrEqual(6)

    // Resting pointer converges via trailing cursor probe within <= 85ms without adding redundant mouseMoved!
    nowMs += CURSOR_PROBE_THROTTLE_MS
    vi.advanceTimersByTime(CURSOR_PROBE_THROTTLE_MS)
    await Promise.resolve()
    await Promise.resolve()
    expect(mouseMoveCount).toBe(30)
    expect(receivedCursors.at(-1)).toBe('pointer')

    // Dragging suppresses BOTH mouseMoved and cursor probes
    const movesBeforeDrag = mouseMoveCount
    const probesBeforeDrag = cursorProbeCount
    coordinator.setPointerDragging(true)
    coordinator.enqueue({ x: 400, y: 300, targetId: 't-1' })
    nowMs += 100
    vi.advanceTimersByTime(100)
    await Promise.resolve()
    expect(mouseMoveCount).toBe(movesBeforeDrag)
    expect(cursorProbeCount).toBe(probesBeforeDrag)

    coordinator.dispose()
  })

  it('pipelines click mouseMoved, mousePressed, mouseReleased in strict order in a single batch without serial round-trips', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => wss.once('listening', () => resolve()))
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    })
    const { port } = wss.address() as AddressInfo

    const mouseBatch: Array<{ readonly id: number; readonly type: string; readonly x: number; readonly y: number }> = []

    wss.on('connection', ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw)) as {
          id: number
          method: string
          params?: { type?: string; x?: number; y?: number }
        }
        if (msg.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'cdp-pipe-click' } }))
          return
        }
        if (msg.method === 'Input.dispatchMouseEvent') {
          mouseBatch.push({
            id: msg.id,
            type: String(msg.params?.type ?? ''),
            x: Number(msg.params?.x ?? -1),
            y: Number(msg.params?.y ?? -1),
          })
          // Hold replies until ALL 3 click events have arrived in a single pipelined burst!
          // A serial implementation would deadlock here and time out.
          if (mouseBatch.length === 3) {
            for (const entry of mouseBatch) {
              ws.send(JSON.stringify({ id: entry.id, result: {} }))
            }
          }
          return
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }))
      })
    })

    const client = new CdpClient(`ws://127.0.0.1:${port}/devtools/browser/click`, { requestTimeoutMs: 1500 })
    await client.connect()
    cleanups.push(() => client.close())

    await performLightInteraction(client, 'page-1', {
      kind: 'click',
      x: 180,
      y: 240,
      button: 'left',
      clickCount: 1,
    })

    expect(mouseBatch.map(e => e.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased'])
    expect(mouseBatch.every(e => e.x === 180 && e.y === 240)).toBe(true)
    expect(mouseBatch[0]!.id).toBeLessThan(mouseBatch[1]!.id)
    expect(mouseBatch[1]!.id).toBeLessThan(mouseBatch[2]!.id)
  })
})
