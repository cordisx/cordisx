import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { startStandaloneDevReload } from '../packages/cli/src/independent-manager/standalone-dev-reload.js'
import { startPluginGenerationArtifactServer } from '../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { WebDevelopmentGeneration } from '../packages/cli/src/launcher/web-development-generation.js'

afterEach(() => vi.useRealTimers())

it('auto-rebuilds web development generations on source edits and recovers from transient syntax errors', async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-hmr-gen-'))
  const pluginDir = path.join(work, 'plugin')
  const graphRoot = path.join(work, 'graphs')
  await mkdir(graphRoot, { recursive: true })
  await cp(path.resolve('tests/fixtures/send-confetti-plugin'), pluginDir, { recursive: true })
  const entry = path.join(pluginDir, 'src/send-confetti.ts')
  const server = await startPluginGenerationArtifactServer()
  const published: string[] = []
  const errors: unknown[] = []
  const development = new WebDevelopmentGeneration({
    pluginId: 'send-confetti',
    profileId: 'test',
    ownerGeneration: 'owner-1',
    entry,
    graphRoot,
    server,
    isOwnerCurrent: () => true,
  })
  try {
    const initial = await development.prepare()
    development.publish(initial)
    const unsubscribe = development.subscribe(candidate => published.push(candidate.revision))
    development.startAutoRebuild({
      debounceMs: 40,
      onError: error => errors.push(error),
    })

    expect(development.currentRevision()).toBe(initial.revision)
    const originalSource = await readFile(entry, 'utf8')

    // 1. Valid edit -> triggers automatic rebuild & publishes new revision
    await writeFile(entry, `${originalSource}\nexport const __hmrMarker = 'v2'\n`)
    await vi.waitFor(() => {
      expect(published.length).toBe(1)
    }, { timeout: 10_000 })
    const second = development.currentCandidate()!
    expect(second.revision).toBe(published[0])
    expect(second.revision).not.toBe(initial.revision)
    expect(second.generation).not.toBe(initial.generation)

    // 2. Broken syntax -> fails build cleanly, retains second candidate
    await writeFile(entry, 'export const broken = {{{;\n')
    await vi.waitFor(() => {
      expect(errors.length).toBeGreaterThanOrEqual(1)
    }, { timeout: 10_000 })
    expect(development.currentRevision()).toBe(second.revision)
    expect(development.isCurrent(second)).toBe(true)

    // 3. Subsequent valid edit -> recovers automatically and publishes generation 3
    await writeFile(entry, `${originalSource}\nexport const __hmrMarker = 'v3'\n`)
    await vi.waitFor(() => {
      expect(published.length).toBe(2)
    }, { timeout: 10_000 })
    expect(development.currentRevision()).toBe(published[1])
    expect(published[1]).not.toBe(second.revision)
    unsubscribe()
  } finally {
    development.close()
    await server.close()
    await rm(work, { recursive: true, force: true })
  }
}, 30_000)

it('serves live revision and SSE events for local Web development while blocking public ingress', async () => {
  const owner = {
    appId: 'codex',
    profileId: 'fixture',
    generation: 'owner-1',
    isCurrent: async () => true,
    request: async () => ({ status: 'ok' }),
  }
  let current = '1'.repeat(64)
  const listeners = new Set<(rev: string) => void>()
  const development = {
    currentRevision: () => current,
    subscribe: (listener: (rev: string) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const web = await startManagerWeb(owner as never, { development })
  try {
    expect(await (await fetch(`${web.origin}/api/dev/revision`)).json()).toEqual({ revision: current })

    const chunks: string[] = []
    const controller = new AbortController()
    const streamResponse = await fetch(`${web.origin}/api/dev/events`, { signal: controller.signal })
    expect(streamResponse.status).toBe(200)
    expect(streamResponse.headers.get('content-type')).toContain('text/event-stream')
    const reader = streamResponse.body!.getReader()
    const decoder = new TextDecoder()

    const firstChunk = await reader.read()
    chunks.push(decoder.decode(firstChunk.value))
    expect(chunks.join('')).toContain(current)

    current = '2'.repeat(64)
    for (const listener of listeners) listener(current)
    const secondChunk = await reader.read()
    chunks.push(decoder.decode(secondChunk.value))
    expect(chunks.join('')).toContain(current)

    controller.abort()
    await reader.cancel().catch(() => undefined)
  } finally {
    await web.close()
  }

  // Public ingress must never expose /api/dev/events or /api/dev/revision.
  const publicOrigin = 'https://manager.example.test'
  const publicWeb = await startManagerWeb(owner as never, { publicOrigin, development })
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const outgoing = request(`${publicWeb.localOrigin}/api/dev/events`, {
        headers: { host: new URL(publicOrigin).host, origin: publicOrigin },
      }, response => {
        response.resume()
        response.once('end', () => resolve(response.statusCode))
      })
      outgoing.once('error', reject).end()
    })
    expect(status).toBe(404)
  } finally {
    await publicWeb.close()
  }
})

