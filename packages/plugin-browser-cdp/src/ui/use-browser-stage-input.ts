import { type MutableRefObject, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { BrowserLightInteractAction, PublicBrowserSessionSummary } from '../types.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'

export interface CachedStageRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/**
 * Caches the stage element's bounding rect via `ResizeObserver` + window resize/scroll
 * invalidation so 120Hz `pointermove` events do not trigger synchronous `getBoundingClientRect`
 * layout thrashing on every tick.
 */
export function useCachedStageRect(stageRef: RefObject<HTMLDivElement | null>) {
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 720,
    height: 480,
  })
  const cachedRectRef = useRef<CachedStageRect | null>(null)

  useEffect(() => {
    const el = stageRef.current
    if (!el) return

    const updateSizeIfChanged = (width: number, height: number) => {
      const nextW = Math.round(width)
      const nextH = Math.round(height)
      if (nextW <= 0 || nextH <= 0) return
      setStageSize(prev => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }))
    }

    const invalidateRect = () => {
      cachedRectRef.current = null
    }

    const initialRect = el.getBoundingClientRect()
    if (initialRect.width > 0 && initialRect.height > 0) {
      cachedRectRef.current = {
        left: initialRect.left,
        top: initialRect.top,
        width: initialRect.width,
        height: initialRect.height,
      }
      updateSizeIfChanged(initialRect.width, initialRect.height)
    }

    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(entries => {
        cachedRectRef.current = null
        const rect = entries[0]?.contentRect
        if (rect && rect.width > 0 && rect.height > 0) {
          updateSizeIfChanged(rect.width, rect.height)
        }
      })
      observer.observe(el)
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', invalidateRect, { passive: true })
      window.addEventListener('scroll', invalidateRect, { capture: true, passive: true })
    }

    return () => {
      cachedRectRef.current = null
      observer?.disconnect()
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', invalidateRect)
        window.removeEventListener('scroll', invalidateRect, true)
      }
    }
  }, [stageRef])

  const getStageRect = useCallback((): CachedStageRect | null => {
    const cached = cachedRectRef.current
    if (cached && cached.width > 0 && cached.height > 0) return cached
    const el = stageRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      const next: CachedStageRect = {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      }
      cachedRectRef.current = next
      return next
    }
    return null
  }, [stageRef])

  return { stageSize, getStageRect }
}

const WS_HOVER_FRAME_MS = 16
const WHEEL_REMAINDER_RESET_MS = 150

/**
 * Lightly damps unintentional trackpad micro cross-axis jitter during dominant-axis scrolling
 * while preserving intentional diagonal scrolling.
 */
export function dampMicroCrossAxisDelta(
  dx: number,
  dy: number,
): { readonly dx: number; readonly dy: number; readonly dampedX: boolean; readonly dampedY: boolean } {
  if (Math.abs(dx) <= 1 && Math.abs(dy) >= 8) {
    return { dx: 0, dy, dampedX: dx !== 0, dampedY: false }
  }
  if (Math.abs(dy) <= 1 && Math.abs(dx) >= 8) {
    return { dx, dy: 0, dampedX: false, dampedY: dy !== 0 }
  }
  return { dx, dy, dampedX: false, dampedY: false }
}

/**
 * `requestAnimationFrame` (~16ms / 60Hz) coalesced WebSocket hover sender with leading-edge
 * dispatch for low-latency hover highlights and dynamic remote page cursor tracking.
 * Sends lightweight `{ type: 'hover', x, y, targetId }` frames over the existing
 * `/api/browser-cdp/stream` WebSocket without spamming HTTP requests, and automatically
 * suppresses hover RPCs during active wheel scrolling or pointer dragging.
 */
