import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManagerRendererCommandPeer } from '../packages/cli/src/cli/manager-renderer-peer.js'
import { dispatchManagerRendererOperation } from '../packages/cli/src/cli/manager-renderer-rpc.js'
import { ManagerRendererSessions } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { createManagerRendererModelServicesChannel } from '../packages/cli/src/cli/manager-renderer-model-services.js'
import {
  MODEL_SERVICE_SAFE_WRITE_CONTRACT,
  STANDALONE_MODEL_SERVICES_MARKER,
} from '../packages/cli/src/model-service-contracts.js'
import { ManagerHostCodeEncoder } from '../packages/cli/src/cli/manager-shared-renderer-code.js'
import {
  isCompressibleContentType,
  ManagerWebCompressionCache,
  negotiateHttpEncoding,
  wrapManagerWebCompression,
} from '../packages/cli/src/cli/manager-web-compression.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import {
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
} from '../packages/cli/src/contracts.js'
import {
  resourceRegistryInstallSource,
  startPluginGenerationArtifactServer,
} from '../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { packStandaloneHostArchive } from '../packages/cli/src/launcher/standalone-host-archive.js'
import { StandaloneRendererSource } from '../packages/cli/src/launcher/standalone-renderer-source.js'
import { sourceLocator } from '../packages/cli/src/renderer/manager/model/browser-route.js'
import { installCordisX } from '../packages/cli/src/renderer/runtime.js'
import type { CordisXRuntimeHandle } from '../packages/cli/src/renderer/runtime-shared.js'
import { exactDomPermissionPolicies } from './helpers/dom-permission.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  createBrandMarkElement: (document: Document, className?: string) => {
    const mark = document.createElement('span')
    if (className !== undefined) mark.className = className
    return mark
  },
  BrandMark: () => null,
  AnimatedBrandMark: () => null,
}))

const secret = () => randomBytes(32).toString('hex')

