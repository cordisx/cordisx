// @vitest-environment jsdom
import { type ChildProcess, execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  AnnexBAccessUnitSplitter,
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  buildFfmpegH264Args,
  getActiveH264EncoderProcessCount,
  H264StreamEncoder,
  parseAnnexBNalUnits,
  parseJpegDimensions,
  resetH264EncoderCapabilitiesCache,
} from '../src/index.js'
import { BrowserStreamModeMenuPanel } from '../src/ui/BrowserStreamModeMenu.js'
import { createBrowserStreamMetricsStore } from '../src/ui/stream-transport.js'
import { createBrowserWebRtcClient } from '../src/ui/use-browser-webrtc-client.js'
import { createWebCodecsH264Renderer } from '../src/ui/webcodecs-h264-renderer.js'

const FULL_POLICY = { isAdmin: true, can: () => true }

function hasRealFfmpegWithLibx264(): boolean {
  try {
    const out = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 3000 })
    return /\blibx264\b/u.test(out)
  } catch {
    return false
  }
}

function makeFakeFfmpegProcess() {
  const child = new EventEmitter() as ChildProcess & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    killed: boolean
    exitCode: number | null
    signalCode: NodeJS.Signals | null
  }
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.exitCode = null
  child.signalCode = null
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killed = true
    child.signalCode = typeof signal === 'string' ? signal : 'SIGTERM'
    queueMicrotask(() => child.emit('exit', null, child.signalCode))
    return true
  }) as ChildProcess['kill']
  return child
}

/** Build a minimal synthetic JPEG containing a valid SOF0 (`0xFFC0`) or SOF2 (`0xFFC2`) marker. */
function makeSyntheticJpegWithSof(width: number, height: number, marker: 0xc0 | 0xc2 = 0xc0): Uint8Array {
  return Uint8Array.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xe0,
    0x00,
    0x06,
    0x4a,
    0x46,
    0x49,
    0x46, // APP0 stub (6 bytes incl length)
    0xff,
    marker,
    0x00,
    0x0b, // SOF segment length = 11
    0x08, // 8-bit precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ])
}

