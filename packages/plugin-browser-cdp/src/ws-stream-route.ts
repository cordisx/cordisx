import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { type RawData, WebSocket, WebSocketServer } from 'ws'
import type { ScreencastHandle } from './cdp-client.js'
import type { SafeBrowserCursor } from './cursor-utils.js'
import { authorizeBrowserCapability, type BrowserPolicyLike, type BrowserPrincipalLike } from './rbac.js'
import { clampStreamDpr, encodeBinaryScreencastFrame, STREAM_JPEG_QUALITY } from './screencast-frame-codec.js'
import type { BrowserCdpSessionService } from './session-service.js'
import type { BrowserLightInteractAction, ScreencastFramePayload } from './types.js'

export const BROWSER_CDP_WS_PATH = '/api/browser-cdp/stream'

const WS_BACKPRESSURE_HIGH_WATER_BYTES = 256 * 1024
const WS_CLIENT_ACK_TIMEOUT_MS = 120
const SCROLL_CURSOR_SUPPRESS_MS = 250

const ALLOWED_WS_KEYS = new Set<Extract<BrowserLightInteractAction, { kind: 'pressKey' }>['key']>([
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

type MouseButtonKind = 'left' | 'right' | 'middle'

function sanitizeMouseButton(raw: unknown): MouseButtonKind {
  return raw === 'right' || raw === 'middle' ? raw : 'left'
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

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch { /* ignore */ }
  socket.destroy()
}

/**
 * Attach authenticated WebSocket screencast streaming on `/api/browser-cdp/stream`.
 * Supports compact binary frames (`?binary=1`) with JSON fallback, end-to-end client-ack
 * backpressure, multiplexed low-latency input events (wheel/click/mouse/key/hover),
 * and visibility-driven `pause` / `resume` streaming control.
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
    const useBinaryFrames = parsed.searchParams.get('binary') === '1' || parsed.searchParams.get('binary') === 'true'

    wss.handleUpgrade(request, socket, head, ws => {
      activeSockets.add(ws)
      let screencast: ScreencastHandle | undefined
      let currentTargetId = targetId
      let closed = false
      let paused = false
      let streamGeneration = 0
      let streamQueue: Promise<void> = Promise.resolve()
      let unregisterRebinder = () => {}
      let lastSentCursor: SafeBrowserCursor = 'default'
      let hoverInFlight = false
      let pendingHover:
        | {
          readonly x: number
          readonly y: number
          readonly targetId?: string | undefined
          readonly probeCursor?: boolean | undefined
        }
        | undefined
      let lastScrollAt = 0
      let pointerDragging = false
      let pendingAck:
        | { readonly seq: number; readonly resolve: () => void; readonly timer: NodeJS.Timeout }
        | undefined
      let lastStreamOpts: {
        readonly targetId?: string | undefined
        readonly maxWidth?: number | undefined
        readonly maxHeight?: number | undefined
        readonly viewportWidth?: number | undefined
        readonly viewportHeight?: number | undefined
        readonly resetMetrics?: boolean | undefined
      } = { targetId }
      const canInteract = authorizeBrowserCapability(auth.policy, 'interact').allowed

      const resolvePendingAck = (ackedSeq?: number) => {
        const current = pendingAck
        if (!current) return
        if (ackedSeq !== undefined && ackedSeq < current.seq) return
        pendingAck = undefined
        clearTimeout(current.timer)
        current.resolve()
      }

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
        const suppressCursorProbe = pointerDragging
          || Date.now() - lastScrollAt < SCROLL_CURSOR_SUPPRESS_MS
          || next.probeCursor === false
        void options.service
          .hoverAndResolveCursor(sessionId, {
            x: next.x,
            y: next.y,
            targetId: next.targetId ?? currentTargetId,
            dispatchMouseMove: canInteract,
            skipCursorProbe: suppressCursorProbe,
          })
          .then(cursor => {
            if (cursor) sendCursorIfChanged(cursor)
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

      const deliverFrame = async (frame: ScreencastFramePayload): Promise<void> => {
        if (closed || paused || ws.readyState !== WebSocket.OPEN) return
        // Drop intermediate frames when the socket write buffer is congested so latency never queues up.
        if (ws.bufferedAmount > WS_BACKPRESSURE_HIGH_WATER_BYTES) return
        const payload = useBinaryFrames
          ? encodeBinaryScreencastFrame(frame)
          : JSON.stringify({ type: 'frame', frame })
        const sentOk = await new Promise<boolean>(resolve => {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            resolve(false)
            return
          }
          ws.send(payload, err => resolve(!err))
        })
        if (!sentOk || closed || paused || ws.readyState !== WebSocket.OPEN) return
        // Gate CDP screencastFrameAck on client decode/paint ack with a short safety timeout so Chrome never stalls.
        resolvePendingAck()
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            if (pendingAck?.seq === frame.seq) {
              pendingAck = undefined
            }
            resolve()
          }, WS_CLIENT_ACK_TIMEOUT_MS)
          pendingAck = { seq: frame.seq, resolve, timer }
        })
      }

      const stopActiveScreencast = (): Promise<void> => {
        const myGen = ++streamGeneration
        resolvePendingAck()
        return enqueueStreamOp(async () => {
          if (myGen !== streamGeneration && !closed) return
          const previous = screencast
          screencast = undefined
          if (previous) {
            await previous.stop().catch(() => {})
          }
        })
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
        currentTargetId = opts.targetId ?? currentTargetId
        lastStreamOpts = {
          targetId: currentTargetId,
          maxWidth: opts.maxWidth,
          maxHeight: opts.maxHeight,
          viewportWidth: opts.viewportWidth,
          viewportHeight: opts.viewportHeight,
          resetMetrics: opts.resetMetrics,
        }
        if (paused) return Promise.resolve()
        const myGen = ++streamGeneration
        resolvePendingAck()
        return enqueueStreamOp(async () => {
          if (closed || paused || myGen !== streamGeneration) return
          currentTargetId = opts.targetId ?? currentTargetId
          const previous = screencast
          screencast = undefined
          if (previous) {
            await previous.stop().catch(() => {})
          }
          if (closed || paused || myGen !== streamGeneration) return
          const handle = await options.service.startScreencast(
            sessionId,
            deliverFrame,
            {
              targetId: currentTargetId,
              format: 'jpeg',
              quality: STREAM_JPEG_QUALITY,
              ...(opts.maxWidth ? { maxWidth: opts.maxWidth } : {}),
              ...(opts.maxHeight ? { maxHeight: opts.maxHeight } : {}),
              ...(opts.viewportWidth ? { viewportWidth: opts.viewportWidth } : {}),
              ...(opts.viewportHeight ? { viewportHeight: opts.viewportHeight } : {}),
            },
          )
          if (closed || paused || myGen !== streamGeneration) {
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
          const streamDpr = clampStreamDpr(update.deviceScaleFactor ?? 1)
          const nextMaxW = update.width ? Math.round(update.width * streamDpr) : undefined
          const nextMaxH = update.height ? Math.round(update.height * streamDpr) : undefined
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
          const streamDpr = clampStreamDpr(initialDpr)
          await startStream({
            targetId,
            maxWidth: Math.round(initialWidth * streamDpr),
            maxHeight: Math.round(initialHeight * streamDpr),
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
            seq?: number
            mode?: 'fit-pane' | 'native'
            width?: number
            height?: number
            deviceScaleFactor?: number
            targetId?: string
            x?: number
            y?: number
            deltaX?: number
            deltaY?: number
            button?: string
            clickCount?: number
            key?: string
            text?: string
            probeCursor?: boolean
          }
          const msgTargetId = typeof msg.targetId === 'string' ? msg.targetId : currentTargetId
          if (msg.type === 'ack') {
            if (typeof msg.seq === 'number' && Number.isFinite(msg.seq)) {
              resolvePendingAck(msg.seq)
            }
          } else if (msg.type === 'pause') {
            if (!paused) {
              paused = true
              void stopActiveScreencast().catch(() => {})
            }
          } else if (msg.type === 'resume') {
            if (paused) {
              paused = false
              void startStream({ ...lastStreamOpts, immediateCapture: true }).catch(() => {})
            }
          } else if (msg.type === 'hover' && typeof msg.x === 'number' && typeof msg.y === 'number') {
            if (Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
              pendingHover = {
                x: msg.x,
                y: msg.y,
                targetId: msgTargetId,
                probeCursor: msg.probeCursor,
              }
              drainPendingHover()
            }
          } else if (
            msg.type === 'wheel'
            && canInteract
            && typeof msg.x === 'number'
            && typeof msg.y === 'number'
            && typeof msg.deltaX === 'number'
            && typeof msg.deltaY === 'number'
            && Number.isFinite(msg.x)
            && Number.isFinite(msg.y)
            && Number.isFinite(msg.deltaX)
            && Number.isFinite(msg.deltaY)
          ) {
            lastScrollAt = Date.now()
            void options.service
              .interact(
                sessionId,
                { kind: 'scroll', x: msg.x, y: msg.y, deltaX: msg.deltaX, deltaY: msg.deltaY },
                msgTargetId,
                { accountId: auth.principal.accountId, actor: 'user' },
              )
              .catch(() => {})
          } else if (
            msg.type === 'click'
            && canInteract
            && typeof msg.x === 'number'
            && typeof msg.y === 'number'
            && Number.isFinite(msg.x)
            && Number.isFinite(msg.y)
          ) {
            void options.service
              .interact(
                sessionId,
                {
                  kind: 'click',
                  x: msg.x,
                  y: msg.y,
                  button: sanitizeMouseButton(msg.button),
                  clickCount: typeof msg.clickCount === 'number' && Number.isFinite(msg.clickCount)
                    ? msg.clickCount
                    : 1,
                },
                msgTargetId,
                { accountId: auth.principal.accountId, actor: 'user' },
              )
              .catch(() => {})
          } else if (
            (msg.type === 'mousedown' || msg.type === 'mouseup')
            && canInteract
            && typeof msg.x === 'number'
            && typeof msg.y === 'number'
            && Number.isFinite(msg.x)
            && Number.isFinite(msg.y)
          ) {
            pointerDragging = msg.type === 'mousedown'
            void options.service
              .interact(
                sessionId,
                {
                  kind: msg.type === 'mousedown' ? 'mouseDown' : 'mouseUp',
                  x: msg.x,
                  y: msg.y,
                  button: sanitizeMouseButton(msg.button),
                  clickCount: typeof msg.clickCount === 'number' && Number.isFinite(msg.clickCount)
                    ? msg.clickCount
                    : 1,
                },
                msgTargetId,
                { accountId: auth.principal.accountId, actor: 'user' },
              )
              .catch(() => {})
          } else if (
            msg.type === 'key'
            && canInteract
            && typeof msg.key === 'string'
            && ALLOWED_WS_KEYS.has(msg.key as Extract<BrowserLightInteractAction, { kind: 'pressKey' }>['key'])
          ) {
            void options.service
              .interact(
                sessionId,
                { kind: 'pressKey', key: msg.key as Extract<BrowserLightInteractAction, { kind: 'pressKey' }>['key'] },
                msgTargetId,
                { accountId: auth.principal.accountId, actor: 'user' },
              )
              .catch(() => {})
          } else if (msg.type === 'insertText' && canInteract && typeof msg.text === 'string' && msg.text.length > 0) {
            void options.service
              .interact(
                sessionId,
                { kind: 'insertText', text: msg.text },
                msgTargetId,
                { accountId: auth.principal.accountId, actor: 'user' },
              )
              .catch(() => {})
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
        resolvePendingAck()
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
