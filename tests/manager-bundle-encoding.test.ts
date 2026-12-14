import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import {
  compressBrotliFlushedPrefix,
  encodeBrotliUncompressedTail,
  getManagerHostChunkBrotli,
  getManagerHostChunkGzip,
  sendManagerBundle,
  useBrotliManagerBundle,
  writeManagerHostChunk,
} from '../packages/cli/src/cli/manager-bundle-encoding.js'
import { ManagerHostCodeEncoder, ManagerHostCodeReader } from '../packages/cli/src/cli/manager-shared-renderer-code.js'
import { packStandaloneHostArchive } from '../packages/cli/src/launcher/standalone-host-archive.js'
import { StandaloneRendererSource } from '../packages/cli/src/launcher/standalone-renderer-source.js'

function rawRequest(url: string, headers: Record<string, string>, method = 'GET') {
  return new Promise<{ status?: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      const req = httpRequest(url, { method, headers }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.on(
          'end',
          () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }),
        )
      })
      req.on('error', reject).end()
    },
  )
}

it.each([
  ['gzip, deflate, br', 'br-v1', true],
  ['gzip, BR;q=0.5', 'br-v1', true],
  ['br;q=0', 'br-v1', false],
  ['br;q=0.000', 'br-v1', false],
  ['br;q=1.001', 'br-v1', false],
  ['br, br;q=0', 'br-v1', false],
  ['gzip, deflate', 'br-v1', false],
  ['br', undefined, false],
  ['br', 'unknown', false],
])('negotiates bundle encoding only when both peers support it (%s)', (accept, worker, expected) => {
  expect(useBrotliManagerBundle({ 'accept-encoding': accept, 'x-cordisx-resource-encoding': worker }))
    .toBe(expected)
})

