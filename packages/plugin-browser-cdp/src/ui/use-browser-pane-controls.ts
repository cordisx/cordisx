import {
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import type {
  BrowserFocusedInputRect,
  BrowserHistoryEntry,
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  CdpTargetInfo,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  ScreencastFramePayload,
} from '../types.js'
import { type SafeBrowserCursor, sanitizeRemoteCursor } from '../cursor-utils.js'
import { parseFocusedInputRect } from '../focus-rect-probe.js'
import {
  clampRawClientDpr,
  clampStreamDpr,
  decodeBinaryStreamPacket,
  isArrayBufferLike,
} from '../screencast-frame-codec.js'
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
import {
  type BrowserActiveTransport,
  type BrowserStreamAutoReason,
  type BrowserStreamMetricsStore,
  type BrowserStreamMode,
  createBrowserStreamMetricsStore,
  loadBrowserStreamMode,
  loadBrowserStreamQuality,
  type ResolvedStreamQuality,
  saveBrowserStreamMode,
  saveBrowserStreamQuality,
  type StreamQualityMode,
} from './stream-transport.js'
import { type BrowserWebRtcClient, createBrowserWebRtcClient } from './use-browser-webrtc-client.js'
import {
  createWebCodecsH264Renderer,
  isWebCodecsH264Supported,
  type WebCodecsH264Renderer,
} from './webcodecs-h264-renderer.js'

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
  dispatchBrowserInsertTextInput,
  dispatchBrowserKeyInput,
  useBrowserStageWheel,
  useBrowserWsHoverSender,
  useCachedStageRect,
} from './use-browser-stage-input.js'

export type BrowserStreamConnectionState = 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'error'

export interface BrowserTargetSwitchedPayload {
  readonly targetId: string
  readonly url?: string | undefined
  readonly title?: string | undefined
  readonly targets?: readonly CdpTargetInfo[] | undefined
}

export interface BrowserTargetDestroyedPayload {
  readonly targetId: string
  readonly targets?: readonly CdpTargetInfo[] | undefined
}

const RECONNECT_DELAYS_MS = [600, 1200, 2400, 4000] as const

export function applyTargetDestroyedToPaneState(
  payload: BrowserTargetDestroyedPayload,
  setters: {
    readonly setTargets: Dispatch<SetStateAction<readonly CdpTargetInfo[]>>
    readonly setSession: Dispatch<SetStateAction<PublicBrowserSessionSummary | undefined>>
    readonly setUrlInput: (next: string) => void
  },
): void {
  const remaining = payload.targets?.filter(t => t.targetId !== payload.targetId)
  if (remaining) {
    setters.setTargets(remaining)
  } else {
    setters.setTargets(prev => prev.filter(t => t.targetId !== payload.targetId))
  }
  if (!remaining || remaining.length === 0) {
    setters.setSession(prev => {
      if (!prev || prev.activeTargetId !== payload.targetId) return prev
      return undefined
    })
    setters.setUrlInput('')
  }
}

export function applyTargetSwitchedToPaneState(
  payload: BrowserTargetSwitchedPayload,
  setters: {
    readonly setTargets: (next: readonly CdpTargetInfo[]) => void
    readonly setSession: Dispatch<SetStateAction<PublicBrowserSessionSummary | undefined>>
    readonly setUrlInput: (next: string) => void
  },
): void {
  const nextTargets = payload.targets && payload.targets.length > 0 ? payload.targets : undefined
  if (nextTargets) setters.setTargets(nextTargets)
  const matched = nextTargets?.find(t => t.targetId === payload.targetId)
  const nextUrl = payload.url ?? matched?.url
  const nextTitle = payload.title ?? matched?.title
  setters.setSession(prev =>
    prev
      ? {
        ...prev,
        activeTargetId: payload.targetId,
        activeUrl: nextUrl ?? prev.activeUrl,
        activeTitle: nextTitle ?? prev.activeTitle,
      }
      : prev
  )
  if (nextUrl !== undefined) {
    setters.setUrlInput(nextUrl === 'about:blank' ? '' : nextUrl)
  }
}