function rawHttp(options: {
  readonly origin: string
  readonly path: string
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
}): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: Buffer }> {
  const parsed = new URL(options.origin)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: options.path,
        method: options.method ?? 'GET',
        headers: { host: parsed.host, ...options.headers },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function createMultiPluginArtifactFixture(rootDir: string) {
  const server = await startPluginGenerationArtifactServer()
  const buildPluginDir = async (pluginId: string, generationTag: string) => {
    const dir = path.join(rootDir, `${pluginId}-${generationTag}`)
    await mkdir(dir, { recursive: true })
    const jsPayload = `export const plugin = ${JSON.stringify(`${pluginId}:${generationTag}:` + 'x'.repeat(2200))};\n`
    const cssPayload = `.cx-${pluginId} { content: "${'y'.repeat(1800)}"; }\n`
    const jsBytes = Buffer.from(jsPayload, 'utf8')
    const cssBytes = Buffer.from(cssPayload, 'utf8')
    await writeFile(path.join(dir, 'entry.js'), jsBytes)
    await writeFile(path.join(dir, 'style.css'), cssBytes)
    const sha = (buf: Buffer) => `sha256:${createHash('sha256').update(buf).digest('hex')}`
    const artifact = {
      $schema:
        'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-generation-artifact.v1.schema.json',
      contract: 'cordisx.plugin-generation-artifact/v1',
      schemaVersion: 1,
      format: 'browser-esm-graph',
      entry: './entry.js',
      initialStyles: ['./style.css'],
      sharedImports: [],
      files: [
        {
          path: './entry.js',
          kind: 'module',
          mediaType: 'text/javascript',
          digest: sha(jsBytes),
          byteLength: jsBytes.byteLength,
          imports: [],
          dynamicImports: [],
          styles: ['./style.css'],
          assets: [],
        },
        {
          path: './style.css',
          kind: 'stylesheet',
          mediaType: 'text/css',
          digest: sha(cssBytes),
          byteLength: cssBytes.byteLength,
          assets: [],
        },
      ],
    }
    await writeFile(path.join(dir, 'artifact.json'), JSON.stringify(artifact))
    const lease = await server.lease(
      {
        packageIdentity: { pluginId, version: '1.0.0', integrity: sha(jsBytes) as `sha256:${string}` },
        artifactDirectory: dir,
        runtimeEntry: './entry.js',
      },
      generationTag,
    )
    return { lease, jsPayload, cssPayload }
  }
  return { server, buildPluginDir }
}

const tempDirs: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('P0 Web Manager Unified Compression, Content-Addressed Graphs, Bootstrap Cache & Priority Mount', () => {
  it('compresses compressible HTTP responses >= 1024B (br & gzip), caches immutable buffers, and skips SSE & binaries', async () => {
    expect(isCompressibleContentType('text/javascript; charset=utf-8')).toBe(true)
    expect(isCompressibleContentType('application/javascript')).toBe(true)
    expect(isCompressibleContentType('text/css; charset=utf-8')).toBe(true)
    expect(isCompressibleContentType('text/html; charset=utf-8')).toBe(true)
    expect(isCompressibleContentType('application/json; charset=utf-8')).toBe(true)
    expect(isCompressibleContentType('application/manifest+json')).toBe(true)
    expect(isCompressibleContentType('image/svg+xml')).toBe(true)
    expect(isCompressibleContentType('application/wasm')).toBe(true)
    expect(isCompressibleContentType('text/event-stream')).toBe(false)
    expect(isCompressibleContentType('image/png')).toBe(false)
    expect(isCompressibleContentType('image/webp')).toBe(false)
    expect(isCompressibleContentType('font/woff2')).toBe(false)

    expect(negotiateHttpEncoding({ 'accept-encoding': 'gzip, deflate, br' })).toBe('br')
    expect(negotiateHttpEncoding({ 'accept-encoding': 'gzip, deflate' })).toBe('gzip')
    expect(negotiateHttpEncoding({ 'accept-encoding': 'br;q=0.4, gzip;q=0.9' })).toBe('gzip')
    expect(negotiateHttpEncoding({ 'accept-encoding': 'identity' })).toBe('identity')

    const cache = new ManagerWebCompressionCache()
    const sample = Buffer.from('export const repeated = ' + JSON.stringify('cordisx-perf-'.repeat(300)) + ';\n')
    const first = cache.getOrCompress('etag:"immutable-1"', sample, 'br', true)
    const second = cache.getOrCompress('etag:"immutable-1"', sample, 'br', true)
    expect(second).toBe(first)
    expect(brotliDecompressSync(await first).equals(sample)).toBe(true)

    // Direct wrapper verification for SSE streaming passthrough and < 1024B skip
    const sseServer = http.createServer((req, res) => {
      wrapManagerWebCompression(req, res, cache)
      if (req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.flushHeaders()
        res.write('data: ' + 'event-payload-'.repeat(200) + '\n\n')
        res.end()
        return
      }
      if (req.url === '/small') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(Buffer.alloc(2048, 0x89))
    })
    await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve))
    const addr = sseServer.address() as { port: number }
    const origin = `http://127.0.0.1:${addr.port}`
    try {
      const sse = await rawHttp({ origin, path: '/sse', headers: { 'accept-encoding': 'br, gzip' } })
      expect(sse.status).toBe(200)
      expect(sse.headers['content-encoding']).toBeUndefined()
      expect(sse.body.toString('utf8')).toContain('data: event-payload-')

      const small = await rawHttp({ origin, path: '/small', headers: { 'accept-encoding': 'br, gzip' } })
      expect(small.status).toBe(200)
      expect(small.headers['content-encoding']).toBeUndefined()
      expect(small.headers.vary).toContain('Accept-Encoding')

      const png = await rawHttp({ origin, path: '/png', headers: { 'accept-encoding': 'br, gzip' } })
      expect(png.status).toBe(200)
      expect(png.headers['content-encoding']).toBeUndefined()
    } finally {
      await new Promise<void>(resolve => sseServer.close(() => resolve()))
    }
  })

  it(
    'serves br/gzip by default on host-*.js, bundle.js, graphs JS/CSS, and JSON APIs, with immutable 304, Guest 403 isolation, and generation cache hits',
    async () => {
      const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-staged-perf-'))
      tempDirs.push(homeDir)
      const config = createDefaultHomeConfig()
      await updateHomeConfigAtomic(
        () => ({ ...config, webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 } }),
        { env: { ...process.env, CORDISX_HOME: homeDir } },
      )

      const artifacts = await createMultiPluginArtifactFixture(homeDir)
      const convGen1 = await artifacts.buildPluginDir('conversations', 'gen-1')
      const convGen2 = await artifacts.buildPluginDir('conversations', 'gen-2')
      const chanGen1 = await artifacts.buildPluginDir('channel', 'gen-1')

      const encoder = new ManagerHostCodeEncoder()
      const hostChunkText = 'export function installCordisX(){return ' + JSON.stringify('H'.repeat(3000)) + '}\n'
      const hostArchive = packStandaloneHostArchive(
        'host-PERF0001.js',
        new Map([['host-PERF0001.js', Buffer.from(hostChunkText, 'utf8')]]),
      )
      const launchText = `import{installCordisX}from"/api/renderer/host/${hostArchive.digest}/host-PERF0001.js";`
        + `export const startStandaloneManagerComposition=()=>installCordisX();`
        + `/*${'L'.repeat(1600)}*/`

      let currentRevision = 1
      const largeBindingPayload = {
        items: Array.from({ length: 80 }, (_, idx) => ({ id: `conv-${idx}`, title: 'Conversation Title '.repeat(4) })),
      }

      const gateway = { pid: process.pid, processStartedAt: '2026-12-14T00:00:00Z', instanceToken: secret() }
      const authority = new ManagerRendererSessions({
        profileId: 'default',
        ownerGeneration: 'owner-gen-1',
        ownerCurrent: () => true,
        authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
        channels: new Map([
          ['plugin-management', {
            prepare(payload) {
              const req = JSON.parse(String(payload)) as { requestId: string }
              return {
                mode: 'read',
                dispatch: async () => ({ requestId: req.requestId, ok: true, value: largeBindingPayload }),
              }
            },
          }],
          ['platform-tasks', {
            prepare(payload) {
              const req = JSON.parse(String(payload)) as { requestId: string }
              return {
                mode: 'read',
                dispatch: async () => ({
                  requestId: req.requestId,
                  ok: true,
                  value: { ok: true, value: { tasks: [{ session: { providerId: 'codex', remoteSessionId: 's-1' } }] } },
                }),
              }
            },
          }],
          ['manager-bootstrap', {
            prepare(payload) {
              const input = payload as { action: string; graphs?: unknown[]; knownDigest?: string }
              return {
                mode: 'read',
                dispatch: async () => {
                  if (input.action === 'status') return { status: 'ok', current: true }
                  const convLease = currentRevision === 1 ? convGen1.lease : convGen2.lease
                  const toPrivate = (l: typeof convLease) => ({
                    leaseId: l.leaseId,
                    pluginId: l.pluginId,
                    moduleGeneration: l.moduleGeneration,
                    baseUrl: l.baseUrl,
                    entryUrl: l.entryUrl,
                    initialStyleUrls: l.initialStyleUrls,
                  })
                  if (input.action === 'prepare') {
                    return {
                      status: 'ok',
                      snapshot: { revision: currentRevision },
                      sharedHostCode: 1,
                      privateGraphs: [toPrivate(convLease), toPrivate(chanGen1.lease)],
                    }
                  }
                  const bundle = await encoder.encodeSource(
                    StandaloneRendererSource.fromHost(hostArchive, launchText),
                    input.knownDigest,
                  )
                  return { status: 'ok', bundle, initialGraphs: input.graphs }
                },
              }
            },
          }],
        ]),
        participant: {
          create({ handle, browserSessionId }) {
            return new ManagerRendererCommandPeer({
              scope: {
                homeDigest: 'a'.repeat(64),
                ownerAppId: 'codex',
                profileId: 'default',
                generation: 'owner-gen-1',
              },
              identity: {
                appId: 'codex',
                adapterId: 'manager',
                rendererId: handle.rendererId,
                pid: gateway.pid,
                processStartedAt: gateway.processStartedAt,
              },
              sessionId: browserSessionId,
            })
          },
          attach: async () => {},
        },
      })

      const web = await startManagerWeb(
        {
          appId: 'codex',
          profileId: 'default',
          generation: 'owner-gen-1',
          pid: process.pid,
          processStartedAt: gateway.processStartedAt,
          homeDir,
          isCurrent: async () => true,
          request: async op => await dispatchManagerRendererOperation(authority, op),
        },
        {
          rendererGateway: gateway,
          homeDir,
          webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
        },
      )

      const openOwnerSession = async () => {
        const url = web.issueUrl()
        const entry = new URL(url).hash.slice(1)
        const sessRes = await fetch(`${web.localOrigin}/api/session`, {
          method: 'POST',
          headers: { origin: web.localOrigin, 'content-type': 'application/json' },
          body: JSON.stringify({ token: entry }),
        })
        const { token } = (await sessRes.json()) as { token: string }
        await fetch(`${web.localOrigin}/api/renderer/open`, {
          method: 'POST',
          headers: { origin: web.localOrigin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
        const bootRes = await fetch(`${web.localOrigin}/api/renderer/bootstrap`, {
          method: 'POST',
          headers: { origin: web.localOrigin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
        expect(bootRes.status).toBe(200)
        const boot = (await bootRes.json()) as {
          initialGraphs: Array<{ pluginId: string; baseUrl: string; entryUrl: string; initialStyleUrls: string[] }>
        }
        return { token, graphs: boot.initialGraphs }
      }

      try {
        // 1. Cold bootstrap populates generation cache; second session hits generation cache!
        const s1 = await openOwnerSession()
        expect(web.bootstrapCacheStats()).toMatchObject({ hits: 0, misses: 1 })
        const s2 = await openOwnerSession()
        expect(web.bootstrapCacheStats()).toMatchObject({ hits: 1, misses: 1 })

        // Retiring s1 (.fill(0) on s1's bundle buffers) must NOT corrupt s2 or cached bundle!
        await fetch(`${web.localOrigin}/api/renderer/close`, {
          method: 'POST',
          headers: { origin: web.localOrigin, authorization: `Bearer ${s1.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
        const s3 = await openOwnerSession()
        expect(web.bootstrapCacheStats()).toMatchObject({ hits: 2, misses: 1 })

        // 2. Content-addressed plugin graph URLs are identical across s1, s2, s3!
        const convGraph = s2.graphs.find(g => g.pluginId === 'conversations')!
        const chanGraph = s2.graphs.find(g => g.pluginId === 'channel')!
        expect(convGraph.entryUrl).toBe(s1.graphs.find(g => g.pluginId === 'conversations')!.entryUrl)
        expect(convGraph.entryUrl).toBe(s3.graphs.find(g => g.pluginId === 'conversations')!.entryUrl)

        // 3. Unified br & gzip compression on bundle.js, host-*.js, graph JS/CSS, and JSON APIs WITHOUT worker header!
        for (const encoding of ['br', 'gzip'] as const) {
          const decompress = encoding === 'br' ? brotliDecompressSync : gunzipSync

          const bundleRes = await rawHttp({
            origin: web.localOrigin,
            path: '/api/renderer/bundle.js',
            headers: { authorization: `Bearer ${s2.token}`, 'accept-encoding': encoding },
          })
          expect(bundleRes.status).toBe(200)
          expect(bundleRes.headers['content-encoding']).toBe(encoding)
          expect(bundleRes.headers.vary).toContain('Accept-Encoding')
          expect(decompress(bundleRes.body).toString('utf8')).toBe(launchText)

          const hostRes = await rawHttp({
            origin: web.localOrigin,
            path: `/api/renderer/host/${hostArchive.digest}/host-PERF0001.js`,
            headers: { authorization: `Bearer ${s2.token}`, 'accept-encoding': encoding },
          })
          expect(hostRes.status).toBe(200)
          expect(hostRes.headers['content-encoding']).toBe(encoding)
          expect(hostRes.headers['cache-control']).toBe('private, max-age=31536000, immutable')
          expect(decompress(hostRes.body).toString('utf8')).toBe(hostChunkText)

          const graphJsPath = new URL(convGraph.entryUrl).pathname
          const graphJsRes = await rawHttp({
            origin: web.localOrigin,
            path: graphJsPath,
            headers: { authorization: `Bearer ${s2.token}`, 'accept-encoding': encoding },
          })
          expect(graphJsRes.status).toBe(200)
          expect(graphJsRes.headers['content-encoding']).toBe(encoding)
          expect(graphJsRes.headers['cache-control']).toBe('private, max-age=31536000, immutable')
          expect(graphJsRes.headers.vary).toContain('Accept-Encoding')
          expect(graphJsRes.headers.etag).toMatch(new RegExp(`^"[a-f0-9]{64}-${encoding}"$`, 'u'))
          expect(decompress(graphJsRes.body).toString('utf8')).toBe(convGen1.jsPayload)

          // Conditional GET with If-None-Match returns 304 Not Modified!
          const graph304 = await rawHttp({
            origin: web.localOrigin,
            path: graphJsPath,
            headers: {
              authorization: `Bearer ${s2.token}`,
              'accept-encoding': encoding,
              'if-none-match': String(graphJsRes.headers.etag),
            },
          })
          expect(graph304.status).toBe(304)
          expect(graph304.body.byteLength).toBe(0)

          const graphCssPath = new URL(convGraph.initialStyleUrls[0]!).pathname
          const graphCssRes = await rawHttp({
            origin: web.localOrigin,
            path: graphCssPath,
            headers: { authorization: `Bearer ${s2.token}`, 'accept-encoding': encoding },
          })
          expect(graphCssRes.status).toBe(200)
          expect(graphCssRes.headers['content-encoding']).toBe(encoding)
          expect(decompress(graphCssRes.body).toString('utf8')).toBe(convGen1.cssPayload)

          const jsonRes = await rawHttp({
            origin: web.localOrigin,
            path: '/api/renderer/binding',
            method: 'POST',
            headers: {
              origin: web.localOrigin,
              authorization: `Bearer ${s2.token}`,
              'content-type': 'application/json',
              'accept-encoding': encoding,
            },
            body: JSON.stringify({
              channel: 'plugin-management',
              payload: JSON.stringify({ requestId: `req-${encoding}`, operation: { kind: 'query' } }),
            }),
          })
          expect(jsonRes.status).toBe(200)
          expect(jsonRes.headers['content-encoding']).toBe(encoding)
          expect(jsonRes.headers.vary).toContain('Accept-Encoding')
          expect(JSON.parse(decompress(jsonRes.body).toString('utf8'))).toMatchObject({
            requestId: `req-${encoding}`,
            ok: true,
          })
        }

        // 4. Guest share session gets conversations graph (200/304) and strict 403 FORBIDDEN on excluded channel graph!
        const createShareRes = await fetch(`${web.localOrigin}/api/shares`, {
          method: 'POST',
          headers: {
            origin: web.localOrigin,
            authorization: `Bearer ${s2.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            providerId: 'codex',
            remoteSessionId: 's-1',
            title: 'Shared Perf Test Chat',
            ttlSeconds: 3600,
            allowLiveStream: true,
          }),
        })
        expect(createShareRes.status).toBe(201)
        const createdShare = (await createShareRes.json()) as { url: string }
        const shareToken = new URL(createdShare.url).pathname.slice('/s/'.length)
        const redeemRes = await fetch(`${web.publicListenerOrigin}/s/${shareToken}`, {
          redirect: 'manual',
        })
        expect(redeemRes.status).toBe(303)
        const setCookie = redeemRes.headers.getSetCookie().find(c =>
          /^cordisx_share_session(?:_[a-f0-9]{8})?=/u.test(c)
        )!
        const guestCookie = setCookie.split(';')[0]!
        const guestEx = await fetch(`${web.publicListenerOrigin}/api/session`, {
          method: 'POST',
          headers: {
            origin: web.publicListenerOrigin!,
            cookie: guestCookie,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ cookie: true }),
        })
        const { token: guestToken } = (await guestEx.json()) as { token: string }
        await fetch(`${web.publicListenerOrigin}/api/renderer/open`, {
          method: 'POST',
          headers: {
            origin: web.publicListenerOrigin!,
            authorization: `Bearer ${guestToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        })
        const guestBootRes = await fetch(`${web.publicListenerOrigin}/api/renderer/bootstrap`, {
          method: 'POST',
          headers: {
            origin: web.publicListenerOrigin!,
            authorization: `Bearer ${guestToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        })
        expect(guestBootRes.status).toBe(200)
        const guestBoot = (await guestBootRes.json()) as {
          initialGraphs: Array<{ pluginId: string; entryUrl: string }>
        }
        expect(guestBoot.initialGraphs.map(g => g.pluginId)).toEqual(['conversations'])

        // Guest reads allowed `conversations` graph -> 200
        const guestConvRes = await fetch(guestBoot.initialGraphs[0]!.entryUrl, {
          headers: { authorization: `Bearer ${guestToken}` },
        })
        expect(guestConvRes.status).toBe(200)

        // Guest attempts deterministic `channel` graph URL -> strict 403 FORBIDDEN!
        const chanPath = new URL(chanGraph.entryUrl).pathname
        const guestChanBearer = await fetch(`${web.publicListenerOrigin}${chanPath}`, {
          headers: { authorization: `Bearer ${guestToken}` },
        })
        expect(guestChanBearer.status).toBe(403)
        expect(await guestChanBearer.json()).toEqual({ error: 'FORBIDDEN' })

        const guestChanCookie = await fetch(`${web.publicListenerOrigin}${chanPath}`, {
          headers: { cookie: guestCookie },
        })
        expect(guestChanCookie.status).toBe(403)

        // Unauthenticated request -> 401 UNAUTHORIZED!
        expect((await fetch(`${web.localOrigin}${chanPath}`)).status).toBe(401)

        // 5. Generation change invalidates bootstrap cache and updates deterministic graph URL!
        currentRevision = 2
        const s4 = await openOwnerSession()
        expect(web.bootstrapCacheStats().invalidations).toBeGreaterThanOrEqual(1)
        const updatedConvGraph = s4.graphs.find(g => g.pluginId === 'conversations')!
        expect(updatedConvGraph.entryUrl).not.toBe(convGraph.entryUrl)
      } finally {
        authority.dispose()
        await web.close()
        await artifacts.server.close()
      }
    },
    30_000,
  )

  it('eliminates multi-second close+open warm-reload contention when slow read-only channel calls are in flight', async () => {
    const gateway = { pid: process.pid, processStartedAt: '2026-12-14T00:00:00Z', instanceToken: secret() }
    let slowReadEntered!: () => void
    const slowReadStarted = new Promise<void>(resolve => {
      slowReadEntered = resolve
    })
    let releaseSlowRead!: () => void
    const slowReadGate = new Promise<void>(resolve => {
      releaseSlowRead = resolve
    })

    const authority = new ManagerRendererSessions({
      profileId: 'default',
      ownerGeneration: 'gen-reload',
      ownerCurrent: () => true,
      authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
      channels: new Map([
        [
          'plugin-management',
          {
            prepare() {
              return { mode: 'read' as const, dispatch: async () => ({ ok: true }) }
            },
          },
        ],
        [
          'model-services',
          createManagerRendererModelServicesChannel({
            profileId: 'default',
            generation: 'gen-reload',
            isCurrent: () => true,
            // Deliberately ignore AbortSignal to simulate a slow non-abortable CLI/disk read.
            call: async () => {
              slowReadEntered()
              await slowReadGate
              return {
                status: 'ok',
                managerSafeWrite: MODEL_SERVICE_SAFE_WRITE_CONTRACT,
                revision: 'rev-1',
                services: [],
              }
            },
          }),
        ],
      ]),
    })

    const web = await startManagerWeb(
      {
        appId: 'codex',
        profileId: 'default',
        generation: 'gen-reload',
        isCurrent: async () => true,
        request: async op => await dispatchManagerRendererOperation(authority, op),
      },
      { rendererGateway: gateway },
    )
    const origin = new URL(web.url).origin
    try {
      const entry = new URL(web.url).hash.slice(1)
      const firstSess = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ token: entry, resume: true }),
      })
      const { token: firstToken, resumeId } = (await firstSess.json()) as { token: string; resumeId: string }
      const resumeCookie = firstSess.headers.get('set-cookie')!.split(';')[0]!

      expect(
        (await fetch(`${origin}/api/renderer/open`, {
          method: 'POST',
          headers: { origin, authorization: `Bearer ${firstToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })).status,
      ).toBe(200)

      // Fire an in-flight slow 10s read on the old tab right before warm reload!
      const inFlightRead = fetch(`${origin}/api/renderer/binding`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${firstToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: 'model-services',
          payload: JSON.stringify({
            version: 1,
            token: STANDALONE_MODEL_SERVICES_MARKER,
            requestId: 'slow-query',
            operation: 'read',
          }),
        }),
      }).catch(() => undefined)
      await slowReadStarted

      // Rapid Page.reload(): pagehide /api/renderer/close -> /api/session/resume -> /api/renderer/open
      const startMs = performance.now()
      const closeRes = await fetch(`${origin}/api/renderer/close`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${firstToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ preserveResume: true }),
      })
      expect(closeRes.status).toBe(200)

      const resumeRes = await fetch(`${origin}/api/session/resume/${resumeId}`, {
        method: 'POST',
        headers: { origin, cookie: resumeCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ attempt: secret() }),
      })
      expect(resumeRes.status).toBe(200)
      const { token: secondToken } = (await resumeRes.json()) as { token: string }

      const secondOpenRes = await fetch(`${origin}/api/renderer/open`, {
        method: 'POST',
        headers: { origin, authorization: `Bearer ${secondToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      const elapsedMs = performance.now() - startMs
      expect(secondOpenRes.status).toBe(200)
      // Must settle immediately without waiting on the uncompleted slowReadGate!
      expect(elapsedMs).toBeLessThan(500)

      releaseSlowRead()
      await inFlightRead
    } finally {
      releaseSlowRead()
      authority.dispose()
      await web.close()
    }
  })

  it('deduplicates pre-injected lazy stylesheet <link> elements in resourceRegistryInstallSource', async () => {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
      url: 'http://127.0.0.1:43123/',
      runScripts: 'outside-only',
    })
    try {
      for (const name of ['document', 'Element', 'HTMLLinkElement', 'MutationObserver', 'URL'] as const) {
        vi.stubGlobal(name, dom.window[name])
      }
      dom.window.eval(resourceRegistryInstallSource())
      const registry = (dom.window as unknown as {
        __cordisxPluginGenerationResourcesV1: {
          stage(input: { id: string; baseUrl: string; initialStyles: string[] }): { ready: Promise<void> }
          publish(id: string): boolean
          loadLazyStyles(moduleUrl: string, styles: string[]): Promise<unknown>
        }
      }).__cordisxPluginGenerationResourcesV1

      const baseUrl = `http://127.0.0.1:43123/api/renderer/graphs/${'c'.repeat(64)}/`
      const styleHref = `${baseUrl}assets/overview-page.css`
      registry.stage({ id: 'd'.repeat(64), baseUrl, initialStyles: [] })
      registry.publish('d'.repeat(64))

      // Simulate Vite's `__vitePreload` synchronously appending `<link rel="stylesheet">` right before `loadLazyStyles`!
      const preloadLink = dom.window.document.createElement('link')
      preloadLink.rel = 'stylesheet'
      preloadLink.href = styleHref
      dom.window.document.head.append(preloadLink)

      const lazyPromise = registry.loadLazyStyles(`${baseUrl}entry.js`, ['./assets/overview-page.css'])
      // Zero duplicate `<link>` elements created!
      expect(dom.window.document.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(1)
      preloadLink.dispatchEvent(new dom.window.Event('load'))
      await lazyPromise
      expect(dom.window.document.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(1)
    } finally {
      dom.window.close()
    }
  })

  it('mounts active-route plugin strictly before deferred background sibling plugins while keeping full sidebar projection', async () => {
    const convSource = 'file:///plugins/conversations.js'
    const modelServicesSource = 'file:///plugins/model-services.js'
    const channelSource = 'file:///plugins/channel.js'
    const convSourceKey = sourceLocator({ id: 'conversations', source: convSource })!
    const dom = new JSDOM('<html lang="en"><head></head><body></body></html>', {
      pretendToBeVisual: true,
      url: `http://127.0.0.1:43123/manager/app/conversations%3Aopen-web/web-chat?source=${convSourceKey}`,
    })
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', {
      configurable: true,
      value: () => ({ length: 1 }),
    })
    for (
      const name of [
        'window',
        'document',
        'history',
        'location',
        'navigator',
        'localStorage',
        'HTMLElement',
        'HTMLLinkElement',
        'Element',
        'Node',
        'Text',
        'Event',
        'CustomEvent',
        'KeyboardEvent',
        'MouseEvent',
        'MutationObserver',
      ] as const
    ) {
      vi.stubGlobal(name, dom.window[name])
    }
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window))
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window))
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window))

    let runtime: CordisXRuntimeHandle | undefined
    const events: string[] = []
    let releaseConversations!: () => void
    const convBarrier = new Promise<void>(resolve => {
      releaseConversations = resolve
    })

    try {
      const policies = exactDomPermissionPolicies('work', [
        {
          id: 'conversations',
          entry: '/plugins/conversations.js',
          pointIds: ['manager.settings.navigation-items', 'manager.content'],
        },
        {
          id: 'channel',
          entry: '/plugins/channel.js',
          pointIds: ['manager.settings.navigation-items', 'manager.content'],
        },
      ])

      runtime = await installCordisX(
        [
          {
            id: 'model-services',
            source: modelServicesSource,
            enabled: true,
            config: {},
            revision: 0,
            manifest: {
              $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
              schemaVersion: 17,
              id: 'model-services',
              services: [],
              capabilities: [],
              contributions: { activation: 'on-idle' },
            },
            loadModule: async () => {
              events.push('model-services:load')
              return { apply: () => events.push('model-services:apply') }
            },
          },
          {
            id: 'conversations',
            source: convSource,
            enabled: true,
            config: {},
            revision: 0,
            manifest: {
              $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
              schemaVersion: 17,
              id: 'conversations',
              services: [],
              capabilities: [
                {
                  name: 'ui.extension-points.render',
                  required: false,
                  scope: { extensionPoints: ['manager.settings.navigation-items', 'manager.content'] },
                },
              ],
              contributions: {
                activation: 'on-route',
                managerNavigation: [
                  {
                    id: 'open-web',
                    group: 'after-settings',
                    navigationGroup: 'collaboration',
                    order: 10,
                    route: { id: 'web-chat' },
                    title: 'Conversations',
                    pageTitle: 'Conversations',
                    icon: 'host:chat',
                    contentInset: 'none',
                  },
                ],
                routes: [{
                  id: 'web-chat',
                  path: '/web-chat',
                  page: 'web-chat',
                  outlet: 'manager.content',
                  title: 'Chat',
                }],
              },
            },
            loadModule: async () => {
              events.push('conversations:load')
              await convBarrier
              return { apply: () => events.push('conversations:apply') }
            },
          },
          {
            id: 'channel',
            source: channelSource,
            enabled: true,
            config: {},
            revision: 0,
            manifest: {
              $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
              schemaVersion: 17,
              id: 'channel',
              services: [],
              capabilities: [
                {
                  name: 'ui.extension-points.render',
                  required: false,
                  scope: { extensionPoints: ['manager.settings.navigation-items', 'manager.content'] },
                },
              ],
              contributions: {
                activation: 'on-route',
                managerNavigation: [
                  {
                    id: 'channels',
                    group: 'after-settings',
                    navigationGroup: 'collaboration',
                    order: 20,
                    route: { id: 'channel-home' },
                    title: 'Channels',
                    pageTitle: 'Channels',
                    icon: 'host:chat',
                  },
                ],
                routes: [{
                  id: 'channel-home',
                  path: '/channel',
                  page: 'channel-home',
                  outlet: 'manager.content',
                  title: 'Channels',
                }],
              },
            },
            loadModule: async () => {
              events.push('channel:load')
              return { apply: () => events.push('channel:apply') }
            },
          },
        ],
        {
          version: 'test',
          executionPlatform: 'posix',
          providers: [],
          profileId: 'work',
          generation: 'gen-priority',
          hostKind: 'standalone',
          managerPresentationMode: 'standalone',
          permissionPolicies: policies,
          pluginActivation: {
            $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
            schemaVersion: 1,
            recordKind: 'active',
            profileId: 'work',
            revision: 1,
            lastGoodRevision: 1,
            runtimeGeneration: 'gen-priority',
            plugins: [],
          },
        },
      )

      // Full sidebar navigation items are projected immediately!
      expect(runtime.snapshot().settingsNavigationItems?.map(i => i.id)).toEqual([
        'conversations:open-web',
        'channel:channels',
      ])

      // Wait 50ms while conversations is still loading: neither model-services nor channel may jump ahead!
      await vi.waitFor(() => expect(events).toEqual(['conversations:load']))
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(events).toEqual(['conversations:load'])

      // Release conversations -> mounts first, then model-services mounts after paint, while channel stays dormant!
      releaseConversations()
      await vi.waitFor(() => expect(events).toContain('model-services:apply'), { timeout: 2_000 })
      expect(events).toEqual([
        'conversations:load',
        'conversations:apply',
        'model-services:load',
        'model-services:apply',
      ])
    } finally {
      releaseConversations()
      await runtime?.dispose().catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 20))
      dom.window.close()
    }
  })
})
