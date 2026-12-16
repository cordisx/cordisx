import type { BrowserHistoryEntry } from '../types.js'

const HISTORY_STORAGE_KEY = 'cordisx:browser-cdp:history:v1'
const HISTORY_CHANGED_EVENT = 'cordisx:browser-cdp:history-changed'
const MAX_HISTORY_ENTRIES = 200
const DEDUP_WINDOW_MS = 2 * 60 * 1000

export const BROWSER_ZOOM_STEPS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200] as const

let memoryHistoryFallback: BrowserHistoryEntry[] = []

function getStorage(): Storage | undefined {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
  } catch {
    // Ignore storage access errors in restricted frames/tests
  }
  return undefined
}

function isValidHistoryEntry(raw: unknown): raw is BrowserHistoryEntry {
  if (!raw || typeof raw !== 'object') return false
  const rec = raw as Record<string, unknown>
  return typeof rec.id === 'string'
    && typeof rec.url === 'string'
    && typeof rec.title === 'string'
    && typeof rec.visitedAt === 'string'
}

function emitHistoryChanged(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(new CustomEvent(HISTORY_CHANGED_EVENT))
  } catch {
    // Ignore dispatch errors in non-DOM test envs
  }
}

function persistHistory(entries: readonly BrowserHistoryEntry[]): BrowserHistoryEntry[] {
  const bounded = entries.slice(0, MAX_HISTORY_ENTRIES)
  memoryHistoryFallback = [...bounded]
  const storage = getStorage()
  if (storage) {
    try {
      storage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(bounded))
    } catch {
      // Ignore quota exceeded
    }
  }
  emitHistoryChanged()
  return bounded
}

/** Load CordisX-internal browser history (newest first, max 200 entries). */
export function loadBrowserHistory(): BrowserHistoryEntry[] {
  const storage = getStorage()
  if (!storage) return [...memoryHistoryFallback]
  try {
    const raw = storage.getItem(HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidHistoryEntry).slice(0, MAX_HISTORY_ENTRIES)
  } catch {
    return []
  }
}

/**
 * Record a visited URL inside CordisX Browser tabs.
 * Skips `about:blank` / non-HTTP URLs; coalesces rapid updates to the same top URL.
 */
export function recordBrowserHistory(input: {
  readonly url: string
  readonly title?: string | undefined
  readonly faviconDataUrl?: string | undefined
  readonly deviceLabel?: string | undefined
  readonly accountLabel?: string | undefined
  readonly visitedAt?: string | undefined
}): BrowserHistoryEntry[] {
  const trimmedUrl = input.url.trim()
  if (!/^https?:\/\//iu.test(trimmedUrl)) {
    return loadBrowserHistory()
  }

  let fallbackTitle = trimmedUrl
  try {
    fallbackTitle = new URL(trimmedUrl).host || trimmedUrl
  } catch {
    // Keep trimmedUrl
  }

  const title = (input.title?.trim() || fallbackTitle).slice(0, 160)
  const visitedAt = input.visitedAt ?? new Date().toISOString()
  const nowMs = Date.parse(visitedAt) || Date.now()
  const current = loadBrowserHistory()
  const latest = current[0]

  if (
    latest
    && latest.url === trimmedUrl
    && Math.abs(nowMs - (Date.parse(latest.visitedAt) || 0)) <= DEDUP_WINDOW_MS
  ) {
    const updated: BrowserHistoryEntry = {
      ...latest,
      title: title || latest.title,
      faviconDataUrl: input.faviconDataUrl ?? latest.faviconDataUrl,
      deviceLabel: input.deviceLabel ?? latest.deviceLabel,
      accountLabel: input.accountLabel ?? latest.accountLabel,
      visitedAt,
    }
    return persistHistory([updated, ...current.slice(1)])
  }

  const entry: BrowserHistoryEntry = {
    id: `bh-${nowMs}-${Math.random().toString(36).slice(2, 8)}`,
    url: trimmedUrl,
    title,
    ...(input.faviconDataUrl ? { faviconDataUrl: input.faviconDataUrl } : {}),
    ...(input.deviceLabel ? { deviceLabel: input.deviceLabel } : {}),
    ...(input.accountLabel ? { accountLabel: input.accountLabel } : {}),
    visitedAt,
  }
  return persistHistory([entry, ...current])
}

export function removeBrowserHistoryEntry(id: string): BrowserHistoryEntry[] {
  return persistHistory(loadBrowserHistory().filter(entry => entry.id !== id))
}

export function clearBrowserHistory(): BrowserHistoryEntry[] {
  return persistHistory([])
}

export function subscribeBrowserHistory(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onCustom = () => listener()
  const onStorage = (event: StorageEvent) => {
    if (event.key === HISTORY_STORAGE_KEY || event.key === null) listener()
  }
  window.addEventListener(HISTORY_CHANGED_EVENT, onCustom)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(HISTORY_CHANGED_EVENT, onCustom)
    window.removeEventListener('storage', onStorage)
  }
}

export function formatHistoryRelativeTime(visitedAt: string, zh: boolean, nowMs = Date.now()): string {
  const ts = Date.parse(visitedAt)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000))
  if (diffSec < 60) return zh ? '刚刚' : 'Just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return zh ? `${diffHour} 小时前` : `${diffHour}h ago`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay === 1) return zh ? '昨天' : 'Yesterday'
  if (diffDay < 7) return zh ? `${diffDay} 天前` : `${diffDay}d ago`
  const date = new Date(ts)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

export function clampBrowserZoom(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return 100
  const min = BROWSER_ZOOM_STEPS[0]
  const max = BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1]!
  return Math.max(min, Math.min(max, Math.round(n)))
}

export function stepBrowserZoom(current: number, direction: 'in' | 'out'): number {
  const clamped = clampBrowserZoom(current)
  if (direction === 'in') {
    for (const step of BROWSER_ZOOM_STEPS) {
      if (step > clamped) return step
    }
    return BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1]!
  }
  for (let i = BROWSER_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = BROWSER_ZOOM_STEPS[i]!
    if (step < clamped) return step
  }
  return BROWSER_ZOOM_STEPS[0]
}
