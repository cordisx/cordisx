import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { createBrowserCdpPluginHost, discoverRunningChromeEndpoints } from '../src/index.js'
import { createBrowserCdpPaneProvider } from '../src/ui/conversation-pane-register.js'

const ADMIN_POLICY = { isAdmin: true, can: () => true }

describe('Chrome 144+ DevToolsActivePort single-flight pool, decline cooldown, and passive discovery', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('reuses ONE persistent browser-level CDP WebSocket across concurrent startSession, listTargets, listOpenWindows, getThumbnail, and createTarget calls', async () => {
    let wsConnectionCount = 0
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => wss.once('listening', () => resolve()))
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    })
    const { port } = wss.address() as AddressInfo
    const wsPath = '/devtools/browser/single-flight-uuid'
    const wsUrl = `ws://127.0.0.1:${port}${wsPath}`

    let createdCounter = 0
    wss.on('connection', ws => {
      wsConnectionCount += 1
      ws.on('message', raw => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> }
        const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, result }))
        if (msg.method === 'Browser.getVersion') return reply({ product: 'Chrome/144.0.0.0' })
        if (msg.method === 'Target.getTargets') {
          return reply({
            targetInfos: [
              { targetId: 't-main', type: 'page', title: 'CordisX Docs', url: 'https://cordisx.dev/docs' },
            ],
          })
        }
        if (msg.method === 'Target.createTarget') {
          createdCounter += 1
          return reply({ targetId: `t-created-${createdCounter}` })
        }
        if (msg.method === 'Target.attachToTarget') return reply({ sessionId: `cdp-s-${msg.params?.targetId}` })
        if (msg.method === 'Page.captureScreenshot') {
          return reply({ data: Buffer.from('thumb-jpeg').toString('base64') })
        }
        return reply({})
      })
    })

    const endpoint = {
      id: 'ep-chrome-144',
      browserName: 'Google Chrome',
      browserVersion: 'Chrome/144.0.0.0',
      source: 'devtools-active-port' as const,
      host: '127.0.0.1',
      port,
      wsPath,
      wsUrl,
      targetCount: 1,
      discoveredAt: new Date().toISOString(),
    }

    const host = createBrowserCdpPluginHost({
      discoverFn: async () => [endpoint],
    })
    cleanups.push(() => host.close())

    await host.service.discoverLocalBrowsers()

    // 4 concurrent startSession requests MUST share ONE single-flight WebSocket handshake.
    const concurrent = await Promise.all([
      host.service.startSession({ accountId: 'u1', policy: ADMIN_POLICY, discoveredEndpointId: endpoint.id }),
      host.service.startSession({ accountId: 'u1', policy: ADMIN_POLICY, discoveredEndpointId: endpoint.id }),
      host.service.startSession({ accountId: 'u1', policy: ADMIN_POLICY, profileId: 'local-chrome-discover' }),
      host.service.startSession({ accountId: 'u1', policy: ADMIN_POLICY, discoveredEndpointId: endpoint.id }),
    ])
    expect(wsConnectionCount).toBe(1)
    const firstSessionId = concurrent[0]!.sessionId
    expect(concurrent.every(s => s.sessionId === firstSessionId)).toBe(true)

    // Subsequent sequential operations (listTargets, createTarget, getThumbnail, listOpenWindows, startSession again)
    // MUST continue reusing the exact same single persistent WebSocket.
    const targets = await host.service.listTargets(firstSessionId)
    expect(targets).toHaveLength(1)
    await host.service.createTarget(firstSessionId, 'https://example.com')
    const thumb = await host.service.getThumbnail(firstSessionId, 't-main')
    expect(thumb.thumbnailDataUrl).toMatch(/^data:image\/jpeg;base64,/u)
    const windows = await host.service.listOpenWindows({ accountId: 'u1', policy: ADMIN_POLICY })
    expect(windows.some(w => w.sessionId === firstSessionId)).toBe(true)
    // Already-connected DevToolsActivePort endpoint must NOT emit a duplicate unattached discovered card.
    expect(windows.some(w => w.discoveredEndpointId === endpoint.id)).toBe(false)

    const reused = await host.service.startSession({
      accountId: 'u1',
      policy: ADMIN_POLICY,
      discoveredEndpointId: endpoint.id,
    })
    expect(reused.sessionId).toBe(firstSessionId)
    expect(wsConnectionCount).toBe(1)
  })

  it('records declined/rejected DevToolsActivePort handshake and blocks passive/cooldown retries until explicit forceRetry', async () => {
    let upgradeCount = 0
    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    server.on('upgrade', (_req, socket) => {
      upgradeCount += 1
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      socket.destroy()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const { port } = server.address() as AddressInfo
    const wsPath = '/devtools/browser/declined-uuid'
    const wsUrl = `ws://127.0.0.1:${port}${wsPath}`

    const endpoint = {
      id: 'ep-declined',
      browserName: 'Google Chrome',
      source: 'devtools-active-port' as const,
      host: '127.0.0.1',
      port,
      wsPath,
      wsUrl,
      targetCount: 0,
      discoveredAt: new Date().toISOString(),
    }

    const host = createBrowserCdpPluginHost({
      discoverFn: async () => [endpoint],
    })
    cleanups.push(() => host.close())

    await host.service.discoverLocalBrowsers()

    // 1. Initial connect attempt rejected by Chrome -> records decline state (dial #1).
    await expect(
      host.service.startSession({ accountId: 'u1', policy: ADMIN_POLICY, discoveredEndpointId: endpoint.id }),
    ).rejects.toMatchObject({ code: 'CDP_CONNECT_FAILED' })
    expect(upgradeCount).toBe(1)
    expect(host.service.getDevToolsDeclineState(wsUrl)).toBeDefined()

    // 2. Subsequent passive poll OR non-forceRetry call MUST fail fast with CDP_APPROVAL_DECLINED (ZERO new dials!).
    await expect(
      host.service.startSession({
        accountId: 'u1',
        policy: ADMIN_POLICY,
        discoveredEndpointId: endpoint.id,
        passive: true,
      }),
    ).rejects.toMatchObject({ code: 'CDP_APPROVAL_DECLINED', status: 409 })
    await expect(
      host.service.startSession({ accountId: 'u1', policy: ADMIN_POLICY, discoveredEndpointId: endpoint.id }),
    ).rejects.toMatchObject({ code: 'CDP_APPROVAL_DECLINED', status: 409 })
    expect(upgradeCount).toBe(1)

    // 3. Explicit user retry (`forceRetry: true`) clears decline and dials once (#2).
    await expect(
      host.service.startSession({
        accountId: 'u1',
        policy: ADMIN_POLICY,
        discoveredEndpointId: endpoint.id,
        forceRetry: true,
      }),
    ).rejects.toMatchObject({ code: 'CDP_CONNECT_FAILED' })
    expect(upgradeCount).toBe(2)
  })

  it('passive listOpenWindows and listLaunchTargets do NOT issue HTTP or WebSocket dials to DevToolsActivePort when not connected', async () => {
    let httpHits = 0
    let wsHits = 0
    const server = createServer((_req, res) => {
      httpHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('[]')
    })
    server.on('upgrade', (_req, socket) => {
      wsHits += 1
      socket.destroy()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const { port } = server.address() as AddressInfo

    const chromePortFile = '/Users/tester/Library/Application Support/Google/Chrome/DevToolsActivePort'
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => fetch(url, init))

    const host = createBrowserCdpPluginHost({
      discoverFn: opts =>
        discoverRunningChromeEndpoints({
          ...opts,
          platform: 'darwin',
          homeDir: '/Users/tester',
          readFileFn: async filePath => {
            if (filePath === chromePortFile) return `${port}\n/devtools/browser/passive-only-uuid\n`
            const err = new Error('ENOENT') as NodeJS.ErrnoException
            err.code = 'ENOENT'
            throw err
          },
          fetchFn: fetchSpy,
        }),
      fetchFn: fetchSpy,
    })
    cleanups.push(() => host.close())

    const provider = createBrowserCdpPaneProvider({
      apiClient: {
        listOpenWindows: () => host.service.listOpenWindows({ accountId: 'u1', policy: ADMIN_POLICY }),
      } as never,
    })

    // Repeated passive polls must NEVER touch HTTP or WebSocket on Chrome's DevToolsActivePort.
    const groups1 = await provider.listLaunchTargets!({ locale: 'zh-CN' })
    const groups2 = await provider.listLaunchTargets!({ locale: 'zh-CN' })
    expect(groups1).toHaveLength(1)
    expect(groups1[0]!.items[0]!.params).toMatchObject({ explicitConnect: true })
    expect(groups2).toHaveLength(1)
    expect(httpHits).toBe(0)
    expect(wsHits).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
