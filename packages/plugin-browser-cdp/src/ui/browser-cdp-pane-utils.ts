import type { OverlayViewportRect } from 'cordisx/pane-effects/ui'
import type {
  BrowserMeshNodeSummary,
  CdpTargetInfo,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  ViewportBox,
} from '../types.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'

export function computeAspectFitViewportRect(
  stageWidth: number,
  stageHeight: number,
  contentWidth: number,
  contentHeight: number,
): OverlayViewportRect {
  if (stageWidth <= 0 || stageHeight <= 0 || contentWidth <= 0 || contentHeight <= 0) {
    return { offsetX: 0, offsetY: 0, renderWidth: Math.max(0, stageWidth), renderHeight: Math.max(0, stageHeight) }
  }
  const scale = Math.min(stageWidth / contentWidth, stageHeight / contentHeight)
  const renderWidth = contentWidth * scale
  const renderHeight = contentHeight * scale
  return {
    offsetX: (stageWidth - renderWidth) / 2,
    offsetY: (stageHeight - renderHeight) / 2,
    renderWidth,
    renderHeight,
  }
}

export function clampAnchor(box: ViewportBox, stageWidth: number, stageHeight: number): { left: number; top: number } {
  const popoverWidth = 316
  const popoverHeight = 190
  const preferredLeft = box.x + box.width + 10
  const left = preferredLeft + popoverWidth <= stageWidth - 10
    ? preferredLeft
    : Math.max(10, Math.min(stageWidth - popoverWidth - 10, box.x))
  const top = Math.max(10, Math.min(Math.max(10, stageHeight - popoverHeight - 10), box.y))
  return { left: Math.round(left), top: Math.round(top) }
}

/**
 * Crop a padded region directly from the live painted screencast canvas.
 * Avoids calling CDP `Page.captureScreenshot({ clip })`, which can warp
 * active `Page.startScreencast` frames in headless Chrome.
 */
export function cropRegionFromCanvas(
  canvas: HTMLCanvasElement | null,
  box: ViewportBox,
  viewportSize?: { readonly width: number; readonly height: number },
): string | undefined {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return undefined
  if (box.width <= 0 || box.height <= 0) return undefined
  const scaleX = viewportSize && viewportSize.width > 0 ? canvas.width / viewportSize.width : 1
  const scaleY = viewportSize && viewportSize.height > 0 ? canvas.height / viewportSize.height : 1
  const pad = 8
  const sx = Math.max(0, Math.floor((box.x - pad) * scaleX))
  const sy = Math.max(0, Math.floor((box.y - pad) * scaleY))
  const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil((box.width + pad * 2) * scaleX)))
  const sh = Math.max(1, Math.min(canvas.height - sy, Math.ceil((box.height + pad * 2) * scaleY)))
  if (sw <= 0 || sh <= 0) return undefined
  try {
    const offscreen = document.createElement('canvas')
    offscreen.width = sw
    offscreen.height = sh
    const ctx2d = offscreen.getContext('2d')
    if (!ctx2d) return undefined
    ctx2d.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh)
    const dataUrl = offscreen.toDataURL('image/png')
    if (dataUrl && dataUrl.startsWith('data:image/')) {
      return dataUrl
    }
  } catch {
    // Tainted or unsupported canvas export -> fall back to server capture.
  }
  return undefined
}

export function filterProfilesForNode(
  profiles: readonly PublicBrowserProfile[],
  node: BrowserMeshNodeSummary | undefined,
  localNodeId: string | undefined,
): readonly PublicBrowserProfile[] {
  if (!node) return profiles
  return profiles.filter(profile => {
    if (!profile.targetNodeId || profile.targetNodeId === 'self') return node.isSelf
    if (profile.targetNodeId === node.nodeId) return true
    if (node.isSelf && localNodeId && profile.targetNodeId === localNodeId) return true
    return false
  })
}

