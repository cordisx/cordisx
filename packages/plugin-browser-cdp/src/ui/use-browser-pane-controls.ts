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

  useEffect(() => {
    hasPaintedFrameRef.current = false
  }, [hasPaintedFrameRef, session?.sessionId, session?.activeTargetId])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !frameSrc) return
    const ctx2d = canvas.getContext('2d')
    if (!ctx2d) return
    const img = new Image()
    img.onload = () => {
      const nextWidth = img.naturalWidth || frameDimensions.width
      const nextHeight = img.naturalHeight || frameDimensions.height
      canvas.width = nextWidth
      canvas.height = nextHeight
      ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height)
      hasPaintedFrameRef.current = true
      if (nextWidth !== frameDimensions.width || nextHeight !== frameDimensions.height) {
        setFrameDimensions({ width: nextWidth, height: nextHeight })
      }
    }
    img.src = frameSrc
  }, [canvasRef, frameSrc, frameDimensions.height, frameDimensions.width, hasPaintedFrameRef])

  useEffect(() => {
    if (disableWebSocket || !session || typeof WebSocket === 'undefined') return
    const rect = stageRef.current?.getBoundingClientRect()
    const dpr = typeof window !== 'undefined' ? Math.max(1, Math.min(2, window.devicePixelRatio || 1)) : 1
    const wsUrl = api.buildStreamWsUrl(session.sessionId, {
      targetId: session.activeTargetId,
      mode: viewportMode,
      width: rect && rect.width > 120 ? Math.round(rect.width) : 1280,
      height: rect && rect.height > 120 ? Math.round(rect.height) : 800,
      dpr,
    })
    const socket = new WebSocket(wsUrl)
    wsRef.current = socket
    socket.onmessage = event => {
      try {
        const parsed = JSON.parse(String(event.data)) as { type?: string; frame?: ScreencastFramePayload }
        if (parsed.type === 'frame' && parsed.frame) {
          setFrameDimensions({
            width: parsed.frame.deviceWidth || 1280,
            height: parsed.frame.deviceHeight || 800,
          })
          setFrameSrc(`data:image/${parsed.frame.format};base64,${parsed.frame.data}`)
        }
      } catch { /* ignore malformed frame */ }
    }
    return () => {
      wsRef.current = null
      try {
        socket.close()
      } catch { /* ignore */ }
    }
  }, [api, disableWebSocket, session?.sessionId, session?.activeTargetId])

  return { frameDimensions }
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
