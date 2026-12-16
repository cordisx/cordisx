import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PaneActionOverlay, type PaneVisualEffectEvent, usePaneVisualEffects } from 'cordisx/pane-effects/ui'
import type {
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
import { BrowserCdpHistoryView } from './BrowserCdpHistoryView.js'
import { BrowserCdpInteractBar, BrowserCdpNewTabView } from './BrowserCdpInteractBar.js'
import {
  attachOpenBrowserWindow,
  attachPersistedBrowserSession,
  buildBoundPaneUpdate,
  buildBrowserIconStack,
  clampAnchor,
  computeAspectFitViewportRect,
  computeDomHighlightStyle,
  computeDragCommentTarget,
  computeDragSelectionStyle,
  cropRegionFromCanvas,
  dispatchOpenBrowserHistoryTabCommand,
  dispatchOpenBrowserManageTabCommand,
  filterProfilesForNode,
  mapStagePointerToViewport,
  normalizeNavigableUrl,
  resolveInitialViewportMode,
  sendViewportUpdateToApi,
} from './browser-cdp-pane-utils.js'
import { BrowserCdpToolbar } from './BrowserCdpToolbar.js'
import { BrowserCommentPopover } from './BrowserCommentPopover.js'
import { clampBrowserZoom } from './browser-history-store.js'
import { BrowserProfilesPage } from './BrowserProfilesPage.js'
import { useBrowserPaneHistoryAndFullscreen, useBrowserScreencastCanvas } from './use-browser-pane-controls.js'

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

interface PendingCommentTarget {
  readonly inspected?: BrowserInspectResult | undefined
  readonly box: ViewportBox
  readonly anchor: { readonly left: number; readonly top: number }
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
  const [discovered] = useState<readonly PublicDiscoveredChromeEndpoint[]>([])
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
  const [connecting, setConnecting] = useState(false)
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 720,
    height: 480,
  })
  const [viewportMode, setViewportMode] = useState<BrowserViewportMode>(() =>
    resolveInitialViewportMode(context.pane.params, initialSession, initialProfiles)
  )
  const [zoomPercent, setZoomPercent] = useState<number>(() => clampBrowserZoom(context.pane.params.zoomPercent))
  const [faviconDataUrl, setFaviconDataUrl] = useState<string | undefined>(undefined)
  const showEffects = context.pane.params.showActionOverlay !== false
  const paneRootRef = useRef<HTMLDivElement>(null)
  const [hoverInspect, setHoverInspect] = useState<BrowserInspectResult | undefined>(initialHoverInspect)
  const [dragSelection, setDragSelection] = useState<DragSelectionState | undefined>(undefined)
  const [pendingComment, setPendingComment] = useState<PendingCommentTarget | undefined>(() =>
    initialCommentDraft
      ? {
        inspected: initialCommentDraft.inspected,
        box: initialCommentDraft.box,
        anchor: clampAnchor(initialCommentDraft.box, 720, 520),
      }
      : undefined
  )
  const [submittingComment, setSubmittingComment] = useState(false)
  const [quickText, setQuickText] = useState('')
  const [toast, setToast] = useState<string | undefined>(undefined)

  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const hasPaintedFrameRef = useRef(false)
  const lastSyncedPaneKeyRef = useRef<string | undefined>(undefined)
  const wsRef = useRef<WebSocket | null>(null)
  const hoverTimerRef = useRef<number | undefined>(undefined)

  const { frameDimensions } = useBrowserScreencastCanvas({
    api,
    disableWebSocket,
    session,
    viewportMode,
    initialFrameDataUrl,
    stageRef,
    canvasRef,
    hasPaintedFrameRef,
    wsRef,
  })

  const showToast = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => {
      setToast(current => (current === message ? undefined : current))
    }, 3200)
  }, [])

  const { effects: visualEffects, pushLocalEffect } = usePaneVisualEffects({
    enabled: showEffects,
    paneType: 'browser-cdp',
    nodeId: session?.targetNodeId ?? context.pane.targetNodeId,
    targetKey: session?.sessionId,
    disableStream: disableEffectsStream || Boolean(initialVisualEffects),
    initialEffects: initialVisualEffects,
  })

  const viewportRect = useMemo(
    () =>
      viewportMode === 'fit-pane'
        ? { offsetX: 0, offsetY: 0, renderWidth: stageSize.width, renderHeight: stageSize.height }
        : computeAspectFitViewportRect(
          stageSize.width,
          stageSize.height,
          frameDimensions.width,
          frameDimensions.height,
        ),
    [frameDimensions.height, frameDimensions.width, stageSize.height, stageSize.width, viewportMode],
  )

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const updateSize = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: Math.round(rect.width), height: Math.round(rect.height) })
      }
    }
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      if (rect && rect.width > 0 && rect.height > 0) {
        setStageSize({ width: Math.round(rect.width), height: Math.round(rect.height) })
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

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

  const handleCopyUrl = useCallback(
    async (url: string) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(url)
          showToast(zh ? '已复制当前链接' : 'URL copied')
        }
      } catch {
        showToast(zh ? '复制链接失败' : 'Failed to copy URL')
      }
    },
    [showToast, zh],
  )

  const handleOpenExternalUrl = useCallback((url: string) => {
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }, [])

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

  // Fetch safe data-URI favicon for active page to populate composite stacked tab icon
  useEffect(() => {
    if (!session || !api.getFavicon) {
      setFaviconDataUrl(undefined)
      return
    }
    let active = true
    void api
      .getFavicon(session.sessionId, session.activeTargetId)
      .then(res => {
        if (active) setFaviconDataUrl(res?.faviconDataUrl)
      })
      .catch(() => {
        if (active) setFaviconDataUrl(undefined)
      })
    return () => {
      active = false
    }
  }, [api, session?.sessionId, session?.activeTargetId, session?.activeUrl])

  // Sync stage size with CDP viewport via debounced ResizeObserver (100ms) + immediate sync on connect/mode switch
  useEffect(() => {
    if (!session) return
    sendViewportToSession(session, viewportMode)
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
  }, [sendViewportToSession, session, viewportMode])

  const mapPointerToViewport = useCallback(
    (clientX: number, clientY: number) =>
      mapStagePointerToViewport(stageRef.current, clientX, clientY, frameDimensions.width, frameDimensions.height),
    [frameDimensions.height, frameDimensions.width],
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

  const p = context.pane.params
  const paramSessionId = typeof p.sessionId === 'string' ? p.sessionId : undefined
  const paramDiscoveredEndpointId = typeof p.discoveredEndpointId === 'string' ? p.discoveredEndpointId : undefined
  const paramTargetId = typeof p.targetId === 'string' ? p.targetId : undefined
  const paramUrl = typeof p.url === 'string' ? p.url : undefined
  const paramCreateNewTarget = p.createNewTarget === true

  useEffect(() => {
    if (initialSession || session || (!paramSessionId && !paramDiscoveredEndpointId)) return
    let active = true
    void attachPersistedBrowserSession(api, {
      sessionId: paramSessionId,
      discoveredEndpointId: paramDiscoveredEndpointId,
      targetId: paramTargetId,
      url: paramUrl,
      createNewTarget: paramCreateNewTarget,
    })
      .then(attached => {
        if (!active || !attached) return
        setTargets(attached.targets)
        setSession(attached.session)
        setUrlInput(attached.session.activeUrl ?? '')
        syncBoundPane(attached.session, attached.activeTarget)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [
    api,
    initialSession,
    paramCreateNewTarget,
    paramDiscoveredEndpointId,
    paramSessionId,
    paramTargetId,
    paramUrl,
    session,
    syncBoundPane,
  ])

  useEffect(() => {
    if (!session) return
    const activeTarget = targets.find(t => t.targetId === session.activeTargetId) ?? targets.find(t => t.active)
    syncBoundPane(session, activeTarget)
  }, [session, syncBoundPane, targets])

  const handleAttachOpenWindow = useCallback(
    async (win: PublicOpenBrowserWindow) => {
      setConnecting(true)
      try {
        const attached = await attachOpenBrowserWindow(api, win)
        setTargets(attached.targets)
        setSession(attached.session)
        if (attached.session.viewportMode) setViewportMode(attached.session.viewportMode)
        setUrlInput(attached.session.activeUrl ?? '')
        syncBoundPane(attached.session, attached.activeTarget, attached.session.viewportMode)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to attach browser window')
      } finally {
        setConnecting(false)
      }
    },
    [api, showToast, syncBoundPane],
  )

  const handleNavigate = useCallback(
    async (action: 'goto' | 'back' | 'forward' | 'reload', url?: string) => {
      if (!session) {
        if (action !== 'goto') return
        const targetUrl = normalizeNavigableUrl(url ?? urlInput)
        if (!targetUrl) return
        const targetSource = selectedSource
          || (nodeFilteredProfiles[0] ? `profile:${nodeFilteredProfiles[0].id}` : '')
        if (!targetSource) return
        setConnecting(true)
        try {
          const created = targetSource.startsWith('discovered:')
            ? await api.startSession({ discoveredEndpointId: targetSource.slice('discovered:'.length) })
            : await api.startSession({ profileId: targetSource.replace(/^profile:/u, '') })
          const nextTargets = await api.createTarget(created.sessionId, targetUrl).catch(async () => {
            await api.navigate(created.sessionId, { action: 'goto', url: targetUrl, targetId: created.activeTargetId })
            return await api.listTargets(created.sessionId).catch(() => [])
          })
          const activeTarget = nextTargets.find(t => t.active) ?? nextTargets[nextTargets.length - 1]
          const boundSession: PublicBrowserSessionSummary = {
            ...created,
            activeTargetId: activeTarget?.targetId ?? created.activeTargetId,
            activeUrl: activeTarget?.url ?? targetUrl,
            activeTitle: activeTarget?.title ?? created.activeTitle,
          }
          setTargets(nextTargets)
          setSession(boundSession)
          if (boundSession.viewportMode) setViewportMode(boundSession.viewportMode)
          setUrlInput(boundSession.activeUrl ?? targetUrl)
          syncBoundPane(boundSession, activeTarget, boundSession.viewportMode)
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to open URL')
        } finally {
          setConnecting(false)
        }
        return
      }
      try {
        const normalizedUrl = action === 'goto' ? (normalizeNavigableUrl(url ?? urlInput) ?? url) : url
        const res = await api.navigate(session.sessionId, {
          action,
          url: normalizedUrl,
          targetId: session.activeTargetId,
        })
        const refreshed = await api.listTargets(session.sessionId).catch(() => targets)
        setTargets(refreshed)
        const activeTarget = refreshed.find(t => t.targetId === session.activeTargetId)
          ?? refreshed.find(t => t.active)
        const nextUrl = res.activeUrl ?? activeTarget?.url ?? normalizedUrl ?? session.activeUrl
        const nextTitle = activeTarget?.title ?? session.activeTitle
        if (nextUrl) setUrlInput(nextUrl)
        const nextSession: PublicBrowserSessionSummary = {
          ...session,
          activeTargetId: activeTarget?.targetId ?? session.activeTargetId,
          activeUrl: nextUrl,
          activeTitle: nextTitle,
        }
        setSession(nextSession)
        syncBoundPane(nextSession, { targetId: nextSession.activeTargetId, title: nextTitle, url: nextUrl })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Navigation failed')
      }
    },
    [api, nodeFilteredProfiles, selectedSource, session, showToast, syncBoundPane, targets, urlInput],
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

  const handleOpenAllHistory = useCallback(() => {
    if (dispatchOpenBrowserHistoryTabCommand(zh)) return
    context.updatePane({ title: zh ? '历史记录' : 'History', params: { ...context.pane.params, view: 'history' } })
  }, [context, zh])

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
        void api
          .interact(session.sessionId, { kind: 'hover', x: coords.x, y: coords.y }, session.activeTargetId)
          .catch(() => {})
      }
    },
    [api, dragSelection, mapPointerToViewport, mode, pendingComment, session],
  )

  const handleStagePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!session || event.button !== 0) return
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
        const isDouble = event.detail >= 2
        pushLocalEffect({
          actor: 'user',
          action: isDouble ? 'double-click' : 'click',
          x: coords.x,
          y: coords.y,
          viewportWidth: frameDimensions.width,
          viewportHeight: frameDimensions.height,
        })
        void api
          .interact(
            session.sessionId,
            { kind: 'click', x: coords.x, y: coords.y, button: 'left', clickCount: isDouble ? 2 : 1 },
            session.activeTargetId,
          )
          .catch(err => showToast(err instanceof Error ? err.message : 'Click failed'))
      }
    },
    [
      api,
      frameDimensions.height,
      frameDimensions.width,
      mapPointerToViewport,
      mode,
      pushLocalEffect,
      session,
      showToast,
    ],
  )

  const handleStagePointerUp = useCallback(
    async (event: React.PointerEvent<HTMLDivElement>) => {
      if (!session || mode !== 'review' || !dragSelection) return
      const stageRect = stageRef.current?.getBoundingClientRect()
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
    [api, dragSelection, frameDimensions, mapPointerToViewport, mode, session, showToast],
  )

  const handleStageWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (!session || mode !== 'interact') return
      const coords = mapPointerToViewport(event.clientX, event.clientY)
      pushLocalEffect({
        actor: 'user',
        action: 'scroll',
        x: coords.x,
        y: coords.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        viewportWidth: frameDimensions.width,
        viewportHeight: frameDimensions.height,
      })
      void api
        .interact(
          session.sessionId,
          { kind: 'scroll', x: coords.x, y: coords.y, deltaX: event.deltaX, deltaY: event.deltaY },
          session.activeTargetId,
        )
        .catch(() => {})
    },
    [api, frameDimensions.height, frameDimensions.width, mapPointerToViewport, mode, pushLocalEffect, session],
  )

  const handleSubmitComment = useCallback(
    async (commentText: string, submitMode: 'draft' | 'send') => {
      if (!pendingComment) return
      setSubmittingComment(true)
      try {
        let screenshotDataUrl = hasPaintedFrameRef.current
          ? cropRegionFromCanvas(canvasRef.current, pendingComment.box, frameDimensions)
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
    [api, context, frameDimensions, pendingComment, session, showToast, urlInput],
  )

  const handleSendQuickText = useCallback(async () => {
    if (!session || !quickText) return
    const textLength = quickText.length
    try {
      await api.interact(session.sessionId, { kind: 'insertText', text: quickText }, session.activeTargetId)
      setQuickText('')
      pushLocalEffect({ actor: 'user', action: 'type', textLength })
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Text input failed')
    }
  }, [api, pushLocalEffect, quickText, session, showToast])

  const highlightStyle = useMemo(
    () =>
      hoverInspect && mode === 'review'
        ? computeDomHighlightStyle(stageRef.current, hoverInspect.box, frameDimensions.width, frameDimensions.height)
        : undefined,
    [frameDimensions.height, frameDimensions.width, hoverInspect, mode],
  )

  const dragBoxStyle = useMemo(
    () => (dragSelection ? computeDragSelectionStyle(dragSelection) : undefined),
    [dragSelection],
  )

  const handleOpenManageTab = useCallback(() => {
    if (dispatchOpenBrowserManageTabCommand(zh)) return
    handleNavigateToSettings('/manager/app/browser-profiles-nav/browser-profiles')
  }, [handleNavigateToSettings, zh])

  if (context.pane.params.view === 'manage') {
    return (
      <div className="cxb-root cxb-pane cxb-manage-pane" data-theme={theme} data-browser-manage-pane="true">
        <BrowserProfilesPage locale={locale} apiClient={api} theme={theme} />
      </div>
    )
  }

  if (context.pane.params.view === 'history') {
    return (
      <div className="cxb-root cxb-pane cxb-manage-pane" data-theme={theme} data-browser-history-pane="true">
        <BrowserCdpHistoryView
          zh={zh}
          entries={historyEntries}
          onOpenUrl={url => {
            const nextParams = { ...context.pane.params }
            delete nextParams.view
            context.updatePane({ params: nextParams })
            setUrlInput(url)
            void handleNavigate('goto', url)
          }}
          onRemoveEntry={handleRemoveHistoryEntry}
          onClearAll={handleClearHistory}
        />
      </div>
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
        session={session}
        urlInput={urlInput}
        connecting={connecting}
        mode={mode}
        viewportMode={viewportMode}
        zoomPercent={zoomPercent}
        isFullscreen={isFullscreen}
        historyEntries={historyEntries}
        onSelectNode={handleSelectNode}
        onSelectSource={setSelectedSource}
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
        onUrlInputChange={setUrlInput}
        onModeChange={next => {
          if (next === 'review') {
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
        onOpenManageTab={handleOpenManageTab}
        onNavigateToSettings={handleNavigateToSettings}
      />

      {/* Screencast Canvas Viewport + DOM Highlight + Local Comment Popover */}
      <div
        ref={stageRef}
        className="cxb-stage"
        data-mode={mode}
        data-viewport-mode={viewportMode}
        data-browser-viewport="true"
        onPointerMove={handleStagePointerMove}
        onPointerDown={handleStagePointerDown}
        onPointerUp={event => void handleStagePointerUp(event)}
        onWheel={handleStageWheel}
      >
        {session
          ? (
            <>
              <canvas
                ref={canvasRef}
                className="cxb-canvas"
                aria-label={zh ? '浏览器实时画面' : 'Live browser viewport'}
              />
              <PaneActionOverlay
                enabled={showEffects}
                effects={visualEffects}
                viewportRect={viewportRect}
                contentWidth={frameDimensions.width}
                contentHeight={frameDimensions.height}
                locale={locale}
                theme={theme}
                persistent={persistentVisualEffects}
              />
              {highlightStyle && hoverInspect
                ? (
                  <div className="cxb-highlight-box" data-dom-highlight="true" style={highlightStyle}>
                    <span className="cxb-highlight-tag">
                      {hoverInspect.selector} · {hoverInspect.box.width}×{hoverInspect.box.height}
                    </span>
                  </div>
                )
                : null}
              {dragBoxStyle
                ? <div className="cxb-selection-box" data-drag-selection="true" style={dragBoxStyle} />
                : null}
              {pendingComment
                ? (
                  <BrowserCommentPopover
                    locale={locale}
                    inspected={pendingComment.inspected}
                    regionBox={pendingComment.box}
                    anchor={pendingComment.anchor}
                    submitting={submittingComment}
                    onSubmit={handleSubmitComment}
                    onCancel={() => setPendingComment(undefined)}
                  />
                )
                : null}
            </>
          )
          : (
            <BrowserCdpNewTabView
              zh={zh}
              openWindows={openWindows}
              connecting={connecting}
              onAttachWindow={win => void handleAttachOpenWindow(win)}
              onLoadThumbnail={api.getThumbnail
                ? (sessionId, targetId) => api.getThumbnail!(sessionId, targetId)
                : undefined}
            />
          )}
      </div>

      {/* Light Interaction Simple Text Bar */}
      {session && mode === 'interact'
        ? (
          <BrowserCdpInteractBar
            zh={zh}
            quickText={quickText}
            onQuickTextChange={setQuickText}
            onSendQuickText={() => void handleSendQuickText()}
            onPressKey={key => {
              pushLocalEffect({ actor: 'user', action: 'key', label: key === 'Escape' ? 'Esc' : 'Enter' })
              void api.interact(session.sessionId, { kind: 'pressKey', key }, session.activeTargetId).catch(() => {})
            }}
          />
        )
        : null}

      {toast ? <div className="cxb-toast" role="status">{toast}</div> : null}
    </div>
  )
}
