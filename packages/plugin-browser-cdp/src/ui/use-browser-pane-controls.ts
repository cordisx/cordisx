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
import { clampStreamDpr, decodeBinaryScreencastFrame, isArrayBufferLike } from '../screencast-frame-codec.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'
import {
  clearBrowserHistory,
  loadBrowserHistory,
  recordBrowserHistory,
  removeBrowserHistoryEntry,
  subscribeBrowserHistory,
} from './browser-history-store.js'
import { attachPersistedBrowserSession } from './browser-cdp-pane-utils.js'
import { createScreencastCanvasRenderer, type ScreencastCanvasRenderer } from './screencast-canvas-renderer.js'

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

export {
  type CachedStageRect,
  dispatchBrowserClickInput,
  dispatchBrowserKeyInput,
  useBrowserStageWheel,
  useBrowserWsHoverSender,
  useCachedStageRect,
} from './use-browser-stage-input.js'

export type BrowserStreamConnectionState = 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'error'

const RECONNECT_DELAYS_MS = [600, 1200, 2400, 4000] as const

export function useBrowserScreencastCanvas(options: {
  readonly api: BrowserCdpApiClient
  readonly disableWebSocket: boolean
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly mode?: 'review' | 'interact' | undefined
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
    mode = 'interact',
    viewportMode,
    initialFrameDataUrl,
    stageRef,
    canvasRef,
    hasPaintedFrameRef,
    wsRef,
  } = options
  const [frameDimensions, setFrameDimensions] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 800,
  })
  const [hasPaintedFrame, setHasPaintedFrame] = useState(Boolean(initialFrameDataUrl))
  const [streamState, setStreamState] = useState<BrowserStreamConnectionState>(
    initialFrameDataUrl ? 'streaming' : 'idle',
  )
  const [streamError, setStreamError] = useState<string | undefined>(undefined)
  const [reconnectToken, setReconnectToken] = useState(0)

  const hasMetadataDimensionsRef = useRef(false)
  const frameDimensionsRef = useRef(frameDimensions)
  frameDimensionsRef.current = frameDimensions
  const viewportModeRef = useRef(viewportMode)
  viewportModeRef.current = viewportMode
  const modeRef = useRef(mode)
  modeRef.current = mode
  const streamStateRef = useRef(streamState)
  streamStateRef.current = streamState
  const streamErrorRef = useRef(streamError)
  streamErrorRef.current = streamError
  const remoteCursorRef = useRef<SafeBrowserCursor>('default')
  const rendererRef = useRef<ScreencastCanvasRenderer | null>(null)

  const applyCanvasCursorDom = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const effective = modeRef.current === 'review' ? 'crosshair' : remoteCursorRef.current
    if (canvas.style.cursor !== effective) {
      canvas.style.cursor = effective
    }
    if (canvas.getAttribute('data-remote-cursor') !== effective) {
      canvas.setAttribute('data-remote-cursor', effective)
    }
  }, [canvasRef])

  const setStreamStateIfChanged = useCallback((next: BrowserStreamConnectionState) => {
    if (streamStateRef.current === next) return
    streamStateRef.current = next
    setStreamState(next)
  }, [])

  const setStreamErrorIfChanged = useCallback((next: string | undefined) => {
    if (streamErrorRef.current === next) return
    streamErrorRef.current = next
    setStreamError(next)
  }, [])

  const updateFrameDimensionsIfChanged = useCallback((nextW: number, nextH: number) => {
    if (nextW <= 0 || nextH <= 0) return
    const roundedW = Math.round(nextW)
    const roundedH = Math.round(nextH)
    const current = frameDimensionsRef.current
    if (current.width === roundedW && current.height === roundedH) return
    const next = { width: roundedW, height: roundedH }
    frameDimensionsRef.current = next
    setFrameDimensions(next)
  }, [])

  if (!rendererRef.current) {
    rendererRef.current = createScreencastCanvasRenderer({
      getCanvas: () => canvasRef.current,
      getFallbackDimensions: () => frameDimensionsRef.current,
      onFramePainted: ({ seq, drawWidth, drawHeight }) => {
        if (!hasPaintedFrameRef.current) {
          hasPaintedFrameRef.current = true
          setHasPaintedFrame(true)
        }
        // Only seed CSS dimensions from image natural size for static fixtures with zero WS metadata.
        if (!hasMetadataDimensionsRef.current && drawWidth > 0 && drawHeight > 0) {
          updateFrameDimensionsIfChanged(drawWidth, drawHeight)
        }
        const activeWs = wsRef.current
        if (seq > 0 && activeWs && activeWs.readyState === WebSocket.OPEN) {
          try {
            activeWs.send(JSON.stringify({ type: 'ack', seq }))
          } catch { /* ignore */ }
        }
      },
    })
  }

  useEffect(() => {
    return () => {
      rendererRef.current?.dispose()
      rendererRef.current = null
    }
  }, [])

  useEffect(() => {
    rendererRef.current?.reset()
    hasPaintedFrameRef.current = Boolean(initialFrameDataUrl)
    setHasPaintedFrame(Boolean(initialFrameDataUrl))
    hasMetadataDimensionsRef.current = false
    remoteCursorRef.current = 'default'
    applyCanvasCursorDom()
    if (initialFrameDataUrl) {
      rendererRef.current?.enqueueFrame({
        kind: 'dataUrl',
        dataUrl: initialFrameDataUrl,
        seq: 0,
        deviceWidth: 0,
        deviceHeight: 0,
      })
    }
  }, [applyCanvasCursorDom, hasPaintedFrameRef, initialFrameDataUrl, session?.sessionId, session?.activeTargetId])

  useEffect(() => {
    applyCanvasCursorDom()
  }, [applyCanvasCursorDom, mode, session?.sessionId])

  useEffect(() => {
    if (disableWebSocket || !session || typeof WebSocket === 'undefined') {
      setStreamStateIfChanged(initialFrameDataUrl ? 'streaming' : 'idle')
      setStreamErrorIfChanged(undefined)
      return
    }

    let disposed = false
    let retryIndex = 0
    let reconnectTimer: number | undefined
    let activeSocket: WebSocket | null = null
    let documentVisible = typeof document === 'undefined' ? true : !document.hidden
    let stageVisible = true
    let lastSentVisible = true

    const sendVisibilitySignal = (forceIfHidden = false) => {
      const nextVisible = documentVisible && stageVisible
      if (!forceIfHidden && nextVisible === lastSentVisible) return
      lastSentVisible = nextVisible
      const ws = activeSocket
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      if (forceIfHidden && nextVisible) return
      try {
        ws.send(JSON.stringify({ type: nextVisible ? 'resume' : 'pause' }))
      } catch { /* ignore */ }
    }

    const onVisibilityChange = () => {
      if (disposed) return
      documentVisible = !document.hidden
      sendVisibilitySignal()
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    let visibilityObserver: IntersectionObserver | undefined
    const stageEl = stageRef.current
    if (stageEl && typeof IntersectionObserver !== 'undefined') {
      visibilityObserver = new IntersectionObserver(entries => {
        if (disposed) return
        const entry = entries[entries.length - 1]
        if (!entry) return
        stageVisible = entry.isIntersecting
        sendVisibilitySignal()
      })
      visibilityObserver.observe(stageEl)
    }

    const handleBinaryPacket = (buffer: ArrayBuffer | ArrayBufferView) => {
      if (disposed) return
      const decoded = decodeBinaryScreencastFrame(buffer)
      if (!decoded) return
      retryIndex = 0
      setStreamErrorIfChanged(undefined)
      setStreamStateIfChanged('streaming')
      if (decoded.deviceWidth > 0 && decoded.deviceHeight > 0) {
        hasMetadataDimensionsRef.current = true
        updateFrameDimensionsIfChanged(decoded.deviceWidth, decoded.deviceHeight)
      }
      rendererRef.current?.enqueueFrame({
        kind: 'binary',
        bytes: decoded.imageBytes,
        mimeType: decoded.mimeType,
        seq: decoded.seq,
        deviceWidth: decoded.deviceWidth,
        deviceHeight: decoded.deviceHeight,
      })
    }

    const openSocket = () => {
      if (disposed) return
      setStreamStateIfChanged(retryIndex === 0 ? 'connecting' : 'reconnecting')
      const rect = stageRef.current?.getBoundingClientRect()
      const dpr = typeof window !== 'undefined' ? clampStreamDpr(window.devicePixelRatio || 1) : 1
      const wsUrl = api.buildStreamWsUrl(session.sessionId, {
        targetId: session.activeTargetId,
        mode: viewportModeRef.current,
        width: rect && rect.width > 120 ? Math.round(rect.width) : 1280,
        height: rect && rect.height > 120 ? Math.round(rect.height) : 800,
        dpr,
        binary: true,
      })
      const socket = new WebSocket(wsUrl)
      try {
        socket.binaryType = 'arraybuffer'
      } catch { /* ignore in custom test sockets */ }
      activeSocket = socket
      wsRef.current = socket

      let receivedFatalError = false

      socket.onopen = () => {
        if (disposed || activeSocket !== socket) return
        sendVisibilitySignal(true)
      }

      socket.onmessage = event => {
        if (disposed) return
        const data = event.data as unknown
        if (isArrayBufferLike(data) || ArrayBuffer.isView(data)) {
          handleBinaryPacket(data)
          return
        }
        if (typeof Blob !== 'undefined' && data instanceof Blob) {
          void data.arrayBuffer().then(buf => handleBinaryPacket(buf)).catch(() => {})
          return
        }
        try {
          const parsed = JSON.parse(String(data)) as {
            type?: string
            frame?: ScreencastFramePayload
            cursor?: unknown
            message?: string
          }
          if (parsed.type === 'frame' && parsed.frame) {
            retryIndex = 0
            setStreamErrorIfChanged(undefined)
            setStreamStateIfChanged('streaming')
            if (parsed.frame.deviceWidth > 0 && parsed.frame.deviceHeight > 0) {
              hasMetadataDimensionsRef.current = true
              updateFrameDimensionsIfChanged(parsed.frame.deviceWidth, parsed.frame.deviceHeight)
            }
            rendererRef.current?.enqueueFrame({
              kind: 'dataUrl',
              dataUrl: `data:image/${parsed.frame.format};base64,${parsed.frame.data}`,
              seq: parsed.frame.seq,
              deviceWidth: parsed.frame.deviceWidth,
              deviceHeight: parsed.frame.deviceHeight,
            })
          } else if (parsed.type === 'cursor') {
            remoteCursorRef.current = sanitizeRemoteCursor(parsed.cursor)
            applyCanvasCursorDom()
          } else if (parsed.type === 'error') {
            receivedFatalError = true
            setStreamErrorIfChanged(parsed.message || 'Screencast error')
            setStreamStateIfChanged('error')
          }
        } catch { /* ignore malformed frame */ }
      }

      const scheduleReconnect = () => {
        if (disposed || activeSocket !== socket) return
        if (receivedFatalError) return
        if (retryIndex < RECONNECT_DELAYS_MS.length) {
          const delay = RECONNECT_DELAYS_MS[retryIndex]!
          retryIndex += 1
          setStreamStateIfChanged('reconnecting')
          reconnectTimer = window.setTimeout(openSocket, delay)
        } else {
          setStreamStateIfChanged('error')
        }
      }

      socket.onerror = () => {
        if (!disposed && !receivedFatalError && streamErrorRef.current === undefined) {
          setStreamErrorIfChanged('Stream connection interrupted')
        }
      }
      socket.onclose = () => {
        if (wsRef.current === socket) wsRef.current = null
        if (!disposed) {
          remoteCursorRef.current = 'default'
          applyCanvasCursorDom()
        }
        scheduleReconnect()
      }
    }

    openSocket()

    return () => {
      disposed = true
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      visibilityObserver?.disconnect()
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
    applyCanvasCursorDom,
    disableWebSocket,
    initialFrameDataUrl,
    reconnectToken,
    session?.sessionId,
    session?.activeTargetId,
    setStreamErrorIfChanged,
    setStreamStateIfChanged,
    stageRef,
    updateFrameDimensionsIfChanged,
    wsRef,
  ])

  const retryStream = useCallback(() => {
    setStreamErrorIfChanged(undefined)
    setReconnectToken(n => n + 1)
  }, [setStreamErrorIfChanged])

  const resetRemoteCursor = useCallback(() => {
    remoteCursorRef.current = 'default'
    applyCanvasCursorDom()
  }, [applyCanvasCursorDom])

  return { frameDimensions, hasPaintedFrame, streamState, streamError, resetRemoteCursor, retryStream }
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
