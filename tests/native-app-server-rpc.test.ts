import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isElectronMcpRequestUnimplementedError,
  observeNativeAppServerRequests,
  primeNativeAppServerRpc,
  resetNativeAppServerRpcCacheForTests,
  waitForNativeAppServerRpc,
} from '../packages/cli/src/renderer/native-app-server-rpc.js'
import { NativeMcpRequestClient } from '../packages/cli/src/renderer/native-mcp-request-client.js'
import { NativeComposerRequestObserver } from '../packages/cli/src/renderer/native-composer-request-observer.js'

function createFakePage(scriptUrls: readonly string[]) {
  const previous = {
    codexWindowType: (globalThis as Record<string, unknown>).codexWindowType,
    location: (globalThis as Record<string, unknown>).location,
    document: (globalThis as Record<string, unknown>).document,
  }
  const scripts = scriptUrls.map(url => ({
    getAttribute: (name: string) => name === 'src' ? url : null,
  }))
  Object.defineProperty(globalThis, 'codexWindowType', {
    value: 'electron',
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'location', {
    value: { href: 'app://-/index.html', origin: 'app://-' },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'document', {
    value: {
      querySelectorAll: (selector: string) => selector === 'script[src]' ? scripts : [],
    },
    configurable: true,
    writable: true,
  })
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key]
      else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    }
  }
}

function createCapnWebStyleStub(impl: {
  request: (payload: Record<string, unknown>) => unknown
  respond?: (payload: Record<string, unknown>) => unknown
  abandon?: (hostId: string, requestId: string) => unknown
}) {
  // Cap'n Web RpcStub wraps a function target in a Proxy so typeof stub === 'function'.
  return new Proxy(function stub() {}, {
    get(_target, prop) {
      if (prop === 'request') return impl.request
      if (prop === 'respond') return impl.respond
      if (prop === 'abandon') return impl.abandon
      return undefined
    },
  })
}

