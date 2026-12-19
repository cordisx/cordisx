import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PaneActionOverlay, type PaneVisualEffectEvent, usePaneVisualEffects } from 'cordisx/pane-effects/ui'
import {
  computeCanvasViewportRect,
  formatAxBadgeParts,
  formatAxDomSnippet,
  formatAxTargetLabel,
  hitTestAxNodes,
  mapScreenshotBoxToStage,
  mapStagePointToScreenshot,
} from '../ax-hit-test.js'
import { createDesktopCuaPaneClient, type DesktopCuaPaneClient } from '../cua-pane-client.js'
import {
  canObserveDesktopCua,
  type ConversationPaneRenderContext,
  type CuaAxNode,
  type CuaBounds,
  type CuaDisplayInfo,
  type CuaMeshNodeSummary,
  type CuaScrollDirection,
  type CuaWindowInfo,
  type CuaWindowSnapshot,
  DESKTOP_CUA_PANE_TYPE,
  type DesktopCuaPaneMode,
  type DesktopCuaTargetKind,
} from '../types.js'
import { DesktopCuaEmptyState } from './DesktopCuaEmptyState.js'
import { DesktopCuaInteractBar } from './DesktopCuaInteractBar.js'
import {
  accessLevelLabel,
  clampAnchor,
  computeHighlightTagPlacement,
  cropRegionFromCanvas,
  formatDisplayKey,
  formatDisplayLabel,
  formatWindowLabel,
  isDisplayTargetKey,
  readPersistedParamNumber,
  readPersistedParamString,
} from './desktop-cua-pane-utils.js'
import { DesktopCommentPopover } from './DesktopCommentPopover.js'
import { DesktopCuaToolbar } from './DesktopCuaToolbar.js'
import { useDesktopCuaDiscovery } from './use-desktop-cua-discovery.js'

export interface DesktopCuaPaneProps {
  readonly context: ConversationPaneRenderContext
  readonly client?: DesktopCuaPaneClient | undefined
  readonly active?: boolean | undefined
  readonly theme?: 'light' | 'dark' | undefined
  readonly disablePolling?: boolean | undefined
  readonly disableEffectsStream?: boolean | undefined
  readonly initialVisualEffects?: readonly PaneVisualEffectEvent[] | undefined
  readonly persistentVisualEffects?: boolean | undefined
  readonly initialNodes?: readonly CuaMeshNodeSummary[] | undefined
  readonly initialDisplays?: readonly CuaDisplayInfo[] | undefined
  readonly initialWindows?: readonly CuaWindowInfo[] | undefined
  readonly initialSnapshot?: CuaWindowSnapshot | undefined
  readonly initialHoverAxNode?: CuaAxNode | undefined
  readonly initialCommentDraft?: {
    readonly axNode?: CuaAxNode | undefined
    readonly box: CuaBounds
  } | undefined
  readonly onNavigateToNodesSettings?: ((path: string) => void) | undefined
}

interface PendingCommentTarget {
  readonly axNode?: CuaAxNode | undefined
  readonly box: CuaBounds
  readonly anchor: { readonly left: number; readonly top: number }
}

interface DragSelectionState {
  readonly startX: number
  readonly startY: number
  readonly currentX: number
  readonly currentY: number
}

/**
 * Right-pane Native Desktop Review & Light-Interaction UI implementing `cordisx.conversation-pane/v1`.
 * Works uniformly across local and paired Mesh remote nodes via existing `/api/mesh/nodes/*`
 * `desktop-cua` capabilities, with adaptive frame polling, AX-tree spatial hit-testing,
 * native Chinese-IME review comments, and fail-closed background light interactions.
 */
