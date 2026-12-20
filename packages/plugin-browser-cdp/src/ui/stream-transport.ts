import {
  type BrowserStreamQualityPreset,
  DEFAULT_STREAM_QUALITY_MODE,
  parseStreamQualityMode,
  type ResolvedStreamQuality,
  type StreamQualityMode,
} from '../screencast-frame-codec.js'

export type { BrowserStreamQualityPreset, ResolvedStreamQuality, StreamQualityMode }

export type BrowserStreamMode = 'auto' | 'h264' | 'webrtc' | 'binary'
export type BrowserActiveTransport = 'binary' | 'h264' | 'webrtc' | 'json'
export type BrowserStreamFpsTier = 'idle' | 'low' | 'medium' | 'high'
export type BrowserStreamPillDensity = 'full' | 'icon'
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
): StreamQualityMode {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = store?.getItem(BROWSER_STREAM_QUALITY_STORAGE_KEY)
    const parsed = parseStreamQualityMode(raw)
    if (parsed) return parsed
  } catch { /* ignore storage access errors */ }
  return DEFAULT_STREAM_QUALITY_MODE
}

export function saveBrowserStreamQuality(
  quality: StreamQualityMode,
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
  readonly qualityMode?: StreamQualityMode | undefined
  readonly resolvedQuality?: ResolvedStreamQuality | undefined
  readonly qualityPreset?: ResolvedStreamQuality | undefined
  readonly rttMs?: number | undefined
  readonly autoReason?: BrowserStreamAutoReason | undefined
  readonly encoder?: string | undefined
  readonly fallbackReason?: string | undefined
  readonly webrtcAvailable?: boolean | undefined
  readonly webrtcUnavailableReason?: string | undefined
  readonly h264Available?: boolean | undefined
}

