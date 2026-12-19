import type { SafeBrowserCursor } from './cursor-utils.js'
import { resolveKeyboardDispatch } from './review-inspector.js'
import type { BrowserCdpSessionService } from './session-service.js'
import type { BrowserFocusedInputRect } from './types.js'

export const MAX_IN_FLIGHT_CLIENT_FRAMES = 2
export const WS_CLIENT_ACK_TIMEOUT_MS = 120
export const SCROLL_HOVER_SUPPRESS_MS = 180
export const SCROLL_CURSOR_SUPPRESS_MS = 250
export const CURSOR_PROBE_THROTTLE_MS = 85
export const FOCUS_PROBE_SETTLE_MS = 40

export interface PendingWsWheel {
  readonly x: number
  readonly y: number
  readonly deltaX: number
  readonly deltaY: number
  readonly targetId?: string | undefined
}

export interface WsWheelCoalescer {
  enqueue(wheel: PendingWsWheel): void
  reset(): void
  dispose(): void
}

/**
 * 1-slot in-flight wheel coalescer for WebSocket scroll events.
 * Guarantees at most ONE `Input.dispatchMouseEvent('mouseWheel')` IPC is in flight per WS client,
 * merging any rapid intermediate wheel deltas and draining them sequentially in `finally`.
 */
export function createWsWheelCoalescer(
  dispatch: (wheel: PendingWsWheel) => Promise<void>,
): WsWheelCoalescer {
  let closed = false
  let wheelInFlight = false
  let pendingWheel:
    | { x: number; y: number; deltaX: number; deltaY: number; targetId?: string | undefined }
    | undefined

  const drain = () => {
    if (closed || wheelInFlight || !pendingWheel) return
    const next = pendingWheel
    pendingWheel = undefined
    if (next.deltaX === 0 && next.deltaY === 0) return
    wheelInFlight = true
    void dispatch(next)
      .catch(() => {})
      .finally(() => {
        wheelInFlight = false
        if (!closed && pendingWheel) {
          drain()
        }
      })
  }

  return {
    enqueue(wheel) {
      if (closed) return
      if (wheelInFlight) {
        if (pendingWheel) {
          pendingWheel.x = wheel.x
          pendingWheel.y = wheel.y
          pendingWheel.deltaX += wheel.deltaX
          pendingWheel.deltaY += wheel.deltaY
          pendingWheel.targetId = wheel.targetId
        } else {
          pendingWheel = {
            x: wheel.x,
            y: wheel.y,
            deltaX: wheel.deltaX,
            deltaY: wheel.deltaY,
            targetId: wheel.targetId,
          }
        }
        return
      }
      pendingWheel = {
        x: wheel.x,
        y: wheel.y,
        deltaX: wheel.deltaX,
        deltaY: wheel.deltaY,
        targetId: wheel.targetId,
      }
      drain()
    },
    reset() {
      pendingWheel = undefined
    },
    dispose() {
      closed = true
      pendingWheel = undefined
    },
  }
}

export interface PendingWsHover {
  readonly x: number
  readonly y: number
  readonly targetId?: string | undefined
  readonly probeCursor?: boolean | undefined
}

export interface WsHoverCoordinator {
  enqueue(hover: PendingWsHover): void
  noteScrollActivity(): void
  setPointerDragging(dragging: boolean): void
  reset(): void
  dispose(): void
}

/**
 * Decouples smooth 60Hz `mouseMoved` dispatch from heavier `Runtime.evaluate` cursor probing
 * (throttled to `85ms` with a trailing rest probe so resting cursors always converge).
 * Suppresses BOTH during active scroll cooldown (`< 180ms` after wheel) and pointer dragging,
 * coalescing in-flight `mouseMoved` so bursts never pile up on CDP.
 */
