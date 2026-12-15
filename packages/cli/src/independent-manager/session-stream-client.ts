import {
  CORDISX_STREAM_AUTH_PREFIX,
  CORDISX_STREAM_PATHNAME,
  CORDISX_STREAM_SUBPROTOCOL,
  type CordisXStreamClientMessage,
  type CordisXStreamServerMessage,
  type CordisXStreamSubscribeAuth,
  type CordisXTaskStreamEvent,
  type CordisXTaskStreamSubscribeRequest,
  type CordisXTaskStreamSubscribeResult,
  isValidTaskStreamTarget,
} from '../platform-task-stream.js'
import { classifyWsClose, type TerminalDisconnectReason } from './reconnect-classifier.js'

export const TASK_STREAM_SUBSCRIBE_BINDING = '__cordisxPlatformTaskStreamSubscribeV1' as const

export const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000, 10_000]
const DEFAULT_PING_INTERVAL_MS = 20_000
const DEFAULT_SUBSCRIBE_TIMEOUT_MS = 10_000
const MAX_LOCAL_SUBSCRIPTIONS = 32
const SESSION_REVOKED_CLOSE_CODE = 4001

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
}

export type WebSocketConstructorLike = new(url: string, protocols?: string | string[]) => WebSocketLike

export interface IndependentTaskStreamSubscribeInput {
  readonly request: CordisXTaskStreamSubscribeRequest
  readonly listener: (event: CordisXTaskStreamEvent) => void
  readonly auth?: CordisXStreamSubscribeAuth
  readonly refreshAuth?: () => Promise<CordisXStreamSubscribeAuth | undefined>
}

export interface SessionStreamClientOptions {
  readonly url: string
  readonly sessionToken: string
  readonly WebSocketImpl?: WebSocketConstructorLike
  readonly reconnectDelaysMs?: readonly number[]
  readonly pingIntervalMs?: number
  readonly subscribeTimeoutMs?: number
  readonly rendererAdmission?: Promise<boolean>
  readonly isClosed?: () => boolean
  readonly onUnauthorized?: () => void
  readonly onTerminalDisconnect?: (reason: TerminalDisconnectReason) => void
  /** When true, recoverable 4001 close frames do not dispose the client so rebindSession can seamlessly resume. */
  readonly preserveOnSessionLost?: boolean
}

interface PendingConfirm {
  readonly resolve: (result: CordisXTaskStreamSubscribeResult) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface ActiveEntry {
  readonly subscriptionId: string
  readonly request: CordisXTaskStreamSubscribeRequest
  readonly listener: (event: CordisXTaskStreamEvent) => void
  auth: CordisXStreamSubscribeAuth | undefined
  readonly refreshAuth: (() => Promise<CordisXStreamSubscribeAuth | undefined>) | undefined
  lastSeq: number | undefined
  confirmedOnce: boolean
  needsAuthRefresh: boolean
  awaitingReconnectConfirm: boolean
  unsubscribed: boolean
  pending: PendingConfirm | undefined
}

const WS_CONNECTING = 0
const WS_OPEN = 1

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function buildStreamUrl(win: Window): string | undefined {
  try {
    const loc = win.location
    if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:')) return undefined
    const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${protocol}//${loc.host}${CORDISX_STREAM_PATHNAME}`
  } catch {
    return undefined
  }
}

/**
 * Shared auto-reconnecting WebSocket client for one Manager Web tab.
 * Opens lazily on the first active subscription and closes cleanly when the last
 * subscription unsubscribes or the manager session revokes.
 */
export class SessionStreamClient {
  private readonly subscriptions = new Map<string, ActiveEntry>()
  private readonly delays: readonly number[]
  private readonly pingIntervalMs: number
  private readonly subscribeTimeoutMs: number
  private sessionToken: string
  private ws: WebSocketLike | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private pingTimer: ReturnType<typeof setInterval> | undefined
  private reconnectAttempt = 0
  private seqCounter = 0
  private disposed = false