export function useBrowserWsHoverSender(options: {
  readonly wsRef: MutableRefObject<WebSocket | null>
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly resetRemoteCursor: () => void
  readonly suppressHoverUntilRef?: MutableRefObject<number> | undefined
  readonly pointerDownRef?: MutableRefObject<boolean> | undefined
}) {
  const { wsRef, session, resetRemoteCursor, suppressHoverUntilRef, pointerDownRef } = options
  const lastSentAtRef = useRef(0)
  const rafIdRef = useRef<number | undefined>(undefined)
  const fallbackTimerRef = useRef<number | undefined>(undefined)
  const pendingCoordsRef = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined)

  const clearScheduledFlush = useCallback(() => {
    if (rafIdRef.current !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = undefined
    }
    if (fallbackTimerRef.current !== undefined) {
      window.clearTimeout(fallbackTimerRef.current)
      fallbackTimerRef.current = undefined
    }
  }, [])

  useEffect(() => {
    return () => {
      clearScheduledFlush()
      pendingCoordsRef.current = undefined
    }
  }, [clearScheduledFlush, session?.sessionId, session?.activeTargetId])

  const isSuppressed = useCallback(() => {
    if (pointerDownRef?.current) return true
    if (suppressHoverUntilRef && Date.now() < suppressHoverUntilRef.current) return true
    return false
  }, [pointerDownRef, suppressHoverUntilRef])

  const emitNow = useCallback(
    (x: number, y: number) => {
      if (isSuppressed()) return
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      lastSentAtRef.current = Date.now()
      ws.send(
        JSON.stringify({
          type: 'hover',
          x,
          y,
          ...(session?.activeTargetId ? { targetId: session.activeTargetId } : {}),
        }),
      )
    },
    [isSuppressed, session?.activeTargetId, wsRef],
  )

  const sendHover = useCallback(
    (x: number, y: number, inViewport: boolean) => {
      if (!session || !inViewport) {
        clearScheduledFlush()
        pendingCoordsRef.current = undefined
        resetRemoteCursor()
        return
      }
      if (isSuppressed()) return
      const elapsed = Date.now() - lastSentAtRef.current
      if (rafIdRef.current === undefined && fallbackTimerRef.current === undefined && elapsed >= WS_HOVER_FRAME_MS) {
        pendingCoordsRef.current = undefined
        emitNow(x, y)
        return
      }
      pendingCoordsRef.current = { x, y }
      if (rafIdRef.current === undefined && fallbackTimerRef.current === undefined) {
        const flush = () => {
          rafIdRef.current = undefined
          fallbackTimerRef.current = undefined
          const next = pendingCoordsRef.current
          pendingCoordsRef.current = undefined
          if (next) emitNow(next.x, next.y)
        }
        if (typeof requestAnimationFrame === 'function') {
          rafIdRef.current = requestAnimationFrame(flush)
        } else {
          fallbackTimerRef.current = window.setTimeout(flush, WS_HOVER_FRAME_MS)
        }
      }
    },
    [clearScheduledFlush, emitNow, isSuppressed, resetRemoteCursor, session],
  )

  const cancelHover = useCallback(() => {
    clearScheduledFlush()
    pendingCoordsRef.current = undefined
    resetRemoteCursor()
  }, [clearScheduledFlush, resetRemoteCursor])

  return { sendHover, cancelHover }
}

/**
 * Registers a non-passive (`{ passive: false }`) wheel listener on the browser stage so scrolling
 * the remote page calls `preventDefault()` without fighting outer scroll containers.
 * Coalesces deltas per `requestAnimationFrame` (~16ms) and multiplexes them directly over the
 * open `/api/browser-cdp/stream` WebSocket, falling back cleanly to HTTP `POST /interact` only
 * when the WebSocket is unavailable.
 */