export function createWsHoverCoordinator(options: {
  readonly dispatch: (input: {
    readonly x: number
    readonly y: number
    readonly targetId?: string | undefined
    readonly skipCursorProbe: boolean
    readonly skipMouseMove?: boolean | undefined
  }) => Promise<SafeBrowserCursor | undefined>
  readonly onCursor: (cursor: SafeBrowserCursor) => void
  readonly scrollHoverSuppressMs?: number | undefined
  readonly scrollCursorSuppressMs?: number | undefined
  readonly cursorProbeThrottleMs?: number | undefined
  readonly now?: (() => number) | undefined
}): WsHoverCoordinator {
  const scrollHoverSuppressMs = options.scrollHoverSuppressMs ?? SCROLL_HOVER_SUPPRESS_MS
  const scrollCursorSuppressMs = options.scrollCursorSuppressMs ?? SCROLL_CURSOR_SUPPRESS_MS
  const cursorProbeThrottleMs = options.cursorProbeThrottleMs ?? CURSOR_PROBE_THROTTLE_MS
  const now = options.now ?? (() => Date.now())

  let closed = false
  let moveInFlight = false
  let cursorProbeInFlight = false
  let pointerDragging = false
  let lastScrollAt = 0
  let lastCursorProbeAt = 0
  let pendingHover: PendingWsHover | undefined
  let trailingCursorHover: PendingWsHover | undefined
  let deferTimer: NodeJS.Timeout | undefined
  let cursorProbeTimer: NodeJS.Timeout | undefined

  const clearDeferTimer = () => {
    if (deferTimer !== undefined) {
      clearTimeout(deferTimer)
      deferTimer = undefined
    }
  }

  const clearCursorProbeTimer = () => {
    if (cursorProbeTimer !== undefined) {
      clearTimeout(cursorProbeTimer)
      cursorProbeTimer = undefined
    }
  }

  const scheduleDeferredDrain = (delayMs: number) => {
    clearDeferTimer()
    if (closed || !pendingHover) return
    deferTimer = setTimeout(() => {
      deferTimer = undefined
      drain()
    }, Math.max(1, delayMs))
  }

  const scheduleTrailingCursorProbe = (delayMs: number) => {
    if (closed || cursorProbeTimer !== undefined || !trailingCursorHover) return
    cursorProbeTimer = setTimeout(() => {
      cursorProbeTimer = undefined
      runTrailingCursorProbe()
    }, Math.max(1, delayMs))
  }

  const runTrailingCursorProbe = () => {
    if (closed || pointerDragging || cursorProbeInFlight || !trailingCursorHover) return
    const currentNow = now()
    if (lastScrollAt > 0 && currentNow - lastScrollAt < scrollCursorSuppressMs) {
      trailingCursorHover = undefined
      return
    }
    if (lastCursorProbeAt > 0 && currentNow - lastCursorProbeAt < cursorProbeThrottleMs) {
      scheduleTrailingCursorProbe(cursorProbeThrottleMs - (currentNow - lastCursorProbeAt))
      return
    }
    const target = trailingCursorHover
    trailingCursorHover = undefined
    lastCursorProbeAt = currentNow
    cursorProbeInFlight = true
    void options
      .dispatch({
        x: target.x,
        y: target.y,
        targetId: target.targetId,
        skipCursorProbe: false,
        skipMouseMove: true,
      })
      .then(cursor => {
        if (!closed && cursor) options.onCursor(cursor)
      })
      .catch(() => {})
      .finally(() => {
        cursorProbeInFlight = false
        if (!closed && !pointerDragging && trailingCursorHover) {
          const remaining = Math.max(1, cursorProbeThrottleMs - (now() - lastCursorProbeAt))
          scheduleTrailingCursorProbe(remaining)
        }
      })
  }

  const drain = () => {
    if (closed || pointerDragging || moveInFlight || !pendingHover) return
    const currentNow = now()
    if (lastScrollAt > 0) {
      const elapsed = currentNow - lastScrollAt
      if (elapsed < scrollHoverSuppressMs) {
        scheduleDeferredDrain(scrollHoverSuppressMs - elapsed)
        return
      }
    }
    clearDeferTimer()
    const next = pendingHover
    pendingHover = undefined
    const inScrollCursorCooldown = lastScrollAt > 0 && currentNow - lastScrollAt < scrollCursorSuppressMs
    const probeElapsed = lastCursorProbeAt > 0 ? currentNow - lastCursorProbeAt : Number.POSITIVE_INFINITY
    const cursorProbeThrottled = cursorProbeInFlight || probeElapsed < cursorProbeThrottleMs
    const shouldSkipCursorProbe = inScrollCursorCooldown || next.probeCursor === false || cursorProbeThrottled

    if (!shouldSkipCursorProbe) {
      clearCursorProbeTimer()
      trailingCursorHover = undefined
      lastCursorProbeAt = currentNow
      cursorProbeInFlight = true
      void options
        .dispatch({
          x: next.x,
          y: next.y,
          targetId: next.targetId,
          skipCursorProbe: false,
        })
        .then(cursor => {
          if (!closed && cursor) options.onCursor(cursor)
        })
        .catch(() => {})
        .finally(() => {
          cursorProbeInFlight = false
          if (!closed && !pointerDragging && trailingCursorHover) {
            const remaining = Math.max(1, cursorProbeThrottleMs - (now() - lastCursorProbeAt))
            scheduleTrailingCursorProbe(remaining)
          }
        })
      return
    }

    if (!inScrollCursorCooldown && next.probeCursor !== false && cursorProbeThrottled) {
      trailingCursorHover = next
      if (!cursorProbeInFlight) {
        scheduleTrailingCursorProbe(Math.max(1, cursorProbeThrottleMs - probeElapsed))
      }
    }

    moveInFlight = true
    void options
      .dispatch({
        x: next.x,
        y: next.y,
        targetId: next.targetId,
        skipCursorProbe: true,
      })
      .catch(() => {})
      .finally(() => {
        moveInFlight = false
        if (!closed && !pointerDragging && pendingHover) {
          drain()
        }
      })
  }

  return {
    enqueue(hover) {
      if (closed || pointerDragging) return
      pendingHover = hover
      drain()
    },
    noteScrollActivity() {
      if (closed) return
      lastScrollAt = now()
      clearCursorProbeTimer()
      trailingCursorHover = undefined
      if (pendingHover) {
        scheduleDeferredDrain(scrollHoverSuppressMs)
      }
    },
    setPointerDragging(dragging) {
      pointerDragging = dragging
      if (dragging) {
        clearDeferTimer()
        clearCursorProbeTimer()
        pendingHover = undefined
        trailingCursorHover = undefined
      }
    },
    reset() {
      clearDeferTimer()
      clearCursorProbeTimer()
      pendingHover = undefined
      trailingCursorHover = undefined
      lastCursorProbeAt = 0
    },
    dispose() {
      closed = true
      clearDeferTimer()
      clearCursorProbeTimer()
      pendingHover = undefined
      trailingCursorHover = undefined
    },
  }
}