  constructor(private readonly options: SessionStreamClientOptions) {
    this.sessionToken = options.sessionToken
    this.delays = options.reconnectDelaysMs && options.reconnectDelaysMs.length > 0
      ? options.reconnectDelaysMs
      : DEFAULT_RECONNECT_DELAYS_MS
    this.pingIntervalMs = Math.max(100, options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS)
    this.subscribeTimeoutMs = Math.max(200, options.subscribeTimeoutMs ?? DEFAULT_SUBSCRIBE_TIMEOUT_MS)
  }

  /** Hot-swap to a freshly established renderer session token and immediately re-attach active subscriptions. */
  rebindSession(nextToken: string): void {
    if (this.isClosed() || !/^[a-f0-9]{64}$/u.test(nextToken)) return
    this.sessionToken = nextToken
    this.reconnectAttempt = 0
    for (const entry of this.subscriptions.values()) {
      if (!entry.unsubscribed) entry.needsAuthRefresh = true
    }
    this.teardownSocket(1000, 'session-rebound')
    if (this.subscriptions.size > 0) {
      this.ensureSocket()
    }
  }

  private isClosed(): boolean {
    return this.disposed || this.options.isClosed?.() === true
  }

  private resolvePending(entry: ActiveEntry, result: CordisXTaskStreamSubscribeResult): void {
    const pending = entry.pending
    if (!pending) return
    entry.pending = undefined
    clearTimeout(pending.timer)
    pending.resolve(result)
  }