export function useBrowserStageWheel(options: {
  readonly api: BrowserCdpApiClient
  readonly stageRef: RefObject<HTMLDivElement | null>
  readonly wsRef?: MutableRefObject<WebSocket | null> | undefined
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly mode: 'review' | 'interact'
  readonly frameDimensions: { readonly width: number; readonly height: number }
  readonly onWheelActivity?: (() => void) | undefined
  readonly mapPointerToViewport: (
    clientX: number,
    clientY: number,
  ) => { readonly x: number; readonly y: number; readonly localX: number; readonly localY: number }
}): void {
  const { api, stageRef, wsRef, session, mode, frameDimensions, onWheelActivity, mapPointerToViewport } = options
  const mapRef = useRef(mapPointerToViewport)
  mapRef.current = mapPointerToViewport
  const onWheelActivityRef = useRef(onWheelActivity)
  onWheelActivityRef.current = onWheelActivity
  const frameHeightRef = useRef(frameDimensions.height)
  frameHeightRef.current = frameDimensions.height

  useEffect(() => {
    const el = stageRef.current
    if (!el || !session || mode !== 'interact') return

    let disposed = false
    let httpInFlight = false
    let rafId: number | undefined
    let fallbackTimer: number | undefined
    let remResetTimer: number | undefined
    let remX = 0
    let remY = 0
    let lastWheelAt = 0
    let pending: { x: number; y: number; deltaX: number; deltaY: number } | undefined

    const resetRemainders = () => {
      remX = 0
      remY = 0
      if (remResetTimer !== undefined) {
        window.clearTimeout(remResetTimer)
        remResetTimer = undefined
      }
    }

    const scheduleRemainderReset = () => {
      if (remResetTimer !== undefined) {
        window.clearTimeout(remResetTimer)
      }
      remResetTimer = window.setTimeout(() => {
        remResetTimer = undefined
        remX = 0
        remY = 0
      }, WHEEL_REMAINDER_RESET_MS)
    }

    const scheduleFlush = () => {
      if (disposed || rafId !== undefined || fallbackTimer !== undefined) return
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = undefined
          flush()
        })
      } else {
        fallbackTimer = window.setTimeout(() => {
          fallbackTimer = undefined
          flush()
        }, 16)
      }
    }

    const flush = () => {
      if (disposed || !pending) return
      const ws = wsRef?.current
      const wsOpen = Boolean(ws && ws.readyState === WebSocket.OPEN)
      if (!wsOpen && httpInFlight) return

      const batch = pending
      pending = undefined
      const damped = dampMicroCrossAxisDelta(batch.deltaX, batch.deltaY)
      if (damped.dampedX) remX = 0
      if (damped.dampedY) remY = 0
      const totalX = damped.dx + remX
      const totalY = damped.dy + remY
      const deltaX = Math.trunc(totalX) || 0
      const deltaY = Math.trunc(totalY) || 0
      remX = totalX - deltaX
      remY = totalY - deltaY
      if (deltaX === 0 && deltaY === 0) return

      if (wsOpen && ws) {
        try {
          ws.send(
            JSON.stringify({
              type: 'wheel',
              x: batch.x,
              y: batch.y,
              deltaX,
              deltaY,
              ...(session.activeTargetId ? { targetId: session.activeTargetId } : {}),
            }),
          )
          return
        } catch {
          // Fall back to HTTP below if WS send throws.
        }
      }

      httpInFlight = true
      void api
        .interact(
          session.sessionId,
          {
            kind: 'scroll',
            x: batch.x,
            y: batch.y,
            deltaX,
            deltaY,
          },
          session.activeTargetId,
        )
        .catch(() => {})
        .finally(() => {
          httpInFlight = false
          if (!disposed && pending) {
            scheduleFlush()
          }
        })
    }

    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      onWheelActivityRef.current?.()
      const now = Date.now()
      if (lastWheelAt > 0 && now - lastWheelAt >= WHEEL_REMAINDER_RESET_MS) {
        remX = 0
        remY = 0
      }
      lastWheelAt = now
      scheduleRemainderReset()
      const coords = mapRef.current(event.clientX, event.clientY)
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(240, frameHeightRef.current) : 1
      const rawDx = event.deltaX * factor
      const rawDy = event.deltaY * factor
      if (rawDx === 0 && rawDy === 0) return
      const damped = dampMicroCrossAxisDelta(rawDx, rawDy)
      if (damped.dampedX) remX = 0
      if (damped.dampedY) remY = 0
      const dx = damped.dx
      const dy = damped.dy
      if (dx === 0 && dy === 0) return
      if (pending) {
        pending.x = coords.x
        pending.y = coords.y
        pending.deltaX += dx
        pending.deltaY += dy
      } else {
        pending = { x: coords.x, y: coords.y, deltaX: dx, deltaY: dy }
      }
      scheduleFlush()
    }

    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      disposed = true
      resetRemainders()
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer)
      el.removeEventListener('wheel', onWheel)
    }
  }, [api, mode, session?.sessionId, session?.activeTargetId, stageRef, wsRef])
}