export interface ClientAckWindow {
  readonly inFlightCount: number
  readonly lastAckedSeq: number
  markInFlight(seq: number): void
  waitForSlot(): Promise<void>
  trackFrame(seq: number, forceWait?: boolean): Promise<void>
  acknowledge(ackedSeq: number): number | undefined
  reset(): void
  dispose(): void
}

/**
 * Pipelined N-frame client-ack backpressure window (default `MAX_IN_FLIGHT_CLIENT_FRAMES = 2`).
 * - Allows up to `maxInFlight - 1` frames to resolve immediately after `ws.send` so Chrome's
 *   `Page.screencastFrameAck` sustains steady 60fps pacing without stop-and-wait sawtooth stalls.
 * - Awaits a client `{ type: 'ack', seq }` (or `timeoutMs = 120ms` safety expiry per seq) once
 *   the in-flight window is full (or socket write buffer is congested), preventing frame leaks.
 * - Tracks per-frame send timestamps so `acknowledge(seq)` returns measured ACK latency in ms.
 */
export function createClientAckWindow(options?: {
  readonly maxInFlight?: number | undefined
  readonly timeoutMs?: number | undefined
  readonly now?: (() => number) | undefined
}): ClientAckWindow {
  const maxInFlight = Math.max(1, options?.maxInFlight ?? MAX_IN_FLIGHT_CLIENT_FRAMES)
  const timeoutMs = Math.max(1, options?.timeoutMs ?? WS_CLIENT_ACK_TIMEOUT_MS)
  const now = options?.now ?? (() => Date.now())

  let closed = false
  let lastAckedSeq = 0
  const inFlightFrames = new Map<number, { readonly timer: NodeJS.Timeout; readonly sentAt: number }>()
  const waiters: Array<() => void> = []

  const releaseWaitersIfReady = () => {
    if (inFlightFrames.size < maxInFlight && waiters.length > 0) {
      const pending = waiters.splice(0, waiters.length)
      for (const resolve of pending) resolve()
    }
  }

  const releaseAllWaiters = () => {
    if (waiters.length > 0) {
      const pending = waiters.splice(0, waiters.length)
      for (const resolve of pending) resolve()
    }
  }

  const markInFlight = (seq: number) => {
    if (closed) return
    const existing = inFlightFrames.get(seq)
    if (existing !== undefined) {
      clearTimeout(existing.timer)
      inFlightFrames.delete(seq)
    }
    const timer = setTimeout(() => {
      if (inFlightFrames.delete(seq)) {
        releaseWaitersIfReady()
      }
    }, timeoutMs)
    inFlightFrames.set(seq, { timer, sentAt: now() })
  }

  const waitForSlot = (): Promise<void> => {
    if (closed || inFlightFrames.size < maxInFlight) {
      return Promise.resolve()
    }
    return new Promise<void>(resolve => {
      waiters.push(resolve)
    })
  }

  const reset = () => {
    for (const entry of inFlightFrames.values()) {
      clearTimeout(entry.timer)
    }
    inFlightFrames.clear()
    releaseAllWaiters()
  }

  return {
    get inFlightCount() {
      return inFlightFrames.size
    },
    get lastAckedSeq() {
      return lastAckedSeq
    },
    markInFlight,
    waitForSlot,
    trackFrame(seq, forceWait = false) {
      if (closed) return Promise.resolve()
      markInFlight(seq)
      if (!forceWait && inFlightFrames.size < maxInFlight) {
        return Promise.resolve()
      }
      return new Promise<void>(resolve => {
        waiters.push(resolve)
      })
    },
    acknowledge(ackedSeq) {
      if (ackedSeq > lastAckedSeq) {
        lastAckedSeq = ackedSeq
      }
      let measuredSentAt: number | undefined
      let matchedSeq = -1
      for (const [seq, entry] of inFlightFrames) {
        if (seq <= ackedSeq) {
          if (seq >= matchedSeq) {
            matchedSeq = seq
            measuredSentAt = entry.sentAt
          }
          clearTimeout(entry.timer)
          inFlightFrames.delete(seq)
        }
      }
      releaseWaitersIfReady()
      return measuredSentAt !== undefined ? Math.max(0, now() - measuredSentAt) : undefined
    },
    reset,
    dispose() {
      closed = true
      reset()
    },
  }
}

