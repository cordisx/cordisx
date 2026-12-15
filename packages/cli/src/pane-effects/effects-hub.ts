import { randomUUID } from 'node:crypto'
import {
  type PaneVisualEffectEvent,
  type PaneVisualEffectFilter,
  type PaneVisualEffectInput,
  sanitizeBoundedString,
  sanitizeEffectId,
  sanitizeFiniteCoordinate,
  sanitizePaneEffectBox,
  sanitizePaneEffectLabel,
  sanitizePositiveDimension,
} from './types.js'

const DEFAULT_BUFFER_CAPACITY = 96
const DEFAULT_REPLAY_MAX_AGE_MS = 15_000
const GLOBAL_PANE_EFFECTS_HUB_SYMBOL = Symbol.for('cordisx.paneEffectsHub.v1')

export type PaneVisualEffectListener = (event: PaneVisualEffectEvent) => void

export interface PaneEffectsHubOptions {
  readonly capacity?: number | undefined
  readonly replayMaxAgeMs?: number | undefined
  readonly now?: (() => number) | undefined
}

interface SubscriberEntry {
  readonly listener: PaneVisualEffectListener
  readonly filter: PaneVisualEffectFilter
}

export function matchesPaneVisualEffectFilter(
  event: PaneVisualEffectEvent,
  filter: PaneVisualEffectFilter,
): boolean {
  if (filter.paneType && event.paneType !== filter.paneType) {
    return false
  }
  if (filter.nodeId && event.nodeId && event.nodeId !== filter.nodeId) {
    return false
  }
  if (filter.nodeId && !event.nodeId) {
    return false
  }
  if (filter.targetKey && event.targetKey && event.targetKey !== filter.targetKey) {
    return false
  }
  if (filter.targetKey && !event.targetKey) {
    return false
  }
  return true
}

/**
 * Lightweight in-process ring buffer + pub/sub broadcaster for real-time pane visual operation effects.
 * Normalizes coordinates, sanitizes/redacts labels, and fans out matching events to SSE subscribers.
 */
export class PaneEffectsHub {
  private readonly capacity: number
  private readonly replayMaxAgeMs: number
  private readonly now: () => number
  private readonly buffer: PaneVisualEffectEvent[] = []
  private readonly subscribers = new Set<SubscriberEntry>()
  private sequence = 0

  constructor(options: PaneEffectsHubOptions = {}) {
    this.capacity = Math.max(8, Math.min(512, options.capacity ?? DEFAULT_BUFFER_CAPACITY))
    this.replayMaxAgeMs = Math.max(0, options.replayMaxAgeMs ?? DEFAULT_REPLAY_MAX_AGE_MS)
    this.now = options.now ?? Date.now
  }

  get subscriberCount(): number {
    return this.subscribers.size
  }

  normalize(input: PaneVisualEffectInput): PaneVisualEffectEvent {
    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts > 0
      ? Math.round(input.ts)
      : this.now()
    const id = sanitizeEffectId(input.id) ?? `pe-${++this.sequence}-${randomUUID().slice(0, 8)}`
    const nodeId = sanitizeBoundedString(input.nodeId, 128)
    const paneType = sanitizeBoundedString(input.paneType, 64) ?? 'unknown'
    const targetKey = sanitizeBoundedString(input.targetKey, 160)
    const x = sanitizeFiniteCoordinate(input.x)
    const y = sanitizeFiniteCoordinate(input.y)
    const endX = sanitizeFiniteCoordinate(input.endX)
    const endY = sanitizeFiniteCoordinate(input.endY)
    const viewportWidth = sanitizePositiveDimension(input.viewportWidth)
    const viewportHeight = sanitizePositiveDimension(input.viewportHeight)
    const deltaX = sanitizeFiniteCoordinate(input.deltaX)
    const deltaY = sanitizeFiniteCoordinate(input.deltaY)
    const box = sanitizePaneEffectBox(input.box)
    const label = sanitizePaneEffectLabel(input.action, input.label, input.textLength)

    return {
      id,
      ts,
      ...(nodeId !== undefined ? { nodeId } : {}),
      paneType,
      ...(targetKey !== undefined ? { targetKey } : {}),
      actor: input.actor,
      action: input.action,
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(endX !== undefined ? { endX } : {}),
      ...(endY !== undefined ? { endY } : {}),
      ...(viewportWidth !== undefined ? { viewportWidth } : {}),
      ...(viewportHeight !== undefined ? { viewportHeight } : {}),
      ...(deltaX !== undefined ? { deltaX } : {}),
      ...(deltaY !== undefined ? { deltaY } : {}),
      ...(box !== undefined ? { box } : {}),
      ...(label !== undefined ? { label } : {}),
    }
  }

