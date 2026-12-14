// Host-private resource transport. The server remains the authority for every
// session and graph; this worker never makes a resource public.
const clientsState = new Map()
const id = /^[a-f0-9]{64}$/u
const hostRoot = '/api/renderer/host/'
const hostPath = /^\/api\/renderer\/host\/[a-f0-9]{64}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.js$/u
const immutableBundlePath = /^\/api\/renderer\/bundle\/[a-f0-9]{64}\.js$/u
const graphRoot = '/api/renderer/graphs/'
const graphPath =
  /^\/api\/renderer\/graphs\/[a-f0-9]{64}\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*){0,7}\.(?:js|mjs|css|avif|gif|jpeg|jpg|png|svg|webp|woff|woff2|wasm)$/u
const allowedDestinations = new Set(['', 'script', 'style', 'image', 'font'])
const maxFileBytes = 64 * 1024 * 1024
const maxReservedBytes = 128 * 1024 * 1024
const maxClientRequests = 256
let reservedBytes = 0

// An updated worker waits for old clients to leave. Replacing their controller
// during a lifecycle transaction would silently revoke their resource session.
const pathScoped = new URL(self.registration.scope).pathname === '/manager/'
self.addEventListener('activate', event => {
  if (!pathScoped) event.waitUntil(self.clients.claim())
})

function cancelRequests(state) {
  for (const controller of state.controllers) controller.abort()
  state.controllers.clear()
}

async function pruneClosedClients() {
  const active = new Set((await self.clients.matchAll({ type: 'window' })).map(client => client.id))
  for (const [clientId, state] of clientsState) {
    if (active.has(clientId)) continue
    cancelRequests(state)
    clientsState.delete(clientId)
  }
}

self.addEventListener('message', event => {
  event.waitUntil((async () => {
    const client = event.source && await self.clients.get(event.source.id)
    const port = event.ports[0]
    const isLoopbackWorker = self.location.hostname === '127.0.0.1'
      || self.location.hostname === 'localhost'
      || self.location.hostname === '[::1]'
    const isNested = client?.frameType === 'nested'
    if (!client || client.type !== 'window' || (client.frameType !== 'top-level' && !(isNested && isLoopbackWorker))) {
      return
    }
    const location = new URL(client.url)
    if (location.origin !== self.location.origin) return
    const documentAddress = location.pathname + location.search
    if (
      (isNested || location.pathname !== '/')
      && clientsState.get(client.id)?.documentAddress !== documentAddress
    ) {
      // Only the Host document handler can attest to a direct or locally framed
      // Manager page. Other same-origin pages, including resource and error
      // responses, cannot bind.
      if (location.pathname !== '/' && !location.pathname.startsWith('/manager/')) return
      const shell = await fetch(documentAddress, {
        method: 'HEAD',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      }).catch(() => undefined)
      if (!shell?.ok || shell.headers.get('x-cordisx-manager-document') !== '1') return
      if (isNested && shell.headers.get('x-cordisx-manager-nested-allowed') !== '1') return
    }
    const value = event.data
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) return
    if (value.kind === 'claim' && Object.keys(value).length === 2) {
      if (!pathScoped) await self.clients.claim()
      return
    }
    if (value.kind === 'upgrade' && Object.keys(value).length === 2) {
      await self.skipWaiting()
      return
    }
    if (!port) return
    if (value.kind === 'check' && Object.keys(value).length === 2) {
      // A health check never touches the sequence or aborts active reads.
      port.postMessage({
        version: 1,
        ok: typeof clientsState.get(client.id)?.token === 'string',
        bundleGeneration: true,
        hostChunks: true,
        graphCaching: true,
      })
      return
    }
    if (!Number.isSafeInteger(value.sequence) || value.sequence < 1) return
    const bind = value.kind === 'bind' && Object.keys(value).length === 4
      && typeof value.token === 'string' && id.test(value.token)
    const unbind = value.kind === 'unbind' && Object.keys(value).length === 3
    if (!bind && !unbind) return
    await pruneClosedClients()
    let state = clientsState.get(client.id)
    if (state && value.sequence <= state.sequence) {
      port.postMessage({ version: 1, ok: false })
      return
    }
    if (!state) {
      if (clientsState.size >= 16) {
        port.postMessage({ version: 1, ok: false })
        return
      }
      state = { sequence: 0, token: undefined, controllers: new Set() }
      clientsState.set(client.id, state)
    }
    cancelRequests(state)
    state.documentAddress = documentAddress
    state.sequence = value.sequence
    state.token = bind ? value.token : undefined
    port.postMessage({ version: 1, ok: true })
  })())
})

