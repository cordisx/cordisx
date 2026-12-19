import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  attachBrowserCdpWebSocket,
  BrowserCdpSessionService,
  type BrowserPolicyLike,
  type CdpTargetInfo,
  handleBrowserCdpHttpRequest,
  ManagedBrowserProcessManager,
} from '../src/index.js'

const FULL_POLICY: BrowserPolicyLike = { isAdmin: true, can: () => true }

interface RecordedCdpCall {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly sessionId?: string | undefined
}

interface MockCdpHarness {
  readonly wsUrl: string
  readonly calls: RecordedCdpCall[]
  pushEvent(method: string, params: Record<string, unknown>, sessionId?: string): void
  close(): Promise<void>
}

async function createFocusMockCdp(
  initialTargets: Array<{ targetId: string; type: string; title: string; url: string }>,
  options: { readonly emitScreencastOnStart?: boolean } = {},
): Promise<MockCdpHarness> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo

  const calls: RecordedCdpCall[] = []
  let targets = initialTargets.map(t => ({ ...t }))
  let createdSeq = 0
  let shotSeq = 0
  let activeSocket: WebSocket | undefined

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

      if (msg.method === 'Browser.getVersion') return reply({ product: 'Chrome/144.0.0.0' })
      if (msg.method === 'Target.getTargets') return reply({ targetInfos: targets })
      if (msg.method === 'Target.attachToTarget') {
        return reply({ sessionId: `cdp-sess-${String(msg.params?.targetId)}` })
      }
      if (msg.method === 'Target.createTarget') {
        createdSeq += 1
        const id = `t-new-${createdSeq}`
        targets = [
          ...targets,
          { targetId: id, type: 'page', title: 'New Tab', url: String(msg.params?.url ?? 'about:blank') },
        ]
        return reply({ targetId: id })
      }
      if (msg.method === 'Target.closeTarget') {
        const targetId = String(msg.params?.targetId ?? '')
        targets = targets.filter(t => t.targetId !== targetId)
        reply({ success: true })
        ws.send(JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId } }))
        return
      }
      if (msg.method === 'Page.getLayoutMetrics') {
        return reply({ cssVisualViewport: { clientWidth: 1024, clientHeight: 720, scale: 1 } })
      }
      if (msg.method === 'Page.captureScreenshot') {
        shotSeq += 1
        return reply({ data: Buffer.from(`bg-shot-${shotSeq}-${msg.sessionId ?? ''}`).toString('base64') })
      }
      if (msg.method === 'Page.startScreencast' && options.emitScreencastOnStart) {
        reply({})
        ws.send(
          JSON.stringify({
            method: 'Page.screencastFrame',
            sessionId: msg.sessionId,
            params: {
              data: Buffer.from(`live-frame-${msg.sessionId ?? ''}`).toString('base64'),
              sessionId: 1,
              metadata: { deviceWidth: 1024, deviceHeight: 720, pageScaleFactor: 1 },
            },
          }),
        )
        return
      }
      return reply({})
    })
  })

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/focus-test`,
    calls,
    pushEvent(method, params, sessionId) {
      activeSocket?.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }))
    },
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

function createFakeManagedProcessManager(wsUrl: string): ManagedBrowserProcessManager {
  return new ManagedBrowserProcessManager({
    resolveExecutableFn: () => '/usr/bin/fake-chrome',
    resolveWebRtcExtensionDirFn: () => undefined,
    spawnFn: () => {
      const proc = new EventEmitter() as ChildProcess
      const stderr = new PassThrough()
      const stdout = new PassThrough()
      Object.assign(proc, {
        pid: 42424,
        exitCode: null,
        killed: false,
        stderr,
        stdout,
        kill: () => {
          Object.assign(proc, { exitCode: 0, killed: true })
          proc.emit('exit', 0, null)
          return true
        },
      })
      setTimeout(() => {
        stderr.write(`DevTools listening on ${wsUrl}\n`)
      }, 5)
      return proc
    },
  })
}

describe('Zero-focus-steal tab switching & background tab streaming', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('never calls Target.activateTarget on attached/headed sessions across switch, create, close, and streams fallback frames when background screencast is silent', async () => {
    const mock = await createFocusMockCdp(
      [
        { targetId: 't-1', type: 'page', title: 'Tab One', url: 'https://one.test/' },
        { targetId: 't-2', type: 'page', title: 'Tab Two', url: 'https://two.test/' },
      ],
      { emitScreencastOnStart: false },
    )
    cleanups.push(() => mock.close())

    const service = new BrowserCdpSessionService({
      discoverFn: async () => [
        {
          id: 'ep-local-chrome',
          browserName: 'Google Chrome',
          source: 'devtools-active-port',
          host: '127.0.0.1',
          port: 9222,
          wsPath: '/devtools/browser/focus-test',
          wsUrl: mock.wsUrl,
          targetCount: 2,
          discoveredAt: new Date().toISOString(),
        },
      ],
    })
    cleanups.push(() => service.close())

    const session = await service.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'local-chrome-discover',
    })
    expect(session.activeTargetId).toBe('t-1')

    const httpServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const handled = await handleBrowserCdpHttpRequest({
        request: req,
        response: res,
        url,
        principal: { accountId: 'owner', role: 'admin' },
        policy: FULL_POLICY,
        service,
      })
      if (!handled) {
        res.writeHead(404)
        res.end()
      }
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
    const wsSwitched: Array<{ readonly targetId: string; readonly targets?: readonly CdpTargetInfo[] }> = []
    let binaryFrameCount = 0
    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        binaryFrameCount += 1
        return
      }
      const msg = JSON.parse(String(raw)) as { type?: string; targetId?: string; targets?: readonly CdpTargetInfo[] }
      if (msg.type === 'targetSwitched' && msg.targetId) {
        wsSwitched.push({ targetId: msg.targetId, targets: msg.targets })
      }
    })
    await new Promise<void>(resolve => ws.once('open', resolve))
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close()
    })
    await new Promise(r => setTimeout(r, 60))

    // 1. Switch tab to t-2 via HTTP route (default bringToFront=false) -> ZERO Target.activateTarget!
    const framesBeforeSwitch = binaryFrameCount
    const switchRes = await fetch(
      `http://127.0.0.1:${port}/api/browser-cdp/sessions/${session.sessionId}/targets/t-2/activate`,
      { method: 'POST' },
    )
    expect(switchRes.status).toBe(200)
    const switchBody = (await switchRes.json()) as { targets: readonly CdpTargetInfo[] }
    expect(switchBody.targets.find(t => t.targetId === 't-2')?.active).toBe(true)
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-2')

    // Wait briefly so WS rebind + bootstrap captureScreenshot delivers a frame for background t-2
    await new Promise(r => setTimeout(r, 90))
    expect(mock.calls.some(c => c.method === 'Target.activateTarget')).toBe(false)
    expect(
      mock.calls.some(c => c.method === 'Target.attachToTarget' && c.params.targetId === 't-2'),
    ).toBe(true)
    expect(
      mock.calls.some(
        c =>
          c.method === 'Emulation.setFocusEmulationEnabled'
          && c.sessionId === 'cdp-sess-t-2'
          && c.params.enabled === true,
      ),
    ).toBe(true)
    expect(wsSwitched.some(ev => ev.targetId === 't-2')).toBe(true)
    expect(binaryFrameCount).toBeGreaterThan(framesBeforeSwitch)
    expect(
      mock.calls.some(c => c.method === 'Page.captureScreenshot' && c.sessionId === 'cdp-sess-t-2'),
    ).toBe(true)

    // 2. Create a new tab -> passes background: true and NEVER calls Target.activateTarget
    const afterCreate = await service.createTarget(session.sessionId, 'https://created.test/')
    await new Promise(r => setTimeout(r, 60))
    expect(afterCreate.find(t => t.targetId === 't-new-1')?.active).toBe(true)
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-new-1')
    expect(
      mock.calls.some(
        c =>
          c.method === 'Target.createTarget'
          && c.params.url === 'https://created.test/'
          && c.params.background === true,
      ),
    ).toBe(true)
    expect(mock.calls.some(c => c.method === 'Target.activateTarget')).toBe(false)
    expect(
      mock.calls.some(
        c =>
          c.method === 'Emulation.setFocusEmulationEnabled'
          && c.sessionId === 'cdp-sess-t-new-1'
          && c.params.enabled === true,
      ),
    ).toBe(true)

    // 3. Close the active tab -> falls back to adjacent tab t-2 WITHOUT calling Target.activateTarget
    const afterClose = await service.closeTarget(session.sessionId, 't-new-1')
    await new Promise(r => setTimeout(r, 60))
    expect(afterClose.find(t => t.targetId === 't-2')?.active).toBe(true)
    expect(service.getSessionSummary(session.sessionId)?.activeTargetId).toBe('t-2')
    expect(mock.calls.some(c => c.method === 'Target.activateTarget')).toBe(false)

    // 4. Explicit opt-in bringToFront: true DOES call Target.activateTarget on demand
    const bringRes = await fetch(
      `http://127.0.0.1:${port}/api/browser-cdp/sessions/${session.sessionId}/targets/t-1/activate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bringToFront: true }),
      },
    )
    expect(bringRes.status).toBe(200)
    expect(
      mock.calls.some(c => c.method === 'Target.activateTarget' && c.params.targetId === 't-1'),
    ).toBe(true)

    // 5. Stopping the session disables focus emulation cleanly before closing CDP
    await service.stopSession(session.sessionId)
    expect(
      mock.calls.some(c => c.method === 'Emulation.setFocusEmulationEnabled' && c.params.enabled === false),
    ).toBe(true)
  })

  it('calls Target.activateTarget on headless managed-launch sessions while keeping headed managed-launch sessions focus-safe', async () => {
    const headlessMock = await createFocusMockCdp([
      { targetId: 'h-1', type: 'page', title: 'Headless 1', url: 'https://headless-1.test/' },
      { targetId: 'h-2', type: 'page', title: 'Headless 2', url: 'https://headless-2.test/' },
    ])
    cleanups.push(() => headlessMock.close())

    const headlessService = new BrowserCdpSessionService({
      processManager: createFakeManagedProcessManager(headlessMock.wsUrl),
      discoverFn: async () => [],
    })
    cleanups.push(() => headlessService.close())

    await headlessService.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'managed-headless',
        name: 'Managed Headless',
        mode: 'managed-launch',
        enabled: true,
        launchConfig: { headless: true },
      },
      policy: FULL_POLICY,
    })

    const headlessSession = await headlessService.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'managed-headless',
    })
    await headlessService.activateTarget(headlessSession.sessionId, 'h-2')
    expect(
      headlessMock.calls.some(c => c.method === 'Target.activateTarget' && c.params.targetId === 'h-2'),
    ).toBe(true)

    await headlessService.createTarget(headlessSession.sessionId, 'https://headless-new.test/')
    const headlessCreateCall = headlessMock.calls.find(c => c.method === 'Target.createTarget')
    expect(headlessCreateCall?.params.background).toBeUndefined()
    expect(
      headlessMock.calls.some(c => c.method === 'Target.activateTarget' && c.params.targetId === 't-new-1'),
    ).toBe(true)

    await headlessService.closeTarget(headlessSession.sessionId, 't-new-1')
    expect(
      headlessMock.calls.filter(c => c.method === 'Target.activateTarget' && c.params.targetId === 'h-2').length,
    ).toBeGreaterThanOrEqual(2)

    // Headed managed-launch Chrome DOES have an OS window -> must NOT steal focus!
    const headedMock = await createFocusMockCdp([
      { targetId: 'w-1', type: 'page', title: 'Window 1', url: 'https://window-1.test/' },
      { targetId: 'w-2', type: 'page', title: 'Window 2', url: 'https://window-2.test/' },
    ])
    cleanups.push(() => headedMock.close())

    const headedService = new BrowserCdpSessionService({
      processManager: createFakeManagedProcessManager(headedMock.wsUrl),
      discoverFn: async () => [],
    })
    cleanups.push(() => headedService.close())

    await headedService.profileStore.upsertProfile({
      accountId: 'owner',
      layer: 'user',
      profile: {
        id: 'managed-headed',
        name: 'Managed Headed',
        mode: 'managed-launch',
        enabled: true,
        launchConfig: { headless: false },
      },
      policy: FULL_POLICY,
    })

    const headedSession = await headedService.startSession({
      accountId: 'owner',
      policy: FULL_POLICY,
      profileId: 'managed-headed',
    })
    await headedService.activateTarget(headedSession.sessionId, 'w-2')
    await headedService.createTarget(headedSession.sessionId, 'https://headed-new.test/')
    await headedService.closeTarget(headedSession.sessionId, 't-new-1')

    expect(headedMock.calls.some(c => c.method === 'Target.activateTarget')).toBe(false)
    expect(
      headedMock.calls.some(c => c.method === 'Target.createTarget' && c.params.background === true),
    ).toBe(true)
  })
})