  emit(input: PaneVisualEffectInput): PaneVisualEffectEvent {
    const event = this.normalize(input)
    this.buffer.push(event)
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity)
    }

    for (const entry of this.subscribers) {
      if (!matchesPaneVisualEffectFilter(event, entry.filter)) continue
      try {
        entry.listener(event)
      } catch {
        // Isolate subscriber failures so a broken SSE response never stalls other listeners.
      }
    }

    return event
  }

  subscribe(
    listener: PaneVisualEffectListener,
    filter: PaneVisualEffectFilter = {},
  ): () => void {
    const entry: SubscriberEntry = {
      listener,
      filter: {
        ...(filter.nodeId ? { nodeId: filter.nodeId } : {}),
        ...(filter.paneType ? { paneType: filter.paneType } : {}),
        ...(filter.targetKey ? { targetKey: filter.targetKey } : {}),
      },
    }
    this.subscribers.add(entry)
    return () => {
      this.subscribers.delete(entry)
    }
  }

  getRecent(
    filter: PaneVisualEffectFilter = {},
    options: { readonly sinceId?: string | undefined; readonly limit?: number | undefined } = {},
  ): readonly PaneVisualEffectEvent[] {
    const cutoff = this.replayMaxAgeMs > 0 ? this.now() - this.replayMaxAgeMs : 0
    let startIndex = 0
    if (options.sinceId) {
      const idx = this.buffer.findIndex(item => item.id === options.sinceId)
      if (idx >= 0) {
        startIndex = idx + 1
      }
    }
    const matching = this.buffer
      .slice(startIndex)
      .filter(item => item.ts >= cutoff && matchesPaneVisualEffectFilter(item, filter))
    const limit = options.limit !== undefined ? Math.max(0, options.limit) : matching.length
    return limit < matching.length ? matching.slice(matching.length - limit) : matching
  }

  clear(): void {
    this.buffer.length = 0
  }
}

type GlobalWithPaneEffectsHub = typeof globalThis & {
  [GLOBAL_PANE_EFFECTS_HUB_SYMBOL]?: PaneEffectsHub
}

/**
 * Resolve the shared process-wide `PaneEffectsHub` singleton.
 * Stored behind a well-known `Symbol.for(...)` key so dynamically loaded standalone plugins
 * (`@cordisx/plugin-browser-cdp`, `@cordisx/plugin-mobile-adb`, etc.) emit into the exact same hub.
 */
export function getDefaultPaneEffectsHub(): PaneEffectsHub {
  const g = globalThis as GlobalWithPaneEffectsHub
  let hub = g[GLOBAL_PANE_EFFECTS_HUB_SYMBOL]
  if (!hub) {
    hub = new PaneEffectsHub()
    g[GLOBAL_PANE_EFFECTS_HUB_SYMBOL] = hub
  }
  return hub
}

export function setDefaultPaneEffectsHub(hub: PaneEffectsHub | undefined): void {
  const g = globalThis as GlobalWithPaneEffectsHub
  if (hub) {
    g[GLOBAL_PANE_EFFECTS_HUB_SYMBOL] = hub
  } else {
    delete g[GLOBAL_PANE_EFFECTS_HUB_SYMBOL]
  }
}

/**
 * Convenience publisher exported cleanly for Host adapters (`desktop-cua`) and standalone
 * pane plugins (`browser-cdp`, `mobile-adb`, etc.).
 */
export function emitPaneVisualEffect(input: PaneVisualEffectInput): PaneVisualEffectEvent {
  return getDefaultPaneEffectsHub().emit(input)
}
