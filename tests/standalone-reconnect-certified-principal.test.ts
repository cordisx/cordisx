import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCertifiedWebSigner } from '../packages/cli/src/cli/certified-web-signer.js'
import { startStandaloneManager } from '../packages/cli/src/independent-manager/standalone-client.js'
import {
  SessionStreamClient,
  type WebSocketLike,
} from '../packages/cli/src/independent-manager/session-stream-client.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V4 } from '../packages/cli/src/permission-contracts.js'
import {
  BrowserOwnerDocumentBridge,
  CordisXOwnerDocumentBroker,
  type OwnerDocumentPrincipalBinding,
} from '../packages/cli/src/renderer/owner-documents.js'
import { BrowserPlatformTasksBridge } from '../packages/cli/src/renderer/platform-tasks-binding.js'
import { MemoryPermissionPolicyStore, PermissionBroker } from '../packages/cli/src/renderer/platform.js'
import { normalizePluginManifest } from '../packages/cli/src/renderer/platform/platform-manifest.js'

const tokenA = 'a'.repeat(64)
const tokenB = 'b'.repeat(64)
const rendererA = '1'.repeat(64)
const rendererB = '2'.repeat(64)
const bundleDigestV1 = 'c'.repeat(64)
const docToken1 = 'e'.repeat(64)
const docToken2 = 'f'.repeat(64)
const alias1 = `https://renderer.cordisx.invalid/plugin/${'3'.repeat(64)}`
const alias2 = `https://renderer.cordisx.invalid/plugin/${'4'.repeat(64)}`
const moduleGeneration = 'conversations-gen-1'
const artifactIntegrity = `sha256:${'5'.repeat(64)}` as const
const certFingerprint = `sha256:${'6'.repeat(64)}` as const

afterEach(() => {
  vi.useRealTimers()
})

function createConversationsBroker(profileId: string, generation: string): PermissionBroker {
  const broker = new PermissionBroker(
    new MemoryPermissionPolicyStore(),
    { request: async () => 'deny' },
    () => new Date(),
    5_000,
    profileId,
    generation,
    undefined,
    undefined,
    {
      request: async () => undefined,
      requestV3: async () => undefined,
    },
  )
  broker.register(
    { id: 'conversations', source: alias1 },
    normalizePluginManifest({
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
      schemaVersion: 4,
      id: 'conversations',
      services: [],
      capabilities: [{ name: 'tasks.catalog.read', required: false, scope: {} }],
    }, 'conversations'),
    { pluginId: 'conversations', moduleGeneration },
    undefined,
    { version: '1.1.0', integrity: artifactIntegrity },
  )
  return broker
}

