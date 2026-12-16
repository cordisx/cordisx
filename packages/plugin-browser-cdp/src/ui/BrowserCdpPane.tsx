import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input } from 'cordisx/ui'
import { PaneActionOverlay, type PaneVisualEffectEvent, usePaneVisualEffects } from 'cordisx/pane-effects/ui'
import type {
  BrowserInspectResult,
  BrowserMeshNodeSummary,
  CdpTargetInfo,
  ConversationPaneRenderContext,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
  ScreencastFramePayload,
  ViewportBox,
} from '../types.js'
import { type BrowserCdpApiClient, createBrowserCdpApiClient } from './browser-cdp-api.js'
import { GlobeIcon, PlayIcon, RadarIcon, SendIcon } from './browser-cdp-icons.js'
import {
  attachPersistedBrowserSession,
  buildBoundPaneUpdate,
  clampAnchor,
  computeAspectFitViewportRect,
  computeDomHighlightStyle,
  computeDragCommentTarget,
  computeDragSelectionStyle,
  cropRegionFromCanvas,
  dispatchOpenBrowserTabCommand,
  filterProfilesForNode,
  mapStagePointerToViewport,
} from './browser-cdp-pane-utils.js'
import { BrowserCdpToolbar } from './BrowserCdpToolbar.js'
import { BrowserCommentPopover } from './BrowserCommentPopover.js'

export type BrowserPaneInteractionMode = 'review' | 'interact'

