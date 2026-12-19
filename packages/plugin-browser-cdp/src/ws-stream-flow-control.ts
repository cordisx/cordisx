import type { SafeBrowserCursor } from './cursor-utils.js'
import type { BrowserFocusedInputRect } from './types.js'

export const MAX_IN_FLIGHT_CLIENT_FRAMES = 2
export const WS_CLIENT_ACK_TIMEOUT_MS = 120
export const SCROLL_HOVER_SUPPRESS_MS = 180
export const SCROLL_CURSOR_SUPPRESS_MS = 250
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
 * Serializes WS hover updates and suppresses `dispatchMouseMove` during active scroll cooldown
 * (`< 180ms` after the most recent wheel tick) so `mouseMoved` events never interrupt Chrome's
 * wheel scroll gesture latching. Once scrolling settles, the latest deferred hover flushes cleanly.
 */
export function createWsHoverCoordinator(options: {
  readonly dispatch: (input: {
    readonly x: number
    readonly y: number
    readonly targetId?: string | undefined
    readonly skipCursorProbe: boolean
  }) => Promise<SafeBrowserCursor | undefined>
  readonly onCursor: (cursor: SafeBrowserCursor) => void
  readonly scrollHoverSuppressMs?: number | undefined
  readonly scrollCursorSuppressMs?: number | undefined
  readonly now?: (() => number) | undefined
}): WsHoverCoordinator {
  const scrollHoverSuppressMs = options.scrollHoverSuppressMs ?? SCROLL_HOVER_SUPPRESS_MS
  const scrollCursorSuppressMs = options.scrollCursorSuppressMs ?? SCROLL_CURSOR_SUPPRESS_MS
  const now = options.now ?? (() => Date.now())

  let closed = false
  let hoverInFlight = false
  let pointerDragging = false
  let lastScrollAt = 0
  let pendingHover: PendingWsHover | undefined
  let deferTimer: NodeJS.Timeout | undefined

  const clearDeferTimer = () => {
    if (deferTimer !== undefined) {
      clearTimeout(deferTimer)
      deferTimer = undefined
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

  const drain = () => {
    if (closed || hoverInFlight || !pendingHover) return
    if (lastScrollAt > 0) {
      const elapsed = now() - lastScrollAt
      if (elapsed < scrollHoverSuppressMs) {
        scheduleDeferredDrain(scrollHoverSuppressMs - elapsed)
        return
      }
    }
    clearDeferTimer()
    const next = pendingHover
    pendingHover = undefined
    hoverInFlight = true
    const suppressCursorProbe = pointerDragging
      || (lastScrollAt > 0 && now() - lastScrollAt < scrollCursorSuppressMs)
      || next.probeCursor === false
    void options
      .dispatch({
        x: next.x,
        y: next.y,
        targetId: next.targetId,
        skipCursorProbe: suppressCursorProbe,
      })
      .then(cursor => {
        if (!closed && cursor) options.onCursor(cursor)
      })
      .catch(() => {})
      .finally(() => {
        hoverInFlight = false
        if (!closed && pendingHover) {
          drain()
        }
      })
  }

  return {
    enqueue(hover) {
      if (closed) return
      pendingHover = hover
      drain()
    },
    noteScrollActivity() {
      if (closed) return
      lastScrollAt = now()
      if (pendingHover) {
        scheduleDeferredDrain(scrollHoverSuppressMs)
      }
    },
    setPointerDragging(dragging) {
      pointerDragging = dragging
    },
    reset() {
      clearDeferTimer()
      pendingHover = undefined
    },
    dispose() {
      closed = true
      clearDeferTimer()
      pendingHover = undefined
    },
  }
}

export interface ClientAckWindow {
  readonly inFlightCount: number
  readonly lastAckedSeq: number
  markInFlight(seq: number): void
  waitForSlot(): Promise<void>
  trackFrame(seq: number, forceWait?: boolean): Promise<void>
  acknowledge(ackedSeq: number): void
  reset(): void
  dispose(): void
}

/**
 * Pipelined N-frame client-ack backpressure window (default `MAX_IN_FLIGHT_CLIENT_FRAMES = 2`).
 * - Allows up to `maxInFlight - 1` frames to resolve immediately after `ws.send` so Chrome's
 *   `Page.screencastFrameAck` sustains steady 60fps pacing without stop-and-wait sawtooth stalls.
 * - Awaits a client `{ type: 'ack', seq }` (or `timeoutMs = 120ms` safety expiry per seq) once
 *   the in-flight window is full (or socket write buffer is congested), preventing frame leaks.
 */
export function createClientAckWindow(options?: {
  readonly maxInFlight?: number | undefined
  readonly timeoutMs?: number | undefined
}): ClientAckWindow {
  const maxInFlight = Math.max(1, options?.maxInFlight ?? MAX_IN_FLIGHT_CLIENT_FRAMES)
  const timeoutMs = Math.max(1, options?.timeoutMs ?? WS_CLIENT_ACK_TIMEOUT_MS)

  let closed = false
  let lastAckedSeq = 0
  const inFlightFrames = new Map<number, NodeJS.Timeout>()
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
      clearTimeout(existing)
      inFlightFrames.delete(seq)
    }
    const timer = setTimeout(() => {
      if (inFlightFrames.delete(seq)) {
        releaseWaitersIfReady()
      }
    }, timeoutMs)
    inFlightFrames.set(seq, timer)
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
    for (const timer of inFlightFrames.values()) {
      clearTimeout(timer)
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
      for (const [seq, timer] of inFlightFrames) {
        if (seq <= ackedSeq) {
          clearTimeout(timer)
          inFlightFrames.delete(seq)
        }
      }
      releaseWaitersIfReady()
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
