import { type MutableRefObject, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type {
  BrowserHistoryEntry,
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  CdpTargetInfo,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  ScreencastFramePayload,
} from '../types.js'
import { type SafeBrowserCursor, sanitizeRemoteCursor } from '../cursor-utils.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'
import {
  clearBrowserHistory,
  loadBrowserHistory,
  recordBrowserHistory,
  removeBrowserHistoryEntry,
  subscribeBrowserHistory,
} from './browser-history-store.js'
import { attachPersistedBrowserSession } from './browser-cdp-pane-utils.js'

export function useBrowserPaneHistoryAndFullscreen(options: {
  readonly paneRootRef: RefObject<HTMLDivElement | null>
  readonly initialHistory?: readonly BrowserHistoryEntry[] | undefined
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly faviconDataUrl?: string | undefined
  readonly selectedNode?: BrowserMeshNodeSummary | undefined
  readonly activeProfile?: PublicBrowserProfile | undefined
}) {
  const { paneRootRef, initialHistory, session, faviconDataUrl, selectedNode, activeProfile } = options
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [historyEntries, setHistoryEntries] = useState<readonly BrowserHistoryEntry[]>(() =>
    initialHistory ? [...initialHistory] : loadBrowserHistory()
  )

  useEffect(() => {
    if (initialHistory) return
    return subscribeBrowserHistory(() => setHistoryEntries(loadBrowserHistory()))
  }, [initialHistory])

  // Record every visited http(s) URL inside CordisX Browser tabs (bounded 200 entries)
  useEffect(() => {
    if (initialHistory || !session?.activeUrl) return
    if (!/^https?:\/\//iu.test(session.activeUrl)) return
    const next = recordBrowserHistory({
      url: session.activeUrl,
      title: session.activeTitle,
      faviconDataUrl,
      deviceLabel: selectedNode?.displayName,
      accountLabel: activeProfile?.accountLabel ?? activeProfile?.name ?? session.profileName,
    })
    setHistoryEntries(next)
  }, [
    activeProfile?.accountLabel,
    activeProfile?.name,
    faviconDataUrl,
    initialHistory,
    selectedNode?.displayName,
    session?.activeTitle,
    session?.activeUrl,
    session?.profileName,
  ])

  // Track native Fullscreen API state + Esc exit for CSS overlay fallback
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onFsChange = () => {
      if (paneRootRef.current && document.fullscreenElement === paneRootRef.current) {
        setIsFullscreen(true)
      } else if (!document.fullscreenElement) {
        setIsFullscreen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isFullscreen) {
        setIsFullscreen(false)
        if (document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => {})
        }
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isFullscreen, paneRootRef])

  const handleToggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      setIsFullscreen(false)
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => {})
      }
      return
    }
    setIsFullscreen(true)
    const el = paneRootRef.current
    if (el && typeof el.requestFullscreen === 'function') {
      void el.requestFullscreen().catch(() => {})
    }
  }, [isFullscreen, paneRootRef])

  const handleRemoveHistoryEntry = useCallback((id: string) => {
    setHistoryEntries(removeBrowserHistoryEntry(id))
  }, [])

  const handleClearHistory = useCallback(() => {
    setHistoryEntries(clearBrowserHistory())
  }, [])

  return {
    isFullscreen,
    historyEntries,
    handleToggleFullscreen,
    handleRemoveHistoryEntry,
    handleClearHistory,
  }
}

export type BrowserStreamConnectionState = 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'error'

const RECONNECT_DELAYS_MS = [600, 1200, 2400, 4000] as const

