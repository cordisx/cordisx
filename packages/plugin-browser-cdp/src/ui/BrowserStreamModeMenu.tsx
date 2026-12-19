import { memo, useSyncExternalStore } from 'react'
import {
  ActivityIcon,
  CheckIcon,
  FilmIcon,
  GaugeIcon,
  RadioSignalIcon,
  SharpDisplayIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  ZapIcon,
} from './browser-cdp-icons.js'
import {
  type BrowserActiveTransport,
  type BrowserStreamMetricsStore,
  type BrowserStreamMode,
  formatStreamAutoQualityBadge,
  formatStreamAutoReason,
  formatStreamFpsText,
  formatStreamMetricsPillText,
  formatStreamQualityStatusSummary,
  getStreamModeOptionLabel,
  getStreamQualityDetailLabel,
  getStreamQualityOptionLabel,
  getStreamQualityShortLabel,
  getTransportDisplayLabel,
  type ResolvedStreamQuality,
  type StreamQualityMode,
} from './stream-transport.js'

const STREAM_MODE_OPTIONS: readonly BrowserStreamMode[] = ['auto', 'webrtc', 'h264', 'binary']
const STREAM_QUALITY_OPTIONS: readonly StreamQualityMode[] = ['auto', 'smooth', 'balanced', 'sharp']

function StreamTransportIcon({
  transport,
  size = 14,
  className = 'cxb-stream-pill-icon',
}: {
  readonly transport: BrowserActiveTransport
  readonly size?: number | undefined
  readonly className?: string | undefined
}) {
  if (transport === 'webrtc') {
    return <RadioSignalIcon size={size} className={className} data-stream-transport-icon="webrtc" />
  }
  if (transport === 'h264') {
    return <FilmIcon size={size} className={className} data-stream-transport-icon="h264" />
  }
  return <ZapIcon size={size} className={className} data-stream-transport-icon={transport} />
}

function StreamModeOptionIcon({ mode }: { readonly mode: BrowserStreamMode }) {
  if (mode === 'webrtc') {
    return <RadioSignalIcon size={14} className="cxb-stream-menu-option-icon" data-stream-mode-icon="webrtc" />
  }
  if (mode === 'h264') {
    return <FilmIcon size={14} className="cxb-stream-menu-option-icon" data-stream-mode-icon="h264" />
  }
  if (mode === 'binary') {
    return <ZapIcon size={14} className="cxb-stream-menu-option-icon" data-stream-mode-icon="binary" />
  }
  return <SparklesIcon size={14} className="cxb-stream-menu-option-icon" data-stream-mode-icon="auto" />
}

function StreamQualityOptionIcon({ quality }: { readonly quality: StreamQualityMode }) {
  if (quality === 'smooth') {
    return <GaugeIcon size={14} className="cxb-stream-menu-option-icon" data-stream-quality-icon="smooth" />
  }
  if (quality === 'balanced') {
    return (
      <SlidersHorizontalIcon size={14} className="cxb-stream-menu-option-icon" data-stream-quality-icon="balanced" />
    )
  }
  if (quality === 'sharp') {
    return <SharpDisplayIcon size={14} className="cxb-stream-menu-option-icon" data-stream-quality-icon="sharp" />
  }
  return <ActivityIcon size={14} className="cxb-stream-menu-option-icon" data-stream-quality-icon="auto" />
}

/**
 * Isolated 1Hz transport icon + FPS + quality preset toolbar button.
 * Subscribes exclusively via `useSyncExternalStore` to the lightweight ref-based
 * `BrowserStreamMetricsStore`, so 1Hz ticks NEVER re-render `BrowserCdpPane`,
 * `BrowserCdpToolbar`, or the live `<canvas>`/`<video>` stage.
 */
