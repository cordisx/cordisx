import { type KeyboardEvent, memo, useSyncExternalStore } from 'react'
import {
  ActivityIcon,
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
  type BrowserStreamFpsTier,
  type BrowserStreamMetricsStore,
  type BrowserStreamMode,
  type BrowserStreamPillDensity,
  classifyStreamFpsTier,
  formatStreamAutoReason,
  formatStreamFallbackReason,
  formatStreamFpsValue,
  formatStreamMetricsPillText,
  formatStreamModeSectionHint,
  formatStreamQualitySectionHint,
  formatStreamQualityStatusSummary,
  getStreamFpsTierBarCount,
  getStreamModeSegmentLabel,
  getStreamModeTooltip,
  getStreamModeUnavailableTooltip,
  getStreamQualitySegmentLabel,
  getStreamQualityShortLabel,
  getStreamQualityTooltip,
  getTransportDisplayLabel,
  type ResolvedStreamQuality,
  type StreamQualityMode,
} from './stream-transport.js'

const STREAM_MODE_OPTIONS: readonly BrowserStreamMode[] = ['auto', 'webrtc', 'h264', 'binary']
const STREAM_QUALITY_OPTIONS: readonly StreamQualityMode[] = ['auto', 'smooth', 'balanced', 'sharp']
const EMPTY_STREAM_METRICS_SNAPSHOT = { activeTransport: 'binary' as const, fps: 0 }
const NOOP_SUBSCRIBE = () => () => {}
const GET_EMPTY_STREAM_METRICS_SNAPSHOT = () => EMPTY_STREAM_METRICS_SNAPSHOT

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

function StreamCompactQualityIcon({ quality }: { readonly quality: ResolvedStreamQuality }) {
  if (quality === 'smooth') {
    return (
      <GaugeIcon
        size={15}
        className="cxb-stream-compact-quality-icon"
        data-stream-compact-quality-icon="smooth"
      />
    )
  }
  if (quality === 'sharp') {
    return (
      <SharpDisplayIcon
        size={15}
        className="cxb-stream-compact-quality-icon"
        data-stream-compact-quality-icon="sharp"
      />
    )
  }
  return (
    <SlidersHorizontalIcon
      size={15}
      className="cxb-stream-compact-quality-icon"
      data-stream-compact-quality-icon="balanced"
    />
  )
}

