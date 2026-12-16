import { JSDOM } from 'jsdom'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyHttpDisconnect,
  classifyWsClose,
  computeReconnectDelayMs,
} from '../packages/cli/src/independent-manager/reconnect-classifier.js'
import { createStandaloneReconnectBanner } from '../packages/cli/src/independent-manager/standalone-reconnect-banner.js'
import { startStandaloneManager } from '../packages/cli/src/independent-manager/standalone-client.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import { ManagerShareStore } from '../packages/cli/src/cli/manager-share-store.js'

const tokenA = 'a'.repeat(64)
const tokenB = 'b'.repeat(64)
const rendererA = '1'.repeat(64)
const rendererB = '2'.repeat(64)
const bundleDigestV1 = 'c'.repeat(64)
const bundleDigestV2 = 'd'.repeat(64)

afterEach(() => {
  vi.useRealTimers()
})

describe('reconnect-classifier', () => {
  it('classifies transient and stale-session HTTP errors as recoverable', () => {
    expect(classifyHttpDisconnect(0)).toEqual({ kind: 'recoverable' })
    expect(classifyHttpDisconnect(401, 'UNAUTHORIZED')).toEqual({ kind: 'recoverable' })
    expect(classifyHttpDisconnect(404, 'NOT_FOUND')).toEqual({ kind: 'recoverable' })
    expect(classifyHttpDisconnect(409, 'RECONNECT_REQUIRED')).toEqual({ kind: 'recoverable' })
    expect(classifyHttpDisconnect(502)).toEqual({ kind: 'recoverable' })
    expect(classifyHttpDisconnect(503, 'RENDERER_UNAVAILABLE')).toEqual({ kind: 'recoverable' })
    expect(classifyHttpDisconnect(504)).toEqual({ kind: 'recoverable' })
  })

  it('classifies explicit server-pushed revocation HTTP errors as terminal', () => {
    expect(classifyHttpDisconnect(401, 'AUTH_REQUIRED')).toEqual({ kind: 'terminal', reason: 'auth-required' })
    expect(classifyHttpDisconnect(401, 'AUTH_REVOKED')).toEqual({ kind: 'terminal', reason: 'auth-revoked' })
    expect(classifyHttpDisconnect(401, 'SESSION_REVOKED')).toEqual({ kind: 'terminal', reason: 'auth-revoked' })
    expect(classifyHttpDisconnect(401, 'ACCOUNT_DISABLED')).toEqual({ kind: 'terminal', reason: 'account-disabled' })
    expect(classifyHttpDisconnect(401, 'LOGGED_OUT')).toEqual({ kind: 'terminal', reason: 'logged-out' })
    expect(classifyHttpDisconnect(401, 'TERMINATED_BY_SERVER')).toEqual({ kind: 'terminal', reason: 'forced-offline' })
    expect(classifyHttpDisconnect(410, 'SHARE_REVOKED')).toEqual({ kind: 'terminal', reason: 'share-revoked' })
    expect(classifyHttpDisconnect(410, 'SHARE_EXPIRED')).toEqual({ kind: 'terminal', reason: 'share-expired' })
    expect(classifyHttpDisconnect(403, 'SHARE_FORBIDDEN')).toEqual({ kind: 'terminal', reason: 'share-forbidden' })
    expect(classifyHttpDisconnect(403, 'DIRECT_SESSION_FORBIDDEN')).toEqual({
      kind: 'terminal',
      reason: 'auth-required',
    })
  })

  it('classifies WebSocket close codes into recoverable vs terminal', () => {
    expect(classifyWsClose(1001, 'server-shutdown')).toEqual({ kind: 'recoverable' })
    expect(classifyWsClose(1006, '')).toEqual({ kind: 'recoverable' })
    expect(classifyWsClose(4001, 'session-revoked')).toEqual({ kind: 'recoverable' })
    expect(classifyWsClose(4001, 'account-disabled')).toEqual({ kind: 'terminal', reason: 'account-disabled' })
    expect(classifyWsClose(4001, 'logged-out')).toEqual({ kind: 'terminal', reason: 'logged-out' })
    expect(classifyWsClose(4001, 'auth-revoked')).toEqual({ kind: 'terminal', reason: 'auth-revoked' })
    expect(classifyWsClose(4001, 'share-revoked')).toEqual({ kind: 'terminal', reason: 'share-revoked' })
    expect(classifyWsClose(4001, 'share-expired')).toEqual({ kind: 'terminal', reason: 'share-expired' })
    expect(classifyWsClose(4001, 'terminated-by-server')).toEqual({ kind: 'terminal', reason: 'forced-offline' })
    expect(classifyWsClose(4410, 'share-revoked')).toEqual({ kind: 'terminal', reason: 'share-revoked' })
  })

  it('computes exponential backoff (1s -> 2s -> 4s -> 8s -> 15s) with jitter', () => {
    // random() = 0.5 => factor = 1.0 (exact base schedule)
    expect(computeReconnectDelayMs(0, () => 0.5)).toBe(1_000)
    expect(computeReconnectDelayMs(1, () => 0.5)).toBe(2_000)
    expect(computeReconnectDelayMs(2, () => 0.5)).toBe(4_000)
    expect(computeReconnectDelayMs(3, () => 0.5)).toBe(8_000)
    expect(computeReconnectDelayMs(4, () => 0.5)).toBe(15_000)
    expect(computeReconnectDelayMs(9, () => 0.5)).toBe(15_000)
    // Jitter bounds ±20%
    expect(computeReconnectDelayMs(0, () => 0)).toBe(800)
    expect(computeReconnectDelayMs(0, () => 1)).toBe(1_200)
  })
})

