// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import React, { act, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import {
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  buildManagedChromeSpawnSpec,
  computeChromeExtensionIdFromManifestKey,
  CORDISX_WEBRTC_EXTENSION_ID,
  encodeBinaryH264Frame,
  encodeBinaryScreencastFrame,
  isWebRtcCapturableUrl,
  resolveBundledWebRtcExtensionDir,
  validateAndSanitizeLaunchConfig,
} from '../src/index.js'
import type { BrowserCdpApiClient } from '../src/ui/browser-cdp-api.js'
import { BrowserCdpPane } from '../src/ui/BrowserCdpPane.js'
import {
  BROWSER_STREAM_MODE_STORAGE_KEY,
  BROWSER_STREAM_QUALITY_STORAGE_KEY,
  createBrowserStreamMetricsStore,
  formatStreamMetricsPillText,
  loadBrowserStreamMode,
  loadBrowserStreamQuality,
  saveBrowserStreamMode,
  saveBrowserStreamQuality,
} from '../src/ui/stream-transport.js'
import { createWebCodecsH264Renderer, deriveAvcCodecFromAnnexB } from '../src/ui/webcodecs-h264-renderer.js'

const FULL_POLICY = { isAdmin: true, can: () => true }

async function startWebRtcMockCdpServer(options: {
  readonly pageUrl?: string
  readonly allowLoadUnpacked?: boolean
  readonly emitOffer?: boolean
} = {}) {
  const { pageUrl = 'https://docs.example.com/', allowLoadUnpacked = true, emitOffer = true } = options
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  const extensionSignalsReceived: Array<Record<string, unknown>> = []
  let activeSocket: WebSocket | undefined
  let extensionLoaded = false

  wss.on('connection', ws => {
    activeSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      calls.push({ method: msg.method, params: msg.params ?? {} })
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      const fail = (message: string) => ws.send(JSON.stringify({ id: msg.id, error: { code: -32601, message } }))

      if (msg.method === 'Extensions.loadUnpacked') {
        if (!allowLoadUnpacked) return fail('Extensions.loadUnpacked is not enabled')
        extensionLoaded = true
        return reply({ id: CORDISX_WEBRTC_EXTENSION_ID })
      }
      if (msg.method === 'Target.getTargets') {
        const list: Array<Record<string, unknown>> = [
          { targetId: 't-1', type: 'page', title: 'Docs', url: pageUrl },
        ]
        if (extensionLoaded) {
          list.push({
            targetId: 'ext-sw-1',
            type: 'service_worker',
            url: `chrome-extension://${CORDISX_WEBRTC_EXTENSION_ID}/background.js`,
          })
        }
        return reply({ targetInfos: list })
      }
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: msg.params?.targetId === 'ext-sw-1' ? 'cdp-ext-sw' : 'cdp-page-1' })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') })
      }
      if (msg.method === 'Runtime.evaluate' && msg.sessionId === 'cdp-ext-sw') {
        const expr = String(msg.params?.expression ?? '')
        const match = /__cordisxReceiveSignal\((.*)\)$/u.exec(expr)
        if (match?.[1]) {
          const parsed = JSON.parse(JSON.parse(match[1]) as string) as Record<string, unknown>
          extensionSignalsReceived.push(parsed)
          if (parsed.type === 'webrtc-start' && emitOffer) {
            queueMicrotask(() => {
              activeSocket?.send(
                JSON.stringify({
                  method: 'Runtime.bindingCalled',
                  sessionId: 'cdp-ext-sw',
                  params: {
                    name: '__cordisxEmitSignal',
                    payload: JSON.stringify({
                      type: 'webrtc-offer',
                      streamKey: parsed.streamKey,
                      sdp: 'v=0\r\nmock-offer-sdp',
                    }),
                  },
                }),
              )
            })
          }
        }
        return reply({ result: { value: true } })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/webrtc`,
    calls,
    extensionSignalsReceived,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

describe('Phase 2 WebCodecs H.264 renderer, WebRTC companion & toolbar mode/quality switcher', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('validates bundled MV3 extension manifest/pinned ID and forbids user-supplied extension flags in launch sanitizer', () => {
    const extDir = resolveBundledWebRtcExtensionDir()
    expect(extDir).toBeDefined()
    const manifest = JSON.parse(readFileSync(path.join(extDir!, 'manifest.json'), 'utf8')) as {
      manifest_version: number
      key: string
      permissions: string[]
      background: { service_worker: string }
    }
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.permissions).toEqual(expect.arrayContaining(['tabCapture', 'offscreen', 'tabs']))
    expect(manifest.background.service_worker).toBe('background.js')
    expect(computeChromeExtensionIdFromManifestKey(manifest.key)).toBe(CORDISX_WEBRTC_EXTENSION_ID)

    expect(isWebRtcCapturableUrl('https://github.com/cordisx')).toBe(true)
    expect(isWebRtcCapturableUrl('http://127.0.0.1:3000')).toBe(true)
    expect(isWebRtcCapturableUrl('chrome://settings')).toBe(false)
    expect(isWebRtcCapturableUrl('about:blank')).toBe(false)
    expect(isWebRtcCapturableUrl('chrome-extension://abc/page.html')).toBe(false)

    // User-supplied extension debugging flags MUST be rejected even for admins
    const rejected = validateAndSanitizeLaunchConfig(
      {
        extraArgs: ['--enable-unsafe-extension-debugging', '--allowlisted-extension-id=evil'],
      },
      FULL_POLICY,
    )
    expect(rejected.ok).toBe(false)

    // Internal buildManagedChromeSpawnSpec adds pinned extension flags cleanly
    const validated = validateAndSanitizeLaunchConfig({ headless: false }, FULL_POLICY)
    expect(validated.ok).toBe(true)
    if (!validated.ok) return
    const spec = buildManagedChromeSpawnSpec({
      resolvedExecutable: '/usr/bin/google-chrome',
      isolatedUserDataDir: '/tmp/managed-webrtc-test',
      sanitized: validated.config,
      webrtcExtensionId: CORDISX_WEBRTC_EXTENSION_ID,
    })
    expect(spec.args).toContain('--enable-unsafe-extension-debugging')
    expect(spec.args).toContain(`--allowlisted-extension-id=${CORDISX_WEBRTC_EXTENSION_ID}`)
  })

  it('enforces keyframe gating, VideoFrame.close() in finally, and automatic binary fallback on VideoDecoder error/absence', () => {
    const spsKey = Uint8Array.from([
      0x00,
      0x00,
      0x00,
      0x01,
      0x67,
      0x64,
      0x00,
      0x28,
      0x00,
      0x00,
      0x00,
      0x01,
      0x65,
      0x88,
      0x01,
    ])
    expect(deriveAvcCodecFromAnnexB(spsKey)).toBe('avc1.640028')

    // 1. When VideoDecoder is unavailable -> immediately fires onFatalError once for fallback
    const origDecoder = (globalThis as Record<string, unknown>).VideoDecoder
    const origChunk = (globalThis as Record<string, unknown>).EncodedVideoChunk
    delete (globalThis as Record<string, unknown>).VideoDecoder
    delete (globalThis as Record<string, unknown>).EncodedVideoChunk
    cleanups.push(async () => {
      if (origDecoder !== undefined) (globalThis as Record<string, unknown>).VideoDecoder = origDecoder
      else delete (globalThis as Record<string, unknown>).VideoDecoder
      if (origChunk !== undefined) (globalThis as Record<string, unknown>).EncodedVideoChunk = origChunk
      else delete (globalThis as Record<string, unknown>).EncodedVideoChunk
    })

    const missingErrors: Error[] = []
    const unsupportedRenderer = createWebCodecsH264Renderer({
      getCanvas: () => null,
      getFallbackDimensions: () => ({ width: 800, height: 600 }),
      onFatalError: err => missingErrors.push(err),
    })
    expect(
      unsupportedRenderer.enqueueChunk({
        data: spsKey,
        isKeyframe: true,
        seq: 1,
        deviceWidth: 800,
        deviceHeight: 600,
      }),
    ).toBe(false)
    expect(missingErrors).toHaveLength(1)

    // 2. With mock VideoDecoder: gates delta frames before keyframe, draws, closes VideoFrame in finally even on throw!
    let configuredWith: Record<string, unknown> | undefined
    const decodedChunks: Array<{ type: string; timestamp: number }> = []
    let outputCb:
      | ((frame: { displayWidth: number; displayHeight: number; timestamp: number; close: () => void }) => void)
      | undefined
    let errorCb: ((err: unknown) => void) | undefined

    class FakeEncodedVideoChunk {
      readonly type: string
      readonly timestamp: number
      readonly data: BufferSource
      constructor(init: { type: string; timestamp: number; data: BufferSource }) {
        this.type = init.type
        this.timestamp = init.timestamp
        this.data = init.data
      }
    }
    class FakeVideoDecoder {
      state = 'unconfigured'
      decodeQueueSize = 0
      constructor(init: { output: typeof outputCb; error: typeof errorCb }) {
        outputCb = init.output
        errorCb = init.error
      }
      configure(cfg: Record<string, unknown>) {
        configuredWith = cfg
        this.state = 'configured'
      }
      decode(chunk: FakeEncodedVideoChunk) {
        decodedChunks.push({ type: chunk.type, timestamp: chunk.timestamp })
      }
      close() {
        this.state = 'closed'
      }
    }
    ;(globalThis as Record<string, unknown>).VideoDecoder = FakeVideoDecoder
    ;(globalThis as Record<string, unknown>).EncodedVideoChunk = FakeEncodedVideoChunk

    let widthSets = 0
    let _w = 0
    let _h = 0
    let shouldThrowOnDraw = false
    const drawImage = vi.fn(() => {
      if (shouldThrowOnDraw) throw new Error('gpu-draw-boom')
    })
    const fakeCanvas = {
      get width() {
        return _w
      },
      set width(v: number) {
        widthSets += 1
        _w = v
      },
      get height() {
        return _h
      },
      set height(v: number) {
        _h = v
      },
      getContext: vi.fn(() => ({ drawImage }) as unknown as CanvasRenderingContext2D),
    } as unknown as HTMLCanvasElement

    const skippedSeqs: number[] = []
    const paintedSeqs: number[] = []
    const fatalErrors: Error[] = []

    const renderer = createWebCodecsH264Renderer({
      getCanvas: () => fakeCanvas,
      getFallbackDimensions: () => ({ width: 800, height: 600 }),
      onChunkSkipped: seq => skippedSeqs.push(seq),
      onFramePainted: info => paintedSeqs.push(info.seq),
      onFatalError: err => fatalErrors.push(err),
    })

    // Delta before first keyframe is skipped (and ack-unblocked)
    expect(
      renderer.enqueueChunk({
        data: Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a]),
        isKeyframe: false,
        seq: 10,
        deviceWidth: 1280,
        deviceHeight: 720,
      }),
    ).toBe(false)
    expect(skippedSeqs).toEqual([10])

    // First keyframe configures hardware low-latency decoder with SPS-derived codec
    expect(
      renderer.enqueueChunk({
        data: spsKey,
        isKeyframe: true,
        seq: 11,
        deviceWidth: 1280,
        deviceHeight: 720,
      }),
    ).toBe(true)
    expect(configuredWith).toEqual({
      codec: 'avc1.640028',
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    })

    // Deliver two VideoFrames at identical dimensions -> canvas.width mutated ONLY ONCE & every VideoFrame closed!
    const close1 = vi.fn()
    outputCb!({ displayWidth: 1280, displayHeight: 720, timestamp: decodedChunks[0]!.timestamp, close: close1 })
    expect(close1).toHaveBeenCalledTimes(1)
    expect(paintedSeqs).toEqual([11])
    expect(widthSets).toBe(1)

    renderer.enqueueChunk({
      data: Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a]),
      isKeyframe: false,
      seq: 12,
      deviceWidth: 1280,
      deviceHeight: 720,
    })
    const close2 = vi.fn()
    outputCb!({ displayWidth: 1280, displayHeight: 720, timestamp: decodedChunks[1]!.timestamp, close: close2 })
    expect(close2).toHaveBeenCalledTimes(1)
    expect(widthSets).toBe(1) // unchanged!

    // Even if drawImage throws, VideoFrame.close() STILL executes in finally AND triggers fatal fallback!
    shouldThrowOnDraw = true
    const close3 = vi.fn()
    outputCb!({ displayWidth: 1280, displayHeight: 720, timestamp: 999, close: close3 })
    expect(close3).toHaveBeenCalledTimes(1)
    expect(fatalErrors).toHaveLength(1)
    expect(fatalErrors[0]!.message).toContain('gpu-draw-boom')
    renderer.dispose()
  })

  it('relays WebRTC offer/answer/ICE on Managed Chrome, pauses CDP screencast on connect, and falls back after timeout', async () => {
    const mockCdp = await startWebRtcMockCdpServer({ pageUrl: 'https://app.example.com/', emitOffer: true })
    cleanups.push(() => mockCdp.close())

    const service = new BrowserCdpSessionService({ discoverFn: async () => [] })
    cleanups.push(() => service.close())

    // Simulate a Managed Chrome session using fake processManager launch
    const fakeProc = new (await import('node:events')).EventEmitter() as import('node:child_process').ChildProcess
    const { PassThrough } = await import('node:stream')
    ;(fakeProc as { stderr: PassThrough; stdout: PassThrough }).stderr = new PassThrough()
    ;(fakeProc as { stdout: PassThrough }).stdout = new PassThrough()
    ;(fakeProc as { exitCode: number | null; killed: boolean }).exitCode = null
    ;(fakeProc as { killed: boolean }).killed = false
    fakeProc.kill = (() => {
      ;(fakeProc as { killed: boolean }).killed = true
      queueMicrotask(() => fakeProc.emit('exit', 0, 'SIGTERM'))
      return true
    }) as import('node:child_process').ChildProcess['kill']

    const managedService = new BrowserCdpSessionService({
      discoverFn: async () => [],
      processManager: new (await import('../src/index.js')).ManagedBrowserProcessManager({
        resolveExecutableFn: () => '/usr/bin/google-chrome',
        spawnFn: () => {
          queueMicrotask(() => {
            ;(fakeProc as { stderr: PassThrough }).stderr.write(`DevTools listening on ${mockCdp.wsUrl}\n`)
          })
          return fakeProc
        },
      }),
    })
    cleanups.push(() => managedService.close())

    await managedService.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: { id: 'managed-rtc', name: 'Managed RTC', mode: 'managed-launch', enabled: true },
      policy: FULL_POLICY,
    })
    const session = await managedService.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'managed-rtc',
    })

    const httpServer = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server: httpServer,
      service: managedService,
      authenticateUpgrade: async () => ({ principal: { accountId: 'owner', role: 'admin' }, policy: FULL_POLICY }),
      detectH264CapabilitiesFn: async () => ({ available: false, reason: 'no-ffmpeg' }),
      webrtcNegotiationTimeoutMs: 140,
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => httpServer.close(() => resolve())))
    const { port } = httpServer.address() as AddressInfo

    // 1. Successful WebRTC negotiation: receives webrtc-offer, sends answer + ICE + webrtc-connected
    const ws1 = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&transport=auto`,
    )
    const msgs1: Array<Record<string, unknown>> = []
    ws1.on('message', (data, isBinary) => {
      if (!isBinary) msgs1.push(JSON.parse(String(data)) as Record<string, unknown>)
    })
    await new Promise<void>(resolve => ws1.once('open', resolve))
    await new Promise(r => setTimeout(r, 100))

    expect(msgs1.some(m => m.type === 'webrtc-offer' && m.sdp === 'v=0\r\nmock-offer-sdp')).toBe(true)
    ws1.send(JSON.stringify({ type: 'webrtc-answer', sdp: 'v=0\r\nmock-answer-sdp' }))
    ws1.send(JSON.stringify({ type: 'webrtc-ice', candidate: { candidate: 'candidate:1' } }))
    ws1.send(JSON.stringify({ type: 'webrtc-connected' }))
    await new Promise(r => setTimeout(r, 80))

    expect(mockCdp.extensionSignalsReceived.some(s => s.type === 'webrtc-answer' && s.sdp === 'v=0\r\nmock-answer-sdp'))
      .toBe(true)
    expect(mockCdp.extensionSignalsReceived.some(s => s.type === 'webrtc-ice')).toBe(true)
    expect(
      msgs1.some(m => m.type === 'transport' && m.activeTransport === 'webrtc' && m.autoReason === 'managed-webrtc'),
    ).toBe(true)
    // CDP screencast was NOT started while WebRTC succeeded cleanly!
    expect(mockCdp.calls.filter(c => c.method === 'Page.startScreencast')).toHaveLength(0)
    ws1.close()

    // 2. Timeout fallback: if client never sends webrtc-connected within negotiation timeout, emits webrtc-fallback & starts binary screencast!
    const ws2 = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=${session.sessionId}&targetId=t-1&transport=webrtc`,
    )
    const msgs2: Array<Record<string, unknown>> = []
    ws2.on('message', (data, isBinary) => {
      if (!isBinary) msgs2.push(JSON.parse(String(data)) as Record<string, unknown>)
    })
    await new Promise<void>(resolve => ws2.once('open', resolve))
    await new Promise(r => setTimeout(r, 260))

    expect(
      msgs2.some(m =>
        m.type === 'webrtc-fallback' && m.reason === 'webrtc-negotiation-timeout' && m.fallbackTransport === 'binary'
      ),
    ).toBe(true)
    expect(msgs2.some(m => m.type === 'transport' && m.activeTransport === 'binary')).toBe(true)
    expect(mockCdp.calls.some(c => c.method === 'Page.startScreencast')).toBe(true)
    ws2.close()
  })

  it('persists stream mode & quality preset, updates FPS pill at 1Hz, and causes ZERO per-frame BrowserCdpPane React re-renders', async () => {
    // 1. Persistence helpers
    saveBrowserStreamMode('h264')
    saveBrowserStreamQuality('sharp')
    expect(window.localStorage.getItem(BROWSER_STREAM_MODE_STORAGE_KEY)).toBe('h264')
    expect(window.localStorage.getItem(BROWSER_STREAM_QUALITY_STORAGE_KEY)).toBe('sharp')
    expect(loadBrowserStreamMode()).toBe('h264')
    expect(loadBrowserStreamQuality()).toBe('sharp')

    // 2. 1Hz FPS meter batches frame ticks and notifies only on sample tick
    let fakeNow = 1000
    const meter = createBrowserStreamMetricsStore({ sampleIntervalMs: 50, now: () => fakeNow })
    const notifications: string[] = []
    meter.subscribe(() => notifications.push(formatStreamMetricsPillText(meter.getSnapshot())))
    meter.setTransport('h264', { autoReason: 'remote-bandwidth' })
    meter.start()
    for (let i = 0; i < 30; i += 1) {
      meter.recordFrame(1)
    }
    // Recording 30 frames triggers ZERO immediate notifications!
    expect(notifications).toHaveLength(1) // only the setTransport call
    fakeNow = 2000
    await new Promise(r => setTimeout(r, 70))
    meter.stop()
    expect(meter.getSnapshot().fps).toBe(30)
    expect(formatStreamMetricsPillText(meter.getSnapshot())).toBe('H.264 · 30 fps') // 3. Full BrowserCdpPane UI test: toolbar mode/quality switcher + live WS setTransport/setQuality + ZERO per-frame React re-renders!
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const runtimeHandle = installSharedReactRuntime(document, { externalStyles: true })
    cleanups.push(async () => {
      runtimeHandle.dispose()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })
    window.localStorage.clear()

    const sentWsMessages: string[] = []
    let latestFakeWs: {
      readyState: number
      binaryType: string
      onopen: (() => void) | null
      onmessage: ((ev: { data: unknown }) => void) | null
      onclose: (() => void) | null
      onerror: (() => void) | null
      send: (data: string) => void
      close: () => void
    } | null = null

    const origWs = globalThis.WebSocket
    class FakeBrowserWebSocket {
      static readonly OPEN = 1
      readyState = 1
      binaryType = 'arraybuffer'
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: unknown }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(public readonly url: string) {
        latestFakeWs = this
        queueMicrotask(() => this.onopen?.())
      }
      send(data: string) {
        sentWsMessages.push(data)
      }
      close() {
        this.readyState = 3
      }
    }
    ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeBrowserWebSocket
    const origCreateImageBitmap = globalThis.createImageBitmap
    ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = vi.fn(async () => ({
      width: 1280,
      height: 800,
      close: vi.fn(),
    }))
    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext

    cleanups.push(async () => {
      ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs
      ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateImageBitmap
      HTMLCanvasElement.prototype.getContext = origGetContext
    })

    const api: BrowserCdpApiClient = {
      listProfiles: async () => ({
        profiles: [],
        lockedIds: [],
        canManagePlatform: false,
        canLaunchPrivileged: false,
        canManageProfiles: true,
        canComment: true,
        canInteract: true,
        meshAttached: false,
      }),
      saveProfile: async () => {
        throw new Error('unused')
      },
      deleteProfile: async () => {},
      setProfileLock: async () => {},
      discoverLocal: async () => [],
      listSessions: async () => [],
      startSession: async () => {
        throw new Error('unused')
      },
      stopSession: async () => {},
      listTargets: async () => [],
      createTarget: async () => [],
      activateTarget: async () => [],
      closeTarget: async () => [],
      navigate: async () => ({}),
      setViewport: async () => {},
      inspectPoint: async () => {
        throw new Error('unused')
      },
      captureScreenshot: async () => {
        throw new Error('unused')
      },
      interact: async () => {},
      buildStreamWsUrl: (sid, opts) =>
        `ws://127.0.0.1/api/browser-cdp/stream?sessionId=${sid}&transport=${opts?.transport ?? 'auto'}&quality=${
          opts?.quality ?? 'balanced'
        }`,
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
    })

    let paneRenders = 0
    await act(async () => {
      root!.render(
        <Profiler
          id="browser-cdp-pane"
          onRender={() => {
            paneRenders += 1
          }}
        >
          <BrowserCdpPane
            apiClient={api}
            disableEffectsStream
            initialSession={{
              sessionId: 'bs-stream-ui',
              profileName: 'Local Chrome',
              mode: 'auto-discover',
              status: 'connected',
              activeTargetId: 't-1',
              activeUrl: 'https://example.com',
              createdAt: new Date().toISOString(),
            }}
            context={{
              pane: {
                paneId: 'pane-1',
                type: 'browser-cdp',
                title: 'Browser',
                params: {},
                scope: 'conversation',
              },
              activeConversationId: 'conv-1',
              locale: 'zh-CN',
              updatePane: () => {},
              closePane: () => {},
              submitReviewComment: async () => {},
            }}
          />
        </Profiler>,
      )
    })

    // Receive initial transport status + binary frame to settle streaming/hasPaintedFrame state
    const sampleFrame = encodeBinaryScreencastFrame({
      seq: 1,
      deviceWidth: 1280,
      deviceHeight: 800,
      pageScaleFactor: 1,
      format: 'jpeg',
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
    })
    await act(async () => {
      latestFakeWs!.onmessage?.({
        data: JSON.stringify({
          type: 'transport',
          activeTransport: 'binary',
          requestedTransport: 'auto',
          autoReason: 'local-low-latency',
        }),
      })
      latestFakeWs!.onmessage?.({ data: sampleFrame.buffer })
      await new Promise(r => setTimeout(r, 20))
    })

    const rendersAfterWarmup = paneRenders
    // Push 40 rapid binary frames -> ZERO additional BrowserCdpPane React re-renders!
    await act(async () => {
      for (let seq = 2; seq <= 41; seq += 1) {
        const pkt = encodeBinaryScreencastFrame({
          seq,
          deviceWidth: 1280,
          deviceHeight: 800,
          pageScaleFactor: 1,
          format: 'jpeg',
          data: Buffer.from([0xff, 0xd8, seq & 0xff, 0xff, 0xd9]).toString('base64'),
        })
        latestFakeWs!.onmessage?.({ data: pkt.buffer })
      }
      await new Promise(r => setTimeout(r, 40))
    })
    expect(paneRenders).toBe(rendersAfterWarmup)

    // Verify subtle live pill (icon + FPS + quality preset) is rendered in toolbar AND video element exists for WebRTC
    const pill = host.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')
    expect(pill).not.toBeNull()
    expect(pill!.getAttribute('data-active-transport')).toBe('binary')
    expect(pill!.getAttribute('data-auto-reason')).toBe('local-low-latency')
    expect(pill!.textContent).not.toContain('Binary')
    expect(pill!.querySelector('[data-stream-transport-icon="binary"]')).not.toBeNull()
    expect(pill!.querySelector('[data-stream-pill-quality="balanced"]')?.textContent).toBe('均衡')
    expect(host.querySelector('video[data-webrtc-video="true"]')).not.toBeNull()

    // Click the toolbar Stream/FPS/Quality button directly -> opens its own anchored dropdown (NOT [⋮] menu!) -> select H.264 & Sharp quality!
    await act(async () => {
      pill!.click()
    })
    expect(document.querySelector('[data-browser-stream-popover="true"]')).not.toBeNull()
    expect(document.querySelector('[data-browser-settings-popover="true"]')).toBeNull()
    const h264Opt = document.querySelector<HTMLButtonElement>('[data-stream-mode-option="h264"]')
    expect(h264Opt).not.toBeNull()
    await act(async () => {
      h264Opt!.click()
    })
    expect(loadBrowserStreamMode()).toBe('h264')
    expect(sentWsMessages.some(m => m.includes('"setTransport"') && m.includes('"h264"'))).toBe(true)

    // Re-open anchored stream dropdown directly and select Sharp quality preset
    await act(async () => {
      pill!.click()
    })
    const sharpOpt = document.querySelector<HTMLButtonElement>('[data-stream-quality-option="sharp"]')
    expect(sharpOpt).not.toBeNull()
    await act(async () => {
      sharpOpt!.click()
    })
    expect(loadBrowserStreamQuality()).toBe('sharp')
    expect(sentWsMessages.some(m => m.includes('"setQuality"') && m.includes('"sharp"'))).toBe(true)
    expect(pill!.querySelector('[data-stream-pill-quality="sharp"]')?.textContent).toBe('高清')

    // Sanity check: pushing a type=2 H.264 chunk when VideoDecoder is absent sends automatic setTransport('binary') fallback!
    const origDecoder = (globalThis as Record<string, unknown>).VideoDecoder
    delete (globalThis as Record<string, unknown>).VideoDecoder
    sentWsMessages.length = 0
    await act(async () => {
      const h264Pkt = encodeBinaryH264Frame({
        seq: 50,
        deviceWidth: 1280,
        deviceHeight: 800,
        isKeyframe: true,
        data: Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f]),
      })
      latestFakeWs!.onmessage?.({ data: h264Pkt.buffer })
    })
    if (origDecoder !== undefined) (globalThis as Record<string, unknown>).VideoDecoder = origDecoder
    expect(sentWsMessages.some(m => m.includes('"setTransport"') && m.includes('"binary"'))).toBe(true)
  })
})
