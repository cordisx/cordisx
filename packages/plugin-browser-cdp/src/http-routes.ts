import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import type { BrowserLightInteractAction, BrowserProfile, ViewportBox } from './types.js'
import type { ScreencastHandle } from './cdp-client.js'
import type { SafeBrowserCursor } from './cursor-utils.js'
import { authorizeBrowserCapability, type BrowserPolicyLike, type BrowserPrincipalLike } from './rbac.js'
import type { BrowserCdpSessionService } from './session-service.js'

export const BROWSER_CDP_API_PREFIX = '/api/browser-cdp'
export const BROWSER_CDP_WS_PATH = '/api/browser-cdp/stream'

const MAX_BODY_BYTES = 256 * 1024

export interface BrowserCdpHttpRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: BrowserPrincipalLike
  readonly policy: BrowserPolicyLike
  readonly service: BrowserCdpSessionService
}

export interface BrowserCdpWsUpgradeAuthResult {
  readonly principal: BrowserPrincipalLike
  readonly policy: BrowserPolicyLike
}

export interface AttachBrowserCdpWebSocketOptions {
  readonly server: Server
  readonly service: BrowserCdpSessionService
  readonly authenticateUpgrade: (
    request: IncomingMessage,
    url: URL,
  ) => Promise<BrowserCdpWsUpgradeAuthResult | undefined>
}

export interface BrowserCdpWebSocketController {
  close(): Promise<void>
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded) return
  const encoded = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(encoded)
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.byteLength
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Request payload exceeds maximum allowed size') as Error & { status: number; code: string }
      err.status = 413
      err.code = 'PAYLOAD_TOO_LARGE'
      throw err
    }
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('JSON body must be an object') as Error & { status: number; code: string }
    err.status = 400
    err.code = 'INVALID_JSON_OBJECT'
    throw err
  }
  return parsed as Record<string, unknown>
}

function requireCapability(
  response: ServerResponse,
  policy: BrowserPolicyLike,
  capability: 'view' | 'comment' | 'interact' | 'manage-profiles' | 'launch-privileged' | 'manage-platform',
): boolean {
  const decision = authorizeBrowserCapability(policy, capability)
  if (!decision.allowed) {
    sendJson(response, 403, {
      error: 'FORBIDDEN',
      requiredScope: decision.requiredScope,
      reason: decision.reason,
    })
    return false
  }
  return true
}

function extractActionContext(
  request: IncomingMessage,
  body: Record<string, unknown>,
  accountId: string,
): { readonly conversationId?: string; readonly paneId?: string; readonly accountId: string } {
  const headerConv = request.headers['x-cordisx-conversation-id']
  const headerPane = request.headers['x-cordisx-pane-id']
  const conversationId = typeof body.conversationId === 'string' && body.conversationId.trim()
    ? body.conversationId.trim()
    : typeof headerConv === 'string' && headerConv.trim()
    ? headerConv.trim()
    : undefined
  const paneId = typeof body.paneId === 'string' && body.paneId.trim()
    ? body.paneId.trim()
    : typeof headerPane === 'string' && headerPane.trim()
    ? headerPane.trim()
    : undefined
  return { ...(conversationId ? { conversationId } : {}), ...(paneId ? { paneId } : {}), accountId }
}

function handleError(response: ServerResponse, error: unknown): void {
  const typed = error as { status?: number; code?: string; message?: string }
  const status = typeof typed?.status === 'number' ? typed.status : 500
  const code = typeof typed?.code === 'string' ? typed.code : 'BROWSER_CDP_ERROR'
  const message = typeof typed?.message === 'string' ? typed.message : 'Unexpected browser CDP error'
  sendJson(response, status, { error: code, message })
}

/**
 * Authenticated HTTP route handler for `/api/browser-cdp/*`.
 * Enforces CordisX RBAC on every endpoint and NEVER returns raw CDP WebSocket URLs or local ports.
 */
