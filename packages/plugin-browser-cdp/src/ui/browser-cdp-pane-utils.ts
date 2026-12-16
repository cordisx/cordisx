import type { OverlayViewportRect } from 'cordisx/pane-effects/ui'
import type { BrowserMeshNodeSummary, PublicBrowserProfile, ViewportBox } from '../types.js'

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