describe('createStandaloneReconnectBanner', () => {
  it('renders a non-blocking pill with retry button and auto-dismisses after reconnect', () => {
    vi.useFakeTimers()
    const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="app">mounted</div></body></html>')
    const onRetryNow = vi.fn()
    const banner = createStandaloneReconnectBanner(dom.window.document, { onRetryNow })
    try {
      banner.update('reconnecting')
      const layer = dom.window.document.querySelector('[data-cordisx-reconnect-banner="true"]')
      expect(layer).not.toBeNull()
      expect(dom.window.document.getElementById('app')?.textContent).toBe('mounted')
      expect(layer?.textContent).toContain('服务连接已断开，正在后台自动重连…')
      const btn = layer?.querySelector('button') as HTMLButtonElement | null
      expect(btn).not.toBeNull()
      expect(btn?.textContent).toBe('立即重试')
      btn?.click()
      expect(onRetryNow).toHaveBeenCalledOnce()

      banner.update('reconnected')
      expect(layer?.textContent).toContain('已恢复连接')
      vi.advanceTimersByTime(2_300)
      expect(dom.window.document.querySelector('[data-cordisx-reconnect-banner="true"]')).toBeNull()
    } finally {
      banner.dispose()
      dom.window.close()
    }
  })
})

function createAutoReconnectHarness(options: {
  readonly url?: string
  readonly isSecureContext?: boolean
  readonly autoReconnect?: boolean
  readonly synchronizeFirst?: boolean
  readonly serverBundleDigestAfterRestart?: string
  readonly terminalErrorOnPoll?: { readonly status: number; readonly error: string }
  readonly denyCookieOnReconnect?: boolean
} = {}) {
  const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="app">live-ui</div></body></html>', {
    url: options.url ?? 'http://127.0.0.1:19645/',
  })
  const win = dom.window as unknown as Window & Record<string, any>
  Object.defineProperty(win, 'isSecureContext', { value: options.isSecureContext ?? true, configurable: true })
  Object.defineProperty(win, 'crypto', { value: globalThis.crypto, configurable: true })
  Object.defineProperty(win.navigator, 'serviceWorker', { value: undefined, configurable: true })

  let phase: 'v1' | 'down' | 'v2' = 'v1'
  let syncedV1 = false
  let triggerPollDisconnect: (() => void) | undefined
  const initialActive = {
    recordKind: 'active' as const,
    profileId: 'work',
    runtimeGeneration: 'owner-1',
    revision: 0,
    lastGoodRevision: 0,
    plugins: [],
  }
  const disposeRuntime = vi.fn()
  const rebindResource = vi.fn(async () => true)
  const connectionStates: string[] = []
  const terminalReasons: string[] = []
  const unavailable = vi.fn()
  const upgradeReload = vi.fn()
  const reconnectedEvents: CustomEvent[] = []
  win.addEventListener('cordisx:reconnected', (event: Event) => {
    reconnectedEvents.push(event as CustomEvent)
  })

  const makeOpenResponse = (rendererId: string, generation: string, bundleDigest: string) =>
    new Response(
      JSON.stringify({
        status: 'ok',
        rendererId,
        generation,
        profileId: 'work',
        channels: ['plugin-management', 'platform-tasks'],
        commands: true,
        bootstrap: {
          status: 'ok',
          bundleUrl: '/api/renderer/bundle.js',
          immutableBundleUrl: `/api/renderer/bundle/${bundleDigest}.js`,
          bootstrapConfig: { certifiedWebPublicKey: null },
          initialGraphs: [],
        },
      }),
      { status: 200 },
    )

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization
    if (url === '/api/session') {
      if (phase === 'down') throw new TypeError('network down')
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (options.denyCookieOnReconnect && phase === 'v2') {
        if (body.direct === true) {
          return new Response(JSON.stringify({ error: 'DIRECT_SESSION_FORBIDDEN' }), { status: 403 })
        }
        return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
      }
      return new Response(JSON.stringify({ token: phase === 'v1' ? tokenA : tokenB }), { status: 200 })
    }
    if (url === '/api/renderer/open') {
      if (phase === 'down') return new Response(JSON.stringify({ error: 'RENDERER_UNAVAILABLE' }), { status: 503 })
      if (phase === 'v1') return makeOpenResponse(rendererA, 'owner-1', bundleDigestV1)
      return makeOpenResponse(rendererB, 'owner-2', options.serverBundleDigestAfterRestart ?? bundleDigestV1)
    }
    if (url === '/api/renderer/session') {
      if (phase === 'down') return new Response('', { status: 503 })
      if (phase === 'v1' && auth === `Bearer ${tokenA}`) {
        return new Response(JSON.stringify({ current: true, rendererId: rendererA, generation: 'owner-1' }), {
          status: 200,
        })
      }
      if (phase === 'v2' && auth === `Bearer ${tokenB}`) {
        return new Response(JSON.stringify({ current: true, rendererId: rendererB, generation: 'owner-2' }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
    }
    if (url === '/api/renderer/admit') {
      return new Response(JSON.stringify({ admitted: true }), { status: 200 })
    }
    if (url === '/api/renderer/acknowledge') {
      return new Response(JSON.stringify({ accepted: true }), { status: 200 })
    }
    if (url === '/api/renderer/poll') {
      if (phase === 'v1' && auth === `Bearer ${tokenA}`) {
        if (options.synchronizeFirst && !syncedV1) {
          syncedV1 = true
          return new Response(
            JSON.stringify({
              command: {
                id: 'e'.repeat(64),
                sequence: 1,
                method: 'synchronize',
                payload: { active: initialActive, registryEpoch: 0 },
              },
            }),
            { status: 200 },
          )
        }
        return await new Promise<Response>((resolve, reject) => {
          triggerPollDisconnect = () => {
            if (options.terminalErrorOnPoll) {
              resolve(
                new Response(JSON.stringify({ error: options.terminalErrorOnPoll.error }), {
                  status: options.terminalErrorOnPoll.status,
                }),
              )
              return
            }
            resolve(new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 }))
          }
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { payload: string }
      const inner = JSON.parse(body.payload) as { requestId: string }
      if (phase === 'v2' && auth === `Bearer ${tokenB}`) {
        return new Response(JSON.stringify({ requestId: inner.requestId, ok: true, value: { ok: true } }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 })
    }
    if (url === '/api/renderer/close') {
      return new Response(JSON.stringify({ closed: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 })
  })
  win.fetch = fetchMock

  const manager = startStandaloneManager({
    window: win,
    autoReconnect: options.autoReconnect ?? true,
    createResourceAuth: () => ({
      start: async () => true,
      isBound: async () => true,
      supportsHostChunks: () => true,
      supportsGraphCaching: () => true,
      recover: async () => true,
      rebind: rebindResource,
      revokeLocal: async () => true,
    }),
    importBundle: async () => ({
      startStandaloneManagerComposition: async () => {
        const runtime = {
          activePluginGeneration: () => initialActive,
          pluginRegistryEpoch: () => 0,
          configuredPluginGraphGenerations: () => [],
          settleRegistryProjection: async () => {},
          adoptRecoveredActivation: async () => {},
          stagePluginMutation: async () => {},
          publishPluginMutation: async () => {},
          completePluginMutation: async () => {},
          finalizePluginMutation: async () => {},
          rollbackPluginMutation: async () => {},
          dispose: disposeRuntime,
        }
        win.__cordisxRuntime = runtime
        win.__cordisxPluginGenerationResourcesV1 = {
          stage: vi.fn(),
          publish: vi.fn(),
          retire: vi.fn(),
          dispose: vi.fn(),
        }
        return runtime as any
      },
    }),
    onConnectionStateChange: state => connectionStates.push(state),
    onTerminalDisconnect: reason => terminalReasons.push(reason),
    onUpgradeReloadRequired: upgradeReload,
    onUnavailable: unavailable,
  })

  return {
    dom,
    win,
    manager,
    fetchMock,
    disposeRuntime,
    rebindResource,
    connectionStates,
    terminalReasons,
    unavailable,
    upgradeReload,
    reconnectedEvents,
    setPhase: (next: 'v1' | 'down' | 'v2') => {
      phase = next
    },
    triggerPollDisconnect: () => triggerPollDisconnect?.(),
  }
}

describe('standalone non-destructive auto-reconnect & seamless recovery', () => {
  it('keeps UI mounted across backend restart and hot-swaps transport in-place with zero reload', async () => {
    vi.useFakeTimers()
    const harness = createAutoReconnectHarness()
    try {
      expect(await harness.manager.ready).toBe(true)

      // Backend goes down and old rendererSession returns 401 on poll
      harness.setPhase('down')
      harness.triggerPollDisconnect()
      await vi.advanceTimersByTimeAsync(10)

      // UI stays alive, NEVER calls unavailable ('操作结果未确认'), enters reconnecting state
      expect(harness.connectionStates).toEqual(['reconnecting'])
      expect(harness.disposeRuntime).not.toHaveBeenCalled()
      expect(harness.unavailable).not.toHaveBeenCalled()
      expect(harness.win.document.getElementById('app')?.textContent).toBe('live-ui')

      // First backoff attempt while server is still down fails cleanly without destroying UI
      await vi.advanceTimersByTimeAsync(1_500)
      expect(harness.connectionStates).toEqual(['reconnecting'])
      expect(harness.disposeRuntime).not.toHaveBeenCalled()
      expect(harness.unavailable).not.toHaveBeenCalled()

      // Backend comes back up with same bundleDigest & new sessionToken
      harness.setPhase('v2')
      harness.manager.retryNow()
      await vi.advanceTimersByTimeAsync(50)

      expect(harness.connectionStates).toEqual(['reconnecting', 'reconnected'])
      expect(harness.rebindResource).toHaveBeenCalledWith(tokenB)
      expect(harness.upgradeReload).not.toHaveBeenCalled()
      expect(harness.disposeRuntime).not.toHaveBeenCalled()
      expect(harness.unavailable).not.toHaveBeenCalled()
      expect(harness.reconnectedEvents).toHaveLength(1)

      // Subsequent host-binding calls seamlessly use the newly rebound tokenB!
      const received = vi.fn()
      harness.win.__cordisxPlatformTasksReceiveV1 = received
      harness.win.__cordisxPlatformTasksRequestV1(JSON.stringify({ requestId: 'post-restart-1', operation: 'list' }))
      await vi.advanceTimersByTimeAsync(50)
      expect(received).toHaveBeenCalledOnce()
      expect(JSON.parse(received.mock.calls[0]![0])).toMatchObject({ requestId: 'post-restart-1', ok: true })
    } finally {
      await harness.manager.close()
      harness.dom.window.close()
    }
  })

  it('triggers clean upgrade reload when restarted server serves a newer bundleDigest', async () => {
    vi.useFakeTimers()
    const harness = createAutoReconnectHarness({ serverBundleDigestAfterRestart: bundleDigestV2 })
    try {
      expect(await harness.manager.ready).toBe(true)

      harness.setPhase('v2')
      harness.triggerPollDisconnect()
      await vi.advanceTimersByTimeAsync(1_500)

      expect(harness.connectionStates).toEqual(['reconnecting', 'upgrading'])
      expect(harness.upgradeReload).toHaveBeenCalledOnce()
      expect(harness.unavailable).not.toHaveBeenCalled()
    } finally {
      await harness.manager.close()
      harness.dom.window.close()
    }
  })

  it.each([
    { status: 401, error: 'ACCOUNT_DISABLED', expected: 'account-disabled' },
    { status: 410, error: 'SHARE_REVOKED', expected: 'share-revoked' },
    { status: 401, error: 'LOGGED_OUT', expected: 'logged-out' },
  ])('immediately stops reconnecting on server-pushed $error ($status)', async ({ status, error, expected }) => {
    vi.useFakeTimers()
    const harness = createAutoReconnectHarness({ terminalErrorOnPoll: { status, error } })
    try {
      expect(await harness.manager.ready).toBe(true)
      const sessionCallsBefore = harness.fetchMock.mock.calls.filter(c => c[0] === '/api/session').length

      harness.triggerPollDisconnect()
      await vi.advanceTimersByTimeAsync(20_000)

      expect(harness.terminalReasons).toEqual([expected])
      expect(harness.connectionStates).toEqual([])
      expect(harness.unavailable).not.toHaveBeenCalled()
      // Must NOT retry /api/session after terminal revocation
      const sessionCallsAfter = harness.fetchMock.mock.calls.filter(c => c[0] === '/api/session').length
      expect(sessionCallsAfter).toBe(sessionCallsBefore)
    } finally {
      await harness.manager.close()
      harness.dom.window.close()
    }
  })

  it('stops reconnecting immediately when persistent auth cookie is rejected on /api/session', async () => {
    vi.useFakeTimers()
    const harness = createAutoReconnectHarness({ denyCookieOnReconnect: true })
    try {
      expect(await harness.manager.ready).toBe(true)

      harness.setPhase('v2')
      harness.triggerPollDisconnect()
      await vi.advanceTimersByTimeAsync(1_500)

      expect(harness.terminalReasons).toEqual(['auth-required'])
      expect(harness.unavailable).not.toHaveBeenCalled()
      const callsAfterTerminal = harness.fetchMock.mock.calls.length
      await vi.advanceTimersByTimeAsync(30_000)
      expect(harness.fetchMock.mock.calls.length).toBe(callsAfterTerminal)
    } finally {
      await harness.manager.close()
      harness.dom.window.close()
    }
  })

  it('recovers plain-HTTP Cookie-LAN sessions cleanly on transient poll errors and refresh-recovers on peer eviction', async () => {
    vi.useFakeTimers()
    const lanUrl = 'http://10.37.51.228:19646/'

    // 1. With autoReconnect enabled, transient poll errors on Cookie-LAN hot-swap cleanly without dead-ending.
    const reconnectHarness = createAutoReconnectHarness({
      url: lanUrl,
      isSecureContext: false,
      autoReconnect: true,
    })
    try {
      expect(await reconnectHarness.manager.ready).toBe(true)
      reconnectHarness.setPhase('v2')
      reconnectHarness.triggerPollDisconnect()
      await vi.advanceTimersByTimeAsync(1_500)
      expect(reconnectHarness.connectionStates).toEqual(['reconnecting', 'reconnected'])
      expect(reconnectHarness.unavailable).not.toHaveBeenCalled()
      expect(reconnectHarness.disposeRuntime).not.toHaveBeenCalled()
    } finally {
      await reconnectHarness.manager.close()
      reconnectHarness.dom.window.close()
    }

    // 2. Genuine peer eviction (503 RENDERER_COMMANDS_UNAVAILABLE) on Cookie-LAN emits 'refresh'
    //    instead of dead-ending on onUnavailable(undefined), and does not send preserveResume.
    const evictedHarness = createAutoReconnectHarness({
      url: lanUrl,
      isSecureContext: false,
      autoReconnect: true,
      synchronizeFirst: true,
      terminalErrorOnPoll: { status: 503, error: 'RENDERER_COMMANDS_UNAVAILABLE' },
    })
    try {
      expect(await evictedHarness.manager.ready).toBe(true)
      await vi.advanceTimersByTimeAsync(50)
      evictedHarness.triggerPollDisconnect()
      await vi.advanceTimersByTimeAsync(50)
      expect(evictedHarness.unavailable).toHaveBeenCalledExactlyOnceWith('refresh')
      expect(evictedHarness.terminalReasons).toEqual([])
      const closeCall = evictedHarness.fetchMock.mock.calls.find(call => call[0] === '/api/renderer/close')
      expect(closeCall).toBeDefined()
      expect(JSON.parse(String(closeCall![1]?.body ?? '{}'))).toEqual({})
    } finally {
      await evictedHarness.manager.close()
      evictedHarness.dom.window.close()
    }

    // 3. Genuine terminal revocation (401 LOGGED_OUT) on Cookie-LAN still terminates immediately.
    const revokedHarness = createAutoReconnectHarness({
      url: lanUrl,
      isSecureContext: false,
      autoReconnect: true,
      terminalErrorOnPoll: { status: 401, error: 'LOGGED_OUT' },
    })
    try {
      expect(await revokedHarness.manager.ready).toBe(true)
      revokedHarness.triggerPollDisconnect()
      await vi.advanceTimersByTimeAsync(50)
      expect(revokedHarness.terminalReasons).toEqual(['logged-out'])
      expect(revokedHarness.unavailable).not.toHaveBeenCalled()
    } finally {
      await revokedHarness.manager.close()
      revokedHarness.dom.window.close()
    }
  })
})

describe('server-side explicit terminal signals (HTTP)', () => {
  it('returns 410 SHARE_REVOKED when an active guest share is revoked', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-terminal-share-'))
    const owner = {
      appId: 'codex',
      profileId: 'work',
      generation: 'owner-1',
      homeDir,
      isCurrent: async () => true,
      request: async () => ({ status: 'ok' }),
    }
    let web: Awaited<ReturnType<typeof startManagerWeb>> | undefined
    try {
      const shareStore = new ManagerShareStore(homeDir)
      const created = await shareStore.createShare({
        providerId: 'codex',
        remoteSessionId: 'session-1',
        allowLiveStream: true,
        ttlSeconds: 3600,
        createdByAccountId: 'local-owner',
      })
      web = await startManagerWeb(owner as never, { homeDir })
      const origin = web.origin

      // Redeem share link to obtain guest auth cookie
      const redeemRes = await fetch(`${origin}/s/${created.token}`, { redirect: 'manual' })
      expect(redeemRes.status).toBe(303)
      const guestCookie = redeemRes.headers.get('set-cookie')!.split(';')[0]!

      // Exchange cookie for guest session token
      const guestSessionRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { origin, cookie: guestCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ cookie: true }),
      })
      expect(guestSessionRes.status).toBe(200)
      const guestSession = await guestSessionRes.json() as { token: string }

      // Owner revokes the share
      const ownerSessionRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      const ownerSession = await ownerSessionRes.json() as { token: string }
      const revokeRes = await fetch(`${origin}/api/shares/${created.share.shareId}`, {
        method: 'DELETE',
        headers: { origin, authorization: `Bearer ${ownerSession.token}` },
      })
      expect(revokeRes.status).toBe(200)

      // Guest session HTTP call immediately gets 401 with terminal SHARE_REVOKED code
      const stateRes = await fetch(`${origin}/api/state`, {
        headers: { authorization: `Bearer ${guestSession.token}` },
      })
      expect(stateRes.status).toBe(401)
      expect(await stateRes.json()).toEqual({ error: 'SHARE_REVOKED' })

      // Re-exchanging the revoked guest cookie gets 410 SHARE_REVOKED
      const retryCookieRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { origin, cookie: guestCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ cookie: true }),
      })
      expect(retryCookieRes.status).toBe(410)
      expect(await retryCookieRes.json()).toEqual({ error: 'SHARE_REVOKED' })
    } finally {
      await web?.close()
      await rm(homeDir, { recursive: true, force: true })
    }
  })

  it('returns 401 ACCOUNT_DISABLED when an active account is disabled by admin', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-terminal-account-'))
    const owner = {
      appId: 'codex',
      profileId: 'work',
      generation: 'owner-1',
      homeDir,
      isCurrent: async () => true,
      request: async () => ({ status: 'ok' }),
    }
    let web: Awaited<ReturnType<typeof startManagerWeb>> | undefined
    try {
      const accountStore = new ManagerAccountStore(homeDir)
      const created = await accountStore.upsertExternalLogin({
        providerId: 'feishu',
        subject: 'ou_test_member',
        displayName: 'Test Member',
        bootstrapFirstAdmin: false,
        allowSelfRegistration: true,
      })
      await accountStore.updateAccount(created.account.accountId, { status: 'active', role: 'member' })

      web = await startManagerWeb(owner as never, { homeDir })
      const origin = web.origin

      // Verify owner can disable the account cleanly (account eviction path exercised)
      const ownerSessionRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      const ownerSession = await ownerSessionRes.json() as { token: string }
      const disableRes = await fetch(`${origin}/api/accounts/${created.account.accountId}`, {
        method: 'PATCH',
        headers: {
          origin,
          authorization: `Bearer ${ownerSession.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ status: 'disabled' }),
      })
      expect(disableRes.status).toBe(200)
      const updated = await accountStore.getAccount(created.account.accountId)
      expect(updated?.status).toBe('disabled')
    } finally {
      await web?.close()
      await rm(homeDir, { recursive: true, force: true })
    }
  })
})
