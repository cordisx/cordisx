import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import {
  SessionStreamClient,
  type WebSocketConstructorLike,
} from '../packages/cli/src/independent-manager/session-stream-client.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V1,
  type CordisXStreamServerMessage,
  type CordisXTaskStreamEvent,
} from '../packages/cli/src/contracts.js'
import {
  CORDISX_STREAM_AUTH_PREFIX,
  CORDISX_STREAM_PATHNAME,
  CORDISX_STREAM_SUBPROTOCOL,
} from '../packages/cli/src/platform-task-stream.js'
import {
  CordisXPlatformService,
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
  UnavailablePlatformAdapter,
} from '../packages/cli/src/renderer/platform.js'
import {
  authorizePluginTaskStream,
  pluginTaskStreamSubscribe,
} from '../packages/cli/src/renderer/platform/plugin-task-stream.js'
import {
  CORDISX_PLUGIN_GENERATION,
  CORDISX_PLUGIN_ID,
  CORDISX_PLUGIN_SOURCE,
} from '../packages/cli/src/renderer/service.js'

const closers: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop()!
    await Promise.resolve(close()).catch(() => undefined)
  }
})

function mockOwner(requestImpl?: ManagerOwner['request']): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    homeDir: '/tmp/cordisx-stream-test',
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-09T00:00:00.000Z',
    isCurrent: vi.fn(async () => true),
    request: requestImpl ?? vi.fn(async () => ({ status: 'ok', value: {} })),
  }
}

