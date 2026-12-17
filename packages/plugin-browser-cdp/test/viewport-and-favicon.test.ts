import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBrowserCdpPluginHost } from '../src/index.js'
import {
  extractPageFavicon,
  type FaviconCache,
  getCachedTargetFavicon,
  getCachedTargetThumbnail,
  type ThumbnailCache,
} from '../src/favicon-fetcher.js'
import { enumerateOpenBrowserWindows } from '../src/open-windows.js'
import { BrowserProfileStore } from '../src/profile-store.js'
import type { CdpClient } from '../src/cdp-client.js'

const ADMIN_POLICY = { isAdmin: true, allow: ['*'], deny: [] }

function createFakeCdpClient(options: {
  readonly evalFaviconResult?: { readonly pageUrl?: string; readonly candidates?: readonly string[] }
} = {}) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const client = {
    isConnected: true,
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getBrowserVersion: vi.fn(async () => ({ product: 'Chrome/136.0.0.0' })),
    listTargets: vi.fn(async () => [
      { targetId: 't-1', type: 'page', title: 'GitHub', url: 'https://github.com/cordisx/cordisx', active: true },
    ]),
    attachToTarget: vi.fn(async () => 'cdp-sess-1'),
    setViewport: vi.fn(async (targetId: string, vp: { width: number; height: number; deviceScaleFactor?: number }) => {
      sent.push({ method: 'Emulation.setDeviceMetricsOverride', params: { targetId, ...vp } })
    }),
    clearViewport: vi.fn(async (targetId: string) => {
      sent.push({ method: 'Emulation.clearDeviceMetricsOverride', params: { targetId } })
    }),
    send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params })
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: options.evalFaviconResult ?? {
              pageUrl: 'https://github.com/cordisx/cordisx',
              candidates: ['https://github.com/favicon.png'],
            },
          },
        }
      }
      if (method === 'Page.captureScreenshot') {
        return { data: 'MOCK_JPEG_BASE64' }
      }
      return {}
    }),
    once: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      const set = listeners.get(event) ?? new Set()
      set.add(fn)
      listeners.set(event, set)
    }),
  }
  return { client: client as unknown as CdpClient, sent }
}