export const BrowserStreamFpsPill = memo(function BrowserStreamFpsPill({
  metricsStore,
  qualityPreset = 'auto',
  zh,
  expanded = false,
  onClick,
}: {
  readonly metricsStore: BrowserStreamMetricsStore
  readonly qualityPreset?: StreamQualityMode | undefined
  readonly zh: boolean
  readonly expanded?: boolean | undefined
  readonly onClick?: (() => void) | undefined
}) {
  const snapshot = useSyncExternalStore(
    metricsStore.subscribe,
    metricsStore.getSnapshot,
    metricsStore.getSnapshot,
  )
  const effectiveMode: StreamQualityMode = qualityPreset ?? snapshot.qualityMode ?? 'auto'
  const effectiveQuality: ResolvedStreamQuality = effectiveMode === 'auto'
    ? (snapshot.resolvedQuality ?? snapshot.qualityPreset ?? 'balanced')
    : effectiveMode
  const fpsText = formatStreamFpsText(snapshot.fps)
  const qualityShort = getStreamQualityShortLabel(effectiveQuality, zh)
  const qualitySummary = formatStreamQualityStatusSummary(effectiveMode, effectiveQuality, snapshot.rttMs, zh)
  const transportLabel = getTransportDisplayLabel(snapshot.activeTransport, zh)
  const autoReasonLabel = formatStreamAutoReason(snapshot.autoReason, zh)
  const detailParts = [
    transportLabel,
    snapshot.fps > 0 ? `${snapshot.fps} fps` : undefined,
    qualitySummary,
    autoReasonLabel,
    snapshot.encoder ? `(${snapshot.encoder})` : undefined,
    !autoReasonLabel && snapshot.fallbackReason ? (zh ? '已自动回退' : 'Auto fallback') : undefined,
  ].filter(Boolean)
  const title = detailParts.join(' · ')
  const ariaLabel = zh ? `串流与画质：${title}` : `Stream & quality: ${title}`

  const content = (
    <>
      <StreamTransportIcon transport={snapshot.activeTransport} size={14} />
      <span className="cxb-stream-pill-fps" data-stream-pill-fps="true">{fpsText}</span>
      <span className="cxb-stream-pill-sep" aria-hidden="true">·</span>
      <span className="cxb-stream-pill-quality" data-stream-pill-quality={effectiveQuality}>
        {qualityShort}
      </span>
    </>
  )

  if (onClick) {
    return (
      <button
        type="button"
        className="cxb-stream-pill cxb-stream-pill--interactive"
        data-browser-stream-pill="true"
        data-active-transport={snapshot.activeTransport}
        data-auto-reason={snapshot.autoReason ?? ''}
        data-stream-quality={effectiveQuality}
        data-stream-quality-mode={effectiveMode}
        data-stream-rtt-ms={snapshot.rttMs !== undefined ? String(Math.round(snapshot.rttMs)) : ''}
        aria-haspopup="menu"
        aria-expanded={expanded}
        title={title}
        aria-label={ariaLabel}
        onClick={onClick}
      >
        {content}
      </button>
    )
  }

  return (
    <span
      className="cxb-stream-pill"
      data-browser-stream-pill="true"
      data-active-transport={snapshot.activeTransport}
      data-auto-reason={snapshot.autoReason ?? ''}
      data-stream-quality={effectiveQuality}
      data-stream-quality-mode={effectiveMode}
      data-stream-rtt-ms={snapshot.rttMs !== undefined ? String(Math.round(snapshot.rttMs)) : ''}
      title={title}
      aria-label={ariaLabel}
    >
      {content}
    </span>
  )
})

/**
 * Direct anchored dropdown panel for switching transport mode and quality preset
 * right beneath the toolbar stream button.
 */
