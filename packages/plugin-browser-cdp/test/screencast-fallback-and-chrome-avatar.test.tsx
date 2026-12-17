// @vitest-environment jsdom
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { installSharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import {
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  CdpClient,
  clearChromeProfileAvatarCache,
  discoverRunningChromeEndpoints,
  readChromeProfileAvatar,
  type ScreencastFramePayload,
  type ScreencastHandle,
  toPublicDiscoveredEndpoint,
} from '../src/index.js'
import { buildBrowserIconStack, mapStagePointerToViewport } from '../src/ui/browser-cdp-pane-utils.js'
import { emitBrowserInteractionVisualEffect } from '../src/session-visual-effects.js'
import { type BrowserCdpApiClient, BrowserCdpPane } from '../src/ui/index.js'

const VALID_PNG_BYTES = Buffer.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
])

async function startOccludedMockCdpServer() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  let screenshotCount = 0
  let activeSocket: WebSocket | undefined
  wss.on('connection', ws => {
    activeSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: `cdp-s-${String(msg.params?.targetId)}` })
      }
      if (msg.method === 'Page.getLayoutMetrics') {
        return reply({ cssVisualViewport: { clientWidth: 640, clientHeight: 480, scale: 1 } })
      }
      if (msg.method === 'Page.captureScreenshot') {
        screenshotCount += 1
        return reply({ data: Buffer.from(`shot-${screenshotCount}`).toString('base64') })
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/occluded`,
    getScreenshotCount: () => screenshotCount,
    pushLiveScreencastFrame(cdpSessionId: string, sessionId = 701) {
      activeSocket?.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: cdpSessionId,
          params: {
            data: Buffer.from('live-frame').toString('base64'),
            sessionId,
            metadata: { deviceWidth: 640, deviceHeight: 480, pageScaleFactor: 1, timestamp: 999 },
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

describe('Screencast bootstrap/fallback poll, WS startStream serialization, Retina CSS dims & local Chrome avatar', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    clearChromeProfileAvatarCache()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('bootstraps frame 0 via Page.captureScreenshot with CSS dims, polls while occluded, auto-pauses on live frames, and stops cleanly', async () => {
    const mock = await startOccludedMockCdpServer()
    cleanups.push(() => mock.close())

    const client = new CdpClient(mock.wsUrl)
    await client.connect()
    cleanups.push(() => client.close())

    const frames: ScreencastFramePayload[] = []
    const handle = await client.startScreencast(
      'page-1',
      'bs-occluded',
      frame => {
        frames.push(frame)
      },
      {
        format: 'jpeg',
        quality: 72,
        maxWidth: 1280, // 2x Retina physical maxWidth must NOT leak into CSS deviceWidth
        maxHeight: 960,
        bootstrapDelayMs: 10,
        fallbackPollMs: 40,
      },
    )

    // 1. Frame 0 bootstraps quickly via Page.captureScreenshot using CSS dimensions from Page.getLayoutMetrics (640x480)
    await new Promise(r => setTimeout(r, 35))
    expect(frames.length).toBeGreaterThanOrEqual(1)
    expect(frames[0]?.deviceWidth).toBe(640)
    expect(frames[0]?.deviceHeight).toBe(480)

    // 2. Fallback poll continues emitting while Page.screencastFrame is silent
    await new Promise(r => setTimeout(r, 70))
    const countBeforeLive = frames.length
    expect(countBeforeLive).toBeGreaterThanOrEqual(2)

    // 3. Real Page.screencastFrame arrives -> auto-pauses fallback Page.captureScreenshot polling!
    mock.pushLiveScreencastFrame(handle.cdpSessionId, 701)
    await new Promise(r => setTimeout(r, 20))
    const shotsAtLive = mock.getScreenshotCount()
    await new Promise(r => setTimeout(r, 100))
    expect(mock.getScreenshotCount()).toBe(shotsAtLive)

    // 4. captureNow() with updated fit-pane CSS viewport dims pushes an immediate fresh frame at new dims
    await handle.captureNow({ viewportWidth: 500, viewportHeight: 700 })
    const resizedFrame = frames.at(-1)
    expect(resizedFrame?.deviceWidth).toBe(500)
    expect(resizedFrame?.deviceHeight).toBe(700)

    // 5. stop() clears timers & stops further captures
    await handle.stop()
    const shotsAfterStop = mock.getScreenshotCount()
    await new Promise(r => setTimeout(r, 80))
    expect(mock.getScreenshotCount()).toBe(shotsAfterStop)
  })

  it('serializes WS startStream with generation guard, runs single start on connect, dedupes identical setViewport, and stops stale handle on close', async () => {
    const startCalls: Array<{ targetId?: string; viewportWidth?: number; viewportHeight?: number }> = []
    const stopCalls: number[] = []
    let releaseSlowStart: (() => void) | undefined
    let holdNextStart = false

    const service = new BrowserCdpSessionService()
    const fakeHandles: ScreencastHandle[] = []
    let handleSeq = 0
    const viewportCalls: Array<Record<string, unknown>> = []
    let rebinderFn:
      | ((opts: {
        readonly mode: 'fit-pane' | 'native'
        readonly width?: number | undefined
        readonly height?: number | undefined
        readonly deviceScaleFactor?: number | undefined
        readonly targetId: string
      }) => Promise<void>)
      | undefined
    let lastVpKey = ''

    vi.spyOn(service, 'getSessionSummary').mockReturnValue({
      sessionId: 'bs-serial',
      profileName: 'Chrome',
      mode: 'auto-discover',
      status: 'connected',
      activeTargetId: 't-1',
      createdAt: new Date().toISOString(),
    })
    vi.spyOn(service, 'registerViewportRebinder').mockImplementation((_sid, fn) => {
      rebinderFn = fn
      return () => {
        if (rebinderFn === fn) rebinderFn = undefined
      }
    })
    vi.spyOn(service, 'setViewport').mockImplementation(async (_sid, vp) => {
      const key = `${vp.mode}|${vp.targetId}|${vp.width}|${vp.height}|${vp.deviceScaleFactor}`
      if (key === lastVpKey) return { mode: vp.mode === 'native' ? 'native' : 'fit-pane' }
      lastVpKey = key
      viewportCalls.push(vp as unknown as Record<string, unknown>)
      if (rebinderFn) {
        await rebinderFn({
          mode: vp.mode === 'native' ? 'native' : 'fit-pane',
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: vp.deviceScaleFactor,
          targetId: vp.targetId ?? 't-1',
        })
      }
      return { mode: vp.mode === 'native' ? 'native' : 'fit-pane' }
    })
    vi.spyOn(service, 'startScreencast').mockImplementation(async (_sid, _onFrame, opts = {}) => {
      const id = ++handleSeq
      startCalls.push({
        targetId: opts.targetId,
        viewportWidth: opts.viewportWidth,
        viewportHeight: opts.viewportHeight,
      })
      if (holdNextStart) {
        holdNextStart = false
        await new Promise<void>(resolve => {
          releaseSlowStart = resolve
        })
      }
      const h: ScreencastHandle = {
        targetId: opts.targetId ?? 't-1',
        cdpSessionId: `cdp-${id}`,
        captureNow: vi.fn(async () => {}),
        stop: vi.fn(async () => {
          stopCalls.push(id)
        }),
      }
      fakeHandles.push(h)
      return h
    })

    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wsController = attachBrowserCdpWebSocket({
      server,
      service,
      authenticateUpgrade: async () => ({
        principal: { accountId: 'u1', role: 'admin' },
        policy: { isAdmin: true, can: () => true },
      }),
    })
    cleanups.push(() => wsController.close())
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const { port } = server.address() as AddressInfo

    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/browser-cdp/stream?sessionId=bs-serial&targetId=t-1&mode=fit-pane&width=500&height=700&dpr=2`,
    )
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    await new Promise(r => setTimeout(r, 30))

    // Initial connect runs ONE single setViewport + ONE single startScreencast (no double stop/start!)
    expect(viewportCalls).toHaveLength(1)
    expect(startCalls).toHaveLength(1)
    expect(startCalls[0]).toEqual({ targetId: 't-1', viewportWidth: 500, viewportHeight: 700 })
    expect(stopCalls).toHaveLength(0)

    // Duplicate resize with identical dims is deduplicated (zero extra startScreencast)
    ws.send(JSON.stringify({ type: 'resize', mode: 'fit-pane', width: 500, height: 700, deviceScaleFactor: 2 }))
    await new Promise(r => setTimeout(r, 25))
    expect(startCalls).toHaveLength(1)

    // Closing WS while a new startScreencast is still in flight immediately stops the stale handle upon resolution
    holdNextStart = true
    ws.send(JSON.stringify({ type: 'resize', mode: 'fit-pane', width: 620, height: 720, deviceScaleFactor: 2 }))
    await new Promise(r => setTimeout(r, 25))
    expect(startCalls).toHaveLength(2)
    ws.close()
    await new Promise(r => setTimeout(r, 20))
    releaseSlowStart?.()
    await new Promise(r => setTimeout(r, 30))
    expect(stopCalls).toContain(1)
    expect(stopCalls).toContain(2)
  })

  it('preserves CSS frameDimensions in BrowserCdpPane even when decoded Retina JPEG naturalWidth is 2x physical pixels', async () => {
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.getElementById('root')!
    const sharedRuntime = installSharedReactRuntime(document)
    const root: Root = createRoot(container)
    cleanups.push(async () => {
      await act(async () => root.unmount())
      sharedRuntime.dispose()
      document.body.innerHTML = ''
    })

    const drawImage = vi.fn()
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D)
    const OriginalImage = globalThis.Image
    const OriginalWebSocket = globalThis.WebSocket

    let wsOnMessage: ((ev: { data: string }) => void) | null = null
    class MockClientWebSocket {
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(_url: string) {
        queueMicrotask(() => {
          wsOnMessage = ev => this.onmessage?.(ev)
        })
      }
      close() {}
    }
    class MockRetinaImage {
      naturalWidth = 960 // 2x physical Retina pixels for 480px CSS viewport
      naturalHeight = 1280 // 2x physical Retina pixels for 640px CSS viewport
      onload: (() => void) | null = null
      set src(_value: string) {
        this.onload?.()
      }
    }

    ;(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockClientWebSocket as unknown as typeof WebSocket
    ;(globalThis as unknown as { Image: typeof Image }).Image = MockRetinaImage as unknown as typeof Image

    cleanups.push(async () => {
      ;(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = OriginalWebSocket
      ;(globalThis as unknown as { Image: typeof Image }).Image = OriginalImage
      getContextSpy.mockRestore()
    })

    const interact = vi.fn(async () => {})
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
      listSessions: vi.fn(async () => []),
      listTargets: vi.fn(async () => []),
      setViewport: vi.fn(async () => {}),
      getFavicon: vi.fn(async () => ({})),
      interact,
      buildStreamWsUrl: () => 'ws://127.0.0.1/api/browser-cdp/stream?sessionId=bs-retina',
    } as unknown as BrowserCdpApiClient

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: {
            pane: { paneId: 'pane-retina', type: 'browser-cdp', title: 'Retina', params: {}, scope: 'conversation' },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane: vi.fn(),
            closePane: vi.fn(),
            submitReviewComment: vi.fn(async () => {}),
          },
          apiClient: api,
          disableWebSocket: false,
          initialSession: {
            sessionId: 'bs-retina',
            profileName: 'Chrome',
            mode: 'auto-discover',
            status: 'connected',
            activeTargetId: 't-1',
            activeUrl: 'https://example.com/',
            activeTitle: 'Example',
            createdAt: new Date().toISOString(),
          },
        }),
      )
      await Promise.resolve()
    })

    // While no frame painted yet, connecting status indicator is visible
    expect(container.querySelector('[data-browser-stream-state="connecting"]')).not.toBeNull()

    // Deliver WS frame with CSS viewport 480x640 (decoded JPEG is 2x Retina 960x1280)
    await act(async () => {
      wsOnMessage?.({
        data: JSON.stringify({
          type: 'frame',
          frame: {
            sessionId: 'bs-retina',
            targetId: 't-1',
            data: Buffer.from('retina-jpeg').toString('base64'),
            format: 'jpeg',
            deviceWidth: 480,
            deviceHeight: 640,
            pageScaleFactor: 1,
            seq: 1,
          },
        }),
      })
      await Promise.resolve()
    })

    // Canvas paints at physical 960x1280 AND connecting overlay clears
    const canvas = container.querySelector('canvas') as HTMLCanvasElement
    expect(canvas.width).toBe(960)
    expect(canvas.height).toBe(1280)
    expect(container.querySelector('[data-browser-stream-state]')).toBeNull()

    // Pointer click at midpoint of 480x640 stage maps to CSS (240, 320), NOT 2x skewed (480, 640)!
    const stage = container.querySelector('[data-browser-viewport="true"]') as HTMLDivElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 480,
      height: 640,
      right: 480,
      bottom: 640,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 240, clientY: 320 }))
    })
    expect(interact).toHaveBeenCalledWith(
      'bs-retina',
      expect.objectContaining({ kind: 'click', x: 240, y: 320 }),
      't-1',
    )
  })

  it('extracts local Chrome accountAvatarUrl and accountLabel from Local State and rejects path traversal, escaping symlinks, and fake images', async () => {
    const tempBase = await mkdtemp(path.join(os.tmpdir(), 'cordisx-chrome-avatar-'))
    cleanups.push(() => rm(tempBase, { recursive: true, force: true }))

    // 1. Valid fake Chrome userDataDir with Local State + valid PNG avatar
    const userDataDir = path.join(tempBase, 'Chrome')
    const profileDir = path.join(userDataDir, 'Profile 1')
    await mkdir(profileDir, { recursive: true })
    await writeFile(path.join(userDataDir, 'DevToolsActivePort'), '9222\n/devtools/browser/local-uuid-1\n', 'utf8')
    await writeFile(path.join(profileDir, 'Google Profile Picture.png'), VALID_PNG_BYTES)
    await writeFile(
      path.join(userDataDir, 'Local State'),
      JSON.stringify({
        profile: {
          last_used: 'Default',
          last_active_profiles: ['Profile 1'],
          info_cache: {
            'Profile 1': {
              gaia_name: 'YiJie',
              name: 'Work Profile',
              gaia_picture_file_name: 'Google Profile Picture.png',
              use_gaia_picture: true,
            },
          },
        },
      }),
      'utf8',
    )

    const avatarInfo = await readChromeProfileAvatar(userDataDir)
    expect(avatarInfo.accountLabel).toBe('YiJie')
    expect(avatarInfo.accountAvatarUrl).toBe(`data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`)

    // Also propagates through discoverRunningChromeEndpoints -> toPublicDiscoveredEndpoint -> buildBrowserIconStack
    const endpoints = await discoverRunningChromeEndpoints({
      platform: 'darwin',
      homeDir: path.join(tempBase, 'empty-home'),
      extraUserDataDirs: [userDataDir],
      probeNetwork: false,
    })
    expect(endpoints).toHaveLength(1)
    expect(endpoints[0]?.accountLabel).toBe('YiJie')
    expect(endpoints[0]?.accountAvatarUrl).toBe(avatarInfo.accountAvatarUrl)

    const pub = toPublicDiscoveredEndpoint(endpoints[0]!)
    expect(pub.accountLabel).toBe('YiJie')
    expect(pub.accountAvatarUrl).toBe(avatarInfo.accountAvatarUrl)

    const iconStack = buildBrowserIconStack({
      pageTitle: 'GitHub',
      url: 'https://github.com/',
      session: {
        sessionId: 'bs-1',
        profileName: 'Google Chrome',
        mode: 'auto-discover',
        status: 'connected',
        accountLabel: pub.accountLabel,
        accountAvatarUrl: pub.accountAvatarUrl,
        createdAt: new Date().toISOString(),
      },
      zh: true,
    })
    const accountLayer = iconStack.find(layer => layer.kind === 'account')
    expect(accountLayer?.label).toBe('YiJie')
    expect(accountLayer?.imageUrl).toBe(avatarInfo.accountAvatarUrl)

    // 2. Path traversal in gaia_picture_file_name is strictly rejected
    const outsideSecret = path.join(tempBase, 'secret.png')
    await writeFile(outsideSecret, VALID_PNG_BYTES)
    const traversalDir = path.join(tempBase, 'ChromeTraversal')
    await mkdir(path.join(traversalDir, 'Default'), { recursive: true })
    await writeFile(
      path.join(traversalDir, 'Local State'),
      JSON.stringify({
        profile: {
          last_used: 'Default',
          info_cache: {
            Default: {
              gaia_name: 'Attacker',
              gaia_picture_file_name: '../../secret.png',
              use_gaia_picture: true,
            },
          },
        },
      }),
      'utf8',
    )
    const traversalResult = await readChromeProfileAvatar(traversalDir)
    expect(traversalResult.accountLabel).toBe('Attacker')
    expect(traversalResult.accountAvatarUrl).toBeUndefined()

    // 3. Symlink escaping userDataDir is strictly rejected
    const symlinkDir = path.join(tempBase, 'ChromeSymlink')
    await mkdir(path.join(symlinkDir, 'Default'), { recursive: true })
    await symlink(outsideSecret, path.join(symlinkDir, 'Default', 'Google Profile Picture.png'))
    await writeFile(
      path.join(symlinkDir, 'Local State'),
      JSON.stringify({
        profile: {
          last_used: 'Default',
          info_cache: {
            Default: {
              gaia_name: 'SymlinkUser',
              gaia_picture_file_name: 'Google Profile Picture.png',
              use_gaia_picture: true,
            },
          },
        },
      }),
      'utf8',
    )
    const symlinkResult = await readChromeProfileAvatar(symlinkDir)
    expect(symlinkResult.accountLabel).toBe('SymlinkUser')
    expect(symlinkResult.accountAvatarUrl).toBeUndefined()

    // 4. Non-image file disguised as .png fails magic-byte check cleanly
    const fakeImgDir = path.join(tempBase, 'ChromeFakeImg')
    await mkdir(path.join(fakeImgDir, 'Default'), { recursive: true })
    await writeFile(path.join(fakeImgDir, 'Default', 'Google Profile Picture.png'), 'not a real png', 'utf8')
    await writeFile(
      path.join(fakeImgDir, 'Local State'),
      JSON.stringify({
        profile: {
          last_used: 'Default',
          info_cache: {
            Default: {
              gaia_name: 'FakeImgUser',
              gaia_picture_file_name: 'Google Profile Picture.png',
              use_gaia_picture: true,
            },
          },
        },
      }),
      'utf8',
    )
    const fakeImgResult = await readChromeProfileAvatar(fakeImgDir)
    expect(fakeImgResult.accountLabel).toBe('FakeImgUser')
    expect(fakeImgResult.accountAvatarUrl).toBeUndefined()
  })

  it('maps letterboxed/pillarboxed clicks against the painted image rect, coalesces passive:false wheel events, and emits ZERO overlay effects for scroll/hover/user actions', async () => {
    vi.useFakeTimers()
    cleanups.push(async () => {
      vi.useRealTimers()
    })

    // 1. Direct painted-rect coordinate mapping on letterboxed 800x600 stage showing 1280x800 frame (offsetY=50, renderHeight=500)
    const mockStage = {
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: 800,
        height: 600,
        right: 800,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    } as unknown as HTMLDivElement
    expect(mapStagePointerToViewport(mockStage, 400, 300, 1280, 800)).toMatchObject({ x: 640, y: 400 })
    expect(mapStagePointerToViewport(mockStage, 0, 50, 1280, 800)).toMatchObject({ x: 0, y: 0 })
    expect(mapStagePointerToViewport(mockStage, 800, 550, 1280, 800)).toMatchObject({ x: 1280, y: 800 })
    expect(mapStagePointerToViewport(mockStage, 400, 10, 1280, 800)).toMatchObject({ x: 640, y: 0 })

    // 2. Server-side visual effect policy: ZERO effects for user actions or scroll/hover; discrete AI actions preserved
    const emitted: unknown[] = []
    const emit = (input: unknown) => emitted.push(input)
    const fakeSess = { sessionId: 'bs-eff', viewportWidth: 1280, viewportHeight: 800 }
    emitBrowserInteractionVisualEffect(emit, fakeSess, { kind: 'scroll', x: 10, y: 10, deltaX: 0, deltaY: 120 }, 'ai')
    emitBrowserInteractionVisualEffect(emit, fakeSess, { kind: 'hover', x: 10, y: 10 }, 'ai')
    emitBrowserInteractionVisualEffect(emit, fakeSess, { kind: 'click', x: 10, y: 10 }, 'user')
    emitBrowserInteractionVisualEffect(emit, fakeSess, { kind: 'scroll', x: 10, y: 10, deltaX: 0, deltaY: 120 }, 'user')
    expect(emitted).toHaveLength(0)
    emitBrowserInteractionVisualEffect(emit, fakeSess, { kind: 'click', x: 50, y: 60 }, 'ai')
    expect(emitted).toHaveLength(1)

    // 3. Mounted BrowserCdpPane: non-passive wheel prevents default, coalesces rapid deltas, and renders ZERO scroll overlay effects
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.getElementById('root')!
    const sharedRuntime = installSharedReactRuntime(document)
    const root: Root = createRoot(container)
    cleanups.push(async () => {
      await act(async () => root.unmount())
      sharedRuntime.dispose()
      document.body.innerHTML = ''
    })

    const interact = vi.fn(async () => {})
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
      listSessions: vi.fn(async () => []),
      listTargets: vi.fn(async () => []),
      setViewport: vi.fn(async () => {}),
      getFavicon: vi.fn(async () => ({})),
      interact,
      buildStreamWsUrl: () => 'ws://127.0.0.1/api/browser-cdp/stream?sessionId=bs-wheel',
    } as unknown as BrowserCdpApiClient

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpPane, {
          context: {
            pane: { paneId: 'pane-wheel', type: 'browser-cdp', title: 'Wheel', params: {}, scope: 'conversation' },
            activeConversationId: 'conv-1',
            locale: 'zh-CN',
            updatePane: vi.fn(),
            closePane: vi.fn(),
            submitReviewComment: vi.fn(async () => {}),
          },
          apiClient: api,
          disableWebSocket: true,
          disableEffectsStream: true,
          initialSession: {
            sessionId: 'bs-wheel',
            profileName: 'Chrome',
            mode: 'auto-discover',
            status: 'connected',
            activeTargetId: 't-1',
            activeUrl: 'https://example.com/',
            activeTitle: 'Example',
            createdAt: new Date().toISOString(),
          },
          initialVisualEffects: [
            {
              id: 'scroll-noise',
              ts: 1000,
              paneType: 'browser-cdp',
              actor: 'ai',
              action: 'scroll',
              x: 400,
              y: 300,
              deltaY: 180,
              viewportWidth: 1280,
              viewportHeight: 800,
            },
          ],
          persistentVisualEffects: true,
        }),
      )
    })

    const stage = container.querySelector('[data-browser-viewport="true"]') as HTMLDivElement
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    const wheel1 = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      clientX: 400,
      clientY: 300,
      deltaX: 5,
      deltaY: 40,
    })
    const wheel2 = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      clientX: 400,
      clientY: 300,
      deltaX: 10,
      deltaY: 60,
    })
    await act(async () => {
      stage.dispatchEvent(wheel1)
      stage.dispatchEvent(wheel2)
      vi.advanceTimersByTime(50)
      await Promise.resolve()
    })

    expect(wheel1.defaultPrevented).toBe(true)
    expect(wheel2.defaultPrevented).toBe(true)
    // Both rapid wheel ticks coalesced into ONE batched scroll interact call at painted-rect CSS midpoint (640, 400)
    expect(interact).toHaveBeenCalledTimes(1)
    expect(interact).toHaveBeenCalledWith(
      'bs-wheel',
      { kind: 'scroll', x: 640, y: 400, deltaX: 15, deltaY: 100 },
      't-1',
    )
    // ZERO scroll overlay elements rendered (even if a scroll effect arrived on stream or user scrolled!)
    expect(container.querySelector('[data-effect-kind="scroll"]')).toBeNull()
    expect(container.textContent).not.toContain('滚动')
  })
})