export function useBrowserScreencastCanvas(options: {
  readonly api: BrowserCdpApiClient
  readonly disableWebSocket: boolean
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly viewportMode: BrowserViewportMode
  readonly initialFrameDataUrl?: string | undefined
  readonly stageRef: RefObject<HTMLDivElement | null>
  readonly canvasRef: RefObject<HTMLCanvasElement | null>
  readonly hasPaintedFrameRef: MutableRefObject<boolean>
  readonly wsRef: MutableRefObject<WebSocket | null>
}) {
  const {
    api,
    disableWebSocket,
    session,
    viewportMode,
    initialFrameDataUrl,
    stageRef,
    canvasRef,
    hasPaintedFrameRef,
    wsRef,
  } = options
  const [frameSrc, setFrameSrc] = useState<string | undefined>(initialFrameDataUrl)
  const [frameDimensions, setFrameDimensions] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 800,
  })
  const [hasPaintedFrame, setHasPaintedFrame] = useState(Boolean(initialFrameDataUrl))
  const [streamState, setStreamState] = useState<BrowserStreamConnectionState>(
    initialFrameDataUrl ? 'streaming' : 'idle',
  )
  const [streamError, setStreamError] = useState<string | undefined>(undefined)
  const [remoteCursor, setRemoteCursor] = useState<SafeBrowserCursor>('default')
  const [reconnectToken, setReconnectToken] = useState(0)
  const hasMetadataDimensionsRef = useRef(false)
  const frameDimensionsRef = useRef(frameDimensions)
  frameDimensionsRef.current = frameDimensions
  const viewportModeRef = useRef(viewportMode)
  viewportModeRef.current = viewportMode

  useEffect(() => {
    hasPaintedFrameRef.current = Boolean(initialFrameDataUrl)
    setHasPaintedFrame(Boolean(initialFrameDataUrl))
    hasMetadataDimensionsRef.current = false
    setRemoteCursor('default')
  }, [hasPaintedFrameRef, initialFrameDataUrl, session?.sessionId, session?.activeTargetId])

  // Paint decoded frame onto canvas at full physical resolution WITHOUT clobbering CSS `frameDimensions`.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !frameSrc) return
    const ctx2d = canvas.getContext('2d')
    if (!ctx2d) return
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      const drawWidth = img.naturalWidth || frameDimensionsRef.current.width
      const drawHeight = img.naturalHeight || frameDimensionsRef.current.height
      canvas.width = drawWidth
      canvas.height = drawHeight
      ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height)
      hasPaintedFrameRef.current = true
      setHasPaintedFrame(true)
      // Only seed CSS dimensions from image natural size for static fixtures with zero WS metadata.
      if (!hasMetadataDimensionsRef.current && img.naturalWidth > 0 && img.naturalHeight > 0) {
        setFrameDimensions(prev =>
          prev.width === img.naturalWidth && prev.height === img.naturalHeight
            ? prev
            : { width: img.naturalWidth, height: img.naturalHeight }
        )
      }
    }
    img.src = frameSrc
    return () => {
      cancelled = true
    }
  }, [canvasRef, frameSrc, hasPaintedFrameRef])

  useEffect(() => {
    if (disableWebSocket || !session || typeof WebSocket === 'undefined') {
      setStreamState(initialFrameDataUrl ? 'streaming' : 'idle')
      setStreamError(undefined)
      return
    }

    let disposed = false
    let retryIndex = 0
    let reconnectTimer: number | undefined
    let activeSocket: WebSocket | null = null

    const openSocket = () => {
      if (disposed) return
      setStreamState(retryIndex === 0 ? 'connecting' : 'reconnecting')
      const rect = stageRef.current?.getBoundingClientRect()
      const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1
      const wsUrl = api.buildStreamWsUrl(session.sessionId, {
        targetId: session.activeTargetId,
        mode: viewportModeRef.current,
        width: rect && rect.width > 120 ? Math.round(rect.width) : 1280,
        height: rect && rect.height > 120 ? Math.round(rect.height) : 800,
        dpr,
      })
      const socket = new WebSocket(wsUrl)
      activeSocket = socket
      wsRef.current = socket

      let receivedFatalError = false

      socket.onmessage = event => {
        if (disposed) return
        try {
          const parsed = JSON.parse(String(event.data)) as {
            type?: string
            frame?: ScreencastFramePayload
            cursor?: unknown
            message?: string
          }
          if (parsed.type === 'frame' && parsed.frame) {
            retryIndex = 0
            setStreamError(undefined)
            setStreamState('streaming')
            if (parsed.frame.deviceWidth > 0 && parsed.frame.deviceHeight > 0) {
              hasMetadataDimensionsRef.current = true
              const nextW = Math.round(parsed.frame.deviceWidth)
              const nextH = Math.round(parsed.frame.deviceHeight)
              setFrameDimensions(
                prev => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }),
              )
            }
            setFrameSrc(`data:image/${parsed.frame.format};base64,${parsed.frame.data}`)
          } else if (parsed.type === 'cursor') {
            setRemoteCursor(sanitizeRemoteCursor(parsed.cursor))
          } else if (parsed.type === 'error') {
            receivedFatalError = true
            setStreamError(parsed.message || 'Screencast error')
            setStreamState('error')
          }
        } catch { /* ignore malformed frame */ }
      }

      const scheduleReconnect = () => {
        if (disposed || activeSocket !== socket) return
        if (receivedFatalError) return
        if (retryIndex < RECONNECT_DELAYS_MS.length) {
          const delay = RECONNECT_DELAYS_MS[retryIndex]!
          retryIndex += 1
          setStreamState('reconnecting')
          reconnectTimer = window.setTimeout(openSocket, delay)
        } else {
          setStreamState('error')
        }
      }

      socket.onerror = () => {
        if (!disposed && !receivedFatalError) {
          setStreamError(prev => prev ?? 'Stream connection interrupted')
        }
      }
      socket.onclose = () => {
        if (wsRef.current === socket) wsRef.current = null
        if (!disposed) setRemoteCursor('default')
        scheduleReconnect()
      }
    }

    openSocket()

    return () => {
      disposed = true
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
      const socket = activeSocket
      activeSocket = null
      if (wsRef.current === socket) wsRef.current = null
      try {
        socket?.close()
      } catch { /* ignore */ }
    }
  }, [
    api,
    disableWebSocket,
    initialFrameDataUrl,
    reconnectToken,
    session?.sessionId,
    session?.activeTargetId,
    stageRef,
    wsRef,
  ])

  const retryStream = useCallback(() => {
    setStreamError(undefined)
    setReconnectToken(n => n + 1)
  }, [])

  const resetRemoteCursor = useCallback(() => {
    setRemoteCursor('default')
  }, [])

  return { frameDimensions, hasPaintedFrame, streamState, streamError, remoteCursor, resetRemoteCursor, retryStream }
}

