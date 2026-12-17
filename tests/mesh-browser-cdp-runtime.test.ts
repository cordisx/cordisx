import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  discoverBrowserCdpPluginEntry,
  loadInstalledBrowserCdpRuntime,
} from '../packages/cli/src/cli/browser-cdp-runtime-loader.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import {
  invokeNodeCapabilityViaMesh,
  isValidMeshNodeDescriptor,
  listNodeCapabilitiesViaMesh,
  MeshNodeService,
  resetMeshCapabilityRegistriesForTests,
} from '../packages/cli/src/mesh/index.js'

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  resetMeshCapabilityRegistriesForTests()
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

async function startMockCdpServer(): Promise<{
  readonly port: number
  readonly wsUrl: string
  pushFrame(cdpSessionId: string): void
  close(): Promise<void>
}> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => wss.once('listening', () => resolve()))
  const { port } = wss.address() as AddressInfo
  let lastSocket: WebSocket | undefined

  wss.on('connection', ws => {
    lastSocket = ws
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string }
      const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
      if (msg.method === 'Browser.getVersion') return reply({ product: 'Chrome/136.0.0.0' })
      if (msg.method === 'Target.getTargets') {
        return reply({
          targetInfos: [{ targetId: 't-main', type: 'page', title: 'CordisX Review App', url: 'https://app.local/ui' }],
        })
      }
      if (msg.method === 'Target.attachToTarget') return reply({ sessionId: 'cdp-s-main' })
      if (msg.method === 'DOM.getNodeForLocation') return reply({ nodeId: 12 })
      if (msg.method === 'DOM.describeNode') {
        return reply({
          node: {
            nodeId: 12,
            localName: 'h1',
            attributes: ['class', 'hero-title'],
            children: [{ nodeName: '#text', nodeValue: 'Zero-Glue Mesh Browser' }],
          },
        })
      }
      if (msg.method === 'DOM.getBoxModel') {
        return reply({ model: { border: [10, 20, 310, 20, 310, 60, 10, 60] } })
      }
      if (msg.method === 'CSS.getComputedStyleForNode') {
        return reply({ computedStyle: [{ name: 'font-size', value: '22px' }] })
      }
      if (msg.method === 'Page.captureScreenshot') {
        return reply({ data: Buffer.from('mock-png-bytes').toString('base64') })
      }
      return reply({})
    })
  })

  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/secret-cdp-token-xyz`,
    pushFrame(cdpSessionId: string) {
      lastSocket?.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: cdpSessionId,
          params: {
            data: Buffer.from('live-frame-jpeg').toString('base64'),
            sessionId: 77,
            metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1 },
          },
        }),
      )
    },
    async close() {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}

async function createHostNode(options: {
  readonly displayName: string
  readonly discoverBrowserCdpPlugin?: boolean
  readonly browserCdpHostOptions?: Readonly<Record<string, unknown>>
  readonly writeDisabledConfig?: boolean
  readonly withRealtimeHub?: boolean
}) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-browser-mesh-e2e-'))
  if (options.writeDisabledConfig) {
    await writeFile(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        ...createDefaultHomeConfig(),
        plugins: [
          { id: 'browser-cdp', entry: 'cordisx:browser-cdp', enabled: false },
        ],
      }),
      { mode: 0o600 },
    )
  }

  let origin = ''
  const meshService = new MeshNodeService({
    homeDir,
    autoInitIfPresent: false,
    disableBuiltinCuaAdapter: true,
    disableBuiltinAdbAdapter: true,
    includeGlobalCapabilities: false,
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
  })

  const owner = {
    appId: 'codex',
    profileId: 'default',
    homeDir,
    generation: 'owner-e2e-1',
    isCurrent: async () => true,
    request: async () => ({ status: 'ok' }),
  }

  const realtimeHub = options.withRealtimeHub ? new SessionRealtimeHub() : undefined

  const web = await startManagerWeb(owner as never, {
    homeDir,
    meshService,
    discoverAuthPlugins: false,
    ...(realtimeHub ? { realtimeHub } : {}),
    ...(options.discoverBrowserCdpPlugin !== undefined
      ? { discoverBrowserCdpPlugin: options.discoverBrowserCdpPlugin }
      : {}),
    ...(options.browserCdpHostOptions ? { browserCdpHostOptions: options.browserCdpHostOptions } : {}),
  })
  origin = web.origin

  const identity = await meshService.init({ displayName: options.displayName })

  cleanupQueue.push(async () => {
    await meshService.close()
    await web.close()
    await rm(homeDir, { recursive: true, force: true })
  })

  return {
    homeDir,
    meshService,
    web,
    origin,
    nodeId: identity.nodeId,
  }
}

async function createDirectSessionToken(origin: string): Promise<string> {
  const res = await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ direct: true, resume: true }),
  })
  expect(res.status).toBe(200)
  const payload = (await res.json()) as { token: string }
  return payload.token
}

describe('Zero-glue @cordisx/plugin-browser-cdp <-> MeshNodeService & Manager Web runtime wiring', () => {
  it('automatically wires browser-cdp into MeshNodeService + Manager Web HTTP/WS, validates descriptor health, enforces fail-closed levels, and serves peer /mesh/v1/capabilities/browser-cdp/invoke', async () => {
    const mockCdp = await startMockCdpServer()
    cleanupQueue.push(() => mockCdp.close())

    // Server A (controller) and Mac B (browser host) both use real startManagerWeb + MeshNodeService
    const serverA = await createHostNode({
      displayName: 'Server A',
      discoverBrowserCdpPlugin: false,
    })
    const macB = await createHostNode({
      displayName: 'Mac B Browser Host',
      withRealtimeHub: true,
      browserCdpHostOptions: {
        discoverFn: async () => [
          {
            id: 'cdp-mac-chrome-1',
            browserName: 'Google Chrome',
            browserVersion: 'Chrome/136.0.0.0',
            source: 'devtools-active-port',
            host: '127.0.0.1',
            port: mockCdp.port,
            wsPath: '/devtools/browser/secret-cdp-token-xyz',
            wsUrl: mockCdp.wsUrl,
            targetCount: 1,
            discoveredAt: new Date().toISOString(),
          },
        ],
      },
    })

    // Pair Server A <-> Mac B via real Mutual Ed25519
    const invite = await serverA.meshService.createInvite({ ttlSeconds: 300 })
    await macB.meshService.joinWithInviteToken({ token: invite.token })

    // 1. Mac B automatically advertises `browser-cdp` with ZERO manual glue!
    const initialDescriptor = await macB.meshService.getSelfDescriptor()
    expect(isValidMeshNodeDescriptor(initialDescriptor)).toBe(true)
    const advertisedCap = initialDescriptor.capabilities.deviceCapabilities?.find(c => c.id === 'browser-cdp')
    expect(advertisedCap).toBeDefined()
    expect(advertisedCap?.kind).toBe('browser')
    expect(advertisedCap?.deviceClass).toBe('abstract')
    expect(advertisedCap?.carrier).toBe('cdp')
    expect(advertisedCap?.transport).toBe('mesh-tunnel')
    expect(advertisedCap?.available).toBe(true)
    expect(advertisedCap?.accessLevel).toBe('disabled')

    // 2. Start a browser session via Mac B's automatically mounted Manager Web `/api/browser-cdp/*` routes
    const macToken = await createDirectSessionToken(macB.origin)

    const discRes = await fetch(`${macB.origin}/api/browser-cdp/discover`, {
      method: 'POST',
      headers: {
        origin: macB.origin,
        authorization: `Bearer ${macToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(discRes.status).toBe(200)
    const discText = await discRes.text()
    expect(discText).not.toContain(String(mockCdp.port))
    expect(discText).not.toContain('secret-cdp-token-xyz')

    const startRes = await fetch(`${macB.origin}/api/browser-cdp/sessions`, {
      method: 'POST',
      headers: {
        origin: macB.origin,
        authorization: `Bearer ${macToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ discoveredEndpointId: 'cdp-mac-chrome-1' }),
    })
    expect(startRes.status).toBe(201)
    const { session } = (await startRes.json()) as {
      session: { sessionId: string; meshDeviceId: string; targetNodeId: string }
    }
    expect(session.targetNodeId).toBe(macB.nodeId)
    expect(session.meshDeviceId).toBe(`browser:${session.sessionId}`)

    // 3. Verify abstract device endpoint projection passes `isValidMeshNodeDescriptor` with `health: 'healthy'`!
    const activeDescriptor = await macB.meshService.getSelfDescriptor()
    expect(isValidMeshNodeDescriptor(activeDescriptor)).toBe(true)
    const browserEndpoint = activeDescriptor.capabilities.deviceEndpoints?.find(ep => ep.id === session.meshDeviceId)
    expect(browserEndpoint).toBeDefined()
    expect(browserEndpoint?.kind).toBe('browser')
    expect(browserEndpoint?.deviceClass).toBe('abstract')
    expect(browserEndpoint?.carrier).toBe('cdp')
    expect(browserEndpoint?.health).toBe('healthy')
    expect(browserEndpoint?.capabilityId).toBe('browser-cdp')
    expect(JSON.stringify(activeDescriptor)).not.toContain('secret-cdp-token-xyz')

    // 4. Verify Manager Web `/api/browser-cdp/stream` WS rejects unauth (401) and streams frames when authenticated
    //    even alongside an active SessionRealtimeHub (`/api/renderer/stream`) on the same HTTP server!
    const macWsBase = macB.origin.replace(/^http:/u, 'ws:')
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${macWsBase}/api/browser-cdp/stream?sessionId=${session.sessionId}`)
        ws.once('open', () => resolve())
        ws.once('error', reject)
      }),
    ).rejects.toThrow(/401/)

    const frame = await new Promise<{ type: string; frame: { sessionId: string } }>((resolve, reject) => {
      const ws = new WebSocket(`${macWsBase}/api/browser-cdp/stream?sessionId=${session.sessionId}`, {
        headers: {
          origin: macB.origin,
          authorization: `Bearer ${macToken}`,
        },
      })
      ws.once('open', () => {
        setTimeout(() => mockCdp.pushFrame('cdp-s-main'), 40)
      })
      ws.once('message', raw => {
        const parsed = JSON.parse(String(raw)) as { type: string; frame: { sessionId: string } }
        ws.close()
        resolve(parsed)
      })
      ws.once('error', reject)
    })
    expect(frame.type).toBe('frame')
    expect(frame.frame.sessionId).toBe(session.sessionId)

    // 5. Server A discovers Mac B's `browser-cdp` capability & abstract browser endpoint over Mesh
    const remoteCaps = await listNodeCapabilitiesViaMesh({
      service: serverA.meshService,
      nodeId: macB.nodeId,
    })
    expect(remoteCaps.ok).toBe(true)
    if (!remoteCaps.ok) return
    expect(remoteCaps.data.capabilities.some(c => c.descriptor.id === 'browser-cdp')).toBe(true)
    expect(remoteCaps.data.deviceEndpoints.some(ep => ep.id === session.meshDeviceId && ep.health === 'healthy')).toBe(
      true,
    )

    // Helper: direct Mutual-Ed25519 peer POST to `/mesh/v1/capabilities/browser-cdp/invoke`
    const peerDescriptor = (await serverA.meshService.peerRegistry.getPeer(macB.nodeId))!.descriptor
    const serverZoneRt = serverA.meshService.getZoneRuntime('zone:default')!
    const callPeerByPath = async (action: string, params: Record<string, unknown> = {}) => {
      const assertion = serverZoneRt.auth.signPrincipalAssertion({
        kind: 'owner',
        accountId: 'local-owner',
        role: 'admin',
        displayName: 'Server A Owner',
      })
      return await serverA.meshService.httpClient.requestPeerJson<{
        ok: boolean
        result?: { ok: boolean; data?: unknown }
        error?: string
      }>({
        peer: peerDescriptor,
        method: 'POST',
        pathAndQuery: '/mesh/v1/capabilities/browser-cdp/invoke',
        body: {
          schemaVersion: 'mesh/v1',
          action,
          params,
          assertion,
        },
        principalAssertion: assertion,
        authOverride: serverZoneRt.auth,
      })
    }

    // 6. Fail-closed by default (`disabled` -> 403 CAPABILITY_DISABLED)
    const disabledCall = await callPeerByPath('list-sessions')
    expect(disabledCall.ok).toBe(false)
    expect(disabledCall.status).toBe(403)
    expect(disabledCall.errorCode).toBe('CAPABILITY_DISABLED')

    // 7. `view-only`: allows list-sessions & list-targets; denies inspect-point & click
    await macB.meshService.capabilities.setPolicy('browser-cdp', { enabled: true, accessLevel: 'view-only' })

    const listSessionsRes = await callPeerByPath('list-sessions')
    expect(listSessionsRes.ok).toBe(true)
    expect((listSessionsRes.data?.result?.data as { sessions: Array<{ sessionId: string }> }).sessions).toHaveLength(1)

    const listTargetsRes = await callPeerByPath('list-targets', { sessionId: session.sessionId })
    expect(listTargetsRes.ok).toBe(true)
    expect((listTargetsRes.data?.result?.data as { targets: Array<{ title: string }> }).targets[0]?.title).toBe(
      'CordisX Review App',
    )

    const deniedInspect = await callPeerByPath('inspect-point', { sessionId: session.sessionId, x: 25, y: 30 })
    expect(deniedInspect.ok).toBe(false)
    expect(deniedInspect.status).toBe(403)
    expect(deniedInspect.errorCode).toBe('CAPABILITY_ACCESS_DENIED')

    // 8. `comment-inspect`: allows inspect-point & screenshot; denies click
    await macB.meshService.capabilities.setPolicy('browser-cdp', { enabled: true, accessLevel: 'comment-inspect' })

    const inspectRes = await callPeerByPath('inspect-point', { sessionId: session.sessionId, x: 25, y: 30 })
    expect(inspectRes.ok).toBe(true)
    expect((inspectRes.data?.result?.data as { selector: string }).selector).toBe('h1.hero-title')

    const screenshotRes = await invokeNodeCapabilityViaMesh({
      service: serverA.meshService,
      nodeId: macB.nodeId,
      capabilityId: 'browser-cdp',
      action: 'screenshot',
      params: { sessionId: session.sessionId },
    })
    expect(screenshotRes.ok).toBe(true)
    if (screenshotRes.ok) {
      expect((screenshotRes.data.result.data as { dataUrl: string }).dataUrl).toMatch(/^data:image\/png;base64,/u)
    }

    const deniedClick = await callPeerByPath('click', { sessionId: session.sessionId, x: 25, y: 30 })
    expect(deniedClick.ok).toBe(false)
    expect(deniedClick.status).toBe(403)
    expect(deniedClick.errorCode).toBe('CAPABILITY_ACCESS_DENIED')

    // 9. `interact`: allows click/scroll/press-key/insert-text; denies stop-session (requires full-control)
    await macB.meshService.capabilities.setPolicy('browser-cdp', { enabled: true, accessLevel: 'interact' })

    const clickRes = await callPeerByPath('click', { sessionId: session.sessionId, x: 25, y: 30 })
    expect(clickRes.ok).toBe(true)
    const pressKeyRes = await callPeerByPath('press-key', { sessionId: session.sessionId, key: 'Enter' })
    expect(pressKeyRes.ok).toBe(true)

    const deniedStop = await callPeerByPath('stop-session', { sessionId: session.sessionId })
    expect(deniedStop.ok).toBe(false)
    expect(deniedStop.status).toBe(403)
    expect(deniedStop.errorCode).toBe('CAPABILITY_ACCESS_DENIED')

    // 10. `full-control`: allows stop-session and unregisters the abstract browser endpoint cleanly
    await macB.meshService.capabilities.setPolicy('browser-cdp', { enabled: true, accessLevel: 'full-control' })

    const stopRes = await callPeerByPath('stop-session', { sessionId: session.sessionId })
    expect(stopRes.ok).toBe(true)
    expect((stopRes.data?.result?.data as { stopped: boolean }).stopped).toBe(true)

    const afterStopDescriptor = await macB.meshService.getSelfDescriptor()
    expect(isValidMeshNodeDescriptor(afterStopDescriptor)).toBe(true)
    expect(afterStopDescriptor.capabilities.deviceEndpoints ?? []).toHaveLength(0)
  })

  it('gracefully no-ops when @cordisx/plugin-browser-cdp is disabled in HomeConfig', async () => {
    const disabledHost = await createHostNode({
      displayName: 'Host With Disabled Browser Plugin',
      writeDisabledConfig: true,
    })

    const descriptor = await disabledHost.meshService.getSelfDescriptor()
    expect(isValidMeshNodeDescriptor(descriptor)).toBe(true)
    expect(descriptor.capabilities.deviceCapabilities?.some(c => c.id === 'browser-cdp') ?? false).toBe(false)

    const token = await createDirectSessionToken(disabledHost.origin)
    const res = await fetch(`${disabledHost.origin}/api/browser-cdp/profiles`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(404)
  })

  it('serves GET /api/browser-cdp/profiles from bundled dist/bundled-pane-runtimes without returning NOT_FOUND', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const bundledDir = path.join(repoRoot, 'packages/cli/dist/bundled-pane-runtimes/@cordisx/plugin-browser-cdp')
    await access(path.join(bundledDir, 'dist/index.js'))

    // Simulate an installed cordisx host with no workspace sibling or node_modules fallback.
    const discovered = await discoverBrowserCdpPluginEntry({
      pluginDirs: [bundledDir],
      includeInstalledPackage: false,
    })
    expect(discovered).toBeDefined()
    expect(discovered?.entryPath).toBe(path.join(bundledDir, 'dist/index.js'))

    const runtime = await loadInstalledBrowserCdpRuntime({
      pluginDirs: [bundledDir],
      includeInstalledPackage: false,
    })
    expect(runtime).toBeDefined()
    cleanupQueue.push(() => runtime!.close())

    const host = await createHostNode({
      displayName: 'Installed Bundled Browser Profiles Host',
    })
    const token = await createDirectSessionToken(host.origin)
    const res = await fetch(`${host.origin}/api/browser-cdp/profiles`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      profiles: Array<{ id: string; name: string }>
      canManageProfiles: boolean
    }
    expect(Array.isArray(body.profiles)).toBe(true)
    expect(body.profiles.length).toBeGreaterThan(0)
    expect(body.profiles.some(profile => profile.id === 'local-chrome-discover')).toBe(true)
  })
})