function StreamCompactQualityFpsGlyph({
  quality,
  fpsTier,
}: {
  readonly quality: ResolvedStreamQuality
  readonly fpsTier: BrowserStreamFpsTier
}) {
  const activeBars = getStreamFpsTierBarCount(fpsTier)
  return (
    <span className="cxb-stream-compact-glyph" data-stream-compact-glyph="true">
      <StreamCompactQualityIcon quality={quality} />
      <svg
        width={9}
        height={8}
        viewBox="0 0 9 8"
        className="cxb-stream-fps-bars"
        data-stream-fps-bars={fpsTier}
        data-active-bars={String(activeBars)}
        aria-hidden="true"
      >
        <rect
          x="1"
          y="4.5"
          width="1.8"
          height="2.5"
          rx="0.75"
          className={activeBars >= 1
            ? 'cxb-stream-fps-bar cxb-stream-fps-bar--on'
            : 'cxb-stream-fps-bar cxb-stream-fps-bar--off'}
          data-bar-active={activeBars >= 1 ? 'true' : 'false'}
        />
        <rect
          x="3.6"
          y="2.75"
          width="1.8"
          height="4.25"
          rx="0.75"
          className={activeBars >= 2
            ? 'cxb-stream-fps-bar cxb-stream-fps-bar--on'
            : 'cxb-stream-fps-bar cxb-stream-fps-bar--off'}
          data-bar-active={activeBars >= 2 ? 'true' : 'false'}
        />
        <rect
          x="6.2"
          y="1"
          width="1.8"
          height="6"
          rx="0.75"
          className={activeBars >= 3
            ? 'cxb-stream-fps-bar cxb-stream-fps-bar--on'
            : 'cxb-stream-fps-bar cxb-stream-fps-bar--off'}
          data-bar-active={activeBars >= 3 ? 'true' : 'false'}
        />
      </svg>
    </span>
  )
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
  density = 'full',
  zh,
  expanded = false,
  onClick,
}: {
  readonly metricsStore: BrowserStreamMetricsStore
  readonly qualityPreset?: StreamQualityMode | undefined
  readonly density?: BrowserStreamPillDensity | undefined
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
  const fpsValue = formatStreamFpsValue(snapshot.fps)
  const fpsTier = classifyStreamFpsTier(snapshot.fps)
  const qualityShort = getStreamQualityShortLabel(effectiveQuality, zh)
  const qualitySummary = formatStreamQualityStatusSummary(effectiveMode, effectiveQuality, snapshot.rttMs, zh)
  const transportLabel = getTransportDisplayLabel(snapshot.activeTransport, zh)
  const autoReasonLabel = formatStreamAutoReason(snapshot.autoReason, zh)
  const fallbackReasonLabel = formatStreamFallbackReason(snapshot.fallbackReason, zh)
  const detailParts = [
    transportLabel,
    snapshot.fps > 0 ? `${snapshot.fps} fps` : undefined,
    qualitySummary,
    autoReasonLabel,
    snapshot.encoder ? `(${snapshot.encoder})` : undefined,
    !autoReasonLabel ? fallbackReasonLabel : undefined,
  ].filter(Boolean)
  const title = detailParts.join(' · ')
  const ariaLabel = zh ? `串流与画质：${title}` : `Stream & quality: ${title}`

  const content = density === 'icon'
    ? <StreamCompactQualityFpsGlyph quality={effectiveQuality} fpsTier={fpsTier} />
    : (
      <>
        <StreamTransportIcon transport={snapshot.activeTransport} size={14} />
        <span className="cxb-stream-pill-fps" data-stream-pill-fps="true">
          <span className="cxb-stream-pill-fps-num" data-stream-pill-fps-num="true">{fpsValue}</span>
        </span>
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
        data-stream-density={density}
        data-quality-tier={effectiveQuality}
        data-fps-tier={fpsTier}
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
      data-stream-density={density}
      data-quality-tier={effectiveQuality}
      data-fps-tier={fpsTier}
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

function handleSegmentKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)'),
  )
  if (buttons.length === 0) return
  const currentIndex = buttons.findIndex(btn => btn === document.activeElement)
  if (currentIndex < 0) return
  let nextIndex = -1
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextIndex = (currentIndex + 1) % buttons.length
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    nextIndex = (currentIndex - 1 + buttons.length) % buttons.length
  } else if (event.key === 'Home') {
    nextIndex = 0
  } else if (event.key === 'End') {
    nextIndex = buttons.length - 1
  }
  if (nextIndex >= 0) {
    event.preventDefault()
    buttons[nextIndex]?.focus()
  }
}

/**
 * Direct anchored dropdown panel for switching transport mode and quality preset
 * right beneath the toolbar stream button using 2-row horizontal segmented controls.
 */
