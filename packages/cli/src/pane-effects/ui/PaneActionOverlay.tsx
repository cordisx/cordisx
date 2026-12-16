import { useEffect, useMemo, useRef, useState } from 'react'
import { type PaneVisualEffectEvent, sanitizePaneEffectLabel } from '../types.js'
import {
  computeScrollDirection,
  formatEffectPillText,
  type NormalizedStageBox,
  type NormalizedStagePoint,
  normalizePaneEffectBox,
  normalizePaneEffectPoint,
  type OverlayScrollDirection,
  type OverlayViewportRect,
} from './coordinates.js'

const DEFAULT_CURSOR_IDLE_MS = 2_400
const RIPPLE_TTL_MS = 850
const TRAIL_TTL_MS = 950
const SCROLL_TTL_MS = 820
const BOX_TTL_MS = 960
const BADGE_TTL_MS = 1_650

export interface PaneActionOverlayProps {
  readonly enabled?: boolean | undefined
  readonly effects: readonly PaneVisualEffectEvent[]
  readonly viewportRect: OverlayViewportRect
  readonly contentWidth: number
  readonly contentHeight: number
  readonly locale?: string | undefined
  readonly theme?: 'light' | 'dark' | undefined
  /** Override cursor idle fade timeout (ms); defaults to 2400ms. */
  readonly cursorIdleMs?: number | undefined
  /** Keep supplied effects frozen without auto-expiring (useful for visual preview / screenshots). */
  readonly persistent?: boolean | undefined
}

interface CursorEntry {
  readonly event: PaneVisualEffectEvent
  readonly active: boolean
}

interface ActiveEventEntry {
  readonly event: PaneVisualEffectEvent
}

function ScrollChevronIcon({ direction }: { readonly direction: OverlayScrollDirection }) {
  const rotation = direction === 'up'
    ? '180deg'
    : direction === 'left'
    ? '90deg'
    : direction === 'right'
    ? '-90deg'
    : '0deg'
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{ transform: `rotate(${rotation})` }}
    >
      <path
        d="M4.5 5.5L8 9L11.5 5.5M4.5 9.25L8 12.75L11.5 9.25"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function KeyboardMiniIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.75" y="3.5" width="12.5" height="9" rx="2" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M4.5 6.5H5.5M7.5 6.5H8.5M10.5 6.5H11.5M5 9.5H11"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