export interface WsFocusProbeCoordinator {
  schedule(targetId?: string, delayMs?: number): void
  reset(): void
  dispose(): void
}

/**
 * Coalesces best-effort remote focused-input rect probes triggered after WS clicks
 * or explicit `probeFocus` requests, dropping stale out-of-order probe responses.
 */
export function createWsFocusProbeCoordinator(options: {
  readonly probe: (targetId?: string) => Promise<BrowserFocusedInputRect>
  readonly onResult: (rect: BrowserFocusedInputRect) => void
  readonly defaultDelayMs?: number | undefined
}): WsFocusProbeCoordinator {
  const defaultDelayMs = options.defaultDelayMs ?? FOCUS_PROBE_SETTLE_MS
  let closed = false
  let seq = 0
  let timer: NodeJS.Timeout | undefined

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  return {
    schedule(targetId, delayMs = defaultDelayMs) {
      if (closed) return
      clearTimer()
      const mySeq = ++seq
      const run = () => {
        timer = undefined
        if (closed || mySeq !== seq) return
        void options
          .probe(targetId)
          .then(rect => {
            if (!closed && mySeq === seq) options.onResult(rect)
          })
          .catch(() => {})
      }
      if (delayMs <= 0) {
        run()
      } else {
        timer = setTimeout(run, delayMs)
      }
    },
    reset() {
      clearTimer()
      seq += 1
    },
    dispose() {
      closed = true
      clearTimer()
      seq += 1
    },
  }
}

export interface WsIncomingClientMessage {
  readonly type?: string
  readonly seq?: number
  readonly ts?: number
  readonly transport?: string
  readonly quality?: string
  readonly sdp?: string
  readonly candidate?: Record<string, unknown>
  readonly reason?: string
  readonly mode?: 'fit-pane' | 'native'
  readonly width?: number
  readonly height?: number
  readonly deviceScaleFactor?: number
  readonly targetId?: string
  readonly x?: number
  readonly y?: number
  readonly deltaX?: number
  readonly deltaY?: number
  readonly button?: string
  readonly clickCount?: number
  readonly key?: string
  readonly code?: string
  readonly keyCode?: number
  readonly modifiers?: number
  readonly text?: string
  readonly probeCursor?: boolean
}

