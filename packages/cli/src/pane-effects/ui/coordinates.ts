import {
  type PaneVisualEffectAction,
  type PaneVisualEffectBox,
  type PaneVisualEffectEvent,
  sanitizePaneEffectLabel,
} from '../types.js'

export interface OverlayViewportRect {
  readonly offsetX: number
  readonly offsetY: number
  readonly renderWidth: number
  readonly renderHeight: number
}

export interface NormalizedStagePoint {
  readonly x: number
  readonly y: number
}

export interface NormalizedStageBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type OverlayScrollDirection = 'up' | 'down' | 'left' | 'right'

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/**
 * Map a content-space point `(x, y)` into stage-space CSS pixels, accurately honoring
 * aspect-fit `viewportRect` offsets and scaling.
 */
export function normalizePaneEffectPoint(
  x: number | undefined,
  y: number | undefined,
  viewportRect: OverlayViewportRect,
  contentWidth: number,
  contentHeight: number,
  eventViewportWidth?: number,
  eventViewportHeight?: number,
): NormalizedStagePoint | undefined {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return undefined
  }
  const sourceW = eventViewportWidth && eventViewportWidth > 0 ? eventViewportWidth : contentWidth
  const sourceH = eventViewportHeight && eventViewportHeight > 0 ? eventViewportHeight : contentHeight
  if (sourceW <= 0 || sourceH <= 0 || viewportRect.renderWidth <= 0 || viewportRect.renderHeight <= 0) {
    return undefined
  }
  const ratioX = clamp(x / sourceW, 0, 1)
  const ratioY = clamp(y / sourceH, 0, 1)
  return {
    x: Math.round((viewportRect.offsetX + ratioX * viewportRect.renderWidth) * 10) / 10,
    y: Math.round((viewportRect.offsetY + ratioY * viewportRect.renderHeight) * 10) / 10,
  }
}

/**
 * Map a content-space bounding box into stage-space CSS pixels inside the aspect-fit `viewportRect`.
 */
export function normalizePaneEffectBox(
  box: PaneVisualEffectBox | undefined,
  viewportRect: OverlayViewportRect,
  contentWidth: number,
  contentHeight: number,
  eventViewportWidth?: number,
  eventViewportHeight?: number,
): NormalizedStageBox | undefined {
  if (!box) return undefined
  const sourceW = eventViewportWidth && eventViewportWidth > 0 ? eventViewportWidth : contentWidth
  const sourceH = eventViewportHeight && eventViewportHeight > 0 ? eventViewportHeight : contentHeight
  if (sourceW <= 0 || sourceH <= 0 || viewportRect.renderWidth <= 0 || viewportRect.renderHeight <= 0) {
    return undefined
  }
  const scaleX = viewportRect.renderWidth / sourceW
  const scaleY = viewportRect.renderHeight / sourceH
  const left = viewportRect.offsetX + box.x * scaleX
  const top = viewportRect.offsetY + box.y * scaleY
  const right = viewportRect.offsetX + (box.x + box.width) * scaleX
  const bottom = viewportRect.offsetY + (box.y + box.height) * scaleY

  const minX = viewportRect.offsetX
  const minY = viewportRect.offsetY
  const maxX = viewportRect.offsetX + viewportRect.renderWidth
  const maxY = viewportRect.offsetY + viewportRect.renderHeight

  const clampedLeft = clamp(left, minX, maxX)
  const clampedTop = clamp(top, minY, maxY)
  const clampedRight = clamp(right, clampedLeft, maxX)
  const clampedBottom = clamp(bottom, clampedTop, maxY)

  return {
    x: Math.round(clampedLeft * 10) / 10,
    y: Math.round(clampedTop * 10) / 10,
    width: Math.max(8, Math.round((clampedRight - clampedLeft) * 10) / 10),
    height: Math.max(8, Math.round((clampedBottom - clampedTop) * 10) / 10),
  }
}

export function computeScrollDirection(deltaX?: number, deltaY?: number): OverlayScrollDirection {
  const dx = typeof deltaX === 'number' && Number.isFinite(deltaX) ? deltaX : 0
  const dy = typeof deltaY === 'number' && Number.isFinite(deltaY) ? deltaY : 0
  if (Math.abs(dx) > Math.abs(dy)) {
    return dx < 0 ? 'left' : 'right'
  }
  return dy < 0 ? 'up' : 'down'
}

export function resolvePanePrefix(paneType: string, actor: 'ai' | 'user', zh: boolean): string {
  if (actor === 'user') return zh ? '用户' : 'User'
  switch (paneType) {
    case 'desktop-cua':
      return 'CUA'
    case 'browser-cdp':
      return 'CDP'
    case 'mobile-adb':
      return 'ADB'
    default:
      return 'AI'
  }
}

export function formatActionVerb(
  action: PaneVisualEffectAction,
  zh: boolean,
  scrollDirection?: OverlayScrollDirection,
): string {
  switch (action) {
    case 'move':
      return zh ? '移动' : 'Move'
    case 'click':
      return zh ? '点击' : 'Click'
    case 'double-click':
      return zh ? '双击' : 'Double-click'
    case 'right-click':
      return zh ? '右键' : 'Right-click'
    case 'scroll': {
      const arrow = scrollDirection === 'up'
        ? '↑'
        : scrollDirection === 'left'
        ? '←'
        : scrollDirection === 'right'
        ? '→'
        : '↓'
      return zh ? `滚动 ${arrow}` : `Scroll ${arrow}`
    }
    case 'drag':
      return zh ? '拖拽' : 'Drag'
    case 'swipe':
      return zh ? '滑动' : 'Swipe'
    case 'type':
      return zh ? '输入' : 'Type'
    case 'key':
      return zh ? '按键' : 'Key'
    case 'highlight':
      return zh ? '定位' : 'Inspect'
  }
}

/**
 * Format a compact, strictly sanitized pill label for the floating cursor or keycap badge.
 */
export function formatEffectPillText(event: PaneVisualEffectEvent, zh: boolean): string {
  const prefix = resolvePanePrefix(event.paneType, event.actor, zh)
  const safeLabel = sanitizePaneEffectLabel(event.action, event.label)
  if (safeLabel) {
    if (safeLabel.startsWith(`${prefix} ·`)) return safeLabel
    return `${prefix} · ${safeLabel}`
  }
  const scrollDir = event.action === 'scroll' ? computeScrollDirection(event.deltaX, event.deltaY) : undefined
  return `${prefix} · ${formatActionVerb(event.action, zh, scrollDir)}`
}
