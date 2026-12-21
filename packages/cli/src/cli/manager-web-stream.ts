import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import type {
  BufferedTaskStreamEvent,
  HubSubscriptionHandle,
  SessionRealtimeHub,
} from '../launcher/session-realtime-hub.js'
import {
  CORDISX_STREAM_AUTH_PREFIX,
  CORDISX_STREAM_PATHNAME,
  CORDISX_STREAM_SUBPROTOCOL,
  type CordisXStreamServerMessage,
  type CordisXStreamSubscribeAuth,
  type CordisXTaskStreamTarget,
  isValidTaskStreamSubscriptionId,
  isValidTaskStreamTarget,
} from '../platform-task-stream.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import type { ManagerWebOpenResult } from './manager-web-renderer-open.js'

const MAX_INCOMING_FRAME_BYTES = 64 * 1024
const DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET = 32
const DEFAULT_MAX_SOCKETS_PER_SESSION = 8
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
const TOKEN_PATTERN = /^[a-f0-9]{64}$/u
const AUTH_REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{1,96}$/u

export interface ManagerWebStreamSessionView {
  readonly id: string
  readonly deadline: number
  readonly controller: AbortController
  readonly rendererOpen?: Promise<ManagerWebOpenResult>
  readonly rendererChannels: readonly string[]
}

export type ManagerWebStreamAuthorizeRequest =
  | {
    readonly browserSessionId: string
    readonly kind: 'session'
    readonly target: CordisXTaskStreamTarget
    readonly auth?: CordisXStreamSubscribeAuth
  }
  | {
    readonly browserSessionId: string
    readonly kind: 'status'
    readonly auth?: CordisXStreamSubscribeAuth
  }

export type ManagerWebStreamAuthorizer = (
  request: ManagerWebStreamAuthorizeRequest,
) => Promise<boolean>

export interface AttachManagerWebStreamOptions {
  readonly server: Server
  readonly owner: ManagerOwner
  readonly hub: SessionRealtimeHub
  readonly getAuthority: (request?: IncomingMessage) => string
  readonly getManagerOrigin: (request?: IncomingMessage) => string
  readonly getSession: (token: string) => ManagerWebStreamSessionView | undefined
  readonly rendererGateway?: ManagerRendererGatewayProof
  readonly authorizeSubscription?: ManagerWebStreamAuthorizer
  readonly authorizePrincipal?: ManagerWebStreamAuthorizer
  readonly maxSubscriptionsPerSocket?: number
  readonly maxSocketsPerSession?: number
  readonly heartbeatIntervalMs?: number
  /** Optional sibling WebSocket pathnames on the same HTTP server to leave unhandled by this listener. */
  readonly ignorePathnames?: readonly string[]
  /** When true, compare `X-Forwarded-Host` (first hop) before `Host` against the resolved allowlisted authority. */
  readonly trustForwardedHost?: boolean
}

export type ManagerSessionTerminationReason =
  | 'AUTH_REVOKED'
  | 'ACCOUNT_DISABLED'
  | 'SHARE_REVOKED'
  | 'SHARE_EXPIRED'
  | 'LOGGED_OUT'
  | 'TERMINATED_BY_SERVER'

export interface ManagerWebStreamController {
  closeSession(token: string, reason?: ManagerSessionTerminationReason): void
  close(): Promise<void>
}

function closeFrameForTerminationReason(
  reason?: ManagerSessionTerminationReason,
): { readonly code: number; readonly reason: string } {
  switch (reason) {
    case 'SHARE_REVOKED':
      return { code: 4001, reason: 'share-revoked' }
    case 'SHARE_EXPIRED':
      return { code: 4001, reason: 'share-expired' }
    case 'ACCOUNT_DISABLED':
      return { code: 4001, reason: 'account-disabled' }
    case 'LOGGED_OUT':
      return { code: 4001, reason: 'logged-out' }
    case 'AUTH_REVOKED':
      return { code: 4001, reason: 'auth-revoked' }
    case 'TERMINATED_BY_SERVER':
      return { code: 4001, reason: 'terminated-by-server' }
    default:
      return { code: 4001, reason: 'session-revoked' }
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch { /* ignore write errors on closing sockets */ }
  socket.destroy()
}

function parseStreamSubprotocols(
  header: string | string[] | undefined,
): { readonly ok: true; readonly token: string } | { readonly ok: false } {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 512) return { ok: false }
  const protocols = raw.split(',').map(part => part.trim()).filter(Boolean)
  if (protocols.length === 0 || protocols.length > 4) return { ok: false }
  let hasStreamProtocol = false
  let authToken: string | undefined
  for (const proto of protocols) {
    if (proto === CORDISX_STREAM_SUBPROTOCOL) {
      hasStreamProtocol = true
      continue
    }
    if (proto.startsWith(CORDISX_STREAM_AUTH_PREFIX)) {
      if (authToken !== undefined) return { ok: false }
      const candidate = proto.slice(CORDISX_STREAM_AUTH_PREFIX.length)
      if (!TOKEN_PATTERN.test(candidate)) return { ok: false }
      authToken = candidate
      continue
    }
    return { ok: false }
  }
  if (!hasStreamProtocol || authToken === undefined) return { ok: false }
  return { ok: true, token: authToken }
}