it('serves the exact launch for each GET and the same length without a body for HEAD', async () => {
  const shared = { bytes: Buffer.from('const 文 = "한국어";'), digest: 'fixture' }
  const first = Buffer.from('\n/*初期化一*/')
  const second = Buffer.from('\n/*初期化二*/')
  const server = createServer((request, response) => {
    sendManagerBundle(request, response, {
      shared,
      bundle: request.url === '/one' ? first : second,
      brotli: Buffer.alloc(0),
    })
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('no local listener')
    const base = 'http://127.0.0.1:' + address.port
    const one = await fetch(base + '/one')
    expect(await one.text()).toBe(shared.bytes.toString() + first.toString())
    first.fill(0)
    const headers = { 'accept-encoding': 'br', 'x-cordisx-resource-encoding': 'br-v1' }
    const two = await fetch(base + '/two', { headers })
    expect(two.headers.get('content-encoding')).toBe(null)
    expect(await two.text()).toBe(shared.bytes.toString() + second.toString())
    const head = await fetch(base + '/two', { method: 'HEAD', headers })
    expect(head.headers.get('content-length')).toBe(String(shared.bytes.byteLength + second.byteLength))
    expect(await head.text()).toBe('')
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('serves Brotli-compressed shared-core bundles to br-v1 clients and uncompressed bytes to legacy clients', async () => {
  const encoder = new ManagerHostCodeEncoder()
  const reader = new ManagerHostCodeReader()
  const runtime = 'export const hostRuntime = ' + JSON.stringify('cordisx-shared-core-文-'.repeat(2_000)) + ';'
  const launchOne = '\n/*初期化一*/ export const session = 1;'
  const launchTwo = '\n/*初期化二*/ export const session = 2;'
  const first = await reader.decode(
    await encoder.encodeSource(new StandaloneRendererSource(runtime, launchOne), ''),
    undefined,
  )
  const second = await reader.decode(
    await encoder.encodeSource(new StandaloneRendererSource(runtime, launchTwo), first.shared!.digest),
    first.shared,
  )
  expect(second.shared).toBe(first.shared)
  const expectedOne = Buffer.concat([first.shared!.bytes, first.bundle])
  const expectedTwo = Buffer.concat([second.shared!.bytes, second.bundle])
  const server = createServer((request, response) => {
    sendManagerBundle(request, response, request.url === '/one' ? first : second)
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('no local listener')
    const base = 'http://127.0.0.1:' + address.port
    const brHeaders = { 'accept-encoding': 'gzip, br', 'x-cordisx-resource-encoding': 'br-v1' }

    const compressedOne = await rawRequest(base + '/one', brHeaders)
    expect(compressedOne.status).toBe(200)
    expect(compressedOne.headers['content-encoding']).toBe('br')
    expect(compressedOne.headers['x-cordisx-decoded-length']).toBe(String(expectedOne.byteLength))
    expect(Number(compressedOne.headers['content-length'])).toBe(compressedOne.body.byteLength)
    expect(compressedOne.body.byteLength).toBeLessThan(expectedOne.byteLength)
    const decompressedOne = brotliDecompressSync(compressedOne.body, { info: true }) as unknown as {
      buffer: Buffer
      engine: { bytesWritten: number }
    }
    expect(decompressedOne.engine.bytesWritten).toBe(compressedOne.body.byteLength)
    expect(decompressedOne.buffer.equals(expectedOne)).toBe(true)

    const headOne = await rawRequest(base + '/one', brHeaders, 'HEAD')
    expect(headOne.headers['content-encoding']).toBe('br')
    expect(headOne.headers['content-length']).toBe(String(compressedOne.body.byteLength))
    expect(headOne.headers['x-cordisx-decoded-length']).toBe(String(expectedOne.byteLength))
    expect(headOne.body.byteLength).toBe(0)

    // Retiring session 1 clears its private launch buffers without corrupting shared core or session 2.
    first.bundle.fill(0)
    first.brotli.fill(0)

    const compressedTwo = await rawRequest(base + '/two', brHeaders)
    expect(compressedTwo.headers['content-encoding']).toBe('br')
    expect(compressedTwo.headers['x-cordisx-decoded-length']).toBe(String(expectedTwo.byteLength))
    expect(brotliDecompressSync(compressedTwo.body).equals(expectedTwo)).toBe(true)

    const standardBrowserBr = await rawRequest(base + '/two', { 'accept-encoding': 'gzip, deflate, br' })
    expect(standardBrowserBr.headers['content-encoding']).toBe('br')
    expect(standardBrowserBr.headers['x-cordisx-decoded-length']).toBe(String(expectedTwo.byteLength))
    expect(brotliDecompressSync(standardBrowserBr.body).equals(expectedTwo)).toBe(true)

    const standardBrowserGzip = await rawRequest(base + '/two', { 'accept-encoding': 'gzip' })
    expect(standardBrowserGzip.headers['content-encoding']).toBe('gzip')
    expect(standardBrowserGzip.headers['x-cordisx-decoded-length']).toBe(String(expectedTwo.byteLength))
    expect(gunzipSync(standardBrowserGzip.body).equals(expectedTwo)).toBe(true)

    const rejectedBr = await rawRequest(base + '/two', {
      'accept-encoding': 'br;q=0',
      'x-cordisx-resource-encoding': 'br-v1',
    })
    expect(rejectedBr.headers['content-encoding']).toBeUndefined()
    expect(rejectedBr.body.equals(expectedTwo)).toBe(true)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('round-trips flushed Brotli prefixes with uncompressed tails across RFC 7932 MNIBBLES boundaries', async () => {
  const cores = [
    Buffer.alloc(0),
    Buffer.from('a'),
    Buffer.from('const 文 = "한국어";'.repeat(500)),
  ]
  const tails = [
    Buffer.alloc(0),
    Buffer.from('z'),
    Buffer.alloc(0x10000, 0x61), // 4-nibble upper boundary (MLEN - 1 = 0xffff)
    Buffer.alloc(0x10001, 0x62), // 5-nibble lower boundary (MLEN - 1 = 0x10000)
    Buffer.alloc(0x100000, 0x63), // 5-nibble upper boundary (MLEN - 1 = 0xfffff)
    Buffer.alloc(0x100001, 0x64), // 6-nibble lower boundary (MLEN - 1 = 0x100000)
  ]
  for (const core of cores) {
    const prefix = await compressBrotliFlushedPrefix(core)
    for (const tail of tails) {
      const framedTail = encodeBrotliUncompressedTail(tail)
      const wire = Buffer.concat([prefix, framedTail])
      const decoded = brotliDecompressSync(wire, { info: true }) as unknown as {
        buffer: Buffer
        engine: { bytesWritten: number }
      }
      expect(decoded.engine.bytesWritten).toBe(wire.byteLength)
      expect(decoded.buffer.equals(Buffer.concat([core, tail]))).toBe(true)
    }
  }
})

it('gives /api/renderer/bundle.js a 60s timeout in manager-resource-worker while keeping 15s for graph assets', async () => {
  const source = await readFile('packages/cli/assets/manager/manager-resource-worker.js', 'utf8')
  const handlers = new Map<string, (event: unknown) => void>()
  const client = { id: 'client-1', type: 'window', frameType: 'top-level', url: 'http://127.0.0.1:43124/' }
  const self = {
    location: new URL('http://127.0.0.1:43124/manager-resource-worker.js'),
    registration: { scope: 'http://127.0.0.1:43124/' },
    clients: { get: async () => client, matchAll: async () => [client], claim: async () => {} },
    addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
  }
  const scheduled: Array<{ readonly delay: number; readonly fn: () => void; cleared: boolean }> = []
  vm.runInNewContext(source, {
    self,
    URL,
    Headers,
    Request,
    Response,
    Uint8Array,
    AbortController,
    setTimeout: (fn: () => void, delay: number) => {
      const entry = { delay, fn, cleared: false }
      scheduled.push(entry)
      return entry
    },
    clearTimeout: (handle: { cleared: boolean }) => {
      if (handle) handle.cleared = true
    },
    fetch: (request: Request) =>
      new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        })
      }),
  })

  const post = async (data: unknown) => {
    let reply: unknown
    let done!: Promise<void>
    handlers.get('message')!({
      source: client,
      ports: [{
        postMessage: (msg: unknown) => {
          reply = msg
        },
      }],
      data,
      waitUntil: (promise: Promise<void>) => {
        done = promise
      },
    })
    await done
    return reply
  }
  const dispatchFetch = (pathname: string) => {
    let responded!: Promise<Response>
    handlers.get('fetch')!({
      request: new Request('http://127.0.0.1:43124' + pathname),
      clientId: client.id,
      respondWith: (promise: Promise<Response>) => {
        responded = promise
      },
    })
    return responded
  }

  expect(await post({ version: 1, kind: 'bind', sequence: 1, token: 'a'.repeat(64) })).toEqual({ version: 1, ok: true })

  // Bundle fetch uses 60s timeout and reports 504 on timeout while still bound.
  const bundlePromise = dispatchFetch('/api/renderer/bundle.js')
  expect(scheduled).toHaveLength(1)
  expect(scheduled[0]!.delay).toBe(60_000)
  scheduled[0]!.fn()
  expect((await bundlePromise).status).toBe(504)
  expect(scheduled[0]!.cleared).toBe(true)

  // Graph resource fetch keeps 15s timeout and reports 504 on timeout while still bound.
  const graphPath = `/api/renderer/graphs/${'b'.repeat(64)}/chunk.js`
  const graphPromise = dispatchFetch(graphPath)
  expect(scheduled).toHaveLength(2)
  expect(scheduled[1]!.delay).toBe(15_000)
  scheduled[1]!.fn()
  expect((await graphPromise).status).toBe(504)

  // Revocation (unbind) still fails closed with 403 for an in-flight bundle fetch.
  const revokedBundle = dispatchFetch('/api/renderer/bundle.js')
  expect(scheduled).toHaveLength(3)
  expect(scheduled[2]!.delay).toBe(60_000)
  expect(await post({ version: 1, kind: 'unbind', sequence: 2 })).toEqual({ version: 1, ok: true })
  expect((await revokedBundle).status).toBe(403)
})

it('serves immutable Brotli Host ESM chunks and standalone launch glue with expected caching headers', async () => {
  const encoder = new ManagerHostCodeEncoder()
  const reader = new ManagerHostCodeReader()
  const host = packStandaloneHostArchive(
    'host-TEST1234.js',
    new Map([
      ['host-TEST1234.js', Buffer.from('export const host = ' + JSON.stringify('cordisx-esm-'.repeat(400)) + ';')],
    ]),
  )
  const launch = `import{host}from"/api/renderer/host/${host.digest}/host-TEST1234.js";export const run=()=>host;`
  const decoded = await reader.decode(
    await encoder.encodeSource(StandaloneRendererSource.fromHost(host, launch), ''),
    undefined,
  )
  const chunk = decoded.shared!.esm!.chunks.get('host-TEST1234.js')!
  const server = createServer((request, response) => {
    void (async () => {
      if (request.url === '/bundle') {
        sendManagerBundle(request, response, decoded)
        return
      }
      const wantBr = useBrotliManagerBundle(request.headers, chunk.raw.byteLength)
      const wantGzip = !wantBr && request.headers['accept-encoding'] === 'gzip'
      const compressed = wantBr
        ? await getManagerHostChunkBrotli(chunk)
        : wantGzip
        ? await getManagerHostChunkGzip(chunk)
        : undefined
      writeManagerHostChunk(request, response, chunk.raw, compressed, wantGzip ? 'gzip' : 'br')
    })()
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('no local listener')
    const base = 'http://127.0.0.1:' + address.port
    const brHeaders = { 'accept-encoding': 'gzip, br', 'x-cordisx-resource-encoding': 'br-v1' }

    const bundleRes = await rawRequest(base + '/bundle', brHeaders)
    expect(bundleRes.status).toBe(200)
    expect(bundleRes.headers['cache-control']).toBe('private, no-store, max-age=0')
    expect(bundleRes.headers['content-encoding']).toBe('br')
    expect(brotliDecompressSync(bundleRes.body).toString()).toBe(launch)

    const chunkBr = await rawRequest(base + '/chunk', brHeaders)
    expect(chunkBr.status).toBe(200)
    expect(chunkBr.headers['cache-control']).toBe('private, max-age=31536000, immutable')
    expect(chunkBr.headers['content-encoding']).toBe('br')
    expect(chunkBr.headers['x-cordisx-decoded-length']).toBe(String(chunk.raw.byteLength))
    expect(chunkBr.body.byteLength).toBeLessThan(chunk.raw.byteLength)
    expect(brotliDecompressSync(chunkBr.body).equals(chunk.raw)).toBe(true)

    const chunkHead = await rawRequest(base + '/chunk', brHeaders, 'HEAD')
    expect(chunkHead.status).toBe(200)
    expect(chunkHead.headers['content-encoding']).toBe('br')
    expect(Number(chunkHead.headers['content-length'])).toBe(chunkBr.body.byteLength)
    expect(chunkHead.body.byteLength).toBe(0)

    const chunkDefaultBr = await rawRequest(base + '/chunk', { 'accept-encoding': 'br' })
    expect(chunkDefaultBr.headers['content-encoding']).toBe('br')
    expect(brotliDecompressSync(chunkDefaultBr.body).equals(chunk.raw)).toBe(true)

    const chunkDefaultGzip = await rawRequest(base + '/chunk', { 'accept-encoding': 'gzip' })
    expect(chunkDefaultGzip.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(chunkDefaultGzip.body).equals(chunk.raw)).toBe(true)

    const chunkIdentity = await rawRequest(base + '/chunk', { 'accept-encoding': 'identity' })
    expect(chunkIdentity.headers['content-encoding']).toBeUndefined()
    expect(chunkIdentity.body.equals(chunk.raw)).toBe(true)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it('authorizes /api/renderer/host chunks in manager-resource-worker with HTTP cache reuse and strict path validation', async () => {
  const source = await readFile('packages/cli/assets/manager/manager-resource-worker.js', 'utf8')
  const handlers = new Map<string, (event: unknown) => void>()
  const client = { id: 'client-1', type: 'window', frameType: 'top-level', url: 'http://127.0.0.1:43124/' }
  const self = {
    location: new URL('http://127.0.0.1:43124/manager-resource-worker.js'),
    registration: { scope: 'http://127.0.0.1:43124/' },
    clients: { get: async () => client, matchAll: async () => [client], claim: async () => {} },
    addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
  }
  const seenRequests: Request[] = []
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
      seenRequests.push(request)
      return new Response('export const ok=1;', {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': '18',
          'cache-control': 'private, max-age=31536000, immutable',
        },
      })
    },
  })

  const post = async (data: unknown) => {
    let reply: unknown
    let done!: Promise<void>
    handlers.get('message')!({
      source: client,
      ports: [{
        postMessage: (msg: unknown) => {
          reply = msg
        },
      }],
      data,
      waitUntil: (promise: Promise<void>) => {
        done = promise
      },
    })
    await done
    return reply
  }
  const dispatchFetch = (pathname: string, headers: Record<string, string> = {}) => {
    let responded!: Promise<Response>
    handlers.get('fetch')!({
      request: new Request('http://127.0.0.1:43124' + pathname, { headers }),
      clientId: client.id,
      respondWith: (promise: Promise<Response>) => {
        responded = promise
      },
    })
    return responded
  }

  const validPath = `/api/renderer/host/${'a'.repeat(64)}/host-ABCD1234.js`
  // Unbound client is rejected.
  expect((await dispatchFetch(validPath)).status).toBe(403)
  expect(seenRequests).toHaveLength(0)

  expect(await post({ version: 1, kind: 'bind', sequence: 1, token: 'f'.repeat(64) })).toEqual({ version: 1, ok: true })
  // Valid host chunk gets Bearer auth, br-v1, cache: 'default', stripped reload headers, and immutable cache-control.
  const ok = await dispatchFetch(validPath, { 'cache-control': 'max-age=0', pragma: 'no-cache' })
  expect(ok.status).toBe(200)
  expect(ok.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
  expect(await ok.text()).toBe('export const ok=1;')
  expect(seenRequests).toHaveLength(1)
  expect(seenRequests[0]!.cache).toBe('default')
  expect(seenRequests[0]!.headers.get('authorization')).toBe(`Bearer ${'f'.repeat(64)}`)
  expect(seenRequests[0]!.headers.get('x-cordisx-resource-encoding')).toBe('br-v1')
  expect(seenRequests[0]!.headers.get('cache-control')).toBeNull()
  expect(seenRequests[0]!.headers.get('pragma')).toBeNull()

  // Invalid host paths fail closed with 403 and never reach upstream fetch.
  for (
    const badPath of [
      `/api/renderer/host/${'a'.repeat(63)}/host-1.js`,
      `/api/renderer/host/${'a'.repeat(64)}/nested/chunk.js`,
      `/api/renderer/host/${'a'.repeat(64)}/..chunk.js`,
      `/api/renderer/host/${'a'.repeat(64)}/host-1.css`,
      `${validPath}?x=1`,
      `${validPath}#cxg-${'a'.repeat(32)}`,
    ]
  ) {
    expect((await dispatchFetch(badPath)).status).toBe(403)
  }
  expect(seenRequests).toHaveLength(1)
})