export function useBrowserScreencastCanvas(options: {
  readonly api: BrowserCdpApiClient
  readonly disableWebSocket: boolean
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly mode?: 'review' | 'interact' | undefined
  readonly viewportMode: BrowserViewportMode
  readonly isRemoteNode?: boolean | undefined
  readonly initialFrameDataUrl?: string | undefined
  readonly stageRef: RefObject<HTMLDivElement | null>
  readonly canvasRef: RefObject<HTMLCanvasElement | null>
  readonly videoRef?: RefObject<HTMLVideoElement | null> | undefined
  readonly hasPaintedFrameRef: MutableRefObject<boolean>
  readonly wsRef: MutableRefObject<WebSocket | null>
  readonly onFocusRect?: ((rect: BrowserFocusedInputRect) => void) | undefined
  readonly onTargetSwitched?: ((payload: BrowserTargetSwitchedPayload) => void) | undefined
  readonly onTargetDestroyed?: ((payload: BrowserTargetDestroyedPayload) => void) | undefined
}) {
  const {
    api,
    disableWebSocket,
    session,
    mode = 'interact',
    viewportMode,
    isRemoteNode = false,
    initialFrameDataUrl,
    stageRef,
    canvasRef,
    videoRef,
    hasPaintedFrameRef,
    wsRef,
    onFocusRect,
    onTargetSwitched,
    onTargetDestroyed,
  } = options
  const [frameDimensions, setFrameDimensions] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 800,
  })
  const [hasPaintedFrame, setHasPaintedFrame] = useState(Boolean(initialFrameDataUrl))
  const [webrtcActive, setWebrtcActive] = useState(false)
  const [streamMode, setStreamModeState] = useState<BrowserStreamMode>(() => loadBrowserStreamMode())
  const [streamQuality, setStreamQualityState] = useState<StreamQualityMode>(() => loadBrowserStreamQuality())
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
  const isRemoteNodeRef = useRef(isRemoteNode)
  isRemoteNodeRef.current = isRemoteNode
  const streamModeRef = useRef(streamMode)
  streamModeRef.current = streamMode
  const streamQualityRef = useRef(streamQuality)
  streamQualityRef.current = streamQuality
  const modeRef = useRef(mode)
  modeRef.current = mode
  const streamStateRef = useRef(streamState)
  streamStateRef.current = streamState
  const streamErrorRef = useRef(streamError)
  streamErrorRef.current = streamError
  const onFocusRectRef = useRef(onFocusRect)
  onFocusRectRef.current = onFocusRect
  const onTargetSwitchedRef = useRef(onTargetSwitched)
  onTargetSwitchedRef.current = onTargetSwitched
  const onTargetDestroyedRef = useRef(onTargetDestroyed)
  onTargetDestroyedRef.current = onTargetDestroyed
  const activeTargetIdRef = useRef<string | undefined>(session?.activeTargetId)
  activeTargetIdRef.current = session?.activeTargetId
  const boundWsTargetIdRef = useRef<string | undefined>(session?.activeTargetId)
  const remoteCursorRef = useRef<SafeBrowserCursor>('default')
  const rendererRef = useRef<ScreencastCanvasRenderer | null>(null)
  const h264RendererRef = useRef<WebCodecsH264Renderer | null>(null)
  const webrtcClientRef = useRef<BrowserWebRtcClient | null>(null)
  const metricsStoreRef = useRef<BrowserStreamMetricsStore | null>(null)
  if (!metricsStoreRef.current) {
    metricsStoreRef.current = createBrowserStreamMetricsStore()
  }

  const applyCanvasCursorDom = useCallback(() => {
    const effective = modeRef.current === 'review' ? 'crosshair' : remoteCursorRef.current
    const targets: Array<HTMLElement | null | undefined> = [canvasRef.current, videoRef?.current]
    for (const el of targets) {
      if (!el) continue
      if (el.style.cursor !== effective) {
        el.style.cursor = effective
      }
      if (el.getAttribute('data-remote-cursor') !== effective) {
        el.setAttribute('data-remote-cursor', effective)
      }
    }
  }, [canvasRef, videoRef])

  const sendWsJson = useCallback(
    (payload: Record<string, unknown>) => {
      const activeWs = wsRef.current
      if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return
      try {
        activeWs.send(JSON.stringify(payload))
      } catch { /* ignore */ }
    },
    [wsRef],
  )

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
        metricsStoreRef.current?.recordFrame(1)
        if (!hasPaintedFrameRef.current) {
          hasPaintedFrameRef.current = true
          setHasPaintedFrame(true)
        }
        // Only seed CSS dimensions from image natural size for static fixtures with zero WS metadata.
        if (!hasMetadataDimensionsRef.current && drawWidth > 0 && drawHeight > 0) {
          updateFrameDimensionsIfChanged(drawWidth, drawHeight)
        }
        if (seq > 0) {
          sendWsJson({ type: 'ack', seq })
        }
      },
    })
  }

  if (!h264RendererRef.current) {
    h264RendererRef.current = createWebCodecsH264Renderer({
      getCanvas: () => canvasRef.current,
      getFallbackDimensions: () => frameDimensionsRef.current,
      onFramePainted: ({ seq, drawWidth, drawHeight }) => {
        metricsStoreRef.current?.recordFrame(1)
        if (!hasPaintedFrameRef.current) {
          hasPaintedFrameRef.current = true
          setHasPaintedFrame(true)
        }
        if (!hasMetadataDimensionsRef.current && drawWidth > 0 && drawHeight > 0) {
          updateFrameDimensionsIfChanged(drawWidth, drawHeight)
        }
        if (seq > 0) {
          sendWsJson({ type: 'ack', seq })
        }
      },
      onChunkSkipped: seq => {
        if (seq > 0) {
          sendWsJson({ type: 'ack', seq })
        }
      },
      onFatalError: () => {
        metricsStoreRef.current?.setTransport('binary', { fallbackReason: 'webcodecs-error' })
        sendWsJson({ type: 'setTransport', transport: 'binary' })
      },
    })
  }

  if (!webrtcClientRef.current) {
    webrtcClientRef.current = createBrowserWebRtcClient({
      getVideoElement: () => videoRef?.current ?? null,
      sendSignal: payload => sendWsJson(payload),
      onActiveChange: active => {
        setWebrtcActive(active)
        if (active) {
          if (!hasPaintedFrameRef.current) {
            hasPaintedFrameRef.current = true
            setHasPaintedFrame(true)
          }
          setStreamErrorIfChanged(undefined)
          setStreamStateIfChanged('streaming')
          metricsStoreRef.current?.setTransport('webrtc')
          applyCanvasCursorDom()
        }
      },
      onVideoDimensions: (width, height) => {
        hasMetadataDimensionsRef.current = true
        updateFrameDimensionsIfChanged(width, height)
      },
      onVideoFrame: count => {
        metricsStoreRef.current?.recordFrame(count ?? 1)
      },
    })
  }

  useEffect(() => {
    return () => {
      webrtcClientRef.current?.stop()
      webrtcClientRef.current = null
      h264RendererRef.current?.dispose()
      h264RendererRef.current = null
      rendererRef.current?.dispose()
      rendererRef.current = null
      metricsStoreRef.current?.stop()
    }
  }, [])

  useEffect(() => {
    webrtcClientRef.current?.stop()
    h264RendererRef.current?.reset()
    rendererRef.current?.reset()
    metricsStoreRef.current?.reset()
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
    const nextTargetId = session?.activeTargetId
    if (!session?.sessionId || !nextTargetId) return
    if (boundWsTargetIdRef.current === nextTargetId) return
    boundWsTargetIdRef.current = nextTargetId
    sendWsJson({ type: 'switchTarget', targetId: nextTargetId })
  }, [sendWsJson, session?.activeTargetId, session?.sessionId])

  useEffect(() => {
    applyCanvasCursorDom()
  }, [applyCanvasCursorDom, mode, session?.sessionId, webrtcActive])

  const handleStreamModeChange = useCallback(
    (nextMode: BrowserStreamMode) => {
      streamModeRef.current = nextMode
      setStreamModeState(nextMode)
      saveBrowserStreamMode(nextMode)
      if (nextMode !== 'webrtc' && nextMode !== 'auto') {
        webrtcClientRef.current?.stop()
      }
      if (nextMode !== 'h264') {
        h264RendererRef.current?.reset()
      }
      sendWsJson({ type: 'setTransport', transport: nextMode })
    },
    [sendWsJson],
  )

  const handleStreamQualityChange = useCallback(
    (nextQuality: StreamQualityMode) => {
      streamQualityRef.current = nextQuality
      setStreamQualityState(nextQuality)
      saveBrowserStreamQuality(nextQuality)
      metricsStoreRef.current?.setStreamState({
        qualityMode: nextQuality,
        ...(nextQuality !== 'auto' ? { resolvedQuality: nextQuality } : {}),
      })
      sendWsJson({ type: 'setQuality', quality: nextQuality })
    },
    [sendWsJson],
  )

  useEffect(() => {
    if (disableWebSocket || !session || typeof WebSocket === 'undefined') {
      metricsStoreRef.current?.stop()
      setStreamStateIfChanged(initialFrameDataUrl ? 'streaming' : 'idle')
      setStreamErrorIfChanged(undefined)
      return
    }

    metricsStoreRef.current?.start()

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
      const decoded = decodeBinaryStreamPacket(buffer)
      if (!decoded) return
      retryIndex = 0
      setStreamErrorIfChanged(undefined)
      setStreamStateIfChanged('streaming')
      if (decoded.deviceWidth > 0 && decoded.deviceHeight > 0) {
        hasMetadataDimensionsRef.current = true
        updateFrameDimensionsIfChanged(decoded.deviceWidth, decoded.deviceHeight)
      }
      if (decoded.kind === 'h264') {
        if (metricsStoreRef.current?.getSnapshot().activeTransport !== 'h264') {
          metricsStoreRef.current?.setTransport('h264')
        }
        h264RendererRef.current?.enqueueChunk({
          data: decoded.data,
          isKeyframe: decoded.isKeyframe,
          seq: decoded.seq,
          deviceWidth: decoded.deviceWidth,
          deviceHeight: decoded.deviceHeight,
        })
        return
      }
      if (metricsStoreRef.current?.getSnapshot().activeTransport !== 'binary') {
        metricsStoreRef.current?.setTransport('binary')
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
      const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
      const dpr = streamQualityRef.current === 'auto'
        ? clampRawClientDpr(rawDpr)
        : clampStreamDpr(rawDpr, streamQualityRef.current)
      const initialTargetId = activeTargetIdRef.current
      boundWsTargetIdRef.current = initialTargetId
      const wsUrl = api.buildStreamWsUrl(session.sessionId, {
        targetId: initialTargetId,
        mode: viewportModeRef.current,
        width: rect && rect.width > 120 ? Math.round(rect.width) : 1280,
        height: rect && rect.height > 120 ? Math.round(rect.height) : 800,
        dpr,
        binary: true,
        transport: streamModeRef.current,
        quality: streamQualityRef.current,
        remote: isRemoteNodeRef.current,
        webcodecs: isWebCodecsH264Supported(),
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
            ts?: number
            frame?: ScreencastFramePayload
            cursor?: unknown
            message?: string
            activeTransport?: BrowserActiveTransport
            qualityMode?: StreamQualityMode
            resolvedQuality?: ResolvedStreamQuality
            qualityPreset?: ResolvedStreamQuality
            rttMs?: number
            autoReason?: BrowserStreamAutoReason
            encoder?: string
            fallbackReason?: string
            sdp?: string
            candidate?: Record<string, unknown>
            targetId?: string
            url?: string
            title?: string
            targets?: readonly CdpTargetInfo[]
          }
          if (parsed.type === 'netPing' && typeof parsed.ts === 'number' && Number.isFinite(parsed.ts)) {
            if (socket.readyState === WebSocket.OPEN) {
              try {
                socket.send(JSON.stringify({ type: 'netPong', ts: parsed.ts }))
              } catch { /* ignore */ }
            }
            return
          }
          if (parsed.type === 'frame' && parsed.frame) {
            retryIndex = 0
            setStreamErrorIfChanged(undefined)
            setStreamStateIfChanged('streaming')
            if (metricsStoreRef.current?.getSnapshot().activeTransport !== 'json') {
              metricsStoreRef.current?.setTransport('json')
            }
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
          } else if (parsed.type === 'transport' && parsed.activeTransport) {
            const resolvedQuality = parsed.resolvedQuality ?? parsed.qualityPreset
            metricsStoreRef.current?.setTransport(parsed.activeTransport, {
              qualityMode: parsed.qualityMode,
              resolvedQuality,
              qualityPreset: resolvedQuality,
              rttMs: typeof parsed.rttMs === 'number' && Number.isFinite(parsed.rttMs) ? parsed.rttMs : undefined,
              autoReason: parsed.autoReason,
              encoder: parsed.encoder,
              fallbackReason: parsed.fallbackReason,
            })
            if (parsed.activeTransport !== 'webrtc') {
              webrtcClientRef.current?.stop()
            }
            if (parsed.activeTransport !== 'h264') {
              h264RendererRef.current?.reset()
            }
          } else if (parsed.type === 'streamState') {
            const resolvedQuality = parsed.resolvedQuality ?? parsed.qualityPreset
            metricsStoreRef.current?.setStreamState({
              ...(parsed.activeTransport ? { activeTransport: parsed.activeTransport } : {}),
              qualityMode: parsed.qualityMode,
              resolvedQuality,
              qualityPreset: resolvedQuality,
              rttMs: typeof parsed.rttMs === 'number' && Number.isFinite(parsed.rttMs) ? parsed.rttMs : undefined,
            })
          } else if (parsed.type === 'webrtc-offer' && typeof parsed.sdp === 'string') {
            void webrtcClientRef.current?.handleOffer(parsed.sdp)
          } else if (parsed.type === 'webrtc-ice' && parsed.candidate && typeof parsed.candidate === 'object') {
            void webrtcClientRef.current?.handleIceCandidate(parsed.candidate)
          } else if (parsed.type === 'webrtc-fallback') {
            webrtcClientRef.current?.stop()
          } else if (parsed.type === 'cursor') {
            remoteCursorRef.current = sanitizeRemoteCursor(parsed.cursor)
            applyCanvasCursorDom()
          } else if (parsed.type === 'focusRect') {
            onFocusRectRef.current?.(parseFocusedInputRect(parsed))
          } else if (parsed.type === 'targetSwitched' && typeof parsed.targetId === 'string' && parsed.targetId) {
            boundWsTargetIdRef.current = parsed.targetId
            webrtcClientRef.current?.stop()
            h264RendererRef.current?.reset()
            remoteCursorRef.current = 'default'
            applyCanvasCursorDom()
            onTargetSwitchedRef.current?.({
              targetId: parsed.targetId,
              url: typeof parsed.url === 'string' ? parsed.url : undefined,
              title: typeof parsed.title === 'string' ? parsed.title : undefined,
              targets: Array.isArray(parsed.targets) ? parsed.targets : undefined,
            })
          } else if (parsed.type === 'targetDestroyed' && typeof parsed.targetId === 'string' && parsed.targetId) {
            if (boundWsTargetIdRef.current === parsed.targetId) boundWsTargetIdRef.current = undefined
            webrtcClientRef.current?.stop()
            h264RendererRef.current?.reset()
            remoteCursorRef.current = 'default'
            applyCanvasCursorDom()
            onTargetDestroyedRef.current?.({
              targetId: parsed.targetId,
              targets: Array.isArray(parsed.targets) ? parsed.targets : undefined,
            })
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
        webrtcClientRef.current?.stop()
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
      metricsStoreRef.current?.stop()
      webrtcClientRef.current?.stop()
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

  return {
    frameDimensions,
    hasPaintedFrame,
    webrtcActive,
    streamMode,
    streamQuality,
    streamMetricsStore: metricsStoreRef.current,
    streamState,
    streamError,
    handleStreamModeChange,
    handleStreamQualityChange,
    resetRemoteCursor,
    retryStream,
  }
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
