import type { MobileVisualActionEffect } from '../types.js'
import type { PhoneViewportRect } from '../ui-xml-parser.js'

export interface MobileActionOverlayProps {
  readonly effects: readonly MobileVisualActionEffect[]
  readonly viewportRect: PhoneViewportRect
  readonly screenWidth: number
  readonly screenHeight: number
}

function toStagePoint(
  x: number,
  y: number,
  viewport: PhoneViewportRect,
  effectViewportW?: number,
  effectViewportH?: number,
  fallbackW = 1080,
  fallbackH = 2400,
): { readonly x: number; readonly y: number } {
  const refW = effectViewportW && effectViewportW > 0 ? effectViewportW : fallbackW
  const refH = effectViewportH && effectViewportH > 0 ? effectViewportH : fallbackH
  const normX = Math.max(0, Math.min(1, x / Math.max(1, refW)))
  const normY = Math.max(0, Math.min(1, y / Math.max(1, refH)))
  return {
    x: Math.round(viewport.offsetX + normX * viewport.renderWidth),
    y: Math.round(viewport.offsetY + normY * viewport.renderHeight),
  }
}

/**
 * Live visual operation effects overlay (`pointer-events: none`) aligned with
 * `@pane-action-visualizer`'s monochrome visual vocabulary:
 * - Tap ripple & long-press concentric pulse ring
 * - Directional SVG swipe trail with arrowhead
 * - Compact masked key/typing pill badge
 */
export function MobileActionOverlay({
  effects,
  viewportRect,
  screenWidth,
  screenHeight,
}: MobileActionOverlayProps) {
  if (effects.length === 0) return null

  const swipeEffects = effects.filter(
    e => e.action === 'swipe' && e.x !== undefined && e.y !== undefined && e.endX !== undefined && e.endY !== undefined,
  )
  const latestPill = [...effects].reverse().find(e => e.label)

  return (
    <div className="cxm-effects-layer" data-mobile-action-overlay="true" aria-hidden="true">
      {swipeEffects.length > 0
        ? (
          <svg className="cxm-swipe-svg">
            <defs>
              <marker
                id="cxm-swipe-arrowhead"
                viewBox="0 0 10 10"
                refX="7"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="currentColor" />
              </marker>
            </defs>
            {swipeEffects.map(effect => {
              const start = toStagePoint(
                effect.x!,
                effect.y!,
                viewportRect,
                effect.viewportWidth,
                effect.viewportHeight,
                screenWidth,
                screenHeight,
              )
              const end = toStagePoint(
                effect.endX!,
                effect.endY!,
                viewportRect,
                effect.viewportWidth,
                effect.viewportHeight,
                screenWidth,
                screenHeight,
              )
              return (
                <g key={effect.id} className="cxm-swipe-trail" data-effect-action="swipe">
                  <circle cx={start.x} cy={start.y} r="4" className="cxm-swipe-origin" />
                  <line
                    x1={start.x}
                    y1={start.y}
                    x2={end.x}
                    y2={end.y}
                    className="cxm-swipe-line"
                    markerEnd="url(#cxm-swipe-arrowhead)"
                  />
                </g>
              )
            })}
          </svg>
        )
        : null}

      {effects.map(effect => {
        if (
          (effect.action === 'click' || effect.action === 'long-press') && effect.x !== undefined
          && effect.y !== undefined
        ) {
          const pt = toStagePoint(
            effect.x,
            effect.y,
            viewportRect,
            effect.viewportWidth,
            effect.viewportHeight,
            screenWidth,
            screenHeight,
          )
          return (
            <div
              key={effect.id}
              className={`cxm-tap-ripple ${effect.action === 'long-press' ? 'cxm-tap-ripple--long' : ''} ${
                effect.actor === 'ai' ? 'cxm-tap-ripple--ai' : ''
              }`}
              data-effect-action={effect.action}
              style={{ left: `${pt.x}px`, top: `${pt.y}px` }}
            >
              <span className="cxm-tap-ripple-ring" />
              {effect.action === 'long-press'
                ? <span className="cxm-tap-ripple-ring cxm-tap-ripple-ring--inner" />
                : null}
              <span className="cxm-tap-ripple-dot" />
            </div>
          )
        }
        return null
      })}

      {latestPill?.label
        ? (
          <div
            className="cxm-action-pill"
            data-effect-pill="true"
            style={{
              left: `${Math.round(viewportRect.offsetX + viewportRect.renderWidth / 2)}px`,
              top: `${Math.max(12, Math.round(viewportRect.offsetY + 12))}px`,
            }}
          >
            {latestPill.label}
          </div>
        )
        : null}
    </div>
  )
}