const WS_HOVER_THROTTLE_MS = 85

/**
 * Throttled (~85ms) WebSocket hover sender for dynamic remote page cursor tracking.
 * Sends lightweight `{ type: 'hover', x, y, targetId }` frames over the existing
 * `/api/browser-cdp/stream` WebSocket without spamming HTTP requests.
 */
export function useBrowserWsHoverSender(options: {
  readonly wsRef: MutableRefObject<WebSocket | null>
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly resetRemoteCursor: () => void
}) {
  const { wsRef, session, resetRemoteCursor } = options
  const lastSentAtRef = useRef(0)
  const trailingTimerRef = useRef<number | undefined>(undefined)
  const pendingCoordsRef = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (trailingTimerRef.current !== undefined) {
        window.clearTimeout(trailingTimerRef.current)
        trailingTimerRef.current = undefined
      }
      pendingCoordsRef.current = undefined
    }
  }, [session?.sessionId, session?.activeTargetId])

  const emitNow = useCallback(
    (x: number, y: number) => {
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
    [session?.activeTargetId, wsRef],
  )

  const sendHover = useCallback(
    (x: number, y: number, inViewport: boolean) => {
      if (!session || !inViewport) {
        if (trailingTimerRef.current !== undefined) {
          window.clearTimeout(trailingTimerRef.current)
          trailingTimerRef.current = undefined
        }
        pendingCoordsRef.current = undefined
        resetRemoteCursor()
        return
      }
      const elapsed = Date.now() - lastSentAtRef.current
      if (elapsed >= WS_HOVER_THROTTLE_MS) {
        if (trailingTimerRef.current !== undefined) {
          window.clearTimeout(trailingTimerRef.current)
          trailingTimerRef.current = undefined
        }
        pendingCoordsRef.current = undefined
        emitNow(x, y)
        return
      }
      pendingCoordsRef.current = { x, y }
      if (trailingTimerRef.current === undefined) {
        trailingTimerRef.current = window.setTimeout(() => {
          trailingTimerRef.current = undefined
          const next = pendingCoordsRef.current
          pendingCoordsRef.current = undefined
          if (next) emitNow(next.x, next.y)
        }, WS_HOVER_THROTTLE_MS - elapsed)
      }
    },
    [emitNow, resetRemoteCursor, session],
  )

  const cancelHover = useCallback(() => {
    if (trailingTimerRef.current !== undefined) {
      window.clearTimeout(trailingTimerRef.current)
      trailingTimerRef.current = undefined
    }
    pendingCoordsRef.current = undefined
    resetRemoteCursor()
  }, [resetRemoteCursor])

  return { sendHover, cancelHover }
}