it('advertises bundleGeneration capability and allows #cxg-<32hex> bundle fragments only for bound clients', async () => {
  const handlers = new Map<string, (event: unknown) => void>()
  const sent: string[] = []
  const client = { id: 'synthetic', type: 'window', frameType: 'top-level', url: 'http://localhost/' }
  const self = {
    location: new URL('http://localhost/'),
    registration: { scope: 'http://localhost/' },
    clients: { get: async () => client, matchAll: async () => [client], claim: async () => {} },
    addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
  }
  const source = await readFile('packages/cli/assets/manager/manager-resource-worker.js', 'utf8')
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
    fetch: async (req: Request) => {
      sent.push(req.url)
      return new Response('export {}', { status: 200, headers: { 'content-length': '9' } })
    },
  })
  const postMessage = async (data: unknown) => {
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
  await postMessage({ version: 1, kind: 'bind', sequence: 1, token: 'a'.repeat(64) })
  expect(await postMessage({ version: 1, kind: 'check' })).toEqual({
    version: 1,
    ok: true,
    bundleGeneration: true,
    hostChunks: true,
    graphCaching: true,
  })
  const get = async (url: string, clientId = client.id) => {
    let result: Promise<Response> | undefined
    handlers.get('fetch')!({
      request: new Request('http://localhost' + url),
      clientId,
      respondWith: (promise: Promise<Response>) => {
        result = promise
      },
    })
    return await result!
  }
  expect((await get('/api/renderer/bundle.js#cxg-' + 'a'.repeat(32))).status).toBe(200)
  expect((await get('/api/renderer/bundle.js#anything')).status).toBe(403)
  expect((await get('/api/renderer/bundle.js?x=1#cxg-' + 'a'.repeat(32))).status).toBe(403)
  expect((await get('/api/renderer/graphs/' + 'b'.repeat(64) + '/main.js#cxg-' + 'a'.repeat(32))).status).toBe(403)
  expect((await get('/api/renderer/bundle.js#cxg-' + 'a'.repeat(32), 'other-client')).status).toBe(403)
  expect(sent).toHaveLength(1)
})

it('triggers instant reload via SSE revision events while deferring during active drafts', async () => {
  const dom = new JSDOM('<textarea></textarea>', { url: 'http://127.0.0.1:56804/' })
  const controller = new AbortController()
  const reload = vi.fn()
  const listeners = new Map<string, (event: { data: string }) => void>()
  class MockEventSource {
    close = vi.fn()
    constructor(readonly url: string) {}
    addEventListener(type: string, fn: (event: { data: string }) => void) {
      listeners.set(type, fn)
    }
  }
  Object.assign(dom.window, {
    EventSource: MockEventSource,
    fetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ revision: 'a'.repeat(64) }) })),
  })
  startStandaloneDevReload({
    window: dom.window as unknown as Window,
    signal: controller.signal,
    canReload: () => true,
    reload,
  })
  await vi.waitFor(() => {
    expect(listeners.has('revision')).toBe(true)
  })
  const draft = dom.window.document.querySelector('textarea')!
  draft.value = 'typing'
  listeners.get('revision')!({ data: JSON.stringify({ revision: 'b'.repeat(64) }) })
  await Promise.resolve()
  expect(reload).not.toHaveBeenCalled()

  draft.value = ''
  draft.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  await vi.waitFor(() => {
    expect(reload).toHaveBeenCalledOnce()
  })
  controller.abort()
  dom.window.close()
})

