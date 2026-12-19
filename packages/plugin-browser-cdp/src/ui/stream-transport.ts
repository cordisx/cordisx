import { type BrowserStreamQualityPreset, parseStreamQualityPreset } from '../screencast-frame-codec.js'

export type { BrowserStreamQualityPreset }

export type BrowserStreamMode = 'auto' | 'h264' | 'webrtc' | 'binary'
export type BrowserActiveTransport = 'binary' | 'h264' | 'webrtc' | 'json'
export type BrowserStreamAutoReason =
  | 'managed-webrtc'
  | 'local-low-latency'
  | 'remote-bandwidth'
  | 'fallback-h264'
  | 'fallback-binary'

export const BROWSER_STREAM_MODE_STORAGE_KEY = 'cordisx:browser-cdp:stream-mode'
export const BROWSER_STREAM_QUALITY_STORAGE_KEY = 'cordisx:browser-cdp:stream-quality'

export function isBrowserStreamMode(value: unknown): value is BrowserStreamMode {
  return value === 'auto' || value === 'h264' || value === 'webrtc' || value === 'binary'
}

export function loadBrowserStreamMode(storage?: Pick<Storage, 'getItem'> | null): BrowserStreamMode {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = store?.getItem(BROWSER_STREAM_MODE_STORAGE_KEY)
    if (isBrowserStreamMode(raw)) return raw
  } catch { /* ignore storage access errors */ }
  return 'auto'
}

export function saveBrowserStreamMode(
  mode: BrowserStreamMode,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    store?.setItem(BROWSER_STREAM_MODE_STORAGE_KEY, mode)
  } catch { /* ignore storage access errors */ }
}

export function loadBrowserStreamQuality(
  storage?: Pick<Storage, 'getItem'> | null,
): BrowserStreamQualityPreset {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = store?.getItem(BROWSER_STREAM_QUALITY_STORAGE_KEY)
    const parsed = parseStreamQualityPreset(raw)
    if (parsed) return parsed
  } catch { /* ignore storage access errors */ }
  return 'balanced'
}

export function saveBrowserStreamQuality(
  quality: BrowserStreamQualityPreset,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    store?.setItem(BROWSER_STREAM_QUALITY_STORAGE_KEY, quality)
  } catch { /* ignore storage access errors */ }
}

export interface BrowserStreamMetricsSnapshot {
  readonly activeTransport: BrowserActiveTransport
  readonly fps: number
  readonly qualityPreset?: BrowserStreamQualityPreset | undefined
  readonly autoReason?: BrowserStreamAutoReason | undefined
  readonly encoder?: string | undefined
  readonly fallbackReason?: string | undefined
}

export interface BrowserStreamMetricsStore {
  recordFrame(count?: number): void
  setTransport(transport: BrowserActiveTransport, meta?: {
    readonly qualityPreset?: BrowserStreamQualityPreset | undefined
    readonly autoReason?: BrowserStreamAutoReason | undefined
    readonly encoder?: string | undefined
    readonly fallbackReason?: string | undefined
  }): void
  start(): void
  stop(): void
  reset(): void
  getSnapshot(): BrowserStreamMetricsSnapshot
  subscribe(listener: () => void): () => void
}

/**
 * Lightweight 1Hz stream metrics store (FPS + active transport + auto reason).
 * Counting frames increments a plain number with ZERO React state updates;
 * subscribers (only the compact FPS pill) are notified at most once per second
 * when the rounded FPS or transport metadata actually changes.
 */