/**
 * Dispatch a click over the open stream WebSocket, falling back cleanly to HTTP `POST /interact`.
 */
export function dispatchBrowserClickInput(options: {
  readonly ws: WebSocket | null
  readonly api: BrowserCdpApiClient
  readonly session: PublicBrowserSessionSummary
  readonly x: number
  readonly y: number
  readonly button?: 'left' | 'right' | 'middle' | undefined
  readonly clickCount?: number | undefined
  readonly onError?: ((err: unknown) => void) | undefined
}): void {
  const { ws, api, session, x, y, button = 'left', clickCount = 1, onError } = options
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(
        JSON.stringify({
          type: 'click',
          x,
          y,
          button,
          clickCount,
          ...(session.activeTargetId ? { targetId: session.activeTargetId } : {}),
        }),
      )
      return
    } catch {
      // Fall back to HTTP below.
    }
  }
  void api
    .interact(session.sessionId, { kind: 'click', x, y, button, clickCount }, session.activeTargetId)
    .catch(err => onError?.(err))
}

/**
 * Dispatch a navigation / editing key press over the open stream WebSocket,
 * falling back cleanly to HTTP `POST /interact`.
 */
export function dispatchBrowserKeyInput(options: {
  readonly ws: WebSocket | null
  readonly api: BrowserCdpApiClient
  readonly session: PublicBrowserSessionSummary
  readonly key: Extract<BrowserLightInteractAction, { kind: 'pressKey' }>['key']
  readonly code?: string | undefined
  readonly keyCode?: number | undefined
  readonly modifiers?: number | undefined
  readonly text?: string | undefined
}): void {
  const { ws, api, session, key, code, keyCode, modifiers, text } = options
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(
        JSON.stringify({
          type: 'key',
          key,
          ...(code ? { code } : {}),
          ...(typeof keyCode === 'number' && keyCode > 0 ? { keyCode } : {}),
          ...(typeof modifiers === 'number' && modifiers > 0 ? { modifiers } : {}),
          ...(text ? { text } : {}),
          ...(session.activeTargetId ? { targetId: session.activeTargetId } : {}),
        }),
      )
      return
    } catch {
      // Fall back to HTTP below.
    }
  }
  void api
    .interact(
      session.sessionId,
      {
        kind: 'pressKey',
        key,
        ...(code ? { code } : {}),
        ...(typeof keyCode === 'number' && keyCode > 0 ? { keyCode } : {}),
        ...(typeof modifiers === 'number' && modifiers > 0 ? { modifiers } : {}),
        ...(text ? { text } : {}),
      },
      session.activeTargetId,
    )
    .catch(() => {})
}

/**
 * Dispatch committed IME / plain / pasted text over the open stream WebSocket,
 * falling back cleanly to HTTP `POST /interact`.
 */
export function dispatchBrowserInsertTextInput(options: {
  readonly ws: WebSocket | null
  readonly api: BrowserCdpApiClient
  readonly session: PublicBrowserSessionSummary
  readonly text: string
  readonly onError?: ((err: unknown) => void) | undefined
}): void {
  const { ws, api, session, text, onError } = options
  if (!text) return
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(
        JSON.stringify({
          type: 'insertText',
          text,
          ...(session.activeTargetId ? { targetId: session.activeTargetId } : {}),
        }),
      )
      return
    } catch {
      // Fall back to HTTP below.
    }
  }
  void api
    .interact(session.sessionId, { kind: 'insertText', text }, session.activeTargetId)
    .catch(err => onError?.(err))
}
