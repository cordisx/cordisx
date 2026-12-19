import { once } from 'node:events'
import { createServer } from 'node:http'
import { type Context, createContext, runInContext } from 'node:vm'
import WebSocket, { WebSocketServer } from 'ws'
import { describe, expect, it, vi } from 'vitest'
import { watchAndInject } from '../packages/cli/src/launcher/cdp.js'
import type { CdpTarget } from '../packages/cli/src/launcher/cdp-session.js'
import { hostGenerationBootloaderSource } from '../packages/cli/src/launcher/host-generation-graph.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'

const GRAPH_ORIGIN =
  'http://127.0.0.1:47123/cordisx-host-generation/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const BOOTLOADER_SOURCE = hostGenerationBootloaderSource(GRAPH_ORIGIN)
const RUNTIME_SOURCE =
  'globalThis.__cordisxCompositionBoot = Promise.resolve(globalThis.__cordisxRuntime = { ready: true })'

type FailureMode =
  | 'handshake-500'
  | 'handshake-403'
  | 'entry-import-aborted'
  | 'entry-import-blocked'
  | 'helper-retired'
  | 'helper-import-aborted-retired'
  | 'helper-non-retired-failure'

async function transientFixture(options: {
  readonly mode: FailureMode
  readonly failCount?: number
  readonly deniedRestore?: boolean
}) {
  const calls: string[] = []
  const scopes = new Map<string, { socket: WebSocket; context: Context; scripts: Map<string, string> }>()
  let port = 0
  let workspaceAttempts = 0
  let helperVisible = options.mode === 'helper-retired'
    || options.mode === 'helper-import-aborted-retired'
    || options.mode === 'helper-non-retired-failure'
  let helperAttempts = 0

  const target = (id: string, document = 'index.html'): CdpTarget => ({
    id,
    title: 'ChatGPT',
    type: 'page',
    url: `app://-/${document}`,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/${id}`,
  })

  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/json/version') {
      response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/browser` }))
      return
    }
    response.end(JSON.stringify([
      target('workspace-0'),
      ...(helperVisible ? [target('detached-0', 'detached-window.html?initialRoute=%2Fdetached-window')] : []),
    ]))
  })

  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    const id = (request.url ?? '').slice(1)
    if (id === 'workspace-0' && (options.mode === 'handshake-500' || options.mode === 'handshake-403')) {
      workspaceAttempts += 1
      calls.push(`upgrade:${id}:${workspaceAttempts}`)
      if (workspaceAttempts <= (options.failCount ?? 1)) {
        const status = options.mode === 'handshake-403' ? 403 : 500
        socket.write(`HTTP/1.1 ${status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
        socket.destroy()
        return
      }
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      sockets.emit('connection', ws, request)
    })
  })

  const makeContext = () =>
    createContext({
      document: { readyState: 'complete' },
      location: { href: 'app://-/index.html' },
      URL,
      crypto,
      setTimeout,
      clearTimeout,
    })

  sockets.on('connection', (socket, request) => {
    const id = (request.url ?? '').slice(1)
    calls.push(`connect:${id}`)
    if (id === 'workspace-0' && options.mode !== 'handshake-500' && options.mode !== 'handshake-403') {
      workspaceAttempts += 1
    }
    if (id === 'detached-0') helperAttempts += 1
    scopes.set(id, { socket, context: makeContext(), scripts: new Map() })
    socket.on('message', async data => {
      const item = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> }
      const params = item.params ?? {}
      calls.push(`${id}:${item.method}${item.method === 'Browser.setPermission' ? `:${params.setting}` : ''}`)
      const scope = scopes.get(id)!
      let result: unknown = {}
      let error: unknown
      try {
        if (item.method === 'Target.getTargets') {
          result = {
            targetInfos: [
              { targetId: 'workspace-0', type: 'page' },
              ...(helperVisible ? [{ targetId: 'detached-0', type: 'page' }] : []),
            ],
          }
        }
        if (item.method === 'Browser.setPermission' && params.setting === 'prompt' && options.deniedRestore) {
          throw new Error('fixture permission restore denied')
        }
        if (item.method === 'Page.addScriptToEvaluateOnNewDocument') {
          const identifier = `script-${scope.scripts.size}`
          scope.scripts.set(identifier, String(params.source))
          result = { identifier }
        } else if (item.method === 'Page.removeScriptToEvaluateOnNewDocument') {
          scope.scripts.delete(String(params.identifier))
        } else if (item.method === 'Runtime.evaluate') {
          const expression = String(params.expression)
          if (
            id === 'detached-0' && options.mode === 'helper-retired' && expression.includes('production-boot-pending')
          ) {
            helperVisible = false
            socket.send(JSON.stringify({ method: 'Inspector.detached', params: { reason: 'target_closed' } }))
            socket.close()
            return
          }
          if (
            id === 'detached-0' && options.mode === 'helper-import-aborted-retired'
            && expression.includes('production-boot-pending')
          ) {
            // Reproduces Codex 26.1215.22330: dynamic ESM import rejects with TypeError right as
            // Chromium destroys the hidden secondary target without Inspector.detached.
            helperVisible = false
            socket.send(JSON.stringify({
              id: item.id,
              result: {
                result: {
                  value: {
                    ok: false,
                    error: 'TypeError: Failed to fetch dynamically imported module: http://127.0.0.1:47123/entry.js',
                  },
                },
              },
            }))
            scopes.get('browser')?.socket.send(JSON.stringify({
              method: 'Target.targetDestroyed',
              params: { targetId: 'detached-0' },
            }))
            socket.close()
            return
          }
          if (
            id === 'detached-0' && options.mode === 'helper-non-retired-failure'
            && expression.includes('production-boot-pending')
          ) {
            result = {
              result: {
                value: {
                  ok: false,
                  error: 'fixture secondary target boot failure',
                },
              },
            }
          } else if (
            id === 'workspace-0'
            && (options.mode === 'entry-import-aborted' || options.mode === 'entry-import-blocked')
            && expression.includes('cordisx:production-boot-pending')
            && workspaceAttempts <= (options.failCount ?? 1)
          ) {
            const canceled = options.mode === 'entry-import-aborted'
            socket.send(JSON.stringify({
              method: 'Network.requestWillBeSent',
              params: {
                requestId: `entry-${workspaceAttempts}`,
                request: { url: `${GRAPH_ORIGIN}/host-entry.js` },
              },
            }))
            socket.send(JSON.stringify({
              method: 'Network.loadingFailed',
              params: canceled
                ? { requestId: `entry-${workspaceAttempts}`, errorText: 'net::ERR_ABORTED', canceled: true }
                : {
                  requestId: `entry-${workspaceAttempts}`,
                  errorText: 'net::ERR_BLOCKED_BY_CLIENT',
                  blockedReason: 'other',
                  canceled: false,
                },
            }))
            result = {
              result: {
                value: {
                  ok: false,
                  error: 'CordisX Host entry import failed: Failed to fetch dynamically imported module',
                },
              },
            }
          } else {
            result = { result: { value: await runInContext(expression, scope.context) } }
          }
        }
      } catch (failure) {
        error = { code: -32000, message: failure instanceof Error ? failure.message : String(failure) }
      }
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: item.id, result, error }))
      if (item.method === 'Page.reload') {
        scope.context = makeContext()
        if (options.mode === 'entry-import-aborted' || options.mode === 'entry-import-blocked') {
          if (workspaceAttempts > (options.failCount ?? 1)) {
            for (const script of scope.scripts.values()) {
              const patched = script.replace(BOOTLOADER_SOURCE, RUNTIME_SOURCE)
              runInContext(patched, scope.context)
            }
          }
        } else {
          for (const script of scope.scripts.values()) runInContext(script, scope.context)
        }
      }
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  port = (server.address() as { port: number }).port

  const unsubscribe = vi.fn(() => calls.push('management-unsubscribe'))
  const management = {
    token: 'fixture-management',
    profileId: 'fixture',
    generation: 'fixture-generation',
    service: { subscribe: () => unsubscribe } as unknown as PluginManagementService,
  }

  const abort = new AbortController()
  const ready = vi.fn()
  const statuses: string[] = []
  let watching: Promise<{ error?: unknown }> | undefined

  return {
    calls,
    unsubscribe,
    ready,
    statuses,
    workspaceAttempts: () => workspaceAttempts,
    helperAttempts: () => helperAttempts,
    start: () =>
      watching = watchAndInject({
        port,
        source: options.mode === 'entry-import-aborted' || options.mode === 'entry-import-blocked'
          ? BOOTLOADER_SOURCE
          : RUNTIME_SOURCE,
        signal: abort.signal,
        launcherOwnedNativeTarget: true,
        ownedHostExited: () => false,
        hasLoopbackGraph: true,
        pluginArtifactOrigin: 'http://127.0.0.1:47123',
        pluginManagement: management,
        onReady: ready,
        onStatus: line => statuses.push(line),
      }).then(() => ({}), error => ({ error })),
    stop: async () => {
      abort.abort()
      await watching
      for (const socket of sockets.clients) socket.terminate()
      await new Promise<void>(resolve => sockets.close(() => server.close(() => resolve())))
    },
  }
}

describe('cold-start production renderer transient recovery', () => {
  it('recovers when initial workspace CDP handshake transiently returns HTTP 500', async () => {
    const app = await transientFixture({ mode: 'handshake-500', failCount: 2 })
    try {
      app.start()
      await vi.waitFor(() => expect(app.ready).toHaveBeenCalledOnce(), { timeout: 5_000 })
      expect(app.workspaceAttempts()).toBe(3)
      expect(app.statuses).toContain(
        'native workspace CDP handshake returned transient server error during startup; retrying',
      )
    } finally {
      await app.stop()
    }
  })

  it('bounds persistent CDP HTTP 500 handshakes instead of hanging', async () => {
    const app = await transientFixture({ mode: 'handshake-500', failCount: 10 })
    try {
      const result = await app.start()
      expect(result.error).toBeInstanceOf(AggregateError)
      expect(String(result.error)).toContain(
        'CordisX production renderer installation failed: Unexpected server response: 500',
      )
      expect(app.workspaceAttempts()).toBe(4)
      expect(app.ready).not.toHaveBeenCalled()
    } finally {
      await app.stop()
    }
  })

  it('fails immediately on non-5xx CDP handshake rejection without retrying', async () => {
    const app = await transientFixture({ mode: 'handshake-403', failCount: 10 })
    try {
      const result = await app.start()
      expect(result.error).toBeInstanceOf(AggregateError)
      expect(String(result.error)).toContain('Unexpected server response: 403')
      expect(app.workspaceAttempts()).toBe(1)
      expect(app.ready).not.toHaveBeenCalled()
    } finally {
      await app.stop()
    }
  })

  it('recovers after document-lifecycle net::ERR_ABORTED during entry import with full cleanup between attempts', async () => {
    const app = await transientFixture({ mode: 'entry-import-aborted', failCount: 1 })
    try {
      app.start()
      await vi.waitFor(() => expect(app.ready).toHaveBeenCalledOnce(), { timeout: 5_000 })
      expect(app.workspaceAttempts()).toBe(2)
      expect(app.unsubscribe).toHaveBeenCalledTimes(1)
      expect(app.calls.some(call => call.endsWith(':Browser.setPermission:prompt'))).toBe(true)
      expect(app.calls).toContain('workspace-0:Page.removeScriptToEvaluateOnNewDocument')
      expect(app.statuses).toContain('native workspace reloaded during production renderer bootstrap; retrying')
    } finally {
      await app.stop()
    }
  })

  it('bounds repeated net::ERR_ABORTED failures and keeps incomplete cleanup terminal', async () => {
    const persistent = await transientFixture({ mode: 'entry-import-aborted', failCount: 10 })
    try {
      const result = await persistent.start()
      expect(result.error).toBeInstanceOf(AggregateError)
      expect(String(result.error)).toContain(
        'CordisX Host entry import was canceled by the renderer document lifecycle (net::ERR_ABORTED)',
      )
      expect(persistent.workspaceAttempts()).toBe(4)
      expect(persistent.calls.filter(call => call.endsWith(':Browser.setPermission:prompt'))).toHaveLength(4)
      expect(persistent.ready).not.toHaveBeenCalled()
    } finally {
      await persistent.stop()
    }

    const brokenCleanup = await transientFixture({ mode: 'entry-import-aborted', failCount: 1, deniedRestore: true })
    try {
      const result = await brokenCleanup.start()
      expect(result.error).toBeInstanceOf(AggregateError)
      expect(String(result.error)).toContain('cleanup was incomplete')
      expect(brokenCleanup.workspaceAttempts()).toBe(1)
      expect(brokenCleanup.ready).not.toHaveBeenCalled()
    } finally {
      await brokenCleanup.stop()
    }
  })

  it('fails immediately on non-canceled browser policy block without retrying', async () => {
    const app = await transientFixture({ mode: 'entry-import-blocked', failCount: 10 })
    try {
      const result = await app.start()
      expect(result.error).toBeInstanceOf(AggregateError)
      expect(String(result.error)).toContain('was blocked by browser policy')
      expect(app.workspaceAttempts()).toBe(1)
      expect(app.ready).not.toHaveBeenCalled()
    } finally {
      await app.stop()
    }
  })

  it('keeps the healthy primary workspace running when a detached helper target retires during install', async () => {
    const app = await transientFixture({ mode: 'helper-retired' })
    try {
      let watcherError: unknown
      app.start().then(result => watcherError = result.error)
      await vi.waitFor(() => expect(app.ready).toHaveBeenCalledOnce(), { timeout: 5_000 })
      await vi.waitFor(
        () => expect(app.statuses).toContain('secondary native target retired during installation; continuing'),
        {
          timeout: 5_000,
        },
      )
      expect(watcherError).toBeUndefined()
      expect(app.helperAttempts()).toBe(1)
      expect(app.unsubscribe).toHaveBeenCalledTimes(1)
      // Primary workspace still holds the shared origin loopback lease.
      expect(app.calls.some(call => call.endsWith(':Browser.setPermission:prompt'))).toBe(false)
    } finally {
      await app.stop()
    }
  })

  it('keeps the healthy primary workspace alive when a secondary target rejects mid-import and silently destroys', async () => {
    const app = await transientFixture({ mode: 'helper-import-aborted-retired' })
    try {
      let watcherError: unknown
      app.start().then(result => watcherError = result.error)
      await vi.waitFor(() => expect(app.ready).toHaveBeenCalledOnce(), { timeout: 5_000 })
      await vi.waitFor(
        () => expect(app.statuses).toContain('secondary native target retired during installation; continuing'),
        { timeout: 5_000 },
      )
      expect(watcherError).toBeUndefined()
      expect(app.helperAttempts()).toBe(1)
      expect(app.unsubscribe).toHaveBeenCalledTimes(1)
      expect(app.calls.some(call => call.endsWith(':Browser.setPermission:prompt'))).toBe(false)
    } finally {
      await app.stop()
    }
  })

  it('skips a failing secondary target without killing the healthy primary workspace', async () => {
    const app = await transientFixture({ mode: 'helper-non-retired-failure' })
    try {
      let watcherError: unknown
      app.start().then(result => watcherError = result.error)
      await vi.waitFor(() => expect(app.ready).toHaveBeenCalledOnce(), { timeout: 5_000 })
      await vi.waitFor(
        () =>
          expect(app.statuses).toContain(
            'secondary native target detached-0 failed installation; skipping target while keeping primary workspace active',
          ),
        { timeout: 5_000 },
      )
      expect(watcherError).toBeUndefined()
      expect(app.helperAttempts()).toBe(1)
      expect(app.unsubscribe).toHaveBeenCalledTimes(1)
    } finally {
      await app.stop()
    }
  })
})