function AiCursorGlyph() {
  return (
    <svg
      className="cx-pane-overlay-cursor-svg"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4.2 3.4L19.4 10.6L12.8 12.9L10.3 19.6L4.2 3.4Z"
        className="cx-pane-overlay-cursor-shape"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function resolveEventPoint(
  event: PaneVisualEffectEvent,
  viewportRect: OverlayViewportRect,
  contentWidth: number,
  contentHeight: number,
): NormalizedStagePoint | undefined {
  const direct = normalizePaneEffectPoint(
    event.x,
    event.y,
    viewportRect,
    contentWidth,
    contentHeight,
    event.viewportWidth,
    event.viewportHeight,
  )
  if (direct) return direct
  const box = normalizePaneEffectBox(
    event.box,
    viewportRect,
    contentWidth,
    contentHeight,
    event.viewportWidth,
    event.viewportHeight,
  )
  if (box) {
    return {
      x: Math.round((box.x + box.width / 2) * 10) / 10,
      y: Math.round((box.y + box.height / 2) * 10) / 10,
    }
  }
  return undefined
}

function hasEventPosition(event: PaneVisualEffectEvent): boolean {
  return (typeof event.x === 'number' && typeof event.y === 'number')
    || (typeof event.endX === 'number' && typeof event.endY === 'number')
    || Boolean(event.box)
}

/**
 * Reusable high-polish monochrome visual operation overlay for right-side interactive panes
 * (`@cordisx/plugin-desktop-cua`, `@cordisx/plugin-browser-cdp`, `@cordisx/plugin-mobile-adb`).
 * Stores raw normalized events and projects coordinates live against `viewportRect` so resizing
 * a split pane keeps pointers, ripples, trails, and element boxes pixel-aligned at all times.
 * Strictly `pointer-events: none` so it never interferes with clicking, dragging, or commenting.
 */
export function PaneActionOverlay({
  enabled = true,
  effects,
  viewportRect,
  contentWidth,
  contentHeight,
  locale = 'zh-CN',
  theme,
  cursorIdleMs = DEFAULT_CURSOR_IDLE_MS,
  persistent = false,
}: PaneActionOverlayProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [cursorEntry, setCursorEntry] = useState<CursorEntry | undefined>(undefined)
  const [rippleEntries, setRippleEntries] = useState<readonly ActiveEventEntry[]>([])
  const [trailEntries, setTrailEntries] = useState<readonly ActiveEventEntry[]>([])
  const [scrollEntries, setScrollEntries] = useState<readonly ActiveEventEntry[]>([])
  const [boxEntries, setBoxEntries] = useState<readonly ActiveEventEntry[]>([])
  const [badgeEntries, setBadgeEntries] = useState<readonly ActiveEventEntry[]>([])

  const processedIdsRef = useRef<Set<string>>(new Set())
  const timersRef = useRef<Set<number>>(new Set())
  const cursorTimerRef = useRef<number | undefined>(undefined)

  const scheduleCleanup = (delayMs: number, fn: () => void) => {
    if (persistent) return
    const timer = window.setTimeout(() => {
      timersRef.current.delete(timer)
      fn()
    }, delayMs)
    timersRef.current.add(timer)
  }

  useEffect(() => {
    return () => {
      if (cursorTimerRef.current !== undefined) {
        window.clearTimeout(cursorTimerRef.current)
      }
      for (const timer of timersRef.current) {
        window.clearTimeout(timer)
      }
      timersRef.current.clear()
    }
  }, [])

  useEffect(() => {
    if (!enabled) {
      processedIdsRef.current.clear()
      setCursorEntry(undefined)
      setRippleEntries([])
      setTrailEntries([])
      setScrollEntries([])
      setBoxEntries([])
      setBadgeEntries([])
      return
    }

    for (const event of effects) {
      if (processedIdsRef.current.has(event.id)) continue
      processedIdsRef.current.add(event.id)
      if (processedIdsRef.current.size > 160) {
        const first = processedIdsRef.current.values().next().value
        if (first !== undefined) processedIdsRef.current.delete(first)
      }

      // 1. Animated AI/CUA/CDP/ADB pointer (smoothly glides to latest positioned AI operation)
      if (event.actor === 'ai' && hasEventPosition(event)) {
        setCursorEntry({ event, active: true })
        if (cursorTimerRef.current !== undefined) {
          window.clearTimeout(cursorTimerRef.current)
          cursorTimerRef.current = undefined
        }
        if (!persistent) {
          cursorTimerRef.current = window.setTimeout(() => {
            cursorTimerRef.current = undefined
            setCursorEntry(prev => (prev && prev.event.id === event.id ? { ...prev, active: false } : prev))
          }, Math.max(200, cursorIdleMs))
        }
      }

      // 2. Click / Double-click / Right-click concentric ripples
      if (
        (event.action === 'click' || event.action === 'double-click' || event.action === 'right-click')
        && hasEventPosition(event)
      ) {
        setRippleEntries(prev => [...prev.slice(-7), { event }])
        scheduleCleanup(RIPPLE_TTL_MS, () => {
          setRippleEntries(prev => prev.filter(item => item.event.id !== event.id))
        })
      }

      // 3. Drag / Swipe directional trail + arrowhead
      if (
        (event.action === 'drag' || event.action === 'swipe')
        && typeof event.x === 'number'
        && typeof event.y === 'number'
        && typeof event.endX === 'number'
        && typeof event.endY === 'number'
      ) {
        setTrailEntries(prev => [...prev.slice(-3), { event }])
        scheduleCleanup(TRAIL_TTL_MS, () => {
          setTrailEntries(prev => prev.filter(item => item.event.id !== event.id))
        })
      }

      // 4. Scroll directional pulse
      if (event.action === 'scroll') {
        setScrollEntries(prev => [...prev.slice(-3), { event }])
        scheduleCleanup(SCROLL_TTL_MS, () => {
          setScrollEntries(prev => prev.filter(item => item.event.id !== event.id))
        })
      }

      // 5. Target box flash (AX / DOM element bounds)
      if (event.box) {
        setBoxEntries(prev => [...prev.slice(-3), { event }])
        scheduleCleanup(BOX_TTL_MS, () => {
          setBoxEntries(prev => prev.filter(item => item.event.id !== event.id))
        })
      }

      // 6. Masked typing / non-secret keycap pill
      if (event.action === 'type' || event.action === 'key') {
        setBadgeEntries(prev => [...prev.slice(-2), { event }])
        scheduleCleanup(BADGE_TTL_MS, () => {
          setBadgeEntries(prev => prev.filter(item => item.event.id !== event.id))
        })
      }
    }
  }, [cursorIdleMs, effects, enabled, persistent])

  // Live coordinate projection against the current aspect-fit `viewportRect`
  const stageRight = viewportRect.offsetX + viewportRect.renderWidth
  const stageBottom = viewportRect.offsetY + viewportRect.renderHeight
  const centerPoint: NormalizedStagePoint = {
    x: Math.round((viewportRect.offsetX + viewportRect.renderWidth / 2) * 10) / 10,
    y: Math.round((viewportRect.offsetY + viewportRect.renderHeight / 2) * 10) / 10,
  }

  const projectedCursor = useMemo(() => {
    if (!cursorEntry) return undefined
    const endPoint = normalizePaneEffectPoint(
      cursorEntry.event.endX,
      cursorEntry.event.endY,
      viewportRect,
      contentWidth,
      contentHeight,
      cursorEntry.event.viewportWidth,
      cursorEntry.event.viewportHeight,
    )
    const point = endPoint ?? resolveEventPoint(cursorEntry.event, viewportRect, contentWidth, contentHeight)
    if (!point) return undefined
    return {
      event: cursorEntry.event,
      active: cursorEntry.active,
      point,
      label: formatEffectPillText(cursorEntry.event, zh),
      flipLeft: point.x > stageRight - 148,
      flipUp: point.y > stageBottom - 44,
    }
  }, [contentHeight, contentWidth, cursorEntry, stageBottom, stageRight, viewportRect, zh])

  const projectedBoxes = useMemo(() => {
    const out: Array<{
      readonly id: string
      readonly actor: 'ai' | 'user'
      readonly box: NormalizedStageBox
      readonly label?: string | undefined
    }> = []
    for (const { event } of boxEntries) {
      const box = normalizePaneEffectBox(
        event.box,
        viewportRect,
        contentWidth,
        contentHeight,
        event.viewportWidth,
        event.viewportHeight,
      )
      if (!box) continue
      const label = event.action === 'highlight' ? sanitizePaneEffectLabel('highlight', event.label) : undefined
      out.push({ id: event.id, actor: event.actor, box, ...(label ? { label } : {}) })
    }
    return out
  }, [boxEntries, contentHeight, contentWidth, viewportRect])

  const projectedTrails = useMemo(() => {
    const out: Array<{
      readonly id: string
      readonly actor: 'ai' | 'user'
      readonly action: 'drag' | 'swipe'
      readonly start: NormalizedStagePoint
      readonly end: NormalizedStagePoint
    }> = []
    for (const { event } of trailEntries) {
      if (event.action !== 'drag' && event.action !== 'swipe') continue
      const start = normalizePaneEffectPoint(
        event.x,
        event.y,
        viewportRect,
        contentWidth,
        contentHeight,
        event.viewportWidth,
        event.viewportHeight,
      )
      const end = normalizePaneEffectPoint(
        event.endX,
        event.endY,
        viewportRect,
        contentWidth,
        contentHeight,
        event.viewportWidth,
        event.viewportHeight,
      )
      if (!start || !end) continue
      out.push({ id: event.id, actor: event.actor, action: event.action, start, end })
    }
    return out
  }, [contentHeight, contentWidth, trailEntries, viewportRect])

  const projectedRipples = useMemo(() => {
    const out: Array<{
      readonly id: string
      readonly actor: 'ai' | 'user'
      readonly action: 'click' | 'double-click' | 'right-click'
      readonly point: NormalizedStagePoint
    }> = []
    for (const { event } of rippleEntries) {
      if (event.action !== 'click' && event.action !== 'double-click' && event.action !== 'right-click') continue
      const point = resolveEventPoint(event, viewportRect, contentWidth, contentHeight)
      if (!point) continue
      out.push({ id: event.id, actor: event.actor, action: event.action, point })
    }
    return out
  }, [contentHeight, contentWidth, rippleEntries, viewportRect])

  const projectedScrolls = useMemo(() => {
    return scrollEntries.map(({ event }) => ({
      id: event.id,
      actor: event.actor,
      direction: computeScrollDirection(event.deltaX, event.deltaY),
      point: resolveEventPoint(event, viewportRect, contentWidth, contentHeight) ?? centerPoint,
    }))
  }, [centerPoint, contentHeight, contentWidth, scrollEntries, viewportRect])

  const projectedBadges = useMemo(() => {
    return badgeEntries
      .filter(({ event }) => event.action === 'type' || event.action === 'key')
      .map(({ event }) => ({
        id: event.id,
        actor: event.actor,
        action: event.action as 'type' | 'key',
        text: formatEffectPillText(event, zh),
      }))
  }, [badgeEntries, zh])

  if (!enabled) return null

  return (
    <div
      className="cx-pane-overlay"
      data-pane-action-overlay="true"
      data-persistent={persistent ? 'true' : 'false'}
      data-theme={theme}
      aria-hidden="true"
    >
      {/* Target element bounding box flashes */}
      {projectedBoxes.map(item => (
        <div
          key={`box-${item.id}`}
          className="cx-pane-overlay-box"
          data-pane-overlay-box="true"
          data-actor={item.actor}
          style={{
            left: `${item.box.x}px`,
            top: `${item.box.y}px`,
            width: `${item.box.width}px`,
            height: `${item.box.height}px`,
          }}
        >
          {item.label ? <span className="cx-pane-overlay-box-tag">{item.label}</span> : null}
        </div>
      ))}

      {/* Directional drag / swipe SVG trails */}
      {projectedTrails.length > 0
        ? (
          <svg className="cx-pane-overlay-trails">
            <defs>
              <marker
                id="cx-pane-overlay-arrow-ai"
                viewBox="0 0 10 10"
                refX="7.5"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" className="cx-pane-overlay-arrow-fill" />
              </marker>
            </defs>
            {projectedTrails.map(trail => (
              <g
                key={`trail-${trail.id}`}
                className="cx-pane-overlay-trail"
                data-pane-overlay-trail={trail.action}
                data-actor={trail.actor}
              >
                <circle cx={trail.start.x} cy={trail.start.y} r="3.5" className="cx-pane-overlay-trail-dot" />
                <line
                  x1={trail.start.x}
                  y1={trail.start.y}
                  x2={trail.end.x}
                  y2={trail.end.y}
                  className="cx-pane-overlay-trail-line"
                  markerEnd="url(#cx-pane-overlay-arrow-ai)"
                />
              </g>
            ))}
          </svg>
        )
        : null}

      {/* Click / double-click / right-click concentric ripples */}
      {projectedRipples.map(ripple => (
        <div
          key={`ripple-${ripple.id}`}
          className={`cx-pane-overlay-ripple cx-pane-overlay-ripple--${ripple.action}`}
          data-pane-overlay-ripple={ripple.action}
          data-actor={ripple.actor}
          style={{ transform: `translate3d(${ripple.point.x}px, ${ripple.point.y}px, 0)` }}
        >
          <span className="cx-pane-overlay-ripple-ring cx-pane-overlay-ripple-ring--primary" />
          {ripple.action === 'double-click'
            ? <span className="cx-pane-overlay-ripple-ring cx-pane-overlay-ripple-ring--secondary" />
            : null}
          <span className="cx-pane-overlay-ripple-core" />
        </div>
      ))}

      {/* Scroll directional pulse indicator */}
      {projectedScrolls.map(scroll => (
        <div
          key={`scroll-${scroll.id}`}
          className={`cx-pane-overlay-scroll cx-pane-overlay-scroll--${scroll.direction}`}
          data-pane-overlay-scroll={scroll.direction}
          data-actor={scroll.actor}
          style={{ transform: `translate3d(${scroll.point.x}px, ${scroll.point.y}px, 0)` }}
        >
          <ScrollChevronIcon direction={scroll.direction} />
        </div>
      ))}

      {/* Masked typing / non-secret keycap pill */}
      {projectedBadges.length > 0
        ? (
          <div className="cx-pane-overlay-badge-tray">
            {projectedBadges.map(badge => (
              <div
                key={`badge-${badge.id}`}
                className="cx-pane-overlay-key-badge"
                data-pane-overlay-badge={badge.action}
                data-actor={badge.actor}
              >
                <KeyboardMiniIcon />
                <span>{badge.text}</span>
              </div>
            ))}
          </div>
        )
        : null}

      {/* Animated CUA / AI gliding cursor + floating operation pill */}
      {projectedCursor
        ? (
          <div
            className="cx-pane-overlay-cursor"
            data-pane-overlay-cursor="true"
            data-actor={projectedCursor.event.actor}
            data-action={projectedCursor.event.action}
            data-idle={projectedCursor.active ? 'false' : 'true'}
            data-flip-left={projectedCursor.flipLeft ? 'true' : 'false'}
            data-flip-up={projectedCursor.flipUp ? 'true' : 'false'}
            style={{ transform: `translate3d(${projectedCursor.point.x}px, ${projectedCursor.point.y}px, 0)` }}
          >
            <AiCursorGlyph />
            <span className="cx-pane-overlay-pill">
              <span className="cx-pane-overlay-pill-dot" />
              <span className="cx-pane-overlay-pill-text">{projectedCursor.label}</span>
            </span>
          </div>
        )
        : null}
    </div>
  )
}