export async function handleBrowserCdpHttpRequest(context: BrowserCdpHttpRouteContext): Promise<boolean> {
  const { request, response, url, principal, policy, service } = context
  if (!url.pathname.startsWith(BROWSER_CDP_API_PREFIX)) return false
  if (url.pathname === BROWSER_CDP_WS_PATH) return false

  const method = request.method ?? 'GET'
  const subPath = url.pathname.slice(BROWSER_CDP_API_PREFIX.length) || '/'

  try {
    // 1. Profiles CRUD (3-layer: defaults / platform / user)
    if (subPath === '/profiles' && method === 'GET') {
      if (!requireCapability(response, policy, 'view')) return true
      const resolved = await service.profileStore.resolveForAccount(principal.accountId, policy)
      sendJson(response, 200, {
        profiles: resolved.profiles,
        lockedIds: resolved.lockedIds,
        canManagePlatform: resolved.canManagePlatform,
        canLaunchPrivileged: resolved.canLaunchPrivileged,
        canManageProfiles: authorizeBrowserCapability(policy, 'manage-profiles').allowed,
        canComment: authorizeBrowserCapability(policy, 'comment').allowed,
        canInteract: authorizeBrowserCapability(policy, 'interact').allowed,
        meshAttached: service.meshBridge.isMeshAttached,
        localNodeId: service.meshBridge.localNodeId,
      })
      return true
    }

    const profileMatch = /^\/profiles\/([^/]+)$/u.exec(subPath)
    if (profileMatch) {
      const profileId = decodeURIComponent(profileMatch[1]!)
      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(request)
        const layer = body.layer === 'platform' ? 'platform' : 'user'
        const locked = typeof body.locked === 'boolean' ? body.locked : undefined
        const rawProfile = (body.profile && typeof body.profile === 'object' ? body.profile : body) as Partial<
          BrowserProfile
        >
        const result = await service.profileStore.upsertProfile({
          accountId: principal.accountId,
          layer,
          profile: { ...rawProfile, id: profileId },
          locked,
          policy,
        })
        if (!result.ok) {
          sendJson(response, result.status, { error: result.error, message: result.message })
          return true
        }
        sendJson(response, 200, { profile: result.profile })
        return true
      }
      if (method === 'DELETE') {
        const layer = url.searchParams.get('layer') === 'platform' ? 'platform' : 'user'
        const result = await service.profileStore.deleteProfile({
          accountId: principal.accountId,
          layer,
          profileId,
          policy,
        })
        if (!result.ok) {
          sendJson(response, result.status, { error: result.error })
          return true
        }
        sendJson(response, 200, { deleted: true, id: profileId })
        return true
      }
    }

    const lockMatch = /^\/profiles\/([^/]+)\/lock$/u.exec(subPath)
    if (lockMatch && method === 'POST') {
      const profileId = decodeURIComponent(lockMatch[1]!)
      const body = await readJsonBody(request)
      const result = await service.profileStore.setPlatformLock({
        profileId,
        locked: Boolean(body.locked),
        policy,
      })
      if (!result.ok) {
        sendJson(response, result.status, { error: result.error })
        return true
      }
      sendJson(response, 200, { id: profileId, locked: Boolean(body.locked) })
      return true
    }

    // 2. Mode 1a Auto-Discover running Chrome endpoints & Already-Open Windows
    if (subPath === '/discover' && (method === 'POST' || method === 'GET')) {
      if (!requireCapability(response, policy, 'view')) return true
      const body = method === 'POST' ? await readJsonBody(request) : {}
      const probePorts = Array.isArray(body.probePorts)
        ? body.probePorts.map(Number).filter(n => Number.isInteger(n) && n >= 1024 && n <= 65535)
        : undefined
      const endpoints = await service.discoverLocalBrowsers({ probePorts })
      sendJson(response, 200, { endpoints })
      return true
    }

    if (subPath === '/open-windows' && method === 'GET') {
      if (!requireCapability(response, policy, 'view')) return true
      const windows = await service.listOpenWindows({ accountId: principal.accountId, policy })
      sendJson(response, 200, { windows })
      return true
    }

    // 3. Sessions lifecycle
    if (subPath === '/sessions' && method === 'GET') {
      if (!requireCapability(response, policy, 'view')) return true
      sendJson(response, 200, {
        sessions: service.listSessions(),
        meshEndpoints: service.meshBridge.listRegisteredEndpoints(),
      })
      return true
    }

    if (subPath === '/sessions' && method === 'POST') {
      if (!requireCapability(response, policy, 'view')) return true
      const body = await readJsonBody(request)
      const initialUrl = typeof body.initialUrl === 'string' && body.initialUrl.trim()
        ? body.initialUrl.trim()
        : undefined
      if (initialUrl && !requireCapability(response, policy, 'interact')) return true
      const actionCtx = extractActionContext(request, body, principal.accountId)
      const session = await service.startSession({
        accountId: principal.accountId,
        policy,
        profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
        discoveredEndpointId: typeof body.discoveredEndpointId === 'string' ? body.discoveredEndpointId : undefined,
        initialUrl,
        conversationId: actionCtx.conversationId,
        paneId: actionCtx.paneId,
        passive: body.passive === true,
        forceRetry: body.forceRetry === true,
      })
      sendJson(response, 201, { session })
      return true
    }

    const sessionBaseMatch = /^\/sessions\/([^/]+)$/u.exec(subPath)
    if (sessionBaseMatch) {
      const sessionId = decodeURIComponent(sessionBaseMatch[1]!)
      if (method === 'GET') {
        if (!requireCapability(response, policy, 'view')) return true
        const session = service.getSessionSummary(sessionId)
        if (!session) {
          sendJson(response, 404, { error: 'SESSION_NOT_FOUND' })
          return true
        }
        sendJson(response, 200, { session })
        return true
      }
      if (method === 'DELETE') {
        if (!requireCapability(response, policy, 'view')) return true
        const stopped = await service.stopSession(sessionId)
        sendJson(response, stopped ? 200 : 404, { stopped, sessionId })
        return true
      }
    }

    // 4. Target / Tab management
    const targetsMatch = /^\/sessions\/([^/]+)\/targets$/u.exec(subPath)
    if (targetsMatch) {
      const sessionId = decodeURIComponent(targetsMatch[1]!)
      if (method === 'GET') {
        if (!requireCapability(response, policy, 'view')) return true
        const targets = await service.listTargets(sessionId)
        sendJson(response, 200, { targets })
        return true
      }
      if (method === 'POST') {
        if (!requireCapability(response, policy, 'interact')) return true
        const body = await readJsonBody(request)
        const targets = await service.createTarget(sessionId, typeof body.url === 'string' ? body.url : 'about:blank')
        sendJson(response, 201, { targets })
        return true
      }
    }

    const activateMatch = /^\/sessions\/([^/]+)\/targets\/([^/]+)\/activate$/u.exec(subPath)
    if (activateMatch && method === 'POST') {
      if (!requireCapability(response, policy, 'interact')) return true
      const targets = await service.activateTarget(
        decodeURIComponent(activateMatch[1]!),
        decodeURIComponent(activateMatch[2]!),
      )
      sendJson(response, 200, { targets })
      return true
    }

    const targetItemMatch = /^\/sessions\/([^/]+)\/targets\/([^/]+)$/u.exec(subPath)
    if (targetItemMatch && method === 'DELETE') {
      if (!requireCapability(response, policy, 'interact')) return true
      const targets = await service.closeTarget(
        decodeURIComponent(targetItemMatch[1]!),
        decodeURIComponent(targetItemMatch[2]!),
      )
      sendJson(response, 200, { targets })
      return true
    }

    // 5. Navigation & Viewport
    const navMatch = /^\/sessions\/([^/]+)\/navigate$/u.exec(subPath)
    if (navMatch && method === 'POST') {
      if (!requireCapability(response, policy, 'interact')) return true
      const body = await readJsonBody(request)
      const action = body.action === 'back' || body.action === 'forward' || body.action === 'reload'
        ? body.action
        : 'goto'
      const result = await service.navigate(decodeURIComponent(navMatch[1]!), {
        action,
        url: typeof body.url === 'string' ? body.url : undefined,
        targetId: typeof body.targetId === 'string' ? body.targetId : undefined,
        context: extractActionContext(request, body, principal.accountId),
      })
      sendJson(response, 200, result)
      return true
    }

    const viewportMatch = /^\/sessions\/([^/]+)\/viewport$/u.exec(subPath)
    if (viewportMatch && method === 'POST') {
      if (!requireCapability(response, policy, 'view')) return true
      const body = await readJsonBody(request)
      const mode = body.mode === 'native' ? 'native' : 'fit-pane'
      const result = await service.setViewport(decodeURIComponent(viewportMatch[1]!), {
        mode,
        width: typeof body.width === 'number' ? body.width : undefined,
        height: typeof body.height === 'number' ? body.height : undefined,
        deviceScaleFactor: typeof body.deviceScaleFactor === 'number' ? body.deviceScaleFactor : undefined,
        pageScaleFactor: typeof body.pageScaleFactor === 'number' ? body.pageScaleFactor : undefined,
        targetId: typeof body.targetId === 'string' ? body.targetId : undefined,
      })
      sendJson(response, 200, { ok: true, mode: result.mode })
      return true
    }

    const faviconMatch = /^\/sessions\/([^/]+)\/favicon$/u.exec(subPath)
    if (faviconMatch && method === 'GET') {
      if (!requireCapability(response, policy, 'view')) return true
      const targetId = url.searchParams.get('targetId')?.trim() || undefined
      const result = await service.getFavicon(decodeURIComponent(faviconMatch[1]!), { targetId })
      sendJson(response, 200, result)
      return true
    }

    const thumbnailMatch = /^\/sessions\/([^/]+)\/thumbnail$/u.exec(subPath)
    if (thumbnailMatch && method === 'GET') {
      if (!requireCapability(response, policy, 'view')) return true
      const targetId = url.searchParams.get('targetId')?.trim() || undefined
      const result = await service.getThumbnail(decodeURIComponent(thumbnailMatch[1]!), { targetId })
      sendJson(response, 200, result)
      return true
    }

    // 6. Review & DOM Commenting (Inspect + Screenshot)
    const inspectMatch = /^\/sessions\/([^/]+)\/inspect$/u.exec(subPath)
    if (inspectMatch && method === 'POST') {
      if (!requireCapability(response, policy, 'comment')) return true
      const body = await readJsonBody(request)
      const result = await service.inspect(decodeURIComponent(inspectMatch[1]!), {
        x: Number(body.x ?? 0),
        y: Number(body.y ?? 0),
        targetId: typeof body.targetId === 'string' ? body.targetId : undefined,
        context: extractActionContext(request, body, principal.accountId),
      })
      sendJson(response, 200, { inspected: result })
      return true
    }

    const screenshotMatch = /^\/sessions\/([^/]+)\/screenshot$/u.exec(subPath)
    if (screenshotMatch && method === 'POST') {
      if (!requireCapability(response, policy, 'comment')) return true
      const body = await readJsonBody(request)
      const box = body.box && typeof body.box === 'object' ? (body.box as ViewportBox) : undefined
      const format = body.format === 'jpeg' || body.format === 'webp' ? body.format : 'png'
      const screenshot = await service.screenshot(decodeURIComponent(screenshotMatch[1]!), {
        box,
        format,
        targetId: typeof body.targetId === 'string' ? body.targetId : undefined,
        context: extractActionContext(request, body, principal.accountId),
      })
      sendJson(response, 200, { screenshot })
      return true
    }

    // 7. Light Interaction
    const interactMatch = /^\/sessions\/([^/]+)\/interact$/u.exec(subPath)
    if (interactMatch && method === 'POST') {
      if (!requireCapability(response, policy, 'interact')) return true
      const body = await readJsonBody(request)
      const action = body.action as BrowserLightInteractAction | undefined
      if (!action || typeof action !== 'object' || typeof action.kind !== 'string') {
        sendJson(response, 400, { error: 'INVALID_INTERACT_ACTION' })
        return true
      }
      await service.interact(
        decodeURIComponent(interactMatch[1]!),
        action,
        typeof body.targetId === 'string' ? body.targetId : undefined,
        extractActionContext(request, body, principal.accountId),
      )
      sendJson(response, 200, { ok: true })
      return true
    }

    // 8. Remote Mesh node forwarding hook
    const remoteMatch = /^\/remote\/([^/]+)\/invoke$/u.exec(subPath)
    if (remoteMatch && method === 'POST') {
      const body = await readJsonBody(request)
      const action = typeof body.action === 'string' ? body.action : ''
      const requiredCap = action === 'inspect-point' || action === 'screenshot'
        ? 'comment'
        : action === 'list-sessions' || action === 'list-targets'
        ? 'view'
        : 'interact'
      if (!requireCapability(response, policy, requiredCap)) return true
      const result = await service.meshBridge.invokeRemoteBrowser({
        nodeId: decodeURIComponent(remoteMatch[1]!),
        action,
        params: (body.params && typeof body.params === 'object' ? body.params : {}) as Readonly<
          Record<string, unknown>
        >,
      })
      sendJson(response, 200, { result })
      return true
    }

    sendJson(response, 404, { error: 'NOT_FOUND' })
    return true
  } catch (error) {
    handleError(response, error)
    return true
  }
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch { /* ignore */ }
  socket.destroy()
}