export function BrowserStreamModeMenuPanel({
  zh,
  streamMode,
  streamQuality = 'auto',
  metricsStore,
  onSelectStreamMode,
  onSelectStreamQuality,
}: {
  readonly zh: boolean
  readonly streamMode: BrowserStreamMode
  readonly streamQuality?: StreamQualityMode | undefined
  readonly metricsStore?: BrowserStreamMetricsStore | undefined
  readonly onSelectStreamMode: (next: BrowserStreamMode) => void
  readonly onSelectStreamQuality?: ((next: StreamQualityMode) => void) | undefined
}) {
  const snapshot = useSyncExternalStore(
    metricsStore ? metricsStore.subscribe : () => () => {},
    metricsStore ? metricsStore.getSnapshot : () => ({ activeTransport: 'binary' as const, fps: 0 }),
    metricsStore ? metricsStore.getSnapshot : () => ({ activeTransport: 'binary' as const, fps: 0 }),
  )
  const autoReasonText = formatStreamAutoReason(snapshot.autoReason, zh)
  const resolvedQuality: ResolvedStreamQuality = streamQuality === 'auto'
    ? (snapshot.resolvedQuality ?? snapshot.qualityPreset ?? 'balanced')
    : streamQuality
  const qualityStatusText = formatStreamQualityStatusSummary(streamQuality, resolvedQuality, snapshot.rttMs, zh)
  const showQualityStatusHeader = streamQuality === 'auto' || snapshot.rttMs !== undefined

  return (
    <div
      className="cxb-browser-menu cxb-stream-menu"
      role="menu"
      data-browser-stream-popover="true"
      data-browser-stream-menu="true"
    >
      {metricsStore
        ? (
          <div className="cxb-stream-submenu-status" data-stream-submenu-status="true">
            <div className="cxb-stream-status-head">
              <StreamTransportIcon transport={snapshot.activeTransport} size={13} />
              <span>{formatStreamMetricsPillText(snapshot, zh)}</span>
            </div>
            {autoReasonText ? <div className="cxb-stream-submenu-reason">{autoReasonText}</div> : null}
            {showQualityStatusHeader
              ? (
                <div className="cxb-stream-submenu-reason" data-stream-quality-status="true">
                  {qualityStatusText}
                </div>
              )
              : null}
          </div>
        )
        : null}

      <div className="cxb-browser-menu-section-label">{zh ? '串流方案' : 'Transport'}</div>
      {STREAM_MODE_OPTIONS.map(option => {
        const selected = streamMode === option
        return (
          <button
            key={option}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            className="cxb-identity-menu-row"
            data-stream-mode-option={option}
            data-selected={selected ? 'true' : 'false'}
            onClick={() => onSelectStreamMode(option)}
          >
            <StreamModeOptionIcon mode={option} />
            <span className="cxb-browser-menu-label">{getStreamModeOptionLabel(option, zh)}</span>
            {option === 'auto' && selected && autoReasonText
              ? (
                <span className="cxb-stream-menu-badge">
                  {getTransportDisplayLabel(snapshot.activeTransport, zh)}
                </span>
              )
              : null}
            {selected ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
          </button>
        )
      })}

      {onSelectStreamQuality
        ? (
          <>
            <div className="cxb-browser-menu-divider" />
            <div className="cxb-browser-menu-section-label">{zh ? '画质档位' : 'Quality'}</div>
            {STREAM_QUALITY_OPTIONS.map(option => {
              const selected = streamQuality === option
              return (
                <button
                  key={option}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className="cxb-identity-menu-row"
                  data-stream-quality-option={option}
                  data-selected={selected ? 'true' : 'false'}
                  onClick={() => onSelectStreamQuality(option)}
                >
                  <StreamQualityOptionIcon quality={option} />
                  <span className="cxb-browser-menu-label">{getStreamQualityOptionLabel(option, zh)}</span>
                  {option === 'auto'
                    ? (selected
                      ? (
                        <span className="cxb-stream-menu-badge" data-stream-auto-quality-detail="true">
                          {formatStreamAutoQualityBadge(resolvedQuality, snapshot.rttMs, zh)}
                        </span>
                      )
                      : null)
                    : <span className="cxb-stream-menu-badge">{getStreamQualityDetailLabel(option)}</span>}
                  {selected ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
                </button>
              )
            })}
          </>
        )
        : null}
    </div>
  )
}