describe('Browser CDP dual viewport modes, profile schema & favicon proxy', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('defaults profile viewportMode to fit-pane and persists native mode, account identity & incognito flag', async () => {
    const store = new BrowserProfileStore()
    const initial = await store.resolveForAccount('user-1', ADMIN_POLICY)
    expect(initial.profiles.every(p => p.viewportMode === 'fit-pane')).toBe(true)

    const saved = await store.upsertProfile({
      layer: 'user',
      accountId: 'user-1',
      policy: ADMIN_POLICY,
      profile: {
        id: 'work-chrome',
        name: '工作 Chrome',
        mode: 'managed-launch',
        enabled: true,
        viewportMode: 'native',
        accountLabel: '工作账号',
        accountAvatarUrl: 'https://avatars.example.com/u/1.png',
        incognito: false,
      },
    })
    expect(saved.ok).toBe(true)
    expect(saved.profile?.viewportMode).toBe('native')
    expect(saved.profile?.accountLabel).toBe('工作账号')
    expect(saved.profile?.accountAvatarUrl).toBe('https://avatars.example.com/u/1.png')
    expect(saved.profile?.incognito).toBe(false)

    // Unsafe javascript: avatar URL is sanitized away cleanly
    const unsafe = await store.upsertProfile({
      layer: 'user',
      accountId: 'user-1',
      policy: ADMIN_POLICY,
      profile: {
        id: 'anon-chrome',
        name: '无痕浏览器',
        mode: 'managed-launch',
        enabled: true,
        accountAvatarUrl: 'javascript:alert(1)',
        incognito: true,
      },
    })
    expect(unsafe.ok).toBe(true)
    expect(unsafe.profile?.viewportMode).toBe('fit-pane')
    expect(unsafe.profile?.accountAvatarUrl).toBeUndefined()
    expect(unsafe.profile?.incognito).toBe(true)
  })

  it('extracts and caches page favicons as safe data:image/* URIs while rejecting HTML or oversized payloads', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('favicon.png')) {
        return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('<html>404</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    })
    const { client } = createFakeCdpClient()
    const cache: FaviconCache = new Map()

    const first = await extractPageFavicon(client, 't-1', { fetchImpl: fetchMock as unknown as typeof fetch, cache })
    expect(first.faviconDataUrl).toBe(`data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`)
    expect(first.sourceUrl).toBe('https://github.com/cordisx/cordisx')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Second call hits cache with zero extra network fetches
    const cached = await extractPageFavicon(client, 't-1', { fetchImpl: fetchMock as unknown as typeof fetch, cache })
    expect(cached.faviconDataUrl).toBe(first.faviconDataUrl)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // HTML error response falls back cleanly to undefined
    const htmlOnly = createFakeCdpClient({
      evalFaviconResult: { pageUrl: 'https://broken.example', candidates: ['https://broken.example/favicon.ico'] },
    })
    const missed = await extractPageFavicon(htmlOnly.client, 't-1', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      cache,
    })
    expect(missed.faviconDataUrl).toBeUndefined()
  })

  it('handles POST /sessions/:id/viewport (fit-pane vs native) and GET /sessions/:id/favicon over HTTP routes', async () => {
    const fake = createFakeCdpClient()
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const host = createBrowserCdpPluginHost({
      cdpClientFactory: () => fake.client,
      discoverFn: async () => [
        {
          id: 'ep-1',
          browserName: 'Google Chrome',
          browserVersion: 'Chrome/136',
          source: 'devtools-active-port',
          host: '127.0.0.1',
          port: 9222,
          wsPath: '/devtools/browser/1',
          wsUrl: 'ws://127.0.0.1:9222/devtools/browser/1',
          targetCount: 1,
          discoveredAt: new Date().toISOString(),
        },
      ],
      fetchFn: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
    })
    cleanups.push(() => host.close())

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      void host.handleHttp({
        request: req,
        response: res,
        url,
        principal: { accountId: 'user-1', role: 'admin' },
        policy: ADMIN_POLICY,
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const port = (server.address() as { port: number }).port

    const startRes = await fetch(`http://127.0.0.1:${port}/api/browser-cdp/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: 'local-chrome-discover' }),
    })
    expect(startRes.status).toBe(201)
    const { session } = (await startRes.json()) as { session: { sessionId: string; viewportMode: string } }
    expect(session.viewportMode).toBe('fit-pane')

    // 1. fit-pane calls Emulation.setDeviceMetricsOverride with clamped bounds & dpr
    const fitRes = await fetch(`http://127.0.0.1:${port}/api/browser-cdp/sessions/${session.sessionId}/viewport`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'fit-pane', width: 480, height: 640, deviceScaleFactor: 2 }),
    })
    expect(fitRes.status).toBe(200)
    expect(await fitRes.json()).toEqual({ ok: true, mode: 'fit-pane' })
    expect(fake.sent.at(-1)).toEqual({
      method: 'Emulation.setDeviceMetricsOverride',
      params: { targetId: 't-1', width: 480, height: 640, deviceScaleFactor: 2 },
    })

    // 2. native calls Emulation.clearDeviceMetricsOverride
    const nativeRes = await fetch(`http://127.0.0.1:${port}/api/browser-cdp/sessions/${session.sessionId}/viewport`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'native' }),
    })
    expect(nativeRes.status).toBe(200)
    expect(await nativeRes.json()).toEqual({ ok: true, mode: 'native' })
    expect(fake.sent.at(-1)).toEqual({
      method: 'Emulation.clearDeviceMetricsOverride',
      params: { targetId: 't-1' },
    })

    // 3. GET /favicon and GET /thumbnail populate server-side caches
    const favRes = await fetch(`http://127.0.0.1:${port}/api/browser-cdp/sessions/${session.sessionId}/favicon`)
    expect(favRes.status).toBe(200)
    const favData = (await favRes.json()) as { faviconDataUrl?: string; sourceUrl?: string }
    const expectedFavicon = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`
    expect(favData.faviconDataUrl).toBe(expectedFavicon)

    const thumbRes = await fetch(`http://127.0.0.1:${port}/api/browser-cdp/sessions/${session.sessionId}/thumbnail`)
    expect(thumbRes.status).toBe(200)
    const thumbData = (await thumbRes.json()) as { thumbnailDataUrl?: string }
    expect(thumbData.thumbnailDataUrl).toBe('data:image/jpeg;base64,MOCK_JPEG_BASE64')

    // 4. GET /open-windows immediately includes cached faviconDataUrl & thumbnailDataUrl on open window cards
    const openRes = await fetch(`http://127.0.0.1:${port}/api/browser-cdp/open-windows`)
    expect(openRes.status).toBe(200)
    const openData = (await openRes.json()) as {
      windows: Array<{
        sessionId?: string
        targetId?: string
        title: string
        url: string
        faviconDataUrl?: string
        thumbnailDataUrl?: string
      }>
    }
    const targetWin = openData.windows.find(w => w.sessionId === session.sessionId && w.targetId === 't-1')
    expect(targetWin).toBeDefined()
    expect(targetWin?.faviconDataUrl).toBe(expectedFavicon)
    expect(targetWin?.thumbnailDataUrl).toBe('data:image/jpeg;base64,MOCK_JPEG_BASE64')
  })

  it('open-windows attaches cached faviconDataUrl (by page/origin) and thumbnailDataUrl without dialing passive DevToolsActivePort', async () => {
    const now = 1_700_000_000_000
    const faviconCache: FaviconCache = new Map([
      ['page:https://github.com/cordisx/cordisx', {
        dataUrl: 'data:image/png;base64,GH_PAGE',
        expiresAt: now + 60_000,
      }],
      ['origin:https://github.com', { dataUrl: 'data:image/png;base64,GH_ORIGIN', expiresAt: now + 60_000 }],
      ['page:https://expired.example/', { dataUrl: 'data:image/png;base64,STALE', expiresAt: now - 1 }],
    ])
    const thumbnailCache: ThumbnailCache = new Map([
      ['t-1', { dataUrl: 'data:image/jpeg;base64,THUMB_1', expiresAt: now + 10_000 }],
      ['t-expired', { dataUrl: 'data:image/jpeg;base64,STALE_THUMB', expiresAt: now - 1 }],
    ])
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }))

    const windows = await enumerateOpenBrowserWindows({
      sessions: [
        {
          sessionId: 'bs-1',
          profileId: 'managed-qa',
          profileName: '工作 Chrome',
          status: 'connected',
          activeTargetId: 't-1',
          browserVersion: 'Chrome/136',
          listTargets: async () => [
            { targetId: 't-1', type: 'page', title: 'CordisX', url: 'https://github.com/cordisx/cordisx' },
            { targetId: 't-2', type: 'page', title: 'Issues', url: 'https://github.com/cordisx/cordisx/issues' },
            { targetId: 't-expired', type: 'page', title: 'Expired', url: 'https://expired.example/' },
          ],
        },
      ],
      localNodeId: 'local-1',
      allowLocalDiscovery: true,
      passive: true,
      discoverFn: async () => [
        {
          id: 'ep-devtools',
          browserName: 'Google Chrome',
          source: 'devtools-active-port',
          host: '127.0.0.1',
          port: 9222,
          wsPath: '/devtools/browser/unapproved',
          wsUrl: 'ws://127.0.0.1:9222/devtools/browser/unapproved',
          targetCount: 0,
          discoveredAt: new Date(now).toISOString(),
        },
      ],
      cacheDiscovered: () => {},
      fetchFn: fetchMock,
      getCachedFavicon: query => getCachedTargetFavicon(faviconCache, { ...query, now }),
      getCachedThumbnail: query => getCachedTargetThumbnail(thumbnailCache, query.targetId, now),
    })

    const w1 = windows.find(w => w.targetId === 't-1')
    const w2 = windows.find(w => w.targetId === 't-2')
    const wExpired = windows.find(w => w.targetId === 't-expired')

    expect(w1?.faviconDataUrl).toBe('data:image/png;base64,GH_PAGE')
    expect(w1?.thumbnailDataUrl).toBe('data:image/jpeg;base64,THUMB_1')
    expect(w2?.faviconDataUrl).toBe('data:image/png;base64,GH_ORIGIN')
    expect(w2?.thumbnailDataUrl).toBeUndefined()
    expect(wExpired?.faviconDataUrl).toBeUndefined()
    expect(wExpired?.thumbnailDataUrl).toBeUndefined()
    // Passive DevToolsActivePort must NEVER trigger HTTP /json/list probing
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