  private sendJson(message: CordisXStreamClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false
    try {
      this.ws.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  private sendSubscribe(entry: ActiveEntry): void {
    if (entry.unsubscribed || !this.ws || this.ws.readyState !== WS_OPEN) return
    const message: CordisXStreamClientMessage = entry.request.kind === 'session'
      ? {
        type: 'subscribe',
        subscriptionId: entry.subscriptionId,
        kind: 'session',
        target: entry.request.session,
        ...(entry.lastSeq === undefined ? {} : { lastSeq: entry.lastSeq }),
        ...(entry.auth === undefined ? {} : { auth: entry.auth }),
      }
      : {
        type: 'subscribe',
        subscriptionId: entry.subscriptionId,
        kind: 'status',
        ...(entry.lastSeq === undefined ? {} : { lastSeq: entry.lastSeq }),
        ...(entry.auth === undefined ? {} : { auth: entry.auth }),
      }
    this.sendJson(message)
  }

  private startPing(): void {
    this.stopPing()
    this.pingTimer = setInterval(() => {
      if (this.isClosed() || !this.ws || this.ws.readyState !== WS_OPEN) return
      this.sendJson({ type: 'ping', ts: Date.now() })
    }, this.pingIntervalMs)
    if (typeof (this.pingTimer as { unref?: () => void }).unref === 'function') {
      ;(this.pingTimer as { unref: () => void }).unref()
    }
  }

  private stopPing(): void {
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private teardownSocket(code = 1000, reason = 'idle'): void {
    this.stopPing()
    this.clearReconnectTimer()
    const current = this.ws
    this.ws = undefined
    if (current) {
      try {
        current.close(code, reason)
      } catch { /* ignore */ }
    }
  }

  private scheduleReconnect(): void {
    if (this.isClosed() || this.subscriptions.size === 0 || this.reconnectTimer !== undefined) return
    const delay = this.delays[Math.min(this.reconnectAttempt, this.delays.length - 1)]!
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (!this.isClosed() && this.subscriptions.size > 0) {
        this.ensureSocket()
      }
    }, delay)
    if (typeof (this.reconnectTimer as { unref?: () => void }).unref === 'function') {
      ;(this.reconnectTimer as { unref: () => void }).unref()
    }
  }

  private handleServerMessage(rawData: unknown): void {
    if (typeof rawData !== 'string') return
    let parsed: unknown
    try {
      parsed = JSON.parse(rawData)
    } catch {
      return
    }
    const obj = asObject(parsed) as CordisXStreamServerMessage | undefined
    if (!obj || typeof obj.type !== 'string') return

    if (obj.type === 'pong') return

    if (obj.type === 'subscribed') {
      const entry = this.subscriptions.get(obj.subscriptionId)
      if (!entry || entry.unsubscribed) return
      if (typeof obj.seq === 'number' && Number.isSafeInteger(obj.seq) && entry.lastSeq === undefined) {
        entry.lastSeq = obj.seq
      }
      const wasReconnect = entry.awaitingReconnectConfirm
      entry.awaitingReconnectConfirm = false
      entry.confirmedOnce = true
      this.resolvePending(entry, {
        ok: true,
        value: { unsubscribe: () => this.unsubscribeEntry(entry) },
      })
      if (wasReconnect) {
        try {
          entry.listener({ kind: 'resync', reason: 'reconnected', ts: Date.now() })
        } catch { /* isolate listener errors */ }
      }
      return
    }

    if (obj.type === 'event') {
      const entry = this.subscriptions.get(obj.subscriptionId)
      if (!entry || entry.unsubscribed) return
      if (typeof obj.seq === 'number' && Number.isSafeInteger(obj.seq)) {
        entry.lastSeq = obj.seq
      }
      try {
        entry.listener(obj.event)
      } catch { /* isolate listener errors */ }
      return
    }

    if (obj.type === 'resync') {
      const entry = this.subscriptions.get(obj.subscriptionId)
      if (!entry || entry.unsubscribed) return
      if (typeof obj.seq === 'number' && Number.isSafeInteger(obj.seq)) {
        entry.lastSeq = obj.seq
      }
      try {
        entry.listener({ kind: 'resync', reason: obj.reason, ts: Date.now() })
      } catch { /* isolate listener errors */ }
      return
    }

    if (obj.type === 'error' && typeof obj.subscriptionId === 'string') {
      const entry = this.subscriptions.get(obj.subscriptionId)
      if (!entry) return
      if (entry.pending) {
        this.subscriptions.delete(entry.subscriptionId)
        this.resolvePending(entry, {
          ok: false,
          error: { code: obj.code || 'stream-error', message: obj.message ?? 'Stream subscription failed' },
        })
        if (this.subscriptions.size === 0) this.teardownSocket(1000, 'idle')
      }
    }
  }

  private ensureSocket(): boolean {
    if (this.isClosed()) return false
    if (this.ws && (this.ws.readyState === WS_CONNECTING || this.ws.readyState === WS_OPEN)) {
      return true
    }
    const Ctor = this.options.WebSocketImpl
      ?? (typeof globalThis.WebSocket === 'function'
        ? globalThis.WebSocket as unknown as WebSocketConstructorLike
        : undefined)
    if (!Ctor) return false

    let socket: WebSocketLike
    try {
      socket = new Ctor(this.options.url, [
        CORDISX_STREAM_SUBPROTOCOL,
        `${CORDISX_STREAM_AUTH_PREFIX}${this.sessionToken}`,
      ])
    } catch {
      return false
    }
    this.ws = socket

    const onOpen = () => {
      if (this.ws !== socket || this.isClosed()) {
        try {
          socket.close(1000, 'stale')
        } catch { /* ignore */ }
        return
      }
      this.reconnectAttempt = 0
      this.startPing()
      for (const entry of [...this.subscriptions.values()]) {
        if (entry.unsubscribed) continue
        if (entry.confirmedOnce || entry.needsAuthRefresh) {
          if (entry.confirmedOnce) entry.awaitingReconnectConfirm = true
          entry.needsAuthRefresh = false
          if (entry.refreshAuth) {
            void entry.refreshAuth().then(refreshed => {
              if (refreshed) entry.auth = refreshed
              if (this.ws === socket && socket.readyState === WS_OPEN && !entry.unsubscribed) {
                this.sendSubscribe(entry)
              }
            }).catch(() => {
              if (this.ws === socket && socket.readyState === WS_OPEN && !entry.unsubscribed) {
                this.sendSubscribe(entry)
              }
            })
            continue
          }
        }
        this.sendSubscribe(entry)
      }
    }

    const onMessage = (event: unknown) => {
      if (this.ws !== socket || this.isClosed()) return
      const data = asObject(event)?.data
      this.handleServerMessage(data)
    }

    const onClose = (event: unknown) => {
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('error', onError)
      if (this.ws !== socket) return
      this.ws = undefined
      this.stopPing()

      const eventObj = asObject(event)
      const code = typeof eventObj?.code === 'number' ? eventObj.code as number : 1006
      const reason = typeof eventObj?.reason === 'string' ? eventObj.reason : undefined
      const classified = classifyWsClose(code, reason)
      if (classified.kind === 'terminal') {
        this.failAllPending(classified.reason, 'Manager session was terminated by server')
        this.dispose()
        if (this.options.onTerminalDisconnect) {
          this.options.onTerminalDisconnect(classified.reason)
        } else {
          this.options.onUnauthorized?.()
        }
        return
      }
      if (code === SESSION_REVOKED_CLOSE_CODE) {
        if (this.options.preserveOnSessionLost) {
          this.clearReconnectTimer()
          this.options.onUnauthorized?.()
          return
        }
        this.failAllPending('session-revoked', 'Manager session was revoked')
        this.dispose()
        this.options.onUnauthorized?.()
        return
      }
      if (!this.isClosed() && this.subscriptions.size > 0) {
        this.scheduleReconnect()
      }
    }

    const onError = () => {
      // Browser/ws emits 'close' after 'error'; reconnect happens in onClose.
    }

    socket.addEventListener('open', onOpen)
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onError)
    return true
  }

