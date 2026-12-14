import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

function pngDimensions(buffer: Buffer): { readonly width: number; readonly height: number } {
  expect(buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true)
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function createOwner() {
  return {
    appId: 'codex',
    profileId: 'pwa-fixture',
    generation: 'owner-1',
    isCurrent: async () => true,
    request: async () => ({ status: 'unavailable' }),
  } as unknown as Parameters<typeof startManagerWeb>[0]
}

describe('manager web PWA assets and security boundaries', () => {
  it('serves a valid manifest, real PNG icons, manifest-src CSP, and SW headers without weakening API caching', async () => {
    const web = await startManagerWeb(createOwner())
    try {
      const rootResponse = await fetch(`${web.origin}/`)
      expect(rootResponse.status).toBe(200)
      expect(rootResponse.headers.get('cache-control')).toBe('no-store')
      const policy = rootResponse.headers.get('content-security-policy')!
      expect(policy).toContain("default-src 'none'")
      expect(policy).toContain("script-src 'self'")
      expect(policy).toContain("style-src 'self'")
      expect(policy).toContain("manifest-src 'self'")
      expect(policy).toContain("worker-src 'self'")
      const html = await rootResponse.text()
      expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest">')
      expect(html).toContain('<link rel="icon" type="image/png" sizes="192x192" href="/pwa-icon-192.png">')
      expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">')
      expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes">')
      expect(html).toContain('<meta name="mobile-web-app-capable" content="yes">')
      expect(html).toContain('<meta name="theme-color" content="#17191d" media="(prefers-color-scheme: dark)">')
      expect(html).toContain('<meta name="theme-color" content="#f8fafc" media="(prefers-color-scheme: light)">')

      const legacyHtml = await readFile('packages/cli/assets/manager/index.html', 'utf8')
      expect(legacyHtml).toContain('<link rel="manifest" href="/manifest.webmanifest">')
      expect(legacyHtml).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">')

      const manifestResponse = await fetch(`${web.origin}/manifest.webmanifest`)
      expect(manifestResponse.status).toBe(200)
      expect(manifestResponse.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8')
      expect(manifestResponse.headers.get('cache-control')).toBe('no-cache')
      const manifest = await manifestResponse.json() as {
        readonly id: string
        readonly name: string
        readonly short_name: string
        readonly description: string
        readonly start_url: string
        readonly scope: string
        readonly display: string
        readonly display_override: readonly string[]
        readonly background_color: string
        readonly theme_color: string
        readonly icons: ReadonlyArray<{
          readonly src: string
          readonly sizes: string
          readonly type: string
          readonly purpose: string
        }>
      }
      expect(manifest).toMatchObject({
        id: '/',
        name: 'CordisX',
        short_name: 'CordisX',
        description: 'CordisX Manager & Multi-Runtime Conversations',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        background_color: '#17191d',
        theme_color: '#17191d',
      })
      expect(manifest.icons).toEqual([
        { src: '/pwa-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/pwa-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/pwa-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ])

      const expectedIcons = [
        { path: '/pwa-icon-192.png', size: 192 },
        { path: '/pwa-icon-512.png', size: 512 },
        { path: '/pwa-icon-maskable-512.png', size: 512 },
        { path: '/apple-touch-icon.png', size: 180 },
      ] as const
      for (const icon of expectedIcons) {
        const iconResponse = await fetch(`${web.origin}${icon.path}`)
        expect(iconResponse.status).toBe(200)
        expect(iconResponse.headers.get('content-type')).toBe('image/png')
        expect(iconResponse.headers.get('cache-control')).toBe('private, max-age=3600')
        const bytes = Buffer.from(await iconResponse.arrayBuffer())
        expect(pngDimensions(bytes)).toEqual({ width: icon.size, height: icon.size })
      }

      const rootWorkerResponse = await fetch(`${web.origin}/manager-resource-worker.js`)
      expect(rootWorkerResponse.status).toBe(200)
      expect(rootWorkerResponse.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
      expect(rootWorkerResponse.headers.get('cache-control')).toBe('no-cache')
      expect(rootWorkerResponse.headers.get('service-worker-allowed')).toBe('/')

      const scopedWorkerResponse = await fetch(`${web.origin}/manager/manager-resource-worker.js`)
      expect(scopedWorkerResponse.status).toBe(200)
      expect(scopedWorkerResponse.headers.get('cache-control')).toBe('no-cache')
      expect(scopedWorkerResponse.headers.get('service-worker-allowed')).toBe('/manager/')

      const apiResponse = await fetch(`${web.origin}/api/state`)
      expect(apiResponse.status).toBe(401)
      expect(apiResponse.headers.get('cache-control')).toBe('no-store')
    } finally {
      await web.close()
    }
  })

  it('uses network-only navigation with offline recovery shell and never caches or intercepts /api/* calls', async () => {
    const source = await readFile('packages/cli/assets/manager/manager-resource-worker.js', 'utf8')
    expect(source).not.toContain('caches.')
    const handlers = new Map<string, (event: unknown) => void>()
    const fetchedUrls: string[] = []
    let failNetwork = false
    const self = {
      location: new URL('http://127.0.0.1:43124/manager-resource-worker.js'),
      registration: { scope: 'http://127.0.0.1:43124/' },
      clients: { get: async () => undefined, matchAll: async () => [], claim: async () => {} },
      addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
    }
    vm.runInNewContext(source, {
      self,
      URL,
      Headers,
      Request,
      Response,
      Uint8Array,
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: async (request: Request) => {
        fetchedUrls.push(request.url)
        if (failNetwork) throw new TypeError('Failed to fetch')
        return new Response('<html>live</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })
    const fetchHandler = handlers.get('fetch')!
    const dispatch = (input: { readonly url: string; readonly mode: string; readonly method?: string }) => {
      let responded: Promise<Response> | undefined
      fetchHandler({
        request: {
          url: input.url,
          mode: input.mode,
          method: input.method ?? 'GET',
          destination: input.mode === 'navigate' ? 'document' : '',
          headers: new Headers(),
          signal: new AbortController().signal,
        },
        clientId: '',
        respondWith: (promise: Promise<Response>) => {
          responded = promise
        },
      })
      return responded
    }

    const onlineNav = dispatch({ url: 'http://127.0.0.1:43124/', mode: 'navigate' })
    expect(onlineNav).toBeDefined()
    expect(await (await onlineNav!).text()).toBe('<html>live</html>')
    expect(fetchedUrls).toEqual(['http://127.0.0.1:43124/'])

    failNetwork = true
    const offlineNav = dispatch({ url: 'http://127.0.0.1:43124/manager/plugins', mode: 'navigate' })
    expect(offlineNav).toBeDefined()
    const offlineResponse = await offlineNav!
    expect(offlineResponse.status).toBe(503)
    expect(offlineResponse.headers.get('cache-control')).toBe('no-store')
    expect(offlineResponse.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const offlineHtml = await offlineResponse.text()
    expect(offlineHtml).toContain('CordisX 服务暂时不可用')
    expect(offlineHtml).toContain('href=""')

    // Never intercept /api/* requests (even if mode is navigate or cors).
    expect(dispatch({ url: 'http://127.0.0.1:43124/api/state', mode: 'cors' })).toBeUndefined()
    expect(dispatch({ url: 'http://127.0.0.1:43124/api/state', mode: 'navigate' })).toBeUndefined()
    expect(dispatch({ url: 'http://127.0.0.1:43124/api/session', mode: 'cors', method: 'POST' })).toBeUndefined()
    expect(dispatch({ url: 'https://other.example/', mode: 'navigate' })).toBeUndefined()
  })
})