function parseSubscribeAuth(value: unknown): CordisXStreamSubscribeAuth | undefined | null {
  if (value === undefined) return undefined
  const obj = asObject(value)
  if (!obj || Object.keys(obj).some(key => key !== 'token' && key !== 'authorizationRequestId')) return null
  if (typeof obj.token !== 'string' || !TOKEN_PATTERN.test(obj.token)) return null
  if (typeof obj.authorizationRequestId !== 'string' || !AUTH_REQUEST_ID_PATTERN.test(obj.authorizationRequestId)) {
    return null
  }
  return { token: obj.token, authorizationRequestId: obj.authorizationRequestId }
}

function sendFrame(ws: WebSocket, message: CordisXStreamServerMessage): void {
  if (ws.readyState !== WebSocket.OPEN) return
  try {
    ws.send(JSON.stringify(message))
  } catch { /* socket closing */ }
}

function rawDataToText(data: RawData): string | undefined {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return undefined
}

async function authorizeViaPlatformTasks(input: {
  readonly owner: ManagerOwner
  readonly gateway: ManagerRendererGatewayProof
  readonly session: ManagerWebStreamSessionView
  readonly handle: Exclude<ManagerWebOpenResult, string>
  readonly request: ManagerWebStreamAuthorizeRequest
}): Promise<boolean> {
  const { auth } = input.request
  if (!auth) return false
  const requestId = `stream-${randomUUID()}`
  const payload = input.request.kind === 'session'
    ? JSON.stringify({
      version: 1,
      requestId,
      token: auth.token,
      authorizationRequestId: auth.authorizationRequestId,
      operation: 'read',
      input: {
        session: {
          providerId: input.request.target.providerId,
          remoteSessionId: input.request.target.sessionId,
        },
        limit: 1,
      },
    })
    : JSON.stringify({
      version: 1,
      requestId,
      token: auth.token,
      authorizationRequestId: auth.authorizationRequestId,
      operation: 'list',
      input: { limit: 1 },
    })
  const operation: PluginManagementRpcOperation = {
    kind: 'manager-renderer',
    action: 'call',
    gateway: input.gateway,
    browserSessionId: input.session.id,
    handle: input.handle,
    channel: 'platform-tasks',
    payload,
  }
  let rpcResult = asObject(
    await input.owner.request(operation, { signal: input.session.controller.signal }).catch(() => undefined),
  )
  if (rpcResult?.status === 'busy' && !input.session.controller.signal.aborted) {
    await new Promise<void>(resolve => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        input.session.controller.signal.removeEventListener('abort', onAbort)
        resolve()
      }, 100)
      input.session.controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    if (input.session.controller.signal.aborted) return false
    rpcResult = asObject(
      await input.owner.request(operation, { signal: input.session.controller.signal }).catch(() => undefined),
    )
  }
  if (rpcResult?.status !== 'ok') return false
  const envelope = asObject(rpcResult.value)
  if (!envelope || envelope.requestId !== requestId || envelope.ok !== true) return false
  const platformResult = asObject(envelope.value)
  if (!platformResult || typeof platformResult.ok !== 'boolean') return false
  if (platformResult.ok === true) return true
  const error = asObject(platformResult.error)
  // `task-not-found` is returned only after full principal/policy/scope verification succeeded.
  return input.request.kind === 'session' && error?.code === 'task-not-found'
}

/**
 * Attach the authenticated `/api/renderer/stream` WebSocket endpoint to the Manager Web HTTP server.
 * Fail-closed on path, query-string tokens, Host, Origin, subprotocol auth, and target authorization.
 */