export function deriveBrowserTabTitle(
  pageTitle: string | undefined,
  url: string | undefined,
  zh: boolean,
): string {
  const trimmedTitle = pageTitle?.trim()
  if (trimmedTitle && trimmedTitle.toLowerCase() !== 'about:blank') {
    return trimmedTitle
  }
  const trimmedUrl = url?.trim()
  if (trimmedUrl) {
    if (trimmedUrl.toLowerCase() === 'about:blank') {
      return zh ? '新标签页' : 'New Tab'
    }
    try {
      const parsed = new URL(trimmedUrl)
      if (parsed.hostname) return parsed.hostname
    } catch {
      return trimmedUrl
    }
  }
  return zh ? '浏览器' : 'Browser'
}

export function buildBoundPaneUpdate(
  currentParams: Readonly<Record<string, unknown>>,
  boundSession: PublicBrowserSessionSummary,
  boundTarget: {
    readonly targetId?: string | undefined
    readonly title?: string | undefined
    readonly url?: string | undefined
  } | undefined,
  zh: boolean,
): {
  readonly syncKey: string
  readonly title: string
  readonly targetNodeId?: string | undefined
  readonly params: Record<string, unknown>
} {
  const resolvedTargetId = boundTarget?.targetId ?? boundSession.activeTargetId
  const resolvedUrl = boundTarget?.url ?? boundSession.activeUrl
  const resolvedTitle = boundTarget?.title ?? boundSession.activeTitle
  const title = deriveBrowserTabTitle(resolvedTitle, resolvedUrl, zh)
  const params: Record<string, unknown> = {
    ...currentParams,
    sessionId: boundSession.sessionId,
    profileId: boundSession.profileId,
    ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
  }
  delete params.createNewTarget
  const syncKey = JSON.stringify({
    title,
    targetNodeId: boundSession.targetNodeId,
    sessionId: boundSession.sessionId,
    profileId: boundSession.profileId,
    targetId: resolvedTargetId,
    url: resolvedUrl,
  })
  return { syncKey, title, targetNodeId: boundSession.targetNodeId, params }
}

export async function attachPersistedBrowserSession(
  api: BrowserCdpApiClient,
  input: {
    readonly sessionId: string
    readonly targetId?: string | undefined
    readonly url?: string | undefined
    readonly createNewTarget?: boolean | undefined
  },
): Promise<
  {
    readonly session: PublicBrowserSessionSummary
    readonly targets: readonly CdpTargetInfo[]
    readonly activeTarget?: CdpTargetInfo | undefined
  } | undefined
> {
  const existingSessions = await api.listSessions()
  const matched = existingSessions.find(item => item.sessionId === input.sessionId)
  if (!matched) return undefined

  if (input.createNewTarget) {
    const nextTargets = await api.createTarget(matched.sessionId, input.url || 'about:blank')
    const createdTarget = nextTargets.find(t => t.active) ?? nextTargets[nextTargets.length - 1]
    return {
      session: {
        ...matched,
        activeTargetId: createdTarget?.targetId ?? matched.activeTargetId,
        activeUrl: createdTarget?.url ?? input.url ?? matched.activeUrl,
        activeTitle: createdTarget?.title ?? matched.activeTitle,
      },
      targets: nextTargets,
      activeTarget: createdTarget,
    }
  }

  const list = await api.listTargets(matched.sessionId).catch(() => [])
  const matchedTarget = (input.targetId ? list.find(t => t.targetId === input.targetId) : undefined)
    ?? list.find(t => t.targetId === matched.activeTargetId)
    ?? list.find(t => t.active)
    ?? list[0]
  return {
    session: {
      ...matched,
      activeTargetId: matchedTarget?.targetId ?? input.targetId ?? matched.activeTargetId,
      activeUrl: matchedTarget?.url ?? input.url ?? matched.activeUrl,
      activeTitle: matchedTarget?.title ?? matched.activeTitle,
    },
    targets: list,
    activeTarget: matchedTarget,
  }
}