it('admits nested iframe resource-worker binding only on loopback Manager documents that attest nested framing', async () => {
  const source = await readFile('packages/cli/assets/manager/manager-resource-worker.js', 'utf8')
  const runNestedCase = async (options: {
    readonly origin: string
    readonly pathname: string
    readonly headers: Record<string, string>
  }) => {
    const handlers = new Map<string, (event: unknown) => void>()
    const client = { id: 'nested-1', type: 'window', frameType: 'nested', url: `${options.origin}${options.pathname}` }
    const self = {
      location: new URL(`${options.origin}/manager/manager-resource-worker.js`),
      registration: { scope: `${options.origin}/manager/` },
      clients: { get: async () => client, matchAll: async () => [client], claim: async () => {} },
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
      fetch: async (input: Request | string) => {
        if (typeof input === 'string') {
          return new Response(null, { status: 200, headers: options.headers })
        }
        return new Response('export {}', { status: 200, headers: { 'content-length': '9' } })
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
    const bound = await post({ version: 1, kind: 'bind', sequence: 1, token: 'a'.repeat(64) })
    const checked = await post({ version: 1, kind: 'check' })
    let fetchStatus: number | undefined
    if (bound) {
      let result: Promise<Response> | undefined
      handlers.get('fetch')!({
        request: new Request(`${options.origin}/api/renderer/bundle.js`),
        clientId: client.id,
        respondWith: (promise: Promise<Response>) => {
          result = promise
        },
      })
      fetchStatus = (await result!)?.status
    }
    return { bound, checked, fetchStatus }
  }

  // Loopback Manager document attesting nested framing succeeds (Codex Desktop / AGY modal iframe).
  const allowed = await runNestedCase({
    origin: 'http://127.0.0.1:57870',
    pathname: '/manager/model-services',
    headers: { 'x-cordisx-manager-document': '1', 'x-cordisx-manager-nested-allowed': '1' },
  })
  expect(allowed).toEqual({
    bound: { version: 1, ok: true },
    checked: { version: 1, ok: true, bundleGeneration: true, hostChunks: true, graphCaching: true },
    fetchStatus: 200,
  })

  // Loopback document without nested-allowed attestation (e.g. publicOrigin proxy) is rejected.
  const missingAttestation = await runNestedCase({
    origin: 'http://127.0.0.1:57870',
    pathname: '/manager/model-services',
    headers: { 'x-cordisx-manager-document': '1' },
  })
  expect(missingAttestation.bound).toBeUndefined()

  // Non-loopback origin rejects nested frames even if headers are present.
  const nonLoopback = await runNestedCase({
    origin: 'https://manager.example.test',
    pathname: '/manager/model-services',
    headers: { 'x-cordisx-manager-document': '1', 'x-cordisx-manager-nested-allowed': '1' },
  })
  expect(nonLoopback.bound).toBeUndefined()
})

it('activates a waiting worker on explicit upgrade only from an attested Manager document', async () => {
  const source = await readFile('packages/cli/assets/manager/manager-resource-worker.js', 'utf8')
  const runUpgrade = async (options: {
    readonly pathname: string
    readonly headers: Record<string, string>
    readonly message: unknown
  }) => {
    const handlers = new Map<string, (event: unknown) => void>()
    const skipWaiting = vi.fn(async () => {})
    const client = {
      id: 'upgrade-client',
      type: 'window',
      frameType: 'top-level',
      url: `http://127.0.0.1:57870${options.pathname}`,
    }
    const self = {
      location: new URL('http://127.0.0.1:57870/manager/manager-resource-worker.js'),
      registration: { scope: 'http://127.0.0.1:57870/manager/' },
      clients: { get: async () => client, matchAll: async () => [client], claim: async () => {} },
      skipWaiting,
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
      fetch: async () => new Response(null, { status: 200, headers: options.headers }),
    })
    let done!: Promise<void>
    handlers.get('message')!({
      source: client,
      ports: [],
      data: options.message,
      waitUntil: (promise: Promise<void>) => {
        done = promise
      },
    })
    await done
    return skipWaiting
  }

  const attested = await runUpgrade({
    pathname: '/manager/app/conversations%3Aopen-web/web-chat-session',
    headers: { 'x-cordisx-manager-document': '1' },
    message: { version: 1, kind: 'upgrade' },
  })
  expect(attested).toHaveBeenCalledOnce()

  const unattested = await runUpgrade({
    pathname: '/manager/app/conversations%3Aopen-web/web-chat-session',
    headers: {},
    message: { version: 1, kind: 'upgrade' },
  })
  expect(unattested).not.toHaveBeenCalled()

  const wrongPath = await runUpgrade({
    pathname: '/other-page',
    headers: { 'x-cordisx-manager-document': '1' },
    message: { version: 1, kind: 'upgrade' },
  })
  expect(wrongPath).not.toHaveBeenCalled()

  const extraField = await runUpgrade({
    pathname: '/manager/app/conversations%3Aopen-web/web-chat-session',
    headers: { 'x-cordisx-manager-document': '1' },
    message: { version: 1, kind: 'upgrade', unexpected: true },
  })
  expect(extraField).not.toHaveBeenCalled()
})