export function useBrowserViewportResizeSync(options: {
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly viewportMode: BrowserViewportMode
  readonly disableWebSocket: boolean
  readonly stageRef: RefObject<HTMLDivElement | null>
  readonly sendViewportToSession: (
    targetSession: PublicBrowserSessionSummary,
    nextMode: BrowserViewportMode,
    sizeOverride?: { readonly width: number; readonly height: number },
  ) => void
}): void {
  const { session, viewportMode, disableWebSocket, stageRef, sendViewportToSession } = options
  const syncedKeyRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!session) {
      syncedKeyRef.current = undefined
      return
    }
    const syncKey = `${session.sessionId}|${session.activeTargetId ?? ''}|${viewportMode}`
    if (disableWebSocket || syncedKeyRef.current !== undefined) {
      sendViewportToSession(session, viewportMode)
    }
    syncedKeyRef.current = syncKey
    const el = stageRef.current
    if (!el || viewportMode !== 'fit-pane' || typeof ResizeObserver === 'undefined') return
    let timer: number | undefined
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      if (!rect || rect.width < 120 || rect.height < 120) return
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        sendViewportToSession(session, 'fit-pane', { width: rect.width, height: rect.height })
      }, 100)
    })
    observer.observe(el)
    return () => {
      window.clearTimeout(timer)
      observer.disconnect()
    }
  }, [disableWebSocket, sendViewportToSession, session, stageRef, viewportMode])
}

/**
 * Registers a non-passive (`{ passive: false }`) wheel listener on the browser stage so scrolling
 * the remote page calls `preventDefault()` without fighting outer scroll containers, and smoothly
 * coalesces/batches rapid trackpad deltas (~40ms, non-overlapping) without flooding HTTP requests
 * or emitting noisy visual overlay effects.
 */
export function useBrowserStageWheel(options: {
  readonly api: BrowserCdpApiClient
  readonly stageRef: RefObject<HTMLDivElement | null>
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly mode: 'review' | 'interact'
  readonly frameDimensions: { readonly width: number; readonly height: number }
  readonly mapPointerToViewport: (
    clientX: number,
    clientY: number,
  ) => { readonly x: number; readonly y: number; readonly localX: number; readonly localY: number }
}): void {
  const { api, stageRef, session, mode, frameDimensions, mapPointerToViewport } = options
  const mapRef = useRef(mapPointerToViewport)
  mapRef.current = mapPointerToViewport
  const frameHeightRef = useRef(frameDimensions.height)
  frameHeightRef.current = frameDimensions.height

  useEffect(() => {
    const el = stageRef.current
    if (!el || !session || mode !== 'interact') return

    let disposed = false
    let inFlight = false
    let flushTimer: number | undefined
    let pending: { x: number; y: number; deltaX: number; deltaY: number } | undefined

    const flush = () => {
      flushTimer = undefined
      if (disposed || inFlight || !pending) return
      const batch = pending
      pending = undefined
      if (batch.deltaX === 0 && batch.deltaY === 0) return
      inFlight = true
      void api
        .interact(
          session.sessionId,
          {
            kind: 'scroll',
            x: batch.x,
            y: batch.y,
            deltaX: Math.round(batch.deltaX),
            deltaY: Math.round(batch.deltaY),
          },
          session.activeTargetId,
        )
        .catch(() => {})
        .finally(() => {
          inFlight = false
          if (!disposed && pending && flushTimer === undefined) {
            flushTimer = window.setTimeout(flush, 40)
          }
        })
    }

    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const coords = mapRef.current(event.clientX, event.clientY)
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(240, frameHeightRef.current) : 1
      const dx = event.deltaX * factor
      const dy = event.deltaY * factor
      if (dx === 0 && dy === 0) return
      if (pending) {
        pending.x = coords.x
        pending.y = coords.y
        pending.deltaX += dx
        pending.deltaY += dy
      } else {
        pending = { x: coords.x, y: coords.y, deltaX: dx, deltaY: dy }
      }
      if (!inFlight && flushTimer === undefined) {
        flushTimer = window.setTimeout(flush, 40)
      }
    }

    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      disposed = true
      if (flushTimer !== undefined) window.clearTimeout(flushTimer)
      el.removeEventListener('wheel', onWheel)
    }
  }, [api, mode, session?.sessionId, session?.activeTargetId, stageRef])
}