export function BrowserStreamModeMenuPanel({
  zh,
  streamMode,
  streamQuality = 'auto',
  metricsStore,
  webrtcAvailable,
  webrtcUnavailableReason,
  h264Available,
  onSelectStreamMode,
  onSelectStreamQuality,
}: {
  readonly zh: boolean
  readonly streamMode: BrowserStreamMode
  readonly streamQuality?: StreamQualityMode | undefined
  readonly metricsStore?: BrowserStreamMetricsStore | undefined
  readonly webrtcAvailable?: boolean | undefined
  readonly webrtcUnavailableReason?: string | undefined
  readonly h264Available?: boolean | undefined
  readonly onSelectStreamMode: (next: BrowserStreamMode) => void
  readonly onSelectStreamQuality?: ((next: StreamQualityMode) => void) | undefined
}) {
  const snapshot = useSyncExternalStore(
    metricsStore ? metricsStore.subscribe : NOOP_SUBSCRIBE,
    metricsStore ? metricsStore.getSnapshot : GET_EMPTY_STREAM_METRICS_SNAPSHOT,
    metricsStore ? metricsStore.getSnapshot : GET_EMPTY_STREAM_METRICS_SNAPSHOT,
  )
  const effectiveWebRtcAvailable = webrtcAvailable ?? snapshot.webrtcAvailable
  const effectiveWebRtcReason = webrtcUnavailableReason ?? snapshot.webrtcUnavailableReason
  const effectiveH264Available = h264Available ?? snapshot.h264Available
  const isWebRtcDisabled = effectiveWebRtcAvailable === false
  const isH264Disabled = effectiveH264Available === false
  const autoReasonText = formatStreamAutoReason(snapshot.autoReason, zh)
  const fallbackReasonText = formatStreamFallbackReason(snapshot.fallbackReason, zh)
  const resolvedQuality: ResolvedStreamQuality = streamQuality === 'auto'
    ? (snapshot.resolvedQuality ?? snapshot.qualityPreset ?? 'balanced')
    : streamQuality
  const qualityStatusText = formatStreamQualityStatusSummary(streamQuality, resolvedQuality, snapshot.rttMs, zh)
  const showQualityStatusHeader = streamQuality === 'auto' || snapshot.rttMs !== undefined
  const effectiveHintMode: BrowserStreamMode = (streamMode === 'webrtc' && isWebRtcDisabled)
      || (streamMode === 'h264' && isH264Disabled)
    ? 'auto'
    : streamMode
  const modeSectionHint = formatStreamModeSectionHint(effectiveHintMode, snapshot.activeTransport, zh)
  const qualitySectionHint = formatStreamQualitySectionHint(streamQuality, resolvedQuality, snapshot.rttMs, zh)

  return (
    <div
      className="cxb-browser-menu cxb-stream-menu"
      role="group"
      aria-label={zh ? '串流与画质' : 'Stream & quality'}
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
            {!autoReasonText && fallbackReasonText
              ? (
                <div className="cxb-stream-submenu-reason" data-stream-fallback-status="true">
                  {fallbackReasonText}
                </div>
              )
              : null}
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

      <div className="cxb-stream-section" data-stream-section="mode">
        <div className="cxb-stream-section-head">
          <span className="cxb-stream-section-title">{zh ? '串流方案' : 'Transport'}</span>
          <span
            className="cxb-stream-section-hint"
            data-stream-mode-hint="true"
            title={modeSectionHint}
          >
            {modeSectionHint}
          </span>
        </div>
        <div
          className="cxb-stream-segment-track"
          role="radiogroup"
          aria-label={zh ? '串流方案' : 'Transport'}
          data-stream-segment-group="mode"
          onKeyDown={handleSegmentKeyDown}
        >
          {STREAM_MODE_OPTIONS.map(option => {
            const selected = streamMode === option
            const isDisabled = (option === 'webrtc' && isWebRtcDisabled) || (option === 'h264' && isH264Disabled)
            const tooltip = isDisabled
              ? getStreamModeUnavailableTooltip(option, option === 'webrtc' ? effectiveWebRtcReason : undefined, zh)
              : getStreamModeTooltip(option, zh)
            return (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-disabled={isDisabled ? 'true' : undefined}
                disabled={isDisabled}
                className="cxb-stream-segment-btn"
                title={tooltip}
                aria-label={tooltip}
                data-active={selected ? 'true' : 'false'}
                data-selected={selected ? 'true' : 'false'}
                data-disabled={isDisabled ? 'true' : 'false'}
                data-action={`stream-mode-${option}`}
                data-stream-mode-option={option}
                onClick={() => {
                  if (!isDisabled) onSelectStreamMode(option)
                }}
              >
                <StreamModeOptionIcon mode={option} />
                <span className="cxb-browser-menu-label cxb-stream-segment-label">
                  {getStreamModeSegmentLabel(option, zh)}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {onSelectStreamQuality
        ? (
          <>
            <div className="cxb-browser-menu-divider" />
            <div className="cxb-stream-section" data-stream-section="quality">
              <div className="cxb-stream-section-head">
                <span className="cxb-stream-section-title">{zh ? '画质档位' : 'Quality'}</span>
                <span
                  className="cxb-stream-section-hint"
                  data-stream-quality-hint="true"
                  data-stream-auto-quality-detail={streamQuality === 'auto' ? 'true' : undefined}
                  title={qualitySectionHint}
                >
                  {qualitySectionHint}
                </span>
              </div>
              <div
                className="cxb-stream-segment-track"
                role="radiogroup"
                aria-label={zh ? '画质档位' : 'Quality'}
                data-stream-segment-group="quality"
                onKeyDown={handleSegmentKeyDown}
              >
                {STREAM_QUALITY_OPTIONS.map(option => {
                  const selected = streamQuality === option
                  const tooltip = getStreamQualityTooltip(option, zh)
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className="cxb-stream-segment-btn"
                      title={tooltip}
                      aria-label={tooltip}
                      data-active={selected ? 'true' : 'false'}
                      data-selected={selected ? 'true' : 'false'}
                      data-action={`stream-quality-${option}`}
                      data-stream-quality-option={option}
                      onClick={() => onSelectStreamQuality(option)}
                    >
                      <StreamQualityOptionIcon quality={option} />
                      <span className="cxb-browser-menu-label cxb-stream-segment-label">
                        {getStreamQualitySegmentLabel(option, zh)}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          </>
        )
        : null}
    </div>
  )
}