export function attachManagerWebStream(options: AttachManagerWebStreamOptions): ManagerWebStreamController {
  const maxSubs = Math.max(1, options.maxSubscriptionsPerSocket ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET)
  const maxSockets = Math.max(1, options.maxSocketsPerSession ?? DEFAULT_MAX_SOCKETS_PER_SESSION)
  const heartbeatIntervalMs = Math.max(250, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS)
  const socketsByToken = new Map<string, Set<WebSocket>>()
  let closed = false

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_INCOMING_FRAME_BYTES,
    handleProtocols: protocols => protocols.has(CORDISX_STREAM_SUBPROTOCOL) ? CORDISX_STREAM_SUBPROTOCOL : false,
  })

  const isSessionActive = (token: string, expected: ManagerWebStreamSessionView): boolean =>
    !closed && options.getSession(token) === expected && expected.deadline > Date.now()
    && !expected.controller.signal.aborted

  const closeSocketSet = (sockets: Set<WebSocket>, code: number, reason: string) => {
    for (const ws of [...sockets]) {
      try {
        ws.close(code, reason)
      } catch {
        try {
          ws.terminate()
        } catch { /* ignore */ }
      }
    }
    sockets.clear()
  }

  const handleConnection = (ws: WebSocket, token: string, session: ManagerWebStreamSessionView) => {
    const activeSubs = new Map<string, HubSubscriptionHandle>()
    const subGenerations = new Map<string, number>()
    let alive = true
    let socketClosed = false

    const set = socketsByToken.get(token) ?? new Set<WebSocket>()
    set.add(ws)
    socketsByToken.set(token, set)

    const cleanup = () => {
      if (socketClosed) return
      socketClosed = true
      clearInterval(heartbeat)
      for (const sub of activeSubs.values()) sub.unsubscribe()
      activeSubs.clear()
      subGenerations.clear()
      const currentSet = socketsByToken.get(token)
      if (currentSet) {
        currentSet.delete(ws)
        if (currentSet.size === 0) socketsByToken.delete(token)
      }
    }

    const heartbeat = setInterval(() => {
      if (socketClosed) return
      if (!isSessionActive(token, session)) {
        try {
          ws.close(4001, 'session-revoked')
        } catch {
          ws.terminate()
        }
        return
      }
      if (!alive) {
        ws.terminate()
        return
      }
      alive = false
      try {
        ws.ping()
      } catch {
        ws.terminate()
      }
    }, heartbeatIntervalMs)
    heartbeat.unref()

    ws.on('pong', () => {
      alive = true
    })

    const onSessionAbort = () => {
      if (socketClosed) return
      try {
        ws.close(4001, 'session-revoked')
      } catch {
        ws.terminate()
      }
    }
    session.controller.signal.addEventListener('abort', onSessionAbort, { once: true })

    ws.once('close', () => {
      session.controller.signal.removeEventListener('abort', onSessionAbort)
      cleanup()
    })
    ws.once('error', () => {
      session.controller.signal.removeEventListener('abort', onSessionAbort)
      cleanup()
    })

    const handleSubscribe = async (msg: Record<string, unknown>) => {
      const subscriptionId = msg.subscriptionId
      if (!isValidTaskStreamSubscriptionId(subscriptionId)) {
        return sendFrame(ws, { type: 'error', code: 'invalid-request', message: 'Invalid subscriptionId' })
      }
      const kind = msg.kind
      if (kind !== 'session' && kind !== 'status') {
        return sendFrame(ws, { type: 'error', subscriptionId, code: 'invalid-request', message: 'Invalid kind' })
      }
      if (msg.lastSeq !== undefined && (!Number.isSafeInteger(msg.lastSeq) || (msg.lastSeq as number) < 0)) {
        return sendFrame(ws, { type: 'error', subscriptionId, code: 'invalid-request', message: 'Invalid lastSeq' })
      }
      const lastSeq = msg.lastSeq as number | undefined
      const auth = parseSubscribeAuth(msg.auth)
      if (auth === null) {
        return sendFrame(ws, { type: 'error', subscriptionId, code: 'invalid-request', message: 'Invalid auth' })
      }
      let target: CordisXTaskStreamTarget | undefined
      if (kind === 'session') {
        if (!isValidTaskStreamTarget(msg.target)) {
          return sendFrame(ws, { type: 'error', subscriptionId, code: 'invalid-request', message: 'Invalid target' })
        }
        target = msg.target
      }
      if (!activeSubs.has(subscriptionId) && activeSubs.size >= maxSubs) {
        return sendFrame(ws, {
          type: 'error',
          subscriptionId,
          code: 'subscription-limit',
          message: `Maximum of ${maxSubs} active subscriptions per socket exceeded`,
        })
      }
      if (!isSessionActive(token, session) || socketClosed) return

      const generation = (subGenerations.get(subscriptionId) ?? 0) + 1
      subGenerations.set(subscriptionId, generation)

      const authRequest: ManagerWebStreamAuthorizeRequest = kind === 'session'
        ? { browserSessionId: session.id, kind: 'session', target: target!, ...(auth ? { auth } : {}) }
        : { browserSessionId: session.id, kind: 'status', ...(auth ? { auth } : {}) }

      let authorized = false
      const principalAllowed = options.authorizePrincipal
        ? await options.authorizePrincipal(authRequest).catch(() => false)
        : true
      if (!principalAllowed) {
        authorized = false
      } else if (options.authorizeSubscription) {
        authorized = await options.authorizeSubscription(authRequest).catch(() => false)
      } else if (
        options.rendererGateway !== undefined
        && session.rendererOpen !== undefined
        && session.rendererChannels.includes('platform-tasks')
      ) {
        const handle = await session.rendererOpen.catch(() => 'renderer-unavailable' as const)
        if (typeof handle !== 'string' && isSessionActive(token, session)) {
          authorized = await authorizeViaPlatformTasks({
            owner: options.owner,
            gateway: options.rendererGateway,
            session,
            handle,
            request: authRequest,
          })
        }
      }

      if (socketClosed || !isSessionActive(token, session)) return
      if (subGenerations.get(subscriptionId) !== generation) return

      if (!authorized) {
        return sendFrame(ws, {
          type: 'error',
          subscriptionId,
          code: 'permission-denied',
          message: 'Not authorized to subscribe to this stream target',
        })
      }

      activeSubs.get(subscriptionId)?.unsubscribe()
      let flushedSeq = -1
      const pendingLive: BufferedTaskStreamEvent[] = []
      let ready = false

      const forwardLive = (entry: BufferedTaskStreamEvent) => {
        if (socketClosed) return
        if (!ready) {
          pendingLive.push(entry)
          return
        }
        if (entry.seq <= flushedSeq) return
        flushedSeq = entry.seq
        sendFrame(ws, { type: 'event', subscriptionId, seq: entry.seq, event: entry.event })
      }

      const handle = kind === 'session'
        ? options.hub.subscribeSession(target!, forwardLive, lastSeq === undefined ? {} : { lastSeq })
        : options.hub.subscribeStatus(forwardLive, lastSeq === undefined ? {} : { lastSeq })
      activeSubs.set(subscriptionId, handle)

      sendFrame(ws, { type: 'subscribed', subscriptionId, seq: handle.seq })
      if (handle.resyncReason !== undefined) {
        flushedSeq = handle.seq
        sendFrame(ws, { type: 'resync', subscriptionId, seq: handle.seq, reason: handle.resyncReason })
      } else {
        for (const item of handle.replay) {
          sendFrame(ws, { type: 'event', subscriptionId, seq: item.seq, event: item.event })
          if (item.seq > flushedSeq) flushedSeq = item.seq
        }
        if (handle.seq > flushedSeq) flushedSeq = handle.seq
      }
      ready = true
      for (const item of pendingLive) {
        if (item.seq > flushedSeq) {
          flushedSeq = item.seq
          sendFrame(ws, { type: 'event', subscriptionId, seq: item.seq, event: item.event })
        }
      }
      pendingLive.length = 0
    }

    ws.on('message', (data, isBinary) => {
      alive = true
      if (socketClosed || !isSessionActive(token, session)) {
        try {
          ws.close(4001, 'session-revoked')
        } catch {
          ws.terminate()
        }
        return
      }
      if (isBinary) {
        sendFrame(ws, { type: 'error', code: 'invalid-frame', message: 'Binary frames are not supported' })
        return
      }
      const text = rawDataToText(data)
      if (text === undefined) {
        sendFrame(ws, { type: 'error', code: 'invalid-frame', message: 'Invalid UTF-8 frame' })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        sendFrame(ws, { type: 'error', code: 'invalid-frame', message: 'Malformed JSON frame' })
        return
      }
      const msg = asObject(parsed)
      if (!msg || typeof msg.type !== 'string') {
        sendFrame(ws, { type: 'error', code: 'invalid-frame', message: 'Expected object with string type' })
        return
      }
      if (msg.type === 'ping') {
        const ts = typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : Date.now()
        sendFrame(ws, { type: 'pong', ts })
        return
      }
      if (msg.type === 'unsubscribe') {
        if (!isValidTaskStreamSubscriptionId(msg.subscriptionId)) {
          sendFrame(ws, { type: 'error', code: 'invalid-request', message: 'Invalid subscriptionId' })
          return
        }
        subGenerations.set(msg.subscriptionId, (subGenerations.get(msg.subscriptionId) ?? 0) + 1)
        const existing = activeSubs.get(msg.subscriptionId)
        if (existing) {
          existing.unsubscribe()
          activeSubs.delete(msg.subscriptionId)
        }
        return
      }
      if (msg.type === 'subscribe') {
        void handleSubscribe(msg).catch(() => {
          if (!socketClosed) {
            sendFrame(ws, {
              type: 'error',
              ...(typeof msg.subscriptionId === 'string' ? { subscriptionId: msg.subscriptionId } : {}),
              code: 'subscribe-failed',
              message: 'Subscription failed',
            })
          }
        })
        return
      }
      sendFrame(ws, { type: 'error', code: 'unsupported-type', message: `Unsupported message type: ${msg.type}` })
    })
  }

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (options.ignorePathnames && options.ignorePathnames.length > 0) {
      try {
        const preUrl = new URL(request.url ?? '', 'http://127.0.0.1')
        if (options.ignorePathnames.includes(preUrl.pathname)) return
      } catch {
        // Fall through to standard validation below.
      }
    }
    void (async () => {
      if (closed) return rejectUpgrade(socket, 503, 'Service Unavailable')
      const authority = options.getAuthority(request)
      const managerOrigin = options.getManagerOrigin(request)
      if (!authority || !managerOrigin) return rejectUpgrade(socket, 503, 'Service Unavailable')

      const forwardedHostHeader = options.trustForwardedHost ? request.headers['x-forwarded-host'] : undefined
      const firstForwardedHost = (Array.isArray(forwardedHostHeader) ? forwardedHostHeader[0] : forwardedHostHeader)
        ?.split(',')[0]?.trim().toLowerCase()
      const incomingHost = options.trustForwardedHost
        ? (firstForwardedHost || request.headers.host?.trim().toLowerCase())
        : request.headers.host
      const expectedAuthority = options.trustForwardedHost ? authority.toLowerCase() : authority
      if (incomingHost !== expectedAuthority) {
        return rejectUpgrade(socket, 403, 'Forbidden')
      }
      const origin = request.headers.origin
      if (typeof origin !== 'string' || origin !== managerOrigin) {
        return rejectUpgrade(socket, 403, 'Forbidden')
      }

      const rawTarget = request.url ?? ''
      if (rawTarget.length > 2048 || !rawTarget.startsWith('/') || rawTarget.startsWith('//')) {
        return rejectUpgrade(socket, 400, 'Bad Request')
      }
      let url: URL
      try {
        url = new URL(rawTarget, managerOrigin)
      } catch {
        return rejectUpgrade(socket, 400, 'Bad Request')
      }
      if (url.origin !== managerOrigin || url.pathname !== CORDISX_STREAM_PATHNAME) {
        return rejectUpgrade(socket, 404, 'Not Found')
      }
      // Explicitly forbid query parameters (including ?token=...) on the stream upgrade URL.
      if (url.search !== '' || rawTarget !== CORDISX_STREAM_PATHNAME) {
        return rejectUpgrade(socket, 401, 'Unauthorized')
      }

      const auth = parseStreamSubprotocols(request.headers['sec-websocket-protocol'])
      if (!auth.ok) {
        return rejectUpgrade(socket, 401, 'Unauthorized')
      }
      const session = options.getSession(auth.token)
      if (!session || !isSessionActive(auth.token, session)) {
        return rejectUpgrade(socket, 401, 'Unauthorized')
      }
      if ((socketsByToken.get(auth.token)?.size ?? 0) >= maxSockets) {
        return rejectUpgrade(socket, 429, 'Too Many Requests')
      }
      const current = await options.owner.isCurrent().catch(() => false)
      if (!current || !isSessionActive(auth.token, session) || socket.destroyed) {
        return rejectUpgrade(socket, 401, 'Unauthorized')
      }

      wss.handleUpgrade(request, socket, head, ws => {
        if (!isSessionActive(auth.token, session)) {
          try {
            ws.close(4001, 'session-revoked')
          } catch {
            ws.terminate()
          }
          return
        }
        handleConnection(ws, auth.token, session)
      })
    })().catch(() => rejectUpgrade(socket, 500, 'Internal Server Error'))
  }

  options.server.on('upgrade', onUpgrade)

  return {
    closeSession(token: string, reason?: ManagerSessionTerminationReason) {
      const set = socketsByToken.get(token)
      if (!set) return
      socketsByToken.delete(token)
      const frame = closeFrameForTerminationReason(reason)
      closeSocketSet(set, frame.code, frame.reason)
    },
    async close() {
      if (closed) return
      closed = true
      options.server.off('upgrade', onUpgrade)
      for (const set of socketsByToken.values()) {
        closeSocketSet(set, 1001, 'server-shutdown')
      }
      socketsByToken.clear()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}