export function DesktopCuaPane({
  context,
  client: injectedClient,
  active = true,
  theme,
  disablePolling = false,
  disableEffectsStream = false,
  initialVisualEffects,
  persistentVisualEffects = false,
  initialNodes,
  initialDisplays,
  initialWindows,
  initialSnapshot,
  initialHoverAxNode,
  initialCommentDraft,
  onNavigateToNodesSettings,
}: DesktopCuaPaneProps) {
  const client = useMemo(() => injectedClient ?? createDesktopCuaPaneClient(), [injectedClient])
  const locale = context.locale ?? 'zh-CN'
  const zh = locale.toLowerCase().startsWith('zh')

  const initialNodeId = context.pane.targetNodeId
    ?? readPersistedParamString(context.pane.params, 'targetNodeId')
    ?? initialNodes?.[0]?.nodeId
    ?? ''
  const persistedTargetKindRaw = readPersistedParamString(context.pane.params, 'targetKind')
  const persistedTargetKind: DesktopCuaTargetKind | undefined = persistedTargetKindRaw === 'display'
      || persistedTargetKindRaw === 'window'
    ? persistedTargetKindRaw
    : undefined
  const persistedDisplayId = readPersistedParamString(context.pane.params, 'displayId')
  const persistedAppName = readPersistedParamString(context.pane.params, 'appName')
  const persistedWindowTitle = readPersistedParamString(context.pane.params, 'windowTitle')
  const persistedWindowId = readPersistedParamNumber(context.pane.params, 'windowId')
  const persistedMode: DesktopCuaPaneMode = context.pane.params.mode === 'review'
      || Boolean(initialCommentDraft || initialHoverAxNode)
    ? 'review'
    : 'interact'

  const [mode, setMode] = useState<DesktopCuaPaneMode>(persistedMode)
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 720,
    height: 480,
  })
  const [hoverAxNode, setHoverAxNode] = useState<CuaAxNode | undefined>(initialHoverAxNode)
  const [dragSelection, setDragSelection] = useState<DragSelectionState | undefined>(undefined)
  const [pendingComment, setPendingComment] = useState<PendingCommentTarget | undefined>(() =>
    initialCommentDraft
      ? {
        axNode: initialCommentDraft.axNode,
        box: initialCommentDraft.box,
        anchor: clampAnchor(initialCommentDraft.box, 720, 480),
      }
      : undefined
  )
  const [submittingComment, setSubmittingComment] = useState(false)
  const [quickText, setQuickText] = useState('')
  const [showEffects, setShowEffects] = useState(true)
  const [toast, setToast] = useState<string | undefined>(undefined)

  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const contextRef = useRef(context)
  contextRef.current = context

  const showToast = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => {
      setToast(current => (current === message ? undefined : current))
    }, 3200)
  }, [])

  const {
    nodes,
    nodesLoaded,
    selectedNode,
    setSelectedNodeId,
    displays,
    windows,
    appIcons,
    selectedTargetKey: selectedWindowKey,
    setSelectedTargetKey: setSelectedWindowKey,
    selectedDisplay,
    selectedWindow,
    snapshot,
    canObserve,
    canInteract,
    refreshingDiscovery,
    triggerDiscoveryRefresh,
    pollerRef,
  } = useDesktopCuaDiscovery({
    client,
    active,
    disablePolling,
    initialNodeId,
    persistedTargetKind,
    persistedDisplayId,
    persistedWindowId,
    persistedAppName,
    persistedWindowTitle,
    initialNodes,
    initialDisplays,
    initialWindows,
    initialSnapshot,
    onError: showToast,
  })

  const { effects: visualEffects, pushLocalEffect } = usePaneVisualEffects({
    enabled: showEffects && active,
    paneType: DESKTOP_CUA_PANE_TYPE,
    nodeId: selectedNode?.nodeId ?? context.pane.targetNodeId,
    targetKey: selectedWindowKey || undefined,
    disableStream: disableEffectsStream || Boolean(initialVisualEffects),
    initialEffects: initialVisualEffects,
  })

  const persistPaneSelection = useCallback(
    (patch: {
      readonly targetNodeId?: string | undefined
      readonly display?: CuaDisplayInfo | undefined
      readonly window?: CuaWindowInfo | undefined
      readonly mode?: DesktopCuaPaneMode | undefined
    }) => {
      const ctx = contextRef.current
      const nextNodeId = patch.targetNodeId ?? selectedNode?.nodeId ?? ctx.pane.targetNodeId
      const display = patch.display ?? (patch.window ? undefined : selectedDisplay)
      const win = patch.window ?? (patch.display ? undefined : selectedWindow)
      const nextMode = patch.mode ?? mode
      const nextTitle = display
        ? formatDisplayLabel(display, zh)
        : win
        ? formatWindowLabel(win)
        : (zh ? '桌面应用' : 'Desktop Apps')
      const activeNode = nodes.find(node => node.nodeId === nextNodeId) ?? selectedNode
      const iconStack = [
        {
          id: 'app',
          kind: 'app' as const,
          label: display ? display.name : (win?.appName || (zh ? '桌面窗口' : 'Desktop Window')),
          ...(win && appIcons[win.appName] ? { imageUrl: appIcons[win.appName] } : {}),
          icon: display ? 'desktop' : 'window',
        },
        {
          id: 'device',
          kind: 'device' as const,
          label: activeNode?.displayName || (zh ? '本机' : 'Local'),
          icon: activeNode?.isSelf ? 'laptop' : 'desktop',
        },
      ]
      ctx.updatePane({
        title: nextTitle,
        targetNodeId: nextNodeId,
        iconStack,
        params: {
          ...ctx.pane.params,
          ...(nextNodeId ? { targetNodeId: nextNodeId } : {}),
          ...(display
            ? {
              targetKind: 'display',
              displayId: display.displayId,
              displayIndex: display.index,
              displayName: display.name,
            }
            : win
            ? {
              targetKind: 'window',
              pid: win.pid,
              windowId: win.windowId,
              appName: win.appName,
              windowTitle: win.title,
            }
            : {}),
          supportsDetachHide: Boolean(display || win),
          mode: nextMode,
        },
      })
    },
    [appIcons, mode, nodes, selectedDisplay, selectedNode, selectedWindow, zh],
  )

  const emitActivity = useCallback(
    (input: {
      readonly action: string
      readonly summary: string
      readonly targetLabel?: string | undefined
      readonly selector?: string | undefined
      readonly bounds?: CuaBounds | undefined
      readonly metadata?: Readonly<Record<string, unknown>> | undefined
    }) => {
      const ctx = contextRef.current
      client.reportActivityEvent?.({
        conversationId: ctx.activeConversationId,
        paneId: ctx.pane.paneId,
        paneType: DESKTOP_CUA_PANE_TYPE,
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

  // Track stage container size via ResizeObserver for crisp aspect-fit scaling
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

  const imageWidth = snapshot?.screenshotWidth ?? 1280
  const imageHeight = snapshot?.screenshotHeight ?? 800

  const viewportRect = useMemo(
    () => computeCanvasViewportRect(stageSize.width, stageSize.height, imageWidth, imageHeight),
    [imageHeight, imageWidth, stageSize.height, stageSize.width],
  )

  useEffect(() => {
    const canvas = canvasRef.current
    const src = snapshot?.screenshotDataUrl
    if (!canvas || !src) return
    const ctx2d = canvas.getContext('2d')
    if (!ctx2d) return
    const img = new Image()
    img.onload = () => {
      const nextW = img.naturalWidth || imageWidth
      const nextH = img.naturalHeight || imageHeight
      canvas.width = nextW
      canvas.height = nextH
      ctx2d.clearRect(0, 0, nextW, nextH)
      ctx2d.drawImage(img, 0, 0, nextW, nextH)
    }
    img.src = src
  }, [imageHeight, imageWidth, snapshot?.screenshotDataUrl])

  const mapPointer = useCallback(
    (clientX: number, clientY: number) => {
      const rect = stageRef.current?.getBoundingClientRect()
      const localX = rect ? Math.max(0, Math.min(rect.width, clientX - rect.left)) : clientX
      const localY = rect ? Math.max(0, Math.min(rect.height, clientY - rect.top)) : clientY
      const mapped = mapStagePointToScreenshot(localX, localY, viewportRect, imageWidth, imageHeight)
      return {
        localX: Math.round(localX),
        localY: Math.round(localY),
        x: mapped.x,
        y: mapped.y,
        inside: mapped.inside,
      }
    },
    [imageHeight, imageWidth, viewportRect],
  )

  const handleNodeChange = useCallback(
    (nextNodeId: string) => {
      setSelectedNodeId(nextNodeId)
      setHoverAxNode(undefined)
      setPendingComment(undefined)
      setDragSelection(undefined)
      const nextNode = nodes.find(n => n.nodeId === nextNodeId)
      const nextMode: DesktopCuaPaneMode = nextNode && canObserveDesktopCua(nextNode.accessLevel) ? mode : 'interact'
      setMode(nextMode)
      persistPaneSelection({ targetNodeId: nextNodeId, mode: nextMode })
    },
    [mode, nodes, persistPaneSelection],
  )

  const handleWindowChange = useCallback(
    (nextKey: string) => {
      setSelectedWindowKey(nextKey)
      setHoverAxNode(undefined)
      setPendingComment(undefined)
      setDragSelection(undefined)
      if (isDisplayTargetKey(nextKey)) {
        const display = displays.find(item => formatDisplayKey(item) === nextKey)
        if (display) {
          persistPaneSelection({ display })
          emitActivity({
            action: 'display.select',
            summary: `Selected display ${formatDisplayLabel(display, zh)}`,
            targetLabel: formatDisplayLabel(display, zh),
            metadata: { displayId: display.displayId, index: display.index },
          })
        }
      } else {
        const win = windows.find(item => `${item.pid}:${item.windowId}` === nextKey)
        if (win) {
          persistPaneSelection({ window: win })
          emitActivity({
            action: 'window.select',
            summary: `Selected desktop window ${formatWindowLabel(win)}`,
            targetLabel: formatWindowLabel(win),
            metadata: { pid: win.pid, windowId: win.windowId, appName: win.appName },
          })
        }
      }
      pollerRef.current?.triggerBurst(true)
    },
    [displays, emitActivity, persistPaneSelection, setSelectedWindowKey, windows, zh],
  )

  const handleModeChange = useCallback(
    (nextMode: DesktopCuaPaneMode) => {
      if (!canObserve) return
      setMode(nextMode)
      if (nextMode === 'interact') {
        setPendingComment(undefined)
        setHoverAxNode(undefined)
        setDragSelection(undefined)
      }
      persistPaneSelection({ mode: nextMode })
    },
    [canObserve, persistPaneSelection],
  )

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!snapshot || mode !== 'review') return
      const coords = mapPointer(event.clientX, event.clientY)
      if (dragSelection) {
        setDragSelection(prev => (prev ? { ...prev, currentX: coords.localX, currentY: coords.localY } : prev))
        return
      }
      if (pendingComment) return
      setHoverAxNode(coords.inside ? hitTestAxNodes(snapshot.nodes, coords.x, coords.y) : undefined)
    },
    [dragSelection, mapPointer, mode, pendingComment, snapshot],
  )

  const handleStagePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!snapshot || event.button !== 0) return
      const coords = mapPointer(event.clientX, event.clientY)
      if (mode === 'review') {
        setPendingComment(undefined)
        setDragSelection({
          startX: coords.localX,
          startY: coords.localY,
          currentX: coords.localX,
          currentY: coords.localY,
        })
        return
      }
      if (mode === 'interact' && canInteract && selectedNode && (selectedWindow || selectedDisplay)) {
        if (selectedDisplay) {
          pushLocalEffect({
            actor: 'user',
            action: 'click',
            x: coords.x,
            y: coords.y,
            viewportWidth: imageWidth,
            viewportHeight: imageHeight,
          })
          void client
            .click(
              selectedNode.nodeId,
              { scope: 'desktop', x: coords.x, y: coords.y },
              selectedNode.accessLevel,
              { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId },
            )
            .then(() => {
              pollerRef.current?.triggerBurst(true)
              emitActivity({
                action: 'interact.click',
                summary: `Clicked desktop ${formatDisplayLabel(selectedDisplay, zh)} at (${coords.x}, ${coords.y})`,
                targetLabel: formatDisplayLabel(selectedDisplay, zh),
              })
            })
            .catch(err => showToast(err instanceof Error ? err.message : 'Click failed'))
          return
        }
        const hit = hitTestAxNodes(snapshot.nodes, coords.x, coords.y)
        const target = hit
          ? { pid: selectedWindow!.pid, windowId: selectedWindow!.windowId, elementIndex: hit.elementIndex }
          : { pid: selectedWindow!.pid, windowId: selectedWindow!.windowId, x: coords.x, y: coords.y }
        const isDouble = event.detail >= 2
        const invokeAction = isDouble ? client.doubleClick : client.click
        const actionName = isDouble ? 'interact.double_click' : 'interact.click'
        pushLocalEffect({
          actor: 'user',
          action: isDouble ? 'double-click' : 'click',
          x: coords.x,
          y: coords.y,
          viewportWidth: imageWidth,
          viewportHeight: imageHeight,
          ...(hit ? { box: hit.normalizedBounds } : {}),
        })
        void invokeAction(selectedNode.nodeId, target, selectedNode.accessLevel, {
          zoneId: selectedNode.zoneId,
          viaNodeId: selectedNode.viaNodeId,
        })
          .then(() => {
            pollerRef.current?.triggerBurst(true)
            emitActivity({
              action: actionName,
              summary: hit
                ? `${isDouble ? 'Double-clicked' : 'Clicked'} ${formatAxTargetLabel(hit)}`
                : `${isDouble ? 'Double-clicked' : 'Clicked'} window at (${coords.x}, ${coords.y})`,
              targetLabel: hit ? formatAxTargetLabel(hit) : formatWindowLabel(selectedWindow!),
              selector: hit ? `ax:${hit.elementIndex}` : undefined,
              bounds: hit?.normalizedBounds,
            })
          })
          .catch(err => showToast(err instanceof Error ? err.message : 'Click failed'))
      }
    },
    [
      canInteract,
      client,
      emitActivity,
      imageHeight,
      imageWidth,
      mapPointer,
      mode,
      pollerRef,
      pushLocalEffect,
      selectedDisplay,
      selectedNode,
      selectedWindow,
      showToast,
      snapshot,
      zh,
    ],
  )

  const handleStagePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!snapshot || mode !== 'review' || !dragSelection) return
      const coords = mapPointer(event.clientX, event.clientY)
      const dx = Math.abs(coords.localX - dragSelection.startX)
      const dy = Math.abs(coords.localY - dragSelection.startY)
      setDragSelection(undefined)

      if (dx >= 12 && dy >= 12) {
        const localBox: CuaBounds = {
          x: Math.min(dragSelection.startX, coords.localX),
          y: Math.min(dragSelection.startY, coords.localY),
          width: dx,
          height: dy,
        }
        const tl = mapStagePointToScreenshot(localBox.x, localBox.y, viewportRect, imageWidth, imageHeight)
        const br = mapStagePointToScreenshot(
          localBox.x + localBox.width,
          localBox.y + localBox.height,
          viewportRect,
          imageWidth,
          imageHeight,
        )
        setPendingComment({
          box: { x: tl.x, y: tl.y, width: Math.max(8, br.x - tl.x), height: Math.max(8, br.y - tl.y) },
          anchor: clampAnchor(localBox, stageSize.width, stageSize.height),
        })
        return
      }

      const matched = hitTestAxNodes(snapshot.nodes, coords.x, coords.y)
      setHoverAxNode(matched)
      const screenshotBox: CuaBounds = matched
        ? matched.normalizedBounds
        : { x: Math.max(0, coords.x - 40), y: Math.max(0, coords.y - 18), width: 80, height: 36 }
      const localBox = matched
        ? mapScreenshotBoxToStage(matched.normalizedBounds, viewportRect)
        : { x: coords.localX, y: coords.localY, width: 12, height: 12 }
      setPendingComment({
        axNode: matched,
        box: screenshotBox,
        anchor: clampAnchor(localBox, stageSize.width, stageSize.height),
      })
    },
    [
      dragSelection,
      imageHeight,
      imageWidth,
      mapPointer,
      mode,
      snapshot,
      stageSize.height,
      stageSize.width,
      viewportRect,
    ],
  )

  const handleStageWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (mode !== 'interact' || !canInteract || !selectedNode || !selectedWindow || !snapshot) return
      const coords = mapPointer(event.clientX, event.clientY)
      const direction: CuaScrollDirection = Math.abs(event.deltaY) >= Math.abs(event.deltaX)
        ? (event.deltaY >= 0 ? 'down' : 'up')
        : (event.deltaX >= 0 ? 'right' : 'left')
      const amount = Math.max(
        1,
        Math.min(10, Math.round(Math.max(Math.abs(event.deltaY), Math.abs(event.deltaX)) / 40) || 3),
      )
      pushLocalEffect({
        actor: 'user',
        action: 'scroll',
        x: coords.x,
        y: coords.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        viewportWidth: imageWidth,
        viewportHeight: imageHeight,
      })
      void client
        .scroll(
          selectedNode.nodeId,
          { pid: selectedWindow.pid, windowId: selectedWindow.windowId, direction, amount, x: coords.x, y: coords.y },
          selectedNode.accessLevel,
          { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId },
        )
        .then(() => {
          pollerRef.current?.triggerBurst(true)
          emitActivity({
            action: 'interact.scroll',
            summary: `Scrolled ${direction} (${amount}) in ${formatWindowLabel(selectedWindow)}`,
            targetLabel: formatWindowLabel(selectedWindow),
          })
        })
        .catch(() => {})
    },
    [
      canInteract,
      client,
      emitActivity,
      imageHeight,
      imageWidth,
      mapPointer,
      mode,
      pushLocalEffect,
      selectedNode,
      selectedWindow,
      snapshot,
    ],
  )

  const handleSubmitComment = useCallback(
    async (commentText: string, submitMode: 'draft' | 'send') => {
      if (!pendingComment) return
      setSubmittingComment(true)
      try {
        const axNode = pendingComment.axNode
        const screenshotDataUrl = cropRegionFromCanvas(
          canvasRef.current,
          pendingComment.box,
          snapshot?.screenshotDataUrl,
        )
        const paneTitle = selectedDisplay
          ? formatDisplayLabel(selectedDisplay, zh)
          : selectedWindow
          ? formatWindowLabel(selectedWindow)
          : context.pane.title
        const selector = axNode ? `ax:${axNode.elementIndex}` : undefined
        const targetLabel = axNode ? formatAxTargetLabel(axNode) : (zh ? '桌面框选区域' : 'Desktop region')
        const domSnippet = axNode ? formatAxDomSnippet(axNode) : undefined

        await context.submitReviewComment({
          paneType: DESKTOP_CUA_PANE_TYPE,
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
          summary: `Submitted desktop review comment (${submitMode}) on ${targetLabel}`,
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
      selectedNode?.nodeId,
      selectedWindow,
      showToast,
      snapshot?.screenshotDataUrl,
      zh,
    ],
  )

  const handleSendQuickText = useCallback(async () => {
    if (!canInteract || !selectedNode || !selectedWindow || !quickText) return
    const textToSend = quickText
    try {
      await client.typeText(
        selectedNode.nodeId,
        { pid: selectedWindow.pid, windowId: selectedWindow.windowId, text: textToSend },
        selectedNode.accessLevel,
        { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId },
      )
      setQuickText('')
      pushLocalEffect({
        actor: 'user',
        action: 'type',
        textLength: textToSend.length,
      })
      pollerRef.current?.triggerBurst(true)
      emitActivity({
        action: 'interact.type_text',
        summary: `Typed ${textToSend.length} character(s) into ${formatWindowLabel(selectedWindow)} (redacted)`,
        targetLabel: formatWindowLabel(selectedWindow),
        metadata: { charLength: textToSend.length, redacted: true },
      })
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Text input failed')
    }
  }, [canInteract, client, emitActivity, pushLocalEffect, quickText, selectedNode, selectedWindow, showToast])

  const handlePressKey = useCallback(
    async (key: string) => {
      if (!canInteract || !selectedNode || !selectedWindow) return
      try {
        await client.pressKey(
          selectedNode.nodeId,
          { pid: selectedWindow.pid, windowId: selectedWindow.windowId, key },
          selectedNode.accessLevel,
          { zoneId: selectedNode.zoneId, viaNodeId: selectedNode.viaNodeId },
        )
        pushLocalEffect({
          actor: 'user',
          action: 'key',
          label: key === 'Return' ? 'Enter' : key === 'Escape' ? 'Esc' : key,
        })
        pollerRef.current?.triggerBurst(true)
        emitActivity({
          action: 'interact.press_key',
          summary: `Pressed ${key} in ${formatWindowLabel(selectedWindow)}`,
          targetLabel: formatWindowLabel(selectedWindow),
          metadata: { key },
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Key press failed')
      }
    },
    [canInteract, client, emitActivity, pushLocalEffect, selectedNode, selectedWindow, showToast],
  )

  const highlightGeometry = useMemo(() => {
    if (!hoverAxNode || mode !== 'review') return undefined
    const mapped = mapScreenshotBoxToStage(hoverAxNode.normalizedBounds, viewportRect)
    const badge = formatAxBadgeParts(hoverAxNode)
    const label = `${badge.label} · ${badge.size}`
    const stageWidth = stageRef.current?.clientWidth || Math.round(viewportRect.offsetX * 2 + viewportRect.renderWidth)
    const stageHeight = stageRef.current?.clientHeight
      || Math.round(viewportRect.offsetY * 2 + viewportRect.renderHeight)
    const tag = computeHighlightTagPlacement({
      boxLeft: mapped.x,
      boxTop: mapped.y,
      boxWidth: mapped.width,
      boxHeight: mapped.height,
      stageWidth,
      stageHeight,
      label,
    })
    const clampedMaxWidth = stageWidth > 0 ? Math.min(tag.maxWidth, Math.floor(stageWidth * 0.85)) : tag.maxWidth
    return {
      label: badge.label,
      size: badge.size,
      boxStyle: {
        left: `${mapped.x}px`,
        top: `${mapped.y}px`,
        width: `${mapped.width}px`,
        height: `${mapped.height}px`,
      },
      tagPlacement: tag.placement,
      tagStyle: {
        left: `${Math.round((tag.left - mapped.x - 1.5) * 2) / 2}px`,
        top: `${Math.round((tag.top - mapped.y - 1.5) * 2) / 2}px`,
        maxWidth: `${clampedMaxWidth}px`,
      },
    }
  }, [hoverAxNode, mode, viewportRect])

  const dragBoxStyle = useMemo(() => {
    if (!dragSelection) return undefined
    const width = Math.abs(dragSelection.currentX - dragSelection.startX)
    const height = Math.abs(dragSelection.currentY - dragSelection.startY)
    if (width < 4 && height < 4) return undefined
    return {
      left: `${Math.min(dragSelection.startX, dragSelection.currentX)}px`,
      top: `${Math.min(dragSelection.startY, dragSelection.currentY)}px`,
      width: `${width}px`,
      height: `${height}px`,
    }
  }, [dragSelection])

  const interactDisabledTooltip = !selectedNode
    ? (zh ? '请先选择已启用桌面应用的节点' : 'Select a node with desktop-cua enabled first')
    : !selectedNode.available
    ? (zh ? '目标节点未检测到可用的 cua-driver' : 'cua-driver is unavailable on the selected node')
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
  const hasEnabledNode = nodes.some(n => n.available && canObserveDesktopCua(n.accessLevel))

  return (
    <div
      className="cxc-root cxc-pane"
      data-theme={theme}
      data-desktop-cua-pane="true"
      data-desktop-cua-mode={mode}
    >
      <DesktopCuaToolbar
        zh={zh}
        nodes={nodes}
        selectedNode={selectedNode}
        displays={displays}
        windows={windows}
        appIcons={appIcons}
        selectedWindowKey={selectedWindowKey}
        mode={mode}
        canObserve={canObserve}
        canInteract={canInteract}
        showEffects={showEffects}
        interactDisabledTooltip={interactDisabledTooltip}
        settingsHref={settingsHref}
        reviewComments={context.reviewComments}
        onNodeChange={handleNodeChange}
        onWindowChange={handleWindowChange}
        onModeChange={handleModeChange}
        onToggleEffects={() => setShowEffects(prev => !prev)}
        onOpenNodesSettings={onNavigateToNodesSettings ? () => onNavigateToNodesSettings(settingsHref) : undefined}
      />

      <div
        ref={stageRef}
        className="cxc-stage"
        data-mode={mode}
        data-desktop-cua-viewport="true"
        onPointerMove={handleStagePointerMove}
        onPointerDown={handleStagePointerDown}
        onPointerUp={handleStagePointerUp}
        onWheel={handleStageWheel}
      >
        {canObserve && snapshot
          ? (
            <>
              <canvas
                ref={canvasRef}
                className="cxc-canvas"
                aria-label={zh ? '桌面应用实时画面' : 'Live desktop application viewport'}
                style={{
                  left: `${Math.round(viewportRect.offsetX)}px`,
                  top: `${Math.round(viewportRect.offsetY)}px`,
                  width: `${Math.round(viewportRect.renderWidth)}px`,
                  height: `${Math.round(viewportRect.renderHeight)}px`,
                }}
              />
              <PaneActionOverlay
                enabled={showEffects}
                effects={visualEffects}
                viewportRect={viewportRect}
                contentWidth={imageWidth}
                contentHeight={imageHeight}
                locale={locale}
                theme={theme}
                persistent={persistentVisualEffects}
              />
              {highlightGeometry && hoverAxNode
                ? (
                  <div className="cxc-highlight-box" data-ax-highlight="true" style={highlightGeometry.boxStyle}>
                    <span
                      className="cxc-highlight-tag"
                      data-placement={highlightGeometry.tagPlacement}
                      style={highlightGeometry.tagStyle}
                    >
                      <span className="cxc-highlight-tag-label">{highlightGeometry.label}</span>
                      <span className="cxc-highlight-tag-size">{highlightGeometry.size}</span>
                    </span>
                  </div>
                )
                : null}
              {dragBoxStyle
                ? <div className="cxc-selection-box" data-drag-selection="true" style={dragBoxStyle} />
                : null}
              {pendingComment
                ? (
                  <DesktopCommentPopover
                    locale={locale}
                    axNode={pendingComment.axNode}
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
            <DesktopCuaEmptyState
              zh={zh}
              nodesLoaded={nodesLoaded}
              hasEnabledNode={hasEnabledNode}
              canObserve={canObserve}
              selectedNode={selectedNode}
              displays={displays}
              windows={windows}
              appIcons={appIcons}
              selectedWindowKey={selectedWindowKey}
              refreshing={refreshingDiscovery}
              settingsHref={settingsHref}
              onSelectWindow={handleWindowChange}
              onRefresh={triggerDiscoveryRefresh}
              onNavigateToNodesSettings={onNavigateToNodesSettings}
            />
          )}
      </div>

      {canInteract && mode === 'interact' && selectedWindow
        ? (
          <DesktopCuaInteractBar
            zh={zh}
            quickText={quickText}
            onQuickTextChange={setQuickText}
            onSendQuickText={() => void handleSendQuickText()}
            onPressKey={key => void handlePressKey(key)}
          />
        )
        : null}

      {toast ? <div className="cxc-toast" role="status">{toast}</div> : null}
    </div>
  )
}
