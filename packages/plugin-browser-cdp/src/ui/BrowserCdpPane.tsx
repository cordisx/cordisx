import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type PaneVisualEffectEvent, usePaneVisualEffects } from 'cordisx/pane-effects/ui'
import type {
  BrowserFocusedInputRect,
  BrowserHistoryEntry,
  BrowserInspectResult,
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  CdpTargetInfo,
  ConversationPaneRenderContext,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
  PublicOpenBrowserWindow,
  ViewportBox,
} from '../types.js'
import { type BrowserCdpApiClient, createBrowserCdpApiClient } from './browser-cdp-api.js'
import {
  attachOpenBrowserWindow,
  buildBoundPaneUpdate,
  buildBrowserIconStack,
  clampAnchor,
  computeAspectFitViewportRect,
  computeDomHighlightRect,
  computeDragCommentTarget,
  computeDragSelectionStyle,
  cropRegionFromCanvas,
  filterProfilesForNode,
  mapStagePointerToViewport,
  resolveInitialViewportMode,
  sendViewportUpdateToApi,
} from './browser-cdp-pane-utils.js'
import { BrowserCdpStage, type BrowserPendingCommentTarget } from './BrowserCdpStage.js'
import { BrowserCdpToolbar } from './BrowserCdpToolbar.js'
import type { BrowserInlineImeProxyHandle, BrowserKeyboardInputPayload } from './BrowserInlineImeProxy.js'
import { clampBrowserZoom } from './browser-history-store.js'
import { BrowserSpecialPaneView } from './BrowserManageSubViews.js'
import { BrowserPagesSidebar } from './BrowserPagesSidebar.js'
import { useBrowserAddressOpen } from './use-browser-address-open.js'
import { useBrowserManageAndPages } from './use-browser-manage-actions.js'
import {
  applyTargetDestroyedToPaneState,
  applyTargetSwitchedToPaneState,
  dispatchBrowserClickInput,
  dispatchBrowserInsertTextInput,
  dispatchBrowserKeyInput,
  useBrowserInitialAttach,
  useBrowserPaneHistoryAndFullscreen,
  useBrowserScreencastCanvas,
  useBrowserStageWheel,
  useBrowserViewportResizeSync,
  useBrowserWsHoverSender,
  useCachedStageRect,
} from './use-browser-pane-controls.js'
import { useBrowserTabFavicons } from './use-browser-tab-favicons.js'

export type BrowserPaneInteractionMode = 'review' | 'interact'

export interface BrowserCdpPaneProps {
  readonly context: ConversationPaneRenderContext
  readonly apiClient?: BrowserCdpApiClient | undefined
  readonly initialSession?: PublicBrowserSessionSummary | undefined
  readonly initialNodes?: readonly BrowserMeshNodeSummary[] | undefined
  readonly initialProfiles?: readonly PublicBrowserProfile[] | undefined
  readonly initialOpenWindows?: readonly PublicOpenBrowserWindow[] | undefined
  readonly initialHistory?: readonly BrowserHistoryEntry[] | undefined
  readonly initialTargets?: readonly CdpTargetInfo[] | undefined
  readonly onNavigateToSettings?: ((path: string) => void) | undefined
  readonly initialFrameDataUrl?: string | undefined
  readonly initialHoverInspect?: BrowserInspectResult | undefined
  readonly initialCommentDraft?: {
    readonly inspected?: BrowserInspectResult | undefined
    readonly box: ViewportBox
  } | undefined
  readonly theme?: 'light' | 'dark' | undefined
  readonly disableWebSocket?: boolean | undefined
  readonly disableEffectsStream?: boolean | undefined
  readonly initialVisualEffects?: readonly PaneVisualEffectEvent[] | undefined
  readonly persistentVisualEffects?: boolean | undefined
}

interface DragSelectionState {
  readonly startX: number
  readonly startY: number
  readonly currentX: number
  readonly currentY: number
}

/**
 * Right-pane Browser Review & Light Control UI implementing `cordisx.conversation-pane/v1`.
 * Streams live CDP screencast frames onto a Canvas (zero `iframe`), defaults to
 * Review & Comment mode with DOM hover inspection + drag-box selection + native local
 * Chinese-IME comment popover, and provides Light Interaction mode when needed.
 */