type MouseButtonKind = 'left' | 'right' | 'middle'

function sanitizeMouseButton(raw: unknown): MouseButtonKind {
  return raw === 'right' || raw === 'middle' ? raw : 'left'
}

/**
 * Dispatches multiplexed client pointer/keyboard/viewport input messages received over the
 * CDP stream WebSocket (`hover`, `wheel`, `click`, `probeFocus`, `mousedown`, `mouseup`,
 * `key`, `insertText`, `resize`). Returns `true` when the message type was handled.
 */
export function dispatchWsClientInputMessage(input: {
  readonly msg: WsIncomingClientMessage
  readonly msgTargetId: string | undefined
  readonly currentTargetId: string | undefined
  readonly sessionId: string
  readonly accountId: string | undefined
  readonly canInteract: boolean
  readonly service: BrowserCdpSessionService
  readonly hoverCoordinator: WsHoverCoordinator
  readonly wheelCoalescer: WsWheelCoalescer
  readonly focusProbeCoordinator: WsFocusProbeCoordinator
}): boolean {
  const {
    msg,
    msgTargetId,
    currentTargetId,
    sessionId,
    accountId,
    canInteract,
    service,
    hoverCoordinator,
    wheelCoalescer,
    focusProbeCoordinator,
  } = input

  if (msg.type === 'hover' && typeof msg.x === 'number' && typeof msg.y === 'number') {
    if (Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
      hoverCoordinator.enqueue({
        x: msg.x,
        y: msg.y,
        targetId: msgTargetId,
        probeCursor: msg.probeCursor,
      })
    }
    return true
  }

  if (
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
    hoverCoordinator.noteScrollActivity()
    wheelCoalescer.enqueue({
      x: msg.x,
      y: msg.y,
      deltaX: msg.deltaX,
      deltaY: msg.deltaY,
      targetId: msgTargetId,
    })
    return true
  }

  if (
    msg.type === 'click'
    && canInteract
    && typeof msg.x === 'number'
    && typeof msg.y === 'number'
    && Number.isFinite(msg.x)
    && Number.isFinite(msg.y)
  ) {
    void service
      .interact(
        sessionId,
        {
          kind: 'click',
          x: msg.x,
          y: msg.y,
          button: sanitizeMouseButton(msg.button),
          clickCount: typeof msg.clickCount === 'number' && Number.isFinite(msg.clickCount) ? msg.clickCount : 1,
        },
        msgTargetId,
        { accountId, actor: 'user' },
      )
      .then(() => {
        focusProbeCoordinator.schedule(msgTargetId)
      })
      .catch(() => {})
    return true
  }

  if (msg.type === 'probeFocus' && canInteract) {
    focusProbeCoordinator.schedule(msgTargetId, 0)
    return true
  }

  if (
    (msg.type === 'mousedown' || msg.type === 'mouseup')
    && canInteract
    && typeof msg.x === 'number'
    && typeof msg.y === 'number'
    && Number.isFinite(msg.x)
    && Number.isFinite(msg.y)
  ) {
    hoverCoordinator.setPointerDragging(msg.type === 'mousedown')
    void service
      .interact(
        sessionId,
        {
          kind: msg.type === 'mousedown' ? 'mouseDown' : 'mouseUp',
          x: msg.x,
          y: msg.y,
          button: sanitizeMouseButton(msg.button),
          clickCount: typeof msg.clickCount === 'number' && Number.isFinite(msg.clickCount) ? msg.clickCount : 1,
        },
        msgTargetId,
        { accountId, actor: 'user' },
      )
      .then(() => {
        if (msg.type === 'mouseup') focusProbeCoordinator.schedule(msgTargetId)
      })
      .catch(() => {})
    return true
  }

  if (msg.type === 'key' && canInteract && typeof msg.key === 'string') {
    const resolvedKey = resolveKeyboardDispatch({
      key: msg.key,
      code: msg.code,
      keyCode: msg.keyCode,
      modifiers: msg.modifiers,
      text: msg.text,
    })
    if (resolvedKey) {
      void service
        .interact(
          sessionId,
          {
            kind: 'pressKey',
            key: resolvedKey.key,
            code: resolvedKey.code,
            keyCode: resolvedKey.keyCode,
            modifiers: resolvedKey.modifiers,
            ...(resolvedKey.text ? { text: resolvedKey.text } : {}),
          },
          msgTargetId,
          { accountId, actor: 'user', skipActivityLog: true },
        )
        .catch(() => {})
    }
    return true
  }

  if (msg.type === 'insertText' && canInteract && typeof msg.text === 'string' && msg.text.length > 0) {
    void service
      .interact(
        sessionId,
        { kind: 'insertText', text: msg.text },
        msgTargetId,
        { accountId, actor: 'user', skipActivityLog: true },
      )
      .catch(() => {})
    return true
  }

  if (msg.type === 'resize') {
    void service
      .setViewport(sessionId, {
        mode: msg.mode,
        width: typeof msg.width === 'number' ? msg.width : undefined,
        height: typeof msg.height === 'number' ? msg.height : undefined,
        deviceScaleFactor: typeof msg.deviceScaleFactor === 'number' ? msg.deviceScaleFactor : undefined,
        targetId: msg.targetId ?? currentTargetId,
      })
      .catch(() => {})
    return true
  }

  return false
}