export interface BrowserStreamMetricsStore {
  recordFrame(count?: number): void
  setTransport(transport: BrowserActiveTransport, meta?: {
    readonly qualityMode?: StreamQualityMode | undefined
    readonly resolvedQuality?: ResolvedStreamQuality | undefined
    readonly qualityPreset?: ResolvedStreamQuality | undefined
    readonly rttMs?: number | undefined
    readonly autoReason?: BrowserStreamAutoReason | undefined
    readonly encoder?: string | undefined
    readonly fallbackReason?: string | undefined
    readonly webrtcAvailable?: boolean | undefined
    readonly webrtcUnavailableReason?: string | undefined
    readonly h264Available?: boolean | undefined
  }): void
  setStreamState(meta: {
    readonly activeTransport?: BrowserActiveTransport | undefined
    readonly qualityMode?: StreamQualityMode | undefined
    readonly resolvedQuality?: ResolvedStreamQuality | undefined
    readonly qualityPreset?: ResolvedStreamQuality | undefined
    readonly rttMs?: number | undefined
    readonly webrtcAvailable?: boolean | undefined
    readonly webrtcUnavailableReason?: string | undefined
    readonly h264Available?: boolean | undefined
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
      && snapshot.qualityMode === next.qualityMode
      && snapshot.resolvedQuality === next.resolvedQuality
      && snapshot.qualityPreset === next.qualityPreset
      && snapshot.rttMs === next.rttMs
      && snapshot.autoReason === next.autoReason
      && snapshot.encoder === next.encoder
      && snapshot.fallbackReason === next.fallbackReason
      && snapshot.webrtcAvailable === next.webrtcAvailable
      && snapshot.webrtcUnavailableReason === next.webrtcUnavailableReason
      && snapshot.h264Available === next.h264Available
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
      const nextResolved = meta?.resolvedQuality ?? meta?.qualityPreset ?? snapshot.resolvedQuality
        ?? snapshot.qualityPreset
      const nextWebRtcAvailable = meta?.webrtcAvailable !== undefined
        ? meta.webrtcAvailable
        : snapshot.webrtcAvailable
      const nextWebRtcReason = meta?.webrtcAvailable === true
        ? undefined
        : meta?.webrtcUnavailableReason !== undefined
        ? meta.webrtcUnavailableReason
        : snapshot.webrtcUnavailableReason
      updateSnapshot({
        activeTransport,
        fps: snapshot.fps,
        qualityMode: meta?.qualityMode ?? snapshot.qualityMode,
        resolvedQuality: nextResolved,
        qualityPreset: nextResolved,
        rttMs: meta?.rttMs !== undefined ? Math.round(meta.rttMs) : snapshot.rttMs,
        autoReason: meta?.autoReason,
        encoder: meta?.encoder,
        fallbackReason: meta?.fallbackReason,
        webrtcAvailable: nextWebRtcAvailable,
        webrtcUnavailableReason: nextWebRtcReason,
        h264Available: meta?.h264Available !== undefined ? meta.h264Available : snapshot.h264Available,
      })
    },
    setStreamState(meta) {
      const nextResolved = meta.resolvedQuality ?? meta.qualityPreset ?? snapshot.resolvedQuality
        ?? snapshot.qualityPreset
      const nextWebRtcAvailable = meta.webrtcAvailable !== undefined
        ? meta.webrtcAvailable
        : snapshot.webrtcAvailable
      const nextWebRtcReason = meta.webrtcAvailable === true
        ? undefined
        : meta.webrtcUnavailableReason !== undefined
        ? meta.webrtcUnavailableReason
        : snapshot.webrtcUnavailableReason
      updateSnapshot({
        ...snapshot,
        activeTransport: meta.activeTransport ?? snapshot.activeTransport,
        qualityMode: meta.qualityMode ?? snapshot.qualityMode,
        resolvedQuality: nextResolved,
        qualityPreset: nextResolved,
        rttMs: meta.rttMs !== undefined ? Math.round(meta.rttMs) : snapshot.rttMs,
        webrtcAvailable: nextWebRtcAvailable,
        webrtcUnavailableReason: nextWebRtcReason,
        h264Available: meta.h264Available !== undefined ? meta.h264Available : snapshot.h264Available,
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
        qualityMode: snapshot.qualityMode,
        resolvedQuality: snapshot.resolvedQuality,
        qualityPreset: snapshot.qualityPreset,
        webrtcAvailable: snapshot.webrtcAvailable,
        webrtcUnavailableReason: snapshot.webrtcUnavailableReason,
        h264Available: snapshot.h264Available,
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

export function formatStreamFpsValue(fps: number): string {
  return fps > 0 ? String(fps) : '--'
}

export function formatStreamFpsText(fps: number): string {
  return `${formatStreamFpsValue(fps)} fps`
}

export function classifyStreamFpsTier(fps: number): BrowserStreamFpsTier {
  if (!Number.isFinite(fps) || fps <= 0) return 'idle'
  if (fps >= 40) return 'high'
  if (fps >= 15) return 'medium'
  return 'low'
}

export function getStreamFpsTierBarCount(tier: BrowserStreamFpsTier): 0 | 1 | 2 | 3 {
  if (tier === 'high') return 3
  if (tier === 'medium') return 2
  if (tier === 'low') return 1
  return 0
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

export function getStreamModeSegmentLabel(mode: BrowserStreamMode, zh: boolean): string {
  if (mode === 'auto') return zh ? '自动' : 'Auto'
  if (mode === 'webrtc') return 'WebRTC'
  if (mode === 'h264') return 'H.264'
  return zh ? '逐帧' : 'Frames'
}

export function getStreamModeTooltip(mode: BrowserStreamMode, zh: boolean): string {
  if (mode === 'auto') return zh ? '自动选择最佳串流方案' : 'Auto-select best transport'
  return getStreamModeOptionLabel(mode, zh)
}

export function getStreamModeUnavailableTooltip(
  mode: BrowserStreamMode,
  reason: string | undefined,
  zh: boolean,
): string {
  if (mode === 'webrtc') {
    if (reason === 'extension-dir-missing') {
      return zh ? '仅托管浏览器可用（WebRTC 扩展未就绪）' : 'Managed Chrome only (WebRTC extension missing)'
    }
    return zh ? '仅托管浏览器可用' : 'Managed Chrome only'
  }
  if (mode === 'h264') {
    return zh ? '当前环境不支持 H.264 视频流' : 'H.264 video unavailable in this environment'
  }
  return getStreamModeTooltip(mode, zh)
}

export function formatStreamFallbackReason(reason: string | undefined, zh: boolean): string | undefined {
  if (!reason) return undefined
  if (reason === 'not-managed-chrome') {
    return zh ? 'WebRTC 仅托管浏览器可用，已切换极速逐帧流' : 'WebRTC requires Managed Chrome · using Fast frames'
  }
  if (reason === 'restricted-url') {
    return zh ? '当前页面不支持 WebRTC，已切换极速逐帧流' : 'Page unsupported by WebRTC · using Fast frames'
  }
  if (reason === 'webrtc-negotiation-timeout' || reason === 'client-webrtc-timeout') {
    return zh ? 'WebRTC 连接超时，已自动回退极速逐帧流' : 'WebRTC timed out · fell back to Fast frames'
  }
  if (reason === 'h264-stall-timeout' || reason === 'h264-decode-stall' || reason.includes('stalled')) {
    return zh ? 'H.264 画面超时，已自动回退极速逐帧流' : 'H.264 timed out · fell back to Fast frames'
  }
  if (reason === 'webcodecs-error' || reason === 'h264-unavailable') {
    return zh ? 'H.264 不可用，已自动回退极速逐帧流' : 'H.264 unavailable · fell back to Fast frames'
  }
  return zh ? '已自动回退极速逐帧流' : 'Fell back to Fast frames'
}

export function formatStreamModeSectionHint(
  streamMode: BrowserStreamMode,
  activeTransport: BrowserActiveTransport,
  zh: boolean,
): string {
  if (streamMode === 'auto') {
    return formatTransportShortLabel(activeTransport, zh)
  }
  return getStreamModeOptionLabel(streamMode, zh)
}

export function getStreamQualityShortLabel(quality: ResolvedStreamQuality, zh: boolean): string {
  if (quality === 'smooth') return zh ? '极速' : 'Fast'
  if (quality === 'sharp') return zh ? '高清' : 'Sharp'
  return zh ? '均衡' : 'Balanced'
}

export function getStreamQualityOptionLabel(quality: StreamQualityMode, zh: boolean): string {
  if (quality === 'auto') return zh ? '自动' : 'Auto'
  if (quality === 'smooth') return zh ? '极速流畅' : 'Smooth'
  if (quality === 'sharp') return zh ? '高清' : 'Sharp'
  return zh ? '均衡' : 'Balanced'
}

export function getStreamQualitySegmentLabel(quality: StreamQualityMode, zh: boolean): string {
  if (quality === 'auto') return zh ? '自动' : 'Auto'
  if (quality === 'smooth') return zh ? '流畅' : 'Smooth'
  if (quality === 'sharp') return zh ? '高清' : 'Sharp'
  return zh ? '均衡' : 'Balanced'
}

export function getStreamQualityDetailLabel(quality: ResolvedStreamQuality): string {
  if (quality === 'smooth') return '1x · 2M'
  if (quality === 'sharp') return '2x · 8M'
  return '1.5x · 4M'
}

export function getStreamQualityTooltip(quality: StreamQualityMode, zh: boolean): string {
  if (quality === 'auto') {
    return zh ? '自动画质（根据网络延迟动态调节）' : 'Auto quality (adapts to network latency)'
  }
  return `${getStreamQualityOptionLabel(quality, zh)} · ${getStreamQualityDetailLabel(quality)}`
}

export function formatStreamQualitySectionHint(
  qualityMode: StreamQualityMode,
  resolvedQuality: ResolvedStreamQuality,
  rttMs: number | undefined,
  zh: boolean,
): string {
  if (qualityMode === 'auto') {
    if (rttMs !== undefined && Number.isFinite(rttMs)) {
      const tier = getStreamQualityShortLabel(resolvedQuality, zh)
      const detail = getStreamQualityDetailLabel(resolvedQuality)
      return `${tier} · ${detail} · ${Math.round(rttMs)}ms`
    }
    return zh ? '探测中…' : 'Probing…'
  }
  return getStreamQualityDetailLabel(qualityMode)
}

export function formatStreamAutoQualityBadge(
  resolvedQuality: ResolvedStreamQuality | undefined,
  rttMs: number | undefined,
  zh: boolean,
): string {
  if (rttMs !== undefined && Number.isFinite(rttMs)) {
    const tier = getStreamQualityShortLabel(resolvedQuality ?? 'balanced', zh)
    return `${tier} · ${Math.round(rttMs)}ms`
  }
  return zh ? '探测中…' : 'Probing…'
}

export function formatStreamQualityStatusSummary(
  qualityMode: StreamQualityMode,
  resolvedQuality: ResolvedStreamQuality,
  rttMs: number | undefined,
  zh: boolean,
): string {
  const tier = getStreamQualityShortLabel(resolvedQuality, zh)
  const hasRtt = rttMs !== undefined && Number.isFinite(rttMs)
  if (qualityMode === 'auto') {
    if (hasRtt) {
      return zh
        ? `自动画质 · 当前${tier} · ${Math.round(rttMs)}ms`
        : `Auto quality · ${tier} · ${Math.round(rttMs)}ms`
    }
    return zh ? `自动画质 · 探测中…` : `Auto quality · Probing…`
  }
  return hasRtt ? `${tier} · ${Math.round(rttMs)}ms` : tier
}