export function createBrowserStreamMetricsStore(options: {
  readonly sampleIntervalMs?: number | undefined
  readonly now?: (() => number) | undefined
} = {}): BrowserStreamMetricsStore {
  const sampleIntervalMs = options.sampleIntervalMs ?? 1000
  const now = options.now ?? Date.now

  let frameCounter = 0
  let lastSampleAt = now()
  let timer: ReturnType<typeof setInterval> | undefined
  let snapshot: BrowserStreamMetricsSnapshot = {
    activeTransport: 'binary',
    fps: 0,
  }
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of listeners) {
      listener()
    }
  }

  const updateSnapshot = (next: BrowserStreamMetricsSnapshot) => {
    if (
      snapshot.activeTransport === next.activeTransport
      && snapshot.fps === next.fps
      && snapshot.qualityPreset === next.qualityPreset
      && snapshot.autoReason === next.autoReason
      && snapshot.encoder === next.encoder
      && snapshot.fallbackReason === next.fallbackReason
    ) {
      return
    }
    snapshot = next
    notify()
  }

  const sample = () => {
    const currentNow = now()
    const elapsedMs = Math.max(1, currentNow - lastSampleAt)
    const count = frameCounter
    frameCounter = 0
    lastSampleAt = currentNow
    const fps = count > 0 ? Math.round((count * 1000) / elapsedMs) : 0
    updateSnapshot({ ...snapshot, fps })
  }

  return {
    recordFrame(count = 1) {
      if (count > 0) frameCounter += count
    },
    setTransport(activeTransport, meta) {
      updateSnapshot({
        activeTransport,
        fps: snapshot.fps,
        qualityPreset: meta?.qualityPreset ?? snapshot.qualityPreset,
        autoReason: meta?.autoReason,
        encoder: meta?.encoder,
        fallbackReason: meta?.fallbackReason,
      })
    },
    start() {
      if (timer !== undefined) return
      lastSampleAt = now()
      frameCounter = 0
      timer = setInterval(sample, sampleIntervalMs)
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      frameCounter = 0
    },
    reset() {
      frameCounter = 0
      lastSampleAt = now()
      updateSnapshot({
        activeTransport: snapshot.activeTransport,
        fps: 0,
        qualityPreset: snapshot.qualityPreset,
      })
    },
    getSnapshot() {
      return snapshot
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function formatTransportShortLabel(transport: BrowserActiveTransport, zh = false): string {
  if (transport === 'webrtc') return 'WebRTC'
  if (transport === 'h264') return 'H.264'
  if (transport === 'json') return zh ? '兼容逐帧流' : 'Compat frames'
  return zh ? '极速逐帧流' : 'Fast frames'
}

export function getTransportDisplayLabel(transport: BrowserActiveTransport, zh: boolean): string {
  if (transport === 'webrtc') return zh ? 'WebRTC 实时流' : 'WebRTC Live'
  if (transport === 'h264') return zh ? 'H.264 视频流' : 'H.264 Video'
  if (transport === 'json') return zh ? '兼容逐帧流' : 'Compat Frames'
  return zh ? '极速逐帧流' : 'Fast Frames'
}

export function formatStreamFpsText(fps: number): string {
  return fps > 0 ? `${fps} fps` : '-- fps'
}

export function formatStreamMetricsPillText(snapshot: BrowserStreamMetricsSnapshot, zh = false): string {
  const label = formatTransportShortLabel(snapshot.activeTransport, zh)
  return snapshot.fps > 0 ? `${label} · ${snapshot.fps} fps` : label
}

export function formatStreamAutoReason(
  reason: BrowserStreamAutoReason | undefined,
  zh: boolean,
): string | undefined {
  if (reason === 'managed-webrtc') return zh ? '自动 · 托管浏览器 60fps' : 'Auto · Managed 60fps'
  if (reason === 'local-low-latency') return zh ? '自动 · 本机极速低延迟' : 'Auto · Local low-latency'
  if (reason === 'remote-bandwidth') return zh ? '自动 · 远程省带宽视频流' : 'Auto · Remote low-bandwidth'
  if (reason === 'fallback-h264') return zh ? '自动 · 已回退 H.264' : 'Auto · Fell back to H.264'
  if (reason === 'fallback-binary') return zh ? '自动 · 已回退极速逐帧流' : 'Auto · Fell back to Fast frames'
  return undefined
}

export function getStreamModeOptionLabel(mode: BrowserStreamMode, zh: boolean): string {
  if (mode === 'auto') return zh ? '自动' : 'Auto'
  if (mode === 'h264') return zh ? 'H.264 视频流' : 'H.264 Video'
  if (mode === 'webrtc') return 'WebRTC (60fps)'
  return zh ? '极速逐帧流' : 'Fast frames'
}

export function getStreamQualityShortLabel(quality: BrowserStreamQualityPreset, zh: boolean): string {
  if (quality === 'smooth') return zh ? '极速' : 'Fast'
  if (quality === 'sharp') return zh ? '高清' : 'Sharp'
  return zh ? '均衡' : 'Balanced'
}

export function getStreamQualityOptionLabel(quality: BrowserStreamQualityPreset, zh: boolean): string {
  if (quality === 'smooth') return zh ? '极速流畅' : 'Smooth'
  if (quality === 'sharp') return zh ? '高清' : 'Sharp'
  return zh ? '均衡' : 'Balanced'
}

export function getStreamQualityDetailLabel(quality: BrowserStreamQualityPreset): string {
  if (quality === 'smooth') return '1x · 2M'
  if (quality === 'sharp') return '2x · 8M'
  return '1.5x · 4M'
}