function unavailable(status) {
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } })
}

const offlineDocumentHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="5">
  <title>CordisX</title>
  <style>
    :root { color-scheme: dark light; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #17191d;
      color: #f3f4f6;
    }
    .card {
      width: min(420px, 100%);
      padding: 28px;
      border-radius: 16px;
      background: #202329;
      border: 1px solid rgba(255, 255, 255, 0.08);
      text-align: center;
    }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    .muted { margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: #9ca3af; }
    .retry {
      display: inline-block;
      padding: 9px 18px;
      border-radius: 10px;
      background: #f3f4f6;
      color: #111827;
      font-size: 14px;
      font-weight: 500;
      text-decoration: none;
    }
    @media (prefers-color-scheme: light) {
      body { background: #f8fafc; color: #111827; }
      .card { background: #ffffff; border-color: rgba(15, 23, 42, 0.1); }
      .muted { color: #4b5563; }
      .retry { background: #111827; color: #ffffff; }
    }
  </style>
</head>
<body>
  <main class="card">
    <h1>CordisX 服务暂时不可用</h1>
    <p class="muted">CordisX 管理服务可能正在重启或已停止。服务恢复后会自动重试，也可以点击下方按钮立即重试。</p>
    <a class="retry" href="">立即重试 / Retry</a>
  </main>
</body>
</html>`

function offlineNavigationResponse() {
  return new Response(offlineDocumentHtml, {
    status: 503,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'",
    },
  })
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  // Network-only navigation with a static offline recovery shell so standalone
  // PWA windows recover cleanly when the local service restarts. Never cache
  // API responses, credentials, cookies, or bootstrap tokens.
  if (
    event.request.mode === 'navigate'
    && event.request.method === 'GET'
    && url.origin === self.location.origin
    && !url.pathname.startsWith('/api/')
  ) {
    event.respondWith((async () => {
      try {
        return await fetch(event.request)
      } catch {
        return offlineNavigationResponse()
      }
    })())
    return
  }
  const isBundle = url.pathname === '/api/renderer/bundle.js'
  const isImmutableBundle = immutableBundlePath.test(url.pathname)
  const isHostChunk = url.pathname.startsWith(hostRoot)
  const isGraph = url.pathname.startsWith(graphRoot)
  if (url.origin !== self.location.origin || (!isBundle && !isImmutableBundle && !isHostChunk && !isGraph)) return
  event.respondWith((async () => {
    const state = event.clientId && clientsState.get(event.clientId)
    const token = state?.token
    if (
      !token && (isHostChunk || isImmutableBundle)
      && event.request.method === 'GET' && event.request.destination === 'script'
      && !url.search && !url.hash
    ) {
      return await fetch(event.request)
    }
    // A fresh module identity lets a recovered document import a new owner
    // generation without reloading the page or exposing credentials in a URL.
    const validGeneration = (isBundle || isImmutableBundle) && /^#cxg-[a-f0-9]{32}$/u.test(url.hash)
    if (
      !token || event.request.method !== 'GET' || event.request.mode === 'navigate'
      || !allowedDestinations.has(event.request.destination) || url.search || (url.hash && !validGeneration)
      || (isHostChunk && (!hostPath.test(url.pathname) || url.pathname.includes('..')))
      || (isGraph && !graphPath.test(url.pathname))
      || state.controllers.size >= maxClientRequests
    ) return unavailable(403)

    const headers = new Headers(event.request.headers)
    headers.set('authorization', `Bearer ${token}`)
    if (isBundle || isImmutableBundle || isHostChunk || isGraph) {
      headers.set('x-cordisx-resource-encoding', 'br-v1')
    }
    const useHttpCache = (isImmutableBundle || isHostChunk || isGraph) && event.request.cache !== 'no-store'
    if (useHttpCache) {
      // Allow the browser's private HTTP cache to serve immutable content-hashed Host
      // chunks and content-addressed plugin graph assets across warm reloads.
      headers.delete('cache-control')
      headers.delete('pragma')
      headers.delete('if-none-match')
      headers.delete('if-modified-since')
    }
    const controller = new AbortController()
    let timedOut = false
    const abort = () => controller.abort()
    const abortedStatus = () =>
      timedOut && clientsState.get(event.clientId) === state && state.token === token ? 504 : 403
    event.request.signal.addEventListener('abort', abort, { once: true })
    if (event.request.signal.aborted) abort()
    state.controllers.add(controller)
    // Match standalone-client's 60s boot budget for the renderer bundle and Host
    // chunks while keeping 15s for normal small plugin graph resources.
    const timer = setTimeout(() => {
      timedOut = true
      abort()
    }, isBundle || isHostChunk ? 60_000 : 15_000)
    let reservation = 0
    let reader
    let upstream
    try {
      const upstreamRequest = useHttpCache
        ? new Request(url.href, {
          method: 'GET',
          headers,
          mode: 'same-origin',
          credentials: 'omit',
          cache: 'default',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        })
        : new Request(event.request, {
          headers,
          mode: 'same-origin',
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        })
      const response = upstream = await fetch(upstreamRequest)
      if (controller.signal.aborted || clientsState.get(event.clientId) !== state || state.token !== token) {
        return unavailable(abortedStatus())
      }
      if (response.status !== 200 || response.redirected) {
        return unavailable([401, 403, 404].includes(response.status) ? response.status : 503)
      }
      const encoding = response.headers.get('content-encoding')
      const normalizedEncoding = encoding === null ? 'identity' : encoding.toLowerCase()
      const encoded = normalizedEncoding !== 'identity'
      if (encoded && normalizedEncoding !== 'br' && normalizedEncoding !== 'gzip') {
        return unavailable(503)
      }
      const wireLength = response.headers.get('content-length')
      if (!wireLength || !/^(?:0|[1-9][0-9]*)$/u.test(wireLength) || Number(wireLength) > maxFileBytes) {
        return unavailable(503)
      }
      const rawLength = encoded ? response.headers.get('x-cordisx-decoded-length') : wireLength
      if (!rawLength || !/^(?:0|[1-9][0-9]*)$/u.test(rawLength)) return unavailable(503)
      const length = Number(rawLength)
      if (!Number.isSafeInteger(length) || length > maxFileBytes || reservedBytes + length > maxReservedBytes) {
        return unavailable(503)
      }
      reservation = length
      reservedBytes += length
      reader = response.body?.getReader()
      if (!reader && length !== 0) return unavailable(503)
      const chunks = []
      let bytesRead = 0
      while (reader) {
        const item = await reader.read()
        if (controller.signal.aborted || clientsState.get(event.clientId) !== state || state.token !== token) {
          return unavailable(abortedStatus())
        }
        if (item.done) break
        bytesRead += item.value.byteLength
        if (bytesRead > length) return unavailable(503)
        chunks.push(item.value)
      }
      if (bytesRead !== length) return unavailable(503)
      const bytes = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
      const upstreamCacheControl = response.headers.get('cache-control')
      const immutableResource = isHostChunk
        || (isGraph && typeof upstreamCacheControl === 'string' && upstreamCacheControl.includes('immutable'))
      const responseHeaders = new Headers(response.headers)
      responseHeaders.delete('content-encoding')
      responseHeaders.delete('x-cordisx-decoded-length')
      responseHeaders.set('content-length', String(length))
      responseHeaders.set(
        'cache-control',
        useHttpCache && immutableResource ? 'private, max-age=31536000, immutable' : 'no-store',
      )
      return new Response(bytes, { status: 200, headers: responseHeaders })
    } catch {
      return unavailable(controller.signal.aborted ? abortedStatus() : 503)
    } finally {
      if (reader) void reader.cancel().catch(() => undefined)
      else if (upstream?.body && !upstream.body.locked) void upstream.body.cancel().catch(() => undefined)
      clearTimeout(timer)
      event.request.signal.removeEventListener('abort', abort)
      state.controllers.delete(controller)
      reservedBytes -= reservation
    }
  })())
})