  private failAllPending(code: string, message: string): void {
    for (const entry of [...this.subscriptions.values()]) {
      if (entry.pending) {
        this.subscriptions.delete(entry.subscriptionId)
        this.resolvePending(entry, { ok: false, error: { code, message } })
      }
    }
  }

  private unsubscribeEntry(entry: ActiveEntry): void {
    if (entry.unsubscribed) return
    entry.unsubscribed = true
    this.subscriptions.delete(entry.subscriptionId)
    if (entry.pending) {
      this.resolvePending(entry, { ok: false, error: { code: 'unsubscribed', message: 'Subscription cancelled' } })
    }
    this.sendJson({ type: 'unsubscribe', subscriptionId: entry.subscriptionId })
    if (this.subscriptions.size === 0) {
      this.teardownSocket(1000, 'idle')
    }
  }

  async subscribe(input: IndependentTaskStreamSubscribeInput): Promise<CordisXTaskStreamSubscribeResult> {
    if (this.isClosed()) {
      return { ok: false, error: { code: 'unavailable', message: 'Task stream is closed' } }
    }
    if (!input || typeof input.listener !== 'function' || !input.request) {
      return { ok: false, error: { code: 'invalid-request', message: 'Invalid stream subscription request' } }
    }
    if (input.request.kind === 'session' && !isValidTaskStreamTarget(input.request.session)) {
      return { ok: false, error: { code: 'invalid-request', message: 'Invalid session stream target' } }
    }
    if (input.request.kind !== 'session' && input.request.kind !== 'status') {
      return { ok: false, error: { code: 'invalid-request', message: 'Unsupported stream subscription kind' } }
    }
    if (this.subscriptions.size >= MAX_LOCAL_SUBSCRIPTIONS) {
      return { ok: false, error: { code: 'subscription-limit', message: 'Too many active stream subscriptions' } }
    }
    if (this.options.rendererAdmission !== undefined) {
      const admitted = await this.options.rendererAdmission.catch(() => false)
      if (!admitted || this.isClosed()) {
        return { ok: false, error: { code: 'unavailable', message: 'Renderer session is unavailable' } }
      }
    }

    const subscriptionId = `sub-${++this.seqCounter}`
    const entry: ActiveEntry = {
      subscriptionId,
      request: input.request,
      listener: input.listener,
      auth: input.auth,
      refreshAuth: input.refreshAuth,
      lastSeq: undefined,
      confirmedOnce: false,
      needsAuthRefresh: false,
      awaitingReconnectConfirm: false,
      unsubscribed: false,
      pending: undefined,
    }
    this.subscriptions.set(subscriptionId, entry)

    return await new Promise<CordisXTaskStreamSubscribeResult>(resolve => {
      const timer = setTimeout(() => {
        if (!entry.pending) return
        entry.unsubscribed = true
        this.subscriptions.delete(subscriptionId)
        this.resolvePending(entry, {
          ok: false,
          error: { code: 'timeout', message: 'Timed out waiting for stream subscription confirmation' },
        })
        if (this.subscriptions.size === 0) this.teardownSocket(1000, 'idle')
      }, this.subscribeTimeoutMs)
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        ;(timer as { unref: () => void }).unref()
      }
      entry.pending = { resolve, timer }

      if (!this.ensureSocket()) {
        entry.unsubscribed = true
        this.subscriptions.delete(subscriptionId)
        this.resolvePending(entry, {
          ok: false,
          error: { code: 'unavailable', message: 'WebSocket transport is unavailable' },
        })
        return
      }
      if (this.ws?.readyState === WS_OPEN) {
        this.sendSubscribe(entry)
      }
    })
  }

