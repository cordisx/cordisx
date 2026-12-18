// @vitest-environment jsdom
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import React, { act, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import {
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  clampStreamDpr,
  decodeBinaryScreencastFrame,
  encodeBinaryScreencastFrame,
  SCREENCAST_BINARY_HEADER_BYTES,
  STREAM_JPEG_QUALITY,
  STREAM_MAX_DPR,
} from '../src/index.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import { createScreencastCanvasRenderer } from '../src/ui/screencast-canvas-renderer.js'

const FULL_POLICY = { isAdmin: true, can: () => true }
const VIEW_ONLY_POLICY = { isAdmin: false, can: (scope: string) => scope === 'browser.view' }

async function startPerfMockCdpServer() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  let activeSocket: WebSocket | undefined

  wss.on('connection', ws => {
    activeSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
      calls.push({ method: msg.method, params: msg.params ?? {} })
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Target.getTargets') {
        return reply({ targetInfos: [{ targetId: 't-1', type: 'page', title: 'Perf', url: 'https://perf.test/' }] })
      }
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: 'cdp-s-1' })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from('screenshot-bytes').toString('base64') })
      }
      if (msg.method === 'Runtime.evaluate') {
        return reply({ result: { value: 'pointer' } })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/perf`,
    calls,
    pushLiveFrame(sessionId: number, payloadText = 'live-jpeg-payload', width = 1280, height = 800) {
      activeSocket?.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: 'cdp-s-1',
          params: {
            data: Buffer.from(payloadText).toString('base64'),
            sessionId,
            metadata: { deviceWidth: width, deviceHeight: height, pageScaleFactor: 1, timestamp: Date.now() / 1000 },
          },
        }),
      )
    },
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('Browser CDP live screencast end-to-end performance optimizations', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.restoreAllMocks()
  })

  it('encodes & decodes binary screencast frames cleanly with DPR cap and rejects malformed packets', () => {
    expect(clampStreamDpr(1)).toBe(1)
    expect(clampStreamDpr(2)).toBe(STREAM_MAX_DPR)
    expect(clampStreamDpr(3)).toBe(STREAM_MAX_DPR)
    expect(clampStreamDpr(Number.NaN)).toBe(1)

    const rawBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6])
    const base64 = Buffer.from(rawBytes).toString('base64')
    for (
      const [format, expectedMime] of [
        ['jpeg', 'image/jpeg'],
        ['webp', 'image/webp'],
        ['png', 'image/png'],
      ] as const
    ) {
      const encoded = encodeBinaryScreencastFrame({
        data: base64,
        format,
        deviceWidth: 1280,
        deviceHeight: 720,
        pageScaleFactor: 1.25,
        seq: 42,
      })
      expect(encoded.byteLength).toBe(SCREENCAST_BINARY_HEADER_BYTES + rawBytes.byteLength)

      const decoded = decodeBinaryScreencastFrame(encoded)
      expect(decoded).toBeDefined()
      expect(decoded!.seq).toBe(42)
      expect(decoded!.deviceWidth).toBe(1280)
      expect(decoded!.deviceHeight).toBe(720)
      expect(decoded!.format).toBe(format)
      expect(decoded!.mimeType).toBe(expectedMime)
      expect(decoded!.pageScaleFactor).toBe(1.25)
      expect(Array.from(decoded!.imageBytes)).toEqual(Array.from(rawBytes))
    }

    // Truncated or bad magic header returns undefined
    expect(decodeBinaryScreencastFrame(new Uint8Array(10))).toBeUndefined()
    expect(decodeBinaryScreencastFrame(new Uint8Array(32))).toBeUndefined()
  })

  it('skips Page.captureScreenshot during live screencast on scroll/click, skips scroll activity logs, and captures when idle', async () => {
    const mock = await startPerfMockCdpServer()
    cleanups.push(() => mock.close())

    const activityEvents: Array<{ action: string }> = []
    const service = new BrowserCdpSessionService({
      discoverFn: async () => [],
      observabilityHooks: {
        onActivity: event => {
          activityEvents.push({ action: event.action })
        },
      },
    })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'perf-profile',
        name: 'Perf Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })

    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'perf-profile',
    })

    const receivedFrames: number[] = []
    const handle = await service.startScreencast(
      session.sessionId,
      frame => {
        receivedFrames.push(frame.seq)
      },
      { targetId: 't-1', bootstrapDelayMs: 5000, fallbackPollMs: 5000 },
    )
    cleanups.push(() => handle.stop())

    // Push a fresh live frame so liveFlowActive is true and < 350ms old
    mock.pushLiveFrame(101, 'fresh-live-frame')
    await new Promise(r => setTimeout(r, 25))
    expect(receivedFrames.length).toBeGreaterThanOrEqual(1)
    expect(handle.isLiveFlowFresh?.(350)).toBe(true)

    const shotsBefore = mock.calls.filter(c => c.method === 'Page.captureScreenshot').length
    activityEvents.length = 0

    // Scroll + click + pressKey while live flow is active -> ZERO synchronous Page.captureScreenshot stalls!
    await service.interact(session.sessionId, { kind: 'scroll', x: 100, y: 100, deltaX: 0, deltaY: 120 }, 't-1')
    await service.interact(session.sessionId, { kind: 'click', x: 200, y: 200 }, 't-1')
    await service.interact(session.sessionId, { kind: 'pressKey', key: 'Enter' }, 't-1')
    await new Promise(r => setTimeout(r, 30))

    expect(mock.calls.filter(c => c.method === 'Page.captureScreenshot').length).toBe(shotsBefore)

    // Scroll skips per-batch activity disk logging, while click and pressKey are preserved!
    expect(activityEvents.map(e => e.action)).toEqual(['click', 'press_key'])

    // Once live flow is silent (> 350ms), interact falls back cleanly to Page.captureScreenshot!
    await new Promise(r => setTimeout(r, 380))
    expect(handle.isLiveFlowFresh?.(350)).toBe(false)
    await service.interact(session.sessionId, { kind: 'click', x: 210, y: 210 }, 't-1')
    await new Promise(r => setTimeout(r, 40))
    expect(mock.calls.filter(c => c.method === 'Page.captureScreenshot').length).toBe(shotsBefore + 1)
  })

  it('supports binary (?binary=1) vs legacy JSON WS frames, client-ack backpressure + safety timeout, pause/resume, and WS input + scroll/drag cursor suppression', async () => {
    const mock = await startPerfMockCdpServer()
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'ws-perf',
        name: 'WS Perf Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'ws-perf',
    })

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async (_req, url) => {
        const role = url.searchParams.get('role') ?? 'admin'
        return {
          principal: { accountId: role, role },
          policy: role === 'viewer' ? VIEW_ONLY_POLICY : FULL_POLICY,
        }
      },
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    // 1. Binary WS client (?binary=1&dpr=2 -> stream maxWidth capped at 1.5x, quality=64)
    const binaryWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&width=800&height=600&dpr=2&binary=1`,
    )
    binaryWs.binaryType = 'arraybuffer'
    let autoAckBootstrap = true
    const onBootstrapAck = (data: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary || !autoAckBootstrap) return
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : data instanceof Uint8Array
        ? data
        : new Uint8Array(data as ArrayBuffer)
      const parsed = decodeBinaryScreencastFrame(bytes)
      if (parsed && binaryWs.readyState === WebSocket.OPEN) {
        binaryWs.send(JSON.stringify({ type: 'ack', seq: parsed.seq }))
      }
    }
    binaryWs.on('message', onBootstrapAck)
    await new Promise<void>(resolve => binaryWs.once('open', resolve))
    cleanups.push(async () => {
      if (binaryWs.readyState === WebSocket.OPEN) binaryWs.close()
    })
    await new Promise(r => setTimeout(r, 55))
    autoAckBootstrap = false
    binaryWs.off('message', onBootstrapAck)

    const startCall = mock.calls.find(c => c.method === 'Page.startScreencast')
    expect(startCall?.params.quality).toBe(STREAM_JPEG_QUALITY)
    expect(startCall?.params.maxWidth).toBe(Math.round(800 * STREAM_MAX_DPR))
    expect(startCall?.params.maxHeight).toBe(Math.round(600 * STREAM_MAX_DPR))

    // Receive binary frames and verify pipelined 2-frame client-ack window:
    // Frame 1 resolves immediately so Chrome keeps 60fps cadence; Frame 2 waits for client ack (or 120ms timeout).
    const awaitBinaryPayload = (expectedText: string) =>
      new Promise<Uint8Array>(resolve => {
        const onMessage = (data: WebSocket.RawData, isBinary: boolean) => {
          if (!isBinary) return
          const bytes = ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : data instanceof Uint8Array
            ? data
            : new Uint8Array(data as ArrayBuffer)
          const parsed = decodeBinaryScreencastFrame(bytes)
          if (parsed && Buffer.from(parsed.imageBytes).toString('utf8') === expectedText) {
            binaryWs.off('message', onMessage)
            resolve(bytes)
          }
        }
        binaryWs.on('message', onMessage)
      })

    const frame1Promise = awaitBinaryPayload('binary-frame-payload')
    mock.pushLiveFrame(201, 'binary-frame-payload', 800, 600)
    const rawBinary1 = await frame1Promise
    const decoded1 = decodeBinaryScreencastFrame(rawBinary1)
    expect(decoded1).toBeDefined()
    expect(decoded1!.deviceWidth).toBe(800)
    expect(decoded1!.deviceHeight).toBe(600)
    expect(Buffer.from(decoded1!.imageBytes).toString('utf8')).toBe('binary-frame-payload')

    // 1st frame in pipelined 2-frame window acks Chrome immediately without stalling on client ack
    await new Promise(r => setTimeout(r, 25))
    expect(mock.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 201)).toBe(true)

    // 2nd unacked frame fills the 2-frame window -> Page.screencastFrameAck MUST wait for client ack!
    const frame2Promise = awaitBinaryPayload('binary-frame-payload-2')
    mock.pushLiveFrame(202, 'binary-frame-payload-2', 800, 600)
    await frame2Promise
    await new Promise(r => setTimeout(r, 25))
    expect(mock.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 202)).toBe(false)

    // Client sends { type: 'ack', seq } for frame 1 -> opens slot -> Page.screencastFrameAck(202) fires immediately!
    binaryWs.send(JSON.stringify({ type: 'ack', seq: decoded1!.seq }))
    await new Promise(r => setTimeout(r, 25))
    expect(mock.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 202)).toBe(true)

    // Safety timeout: if client drops acks on a full 2-frame window (202 still in-flight + 203), Page.screencastFrameAck still fires within <= 160ms
    mock.pushLiveFrame(203, 'unacked-frame', 800, 600)
    await new Promise(r => setTimeout(r, 170))
    expect(mock.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 203)).toBe(true)

    // 2. Multiplexed WS wheel + click + key + mousedown/mouseup, with cursor probe suppressed during scroll & drag
    const evalCountBeforeWheel = mock.calls.filter(c => c.method === 'Runtime.evaluate').length
    binaryWs.send(JSON.stringify({ type: 'wheel', x: 300, y: 200, deltaX: 5, deltaY: 120 }))
    binaryWs.send(JSON.stringify({ type: 'hover', x: 305, y: 205 }))
    binaryWs.send(JSON.stringify({ type: 'click', x: 150, y: 120, button: 'left', clickCount: 1 }))
    binaryWs.send(JSON.stringify({ type: 'key', key: 'Enter' }))
    await new Promise(r => setTimeout(r, 40))

    expect(mock.calls.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel')).toBe(true)
    expect(mock.calls.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed')).toBe(true)
    expect(mock.calls.some(c => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Enter')).toBe(true)
    // Hover right after wheel was suppressed -> zero Runtime.evaluate cursor probe during scroll!
    expect(mock.calls.filter(c => c.method === 'Runtime.evaluate').length).toBe(evalCountBeforeWheel)

    // Wait out 250ms scroll cooldown, then verify drag suppresses Runtime.evaluate too
    await new Promise(r => setTimeout(r, 270))
    const evalCountBeforeDrag = mock.calls.filter(c => c.method === 'Runtime.evaluate').length
    binaryWs.send(JSON.stringify({ type: 'mousedown', x: 100, y: 100 }))
    binaryWs.send(JSON.stringify({ type: 'hover', x: 110, y: 110 }))
    await new Promise(r => setTimeout(r, 30))
    expect(mock.calls.filter(c => c.method === 'Runtime.evaluate').length).toBe(evalCountBeforeDrag)
    binaryWs.send(JSON.stringify({ type: 'mouseup', x: 110, y: 110 }))
    binaryWs.send(JSON.stringify({ type: 'hover', x: 120, y: 120 }))
    await new Promise(r => setTimeout(r, 40))
    expect(mock.calls.filter(c => c.method === 'Runtime.evaluate').length).toBe(evalCountBeforeDrag + 1)

    // 3. Pause / Resume screencast over WS stops & restarts Page.startScreencast
    const stopsBefore = mock.calls.filter(c => c.method === 'Page.stopScreencast').length
    const startsBefore = mock.calls.filter(c => c.method === 'Page.startScreencast').length
    binaryWs.send(JSON.stringify({ type: 'pause' }))
    await new Promise(r => setTimeout(r, 40))
    expect(mock.calls.filter(c => c.method === 'Page.stopScreencast').length).toBe(stopsBefore + 1)

    binaryWs.send(JSON.stringify({ type: 'resume' }))
    await new Promise(r => setTimeout(r, 40))
    expect(mock.calls.filter(c => c.method === 'Page.startScreencast').length).toBe(startsBefore + 1)
    binaryWs.close()

    // 4. Legacy WS client (no ?binary=1) continues receiving JSON frames unchanged & viewer cannot inject WS wheel/click
    const legacyWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&role=viewer`,
    )
    await new Promise<void>(resolve => legacyWs.once('open', resolve))
    cleanups.push(async () => {
      if (legacyWs.readyState === WebSocket.OPEN) legacyWs.close()
    })
    await new Promise(r => setTimeout(r, 40))

    const wheelCallsBeforeViewer = mock.calls.filter(
      c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel',
    ).length
    legacyWs.send(JSON.stringify({ type: 'wheel', x: 50, y: 50, deltaX: 0, deltaY: 99 }))
    await new Promise(r => setTimeout(r, 30))
    expect(
      mock.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel').length,
    ).toBe(wheelCallsBeforeViewer)

    const legacyJsonPromise = new Promise<{ type: string; frame?: { seq: number } }>(resolve => {
      legacyWs.once('message', (data, isBinary) => {
        expect(isBinary).toBe(false)
        resolve(JSON.parse(String(data)) as { type: string; frame?: { seq: number } })
      })
    })
    mock.pushLiveFrame(203, 'legacy-json-frame', 800, 600)
    const legacyMsg = await legacyJsonPromise
    expect(legacyMsg.type).toBe('frame')
    expect(legacyMsg.frame?.seq).toBeGreaterThan(0)
    legacyWs.close()
  })

  it('guards canvas dimension mutations, caches 2d context, closes bitmaps, and drops stale frames via 1-slot pendingFrame queue', async () => {
    let widthSetCount = 0
    let heightSetCount = 0
    let _w = 300
    let _h = 150
    const drawImage = vi.fn()
    const getContext = vi.fn(() => ({ drawImage }) as unknown as CanvasRenderingContext2D)
    const fakeCanvas = {
      get width() {
        return _w
      },
      set width(v: number) {
        widthSetCount += 1
        _w = v
      },
      get height() {
        return _h
      },
      set height(v: number) {
        heightSetCount += 1
        _h = v
      },
      getContext,
    } as unknown as HTMLCanvasElement

    const pendingDecodes: Array<{ resolve: (bm: ImageBitmap) => void; closeSpy: ReturnType<typeof vi.fn> }> = []
    const origCreateImageBitmap = globalThis.createImageBitmap
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(
      () =>
        new Promise<ImageBitmap>(resolve => {
          const closeSpy = vi.fn()
          pendingDecodes.push({
            resolve,
            closeSpy,
          })
        }),
    )
    cleanups.push(async () => {
      ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap
    })

    const paintedSeqs: number[] = []
    const renderer = createScreencastCanvasRenderer({
      getCanvas: () => fakeCanvas,
      getFallbackDimensions: () => ({ width: 800, height: 600 }),
      onFramePainted: info => paintedSeqs.push(info.seq),
    })

    const bytes = new Uint8Array([1, 2, 3])
    // Frame 1 starts decoding; frames 2, 3, 4 arrive while frame 1 is in flight -> 2 & 3 dropped, only 4 queued!
    renderer.enqueueFrame({
      kind: 'binary',
      bytes,
      mimeType: 'image/jpeg',
      seq: 1,
      deviceWidth: 800,
      deviceHeight: 600,
    })
    renderer.enqueueFrame({
      kind: 'binary',
      bytes,
      mimeType: 'image/jpeg',
      seq: 2,
      deviceWidth: 800,
      deviceHeight: 600,
    })
    renderer.enqueueFrame({
      kind: 'binary',
      bytes,
      mimeType: 'image/jpeg',
      seq: 3,
      deviceWidth: 800,
      deviceHeight: 600,
    })
    renderer.enqueueFrame({
      kind: 'binary',
      bytes,
      mimeType: 'image/jpeg',
      seq: 4,
      deviceWidth: 800,
      deviceHeight: 600,
    })

    expect(pendingDecodes).toHaveLength(1)
    const bm1 = { width: 1200, height: 900, close: pendingDecodes[0]!.closeSpy } as unknown as ImageBitmap
    pendingDecodes[0]!.resolve(bm1)
    await Promise.resolve()
    await Promise.resolve()

    expect(paintedSeqs).toEqual([1])
    expect(pendingDecodes[0]!.closeSpy).toHaveBeenCalledTimes(1)
    expect(widthSetCount).toBe(1)
    expect(heightSetCount).toBe(1)
    expect(getContext).toHaveBeenCalledTimes(1)
    expect(getContext).toHaveBeenCalledWith('2d', { alpha: false, desynchronized: true })

    // Next decode is frame #4 (frames #2 and #3 were dropped by the 1-slot drop-queue!)
    expect(pendingDecodes).toHaveLength(2)
    const bm4 = { width: 1200, height: 900, close: pendingDecodes[1]!.closeSpy } as unknown as ImageBitmap
    pendingDecodes[1]!.resolve(bm4)
    await Promise.resolve()
    await Promise.resolve()

    expect(paintedSeqs).toEqual([1, 4])
    expect(pendingDecodes[1]!.closeSpy).toHaveBeenCalledTimes(1)
    // Same dimensions (1200x900) -> ZERO redundant canvas.width / canvas.height reallocation!
    expect(widthSetCount).toBe(1)
    expect(heightSetCount).toBe(1)
    // Context remained cached -> still only 1 getContext call!
    expect(getContext).toHaveBeenCalledTimes(1)

    renderer.dispose()
  })

  it('paints binary frames & updates cursor in BrowserCdpPane with ZERO steady-state React re-renders, rAF-coalesces WS wheel, caches stage DOMRect, and sends pause/resume when hidden', async () => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.getElementById('root')!
    const sharedRuntime = installSharedReactRuntime(document)
    const root: Root = createRoot(container)

    const drawImage = vi.fn()
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D)

    const sentMessages: string[] = []
    let socketInstance: {
      url: string
      binaryType: string
      readyState: number
      onopen: (() => void) | null
      onmessage: ((ev: { data: unknown }) => void) | null
      onclose: (() => void) | null
      onerror: (() => void) | null
      send: (data: string) => void
      close: () => void
    } | null = null

    class FakeBinaryWebSocket {
      static readonly OPEN = 1
      readonly OPEN = 1
      url: string
      binaryType = 'blob'
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(url: string) {
        this.url = url
        socketInstance = this
      }
      send(data: string) {
        sentMessages.push(data)
      }
      close() {
        this.readyState = 3
      }
    }

    let ioCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | undefined
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        ioCallback = cb
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }

    const origWs = globalThis.WebSocket
    const origIo = globalThis.IntersectionObserver
    const origCreateImageBitmap = globalThis.createImageBitmap
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    const bitmapCloseSpy = vi.fn()
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeBinaryWebSocket
    ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = FakeIntersectionObserver
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(async () => ({
      width: 1280,
      height: 800,
      close: bitmapCloseSpy,
    }))
    ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(Date.now()), 16)
    ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (id: number) =>
      window.clearTimeout(id)

    cleanups.push(async () => {
      await act(async () => root.unmount())
      sharedRuntime.dispose()
      document.body.innerHTML = ''
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs
      ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = origIo
      ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap
      ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = origRaf
      ;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = origCancelRaf
      getContextSpy.mockRestore()
      vi.useRealTimers()
    })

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
      listTargets: vi.fn(async () => []),
      setViewport: vi.fn(async () => {}),
      getFavicon: vi.fn(async () => ({})),
      interact: interactSpy,
      buildStreamWsUrl: (sid: string, opts?: { binary?: boolean; dpr?: number }) =>
        `ws://127.0.0.1/api/browser-cdp/stream?sessionId=${sid}&binary=${opts?.binary ? '1' : '0'}&dpr=${
          opts?.dpr ?? 1
        }`,
    } as unknown as BrowserCdpApiClient

    let renderCount = 0
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          {
            id: 'browser-cdp-pane',
            onRender: () => {
              renderCount += 1
            },
          },
          React.createElement(BrowserCdpPane, {
            context: {
              pane: { paneId: 'p-perf', type: 'browser-cdp', title: 'Perf', params: {}, scope: 'conversation' },
              activeConversationId: 'conv-1',
              locale: 'zh-CN',
              updatePane: vi.fn(),
              closePane: vi.fn(),
              submitReviewComment: vi.fn(async () => {}),
            },
            apiClient: api,
            disableWebSocket: false,
            disableEffectsStream: true,
            initialSession: {
              sessionId: 'bs-perf',
              profileName: 'Chrome',
              mode: 'auto-discover',
              status: 'connected',
              activeTargetId: 't-1',
              activeUrl: 'https://perf.test/',
              activeTitle: 'Perf',
              createdAt: new Date().toISOString(),
            },
          }),
        ),
      )
      await Promise.resolve()
    })

    expect(socketInstance?.binaryType).toBe('arraybuffer')
    expect(socketInstance?.url).toContain('binary=1')

    // Deliver frame #1 -> flips hasPaintedFrame once + sends ack
    const makePacket = (seq: number) => {
      const u8 = encodeBinaryScreencastFrame({
        data: Buffer.from(`frame-${seq}`).toString('base64'),
        format: 'jpeg',
        deviceWidth: 1280,
        deviceHeight: 800,
        pageScaleFactor: 1,
        seq,
      })
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
    }

    await act(async () => {
      socketInstance?.onmessage?.({ data: makePacket(1) })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(sentMessages).toContain(JSON.stringify({ type: 'ack', seq: 1 }))

    // Snapshot React render count AFTER first frame settled
    const rendersAfterFirstFrame = renderCount

    // Deliver 6 more steady-state binary frames + 4 cursor changes -> ZERO React re-renders!
    for (let seq = 2; seq <= 7; seq += 1) {
      await act(async () => {
        socketInstance?.onmessage?.({ data: makePacket(seq) })
        await Promise.resolve()
        await Promise.resolve()
      })
    }
    const canvas = container.querySelector('canvas.cxb-canvas') as HTMLCanvasElement
    for (const cursor of ['pointer', 'text', 'grab', 'default']) {
      await act(async () => {
        socketInstance?.onmessage?.({ data: JSON.stringify({ type: 'cursor', cursor }) })
      })
      expect(canvas.style.cursor).toBe(cursor)
      expect(canvas.getAttribute('data-remote-cursor')).toBe(cursor)
    }

    expect(renderCount).toBe(rendersAfterFirstFrame)
    expect(bitmapCloseSpy).toHaveBeenCalledTimes(7)
    expect(sentMessages).toContain(JSON.stringify({ type: 'ack', seq: 7 }))

    // Cached DOMRect: 8 consecutive pointermoves only call getBoundingClientRect ONCE!
    const stage = container.querySelector('[data-browser-viewport="true"]') as HTMLDivElement
    const rectSpy = vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 1280,
      height: 800,
      right: 1280,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    for (let i = 0; i < 8; i += 1) {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 100 + i * 5, clientY: 100 }))
    }
    expect(rectSpy).toHaveBeenCalledTimes(1)

    // rAF-coalesced wheel events dispatch directly over WS (zero HTTP interact calls) & suppress hover during scroll
    sentMessages.length = 0
    await act(async () => {
      stage.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 400, clientY: 300, deltaX: 4, deltaY: 30 }),
      )
      stage.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 400, clientY: 300, deltaX: 6, deltaY: 50 }),
      )
      // Pointermove immediately after wheel must be suppressed from sending hover!
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 420, clientY: 310 }))
      vi.advanceTimersByTime(16)
      await Promise.resolve()
    })
    expect(interactSpy).not.toHaveBeenCalled()
    expect(sentMessages).toContain(
      JSON.stringify({ type: 'wheel', x: 400, y: 300, deltaX: 10, deltaY: 80, targetId: 't-1' }),
    )
    expect(sentMessages.some(m => m.includes('"type":"hover"'))).toBe(false)

    // Click dispatches over WS without HTTP POST
    sentMessages.length = 0
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500, clientY: 250 }))
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 500, clientY: 250 }))
    })
    expect(interactSpy).not.toHaveBeenCalled()
    expect(sentMessages).toContain(
      JSON.stringify({ type: 'click', x: 500, y: 250, button: 'left', clickCount: 1, targetId: 't-1' }),
    )

    // Visibility pause/resume via IntersectionObserver (hidden keepAlive dock tab)
    sentMessages.length = 0
    ioCallback?.([{ isIntersecting: false }])
    expect(sentMessages).toContain(JSON.stringify({ type: 'pause' }))
    ioCallback?.([{ isIntersecting: true }])
    expect(sentMessages).toContain(JSON.stringify({ type: 'resume' }))

    // Visibility pause/resume via document.hidden (visibilitychange)
    sentMessages.length = 0
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden')
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      document.dispatchEvent(new Event('visibilitychange'))
      expect(sentMessages).toContain(JSON.stringify({ type: 'pause' }))
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
      document.dispatchEvent(new Event('visibilitychange'))
      expect(sentMessages).toContain(JSON.stringify({ type: 'resume' }))
    } finally {
      if (hiddenDesc) {
        Object.defineProperty(document, 'hidden', hiddenDesc)
      } else {
        delete (document as unknown as Record<string, unknown>).hidden
      }
    }
  })
})
