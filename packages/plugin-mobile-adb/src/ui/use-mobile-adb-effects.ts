import { useCallback, useEffect, useState } from 'react'
import { MOBILE_ADB_PANE_TYPE, type MobileVisualActionEffect } from '../types.js'

const EFFECT_LIFETIME_MS = 950

/**
 * Manages local optimistic visual action effects (tap ripples, swipe trails,
 * masked key/typing pills) and optionally subscribes to `/api/pane-effects/stream`
 * so remote/AI-triggered `mobile-adb` operations animate live in the right pane.
 */
export function useMobileAdbEffects(options: {
  readonly disablePolling: boolean
  readonly nodeId?: string | undefined
  readonly deviceSerial?: string | undefined
  readonly initialEffects?: readonly MobileVisualActionEffect[] | undefined
  readonly reportVisualEffect?: ((effect: MobileVisualActionEffect) => void) | undefined
}): {
  readonly effects: readonly MobileVisualActionEffect[]
  readonly pushVisualEffect: (effect: Omit<MobileVisualActionEffect, 'id' | 'ts' | 'paneType'>) => void
} {
  const { disablePolling, nodeId, deviceSerial, initialEffects, reportVisualEffect } = options
  const [effects, setEffects] = useState<readonly MobileVisualActionEffect[]>(initialEffects ?? [])

  const pushVisualEffect = useCallback(
    (effect: Omit<MobileVisualActionEffect, 'id' | 'ts' | 'paneType'>) => {
      const full: MobileVisualActionEffect = {
        ...effect,
        id: `cxm-fx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        ts: Date.now(),
        paneType: MOBILE_ADB_PANE_TYPE,
      }
      setEffects(prev => [...prev.slice(-8), full])
      reportVisualEffect?.(full)
      window.setTimeout(() => {
        setEffects(prev => prev.filter(item => item.id !== full.id))
      }, EFFECT_LIFETIME_MS)
    },
    [reportVisualEffect],
  )

  useEffect(() => {
    if (disablePolling || !nodeId || typeof EventSource === 'undefined') return
    const qs = new URLSearchParams({ paneType: MOBILE_ADB_PANE_TYPE, nodeId })
    let es: EventSource | undefined
    try {
      es = new EventSource(`/api/pane-effects/stream?${qs.toString()}`)
      es.onmessage = event => {
        try {
          const parsed = JSON.parse(event.data) as Partial<MobileVisualActionEffect>
          if (!parsed || parsed.paneType !== MOBILE_ADB_PANE_TYPE || !parsed.action) return
          if (deviceSerial && parsed.targetKey && parsed.targetKey !== deviceSerial) return
          const id = parsed.id ?? `cxm-sse-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
          const effect: MobileVisualActionEffect = {
            id,
            ts: parsed.ts ?? Date.now(),
            paneType: MOBILE_ADB_PANE_TYPE,
            actor: parsed.actor === 'ai' ? 'ai' : 'user',
            action: parsed.action,
            nodeId: parsed.nodeId,
            targetKey: parsed.targetKey,
            x: parsed.x,
            y: parsed.y,
            endX: parsed.endX,
            endY: parsed.endY,
            viewportWidth: parsed.viewportWidth,
            viewportHeight: parsed.viewportHeight,
            box: parsed.box,
            label: parsed.label,
          }
          setEffects(prev => (prev.some(item => item.id === id) ? prev : [...prev.slice(-8), effect]))
          window.setTimeout(() => {
            setEffects(prev => prev.filter(item => item.id !== id))
          }, EFFECT_LIFETIME_MS)
        } catch {
          // Ignore malformed SSE payload.
        }
      }
      es.onerror = () => {
        es?.close()
      }
    } catch {
      // Silently degrade when /api/pane-effects/stream is unavailable.
    }
    return () => {
      es?.close()
    }
  }, [deviceSerial, disablePolling, nodeId])

  return { effects, pushVisualEffect }
}