export function buildWsStreamCapabilitiesPayload(input: {
  readonly mode: string
  readonly webrtcAvailable?: boolean | undefined
  readonly webrtcUnavailableReason?: string | undefined
  readonly h264Available?: boolean | undefined
}): Record<string, unknown> {
  const webrtcAvailable = input.webrtcAvailable ?? (input.mode === 'managed-launch')
  const webrtcUnavailableReason = webrtcAvailable
    ? undefined
    : (input.webrtcUnavailableReason ?? 'not-managed-chrome')
  return {
    webrtcAvailable,
    ...(webrtcUnavailableReason ? { webrtcUnavailableReason } : {}),
    ...(input.h264Available !== undefined ? { h264Available: input.h264Available } : {}),
  }
}

export async function resolveNonWebRtcFallbackTransport(input: {
  readonly requestedTransport: 'auto' | 'binary' | 'h264' | 'webrtc'
  readonly isRemoteMeshHint: boolean
  readonly clientSupportsWebCodecs: boolean
  readonly detectH264Available: () => Promise<boolean>
}): Promise<'h264' | 'binary'> {
  // On localhost or WebRTC fallback, fall back directly to low-latency binary JPEG (never H.264).
  if (input.requestedTransport === 'h264' || (input.requestedTransport === 'auto' && input.isRemoteMeshHint)) {
    if (input.clientSupportsWebCodecs && await input.detectH264Available()) {
      return 'h264'
    }
  }
  return 'binary'
}

export function parseRequestedStreamTransport(raw: unknown): 'auto' | 'binary' | 'h264' | 'webrtc' | undefined {
  if (raw === 'auto' || raw === 'binary' || raw === 'h264' || raw === 'webrtc') return raw
  return undefined
}

export function rejectWsUpgrade(
  socket: { readonly destroyed: boolean; write: (chunk: string) => unknown; destroy: () => void },
  status: number,
  reason: string,
): void {
  if (socket.destroyed) return
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch { /* ignore */ }
  socket.destroy()
}

export function parseWsStreamUpgradeParams(searchParams: URLSearchParams) {
  const targetId = searchParams.get('targetId')?.trim() || undefined
  const initialMode: 'native' | 'fit-pane' = searchParams.get('mode') === 'native' ? 'native' : 'fit-pane'
  const initialWidth = Number(searchParams.get('width') ?? 1280) || 1280
  const initialHeight = Number(searchParams.get('height') ?? 800) || 800
  const initialDpr = Math.max(1, Math.min(3, Number(searchParams.get('dpr') ?? 1) || 1))
  const queryTransport = parseRequestedStreamTransport(searchParams.get('transport'))
  const useBinaryQuery = searchParams.get('binary') === '1' || searchParams.get('binary') === 'true'
  const isRemoteMeshHint = searchParams.get('remote') === '1' || searchParams.get('remote') === 'true'
  const clientSupportsWebCodecs = searchParams.get('webcodecs') !== '0' && searchParams.get('webcodecs') !== 'false'
  const legacyJsonMode = !queryTransport && !useBinaryQuery
  return {
    targetId,
    initialMode,
    initialWidth,
    initialHeight,
    initialDpr,
    queryTransport,
    isRemoteMeshHint,
    clientSupportsWebCodecs,
    legacyJsonMode,
  }
}