async function startSimpleMockCdpServer(url = 'https://example.com/') {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string }
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Target.getTargets') {
        return reply({ targetInfos: [{ targetId: 't-1', type: 'page', title: 'Test', url }] })
      }
      if (msg.method === 'Target.attachToTarget') return reply({ sessionId: 'cdp-s-1' })
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from(makeSyntheticJpegWithSof(1280, 800)).toString('base64') })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/rel`,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('H.264 zero-stall reliability, Retina SOF restart, AUD framing, sticky error recovery & WebRTC gating', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    resetH264EncoderCapabilitiesCache()
    vi.restoreAllMocks()
  })

  it('parses SOF0/SOF2 JPEG pixel dimensions and restarts ffmpeg on Retina mixed-DPR frames even with identical CSS viewport', () => {
    const sof0 = makeSyntheticJpegWithSof(2560, 1600, 0xc0)
    const sof2 = makeSyntheticJpegWithSof(1920, 1200, 0xc2)
    expect(parseJpegDimensions(sof0)).toEqual({ width: 2560, height: 1600 })
    expect(parseJpegDimensions(sof2)).toEqual({ width: 1920, height: 1200 })
    expect(parseJpegDimensions(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]))).toBeUndefined()
    expect(parseJpegDimensions(Uint8Array.from([0x00, 0x01, 0x02]))).toBeUndefined()

    // Verify ffmpeg args enable explicit-length mpjpeg + AUD NAL insertion on both encoders
    const x264Args = buildFfmpegH264Args('libx264', 4000)
    expect(x264Args).toContain('mpjpeg')
    expect(x264Args.some(a => a.includes('aud=1'))).toBe(true)
    const vtArgs = buildFfmpegH264Args('h264_videotoolbox', 4000)
    expect(vtArgs).toContain('mpjpeg')
    expect(vtArgs).toContain('h264_metadata=aud=insert')

    const spawned: Array<ReturnType<typeof makeFakeFfmpegProcess>> = []
    const encoder = new H264StreamEncoder({
      ffmpegPath: 'ffmpeg',
      encoder: 'libx264',
      idleFlushMaxPushes: 0,
      stallWatchdogMs: 0,
      spawnFn: () => {
        const p = makeFakeFfmpegProcess()
        spawned.push(p)
        return p
      },
      onChunk: () => {},
    })

    // Frame 1: captureScreenshot at 2x Retina (2560x1600) with CSS 1280x800
    encoder.pushJpegFrame({
      seq: 1,
      deviceWidth: 1280,
      deviceHeight: 800,
      pageScaleFactor: 1,
      data: Buffer.from(sof0).toString('base64'),
    })
    expect(spawned).toHaveLength(1)

    // Frame 2: startScreencast at 1.5x (1920x1200) with IDENTICAL CSS 1280x800 -> MUST restart ffmpeg!
    encoder.pushJpegFrame({
      seq: 2,
      deviceWidth: 1280,
      deviceHeight: 800,
      pageScaleFactor: 1,
      data: Buffer.from(sof2).toString('base64'),
    })
    expect(spawned).toHaveLength(2)
    expect(spawned[0]!.killed).toBe(true)

    encoder.dispose()
  })

  it('frames >64KB IDR Access Units cleanly via AUD NAL boundaries without chopping mid-NAL and keeps AUD first when prepending SPS/PPS', () => {
    const aud = Uint8Array.from([0x09, 0xf0])
    const sps = Uint8Array.from([0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01])
    const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80])
    const bigIdr = new Uint8Array(72_000)
    bigIdr[0] = 0x65
    bigIdr[1] = 0x88
    bigIdr.fill(0x55, 2)
    const idr2 = Uint8Array.from([0x65, 0x88, 0x42, 0x11])
    const delta = Uint8Array.from([0x41, 0x9a, 0x33])

    const sc = [0x00, 0x00, 0x00, 0x01]
    const wire = Uint8Array.from([
      ...sc,
      ...aud,
      ...sc,
      ...sps,
      ...sc,
      ...pps,
      ...sc,
      ...bigIdr,
      ...sc,
      ...aud,
      ...sc,
      ...idr2, // second IDR omits SPS/PPS -> splitter must emit [AUD, SPS, PPS, IDR]!
      ...sc,
      ...aud,
      ...sc,
      ...delta,
    ])

    const splitter = new AnnexBAccessUnitSplitter()
    // Feed in 65536-byte OS pipe chunks (chopping right through the 72KB IDR!)
    const part1 = splitter.push(wire.subarray(0, 65536))
    expect(part1).toHaveLength(0) // Must NOT emit chopped half-IDR!

    const part2 = splitter.push(wire.subarray(65536))
    // AUD #2 and AUD #3 close AU #1 and AU #2 deterministically with 0ms timer!
    expect(part2).toHaveLength(2)
    expect(part2[0]!.isKeyframe).toBe(true)
    expect(part2[0]!.nalTypes).toEqual([9, 7, 8, 5])
    expect(part2[0]!.data.byteLength).toBeGreaterThan(72_000)

    expect(part2[1]!.isKeyframe).toBe(true)
    // AUD MUST stay at index 0 before prepended SPS+PPS!
    expect(part2[1]!.nalTypes).toEqual([9, 7, 8, 5])
    expect(parseAnnexBNalUnits(part2[1]!.data).map(n => n.nalType)).toEqual([9, 7, 8, 5])

    const trailing = splitter.flush()
    expect(trailing).toHaveLength(1)
    expect(trailing[0]!.nalTypes).toEqual([9, 1])
  })

  it('triggers H264StreamEncoder stall watchdog when ffmpeg produces 0 bytes after frame push', async () => {
    const errors: Error[] = []
    const encoder = new H264StreamEncoder({
      ffmpegPath: 'ffmpeg',
      encoder: 'libx264',
      idleFlushMaxPushes: 0,
      stallWatchdogMs: 50,
      spawnFn: () => makeFakeFfmpegProcess(),
      onChunk: () => {},
      onError: err => errors.push(err),
    })

    encoder.pushJpegFrame({
      seq: 1,
      deviceWidth: 1280,
      deviceHeight: 800,
      pageScaleFactor: 1,
      data: Buffer.from(makeSyntheticJpegWithSof(1280, 800)).toString('base64'),
    })
    await new Promise(r => setTimeout(r, 90))
    expect(errors).toHaveLength(1)
    expect(errors[0]!.message).toContain('stalled')
    encoder.dispose()
  })

  it.skipIf(!hasRealFfmpegWithLibx264())(
    'real-ffmpeg smoke: 1 JPEG emits decodable IDR within <500ms, 2nd JPEG flushes without trapped frames, and Retina resolution change restarts cleanly',
    async () => {
      const red1280 = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=red:s=640x400:d=0.04',
          '-frames:v',
          '1',
          '-f',
          'image2',
          '-vcodec',
          'mjpeg',
          '-q:v',
          '5',
          'pipe:1',
        ],
        { maxBuffer: 10e6 },
      )
      const blue1280 = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=blue:s=640x400:d=0.04',
          '-frames:v',
          '1',
          '-f',
          'image2',
          '-vcodec',
          'mjpeg',
          '-q:v',
          '5',
          'pipe:1',
        ],
        { maxBuffer: 10e6 },
      )
      const green960 = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=green:s=960x600:d=0.04',
          '-frames:v',
          '1',
          '-f',
          'image2',
          '-vcodec',
          'mjpeg',
          '-q:v',
          '5',
          'pipe:1',
        ],
        { maxBuffer: 10e6 },
      )

      const chunks: Array<
        { readonly data: Uint8Array; readonly isKeyframe: boolean; readonly nalTypes: readonly number[] }
      > = []
      const errors: Error[] = []
      let firstIdrMs = -1
      let secondFrameStart = 0
      let secondFrameMs = -1
      let countBeforeSecond = 0
      let phase = 1

      const t0 = performance.now()
      const encoder = new H264StreamEncoder({
        ffmpegPath: 'ffmpeg',
        encoder: 'libx264',
        onChunk: chunk => {
          chunks.push({ data: chunk.data, isKeyframe: chunk.isKeyframe, nalTypes: chunk.nalTypes })
          if (phase === 1 && firstIdrMs === -1 && chunk.isKeyframe) {
            firstIdrMs = performance.now() - t0
          }
          if (phase === 2 && secondFrameMs === -1 && chunks.length > countBeforeSecond) {
            secondFrameMs = performance.now() - secondFrameStart
          }
        },
        onError: err => errors.push(err),
      })

      try {
        // 1. Push ONLY 1 JPEG frame -> must emit complete decodable IDR with AUD+SPS+PPS+IDR in <500ms!
        encoder.pushJpegFrame({
          seq: 1,
          deviceWidth: 640,
          deviceHeight: 400,
          pageScaleFactor: 1,
          data: red1280.toString('base64'),
        })
        const deadline1 = Date.now() + 500
        while (firstIdrMs === -1 && Date.now() < deadline1) {
          await new Promise(r => setTimeout(r, 10))
        }
        expect(errors).toEqual([])
        expect(firstIdrMs).toBeGreaterThanOrEqual(0)
        expect(firstIdrMs).toBeLessThan(500)
        expect(chunks[0]!.isKeyframe).toBe(true)
        expect(chunks[0]!.nalTypes[0]).toBe(9) // AUD
        expect(chunks[0]!.nalTypes).toContain(7) // SPS
        expect(chunks[0]!.nalTypes).toContain(8) // PPS
        expect(chunks[0]!.nalTypes).toContain(5) // IDR

        // Let idle pacer settle
        await new Promise(r => setTimeout(r, 80))

        // 2. Push 2nd BLUE JPEG frame -> must flush BLUE within <500ms (zero trapped trailing frames!)
        phase = 2
        countBeforeSecond = chunks.length
        secondFrameStart = performance.now()
        encoder.pushJpegFrame({
          seq: 2,
          deviceWidth: 640,
          deviceHeight: 400,
          pageScaleFactor: 1,
          data: blue1280.toString('base64'),
        })
        await new Promise(r => setTimeout(r, 140))
        expect(secondFrameMs).toBeGreaterThanOrEqual(0)
        expect(secondFrameMs).toBeLessThan(500)

        // Decode accumulated H.264 stream with real ffmpeg and verify final pixel is BLUE!
        const decodedRaw = execFileSync(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'h264',
            '-i',
            'pipe:0',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            'pipe:1',
          ],
          { input: Buffer.concat(chunks.map(c => Buffer.from(c.data))), maxBuffer: 50e6 },
        )
        const frameBytes = 640 * 400 * 3
        const numFrames = Math.floor(decodedRaw.length / frameBytes)
        expect(numFrames).toBeGreaterThanOrEqual(2)
        const lastCenter = (numFrames - 1) * frameBytes + (200 * 640 + 320) * 3
        expect(decodedRaw[lastCenter + 2]!).toBeGreaterThan(200) // Blue channel high
        expect(decodedRaw[lastCenter]!).toBeLessThan(40) // Red channel low

        // 3. Push 3rd Retina 960x600 JPEG with SAME CSS 640x400 -> cleanly restarts & emits new IDR!
        const beforeRestart = chunks.length
        encoder.pushJpegFrame({
          seq: 3,
          deviceWidth: 640,
          deviceHeight: 400,
          pageScaleFactor: 1.5,
          data: green960.toString('base64'),
        })
        const deadline3 = Date.now() + 500
        while (chunks.length === beforeRestart && Date.now() < deadline3) {
          await new Promise(r => setTimeout(r, 10))
        }
        expect(chunks.length).toBeGreaterThan(beforeRestart)
        expect(chunks[beforeRestart]!.isKeyframe).toBe(true)
        expect(errors).toEqual([])
      } finally {
        encoder.dispose()
        await new Promise(r => setTimeout(r, 30))
        expect(getActiveH264EncoderProcessCount()).toBe(0)
      }
    },
  )

  it('recovers from sticky WebCodecs fatalReported after reset() and fires startup/decode stall watchdog cleanly', async () => {
    const origDecoder = (globalThis as Record<string, unknown>).VideoDecoder
    const origChunk = (globalThis as Record<string, unknown>).EncodedVideoChunk
    cleanups.push(async () => {
      if (origDecoder !== undefined) (globalThis as Record<string, unknown>).VideoDecoder = origDecoder
      else delete (globalThis as Record<string, unknown>).VideoDecoder
      if (origChunk !== undefined) (globalThis as Record<string, unknown>).EncodedVideoChunk = origChunk
      else delete (globalThis as Record<string, unknown>).EncodedVideoChunk
    })

    let outputCb:
      | ((frame: { displayWidth: number; displayHeight: number; timestamp: number; close: () => void }) => void)
      | undefined
    let errorCb: ((err: unknown) => void) | undefined
    const decodedTimestamps: number[] = []

    class FakeChunk {
      readonly timestamp: number
      constructor(init: { timestamp: number }) {
        this.timestamp = init.timestamp
      }
    }
    class FakeDecoder {
      state = 'unconfigured'
      constructor(init: { output: typeof outputCb; error: typeof errorCb }) {
        outputCb = init.output
        errorCb = init.error
      }
      configure() {
        this.state = 'configured'
      }
      decode(chunk: FakeChunk) {
        decodedTimestamps.push(chunk.timestamp)
      }
      close() {
        this.state = 'closed'
      }
    }
    ;(globalThis as Record<string, unknown>).VideoDecoder = FakeDecoder
    ;(globalThis as Record<string, unknown>).EncodedVideoChunk = FakeChunk

    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D),
    } as unknown as HTMLCanvasElement

    const fatalErrors: Error[] = []
    const stallReasons: string[] = []
    const paintedSeqs: number[] = []

    const renderer = createWebCodecsH264Renderer({
      getCanvas: () => fakeCanvas,
      getFallbackDimensions: () => ({ width: 1280, height: 800 }),
      stallTimeoutMs: 40,
      onFramePainted: info => paintedSeqs.push(info.seq),
      onFatalError: err => fatalErrors.push(err),
      onStallTimeout: reason => stallReasons.push(reason),
    })

    const keyBytes = Uint8Array.from([
      0x00,
      0x00,
      0x00,
      0x01,
      0x67,
      0x42,
      0xe0,
      0x1f,
      0x00,
      0x00,
      0x00,
      0x01,
      0x65,
      0x88,
    ])
    expect(renderer.enqueueChunk({ data: keyBytes, isKeyframe: true, seq: 1, deviceWidth: 1280, deviceHeight: 800 }))
      .toBe(
        true,
      )

    // Simulate a past fatal decoder error -> sets fatalReported = true
    errorCb!(new Error('transient-gpu-reset'))
    expect(fatalErrors).toHaveLength(1)
    expect(renderer.enqueueChunk({ data: keyBytes, isKeyframe: true, seq: 2, deviceWidth: 1280, deviceHeight: 800 }))
      .toBe(
        false,
      )

    // Calling reset() (e.g. when re-entering h264 mode) MUST clear sticky fatalReported!
    renderer.reset()
    expect(renderer.enqueueChunk({ data: keyBytes, isKeyframe: true, seq: 3, deviceWidth: 1280, deviceHeight: 800 }))
      .toBe(
        true,
      )
    outputCb!({
      displayWidth: 1280,
      displayHeight: 800,
      timestamp: decodedTimestamps[decodedTimestamps.length - 1]!,
      close: vi.fn(),
    })
    expect(paintedSeqs).toEqual([3])

    // Startup watchdog fires if 0 frames paint within timeout
    renderer.reset()
    renderer.armStartupWatchdog(35)
    await new Promise(r => setTimeout(r, 65))
    expect(stallReasons).toEqual(['h264-stall-timeout'])
    renderer.dispose()
  })

  it('signals webrtcAvailable:false on attached Chrome, falls back directly to binary (NOT h264), and disables WebRTC button in segmented popover with tooltip', async () => {
    const mock = await startSimpleMockCdpServer('https://example.com/')
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    await service.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'attached-chrome',
        name: 'Attached User Chrome',
        mode: 'manual-cdp',
        enabled: true,
        cdpUrl: mock.wsUrl,
      },
      policy: FULL_POLICY,
    })
    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'attached-chrome',
    })
    expect(session.webrtcAvailable).toBe(false)
    expect(session.webrtcUnavailableReason).toBe('not-managed-chrome')

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service,
      authenticateUpgrade: async () => ({ principal: { accountId: 'owner', role: 'admin' }, policy: FULL_POLICY }),
      // Even when H.264 IS available on localhost, WebRTC fallback MUST pick binary (NOT h264)!
      detectH264CapabilitiesFn: async () => ({ available: true, ffmpegPath: 'ffmpeg', encoder: 'libx264' }),
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&transport=webrtc`,
    )
    const msgs: Array<Record<string, unknown>> = []
    ws.on('message', (data, isBinary) => {
      if (!isBinary) msgs.push(JSON.parse(String(data)) as Record<string, unknown>)
    })
    await new Promise<void>(resolve => ws.once('open', resolve))
    await new Promise(r => setTimeout(r, 80))

    expect(
      msgs.some(m =>
        m.type === 'webrtc-fallback' && m.reason === 'not-managed-chrome' && m.fallbackTransport === 'binary'
      ),
    ).toBe(true)
    const transportMsg = msgs.find(m => m.type === 'transport' && m.activeTransport === 'binary')
    expect(transportMsg).toBeDefined()
    expect(transportMsg!.webrtcAvailable).toBe(false)
    expect(transportMsg!.webrtcUnavailableReason).toBe('not-managed-chrome')
    expect(transportMsg!.h264Available).toBe(true)
    ws.close() // UI verification: BrowserStreamModeMenuPanel disables WebRTC button with clear tooltip on attached Chrome
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })

    const metricsStore = createBrowserStreamMetricsStore()
    metricsStore.setTransport('binary', {
      fallbackReason: 'not-managed-chrome',
      webrtcAvailable: false,
      webrtcUnavailableReason: 'not-managed-chrome',
      h264Available: true,
    })
    const onSelect = vi.fn()
    await act(async () => {
      root!.render(
        <BrowserStreamModeMenuPanel
          zh
          streamMode="auto"
          streamQuality="auto"
          metricsStore={metricsStore}
          onSelectStreamMode={onSelect}
          onSelectStreamQuality={() => {}}
        />,
      )
    })

    const webrtcBtn = host.querySelector<HTMLButtonElement>('[data-stream-mode-option="webrtc"]')
    const h264Btn = host.querySelector<HTMLButtonElement>('[data-stream-mode-option="h264"]')
    expect(webrtcBtn).not.toBeNull()
    expect(webrtcBtn!.disabled).toBe(true)
    expect(webrtcBtn!.getAttribute('aria-disabled')).toBe('true')
    expect(webrtcBtn!.getAttribute('title')).toBe('仅托管浏览器可用')
    expect(h264Btn!.disabled).toBe(false)
    expect(host.querySelector('[data-stream-fallback-status="true"]')?.textContent).toContain('仅托管浏览器可用')

    await act(async () => {
      webrtcBtn!.click()
    })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('gates WebRTC webrtcActive and webrtc-connected strictly on BOTH ICE connected AND first actual decoded video frame', async () => {
    const origPc = (globalThis as Record<string, unknown>).RTCPeerConnection
    cleanups.push(async () => {
      if (origPc !== undefined) (globalThis as Record<string, unknown>).RTCPeerConnection = origPc
      else delete (globalThis as Record<string, unknown>).RTCPeerConnection
    })

    let latestPc: FakePeerConnection | undefined
    class FakePeerConnection {
      connectionState: RTCPeerConnectionState = 'new'
      iceConnectionState: RTCIceConnectionState = 'new'
      localDescription: { sdp: string } | null = null
      ontrack: ((ev: { streams: readonly unknown[]; track: unknown }) => void) | null = null
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null
      onconnectionstatechange: (() => void) | null = null
      oniceconnectionstatechange: (() => void) | null = null
      closed = false
      constructor() {
        latestPc = this
      }
      async setRemoteDescription() {}
      async addIceCandidate() {}
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0\r\nfake-answer' }
      }
      async setLocalDescription(desc: { sdp: string }) {
        this.localDescription = desc
      }
      close() {
        this.closed = true
      }
    }
    ;(globalThis as Record<string, unknown>).RTCPeerConnection = FakePeerConnection

    let rvfcCb: (() => void) | undefined
    const fakeVideo = {
      srcObject: null as unknown,
      videoWidth: 0,
      videoHeight: 0,
      readyState: 0,
      play: vi.fn(async () => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      requestVideoFrameCallback: vi.fn((cb: () => void) => {
        rvfcCb = cb
        return 1
      }),
      cancelVideoFrameCallback: vi.fn(),
    } as unknown as HTMLVideoElement

    const signals: Array<Record<string, unknown>> = []
    const activeChanges: boolean[] = []
    const client = createBrowserWebRtcClient({
      getVideoElement: () => fakeVideo,
      sendSignal: payload => signals.push(payload),
      onActiveChange: next => activeChanges.push(next),
      negotiationTimeoutMs: 500,
    })

    await client.handleOffer('v=0\r\nfake-offer')
    expect(signals.some(s => s.type === 'webrtc-answer')).toBe(true)

    // 1. Firing ontrack alone MUST NOT activate WebRTC or send webrtc-connected!
    latestPc!.ontrack?.({ streams: [{ id: 'stream-1' }], track: {} })
    expect(client.isActive()).toBe(false)
    expect(activeChanges).toEqual([])
    expect(signals.some(s => s.type === 'webrtc-connected')).toBe(false)

    // 2. ICE reaches connected, but NO decoded frame yet -> STILL MUST NOT send webrtc-connected!
    latestPc!.connectionState = 'connected'
    latestPc!.iceConnectionState = 'connected'
    latestPc!.onconnectionstatechange?.()
    expect(client.isActive()).toBe(false)
    expect(signals.some(s => s.type === 'webrtc-connected')).toBe(false) // 3. First actual decoded video frame paints via requestVideoFrameCallback -> NOW promote & send webrtc-connected!
    ;(fakeVideo as { videoWidth: number; videoHeight: number }).videoWidth = 1280
    ;(fakeVideo as { videoWidth: number; videoHeight: number }).videoHeight = 800
    rvfcCb!()
    expect(client.isActive()).toBe(true)
    expect(activeChanges).toEqual([true])
    expect(signals.filter(s => s.type === 'webrtc-connected')).toHaveLength(1)
    client.stop()

    // 4. Timeout test: if ICE connects or track arrives without a decoded frame within timeout -> stays inactive & falls back!
    signals.length = 0
    activeChanges.length = 0
    rvfcCb = undefined
    const timeoutClient = createBrowserWebRtcClient({
      getVideoElement: () => fakeVideo,
      sendSignal: payload => signals.push(payload),
      onActiveChange: next => activeChanges.push(next),
      negotiationTimeoutMs: 50,
    })
    await timeoutClient.handleOffer('v=0\r\nfake-offer-2')
    latestPc!.ontrack?.({ streams: [{ id: 'stream-2' }], track: {} })
    await new Promise(r => setTimeout(r, 90))
    expect(timeoutClient.isActive()).toBe(false)
    expect(activeChanges).toEqual([])
    expect(signals.some(s => s.type === 'webrtc-connected')).toBe(false)
    expect(signals.some(s => s.type === 'webrtc-fallback' && s.reason === 'client-webrtc-timeout')).toBe(true)
    timeoutClient.stop()

    // 5. Fallback path without requestVideoFrameCallback: requires loadeddata with videoWidth > 0 AND ICE connected/completed
    signals.length = 0
    activeChanges.length = 0
    const listeners = new Map<string, Set<() => void>>()
    const videoNoRvfc = {
      srcObject: null as unknown,
      videoWidth: 0,
      videoHeight: 0,
      readyState: 0,
      play: vi.fn(async () => {}),
      addEventListener: vi.fn((name: string, fn: () => void) => {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name)!.add(fn)
      }),
      removeEventListener: vi.fn((name: string, fn: () => void) => {
        listeners.get(name)?.delete(fn)
      }),
    } as unknown as HTMLVideoElement

    const loadedDataClient = createBrowserWebRtcClient({
      getVideoElement: () => videoNoRvfc,
      sendSignal: payload => signals.push(payload),
      onActiveChange: next => activeChanges.push(next),
      negotiationTimeoutMs: 500,
    })
    await loadedDataClient.handleOffer('v=0\r\nfake-offer-3')
    latestPc!.ontrack?.({ streams: [{ id: 'stream-3' }], track: {} })
    // loadeddata with videoWidth === 0 must NOT promote!
    for (const fn of listeners.get('loadeddata') ?? []) fn()
    expect(loadedDataClient.isActive()).toBe(false) // loadeddata with videoWidth > 0 BEFORE ICE connected must STILL NOT promote!
    ;(videoNoRvfc as { videoWidth: number; videoHeight: number }).videoWidth = 1280
    ;(videoNoRvfc as { videoWidth: number; videoHeight: number }).videoHeight = 720
    for (const fn of listeners.get('loadeddata') ?? []) fn()
    expect(loadedDataClient.isActive()).toBe(false)
    expect(signals.some(s => s.type === 'webrtc-connected')).toBe(false)
    // Once iceConnectionState reaches 'completed', now BOTH gates hold -> promotes immediately!
    latestPc!.iceConnectionState = 'completed'
    latestPc!.oniceconnectionstatechange?.()
    expect(loadedDataClient.isActive()).toBe(true)
    expect(signals.filter(s => s.type === 'webrtc-connected')).toHaveLength(1)
    loadedDataClient.stop()
  })
})