async function openManagerSession(web: Awaited<ReturnType<typeof startManagerWeb>>): Promise<string> {
  const bootstrap = new URL(web.url).hash.slice(1)
  const response = await fetch(`${web.origin}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: web.origin },
    body: JSON.stringify({ token: bootstrap }),
  })
  expect(response.status).toBe(200)
  const payload = await response.json() as { token: string }
  expect(payload.token).toMatch(/^[a-f0-9]{64}$/u)
  return payload.token
}

function wsUrl(origin: string, path = CORDISX_STREAM_PATHNAME): string {
  return `${origin.replace(/^http/u, 'ws')}${path}`
}

async function expectUpgradeRejected(
  url: string,
  options: { readonly origin?: string; readonly protocols?: string[] },
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, options.protocols ?? [], {
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    })
    let settled = false
    ws.once('unexpected-response', (_req, res) => {
      settled = true
      res.resume()
      ws.terminate()
      resolve(res.statusCode ?? 0)
    })
    ws.once('open', () => {
      if (!settled) {
        ws.close()
        reject(new Error('Expected WebSocket upgrade to be rejected'))
      }
    })
    ws.once('error', error => {
      if (!settled) reject(error)
    })
  })
}

async function openAuthenticatedSocket(
  origin: string,
  token: string,
): Promise<{
  readonly ws: WebSocket
  readonly negotiatedProtocol: string
  readonly messages: CordisXStreamServerMessage[]
  nextMessage(predicate?: (msg: CordisXStreamServerMessage) => boolean): Promise<CordisXStreamServerMessage>
}> {
  const messages: CordisXStreamServerMessage[] = []
  const waiters: ((msg: CordisXStreamServerMessage) => void)[] = []
  let negotiatedProtocol = ''

  const ws = new WebSocket(wsUrl(origin), [CORDISX_STREAM_SUBPROTOCOL, `${CORDISX_STREAM_AUTH_PREFIX}${token}`], {
    origin,
  })
  ws.on('upgrade', response => {
    negotiatedProtocol = String(response.headers['sec-websocket-protocol'] ?? '')
  })
  ws.on('message', data => {
    const msg = JSON.parse(String(data)) as CordisXStreamServerMessage
    messages.push(msg)
    for (const waiter of [...waiters]) waiter(msg)
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      reject(new Error(`Unexpected HTTP ${res.statusCode}`))
    })
  })
  closers.push(() => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
  })

  const nextMessage = async (
    predicate: (msg: CordisXStreamServerMessage) => boolean = () => true,
  ): Promise<CordisXStreamServerMessage> => {
    const existing = messages.findIndex(predicate)
    if (existing !== -1) return messages.splice(existing, 1)[0]!
    return await new Promise<CordisXStreamServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg)
        if (idx !== -1) waiters.splice(idx, 1)
        reject(new Error('Timed out waiting for WebSocket message'))
      }, 5_000)
      const onMsg = (msg: CordisXStreamServerMessage) => {
        if (!predicate(msg)) return
        clearTimeout(timer)
        const idx = waiters.indexOf(onMsg)
        if (idx !== -1) waiters.splice(idx, 1)
        const msgIdx = messages.indexOf(msg)
        if (msgIdx !== -1) messages.splice(msgIdx, 1)
        resolve(msg)
      }
      waiters.push(onMsg)
    })
  }

  return { ws, negotiatedProtocol, messages, nextMessage }
}

/** Adapt Node `ws` client to browser `WebSocketLike` for `SessionStreamClient` integration tests. */
function makeOriginBoundWebSocketCtor(origin: string): WebSocketConstructorLike {
  return class OriginBoundWebSocket {
    private readonly inner: WebSocket
    private readonly listeners = new Map<string, Map<(event: unknown) => void, (...args: unknown[]) => void>>()

    constructor(url: string, protocols?: string | string[]) {
      this.inner = new WebSocket(url, protocols, { origin })
    }

    get readyState(): number {
      return this.inner.readyState
    }

    send(data: string): void {
      this.inner.send(data)
    }

    close(code?: number, reason?: string): void {
      if (code === 1006) {
        this.inner.terminate()
        return
      }
      this.inner.close(code, reason)
    }

    drop(): void {
      this.inner.terminate()
    }

    addEventListener(type: string, listener: (event: unknown) => void): void {
      let byType = this.listeners.get(type)
      if (!byType) {
        byType = new Map()
        this.listeners.set(type, byType)
      }
      const wrapped = (...args: unknown[]) => {
        if (type === 'message') {
          listener({ data: String(args[0]) })
        } else if (type === 'close') {
          listener({ code: args[0], reason: String(args[1] ?? '') })
        } else {
          listener(args[0] ?? {})
        }
      }
      byType.set(listener, wrapped)
      this.inner.on(type, wrapped)
    }

    removeEventListener(type: string, listener: (event: unknown) => void): void {
      const wrapped = this.listeners.get(type)?.get(listener)
      if (wrapped) {
        this.inner.off(type, wrapped)
        this.listeners.get(type)?.delete(listener)
      }
    }
  }
}

describe('Manager Web /api/renderer/stream WebSocket integration', () => {
  it('enforces fail-closed auth on origin, path, query token, subprotocol, and session revocation', async () => {
    const hub = new SessionRealtimeHub()
    const web = await startManagerWeb(mockOwner(), {
      realtimeHub: hub,
      authorizeStreamSubscription: async () => true,
    })
    closers.push(() => web.close())
    closers.push(() => hub.close())

    const token = await openManagerSession(web)
    const validProtocols = [CORDISX_STREAM_SUBPROTOCOL, `${CORDISX_STREAM_AUTH_PREFIX}${token}`]

    // Bad origin -> 403
    expect(
      await expectUpgradeRejected(wsUrl(web.origin), {
        origin: 'http://evil.example',
        protocols: validProtocols,
      }),
    ).toBe(403)

    // Missing origin -> 403
    expect(
      await expectUpgradeRejected(wsUrl(web.origin), {
        protocols: validProtocols,
      }),
    ).toBe(403)

    // Wrong pathname -> 404
    expect(
      await expectUpgradeRejected(wsUrl(web.origin, '/api/renderer/other'), {
        origin: web.origin,
        protocols: validProtocols,
      }),
    ).toBe(404)

    // Query-string token MUST be rejected -> 401
    expect(
      await expectUpgradeRejected(wsUrl(web.origin, `${CORDISX_STREAM_PATHNAME}?token=${token}`), {
        origin: web.origin,
        protocols: validProtocols,
      }),
    ).toBe(401)

    // Missing auth subprotocol -> 401
    expect(
      await expectUpgradeRejected(wsUrl(web.origin), {
        origin: web.origin,
        protocols: [CORDISX_STREAM_SUBPROTOCOL],
      }),
    ).toBe(401)

    // Unknown session token -> 401
    expect(
      await expectUpgradeRejected(wsUrl(web.origin), {
        origin: web.origin,
        protocols: [CORDISX_STREAM_SUBPROTOCOL, `${CORDISX_STREAM_AUTH_PREFIX}${'a'.repeat(64)}`],
      }),
    ).toBe(401)

    // Valid upgrade negotiates ONLY 'cordisx-stream-v1' (never echoes token)
    const conn = await openAuthenticatedSocket(web.origin, token)
    expect(conn.negotiatedProtocol).toBe(CORDISX_STREAM_SUBPROTOCOL)
    expect(conn.negotiatedProtocol).not.toContain(token)

    // Ping/pong wire check
    conn.ws.send(JSON.stringify({ type: 'ping', ts: 4242 }))
    expect(await conn.nextMessage(m => m.type === 'pong')).toEqual({ type: 'pong', ts: 4242 })

    // Revoking manager session immediately closes the live WebSocket with 4001 and blocks reconnect
    const closedPromise = new Promise<number>(resolve => conn.ws.once('close', code => resolve(code)))
    const closeResp = await fetch(`${web.origin}/api/renderer/close`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        origin: web.origin,
      },
      body: JSON.stringify({}),
    })
    expect(closeResp.status).toBe(200)
    expect(await closedPromise).toBe(4001)

    expect(
      await expectUpgradeRejected(wsUrl(web.origin), {
        origin: web.origin,
        protocols: validProtocols,
      }),
    ).toBe(401)
  })

  it('fans out Codex/Control-Plane/status events, enforces target auth, ring-buffer replay, gap resync, and sub limits', async () => {
    const hub = new SessionRealtimeHub({ maxBufferSize: 2 })
    const allowedSessions = new Set(['thr_allowed'])
    const web = await startManagerWeb(mockOwner(), {
      realtimeHub: hub,
      authorizeStreamSubscription: async req => req.kind === 'status' || allowedSessions.has(req.target.sessionId),
    })
    closers.push(() => web.close())
    closers.push(() => hub.close())

    const token = await openManagerSession(web)
    const conn = await openAuthenticatedSocket(web.origin, token)

    // Unauthorized session target -> permission-denied
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 'sub-denied',
      kind: 'session',
      target: { providerId: 'openai', sessionId: 'thr_secret' },
    }))
    expect(await conn.nextMessage(m => m.type === 'error' && m.subscriptionId === 'sub-denied')).toMatchObject({
      type: 'error',
      subscriptionId: 'sub-denied',
      code: 'permission-denied',
    })

    // Authorized session + status subscriptions
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 'sub-1',
      kind: 'session',
      target: { providerId: 'openai', sessionId: 'thr_allowed' },
    }))
    expect(await conn.nextMessage(m => m.type === 'subscribed' && m.subscriptionId === 'sub-1')).toEqual({
      type: 'subscribed',
      subscriptionId: 'sub-1',
      seq: 0,
    })

    conn.ws.send(JSON.stringify({ type: 'subscribe', subscriptionId: 'sub-status', kind: 'status' }))
    expect(await conn.nextMessage(m => m.type === 'subscribed' && m.subscriptionId === 'sub-status')).toEqual({
      type: 'subscribed',
      subscriptionId: 'sub-status',
      seq: 0,
    })

    // Live Codex app-server events stream immediately
    hub.ingestCodexNotification('turn/started', { threadId: 'thr_allowed', turn: { id: 't1' } })
    hub.ingestCodexNotification('item/agentMessage/delta', {
      threadId: 'thr_allowed',
      turnId: 't1',
      itemId: 'm1',
      delta: 'Live token!',
    })
    hub.ingestCodexNotification('turn/completed', { threadId: 'thr_allowed', turn: { id: 't1', status: 'completed' } })

    const ev1 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-1' && m.seq === 1)
    const ev2 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-1' && m.seq === 2)
    const ev3 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-1' && m.seq === 3)
    expect(ev1).toMatchObject({ type: 'event', seq: 1, event: { kind: 'turn', status: 'running' } })
    expect(ev2).toMatchObject({
      type: 'event',
      seq: 2,
      event: { kind: 'delta', channel: 'text', delta: 'Live token!' },
    })
    expect(ev3).toMatchObject({ type: 'event', seq: 3, event: { kind: 'turn', status: 'completed' } })

    const st1 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-status' && m.seq === 1)
    const st2 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-status' && m.seq === 2)
    expect(st1).toMatchObject({ type: 'event', event: { kind: 'session-status', status: 'running' } })
    expect(st2).toMatchObject({ type: 'event', event: { kind: 'session-status', status: 'idle' } })

    // Pushed catalog change events (e.g. new Channel/Feishu session) stream immediately on status subscription.
    hub.publish({
      kind: 'sessions-changed',
      providerId: 'openai',
      sessionId: 'thr_new_feishu',
      reason: 'created',
      title: 'Feishu Live Thread',
      updatedAt: Date.now(),
    })
    const st3 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-status' && m.seq === 3)
    expect(st3).toMatchObject({
      type: 'event',
      seq: 3,
      event: {
        kind: 'sessions-changed',
        providerId: 'openai',
        sessionId: 'thr_new_feishu',
        reason: 'created',
        title: 'Feishu Live Thread',
      },
    })

    // Ring buffer (size 2) holds seq [2, 3]. Subscribing with lastSeq=1 replays [2, 3] cleanly.
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 'sub-replay',
      kind: 'session',
      target: { providerId: 'openai', sessionId: 'thr_allowed' },
      lastSeq: 1,
    }))
    expect(await conn.nextMessage(m => m.type === 'subscribed' && m.subscriptionId === 'sub-replay')).toEqual({
      type: 'subscribed',
      subscriptionId: 'sub-replay',
      seq: 3,
    })
    const rep2 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-replay' && m.seq === 2)
    const rep3 = await conn.nextMessage(m => m.type === 'event' && m.subscriptionId === 'sub-replay' && m.seq === 3)
    expect(rep2).toMatchObject({ seq: 2, event: { kind: 'delta', delta: 'Live token!' } })
    expect(rep3).toMatchObject({ seq: 3, event: { kind: 'turn', status: 'completed' } })

    // Subscribing with lastSeq=0 (seq=1 evicted) emits resync with reason 'gap'
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 'sub-gap',
      kind: 'session',
      target: { providerId: 'openai', sessionId: 'thr_allowed' },
      lastSeq: 0,
    }))
    expect(await conn.nextMessage(m => m.type === 'subscribed' && m.subscriptionId === 'sub-gap')).toEqual({
      type: 'subscribed',
      subscriptionId: 'sub-gap',
      seq: 3,
    })
    expect(await conn.nextMessage(m => m.type === 'resync' && m.subscriptionId === 'sub-gap')).toEqual({
      type: 'resync',
      subscriptionId: 'sub-gap',
      seq: 3,
      reason: 'gap',
    })

    // Unsubscribe stops further delivery
    conn.ws.send(JSON.stringify({ type: 'unsubscribe', subscriptionId: 'sub-1' }))
    conn.ws.send(JSON.stringify({ type: 'ping', ts: 1 }))
    await conn.nextMessage(m => m.type === 'pong')
    hub.ingestCodexNotification('item/agentMessage/delta', {
      threadId: 'thr_allowed',
      turnId: 't2',
      itemId: 'm2',
      delta: 'After unsub',
    })
    const liveOnReplaySub = await conn.nextMessage(
      m => m.type === 'event' && m.subscriptionId === 'sub-replay' && m.seq === 4,
    )
    expect(liveOnReplaySub).toMatchObject({ seq: 4, event: { kind: 'delta', delta: 'After unsub' } })
    expect(conn.messages.some(m => m.type === 'event' && m.subscriptionId === 'sub-1' && m.seq === 4)).toBe(false)

    // Bounded subscription limit (max 32 per socket; currently 3 active: sub-status, sub-replay, sub-gap)
    for (let i = 0; i < 29; i++) {
      conn.ws.send(JSON.stringify({
        type: 'subscribe',
        subscriptionId: `sub-fill-${i}`,
        kind: 'status',
      }))
      await conn.nextMessage(m => m.type === 'subscribed' && m.subscriptionId === `sub-fill-${i}`)
    }
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 'sub-overflow',
      kind: 'status',
    }))
    expect(await conn.nextMessage(m => m.type === 'error' && m.subscriptionId === 'sub-overflow')).toMatchObject({
      type: 'error',
      subscriptionId: 'sub-overflow',
      code: 'subscription-limit',
    })
  })

  it('authorizes subscriptions through platform-tasks owner RPC when rendererGateway is configured', async () => {
    const hub = new SessionRealtimeHub()
    const validPrincipal = 'b'.repeat(64)
    const gateway = {
      pid: process.pid,
      processStartedAt: '2026-12-09T00:00:00.000Z',
      instanceToken: 'c'.repeat(64),
    }
    const owner = mockOwner(async op => {
      const record = op as Record<string, unknown>
      if (record.kind === 'manager-renderer' && record.action === 'open') {
        return {
          status: 'ok',
          channels: ['plugin-management', 'platform-tasks'],
          commands: false,
          handle: {
            rendererId: 'e'.repeat(64),
            ownerGeneration: 'gen-1',
            grant: 'f'.repeat(64),
          },
        }
      }
      if (record.kind === 'manager-renderer' && record.action === 'call' && record.channel === 'platform-tasks') {
        const parsed = JSON.parse(String(record.payload)) as {
          requestId: string
          token: string
          operation: string
          input: { session?: { remoteSessionId?: string } }
        }
        const allowed = parsed.token === validPrincipal && parsed.input?.session?.remoteSessionId === 'thr_ok'
        return {
          status: 'ok',
          value: {
            requestId: parsed.requestId,
            ok: true,
            value: allowed
              ? { ok: true, value: { turns: [] } }
              : { ok: false, error: { code: 'permission-denied', message: 'Denied' } },
          },
        }
      }
      return { status: 'ok' }
    })
    const web = await startManagerWeb(owner, { rendererGateway: gateway, realtimeHub: hub })
    closers.push(() => web.close())
    closers.push(() => hub.close())

    const token = await openManagerSession(web)
    const openResp = await fetch(`${web.origin}/api/renderer/open`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        origin: web.origin,
      },
      body: JSON.stringify({}),
    })
    expect(openResp.status).toBe(200)

    const conn = await openAuthenticatedSocket(web.origin, token)

    // Missing auth -> permission-denied (fail-closed)
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 's-no-auth',
      kind: 'session',
      target: { providerId: 'openai', sessionId: 'thr_ok' },
    }))
    expect(await conn.nextMessage(m => m.type === 'error' && m.subscriptionId === 's-no-auth')).toMatchObject({
      code: 'permission-denied',
    })

    // Wrong session -> permission-denied via owner RPC
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 's-wrong-target',
      kind: 'session',
      target: { providerId: 'openai', sessionId: 'thr_denied' },
      auth: { token: validPrincipal, authorizationRequestId: 'req-1' },
    }))
    expect(await conn.nextMessage(m => m.type === 'error' && m.subscriptionId === 's-wrong-target')).toMatchObject({
      code: 'permission-denied',
    })

    // Valid principal + authorized target -> subscribed!
    conn.ws.send(JSON.stringify({
      type: 'subscribe',
      subscriptionId: 's-ok',
      kind: 'session',
      target: { providerId: 'openai', sessionId: 'thr_ok' },
      auth: { token: validPrincipal, authorizationRequestId: 'req-2' },
    }))
    expect(await conn.nextMessage(m => m.type === 'subscribed' && m.subscriptionId === 's-ok')).toEqual({
      type: 'subscribed',
      subscriptionId: 's-ok',
      seq: 0,
    })
  })

  it('SessionStreamClient shares one lazy WS, auto-reconnects with resync, and tears down cleanly', async () => {
    const hub = new SessionRealtimeHub()
    const web = await startManagerWeb(mockOwner(), {
      realtimeHub: hub,
      authorizeStreamSubscription: async () => true,
    })
    closers.push(() => web.close())
    closers.push(() => hub.close())

    const token = await openManagerSession(web)
    let createdSockets = 0
    let latestWs: { drop(): void } | undefined
    const BaseCtor = makeOriginBoundWebSocketCtor(web.origin)
    const TrackingCtor: WebSocketConstructorLike = class extends BaseCtor {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols)
        createdSockets += 1
        latestWs = this as unknown as { drop(): void }
      }
    }

    const client = new SessionStreamClient({
      url: wsUrl(web.origin),
      sessionToken: token,
      WebSocketImpl: TrackingCtor,
      reconnectDelaysMs: [30, 60, 120],
    })
    closers.push(() => client.dispose())

    // Lazy: zero sockets opened before first subscribe
    expect(createdSockets).toBe(0)

    const sessionReceived: CordisXTaskStreamEvent[] = []
    const statusReceived: CordisXTaskStreamEvent[] = []
    const sub1 = await client.subscribe({
      request: { kind: 'session', session: { providerId: 'openai', sessionId: 'thr_rc' } },
      listener: ev => sessionReceived.push(ev),
    })
    const sub2 = await client.subscribe({
      request: { kind: 'status' },
      listener: ev => statusReceived.push(ev),
    })
    expect(sub1.ok).toBe(true)
    expect(sub2.ok).toBe(true)
    // Shared ONE WebSocket for both subscriptions
    expect(createdSockets).toBe(1)

    hub.publish({
      kind: 'delta',
      providerId: 'openai',
      sessionId: 'thr_rc',
      channel: 'text',
      delta: 'before-drop',
      ts: 1,
    })
    hub.ingestCodexNotification('item/started', {
      threadId: 'thr_rc',
      turnId: 'turn_rc',
      item: {
        id: 'u_rc',
        type: 'userMessage',
        content: [{ type: 'input_text', text: 'User prompt over WS' }],
      },
    })
    hub.ingestCodexNotification('item/completed', {
      threadId: 'thr_rc',
      turnId: 'turn_rc',
      item: {
        id: 'a_rc',
        type: 'agentMessage',
        text: 'Assistant reply over WS',
      },
    })
    await vi.waitFor(() => expect(sessionReceived).toHaveLength(3))
    expect(sessionReceived[0]).toMatchObject({ kind: 'delta', delta: 'before-drop' })
    expect(sessionReceived[1]).toMatchObject({
      kind: 'item',
      itemId: 'u_rc',
      itemType: 'message',
      role: 'user',
      status: 'in-progress',
      text: 'User prompt over WS',
    })
    expect(sessionReceived[2]).toMatchObject({
      kind: 'item',
      itemId: 'a_rc',
      itemType: 'message',
      role: 'assistant',
      status: 'completed',
      text: 'Assistant reply over WS',
    })

    // Simulate abrupt connection drop; client must auto-reconnect, re-subscribe, and emit resync('reconnected')
    latestWs!.drop()
    await vi.waitFor(() => expect(createdSockets).toBe(2), { timeout: 3_000 })
    await vi.waitFor(() =>
      expect(sessionReceived.some(ev => ev.kind === 'resync' && ev.reason === 'reconnected')).toBe(true)
    )

    hub.publish({
      kind: 'delta',
      providerId: 'openai',
      sessionId: 'thr_rc',
      channel: 'text',
      delta: 'after-reconnect',
      ts: 2,
    })
    await vi.waitFor(() =>
      expect(sessionReceived.some(ev => ev.kind === 'delta' && ev.delta === 'after-reconnect')).toBe(true)
    )

    // Unsubscribing all subscriptions closes cleanly
    if (sub1.ok) sub1.value.unsubscribe()
    if (sub2.ok) sub2.value.unsubscribe()
    expect(client.activeCount()).toBe(0)
  })

  it('platform.tasks.subscribe enforces PermissionBroker scopes and cleans up on plugin dispose', async () => {
    const ctx = new Context()
    const store = new MemoryPermissionPolicyStore()
    const broker = new PermissionBroker(store, {
      request: async () => 'allow',
    })
    const pluginIdentity = { id: 'plugin-conversations', source: 'local:conversations' }
    broker.register(
      pluginIdentity,
      normalizePluginManifest({
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V1,
        schemaVersion: 1,
        id: pluginIdentity.id,
        capabilities: [
          {
            name: 'tasks.content.read',
            required: true,
            reason: { key: 'stream.read', fallback: 'Read live session stream' },
            scope: { providers: ['openai'] },
          },
          {
            name: 'tasks.catalog.read',
            required: true,
            reason: { key: 'stream.status', fallback: 'Read live session statuses' },
            scope: {},
          },
        ],
      }, pluginIdentity.id),
      { pluginId: pluginIdentity.id, moduleGeneration: 'gen-1' },
    )

    const unsubscribed = vi.fn()
    const subscribedCalls: unknown[] = []
    const serviceFiber = ctx.plugin(CordisXPlatformService, {
      adapter: new UnavailablePlatformAdapter(),
      broker,
      taskStream: (_identity, _signal, authorize) => async (request, listener) => {
        const grant = await authorize(request, false)
        if (!grant.ok) return { ok: false, error: grant.error }
        subscribedCalls.push({ request, authorizationRequestId: grant.authorizationRequestId })
        listener({
          kind: 'delta',
          providerId: 'openai',
          sessionId: 'thr_p1',
          channel: 'text',
          delta: 'hi',
          ts: 1,
        })
        return { ok: true, value: { unsubscribe: unsubscribed } }
      },
    })
    await serviceFiber
    closers.push(() => serviceFiber.dispose())

    let pluginApi: typeof ctx.platform.tasks.subscribe | undefined
    const pluginFiber = ctx.plugin({
      name: 'test-stream-consumer',
      inject: ['platform'],
      apply(childCtx) {
        const bound = childCtx.extend({
          [CORDISX_PLUGIN_ID]: pluginIdentity.id,
          [CORDISX_PLUGIN_SOURCE]: pluginIdentity.source,
          [CORDISX_PLUGIN_GENERATION]: 'gen-1',
        })
        pluginApi = bound.platform.tasks.subscribe
      },
    })
    await pluginFiber

    expect(typeof pluginApi).toBe('function')

    // Provider outside declared scope -> permission-scope-denied
    const denied = await pluginApi!(
      { kind: 'session', session: { providerId: 'other-provider', sessionId: 'thr_x' } },
      () => {},
    )
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('permission-scope-denied')

    // Allowed provider -> receives events and auto-unsubscribes when plugin disposes
    const events: CordisXTaskStreamEvent[] = []
    const ok = await pluginApi!(
      { kind: 'session', session: { providerId: 'openai', sessionId: 'thr_p1' } },
      ev => events.push(ev),
    )
    expect(ok.ok).toBe(true)
    expect(subscribedCalls).toHaveLength(1)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'delta', delta: 'hi' })

    // Verify pluginTaskStreamSubscribe & authorizePluginTaskStream clean up on plugin fiber dispose
    await pluginFiber.dispose()
    expect(unsubscribed).toHaveBeenCalledOnce()
    expect(pluginTaskStreamSubscribe).toBeTypeOf('function')
    expect(authorizePluginTaskStream).toBeTypeOf('function')
  })
})