export function dispatchOpenBrowserTabCommand(
  session: PublicBrowserSessionSummary,
  fallbackNodeId: string | undefined,
  zh: boolean,
): boolean {
  const bus = globalThis.__CORDISX_PANE_COMMAND_BUS_V1__
  if (!bus || typeof bus.dispatch !== 'function') return false
  const commandId = `browser-tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  bus.dispatch({
    commandId,
    action: 'open',
    type: 'browser-cdp',
    title: zh ? '新标签页' : 'New Tab',
    targetNodeId: session.targetNodeId ?? fallbackNodeId,
    params: {
      profileId: session.profileId,
      sessionId: session.sessionId,
      createNewTarget: true,
    },
  })
  return true
}

export function mapStagePointerToViewport(
  stage: HTMLDivElement | null,
  clientX: number,
  clientY: number,
  frameWidth: number,
  frameHeight: number,
): { readonly x: number; readonly y: number; readonly localX: number; readonly localY: number } {
  if (!stage) return { x: 0, y: 0, localX: 0, localY: 0 }
  const rect = stage.getBoundingClientRect()
  const localX = Math.max(0, Math.min(rect.width, clientX - rect.left))
  const localY = Math.max(0, Math.min(rect.height, clientY - rect.top))
  const scaleX = rect.width > 0 ? frameWidth / rect.width : 1
  const scaleY = rect.height > 0 ? frameHeight / rect.height : 1
  return {
    x: Math.round(localX * scaleX),
    y: Math.round(localY * scaleY),
    localX: Math.round(localX),
    localY: Math.round(localY),
  }
}

export function computeDomHighlightStyle(
  stage: HTMLDivElement | null,
  box: ViewportBox,
  frameWidth: number,
  frameHeight: number,
): { readonly left: string; readonly top: string; readonly width: string; readonly height: string } {
  const width = stage?.clientWidth || frameWidth
  const height = stage?.clientHeight || frameHeight
  const sx = frameWidth > 0 ? width / frameWidth : 1
  const sy = frameHeight > 0 ? height / frameHeight : 1
  return {
    left: `${Math.round(box.x * sx)}px`,
    top: `${Math.round(box.y * sy)}px`,
    width: `${Math.max(8, Math.round(box.width * sx))}px`,
    height: `${Math.max(8, Math.round(box.height * sy))}px`,
  }
}

export function computeDragSelectionStyle(
  selection: { readonly startX: number; readonly startY: number; readonly currentX: number; readonly currentY: number },
): { readonly left: string; readonly top: string; readonly width: string; readonly height: string } | undefined {
  const left = Math.min(selection.startX, selection.currentX)
  const top = Math.min(selection.startY, selection.currentY)
  const width = Math.abs(selection.currentX - selection.startX)
  const height = Math.abs(selection.currentY - selection.startY)
  if (width < 4 && height < 4) return undefined
  return { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` }
}

export function computeDragCommentTarget(
  dragStart: { readonly startX: number; readonly startY: number },
  localEnd: { readonly localX: number; readonly localY: number },
  stageSize: { readonly width: number; readonly height: number },
  frameSize: { readonly width: number; readonly height: number },
): { readonly box: ViewportBox; readonly anchor: { readonly left: number; readonly top: number } } | undefined {
  const dx = Math.abs(localEnd.localX - dragStart.startX)
  const dy = Math.abs(localEnd.localY - dragStart.startY)
  if (dx < 12 || dy < 12) return undefined
  const scaleX = stageSize.width > 0 ? frameSize.width / stageSize.width : 1
  const scaleY = stageSize.height > 0 ? frameSize.height / stageSize.height : 1
  const localBox: ViewportBox = {
    x: Math.min(dragStart.startX, localEnd.localX),
    y: Math.min(dragStart.startY, localEnd.localY),
    width: dx,
    height: dy,
  }
  return {
    box: {
      x: Math.round(localBox.x * scaleX),
      y: Math.round(localBox.y * scaleY),
      width: Math.round(localBox.width * scaleX),
      height: Math.round(localBox.height * scaleY),
    },
    anchor: clampAnchor(localBox, stageSize.width, stageSize.height),
  }
}
