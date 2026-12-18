// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  createClientAckWindow,
  createWsHoverCoordinator,
  createWsWheelCoalescer,
  decodeBinaryScreencastFrame,
  MAX_IN_FLIGHT_CLIENT_FRAMES,
  SCROLL_HOVER_SUPPRESS_MS,
  WS_CLIENT_ACK_TIMEOUT_MS,
} from '../src/index.js'
import type { BrowserLightInteractAction, PublicBrowserSessionSummary } from '../src/types.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { dampMicroCrossAxisDelta, useBrowserStageWheel } from '../src/ui/use-browser-stage-input.js'

const FULL_POLICY = { isAdmin: true, can: () => true }

function createDeferred() {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

async function startScrollMockCdpServer() {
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
        return reply({
          targetInfos: [
            { targetId: 't-1', type: 'page', title: 'Scroll', url: 'https://scroll.test/' },
            { targetId: 't-2', type: 'page', title: 'Second', url: 'https://second.test/' },
          ],
        })
      }
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: 'cdp-s-1' })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from('shot').toString('base64') })
      }
      if (msg.method === 'Runtime.evaluate') {
        return reply({ result: { value: 'pointer' } })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/scroll`,
    calls,
    pushLiveFrame(sessionId: number, payloadText = 'scroll-frame', width = 1280, height = 800) {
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

describe('Browser CDP scroll jitter smoothing fixes', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('coalesces 3 rapid WS wheel messages while 1st interact(scroll) is pending into exactly 2 sequential calls with summed deltaX/deltaY, and resets on target switch & close', async () => {
    const scrollCalls: Array<{
      readonly action: Extract<BrowserLightInteractAction, { kind: 'scroll' }>
      readonly targetId?: string | undefined
    }> = []
    const gates = [createDeferred(), createDeferred()]

    const fakeService = {
      getSessionSummary: () => ({
        sessionId: 'bs-wheel',
        profileName: 'Chrome',
        mode: 'manual-cdp',
        status: 'connected',
        activeTargetId: 't-1',
        createdAt: new Date().toISOString(),
      }),
      setViewport: vi.fn(async () => {}),
      registerViewportRebinder: () => () => {},
      startScreencast: vi.fn(async () => ({
        targetId: 't-1',
        cdpSessionId: 'cdp-1',
        captureNow: async () => {},
        stop: async () => {},
      })),
      hoverAndResolveCursor: vi.fn(async () => 'default' as const),
      interact: vi.fn(
        async (
          _sessionId: string,
          action: BrowserLightInteractAction,
          targetId?: string,
        ) => {
          if (action.kind !== 'scroll') return
          const idx = scrollCalls.length
          scrollCalls.push({ action, targetId })
          await (gates[idx]?.promise ?? Promise.resolve())
        },
      ),
      prepareWebRtcCompanion: vi.fn(async () => ({ available: false, reason: 'disabled' })),
      registerWebRtcListener: () => () => {},
      sendWebRtcSignal: vi.fn(async () => false),
    } as unknown as BrowserCdpSessionService

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service: fakeService,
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
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=bs-wheel&targetId=t-1&binary=1`,
    )
    await new Promise<void>(resolve => ws.once('open', resolve))
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    })

    // Send 3 rapid wheel messages while 1st interact('scroll') is still pending
    ws.send(JSON.stringify({ type: 'wheel', x: 100, y: 200, deltaX: 2, deltaY: 30, targetId: 't-1' }))
    ws.send(JSON.stringify({ type: 'wheel', x: 105, y: 205, deltaX: 3, deltaY: 40, targetId: 't-1' }))
    ws.send(JSON.stringify({ type: 'wheel', x: 110, y: 210, deltaX: 5, deltaY: 50, targetId: 't-1' }))
    await new Promise(r => setTimeout(r, 30))

    // Strictly 1 in-flight scroll call so far!
    expect(scrollCalls).toHaveLength(1)
    expect(scrollCalls[0]).toEqual({
      action: { kind: 'scroll', x: 100, y: 200, deltaX: 2, deltaY: 30 },
      targetId: 't-1',
    })

    // Resolve 1st scroll -> coalescer immediately drains merged 2nd + 3rd deltas sequentially!
    gates[0]!.resolve()
    await new Promise(r => setTimeout(r, 30))

    expect(scrollCalls).toHaveLength(2)
    expect(scrollCalls[1]).toEqual({
      action: { kind: 'scroll', x: 110, y: 210, deltaX: 8, deltaY: 90 },
      targetId: 't-1',
    })

    // While 2nd scroll is in-flight, queue another wheel then switchTarget -> pendingWheel MUST be cleared!
    ws.send(JSON.stringify({ type: 'wheel', x: 120, y: 220, deltaX: 0, deltaY: 75, targetId: 't-1' }))
    ws.send(JSON.stringify({ type: 'switchTarget', targetId: 't-2' }))
    await new Promise(r => setTimeout(r, 20))
    gates[1]!.resolve()
    await new Promise(r => setTimeout(r, 25))

    expect(scrollCalls).toHaveLength(2)

    // Direct coalescer dispose test: queued delta is never drained after WS close
    const unitCalls: Array<{ deltaX: number; deltaY: number }> = []
    const unitGate = createDeferred()
    const coalescer = createWsWheelCoalescer(async w => {
      unitCalls.push({ deltaX: w.deltaX, deltaY: w.deltaY })
      await unitGate.promise
    })
    coalescer.enqueue({ x: 10, y: 10, deltaX: 0, deltaY: 12 })
    coalescer.enqueue({ x: 10, y: 10, deltaX: 0, deltaY: 24 })
    coalescer.dispose()
    unitGate.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(unitCalls).toEqual([{ deltaX: 0, deltaY: 12 }])
  })

  it('accumulates fractional sub-pixel wheel remainders (0.4 x 3 -> 1), resets after 150ms idle, damps micro cross-axis jitter, and sets overscroll-behavior: contain on .cxb-stage', async () => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div id="wheel-root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.getElementById('wheel-root')!
    const root: Root = createRoot(container)

    const sent: Array<Record<string, unknown>> = []
    const fakeWs = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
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
      sessionId: 'bs-subpx',
      profileName: 'Chrome',
      mode: 'manual-cdp',
      status: 'connected',
      activeTargetId: 't-1',
      createdAt: new Date().toISOString(),
    }
    const api = { interact: vi.fn(async () => {}) } as unknown as BrowserCdpApiClient

    function WheelHarness() {
      const stageRef = useRef<HTMLDivElement | null>(null)
      const wsRef = useRef<WebSocket | null>(fakeWs)
      useBrowserStageWheel({
        api,
        stageRef,
        wsRef,
        session,
        mode: 'interact',
        frameDimensions: { width: 1280, height: 800 },
        mapPointerToViewport: (clientX, clientY) => ({
          x: clientX,
          y: clientY,
          localX: clientX,
          localY: clientY,
        }),
      })
      return React.createElement('div', { ref: stageRef, 'data-testid': 'stage' })
    }

    await act(async () => {
      root.render(React.createElement(WheelHarness))
    })

    const stage = container.querySelector('[data-testid="stage"]') as HTMLDivElement

    // 1. 3 consecutive deltaY = 0.4 ticks across separate rAF frames -> carries remainder and emits deltaY = 1 on 3rd tick!
    for (let i = 0; i < 3; i += 1) {
      stage.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          clientX: 200,
          clientY: 150,
          deltaX: 0,
          deltaY: 0.4,
        }),
      )
      vi.advanceTimersByTime(16)
    }
    expect(sent).toEqual([
      { type: 'wheel', x: 200, y: 150, deltaX: 0, deltaY: 1, targetId: 't-1' },
    ])

    // 0.2 remainder carried forward -> next 0.8 tick immediately emits deltaY = 1 (0.2 + 0.8 = 1.0)!
    sent.length = 0
    stage.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 200, clientY: 150, deltaX: 0, deltaY: 0.8 }),
    )
    vi.advanceTimersByTime(16)
    expect(sent).toEqual([
      { type: 'wheel', x: 200, y: 150, deltaX: 0, deltaY: 1, targetId: 't-1' },
    ])

    // Accumulate 0.6, then wait > 150ms of wheel inactivity -> remainder resets to 0 so next 0.6 does NOT emit 1!
    sent.length = 0
    stage.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 200, clientY: 150, deltaX: 0, deltaY: 0.6 }),
    )
    vi.advanceTimersByTime(16)
    expect(sent).toHaveLength(0)

    vi.advanceTimersByTime(160)
    stage.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 200, clientY: 150, deltaX: 0, deltaY: 0.6 }),
    )
    vi.advanceTimersByTime(16)
    expect(sent).toHaveLength(0)

    // Wait out reset again and verify negative sub-pixel inertia (-0.4 x 3 -> -1)
    vi.advanceTimersByTime(160)
    for (let i = 0; i < 3; i += 1) {
      stage.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          clientX: 200,
          clientY: 150,
          deltaX: 0,
          deltaY: -0.4,
        }),
      )
      vi.advanceTimersByTime(16)
    }
    expect(sent).toEqual([
      { type: 'wheel', x: 200, y: 150, deltaX: 0, deltaY: -1, targetId: 't-1' },
    ])

    // 2. Micro cross-axis damping: dx = 0.5, dy = 12 -> dx damped to 0 (and vice versa)
    sent.length = 0
    vi.advanceTimersByTime(160)
    stage.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 300, clientY: 250, deltaX: 0.5, deltaY: 12 }),
    )
    vi.advanceTimersByTime(16)
    expect(sent).toEqual([
      { type: 'wheel', x: 300, y: 250, deltaX: 0, deltaY: 12, targetId: 't-1' },
    ])

    expect(dampMicroCrossAxisDelta(0.5, 12)).toEqual({ dx: 0, dy: 12, dampedX: true, dampedY: false })
    expect(dampMicroCrossAxisDelta(12, -0.5)).toEqual({ dx: 12, dy: 0, dampedX: false, dampedY: true })
    expect(dampMicroCrossAxisDelta(4, 12)).toEqual({ dx: 4, dy: 12, dampedX: false, dampedY: false })

    // 3. Stage CSS contract includes overscroll-behavior: contain & touch-action: none
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/ui/browser-cdp.css')
    const css = readFileSync(cssPath, 'utf8')
    const stageRuleMatch = css.match(/\.cxb-stage\s*\{[^}]+\}/)
    expect(stageRuleMatch).not.toBeNull()
    expect(stageRuleMatch![0]).toContain('overscroll-behavior: contain;')
    expect(stageRuleMatch![0]).toContain('touch-action: none;')
  })

  it('suppresses mouseMoved hover dispatch during active scroll cooldown (< 180ms) and flushes latest pendingHover after scroll settles', async () => {
    vi.useFakeTimers()
    let nowMs = 1000
    const dispatched: Array<{ x: number; y: number; skipCursorProbe: boolean }> = []
    const cursors: string[] = []

    const hoverCoordinator = createWsHoverCoordinator({
      dispatch: async input => {
        dispatched.push({ x: input.x, y: input.y, skipCursorProbe: input.skipCursorProbe })
        return input.skipCursorProbe ? undefined : 'pointer'
      },
      onCursor: cursor => cursors.push(cursor),
      now: () => nowMs,
    })

    // Wheel tick starts 180ms active scroll cooldown
    hoverCoordinator.noteScrollActivity()
    hoverCoordinator.enqueue({ x: 100, y: 120, targetId: 't-1' })

    // Advance 100ms (< 180ms) -> ZERO mouseMoved dispatched!
    nowMs += 100
    vi.advanceTimersByTime(100)
    expect(dispatched).toHaveLength(0)

    // Another wheel tick + newer hover -> resets 180ms cooldown and replaces pending hover
    hoverCoordinator.noteScrollActivity()
    hoverCoordinator.enqueue({ x: 220, y: 240, targetId: 't-1' })

    nowMs += 150
    vi.advanceTimersByTime(150)
    expect(dispatched).toHaveLength(0)

    // Pass 180ms since last wheel -> latest pendingHover flushes cleanly!
    nowMs += 35
    vi.advanceTimersByTime(35)
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).toMatchObject({ x: 220, y: 240 })

    // After full 250ms scroll cursor cooldown, fresh hover updates cursor immediately
    nowMs += 80
    hoverCoordinator.enqueue({ x: 260, y: 280, targetId: 't-1' })
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    expect(dispatched).toHaveLength(2)
    expect(dispatched[1]).toEqual({ x: 260, y: 280, skipCursorProbe: false })
    expect(cursors).toEqual(['pointer'])

    hoverCoordinator.dispose()
  })

  it('skips Input.dispatchMouseEvent(mouseMoved) during WS wheel bursts end-to-end and flushes after cooldown', async () => {
    const mock = await startScrollMockCdpServer()
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())
    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'scroll-hover',
        name: 'Scroll Hover Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'scroll-hover',
    })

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
    await new Promise<void>(resolve => ws.once('open', resolve))
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    })
    await new Promise(r => setTimeout(r, 35))

    const mouseMovedCalls = () =>
      mock.calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved')

    expect(mouseMovedCalls()).toHaveLength(0)

    // Interleave hover right after wheel -> ZERO mouseMoved while within < 180ms scroll cooldown!
    ws.send(JSON.stringify({ type: 'wheel', x: 300, y: 200, deltaX: 0, deltaY: 120 }))
    ws.send(JSON.stringify({ type: 'hover', x: 310, y: 215 }))
    await new Promise(r => setTimeout(r, 60))
    expect(mouseMovedCalls()).toHaveLength(0)

    // Once > 180ms scroll cooldown finishes, deferred hover flushes cleanly
    await new Promise(r => setTimeout(r, SCROLL_HOVER_SUPPRESS_MS))
    expect(mouseMovedCalls()).toHaveLength(1)
    expect(mouseMovedCalls()[0]!.params).toMatchObject({ type: 'mouseMoved', x: 310, y: 215 })
  })

  it('pipelines 2-frame client-ack window: 1st frame resolves immediately, 2nd waits for client ack or 120ms timeout without leaking inFlightFrames', async () => {
    vi.useFakeTimers()
    const ackWindow = createClientAckWindow({
      maxInFlight: MAX_IN_FLIGHT_CLIENT_FRAMES,
      timeoutMs: WS_CLIENT_ACK_TIMEOUT_MS,
    })

    // 1st frame resolves immediately without waiting for client ack
    let frame1Resolved = false
    const p1 = ackWindow.trackFrame(1).then(() => {
      frame1Resolved = true
    })
    await p1
    expect(frame1Resolved).toBe(true)
    expect(ackWindow.inFlightCount).toBe(1)

    // 2nd frame fills the 2-frame window and waits until client ack arrives
    let frame2Resolved = false
    const p2 = ackWindow.trackFrame(2).then(() => {
      frame2Resolved = true
    })
    await Promise.resolve()
    expect(frame2Resolved).toBe(false)
    expect(ackWindow.inFlightCount).toBe(2)

    // Client acks seq 1 -> frees slot -> frame 2 resolves immediately!
    ackWindow.acknowledge(1)
    await p2
    expect(frame2Resolved).toBe(true)
    expect(ackWindow.inFlightCount).toBe(1)

    // 3rd frame fills window again (seq 2 + 3 in flight); client drops all acks -> 120ms timeout frees slot and clears both without leaking!
    let frame3Resolved = false
    const p3 = ackWindow.trackFrame(3).then(() => {
      frame3Resolved = true
    })
    await Promise.resolve()
    expect(frame3Resolved).toBe(false)
    expect(ackWindow.inFlightCount).toBe(2)

    vi.advanceTimersByTime(WS_CLIENT_ACK_TIMEOUT_MS)
    await p3
    expect(frame3Resolved).toBe(true)
    expect(ackWindow.inFlightCount).toBe(0)

    ackWindow.dispose()
  })

  it('delivers 1st binary WS frame with immediate Page.screencastFrameAck and gates 2nd unacked frame until client ack end-to-end', async () => {
    const mock = await startScrollMockCdpServer()
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())
    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'pipe-ack',
        name: 'Pipelined Ack Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'pipe-ack',
    })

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
    ws.binaryType = 'arraybuffer'
    let autoAckBootstrap = true
    const receivedSeqs = new Map<string, number>()
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data as ArrayBuffer)
      const parsed = decodeBinaryScreencastFrame(bytes)
      if (!parsed) return
      if (autoAckBootstrap && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ack', seq: parsed.seq }))
        return
      }
      receivedSeqs.set(Buffer.from(parsed.imageBytes).toString('utf8'), parsed.seq)
    })
    await new Promise<void>(resolve => ws.once('open', resolve))
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    })
    await new Promise(r => setTimeout(r, 55))
    autoAckBootstrap = false

    // Frame 1 -> immediate CDP Page.screencastFrameAck (pipelined!)
    mock.pushLiveFrame(301, 'pipe-f1')
    await new Promise(r => setTimeout(r, 25))
    expect(receivedSeqs.has('pipe-f1')).toBe(true)
    expect(mock.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 301)).toBe(true)

    // Frame 2 while Frame 1 is unacked -> waits for client ack!
    mock.pushLiveFrame(302, 'pipe-f2')
    await new Promise(r => setTimeout(r, 25))
    expect(receivedSeqs.has('pipe-f2')).toBe(true)
    expect(mock.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 302)).toBe(false)

    // Ack Frame 1 -> Frame 2 acks Chrome immediately!
    ws.send(JSON.stringify({ type: 'ack', seq: receivedSeqs.get('pipe-f1') }))
    await new Promise(r => setTimeout(r, 25))
    expect(mock.calls.some(c => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 302)).toBe(true)
  })
})
