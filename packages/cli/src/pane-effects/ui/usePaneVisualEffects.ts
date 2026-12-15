import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PANE_EFFECTS_STREAM_PATH,
  type PaneVisualEffectEvent,
  type PaneVisualEffectInput,
  sanitizePaneEffectLabel,
} from '../types.js'

const MAX_RETAINED_EVENTS = 24
const LOCAL_DEDUPE_WINDOW_MS = 350

export interface UsePaneVisualEffectsOptions {
  readonly enabled: boolean
  readonly paneType: string
  readonly nodeId?: string | undefined
  readonly targetKey?: string | undefined
  readonly streamUrl?: string | undefined
  readonly disableStream?: boolean | undefined
  readonly initialEffects?: readonly PaneVisualEffectEvent[] | undefined
}

export interface UsePaneVisualEffectsResult {
  readonly effects: readonly PaneVisualEffectEvent[]
  readonly pushLocalEffect: (input: Omit<PaneVisualEffectInput, 'paneType'> & { readonly paneType?: string }) => void
  readonly clearEffects: () => void
}

function buildStreamUrl(options: {
  readonly baseUrl: string
  readonly paneType: string
  readonly nodeId?: string | undefined
  readonly targetKey?: string | undefined
}): string {
  const params = new URLSearchParams()
  params.set('paneType', options.paneType)
  if (options.nodeId) params.set('nodeId', options.nodeId)
  if (options.targetKey) params.set('targetKey', options.targetKey)
  const sep = options.baseUrl.includes('?') ? '&' : '?'
  return `${options.baseUrl}${sep}${params.toString()}`
}

function isNearDuplicate(a: PaneVisualEffectEvent, b: PaneVisualEffectEvent): boolean {
  if (a.id === b.id) return true
  if (a.actor !== b.actor || a.action !== b.action) return false
  if (Math.abs(a.ts - b.ts) > LOCAL_DEDUPE_WINDOW_MS) return false
  if (a.x !== undefined && b.x !== undefined && Math.abs(a.x - b.x) > 12) return false
  if (a.y !== undefined && b.y !== undefined && Math.abs(a.y - b.y) > 12) return false
  return true
}

/**
 * Subscribe to the authenticated Host SSE stream (`/api/pane-effects/stream`) for real-time
 * AI & user operation effects, while also supporting instant optimistic local feedback.
 */
export function usePaneVisualEffects(options: UsePaneVisualEffectsOptions): UsePaneVisualEffectsResult {
  const {
    enabled,
    paneType,
    nodeId,
    targetKey,
    streamUrl = PANE_EFFECTS_STREAM_PATH,
    disableStream = false,
    initialEffects,
  } = options

  const [effects, setEffects] = useState<readonly PaneVisualEffectEvent[]>(() => initialEffects ?? [])
  const localCounterRef = useRef(0)
  const recentLocalRef = useRef<PaneVisualEffectEvent[]>([])

  const appendEvent = useCallback((incoming: PaneVisualEffectEvent, isLocal: boolean) => {
    const now = Date.now()
    recentLocalRef.current = recentLocalRef.current.filter(item => now - item.ts <= LOCAL_DEDUPE_WINDOW_MS * 2)

    if (!isLocal && recentLocalRef.current.some(localItem => isNearDuplicate(localItem, incoming))) {
      return
    }
    if (isLocal) {
      recentLocalRef.current.push(incoming)
    }

    setEffects(prev => {
      if (prev.some(item => item.id === incoming.id)) return prev
      const next = [...prev, incoming]
      return next.length > MAX_RETAINED_EVENTS ? next.slice(next.length - MAX_RETAINED_EVENTS) : next
    })
  }, [])

  const pushLocalEffect = useCallback(
    (input: Omit<PaneVisualEffectInput, 'paneType'> & { readonly paneType?: string }) => {
      if (!enabled) return
      const now = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now()
      const label = sanitizePaneEffectLabel(input.action, input.label, input.textLength)
      const event: PaneVisualEffectEvent = {
        id: input.id ?? `local-pe-${++localCounterRef.current}-${now}`,
        ts: now,
        ...(input.nodeId ?? nodeId ? { nodeId: input.nodeId ?? nodeId } : {}),
        paneType: input.paneType ?? paneType,
        ...(input.targetKey ?? targetKey ? { targetKey: input.targetKey ?? targetKey } : {}),
        actor: input.actor,
        action: input.action,
        ...(input.x !== undefined ? { x: input.x } : {}),
        ...(input.y !== undefined ? { y: input.y } : {}),
        ...(input.endX !== undefined ? { endX: input.endX } : {}),
        ...(input.endY !== undefined ? { endY: input.endY } : {}),
        ...(input.viewportWidth !== undefined ? { viewportWidth: input.viewportWidth } : {}),
        ...(input.viewportHeight !== undefined ? { viewportHeight: input.viewportHeight } : {}),
        ...(input.deltaX !== undefined ? { deltaX: input.deltaX } : {}),
        ...(input.deltaY !== undefined ? { deltaY: input.deltaY } : {}),
        ...(input.box !== undefined ? { box: input.box } : {}),
        ...(label !== undefined ? { label } : {}),
      }
      appendEvent(event, true)
    },
    [appendEvent, enabled, nodeId, paneType, targetKey],
  )

  const clearEffects = useCallback(() => {
    recentLocalRef.current = []
    setEffects([])
  }, [])

  useEffect(() => {
    if (!enabled || disableStream || typeof EventSource === 'undefined') return
    const url = buildStreamUrl({ baseUrl: streamUrl, paneType, nodeId, targetKey })
    const source = new EventSource(url)

    const onEffectMessage = (event: MessageEvent) => {
      try {
        const parsed = JSON.parse(String(event.data)) as PaneVisualEffectEvent
        if (parsed && typeof parsed.id === 'string' && typeof parsed.action === 'string') {
          appendEvent(parsed, false)
        }
      } catch {
        // Ignore malformed SSE frames.
      }
    }

    source.addEventListener('pane-effect', onEffectMessage as EventListener)
    return () => {
      source.removeEventListener('pane-effect', onEffectMessage as EventListener)
      source.close()
    }
  }, [appendEvent, disableStream, enabled, nodeId, paneType, streamUrl, targetKey])

  return { effects, pushLocalEffect, clearEffects }
}
