import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type AdaptiveFramePoller,
  createAdaptiveFramePoller,
  createMobileAdbClient,
  type MobileAdbClient,
} from '../mobile-adb-client.js'
import {
  type AdbBounds,
  type AdbDeviceDescriptor,
  type AdbDeviceSnapshot,
  type AdbKeyeventName,
  type AdbMeshNodeSummary,
  type AdbUiNode,
  canFullControlMobileAdb,
  canInteractMobileAdb,
  canObserveMobileAdb,
  type ConversationPaneRenderContext,
  MOBILE_ADB_PANE_TYPE,
  type MobileAdbPaneMode,
  type MobileVisualActionEffect,
} from '../types.js'
import {
  computePhoneViewportRect,
  formatAndroidWidgetSelector,
  formatAndroidWidgetSnippet,
  formatAndroidWidgetTargetLabel,
  hitTestAndroidUiNodes,
  mapDeviceBoxToStage,
  mapStagePointToDevice,
} from '../ui-xml-parser.js'
import {
  accessLevelLabel,
  clampAnchor,
  cropRegionFromCanvas,
  formatDeviceShortTitle,
  readPersistedParamString,
  selectInitialDevice,
} from './mobile-adb-pane-utils.js'
import { MobileAdbBottomBars } from './MobileAdbBottomBars.js'
import { MobileAdbStage } from './MobileAdbStage.js'
import { MobileAdbToolbar } from './MobileAdbToolbar.js'
import { useMobileAdbEffects } from './use-mobile-adb-effects.js'

const SWIPE_THRESHOLD_PX = 16
const LONG_PRESS_THRESHOLD_MS = 550

export interface MobileAdbPaneProps {
  readonly context: ConversationPaneRenderContext
  readonly client?: MobileAdbClient | undefined
  readonly active?: boolean | undefined
  readonly theme?: 'light' | 'dark' | undefined
  readonly disablePolling?: boolean | undefined
  readonly initialNodes?: readonly AdbMeshNodeSummary[] | undefined
  readonly initialDevices?: readonly AdbDeviceDescriptor[] | undefined
  readonly initialSnapshot?: AdbDeviceSnapshot | undefined
  readonly initialHoverUiNode?: AdbUiNode | undefined
  readonly initialCommentDraft?: {
    readonly uiNode?: AdbUiNode | undefined
    readonly box: AdbBounds
  } | undefined
  readonly initialEffects?: readonly MobileVisualActionEffect[] | undefined
  readonly onNavigateToNodesSettings?: ((path: string) => void) | undefined
}

interface PendingCommentTarget {
  readonly uiNode?: AdbUiNode | undefined
  readonly box: AdbBounds
  readonly anchor: { readonly left: number; readonly top: number }
}

interface ReviewDragState {
  readonly startX: number
  readonly startY: number
  readonly currentX: number
  readonly currentY: number
}

interface InteractPointerState {
  readonly startLocalX: number
  readonly startLocalY: number
  readonly startDevX: number
  readonly startDevY: number
  readonly startedAtMs: number
  readonly shiftKey: boolean
}

function keyDisplayLabel(key: AdbKeyeventName, zh: boolean): string {
  switch (key) {
    case 'BACK':
      return zh ? '返回' : 'Back'
    case 'HOME':
      return zh ? '主页' : 'Home'
    case 'APP_SWITCH':
      return zh ? '多任务' : 'Recents'
    default:
      return key
  }
}

/**
 * Right-pane Android ADB Review & Light-Interaction UI implementing `cordisx.conversation-pane/v1`.
 * Supports USB & wireless TCP/IP Android devices across local and paired Mesh remote nodes,
 * with `uiautomator` widget hit-testing, native Chinese-IME review comments, live tap/swipe
 * visual effects, adaptive frame polling, and fail-closed 5-tier access gating.
 */