describe('native appServer RPC transport compatibility (Codex Desktop 26.1209.22210+)', () => {
  let restorePage: (() => void) | undefined

  afterEach(() => {
    resetNativeAppServerRpcCacheForTests()
    restorePage?.()
    restorePage = undefined
    vi.useRealTimers()
  })

  it('detects the Electron message-from-view mcp-request removal error', () => {
    expect(isElectronMcpRequestUnimplementedError(
      new Error(
        'Error invoking remote method \'codex_desktop:message-from-view\': Error: "mcp-request" is not implemented in Electron.',
      ),
    )).toBe(true)
    expect(isElectronMcpRequestUnimplementedError(new Error('some other failure'))).toBe(false)
  })

  it('discovers appServices.appServer dynamically from Rspack runtime without hardcoded module IDs', async () => {
    restorePage = createFakePage([
      'app://-/assets/883398.12d9a6e686.js',
      'app://-/assets/348410.46509c92a8.js',
      'https://evil.example/assets/348410.46509c92a8.js',
    ])
    const request = vi.fn(async () => undefined)
    const appServer = createCapnWebStyleStub({ request })
    let currentServices: { appServer?: typeof appServer } | undefined
    const holder = {} as { appServices?: { appServer?: typeof appServer }; setAppServices?: (value: unknown) => void }
    Object.defineProperty(holder, 'appServices', {
      enumerable: true,
      get: () => currentServices,
    })
    Object.defineProperty(holder, 'setAppServices', {
      enumerable: true,
      value: (value: { appServer?: typeof appServer }) => {
        currentServices = value
      },
    })
    const loadedUrls: string[] = []
    const loader = async (url: string): Promise<Record<string, unknown>> => {
      loadedUrls.push(url)
      if (url.endsWith('348410.46509c92a8.js')) {
        const webpackRequire = Object.assign(() => ({}), {
          c: {
            unrelated: { exports: { foo: 1 } },
            dynamicModuleId: { exports: holder },
          },
        })
        return { __webpack_require__: webpackRequire }
      }
      return {}
    }

    // Before setAppServices runs, prime caches the holder and returns undefined cleanly.
    expect(await primeNativeAppServerRpc(loader)).toBeUndefined()
    expect(loadedUrls).toEqual([
      'app://-/assets/883398.12d9a6e686.js',
      'app://-/assets/348410.46509c92a8.js',
    ])

    // Once setAppServices populates appServices.appServer, waitForNativeAppServerRpc resolves it.
    setTimeout(() => {
      holder.setAppServices?.({ appServer })
    }, 10)
    const resolved = await waitForNativeAppServerRpc({ load: loader, intervalMs: 5, timeoutMs: 500 })
    expect(resolved).toBe(appServer)
  })

  it('dispatches NativeMcpRequestClient via appServer.request without calling sendMessageFromView', async () => {
    const sendMessageFromView = vi.fn(() => {
      throw new Error('Error: "mcp-request" is not implemented in Electron.')
    })
    const requests: Record<string, unknown>[] = []
    const appServer = createCapnWebStyleStub({
      request: payload => {
        requests.push(payload)
        const request = payload.request as { id: string }
        queueMicrotask(() => {
          client.receive({ id: request.id, result: { config: { model_provider: 'aiden', model: 'gpt-6.1-terra' } } })
        })
        return Promise.resolve(undefined)
      },
    })
    const client = new NativeMcpRequestClient(
      { sendMessageFromView },
      'local',
      { resolveAppServer: () => appServer },
    )
    try {
      const result = await client.request('config/read', { includeLayers: false, cwd: null })
      expect(result).toEqual({ config: { model_provider: 'aiden', model: 'gpt-6.1-terra' } })
      expect(sendMessageFromView).not.toHaveBeenCalled()
      expect(requests).toHaveLength(1)
      expect(requests[0]).toEqual({
        hostId: 'local',
        request: {
          id: expect.stringMatching(/^cordisx-native-model-provider:/u),
          method: 'config/read',
          params: { includeLayers: false, cwd: null },
        },
        coalesce: false,
      })
      expect('type' in requests[0]!).toBe(false)
    } finally {
      client.dispose()
    }
  })

  it('handles direct mcp-response returns from appServer.request and disposes Symbol.dispose handles', async () => {
    const disposeSymbol = (Symbol as { readonly dispose?: symbol }).dispose
    const disposed = vi.fn()
    const appServer = createCapnWebStyleStub({
      request: async payload => {
        const request = payload.request as { id: string }
        const envelope: Record<PropertyKey, unknown> = {
          type: 'mcp-response',
          hostId: 'local',
          message: { id: request.id, result: { thread: { id: 'thread-1', modelProvider: 'aiden' } } },
        }
        if (disposeSymbol !== undefined) envelope[disposeSymbol] = disposed
        return envelope
      },
    })
    const client = new NativeMcpRequestClient(
      { sendMessageFromView: vi.fn() },
      'local',
      { resolveAppServer: () => appServer },
    )
    try {
      const result = await client.request('thread/read', { threadId: 'thread-1', includeTurns: false })
      expect(result).toEqual({ thread: { id: 'thread-1', modelProvider: 'aiden' } })
      if (disposeSymbol !== undefined) expect(disposed).toHaveBeenCalledOnce()
    } finally {
      client.dispose()
    }
  })

  it('recovers automatically when sendMessageFromView throws unimplemented mcp-request during cold boot', async () => {
    const sendMessageFromView = vi.fn(async () => {
      throw new Error(
        'Error invoking remote method \'codex_desktop:message-from-view\': Error: "mcp-request" is not implemented in Electron.',
      )
    })
    const appServerRequest = vi.fn(async (payload: Record<string, unknown>) => {
      const request = payload.request as { id: string }
      queueMicrotask(() => {
        client.receive({ id: request.id, result: { config: { model_provider: 'aiden' } } })
      })
    })
    const appServer = createCapnWebStyleStub({ request: appServerRequest })
    const client = new NativeMcpRequestClient(
      { sendMessageFromView },
      'local',
      {
        resolveAppServer: () => undefined,
        waitForAppServer: async () => appServer,
      },
    )
    try {
      const result = await client.request('config/read', { includeLayers: false, cwd: null })
      expect(result).toEqual({ config: { model_provider: 'aiden' } })
      expect(sendMessageFromView).toHaveBeenCalledOnce()
      expect(appServerRequest).toHaveBeenCalledOnce()
    } finally {
      client.dispose()
    }
  })

  it('observes outgoing appServices.appServer.request calls in NativeComposerRequestObserver and restores proxy on dispose', async () => {
    restorePage = createFakePage(['app://-/assets/348410.46509c92a8.js'])
    const rawRequest = vi.fn(async () => undefined)
    const rawRespond = vi.fn(async () => undefined)
    const rawAppServer = createCapnWebStyleStub({ request: rawRequest, respond: rawRespond })
    const services: { appServer?: typeof rawAppServer } = { appServer: rawAppServer }
    const holder = {
      get appServices() {
        return services
      },
      setAppServices() {},
    }
    await primeNativeAppServerRpc(async () => ({
      __webpack_require__: Object.assign(() => ({}), {
        c: { GaA7: { exports: holder } },
      }),
    }))

    const target = new EventTarget() as unknown as Window
    const setBusy = vi.fn()
    const advanceTurn = vi.fn()
    const clearTurnStatusRetry = vi.fn()
    const scheduleTurnStatusRefresh = vi.fn()
    const publishPatch = vi.fn()
    const observer = new NativeComposerRequestObserver(target, 'local', {
      threadId: () => 'thread-1',
      navigationGeneration: () => 1,
      turnGeneration: () => 1,
      snapshot: () => ({
        available: true,
        busy: false,
        threadId: 'thread-1',
        modelProvider: 'aiden',
        model: 'gpt-6.1-terra',
      }),
      busy: () => false,
      setBusy,
      advanceTurn,
      clearTurnStatusRetry,
      scheduleTurnStatusRefresh,
      publishPatch,
      refreshSelection: async () => {},
      settingsUpdated: () => {},
      receiveOwnRequest: () => false,
      modelControl: () => undefined,
      confirmEffective: () => {},
      confirmModel: () => {},
    })

    // Proxy installed transparently; non-request methods keep working untouched.
    expect(services.appServer).not.toBe(rawAppServer)
    await services.appServer?.respond?.({ hostId: 'local', response: { id: 1, result: {} } })
    expect(rawRespond).toHaveBeenCalledOnce()

    // Native turn/start sent over appServices.appServer.request is observed immediately.
    await services.appServer?.request?.({
      hostId: 'local',
      request: { id: 'turn-req-1', method: 'turn/start', params: { threadId: 'thread-1', model: 'gpt-6.1-terra' } },
    })
    expect(rawRequest).toHaveBeenCalledOnce()
    expect(setBusy).toHaveBeenCalledWith(true)
    expect(publishPatch).toHaveBeenCalledWith({ threadId: 'thread-1', model: 'gpt-6.1-terra' })

    // Pre-dispatch CX-SEND-EXECUTION-STATE error recovers busy state cleanly.
    const messageEvent = new Event('message') as unknown as MessageEvent
    Object.defineProperty(messageEvent, 'source', { value: null })
    Object.defineProperty(messageEvent, 'data', {
      value: {
        type: 'mcp-response',
        hostId: 'local',
        message: {
          id: 'turn-req-1',
          error: { code: -32000, message: 'execution state', data: { code: 'CX-SEND-EXECUTION-STATE' } },
        },
      },
    })
    target.dispatchEvent(messageEvent)
    expect(setBusy).toHaveBeenLastCalledWith(false)
    expect(publishPatch).toHaveBeenLastCalledWith({ submissionError: 'CX-SEND-EXECUTION-STATE' })

    // Disposing the last observer restores the original raw appServer stub cleanly.
    observer.dispose()
    expect(services.appServer).toBe(rawAppServer)

    // Ensure standalone observeNativeAppServerRequests unsubscribes cleanly too.
    const observed = vi.fn()
    const unsub = observeNativeAppServerRequests(observed)
    await services.appServer?.request?.({
      hostId: 'local',
      request: { id: 'req-2', method: 'config/read', params: {} },
    })
    expect(observed).toHaveBeenCalledOnce()
    unsub()
    expect(services.appServer).toBe(rawAppServer)
  })
})