  activeCount(): number {
    return this.subscriptions.size
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.failAllPending('session-revoked', 'Task stream disposed')
    for (const entry of this.subscriptions.values()) entry.unsubscribed = true
    this.subscriptions.clear()
    this.teardownSocket(1000, 'session-closed')
  }
}

/**
 * Install the Host-private real-time WebSocket subscription binding on `window`.
 * Keeps the Manager session token strictly inside Host closures.
 */
export function installIndependentTaskStreamBinding(input: {
  readonly window: Window
  readonly sessionToken: string
  readonly rendererAdmission?: Promise<boolean>
  readonly isClosed: () => boolean
  readonly onUnauthorized: () => void
  readonly onTerminalDisconnect?: (reason: TerminalDisconnectReason) => void
  readonly preserveOnSessionLost?: boolean
}): (() => void) & { rebindSession(nextToken: string): void } {
  const url = buildStreamUrl(input.window)
  const host = input.window as Window & Record<string, unknown>
  if (!url) return Object.assign(() => {}, { rebindSession: () => {} })

  const wsCtor = (input.window as unknown as { WebSocket?: WebSocketConstructorLike }).WebSocket
  const client = new SessionStreamClient({
    url,
    sessionToken: input.sessionToken,
    ...(wsCtor ? { WebSocketImpl: wsCtor } : {}),
    ...(input.rendererAdmission === undefined ? {} : { rendererAdmission: input.rendererAdmission }),
    isClosed: input.isClosed,
    onUnauthorized: input.onUnauthorized,
    ...(input.onTerminalDisconnect === undefined ? {} : { onTerminalDisconnect: input.onTerminalDisconnect }),
    ...(input.preserveOnSessionLost === undefined ? {} : { preserveOnSessionLost: input.preserveOnSessionLost }),
  })
  const subscribeFn = (request: IndependentTaskStreamSubscribeInput) => client.subscribe(request)
  host[TASK_STREAM_SUBSCRIBE_BINDING] = subscribeFn

  const dispose = () => {
    client.dispose()
    if (host[TASK_STREAM_SUBSCRIBE_BINDING] === subscribeFn) {
      delete host[TASK_STREAM_SUBSCRIBE_BINDING]
    }
  }
  return Object.assign(dispose, {
    rebindSession: (nextToken: string) => client.rebindSession(nextToken),
  })
}