export function MobileAdbPane({
  context,
  client: injectedClient,
  active = true,
  theme,
  disablePolling = false,
  initialNodes,
  initialDevices,
  initialSnapshot,
  initialHoverUiNode,
  initialCommentDraft,
  initialEffects,
  onNavigateToNodesSettings,
}: MobileAdbPaneProps) {
  const client = useMemo(() => injectedClient ?? createMobileAdbClient(), [injectedClient])
  const locale = context.locale ?? 'zh-CN'
  const zh = locale.toLowerCase().startsWith('zh')

  const initialNodeId = context.pane.targetNodeId
    ?? readPersistedParamString(context.pane.params, 'targetNodeId')
    ?? initialNodes?.[0]?.nodeId
    ?? ''
  const persistedSerial = readPersistedParamString(context.pane.params, 'serial')
  const persistedMode: MobileAdbPaneMode = context.pane.params.mode === 'review'
      || Boolean(initialCommentDraft || initialHoverUiNode)
    ? 'review'
    : 'interact'

  const [nodes, setNodes] = useState<readonly AdbMeshNodeSummary[]>(initialNodes ?? [])
  const [nodesLoaded, setNodesLoaded] = useState(Boolean(initialNodes))
  const [selectedNodeId, setSelectedNodeId] = useState<string>(initialNodeId)
  const [devices, setDevices] = useState<readonly AdbDeviceDescriptor[]>(initialDevices ?? [])
  const [selectedSerial, setSelectedSerial] = useState<string>(
    () => selectInitialDevice(initialDevices ?? [], persistedSerial)?.serial ?? '',
  )
  const [mode, setMode] = useState<MobileAdbPaneMode>(persistedMode)
  const [snapshot, setSnapshot] = useState<AdbDeviceSnapshot | undefined>(initialSnapshot)
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 480,
    height: 640,
  })
  const [hoverUiNode, setHoverUiNode] = useState<AdbUiNode | undefined>(initialHoverUiNode)
  const [reviewDrag, setReviewDrag] = useState<ReviewDragState | undefined>(undefined)
  const [pendingComment, setPendingComment] = useState<PendingCommentTarget | undefined>(() =>
    initialCommentDraft
      ? {
        uiNode: initialCommentDraft.uiNode,
        box: initialCommentDraft.box,
        anchor: clampAnchor(initialCommentDraft.box, 480, 640),
      }
      : undefined
  )
  const [submittingComment, setSubmittingComment] = useState(false)
  const [quickText, setQuickText] = useState('')
  const [showEffects, setShowEffects] = useState(true)
  const [wirelessOpen, setWirelessOpen] = useState(false)
  const [wirelessAddress, setWirelessAddress] = useState('')
  const [connectingWireless, setConnectingWireless] = useState(false)
  const [toast, setToast] = useState<string | undefined>(undefined)

  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const pollerRef = useRef<AdaptiveFramePoller | null>(null)
  const reviewDragRef = useRef<ReviewDragState | undefined>(undefined)
  const interactDragRef = useRef<InteractPointerState | undefined>(undefined)
  const contextRef = useRef(context)
  contextRef.current = context

  const showToast = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => {
      setToast(current => (current === message ? undefined : current))
    }, 3200)
  }, [])

  const selectedNode = useMemo(
    () => nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0],
    [nodes, selectedNodeId],
  )
  const selectedDevice = useMemo(
    () => devices.find(dev => dev.serial === selectedSerial),
    [devices, selectedSerial],
  )

  const { effects, pushVisualEffect } = useMobileAdbEffects({
    disablePolling,
    nodeId: selectedNode?.nodeId,
    deviceSerial: selectedDevice?.serial,
    initialEffects,
    reportVisualEffect: client.reportVisualEffect,
  })

  const canObserve = Boolean(selectedNode && selectedNode.available && canObserveMobileAdb(selectedNode.accessLevel))
  const canInteract = Boolean(selectedNode && selectedNode.available && canInteractMobileAdb(selectedNode.accessLevel))
  const canFullControl = Boolean(
    selectedNode && selectedNode.available && canFullControlMobileAdb(selectedNode.accessLevel),
  )

  // Fail-closed: drop back to review mode once nodes are loaded if the active node does not allow interact.
  useEffect(() => {
    if (nodesLoaded && !canInteract && mode === 'interact') {
      setMode('review')
    }
  }, [nodesLoaded, canInteract, mode])

  const persistPaneSelection = useCallback(
    (patch: {
      readonly targetNodeId?: string | undefined
      readonly device?: AdbDeviceDescriptor | undefined
      readonly mode?: MobileAdbPaneMode | undefined
    }) => {
      const ctx = contextRef.current
      const nextNodeId = patch.targetNodeId ?? selectedNode?.nodeId ?? ctx.pane.targetNodeId
      const dev = patch.device ?? selectedDevice
      const nextMode = patch.mode ?? mode
      const nextTitle = dev ? formatDeviceShortTitle(dev) : (zh ? '安卓手机' : 'Android Mobile')
      const activeNode = nodes.find(node => node.nodeId === nextNodeId) ?? selectedNode
      const iconStack = [
        {
          id: 'mobile',
          kind: 'device' as const,
          label: dev ? formatDeviceShortTitle(dev) : (zh ? '安卓设备' : 'Android Device'),
          icon: 'mobile',
        },
        {
          id: 'host-device',
          kind: 'device' as const,
          label: activeNode?.displayName || (zh ? '本机' : 'Local'),
          icon: activeNode?.isSelf ? 'laptop' : 'server',
        },
      ]
      ctx.updatePane({
        title: nextTitle,
        targetNodeId: nextNodeId,
        iconStack,
        params: {
          ...ctx.pane.params,
          ...(nextNodeId ? { targetNodeId: nextNodeId } : {}),
          ...(dev ? { serial: dev.serial } : {}),
          supportsDetachHide: Boolean(dev),
          mode: nextMode,
        },
      })
    },
    [mode, nodes, selectedDevice, selectedNode, zh],
  )

  const emitActivity = useCallback(
    (input: {
      readonly action: string
      readonly summary: string
      readonly targetLabel?: string | undefined
      readonly selector?: string | undefined
      readonly bounds?: AdbBounds | undefined
      readonly metadata?: Readonly<Record<string, unknown>> | undefined
    }) => {
      const ctx = contextRef.current
      client.reportActivityEvent?.({
        conversationId: ctx.activeConversationId,
        paneId: ctx.pane.paneId,
        paneType: MOBILE_ADB_PANE_TYPE,
        targetNodeId: selectedNode?.nodeId ?? ctx.pane.targetNodeId,
        action: input.action,
        summary: input.summary,
        ...(input.targetLabel ? { targetLabel: input.targetLabel } : {}),
        ...(input.selector ? { selector: input.selector } : {}),
        ...(input.bounds ? { bounds: input.bounds } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      })
    },
    [client, selectedNode?.nodeId],
  )

  // Discover Mesh nodes advertising mobile-adb
  useEffect(() => {
    if (initialNodes) return
    let mounted = true
    const controller = new AbortController()
    void client
      .listMeshAdbNodes(controller.signal)
      .then(list => {
        if (!mounted) return
        setNodes(list)
        setNodesLoaded(true)
        setSelectedNodeId(prev => {
          if (prev && list.some(node => node.nodeId === prev)) return prev
          const firstUsable = list.find(n => n.available && canObserveMobileAdb(n.accessLevel))
          return firstUsable?.nodeId ?? list[0]?.nodeId ?? ''
        })
      })
      .catch(() => {
        if (!mounted) return
        setNodesLoaded(true)
      })
    return () => {
      mounted = false
      controller.abort()
    }
  }, [client, initialNodes])

  const loadDevicesForNode = useCallback(
    async (node: AdbMeshNodeSummary, signal?: AbortSignal) => {
      const list = await client.listDevices(node.nodeId, {
        zoneId: node.zoneId,
        viaNodeId: node.viaNodeId,
        signal,
      })
      setDevices(list)
      const chosen = selectInitialDevice(list, persistedSerial)
      if (chosen) {
        setSelectedSerial(chosen.serial)
      } else {
        setSelectedSerial('')
        setSnapshot(undefined)
      }
      return list
    },
    [client, persistedSerial],
  )

  useEffect(() => {
    if (initialDevices) return
    if (!selectedNode || !canObserve) {
      setDevices([])
      setSelectedSerial('')
      setSnapshot(undefined)
      return
    }
    let mounted = true
    const controller = new AbortController()
    void loadDevicesForNode(selectedNode, controller.signal).catch(err => {
      if (!mounted || controller.signal.aborted) return
      showToast(err instanceof Error ? err.message : 'Failed to list Android devices')
    })
    return () => {
      mounted = false
      controller.abort()
    }
  }, [canObserve, initialDevices, loadDevicesForNode, selectedNode, showToast])

  // Adaptive frame + uiautomator polling loop (~600ms burst, ~2500ms idle)
  useEffect(() => {
    if (disablePolling || !selectedNode || !canObserve || !selectedDevice || selectedDevice.state !== 'device') {
      pollerRef.current?.stop()
      pollerRef.current = null
      return
    }

    let disposed = false
    const poller = createAdaptiveFramePoller({
      burstIntervalMs: 600,
      idleIntervalMs: 2500,
      burstTicks: 3,
      onTick: async signal => {
        const next = await client.captureSnapshot(
          selectedNode.nodeId,
          selectedDevice.serial,
          selectedNode.accessLevel,
          {
            zoneId: selectedNode.zoneId,
            viaNodeId: selectedNode.viaNodeId,
            signal,
            fallbackWidth: selectedDevice.width,
            fallbackHeight: selectedDevice.height,
          },
        )
        if (!disposed) {
          setSnapshot(next)
        }
      },
    })
    pollerRef.current = poller
    poller.setActive(active)
    poller.start()

    return () => {
      disposed = true
      poller.stop()
      if (pollerRef.current === poller) {
        pollerRef.current = null
      }
    }
  }, [active, canObserve, client, disablePolling, selectedDevice, selectedNode])

  useEffect(() => {
    pollerRef.current?.setActive(active)
  }, [active])

  // Track stage container size via ResizeObserver for crisp phone aspect-fit scaling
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

  const screenWidth = snapshot?.screenWidth ?? selectedDevice?.width ?? 1080
  const screenHeight = snapshot?.screenHeight ?? selectedDevice?.height ?? 2400

  const viewportRect = useMemo(
    () => computePhoneViewportRect(stageSize.width, stageSize.height, screenWidth, screenHeight, 20),
    [screenHeight, screenWidth, stageSize.height, stageSize.width],
  )

  useEffect(() => {
    const canvas = canvasRef.current
    const src = snapshot?.screenshotDataUrl
    if (!canvas || !src) return
    const ctx2d = canvas.getContext('2d')
    if (!ctx2d) return
    const img = new Image()
    img.onload = () => {
      const nextW = img.naturalWidth || screenWidth
      const nextH = img.naturalHeight || screenHeight
      canvas.width = nextW
      canvas.height = nextH
      ctx2d.clearRect(0, 0, nextW, nextH)
      ctx2d.drawImage(img, 0, 0, nextW, nextH)
    }
    img.src = src
  }, [screenHeight, screenWidth, snapshot?.screenshotDataUrl])

  const mapPointer = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect()
      const localX = rect ? Math.max(0, Math.min(rect.width, clientX - rect.left)) : clientX
      const localY = rect ? Math.max(0, Math.min(rect.height, clientY - rect.top)) : clientY
      const mapped = mapStagePointToDevice(localX, localY, viewportRect, screenWidth, screenHeight)
      return {
        localX: Math.round(localX),
        localY: Math.round(localY),
        x: mapped.x,
        y: mapped.y,
        inside: mapped.inside,
      }
    },
    [screenHeight, screenWidth, viewportRect],
  )

  const handleNodeChange = useCallback(
    (nextNodeId: string) => {
      setSelectedNodeId(nextNodeId)
      setHoverUiNode(undefined)
      setPendingComment(undefined)
      reviewDragRef.current = undefined
      setReviewDrag(undefined)
      const nextNode = nodes.find(n => n.nodeId === nextNodeId)
      const nextMode: MobileAdbPaneMode = nextNode && canInteractMobileAdb(nextNode.accessLevel) ? mode : 'review'
      setMode(nextMode)
      persistPaneSelection({ targetNodeId: nextNodeId, mode: nextMode })
    },
    [mode, nodes, persistPaneSelection],
  )

  const handleDeviceChange = useCallback(
    (serial: string) => {
      setSelectedSerial(serial)
      setHoverUiNode(undefined)
      setPendingComment(undefined)
      reviewDragRef.current = undefined
      setReviewDrag(undefined)
      const dev = devices.find(item => item.serial === serial)
      if (dev) {
        persistPaneSelection({ device: dev })
        emitActivity({
          action: 'device.select',
          summary: `Selected Android device ${formatDeviceShortTitle(dev)}`,
          targetLabel: formatDeviceShortTitle(dev),
          metadata: { serial: dev.serial, carrier: dev.carrier, model: dev.model },
        })
      }
      pollerRef.current?.triggerBurst(true)
    },
    [devices, emitActivity, persistPaneSelection],
  )

  const handleModeChange = useCallback(
    (nextMode: MobileAdbPaneMode) => {
      if (nextMode === 'interact' && !canInteract) return
      setMode(nextMode)
      if (nextMode === 'interact') {
        setPendingComment(undefined)
        setHoverUiNode(undefined)
        reviewDragRef.current = undefined
        setReviewDrag(undefined)
      }
      persistPaneSelection({ mode: nextMode })
    },
    [canInteract, persistPaneSelection],
  )

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!snapshot || mode !== 'review') return
      const coords = mapPointer(event.clientX, event.clientY)
      if (reviewDragRef.current) {
        const nextDrag = { ...reviewDragRef.current, currentX: coords.localX, currentY: coords.localY }
        reviewDragRef.current = nextDrag
        setReviewDrag(nextDrag)
        return
      }
      if (pendingComment) return
      setHoverUiNode(coords.inside ? hitTestAndroidUiNodes(snapshot.nodes, coords.x, coords.y) : undefined)
    },
    [mapPointer, mode, pendingComment, snapshot],
  )

  const handleStagePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!snapshot || event.button !== 0) return
      const coords = mapPointer(event.clientX, event.clientY)
      if (mode === 'review') {
        setPendingComment(undefined)
        const nextDrag: ReviewDragState = {
          startX: coords.localX,
          startY: coords.localY,
          currentX: coords.localX,
          currentY: coords.localY,
        }
        reviewDragRef.current = nextDrag
        setReviewDrag(nextDrag)
        return
      }
      if (mode === 'interact' && canInteract && selectedNode && selectedDevice) {
        interactDragRef.current = {
          startLocalX: coords.localX,
          startLocalY: coords.localY,
          startDevX: coords.x,
          startDevY: coords.y,
          startedAtMs: Date.now(),
          shiftKey: event.shiftKey,
        }
      }
    },
    [canInteract, mapPointer, mode, selectedDevice, selectedNode, snapshot],
  )

  const handleStagePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!snapshot) return
      const coords = mapPointer(event.clientX, event.clientY)

      if (mode === 'review' && reviewDragRef.current) {
        const drag = reviewDragRef.current
        reviewDragRef.current = undefined
        setReviewDrag(undefined)

        const dx = Math.abs(coords.localX - drag.startX)
        const dy = Math.abs(coords.localY - drag.startY)

        if (dx >= 12 && dy >= 12) {
          const localBox: AdbBounds = {
            x: Math.min(drag.startX, coords.localX),
            y: Math.min(drag.startY, coords.localY),
            width: dx,
            height: dy,
          }
          const tl = mapStagePointToDevice(localBox.x, localBox.y, viewportRect, screenWidth, screenHeight)
          const br = mapStagePointToDevice(
            localBox.x + localBox.width,
            localBox.y + localBox.height,
            viewportRect,
            screenWidth,
            screenHeight,
          )
          setPendingComment({
            box: { x: tl.x, y: tl.y, width: Math.max(12, br.x - tl.x), height: Math.max(12, br.y - tl.y) },
            anchor: clampAnchor(localBox, stageSize.width, stageSize.height),
          })
          return
        }

        const matched = hitTestAndroidUiNodes(snapshot.nodes, coords.x, coords.y)
        setHoverUiNode(matched)
        const deviceBox: AdbBounds = matched
          ? matched.bounds
          : { x: Math.max(0, coords.x - 60), y: Math.max(0, coords.y - 30), width: 120, height: 60 }
        const localBox = matched
          ? mapDeviceBoxToStage(matched.bounds, viewportRect)
          : { x: coords.localX, y: coords.localY, width: 12, height: 12 }
        setPendingComment({
          uiNode: matched,
          box: deviceBox,
          anchor: clampAnchor(localBox, stageSize.width, stageSize.height),
        })
        return
      }

      if (mode === 'interact' && interactDragRef.current && canInteract && selectedNode && selectedDevice) {
        const start = interactDragRef.current
        interactDragRef.current = undefined
        const distance = Math.hypot(coords.localX - start.startLocalX, coords.localY - start.startLocalY)
        const heldMs = Date.now() - start.startedAtMs
        const invokeOpts = { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId }

        if (distance > SWIPE_THRESHOLD_PX) {
          const durationMs = Math.max(180, Math.min(800, heldMs || 280))
          pushVisualEffect({
            nodeId: selectedNode.nodeId,
            targetKey: selectedDevice.serial,
            actor: 'user',
            action: 'swipe',
            x: start.startDevX,
            y: start.startDevY,
            endX: coords.x,
            endY: coords.y,
            viewportWidth: screenWidth,
            viewportHeight: screenHeight,
            label: zh ? '滑动' : 'Swipe',
          })
          void client
            .swipe(
              selectedNode.nodeId,
              {
                serial: selectedDevice.serial,
                x1: start.startDevX,
                y1: start.startDevY,
                x2: coords.x,
                y2: coords.y,
                durationMs,
              },
              selectedNode.accessLevel,
              invokeOpts,
            )
            .then(() => {
              pollerRef.current?.triggerBurst(true)
              emitActivity({
                action: 'interact.swipe',
                summary: `Swiped (${start.startDevX},${start.startDevY}) -> (${coords.x},${coords.y}) on ${
                  formatDeviceShortTitle(selectedDevice)
                }`,
                targetLabel: formatDeviceShortTitle(selectedDevice),
              })
            })
            .catch(err => showToast(err instanceof Error ? err.message : 'Swipe failed'))
          return
        }

        if (start.shiftKey || heldMs >= LONG_PRESS_THRESHOLD_MS) {
          pushVisualEffect({
            nodeId: selectedNode.nodeId,
            targetKey: selectedDevice.serial,
            actor: 'user',
            action: 'long-press',
            x: coords.x,
            y: coords.y,
            viewportWidth: screenWidth,
            viewportHeight: screenHeight,
            label: zh ? '长按' : 'Long press',
          })
          void client
            .longPress(
              selectedNode.nodeId,
              { serial: selectedDevice.serial, x: coords.x, y: coords.y, durationMs: 650 },
              selectedNode.accessLevel,
              invokeOpts,
            )
            .then(() => {
              pollerRef.current?.triggerBurst(true)
              emitActivity({
                action: 'interact.long_press',
                summary: `Long-pressed (${coords.x},${coords.y}) on ${formatDeviceShortTitle(selectedDevice)}`,
                targetLabel: formatDeviceShortTitle(selectedDevice),
              })
            })
            .catch(err => showToast(err instanceof Error ? err.message : 'Long press failed'))
          return
        }

        const hit = hitTestAndroidUiNodes(snapshot.nodes, coords.x, coords.y)
        pushVisualEffect({
          nodeId: selectedNode.nodeId,
          targetKey: selectedDevice.serial,
          actor: 'user',
          action: 'click',
          x: coords.x,
          y: coords.y,
          viewportWidth: screenWidth,
          viewportHeight: screenHeight,
          label: zh ? '点击' : 'Tap',
        })
        void client
          .tap(
            selectedNode.nodeId,
            { serial: selectedDevice.serial, x: coords.x, y: coords.y },
            selectedNode.accessLevel,
            invokeOpts,
          )
          .then(() => {
            pollerRef.current?.triggerBurst(true)
            emitActivity({
              action: 'interact.tap',
              summary: hit
                ? `Tapped ${formatAndroidWidgetTargetLabel(hit)} on ${formatDeviceShortTitle(selectedDevice)}`
                : `Tapped (${coords.x},${coords.y}) on ${formatDeviceShortTitle(selectedDevice)}`,
              targetLabel: hit ? formatAndroidWidgetTargetLabel(hit) : formatDeviceShortTitle(selectedDevice),
              selector: hit ? formatAndroidWidgetSelector(hit) : undefined,
              bounds: hit?.bounds,
            })
          })
          .catch(err => showToast(err instanceof Error ? err.message : 'Tap failed'))
      }
    },
    [
      canInteract,
      client,
      emitActivity,
      mapPointer,
      mode,
      pushVisualEffect,
      screenHeight,
      screenWidth,
      selectedDevice,
      selectedNode,
      showToast,
      snapshot,
      stageSize.height,
      stageSize.width,
      viewportRect,
      zh,
    ],
  )

  const handleSubmitComment = useCallback(
    async (commentText: string, submitMode: 'draft' | 'send') => {
      if (!pendingComment) return
      setSubmittingComment(true)
      try {
        const uiNode = pendingComment.uiNode
        const screenshotDataUrl = cropRegionFromCanvas(
          canvasRef.current,
          pendingComment.box,
          snapshot?.screenshotDataUrl,
        )
        const paneTitle = selectedDevice ? formatDeviceShortTitle(selectedDevice) : context.pane.title
        const selector = uiNode ? formatAndroidWidgetSelector(uiNode) : undefined
        const targetLabel = uiNode
          ? formatAndroidWidgetTargetLabel(uiNode)
          : (zh ? '安卓框选区域' : 'Android region')
        const domSnippet = uiNode ? formatAndroidWidgetSnippet(uiNode) : undefined

        await context.submitReviewComment({
          paneType: MOBILE_ADB_PANE_TYPE,
          paneTitle,
          targetNodeId: selectedNode?.nodeId ?? context.pane.targetNodeId,
          targetLabel,
          selector,
          domSnippet,
          bounds: pendingComment.box,
          screenshotDataUrl,
          comment: commentText,
          mode: submitMode,
        })

        emitActivity({
          action: 'review.comment',
          summary: `Submitted Android review comment (${submitMode}) on ${targetLabel}`,
          targetLabel,
          selector,
          bounds: pendingComment.box,
        })

        setPendingComment(undefined)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to submit review comment')
      } finally {
        setSubmittingComment(false)
      }
    },
    [
      context,
      emitActivity,
      pendingComment,
      selectedDevice,
      selectedNode?.nodeId,
      showToast,
      snapshot?.screenshotDataUrl,
      zh,
    ],
  )

  const handleSendQuickText = useCallback(async () => {
    if (!canInteract || !selectedNode || !selectedDevice || !quickText) return
    const textToSend = quickText
    try {
      pushVisualEffect({
        nodeId: selectedNode.nodeId,
        targetKey: selectedDevice.serial,
        actor: 'user',
        action: 'type',
        label: zh ? `输入 ${textToSend.length} 字` : `Type ${textToSend.length} chars`,
      })
      await client.inputText(
        selectedNode.nodeId,
        { serial: selectedDevice.serial, text: textToSend },
        selectedNode.accessLevel,
        { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId },
      )
      setQuickText('')
      pollerRef.current?.triggerBurst(true)
      emitActivity({
        action: 'interact.input_text',
        summary: `Typed ${textToSend.length} character(s) on ${formatDeviceShortTitle(selectedDevice)} (redacted)`,
        targetLabel: formatDeviceShortTitle(selectedDevice),
        metadata: { charLength: textToSend.length, redacted: true },
      })
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Text input failed')
    }
  }, [canInteract, client, emitActivity, pushVisualEffect, quickText, selectedDevice, selectedNode, showToast, zh])

  const handleKeyevent = useCallback(
    async (key: AdbKeyeventName) => {
      if (!canInteract || !selectedNode || !selectedDevice) return
      try {
        pushVisualEffect({
          nodeId: selectedNode.nodeId,
          targetKey: selectedDevice.serial,
          actor: 'user',
          action: 'key',
          label: keyDisplayLabel(key, zh),
        })
        await client.keyevent(
          selectedNode.nodeId,
          { serial: selectedDevice.serial, key },
          selectedNode.accessLevel,
          { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId },
        )
        pollerRef.current?.triggerBurst(true)
        emitActivity({
          action: 'interact.keyevent',
          summary: `Sent ${key} to ${formatDeviceShortTitle(selectedDevice)}`,
          targetLabel: formatDeviceShortTitle(selectedDevice),
          metadata: { key },
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Keyevent failed')
      }
    },
    [canInteract, client, emitActivity, pushVisualEffect, selectedDevice, selectedNode, showToast, zh],
  )

  const handleConnectWireless = useCallback(async () => {
    const trimmed = wirelessAddress.trim()
    if (!canFullControl || !selectedNode || !trimmed) return
    setConnectingWireless(true)
    try {
      await client.connectWireless(selectedNode.nodeId, trimmed, selectedNode.accessLevel, {
        zoneId: selectedNode.zoneId,
        viaNodeId: selectedNode.viaNodeId,
      })
      setWirelessAddress('')
      setWirelessOpen(false)
      await loadDevicesForNode(selectedNode)
      showToast(zh ? `已连接无线设备 ${trimmed}` : `Connected ${trimmed}`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Wireless ADB connect failed')
    } finally {
      setConnectingWireless(false)
    }
  }, [canFullControl, client, loadDevicesForNode, selectedNode, showToast, wirelessAddress, zh])

  const dragBoxStyle = useMemo(() => {
    if (!reviewDrag) return undefined
    const width = Math.abs(reviewDrag.currentX - reviewDrag.startX)
    const height = Math.abs(reviewDrag.currentY - reviewDrag.startY)
    if (width < 4 && height < 4) return undefined
    return {
      left: `${Math.min(reviewDrag.startX, reviewDrag.currentX)}px`,
      top: `${Math.min(reviewDrag.startY, reviewDrag.currentY)}px`,
      width: `${width}px`,
      height: `${height}px`,
    }
  }, [reviewDrag])

  const resolutionText = snapshot ? `${snapshot.screenWidth}×${snapshot.screenHeight}` : selectedDevice?.resolution

  const interactDisabledTooltip = !selectedNode
    ? (zh ? '请先选择已启用安卓手机能力的节点' : 'Select a node with mobile-adb enabled first')
    : !selectedNode.available
    ? (zh ? '目标节点未检测到可用的 adb 工具' : 'adb is unavailable on the selected node')
    : !canInteract
    ? (zh
      ? `当前节点权限为「${
        accessLevelLabel(selectedNode.accessLevel, true)
      }」，请在「连接 / 节点与设备」开启「轻交互」后使用`
      : `Node policy is "${
        accessLevelLabel(selectedNode.accessLevel, false)
      }". Enable "Interact" in Connections / Nodes & Devices.`)
    : undefined

  const settingsHref = selectedNode && !selectedNode.isSelf
    ? `/manager/mesh/nodes/${encodeURIComponent(selectedNode.nodeId)}`
    : '/manager/mesh/nodes'
  const hasEnabledNode = nodes.some(n => n.available && canObserveMobileAdb(n.accessLevel))

  return (
    <div
      className="cxm-root cxm-pane"
      data-theme={theme}
      data-mobile-adb-pane="true"
      data-mobile-adb-mode={mode}
    >
      <MobileAdbToolbar
        zh={zh}
        nodes={nodes}
        selectedNode={selectedNode}
        devices={devices}
        selectedDevice={selectedDevice}
        resolutionText={resolutionText}
        mode={canInteract ? mode : 'review'}
        canObserve={canObserve}
        canInteract={canInteract}
        canFullControl={canFullControl}
        showEffects={showEffects}
        interactDisabledTooltip={interactDisabledTooltip}
        settingsHref={settingsHref}
        onNodeChange={handleNodeChange}
        onDeviceChange={handleDeviceChange}
        onModeChange={handleModeChange}
        onToggleEffects={() => setShowEffects(prev => !prev)}
        onToggleWireless={() => setWirelessOpen(prev => !prev)}
        onOpenNodesSettings={onNavigateToNodesSettings ? () => onNavigateToNodesSettings(settingsHref) : undefined}
      />

      <MobileAdbStage
        zh={zh}
        locale={locale}
        mode={mode}
        canObserve={canObserve}
        nodesLoaded={nodesLoaded}
        hasEnabledNode={hasEnabledNode}
        selectedDevice={selectedDevice}
        snapshot={snapshot}
        stageRef={stageRef}
        canvasRef={canvasRef}
        viewportRect={viewportRect}
        screenWidth={screenWidth}
        screenHeight={screenHeight}
        hoverUiNode={hoverUiNode}
        dragBoxStyle={dragBoxStyle}
        effects={showEffects ? effects : []}
        pendingComment={pendingComment}
        submittingComment={submittingComment}
        settingsHref={settingsHref}
        onNavigateToNodesSettings={onNavigateToNodesSettings}
        onPointerMove={handleStagePointerMove}
        onPointerDown={handleStagePointerDown}
        onPointerUp={handleStagePointerUp}
        onSubmitComment={handleSubmitComment}
        onCancelComment={() => setPendingComment(undefined)}
      />

      <MobileAdbBottomBars
        zh={zh}
        canInteract={canInteract}
        canFullControl={canFullControl}
        hasDevice={Boolean(selectedDevice)}
        showInteractBar={Boolean(canInteract && mode === 'interact' && selectedDevice)}
        quickText={quickText}
        onQuickTextChange={setQuickText}
        onSendQuickText={() => void handleSendQuickText()}
        wirelessOpen={wirelessOpen}
        wirelessAddress={wirelessAddress}
        connectingWireless={connectingWireless}
        onToggleWireless={() => setWirelessOpen(prev => !prev)}
        onWirelessAddressChange={setWirelessAddress}
        onConnectWireless={() => void handleConnectWireless()}
        onKeyevent={key => void handleKeyevent(key)}
      />

      {toast ? <div className="cxm-toast" role="status">{toast}</div> : null}
    </div>
  )
}