/**
 * Attach authenticated WebSocket screencast streaming on `/api/browser-cdp/stream`.
 * Proxies `Page.startScreencast` frames over WS with backpressure so raw CDP ports
 * are never exposed to the browser frontend.
 */
export function attachBrowserCdpWebSocket(
  options: AttachBrowserCdpWebSocketOptions,
): BrowserCdpWebSocketController {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  const activeSockets = new Set<WebSocket>()

  const onUpgrade = async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = request.url ?? '/'
    let parsed: URL
    try {
      parsed = new URL(rawUrl, 'http://127.0.0.1')
    } catch {
      return
    }
    if (parsed.pathname !== BROWSER_CDP_WS_PATH) return

    const auth = await options.authenticateUpgrade(request, parsed).catch(() => undefined)
    if (!auth) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    if (!authorizeBrowserCapability(auth.policy, 'view').allowed) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }

    const sessionId = parsed.searchParams.get('sessionId')?.trim()
    if (!sessionId || !options.service.getSessionSummary(sessionId)) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    const targetId = parsed.searchParams.get('targetId')?.trim() || undefined
    const initialMode = parsed.searchParams.get('mode') === 'native' ? 'native' : 'fit-pane'
    const initialWidth = Number(parsed.searchParams.get('width') ?? 1280) || 1280
    const initialHeight = Number(parsed.searchParams.get('height') ?? 800) || 800
    const initialDpr = Math.max(1, Math.min(3, Number(parsed.searchParams.get('dpr') ?? 1) || 1))

    wss.handleUpgrade(request, socket, head, ws => {
      activeSockets.add(ws)
      let screencast: ScreencastHandle | undefined
      let currentTargetId = targetId
      let closed = false
      let streamGeneration = 0
      let streamQueue: Promise<void> = Promise.resolve()
      let unregisterRebinder = () => {}
      let lastSentCursor: SafeBrowserCursor = 'default'
      let hoverInFlight = false
      let pendingHover: { readonly x: number; readonly y: number; readonly targetId?: string | undefined } | undefined
      const canInteract = authorizeBrowserCapability(auth.policy, 'interact').allowed

      const sendCursorIfChanged = (cursor: SafeBrowserCursor) => {
        if (closed || ws.readyState !== WebSocket.OPEN) return
        if (cursor === lastSentCursor) return
        lastSentCursor = cursor
        ws.send(JSON.stringify({ type: 'cursor', cursor }))
      }

      const drainPendingHover = () => {
        if (closed || hoverInFlight || !pendingHover) return
        const next = pendingHover
        pendingHover = undefined
        hoverInFlight = true
        void options.service
          .hoverAndResolveCursor(sessionId, {
            x: next.x,
            y: next.y,
            targetId: next.targetId ?? currentTargetId,
            dispatchMouseMove: canInteract,
          })
          .then(cursor => {
            sendCursorIfChanged(cursor)
          })
          .catch(() => {})
          .finally(() => {
            hoverInFlight = false
            if (!closed && pendingHover) {
              drainPendingHover()
            }
          })
      }

      const enqueueStreamOp = (op: () => Promise<void>): Promise<void> => {
        const next = streamQueue.then(op, op)
        streamQueue = next.catch(() => {})
        return next
      }

      const startStream = (opts: {
        readonly targetId?: string | undefined
        readonly maxWidth?: number | undefined
        readonly maxHeight?: number | undefined
        readonly viewportWidth?: number | undefined
        readonly viewportHeight?: number | undefined
        readonly immediateCapture?: boolean | undefined
        readonly resetMetrics?: boolean | undefined
      }): Promise<void> => {
        const myGen = ++streamGeneration
        return enqueueStreamOp(async () => {
          if (closed || myGen !== streamGeneration) return
          currentTargetId = opts.targetId ?? currentTargetId
          const previous = screencast
          screencast = undefined
          if (previous) {
            await previous.stop().catch(() => {})
          }
          if (closed || myGen !== streamGeneration) return
          const handle = await options.service.startScreencast(
            sessionId,
            async frame => {
              if (closed || ws.readyState !== WebSocket.OPEN) return
              await new Promise<void>(resolve => {
                ws.send(JSON.stringify({ type: 'frame', frame }), () => resolve())
              })
            },
            {
              targetId: currentTargetId,
              format: 'jpeg',
              quality: 72,
              ...(opts.maxWidth ? { maxWidth: opts.maxWidth } : {}),
              ...(opts.maxHeight ? { maxHeight: opts.maxHeight } : {}),
              ...(opts.viewportWidth ? { viewportWidth: opts.viewportWidth } : {}),
              ...(opts.viewportHeight ? { viewportHeight: opts.viewportHeight } : {}),
            },
          )
          if (closed || myGen !== streamGeneration) {
            await handle.stop().catch(() => {})
            return
          }
          screencast = handle
          if (opts.immediateCapture) {
            void handle
              .captureNow({
                viewportWidth: opts.viewportWidth,
                viewportHeight: opts.viewportHeight,
                resetMetrics: opts.resetMetrics,
              })
              .catch(() => {})
          }
        })
      }

      void (async () => {
        if (initialMode === 'fit-pane' && initialWidth >= 320 && initialHeight >= 240) {
          await options.service
            .setViewport(sessionId, {
              mode: 'fit-pane',
              width: initialWidth,
              height: initialHeight,
              deviceScaleFactor: initialDpr,
              targetId,
            })
            .catch(() => {})
        }
        if (closed) return

        // Register rebinder AFTER initial setViewport so connecting runs ONE clean startStream (no double stop/start).
        unregisterRebinder = options.service.registerViewportRebinder(sessionId, async update => {
          if (closed) return
          if (currentTargetId && update.targetId !== currentTargetId) return
          if (update.mode === 'native') {
            await startStream({ targetId: update.targetId, immediateCapture: true, resetMetrics: true })
            return
          }
          const dpr = update.deviceScaleFactor ?? 1
          const nextMaxW = update.width ? Math.round(update.width * dpr) : undefined
          const nextMaxH = update.height ? Math.round(update.height * dpr) : undefined
          await startStream({
            targetId: update.targetId,
            maxWidth: nextMaxW,
            maxHeight: nextMaxH,
            viewportWidth: update.width,
            viewportHeight: update.height,
            immediateCapture: true,
          })
        })

        if (initialMode === 'fit-pane' && initialWidth >= 320 && initialHeight >= 240) {
          await startStream({
            targetId,
            maxWidth: Math.round(initialWidth * initialDpr),
            maxHeight: Math.round(initialHeight * initialDpr),
            viewportWidth: initialWidth,
            viewportHeight: initialHeight,
          })
        } else {
          await startStream({ targetId })
        }
      })().catch(err => {
        if (!closed && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : 'Screencast error' }))
          ws.close(1011, 'screencast-failed')
        }
      })

      ws.on('message', (raw: RawData) => {
        if (closed) return
        try {
          const text = typeof raw === 'string' ? raw : Buffer.from(raw as Buffer).toString('utf8')
          const msg = JSON.parse(text) as {
            type?: string
            mode?: 'fit-pane' | 'native'
            width?: number
            height?: number
            deviceScaleFactor?: number
            targetId?: string
            x?: number
            y?: number
          }
          if (msg.type === 'hover' && typeof msg.x === 'number' && typeof msg.y === 'number') {
            if (Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
              pendingHover = {
                x: msg.x,
                y: msg.y,
                targetId: typeof msg.targetId === 'string' ? msg.targetId : currentTargetId,
              }
              drainPendingHover()
            }
          } else if (msg.type === 'resize') {
            void options.service
              .setViewport(sessionId, {
                mode: msg.mode,
                width: typeof msg.width === 'number' ? msg.width : undefined,
                height: typeof msg.height === 'number' ? msg.height : undefined,
                deviceScaleFactor: typeof msg.deviceScaleFactor === 'number' ? msg.deviceScaleFactor : undefined,
                targetId: msg.targetId ?? currentTargetId,
              })
              .catch(() => {})
          } else if (msg.type === 'switchTarget' && typeof msg.targetId === 'string') {
            pendingHover = undefined
            sendCursorIfChanged('default')
            void startStream({ targetId: msg.targetId, immediateCapture: true }).catch(() => {})
          }
        } catch { /* ignore malformed client messages */ }
      })

      ws.once('close', () => {
        closed = true
        streamGeneration += 1
        unregisterRebinder()
        activeSockets.delete(ws)
        void enqueueStreamOp(async () => {
          const active = screencast
          screencast = undefined
          if (active) await active.stop().catch(() => {})
        })
      })
    })
  }

  options.server.on('upgrade', onUpgrade)

  return {
    async close() {
      options.server.off('upgrade', onUpgrade)
      for (const ws of activeSockets) {
        try {
          ws.close(1001, 'server-closing')
        } catch { /* ignore */ }
      }
      activeSockets.clear()
      await new Promise<void>(resolve => wss.close(() => resolve()))
    },
  }
}