describe('standalone auto-reconnect certified trust and principal rebinding', () => {
  it('rebinds certified trust (post-admit, sequence reset, new key, alias remap) and owner principal tokens across same-build restart', async () => {
    vi.useFakeTimers()
    const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="app">live</div></body></html>', {
      url: 'http://127.0.0.1:19645/',
    })
    const win = dom.window as unknown as Window & Record<string, unknown>
    Object.defineProperty(win, 'isSecureContext', { value: true, configurable: true })
    Object.defineProperty(win, 'crypto', { value: globalThis.crypto, configurable: true })
    Object.defineProperty(win.navigator, 'serviceWorker', { value: undefined, configurable: true })

    const signer1 = createCertifiedWebSigner()
    const signer2 = createCertifiedWebSigner()
    let phase: 'v1' | 'down' | 'v2' = 'v1'
    let v1Sequence = 0
    let v2Sequence = 0
    let v2Admitted = false
    let certifiedCalledBeforeV2Admit = false
    let triggerPollDisconnect: (() => void) | undefined
    const seenDocTokensInV2: string[] = []
    const seenTaskTokensInV2: string[] = []
    const connectionStates: string[] = []
    const upgradeReload = vi.fn()
    const unavailable = vi.fn()

    const initialBindings: readonly OwnerDocumentPrincipalBinding[] = [{
      source: alias1,
      pluginId: 'conversations',
      moduleGeneration,
      token: docToken1,
    }]
    const reconnectBindings: readonly OwnerDocumentPrincipalBinding[] = [{
      source: alias2,
      pluginId: 'conversations',
      moduleGeneration,
      token: docToken2,
    }]

    const broker = createConversationsBroker('work', 'owner-1')
    let ownerDocumentBroker!: CordisXOwnerDocumentBroker
    let ownerDocumentBridge!: BrowserOwnerDocumentBridge
    let tasksBridge!: BrowserPlatformTasksBridge

    const makeOpenResponse = (
      rendererId: string,
      generation: string,
      publicKey: JsonWebKey,
      bindings: readonly OwnerDocumentPrincipalBinding[],
    ) =>
      new Response(
        JSON.stringify({
          status: 'ok',
          rendererId,
          generation,
          profileId: 'work',
          channels: ['plugin-management', 'platform-tasks', 'owner-document', 'certified-trust'],
          commands: true,
          bootstrap: {
            status: 'ok',
            bundleUrl: '/api/renderer/bundle.js',
            immutableBundleUrl: `/api/renderer/bundle/${bundleDigestV1}.js`,
            bootstrapConfig: {
              certifiedWebPublicKey: publicKey,
              metadata: { ownerDocumentBindings: bindings },
            },
            initialGraphs: [],
          },
        }),
        { status: 200 },
      )

    win.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization
      if (url === '/api/session') {
        if (phase === 'down') throw new TypeError('network down')
        return new Response(JSON.stringify({ token: phase === 'v1' ? tokenA : tokenB }), { status: 200 })
      }
      if (url === '/api/renderer/open') {
        if (phase === 'down') return new Response(JSON.stringify({ error: 'RENDERER_UNAVAILABLE' }), { status: 503 })
        if (phase === 'v1') return makeOpenResponse(rendererA, 'owner-1', signer1.publicKey, initialBindings)
        return makeOpenResponse(rendererB, 'owner-2', signer2.publicKey, reconnectBindings)
      }
      if (url === '/api/renderer/session') {
        if (phase === 'v1' && auth === `Bearer ${tokenA}`) {
          return new Response(JSON.stringify({ current: true, rendererId: rendererA, generation: 'owner-1' }))
        }
        if (phase === 'v2' && auth === `Bearer ${tokenB}`) {
          return new Response(JSON.stringify({ current: true, rendererId: rendererB, generation: 'owner-2' }))
        }
        return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
      }
      if (url === '/api/renderer/admit') {
        if (phase === 'v2' && auth === `Bearer ${tokenB}`) v2Admitted = true
        return new Response(JSON.stringify({ admitted: true }), { status: 200 })
      }
      if (url === '/api/renderer/poll') {
        if (phase === 'v1' && auth === `Bearer ${tokenA}`) {
          return await new Promise<Response>((resolve, reject) => {
            triggerPollDisconnect = () =>
              resolve(new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 }))
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true,
            })
          })
        }
        if (phase === 'v2' && auth === `Bearer ${tokenB}`) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
              once: true,
            })
          })
        }
        return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
      }
      if (url === '/api/renderer/binding') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { channel: string; payload: string }
        const inner = JSON.parse(body.payload) as { requestId: string; token?: string; operation?: string }
        if (body.channel === 'certified-trust') {
          const now = Date.now()
          if (phase === 'v1' && auth === `Bearer ${tokenA}`) {
            const envelope = signer1.sign({
              contract: 'cordisx.certified-web-snapshot/v1',
              rendererId: rendererA,
              profileId: 'work',
              ownerGeneration: 'owner-1',
              sequence: ++v1Sequence,
              issuedAt: now,
              expiresAt: now + 120_000,
              artifacts: [{
                alias: alias1,
                reference: {
                  kind: 'host-verified-certified-artifact',
                  pluginId: 'conversations',
                  version: '1.1.0',
                  integrity: artifactIntegrity,
                  fingerprint: certFingerprint,
                  revision: '2026-12-15T00:00:00Z',
                  expiresAt: new Date(now + 3_600_000).toISOString(),
                },
              }],
            })
            return new Response(JSON.stringify({ requestId: inner.requestId, ok: true, value: envelope }))
          }
          if (phase === 'v2' && auth === `Bearer ${tokenB}`) {
            if (!v2Admitted) {
              certifiedCalledBeforeV2Admit = true
              return new Response(JSON.stringify({ error: 'RENDERER_BINDING_UNAVAILABLE' }), { status: 503 })
            }
            const envelope = signer2.sign({
              contract: 'cordisx.certified-web-snapshot/v1',
              rendererId: rendererB,
              profileId: 'work',
              ownerGeneration: 'owner-2',
              sequence: ++v2Sequence,
              issuedAt: now,
              expiresAt: now + 120_000,
              artifacts: [{
                alias: alias2,
                reference: {
                  kind: 'host-verified-certified-artifact',
                  pluginId: 'conversations',
                  version: '1.1.0',
                  integrity: artifactIntegrity,
                  fingerprint: certFingerprint,
                  revision: '2026-12-15T00:00:00Z',
                  expiresAt: new Date(now + 3_600_000).toISOString(),
                },
              }],
            })
            return new Response(JSON.stringify({ requestId: inner.requestId, ok: true, value: envelope }))
          }
          return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
        }
        if (body.channel === 'owner-document') {
          const expectedToken = phase === 'v1' ? docToken1 : docToken2
          if (phase === 'v2' && typeof inner.token === 'string') seenDocTokensInV2.push(inner.token)
          if (inner.token !== expectedToken) {
            return new Response(
              JSON.stringify({ requestId: inner.requestId, ok: false, error: 'renderer-principal-unavailable' }),
            )
          }
          return new Response(JSON.stringify({
            requestId: inner.requestId,
            ok: true,
            value: { status: 'missing' },
          }))
        }
        if (body.channel === 'platform-tasks') {
          const expectedToken = phase === 'v1' ? docToken1 : docToken2
          if (phase === 'v2' && typeof inner.token === 'string') seenTaskTokensInV2.push(inner.token)
          if (inner.token !== expectedToken) {
            return new Response(
              JSON.stringify({ requestId: inner.requestId, ok: false, error: 'renderer-principal-unavailable' }),
            )
          }
          return new Response(JSON.stringify({
            requestId: inner.requestId,
            ok: true,
            value: {
              ok: true,
              value: {
                contract: 'cordisx.platform-session-page/v1',
                schemaVersion: 1,
                query: {},
                snapshotId: 'snap-1',
                sessions: [],
              },
            },
          }))
        }
      }
      if (url === '/api/renderer/close') return new Response(JSON.stringify({ closed: true }))
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 })
    })

    const savedDocReq = globalThis.__cordisxOwnerDocumentRequestV1
    const savedDocRecv = globalThis.__cordisxOwnerDocumentReceiveV1
    const savedTasksReq = globalThis.__cordisxPlatformTasksRequestV1
    const savedTasksRecv = globalThis.__cordisxPlatformTasksReceiveV1

    const manager = startStandaloneManager({
      window: win,
      autoReconnect: true,
      createResourceAuth: () => ({
        start: async () => true,
        isBound: async () => true,
        supportsHostChunks: () => true,
        supportsGraphCaching: () => true,
        recover: async () => true,
        rebind: async () => true,
        revokeLocal: async () => true,
      }),
      importBundle: async () => ({
        startStandaloneManagerComposition: async (
          _signal,
          _verify,
          _onUnknown,
          _registerPolicy,
          _signer,
          registerCertifiedAdopter,
        ) => {
          registerCertifiedAdopter?.({
            replace: snapshot => broker.replaceCertifiedWebSnapshot(snapshot),
            clear: () => broker.clearCertifiedWebSnapshot(),
            resetSession: () => broker.resetCertifiedWebSession(),
            bindRefresh: refresh => broker.bindCertifiedWebRefresh(refresh),
          })
          // Wire globalThis bridges to the JSDOM window bindings created by installIndependentHostBindings.
          globalThis.__cordisxOwnerDocumentRequestV1 = payload =>
            (win.__cordisxOwnerDocumentRequestV1 as (p: string) => void)(payload)
          globalThis.__cordisxPlatformTasksRequestV1 = payload =>
            (win.__cordisxPlatformTasksRequestV1 as (p: string) => void)(payload)
          ownerDocumentBridge = new BrowserOwnerDocumentBridge(1_000)
          tasksBridge = BrowserPlatformTasksBridge.connect()!
          win.__cordisxOwnerDocumentReceiveV1 = globalThis.__cordisxOwnerDocumentReceiveV1
          win.__cordisxPlatformTasksReceiveV1 = globalThis.__cordisxPlatformTasksReceiveV1
          ownerDocumentBroker = new CordisXOwnerDocumentBroker(ownerDocumentBridge, initialBindings, {
            tasks: tasksBridge,
          })
          const runtime = {
            activePluginGeneration: () => ({
              recordKind: 'active' as const,
              profileId: 'work',
              runtimeGeneration: 'owner-1',
              plugins: [],
            }),
            pluginRegistryEpoch: () => 0,
            configuredPluginGraphGenerations: () => [],
            rebindStandalonePrincipalBindings: (bindings: readonly OwnerDocumentPrincipalBinding[]) =>
              ownerDocumentBroker.rebindStandalonePrincipals(bindings),
            settleRegistryProjection: async () => {},
            adoptRecoveredActivation: async () => {},
            stagePluginMutation: async () => {},
            publishPluginMutation: async () => {},
            completePluginMutation: async () => {},
            finalizePluginMutation: async () => {},
            rollbackPluginMutation: async () => {},
            dispose: vi.fn(async () => {
              ownerDocumentBroker.dispose()
              broker.dispose()
            }),
          }
          win.__cordisxRuntime = runtime
          win.__cordisxPluginGenerationResourcesV1 = {
            stage: vi.fn(),
            publish: vi.fn(),
            retire: vi.fn(),
            dispose: vi.fn(),
          }
          return runtime as never
        },
      }),
      onConnectionStateChange: state => connectionStates.push(state),
      onUpgradeReloadRequired: upgradeReload,
      onUnavailable: unavailable,
    })

    try {
      expect(await manager.ready).toBe(true)

      // Advance v1 certified polling so v1Sequence >= 2 (strictly greater than v2's initial sequence 1).
      await vi.advanceTimersByTimeAsync(5_500)
      await vi.waitFor(() => expect(v1Sequence).toBeGreaterThanOrEqual(2))

      // Pre-reconnect authorization and bound document client work under v1.
      const beforeAuth = await broker.authorize({ id: 'conversations', source: alias1 }, 'tasks.catalog.read', {})
      expect(beforeAuth.ok).toBe(true)
      const docClient = ownerDocumentBroker.bind({
        identity: { id: 'conversations', source: alias1 },
        moduleGeneration,
        active: () => true,
      })
      expect(await docClient.load('chat-1')).toEqual({ status: 'missing' })

      // Simulate backend restart on same build with brand-new signer2, owner-2, rendererB, alias2, docToken2, sequence=1.
      phase = 'down'
      triggerPollDisconnect?.()
      await vi.advanceTimersByTimeAsync(10)
      expect(connectionStates).toEqual(['reconnecting'])

      phase = 'v2'
      manager.retryNow()
      await vi.waitFor(() => {
        expect(connectionStates).toEqual(['reconnecting', 'reconnected'])
      })
      expect(certifiedCalledBeforeV2Admit).toBe(false)
      expect(v2Admitted).toBe(true)
      expect(v2Sequence).toBeGreaterThanOrEqual(1)
      expect(upgradeReload).not.toHaveBeenCalled()
      expect(unavailable).not.toHaveBeenCalled()

      // Certified-trust authorization STILL succeeds (no permission-denied!) even though v2Sequence (1) < v1Sequence (3),
      // signer2 rotated keys, and server emitted alias2 while broker registered alias1.
      const afterAuth = await broker.authorize({ id: 'conversations', source: alias1 }, 'tasks.catalog.read', {})
      expect(afterAuth.ok).toBe(true)

      // Existing BoundOwnerDocuments client and tasks bridge transparently use docToken2 (never stale docToken1).
      expect(await docClient.load('chat-1')).toEqual({ status: 'missing' })
      expect(seenDocTokensInV2).toEqual([docToken2])

      const listResult = await ownerDocumentBroker.listTasks(
        { id: 'conversations', source: alias1 },
        moduleGeneration,
        'req-after-reconnect',
        {},
      )
      expect(listResult.ok).toBe(true)
      expect(seenTaskTokensInV2).toEqual([docToken2])
      docClient.dispose()
    } finally {
      await manager.close()
      dom.window.close()
      globalThis.__cordisxOwnerDocumentRequestV1 = savedDocReq
      globalThis.__cordisxOwnerDocumentReceiveV1 = savedDocRecv
      globalThis.__cordisxPlatformTasksRequestV1 = savedTasksReq
      globalThis.__cordisxPlatformTasksReceiveV1 = savedTasksRecv
    }
  })

  it('triggers clean upgrade reload when restarted server omits certifiedWebPublicKey for a certified session', async () => {
    vi.useFakeTimers()
    const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="app">live</div></body></html>', {
      url: 'http://127.0.0.1:19645/',
    })
    const win = dom.window as unknown as Window & Record<string, unknown>
    Object.defineProperty(win, 'isSecureContext', { value: true, configurable: true })
    Object.defineProperty(win, 'crypto', { value: globalThis.crypto, configurable: true })
    Object.defineProperty(win.navigator, 'serviceWorker', { value: undefined, configurable: true })

    const signer1 = createCertifiedWebSigner()
    let phase: 'v1' | 'v2' = 'v1'
    let triggerPollDisconnect: (() => void) | undefined
    const upgradeReload = vi.fn()
    const connectionStates: string[] = []

    win.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/session') return new Response(JSON.stringify({ token: phase === 'v1' ? tokenA : tokenB }))
      if (url === '/api/renderer/open') {
        return new Response(JSON.stringify({
          status: 'ok',
          rendererId: phase === 'v1' ? rendererA : rendererB,
          generation: phase === 'v1' ? 'owner-1' : 'owner-2',
          profileId: 'work',
          channels: ['plugin-management', 'certified-trust'],
          commands: true,
          bootstrap: {
            status: 'ok',
            bundleUrl: '/api/renderer/bundle.js',
            immutableBundleUrl: `/api/renderer/bundle/${bundleDigestV1}.js`,
            bootstrapConfig: { certifiedWebPublicKey: phase === 'v1' ? signer1.publicKey : null },
            initialGraphs: [],
          },
        }))
      }
      if (url === '/api/renderer/session') {
        return new Response(JSON.stringify({ current: true, rendererId: rendererA, generation: 'owner-1' }))
      }
      if (url === '/api/renderer/admit') return new Response(JSON.stringify({ admitted: true }))
      if (url === '/api/renderer/binding') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { payload: string }
        const inner = JSON.parse(body.payload) as { requestId: string }
        const now = Date.now()
        return new Response(JSON.stringify({
          requestId: inner.requestId,
          ok: true,
          value: signer1.sign({
            contract: 'cordisx.certified-web-snapshot/v1',
            rendererId: rendererA,
            profileId: 'work',
            ownerGeneration: 'owner-1',
            sequence: 1,
            issuedAt: now,
            expiresAt: now + 120_000,
            artifacts: [],
          }),
        }))
      }
      if (url === '/api/renderer/poll') {
        return await new Promise<Response>((resolve, reject) => {
          triggerPollDisconnect = () =>
            resolve(new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 }))
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        })
      }
      if (url === '/api/renderer/close') return new Response(JSON.stringify({ closed: true }))
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 })
    })

    const manager = startStandaloneManager({
      window: win,
      autoReconnect: true,
      createResourceAuth: () => ({
        start: async () => true,
        isBound: async () => true,
        supportsHostChunks: () => true,
        supportsGraphCaching: () => true,
        recover: async () => true,
        rebind: async () => true,
        revokeLocal: async () => true,
      }),
      importBundle: async () => ({
        startStandaloneManagerComposition: async (
          _signal,
          _verify,
          _onUnknown,
          _registerPolicy,
          _signer,
          registerCertifiedAdopter,
        ) => {
          registerCertifiedAdopter?.({ replace: vi.fn(), clear: vi.fn(), resetSession: vi.fn() })
          const runtime = {
            activePluginGeneration: () => ({
              recordKind: 'active' as const,
              profileId: 'work',
              runtimeGeneration: 'owner-1',
              plugins: [],
            }),
            pluginRegistryEpoch: () => 0,
            configuredPluginGraphGenerations: () => [],
            settleRegistryProjection: async () => {},
            adoptRecoveredActivation: async () => {},
            stagePluginMutation: async () => {},
            publishPluginMutation: async () => {},
            completePluginMutation: async () => {},
            finalizePluginMutation: async () => {},
            rollbackPluginMutation: async () => {},
            dispose: vi.fn(),
          }
          win.__cordisxRuntime = runtime
          win.__cordisxPluginGenerationResourcesV1 = {
            stage: vi.fn(),
            publish: vi.fn(),
            retire: vi.fn(),
            dispose: vi.fn(),
          }
          return runtime as never
        },
      }),
      onConnectionStateChange: state => connectionStates.push(state),
      onUpgradeReloadRequired: upgradeReload,
    })

    try {
      expect(await manager.ready).toBe(true)
      phase = 'v2'
      triggerPollDisconnect?.()
      await vi.advanceTimersByTimeAsync(1_500)
      expect(connectionStates).toEqual(['reconnecting', 'upgrading'])
      expect(upgradeReload).toHaveBeenCalledOnce()
    } finally {
      await manager.close()
      dom.window.close()
    }
  })

  it('refreshes stream subscription principal token dynamically on rebindSession', async () => {
    const sentFrames: Array<Record<string, unknown>> = []
    class FakeSocket implements WebSocketLike {
      readyState = 0
      private readonly listeners = new Map<string, Set<(event: unknown) => void>>()
      constructor(_url: string, _protocols?: string | string[]) {
        queueMicrotask(() => {
          this.readyState = 1
          this.emit('open', {})
        })
      }
      send(data: string): void {
        const frame = JSON.parse(data) as Record<string, unknown>
        sentFrames.push(frame)
        if (frame.type === 'subscribe') {
          queueMicrotask(() => {
            this.emit('message', {
              data: JSON.stringify({ type: 'subscribed', subscriptionId: frame.subscriptionId, seq: 1 }),
            })
          })
        }
      }
      close(code?: number, reason?: string): void {
        this.readyState = 3
        this.emit('close', { code: code ?? 1000, reason: reason ?? '' })
      }
      addEventListener(type: string, listener: (event: unknown) => void): void {
        let set = this.listeners.get(type)
        if (!set) {
          set = new Set()
          this.listeners.set(type, set)
        }
        set.add(listener)
      }
      removeEventListener(type: string, listener: (event: unknown) => void): void {
        this.listeners.get(type)?.delete(listener)
      }
      private emit(type: string, event: unknown): void {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
      }
    }

    const streamClient = new SessionStreamClient({
      url: 'ws://127.0.0.1:19645/api/renderer/stream',
      sessionToken: tokenA,
      WebSocketImpl: FakeSocket,
      preserveOnSessionLost: true,
    })
    const ownerBroker = new CordisXOwnerDocumentBroker(
      undefined,
      [{ source: alias1, pluginId: 'conversations', moduleGeneration, token: docToken1 }],
      {
        taskStream: {
          subscribe: input => streamClient.subscribe(input),
          dispose: () => streamClient.dispose(),
        } as never,
      },
    )

    try {
      const sub = await ownerBroker.subscribeTaskStream(
        { id: 'conversations', source: alias1 },
        moduleGeneration,
        'auth-req-1',
        { kind: 'status' },
        () => {},
        async () => 'auth-req-2',
      )
      expect(sub.ok).toBe(true)
      expect(sentFrames.at(-1)?.auth).toEqual({ token: docToken1, authorizationRequestId: 'auth-req-1' })

      // Rebind principal tokens and session token -> stream must re-subscribe with docToken2!
      const remap = ownerBroker.rebindStandalonePrincipals([{
        source: alias2,
        pluginId: 'conversations',
        moduleGeneration,
        token: docToken2,
      }])
      expect(remap?.get(alias2)).toBe(alias1)
      streamClient.rebindSession(tokenB)
      await new Promise(resolve => setTimeout(resolve, 20))
      const resubFrames = sentFrames.filter(frame => frame.type === 'subscribe')
      expect(resubFrames.at(-1)?.auth).toEqual({ token: docToken2, authorizationRequestId: 'auth-req-2' })
    } finally {
      ownerBroker.dispose()
      streamClient.dispose()
    }
  })
})