export interface BrowserCdpPaneProps {
  readonly context: ConversationPaneRenderContext
  readonly apiClient?: BrowserCdpApiClient | undefined
  readonly initialSession?: PublicBrowserSessionSummary | undefined
  readonly initialNodes?: readonly BrowserMeshNodeSummary[] | undefined
  readonly initialProfiles?: readonly PublicBrowserProfile[] | undefined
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
  const [discovering, setDiscovering] = useState(false)
  const [frameSrc, setFrameSrc] = useState<string | undefined>(initialFrameDataUrl)
  const [frameDimensions, setFrameDimensions] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 800,
  })
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 720,
    height: 480,
  })
  const [showEffects, setShowEffects] = useState(true)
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
      computeAspectFitViewportRect(stageSize.width, stageSize.height, frameDimensions.width, frameDimensions.height),
    [frameDimensions.height, frameDimensions.width, stageSize.height, stageSize.width],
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

  useEffect(() => {
    hasPaintedFrameRef.current = false
  }, [session?.sessionId, session?.activeTargetId])

  // Render live frame into canvas when frameSrc updates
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
  }, [frameSrc, frameDimensions.height, frameDimensions.width])

  // Sync stage size with CDP viewport via ResizeObserver
  useEffect(() => {
    const el = stageRef.current
    if (!el || !session || typeof ResizeObserver === 'undefined') return
    let timer: number | undefined
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect
      if (!rect || rect.width < 120 || rect.height < 120) return
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const width = Math.round(rect.width)
        const height = Math.round(rect.height)
        const socket = wsRef.current
        if (socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'resize', width, height }))
        } else {
          void api.setViewport(session.sessionId, { width, height }).catch(() => {})
        }
      }, 250)
    })
    observer.observe(el)
    return () => {
      window.clearTimeout(timer)
      observer.disconnect()
    }
  }, [api, session])

  // Connect authenticated WebSocket screencast stream for active session
  useEffect(() => {
    if (disableWebSocket || !session || typeof WebSocket === 'undefined') return
    const rect = stageRef.current?.getBoundingClientRect()
    const wsUrl = api.buildStreamWsUrl(session.sessionId, {
      targetId: session.activeTargetId,
      width: rect && rect.width > 120 ? Math.round(rect.width) : 1280,
      height: rect && rect.height > 120 ? Math.round(rect.height) : 800,
    })
    const socket = new WebSocket(wsUrl)
    wsRef.current = socket
    socket.onmessage = event => {
      try {
        const parsed = JSON.parse(String(event.data)) as {
          type?: string
          frame?: ScreencastFramePayload
        }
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

  const mapPointerToViewport = useCallback(
    (clientX: number, clientY: number) =>
      mapStagePointerToViewport(stageRef.current, clientX, clientY, frameDimensions.width, frameDimensions.height),
    [frameDimensions.height, frameDimensions.width],
  )

  const handleDiscoverLocal = useCallback(async () => {
    setDiscovering(true)
    try {
      const found = await api.discoverLocal()
      setDiscovered(found)
      if (found.length === 0) {
        showToast(
          zh
            ? '未发现开启调试的本机 Chrome，请先在 chrome://inspect/#remote-debugging 开启远程调试'
            : 'No running Chrome found. Enable chrome://inspect/#remote-debugging first.',
        )
      } else {
        setSelectedSource(`discovered:${found[0]!.id}`)
        showToast(zh ? `已发现 ${found.length} 个本机浏览器实例` : `Discovered ${found.length} local browser(s)`)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Discovery failed')
    } finally {
      setDiscovering(false)
    }
  }, [api, showToast, zh])

  const syncBoundPane = useCallback(
    (
      boundSession: PublicBrowserSessionSummary,
      boundTarget?: {
        readonly targetId?: string | undefined
        readonly title?: string | undefined
        readonly url?: string | undefined
      },
    ) => {
      const update = buildBoundPaneUpdate(context.pane.params, boundSession, boundTarget, zh)
      if (lastSyncedPaneKeyRef.current === update.syncKey) return
      lastSyncedPaneKeyRef.current = update.syncKey
      context.updatePane({
        title: update.title,
        targetNodeId: update.targetNodeId,
        params: update.params,
      })
    },
    [context, zh],
  )

  const paramSessionId = typeof context.pane.params.sessionId === 'string'
    ? context.pane.params.sessionId
    : undefined
  const paramTargetId = typeof context.pane.params.targetId === 'string'
    ? context.pane.params.targetId
    : undefined
  const paramUrl = typeof context.pane.params.url === 'string'
    ? context.pane.params.url
    : undefined
  const paramCreateNewTarget = context.pane.params.createNewTarget === true

  useEffect(() => {
    if (initialSession || session || !paramSessionId) return
    let active = true
    void attachPersistedBrowserSession(api, {
      sessionId: paramSessionId,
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
  }, [api, initialSession, paramCreateNewTarget, paramSessionId, paramTargetId, paramUrl, session, syncBoundPane])

  useEffect(() => {
    if (!session) return
    const activeTarget = targets.find(t => t.targetId === session.activeTargetId) ?? targets.find(t => t.active)
    syncBoundPane(session, activeTarget)
  }, [session, syncBoundPane, targets])

  const handleConnect = useCallback(
    async (sourceOverride?: string) => {
      const targetSource = sourceOverride ?? selectedSource
      if (!targetSource) return
      setConnecting(true)
      try {
        const created = targetSource.startsWith('discovered:')
          ? await api.startSession({ discoveredEndpointId: targetSource.slice('discovered:'.length) })
          : await api.startSession({ profileId: targetSource.replace(/^profile:/u, '') })
        const list = await api.listTargets(created.sessionId).catch(() => [])
        const activeTarget = list.find(t => t.targetId === created.activeTargetId)
          ?? list.find(t => t.active)
          ?? list[0]
        const boundSession: PublicBrowserSessionSummary = {
          ...created,
          activeTargetId: activeTarget?.targetId ?? created.activeTargetId,
          activeUrl: activeTarget?.url ?? created.activeUrl,
          activeTitle: activeTarget?.title ?? created.activeTitle,
        }
        setSession(boundSession)
        setUrlInput(boundSession.activeUrl ?? '')
        setTargets(list)
        syncBoundPane(boundSession, activeTarget)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to connect CDP browser')
      } finally {
        setConnecting(false)
      }
    },
    [api, selectedSource, showToast, syncBoundPane],
  )

  const handleDisconnect = useCallback(async () => {
    if (!session) return
    const id = session.sessionId
    hasPaintedFrameRef.current = false
    lastSyncedPaneKeyRef.current = undefined
    setFrameSrc(undefined)
    setSession(undefined)
    setTargets([])
    setHoverInspect(undefined)
    setPendingComment(undefined)
    await api.stopSession(id).catch(() => {})
  }, [api, session])

  const handleNavigate = useCallback(
    async (action: 'goto' | 'back' | 'forward' | 'reload', url?: string) => {
      if (!session) return
      try {
        const res = await api.navigate(session.sessionId, { action, url, targetId: session.activeTargetId })
        const refreshed = await api.listTargets(session.sessionId).catch(() => targets)
        setTargets(refreshed)
        const activeTarget = refreshed.find(t => t.targetId === session.activeTargetId)
          ?? refreshed.find(t => t.active)
        const nextUrl = res.activeUrl ?? activeTarget?.url ?? session.activeUrl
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
    [api, session, showToast, syncBoundPane, targets],
  )

  const handleCreateTab = useCallback(async () => {
    if (!session) return
    if (dispatchOpenBrowserTabCommand(session, context.pane.targetNodeId, zh)) return
    try {
      const nextTargets = await api.createTarget(session.sessionId, 'about:blank')
      setTargets(nextTargets)
      const active = nextTargets.find(t => t.active) ?? nextTargets[nextTargets.length - 1]
      if (active) {
        const nextSession: PublicBrowserSessionSummary = {
          ...session,
          activeTargetId: active.targetId,
          activeUrl: active.url,
          activeTitle: active.title,
        }
        setSession(nextSession)
        setUrlInput(active.url)
        syncBoundPane(nextSession, active)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to open tab')
    }
  }, [api, context.pane.targetNodeId, session, showToast, syncBoundPane, zh])

  const handleSelectTarget = useCallback(
    async (targetId: string) => {
      if (!session) return
      try {
        const nextTargets = await api.activateTarget(session.sessionId, targetId)
        setTargets(nextTargets)
        const active = nextTargets.find(t => t.targetId === targetId)
        const nextSession: PublicBrowserSessionSummary = {
          ...session,
          activeTargetId: targetId,
          activeUrl: active?.url ?? session.activeUrl,
          activeTitle: active?.title ?? session.activeTitle,
        }
        setSession(nextSession)
        if (active?.url) setUrlInput(active.url)
        syncBoundPane(nextSession, active)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to switch page')
      }
    },
    [api, session, showToast, syncBoundPane],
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

  return (
    <div
      className="cxb-root cxb-pane"
      data-theme={theme}
      data-browser-cdp-pane="true"
      data-browser-mode={mode}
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
        targets={targets}
        urlInput={urlInput}
        connecting={connecting}
        discovering={discovering}
        mode={mode}
        showEffects={showEffects}
        onSelectNode={handleSelectNode}
        onSelectSource={setSelectedSource}
        onSelectTarget={targetId => void handleSelectTarget(targetId)}
        onDiscoverLocal={() => void handleDiscoverLocal()}
        onConnect={() => void handleConnect()}
        onDisconnect={() => void handleDisconnect()}
        onNavigate={(action, url) => void handleNavigate(action, url)}
        onNewTab={() => void handleCreateTab()}
        onCopyUrl={url => void handleCopyUrl(url)}
        onOpenExternalUrl={handleOpenExternalUrl}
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
        onToggleEffects={() => setShowEffects(prev => !prev)}
        onNavigateToSettings={handleNavigateToSettings}
      />

      {/* Screencast Canvas Viewport + DOM Highlight + Local Comment Popover */}
      <div
        ref={stageRef}
        className="cxb-stage"
        data-mode={mode}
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
            <div className="cxb-empty-stage">
              <GlobeIcon size={28} />
              <p className="cxb-empty-title">
                {zh ? '连接本机或远端 CDP 浏览器' : 'Connect local or remote CDP browser'}
              </p>
              <p className="cxb-empty-desc">
                {zh
                  ? '免 iframe 统一通过 Chrome DevTools Protocol 串流画面。点击即可检查 DOM 元素、框选区域并使用原生中文输入法发送批注到左侧对话。'
                  : 'Streams local or Mesh remote browsers over CDP without iframes. Inspect DOM elements, drag regions, and send structured review comments to your conversation.'}
              </p>
              <div className="cxb-empty-actions">
                <Button
                  size="small"
                  variant="primary"
                  disabled={discovering}
                  onClick={() => void handleDiscoverLocal()}
                >
                  <RadarIcon size={14} />
                  <span>{zh ? '自动发现本机 Chrome' : 'Auto-discover local Chrome'}</span>
                </Button>
                {selectedSource
                  ? (
                    <Button
                      size="small"
                      variant="secondary"
                      disabled={connecting}
                      onClick={() => void handleConnect()}
                    >
                      <PlayIcon size={14} />
                      <span>{zh ? '启动选中配置' : 'Launch selected profile'}</span>
                    </Button>
                  )
                  : null}
              </div>
            </div>
          )}
      </div>

      {/* Light Interaction Simple Text Bar */}
      {session && mode === 'interact'
        ? (
          <div className="cxb-interact-bar" data-light-interact-bar="true">
            <Input
              size="small"
              type="text"
              className="cxb-url-input"
              value={quickText}
              placeholder={zh
                ? '轻输入文本（通过 Input.insertText 发送到当前焦点）…'
                : 'Insert simple text via Input.insertText…'}
              aria-label={zh ? '轻输入文本' : 'Quick text input'}
              onChange={setQuickText}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleSendQuickText()
                }
              }}
            />
            <Button
              size="small"
              variant="secondary"
              disabled={!quickText}
              onClick={() => void handleSendQuickText()}
            >
              <SendIcon size={16} />
              <span>{zh ? '输入' : 'Insert'}</span>
            </Button>
            <Button
              size="small"
              variant="secondary"
              onClick={() => {
                pushLocalEffect({ actor: 'user', action: 'key', label: 'Enter' })
                void api
                  .interact(session.sessionId, { kind: 'pressKey', key: 'Enter' }, session.activeTargetId)
                  .catch(() => {})
              }}
            >
              Enter
            </Button>
            <Button
              size="small"
              variant="secondary"
              onClick={() => {
                pushLocalEffect({ actor: 'user', action: 'key', label: 'Esc' })
                void api
                  .interact(session.sessionId, { kind: 'pressKey', key: 'Escape' }, session.activeTargetId)
                  .catch(() => {})
              }}
            >
              Esc
            </Button>
          </div>
        )
        : null}

      {toast ? <div className="cxb-toast" role="status">{toast}</div> : null}
    </div>
  )
}