export function BrowserCdpPane({
  context,
  apiClient: injectedApiClient,
  initialSession,
  initialNodes,
  initialProfiles,
  initialOpenWindows,
  initialHistory,
  initialTargets,
  onNavigateToSettings,
  initialFrameDataUrl,
  initialHoverInspect,
  initialCommentDraft,
  theme,
  disableWebSocket = false,
  disableEffectsStream = false,
  initialVisualEffects,
  persistentVisualEffects = false,
}: BrowserCdpPaneProps) {
  const api = useMemo(() => injectedApiClient ?? createBrowserCdpApiClient(), [injectedApiClient])
  const locale = context.locale ?? 'zh-CN'
  const zh = locale.toLowerCase().startsWith('zh')

  const initialMode: BrowserPaneInteractionMode = context.pane.params.mode === 'review'
      || Boolean(initialCommentDraft || initialHoverInspect)
    ? 'review'
    : 'interact'
  const [mode, setMode] = useState<BrowserPaneInteractionMode>(initialMode)
  const [nodes, setNodes] = useState<readonly BrowserMeshNodeSummary[]>(() =>
    initialNodes && initialNodes.length > 0
      ? initialNodes
      : [{ nodeId: 'self', displayName: zh ? '本机' : 'Local', isSelf: true }]
  )
  const [localNodeId, setLocalNodeId] = useState<string | undefined>(undefined)
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    initialSession?.targetNodeId
      ?? context.pane.targetNodeId
      ?? initialNodes?.[0]?.nodeId
      ?? 'self',
  )
  const [profiles, setProfiles] = useState<readonly PublicBrowserProfile[]>(initialProfiles ?? [])
  const [discovered, setDiscovered] = useState<readonly PublicDiscoveredChromeEndpoint[]>([])
  const [openWindows, setOpenWindows] = useState<readonly PublicOpenBrowserWindow[]>(initialOpenWindows ?? [])
  const [selectedSource, setSelectedSource] = useState<string>(
    typeof context.pane.params.profileId === 'string'
      ? `profile:${context.pane.params.profileId}`
      : initialSession?.profileId
      ? `profile:${initialSession.profileId}`
      : initialProfiles?.[0]
      ? `profile:${initialProfiles[0].id}`
      : '',
  )
  const [session, setSession] = useState<PublicBrowserSessionSummary | undefined>(initialSession)
  const [targets, setTargets] = useState<readonly CdpTargetInfo[]>(initialTargets ?? [])
  const [urlInput, setUrlInput] = useState(initialSession?.activeUrl ?? '')
  const attachingWindowRef = useRef(false)
  const [viewportMode, setViewportMode] = useState<BrowserViewportMode>(() =>
    resolveInitialViewportMode(context.pane.params, initialSession, initialProfiles)
  )
  const [zoomPercent, setZoomPercent] = useState<number>(() => clampBrowserZoom(context.pane.params.zoomPercent))
  const showEffects = context.pane.params.showActionOverlay !== false
  const paneRootRef = useRef<HTMLDivElement>(null)
  const [hoverInspect, setHoverInspect] = useState<BrowserInspectResult | undefined>(initialHoverInspect)
  const [dragSelection, setDragSelection] = useState<DragSelectionState | undefined>(undefined)
  const [pendingComment, setPendingComment] = useState<BrowserPendingCommentTarget | undefined>(() =>
    initialCommentDraft
      ? {
        inspected: initialCommentDraft.inspected,
        box: initialCommentDraft.box,
        anchor: clampAnchor(initialCommentDraft.box, 720, 520),
      }
      : undefined
  )
  const [submittingComment, setSubmittingComment] = useState(false)
  const [focusRect, setFocusRect] = useState<BrowserFocusedInputRect | undefined>(undefined)
  const [toast, setToast] = useState<string | undefined>(undefined)

  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const imeProxyRef = useRef<BrowserInlineImeProxyHandle>(null)
  const hasPaintedFrameRef = useRef(false)
  const lastSyncedPaneKeyRef = useRef<string | undefined>(undefined)
  const wsRef = useRef<WebSocket | null>(null)
  const hoverTimerRef = useRef<number | undefined>(undefined)
  const pointerDownRef = useRef(false)
  const suppressHoverUntilRef = useRef(0)

  const { stageSize, getStageRect } = useCachedStageRect(stageRef)
  const isRemoteSelectedNode = Boolean(
    nodes.find(node => node.nodeId === selectedNodeId && !node.isSelf),
  )

  const {
    frameDimensions,
    hasPaintedFrame,
    webrtcActive,
    streamMode,
    streamQuality,
    streamMetricsStore,
    streamState,
    streamError,
    handleStreamModeChange,
    handleStreamQualityChange,
    resetRemoteCursor,
    retryStream,
  } = useBrowserScreencastCanvas({
    api,
    disableWebSocket,
    session,
    mode,
    viewportMode,
    isRemoteNode: isRemoteSelectedNode,
    initialFrameDataUrl,
    stageRef,
    canvasRef,
    videoRef,
    hasPaintedFrameRef,
    wsRef,
    onFocusRect: setFocusRect,
    onTargetSwitched: payload => applyTargetSwitchedToPaneState(payload, { setTargets, setSession, setUrlInput }),
    onTargetDestroyed: payload => applyTargetDestroyedToPaneState(payload, { setTargets, setSession, setUrlInput }),
  })

  useEffect(() => {
    setFocusRect(undefined)
  }, [session?.sessionId, session?.activeTargetId])

  const { sendHover: sendWsHover, cancelHover: cancelWsHover } = useBrowserWsHoverSender({
    wsRef,
    session,
    resetRemoteCursor,
    suppressHoverUntilRef,
    pointerDownRef,
  })

  const { activeFaviconDataUrl: faviconDataUrl, resolveTabFavicon } = useBrowserTabFavicons({
    api,
    session,
    targets,
    openWindows,
  })

  const showToast = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => {
      setToast(current => (current === message ? undefined : current))
    }, 3200)
  }, [])

  const { effects: rawVisualEffects } = usePaneVisualEffects({
    enabled: showEffects,
    paneType: 'browser-cdp',
    nodeId: session?.targetNodeId ?? context.pane.targetNodeId,
    targetKey: session?.sessionId,
    disableStream: disableEffectsStream || Boolean(initialVisualEffects),
    initialEffects: initialVisualEffects,
  })
  // Reserve visible overlay animations for discrete AI/agent actions (never scroll/move or manual user clicks/scrolls).
  const visualEffects = useMemo(
    () => rawVisualEffects.filter(e => e.actor === 'ai' && e.action !== 'scroll' && e.action !== 'move'),
    [rawVisualEffects],
  )

  const viewportRect = useMemo(
    () =>
      computeAspectFitViewportRect(
        stageSize.width,
        stageSize.height,
        frameDimensions.width,
        frameDimensions.height,
      ),
    [frameDimensions.height, frameDimensions.width, stageSize.height, stageSize.width],
  )

  // Load configured profiles and available Mesh computer nodes on mount
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    void api
      .listProfiles()
      .then(res => {
        if (!active) return
        setProfiles(res.profiles)
        if (res.localNodeId) setLocalNodeId(res.localNodeId)
        setSelectedSource(current => {
          if (current || res.profiles.length === 0) return current
          const firstEnabled = res.profiles.find(p => p.enabled) ?? res.profiles[0]!
          return `profile:${firstEnabled.id}`
        })
      })
      .catch(() => {})

    if (!initialNodes && api.listMeshNodes) {
      void api
        .listMeshNodes(controller.signal)
        .then(foundNodes => {
          if (!active || foundNodes.length === 0) return
          setNodes(foundNodes)
          setSelectedNodeId(current => {
            if (foundNodes.some(node => node.nodeId === current)) return current
            const selfNode = foundNodes.find(node => node.isSelf) ?? foundNodes[0]!
            return selfNode.nodeId
          })
        })
        .catch(() => {})
    }
    return () => {
      active = false
      controller.abort()
    }
  }, [api, initialNodes])

  const selectedNode = useMemo(
    () => nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0],
    [nodes, selectedNodeId],
  )

  const nodeFilteredProfiles = useMemo(() => {
    const matched = filterProfilesForNode(profiles, selectedNode, localNodeId)
    return matched.length > 0 ? matched : profiles
  }, [localNodeId, profiles, selectedNode])

  const handleSelectNode = useCallback(
    (nextNodeId: string) => {
      setSelectedNodeId(nextNodeId)
      const nextNode = nodes.find(node => node.nodeId === nextNodeId)
      const matching = filterProfilesForNode(profiles, nextNode, localNodeId)
      if (matching.length > 0 && !matching.some(profile => `profile:${profile.id}` === selectedSource)) {
        const firstEnabled = matching.find(profile => profile.enabled) ?? matching[0]!
        setSelectedSource(`profile:${firstEnabled.id}`)
      }
    },
    [localNodeId, nodes, profiles, selectedSource],
  )

  const handleNavigateToSettings = useCallback(
    (path: string) => {
      if (onNavigateToSettings) {
        onNavigateToSettings(path)
      } else if (typeof window !== 'undefined') {
        window.location.assign(path)
      }
    },
    [onNavigateToSettings],
  )

  const activeProfile = useMemo(() => {
    const profileId = session?.profileId
      ?? (selectedSource.startsWith('profile:') ? selectedSource.slice('profile:'.length) : undefined)
    return profileId ? profiles.find(profile => profile.id === profileId) : undefined
  }, [profiles, selectedSource, session?.profileId])

  const {
    isFullscreen,
    historyEntries,
    handleToggleFullscreen,
    handleRemoveHistoryEntry,
    handleClearHistory,
  } = useBrowserPaneHistoryAndFullscreen({
    paneRootRef,
    initialHistory,
    session,
    faviconDataUrl,
    selectedNode,
    activeProfile,
  })

  const sendViewportToSession = useCallback(
    (
      targetSession: PublicBrowserSessionSummary,
      nextMode: BrowserViewportMode,
      sizeOverride?: { readonly width: number; readonly height: number },
      zoomOverride?: number,
    ) =>
      sendViewportUpdateToApi(
        api,
        targetSession,
        nextMode,
        stageRef.current,
        stageSize,
        sizeOverride,
        (zoomOverride ?? zoomPercent) / 100,
      ),
    [api, stageSize, zoomPercent],
  )

  useBrowserViewportResizeSync({ session, viewportMode, disableWebSocket, stageRef, sendViewportToSession })

  const mapPointerToViewport = useCallback(
    (clientX: number, clientY: number) =>
      mapStagePointerToViewport(
        stageRef.current,
        clientX,
        clientY,
        frameDimensions.width,
        frameDimensions.height,
        getStageRect(),
      ),
    [frameDimensions.height, frameDimensions.width, getStageRect],
  )

  // Silently query already-open windows across local & remote devices on New Tab mount
  useEffect(() => {
    if (session || initialOpenWindows || !api.listOpenWindows) return
    let active = true
    void api
      .listOpenWindows()
      .then(list => {
        if (active) setOpenWindows(list)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [api, initialOpenWindows, session])

  const syncBoundPane = useCallback(
    (
      boundSession: PublicBrowserSessionSummary,
      boundTarget?: {
        readonly targetId?: string | undefined
        readonly title?: string | undefined
        readonly url?: string | undefined
      },
      viewportModeOverride?: BrowserViewportMode,
    ) => {
      const resolvedMode = viewportModeOverride ?? viewportMode
      const iconStack = buildBrowserIconStack({
        pageTitle: boundTarget?.title ?? boundSession.activeTitle,
        url: boundTarget?.url ?? boundSession.activeUrl,
        faviconDataUrl,
        profile: activeProfile,
        session: boundSession,
        node: selectedNode,
        zh,
      })
      const update = buildBoundPaneUpdate(context.pane.params, boundSession, boundTarget, zh, {
        viewportMode: resolvedMode,
        iconStack,
      })
      if (lastSyncedPaneKeyRef.current === update.syncKey) return
      lastSyncedPaneKeyRef.current = update.syncKey
      context.updatePane({
        title: update.title,
        targetNodeId: update.targetNodeId,
        iconStack: update.iconStack,
        params: update.params,
      })
    },
    [activeProfile, context, faviconDataUrl, selectedNode, viewportMode, zh],
  )

  const {
    connecting,
    setConnecting,
    autoConnectDefault,
    handleToggleAutoConnectDefault,
    addressBanner,
    setAddressBanner,
    handleNavigate,
    handleUseManagedFallback,
    handleRetryAddressOpen,
    handleDismissAddressBanner,
    handleUrlInputChange,
    reportAttachError,
  } = useBrowserAddressOpen({
    api,
    zh,
    initialSession,
    session,
    paneParams: context.pane.params,
    targets,
    profiles,
    nodeFilteredProfiles,
    nodes,
    selectedNode,
    localNodeId,
    selectedSource,
    urlInput,
    setProfiles,
    setDiscovered,
    setSelectedSource,
    setSelectedNodeId,
    setTargets,
    setSession,
    setViewportMode,
    setUrlInput,
    syncBoundPane,
  })

  useBrowserInitialAttach({
    api,
    initialSession,
    session,
    params: context.pane.params,
    onAttached: (attachedSession, attachedTargets, activeTarget) => {
      setTargets(attachedTargets)
      setSession(attachedSession)
      setUrlInput(attachedSession.activeUrl ?? '')
      setAddressBanner(undefined)
      syncBoundPane(attachedSession, activeTarget)
    },
    onExplicitConnectFailed: message => {
      const cleaned = { ...context.pane.params }
      delete cleaned.discoveredEndpointId
      delete cleaned.explicitConnect
      context.updatePane({ params: cleaned })
      reportAttachError(
        new Error(message),
        typeof context.pane.params.url === 'string' ? context.pane.params.url : undefined,
      )
    },
  })

  useEffect(() => {
    if (!session) return
    const activeTarget = targets.find(t => t.targetId === session.activeTargetId) ?? targets.find(t => t.active)
    syncBoundPane(session, activeTarget)
  }, [session, syncBoundPane, targets])

  const handleAttachOpenWindow = useCallback(
    async (win: PublicOpenBrowserWindow) => {
      if (attachingWindowRef.current) return
      attachingWindowRef.current = true
      setConnecting(true)
      setAddressBanner(undefined)
      try {
        const attached = await attachOpenBrowserWindow(api, win)
        setTargets(attached.targets)
        setSession(attached.session)
        if (attached.session.viewportMode) setViewportMode(attached.session.viewportMode)
        setUrlInput(attached.session.activeUrl ?? '')
        syncBoundPane(attached.session, attached.activeTarget, attached.session.viewportMode)
      } catch (err) {
        reportAttachError(err, win.url && win.url !== 'about:blank' ? win.url : undefined)
      } finally {
        attachingWindowRef.current = false
        setConnecting(false)
      }
    },
    [api, reportAttachError, setAddressBanner, setConnecting, syncBoundPane],
  )

  const handleZoomChange = useCallback(
    (rawZoom: number) => {
      const nextZoom = clampBrowserZoom(rawZoom)
      setZoomPercent(nextZoom)
      context.updatePane({ params: { ...context.pane.params, zoomPercent: nextZoom } })
      if (session) sendViewportToSession(session, viewportMode, undefined, nextZoom)
    },
    [context, sendViewportToSession, session, viewportMode],
  )

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!session) return
      const coords = mapPointerToViewport(event.clientX, event.clientY)
      if (mode === 'review') {
        if (dragSelection) {
          setDragSelection(prev => (prev ? { ...prev, currentX: coords.localX, currentY: coords.localY } : prev))
          return
        }
        if (pendingComment) return
        window.clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = window.setTimeout(() => {
          void api
            .inspectPoint(session.sessionId, coords.x, coords.y, session.activeTargetId)
            .then(result => setHoverInspect(result))
            .catch(() => {})
        }, 70)
      } else {
        if (event.buttons !== 0 || pointerDownRef.current) return
        sendWsHover(coords.x, coords.y, coords.inViewport)
      }
    },
    [api, dragSelection, mapPointerToViewport, mode, pendingComment, sendWsHover, session],
  )

  const handleStagePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!session || event.button !== 0) return
      const targetEl = event.target as HTMLElement | null
      if (
        targetEl?.closest?.('button, input, textarea, a, [data-browser-address-banner], [data-browser-comment-popover]')
      ) {
        return
      }
      pointerDownRef.current = true
      const coords = mapPointerToViewport(event.clientX, event.clientY)
      if (mode === 'review') {
        setPendingComment(undefined)
        setDragSelection({
          startX: coords.localX,
          startY: coords.localY,
          currentX: coords.localX,
          currentY: coords.localY,
        })
      } else {
        event.preventDefault()
        setFocusRect(undefined)
        imeProxyRef.current?.focusAtLocalPoint(coords.localX, coords.localY)
        dispatchBrowserClickInput({
          ws: wsRef.current,
          api,
          session,
          x: coords.x,
          y: coords.y,
          button: 'left',
          clickCount: event.detail >= 2 ? 2 : 1,
          onError: err => showToast(err instanceof Error ? err.message : 'Click failed'),
        })
      }
    },
    [api, mapPointerToViewport, mode, session, showToast],
  )

  const handleStagePointerUp = useCallback(
    async (event: React.PointerEvent<HTMLDivElement>) => {
      pointerDownRef.current = false
      if (!session || mode !== 'review' || !dragSelection) return
      const stageRect = getStageRect() ?? stageRef.current?.getBoundingClientRect()
      const stageWidth = stageRect?.width || 720
      const stageHeight = stageRect?.height || 520
      const coords = mapPointerToViewport(event.clientX, event.clientY)
      setDragSelection(undefined)

      const dragTarget = computeDragCommentTarget(
        dragSelection,
        coords,
        { width: stageWidth, height: stageHeight },
        frameDimensions,
      )
      if (dragTarget) {
        setPendingComment(dragTarget)
        return
      }

      try {
        const inspected = await api.inspectPoint(session.sessionId, coords.x, coords.y, session.activeTargetId)
        setHoverInspect(inspected)
        const box = inspected.box.width > 0 && inspected.box.height > 0
          ? inspected.box
          : { x: coords.x, y: coords.y, width: 80, height: 32 }
        setPendingComment({
          inspected,
          box,
          anchor: clampAnchor({ x: coords.localX, y: coords.localY, width: 12, height: 12 }, stageWidth, stageHeight),
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Inspect failed')
      }
    },
    [api, dragSelection, frameDimensions, getStageRect, mapPointerToViewport, mode, session, showToast],
  )

  const handleWheelActivity = useCallback(() => {
    suppressHoverUntilRef.current = Date.now() + 250
  }, [])

  useBrowserStageWheel({
    api,
    stageRef,
    wsRef,
    session,
    mode,
    frameDimensions,
    onWheelActivity: handleWheelActivity,
    mapPointerToViewport,
  })

  const handleSubmitComment = useCallback(
    async (commentText: string, submitMode: 'draft' | 'send') => {
      if (!pendingComment) return
      setSubmittingComment(true)
      try {
        let screenshotDataUrl = hasPaintedFrameRef.current
          ? cropRegionFromCanvas(
            webrtcActive ? videoRef.current : canvasRef.current,
            pendingComment.box,
            frameDimensions,
          )
          : undefined
        if (!screenshotDataUrl && session) {
          // Omit `box`/`clip` on server fallback so `Page.captureScreenshot` never warps
          // an active `Page.startScreencast` stream in headless Chrome.
          const captured = await api
            .captureScreenshot(session.sessionId, {
              targetId: session.activeTargetId,
            })
            .catch(() => undefined)
          screenshotDataUrl = captured?.dataUrl
        }
        const inspected = pendingComment.inspected
        await context.submitReviewComment({
          paneType: 'browser-cdp',
          paneTitle: session?.profileName ?? context.pane.title,
          sourceUrl: inspected?.sourceUrl ?? session?.activeUrl ?? urlInput,
          targetNodeId: session?.targetNodeId ?? context.pane.targetNodeId,
          targetLabel: inspected ? `<${inspected.tagName}> ${inspected.selector}` : '页面框选区域',
          selector: inspected?.selector,
          domSnippet: inspected?.textSnippet,
          computedStyles: inspected?.keyStyles,
          bounds: pendingComment.box,
          screenshotDataUrl,
          comment: commentText,
          mode: submitMode,
        })
        setPendingComment(undefined)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to submit review comment')
      } finally {
        setSubmittingComment(false)
      }
    },
    [api, context, frameDimensions, pendingComment, session, showToast, urlInput, webrtcActive],
  )

  const handleInlineInsertText = useCallback(
    (text: string) => {
      if (!session || !text) return
      dispatchBrowserInsertTextInput({
        ws: wsRef.current,
        api,
        session,
        text,
        onError: err => showToast(err instanceof Error ? err.message : 'Text input failed'),
      })
    },
    [api, session, showToast],
  )

  const handleInlineKeyAction = useCallback(
    (input: BrowserKeyboardInputPayload) => {
      if (!session) return
      dispatchBrowserKeyInput({
        ws: wsRef.current,
        api,
        session,
        ...input,
      })
    },
    [api, session],
  )

  const highlightRect = useMemo(
    () =>
      hoverInspect && mode === 'review'
        ? computeDomHighlightRect(stageRef.current, hoverInspect.box, frameDimensions.width, frameDimensions.height)
        : undefined,
    [frameDimensions.height, frameDimensions.width, hoverInspect, mode],
  )

  const highlightStyle = useMemo(
    () =>
      highlightRect
        ? {
          left: `${highlightRect.left}px`,
          top: `${highlightRect.top}px`,
          width: `${highlightRect.width}px`,
          height: `${highlightRect.height}px`,
        }
        : undefined,
    [highlightRect],
  )

  const dragBoxStyle = useMemo(
    () => (dragSelection ? computeDragSelectionStyle(dragSelection) : undefined),
    [dragSelection],
  )

  const {
    scopedPages,
    pagesSidebarMode,
    handlePagesSidebarModeChange,
    newTabMediaLoaders,
    handleOpenManageAccounts,
    handleOpenManageDevices,
    handleOpenAllHistory,
    handleCopyUrl,
    handleOpenExternalUrl,
    handleNewPage,
    handleSelectPage,
    handleCloseManagedPage,
  } = useBrowserManageAndPages({
    api,
    context,
    zh,
    session,
    targets,
    openWindows,
    selectedSource,
    selectedNode,
    localNodeId,
    faviconDataUrl,
    resolveTabFavicon,
    setTargets,
    setSession,
    setUrlInput,
    setOpenWindows,
    syncBoundPane,
    handleAttachOpenWindow,
    handleNavigateToSettings,
    reportAttachError,
    showToast,
  })

  const specialView = context.pane.params.view
  if (
    specialView === 'manage-pages'
    || specialView === 'manage-devices'
    || specialView === 'manage-accounts'
    || specialView === 'manage'
    || specialView === 'history'
  ) {
    return (
      <BrowserSpecialPaneView
        view={specialView}
        zh={zh}
        locale={locale}
        theme={theme}
        api={api}
        pages={scopedPages}
        nodes={nodes}
        selectedNodeId={selectedNode?.nodeId ?? selectedNodeId}
        historyEntries={historyEntries}
        onNewPage={handleNewPage}
        onSelectPage={handleSelectPage}
        onClosePage={handleCloseManagedPage}
        onSelectNode={handleSelectNode}
        onNavigateToSettings={handleNavigateToSettings}
        onOpenHistoryUrl={url => {
          const nextParams = { ...context.pane.params }
          delete nextParams.view
          context.updatePane({ params: nextParams })
          setUrlInput(url)
          void handleNavigate('goto', url)
        }}
        onRemoveHistoryEntry={handleRemoveHistoryEntry}
        onClearHistory={handleClearHistory}
      />
    )
  }

  return (
    <div
      ref={paneRootRef}
      className={isFullscreen ? 'cxb-root cxb-pane cxb-root--fullscreen' : 'cxb-root cxb-pane'}
      data-theme={theme}
      data-browser-cdp-pane="true"
      data-browser-mode={mode}
      data-zoom-percent={zoomPercent}
      data-fullscreen={isFullscreen ? 'true' : 'false'}
    >
      {/* Single-row monochrome address bar toolbar (top-level Right Dock tab bar owns browser tabs) */}
      <BrowserCdpToolbar
        zh={zh}
        nodes={nodes}
        selectedNodeId={selectedNode?.nodeId ?? selectedNodeId}
        profiles={nodeFilteredProfiles}
        discovered={discovered}
        selectedSource={selectedSource}
        pagesSidebarMode={pagesSidebarMode}
        session={session}
        urlInput={urlInput}
        connecting={connecting}
        mode={mode}
        viewportMode={viewportMode}
        streamMode={streamMode}
        streamQuality={streamQuality}
        streamMetricsStore={streamMetricsStore}
        autoConnectDefault={autoConnectDefault}
        zoomPercent={zoomPercent}
        isFullscreen={isFullscreen}
        historyEntries={historyEntries}
        reviewComments={context.reviewComments}
        onSelectNode={handleSelectNode}
        onSelectSource={setSelectedSource}
        onPagesSidebarModeChange={handlePagesSidebarModeChange}
        onStreamModeChange={handleStreamModeChange}
        onStreamQualityChange={handleStreamQualityChange}
        onNavigate={(action, url) => void handleNavigate(action, url)}
        onCopyUrl={url => void handleCopyUrl(url)}
        onOpenExternalUrl={handleOpenExternalUrl}
        onOpenHistoryUrl={url => {
          setUrlInput(url)
          void handleNavigate('goto', url)
        }}
        onOpenAllHistory={handleOpenAllHistory}
        onZoomChange={handleZoomChange}
        onToggleFullscreen={handleToggleFullscreen}
        onUrlInputChange={handleUrlInputChange}
        onModeChange={next => {
          if (next === 'review') {
            cancelWsHover()
            setFocusRect(undefined)
            imeProxyRef.current?.blur()
            setMode('review')
          } else {
            setMode('interact')
            setPendingComment(undefined)
            setHoverInspect(undefined)
          }
        }}
        onToggleViewportMode={() => {
          const nextMode: BrowserViewportMode = viewportMode === 'fit-pane' ? 'native' : 'fit-pane'
          setViewportMode(nextMode)
          if (session) {
            const activeTarget = targets.find(t => t.targetId === session.activeTargetId) ?? targets.find(t => t.active)
            syncBoundPane(session, activeTarget, nextMode)
          } else {
            context.updatePane({ params: { ...context.pane.params, viewportMode: nextMode } })
          }
        }}
        onToggleAutoConnectDefault={handleToggleAutoConnectDefault}
        onOpenManageAccounts={handleOpenManageAccounts}
        onOpenManageDevices={handleOpenManageDevices}
        onNavigateToSettings={handleNavigateToSettings}
      />

      <div className="cxb-pane-body">
        {session && pagesSidebarMode !== 'hidden'
          ? (
            <BrowserPagesSidebar
              zh={zh}
              mode={pagesSidebarMode}
              pages={scopedPages}
              activePageId={session.activeTargetId ? `${session.sessionId}:${session.activeTargetId}` : undefined}
              onModeChange={handlePagesSidebarModeChange}
              onSelectPage={handleSelectPage}
              onClosePage={handleCloseManagedPage}
              onNewPage={handleNewPage}
            />
          )
          : null}

        <div className="cxb-pane-main">
          <BrowserCdpStage
            zh={zh}
            locale={locale}
            theme={theme}
            mode={mode}
            viewportMode={viewportMode}
            session={session}
            addressBanner={addressBanner}
            stageRef={stageRef}
            canvasRef={canvasRef}
            videoRef={videoRef}
            webrtcActive={webrtcActive}
            hasPaintedFrame={hasPaintedFrame}
            disableWebSocket={disableWebSocket}
            streamState={streamState}
            streamError={streamError}
            showEffects={showEffects}
            visualEffects={visualEffects}
            viewportRect={viewportRect}
            stageSize={stageSize}
            frameDimensions={frameDimensions}
            focusRect={focusRect}
            imeProxyRef={imeProxyRef}
            onInsertText={handleInlineInsertText}
            onKeyAction={handleInlineKeyAction}
            onReload={opts => void handleNavigate('reload', undefined, opts?.ignoreCache)}
            persistentVisualEffects={persistentVisualEffects}
            highlightStyle={highlightStyle}
            highlightRect={highlightRect}
            hoverInspect={hoverInspect}
            dragBoxStyle={dragBoxStyle}
            pendingComment={pendingComment}
            submittingComment={submittingComment}
            openWindows={openWindows}
            connecting={connecting}
            onPointerMove={handleStagePointerMove}
            onPointerLeave={() => {
              pointerDownRef.current = false
              cancelWsHover()
            }}
            onPointerDown={handleStagePointerDown}
            onPointerUp={event => void handleStagePointerUp(event)}
            onPointerCancel={() => {
              pointerDownRef.current = false
            }}
            onUseManagedFallback={handleUseManagedFallback}
            onRetryAddressOpen={handleRetryAddressOpen}
            onOpenManageAccounts={handleOpenManageAccounts}
            onDismissAddressBanner={handleDismissAddressBanner}
            onRetryStream={retryStream}
            onSubmitComment={handleSubmitComment}
            onCancelComment={() => setPendingComment(undefined)}
            onAttachWindow={win => void handleAttachOpenWindow(win)}
            onLoadThumbnail={newTabMediaLoaders.onLoadThumbnail}
            onLoadFavicon={newTabMediaLoaders.onLoadFavicon}
          />
        </div>
      </div>

      {toast ? <div className="cxb-toast" role="status">{toast}</div> : null}
    </div>
  )
}