/**
 * One-shot mount attach for persisted sessionId or explicit launcher-click discoveredEndpointId.
 * Uses stable refs + `attemptedKeyRef` so React re-renders (profiles/nodes/context updates) or
 * Chrome 144+ user declines NEVER trigger repeated `startSession` / WebSocket connection loops.
 */
export function useBrowserInitialAttach(options: {
  readonly api: BrowserCdpApiClient
  readonly initialSession?: PublicBrowserSessionSummary | undefined
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly params: Readonly<Record<string, unknown>>
  readonly onAttached: (
    session: PublicBrowserSessionSummary,
    targets: readonly CdpTargetInfo[],
    activeTarget?: CdpTargetInfo,
  ) => void
  readonly onExplicitConnectFailed: (message: string) => void
}): void {
  const { api, initialSession, session, params, onAttached, onExplicitConnectFailed } = options
  const paramSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
  const paramDiscoveredEndpointId = typeof params.discoveredEndpointId === 'string'
    ? params.discoveredEndpointId
    : undefined
  const paramExplicitConnect = params.explicitConnect === true
  const paramTargetId = typeof params.targetId === 'string' ? params.targetId : undefined
  const paramUrl = typeof params.url === 'string' ? params.url : undefined
  const paramCreateNewTarget = params.createNewTarget === true

  const attemptedKeyRef = useRef<string | undefined>(undefined)
  const onAttachedRef = useRef(onAttached)
  onAttachedRef.current = onAttached
  const onFailedRef = useRef(onExplicitConnectFailed)
  onFailedRef.current = onExplicitConnectFailed

  useEffect(() => {
    if (initialSession || session) return
    if (!paramSessionId && !(paramDiscoveredEndpointId && paramExplicitConnect)) return
    const attachKey = `${paramSessionId ?? ''}|${paramDiscoveredEndpointId ?? ''}|${paramExplicitConnect ? '1' : '0'}|${
      paramTargetId ?? ''
    }|${paramCreateNewTarget ? '1' : '0'}`
    if (attemptedKeyRef.current === attachKey) return
    attemptedKeyRef.current = attachKey

    let active = true
    void attachPersistedBrowserSession(api, {
      sessionId: paramSessionId,
      discoveredEndpointId: paramDiscoveredEndpointId,
      explicitConnect: paramExplicitConnect,
      targetId: paramTargetId,
      url: paramUrl,
      createNewTarget: paramCreateNewTarget,
    })
      .then(attached => {
        if (!active || !attached) return
        onAttachedRef.current(attached.session, attached.targets, attached.activeTarget)
      })
      .catch(err => {
        if (!active || !paramDiscoveredEndpointId) return
        onFailedRef.current(err instanceof Error ? err.message : 'Failed to connect browser')
      })
    return () => {
      active = false
    }
  }, [
    api,
    initialSession,
    paramCreateNewTarget,
    paramDiscoveredEndpointId,
    paramExplicitConnect,
    paramSessionId,
    paramTargetId,
    paramUrl,
    session,
  ])
}
