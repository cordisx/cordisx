import { memo, useSyncExternalStore } from 'react'
import { CheckIcon, ChevronRightIcon, FilmIcon } from './browser-cdp-icons.js'
import {
  type BrowserStreamMetricsStore,
  type BrowserStreamMode,
  type BrowserStreamQualityPreset,
  formatStreamAutoReason,
  formatStreamMetricsPillText,
  formatTransportShortLabel,
  getStreamModeOptionLabel,
  getStreamQualityDetailLabel,
  getStreamQualityOptionLabel,
} from './stream-transport.js'

const STREAM_MODE_OPTIONS: readonly BrowserStreamMode[] = ['auto', 'webrtc', 'h264', 'binary']
const STREAM_QUALITY_OPTIONS: readonly BrowserStreamQualityPreset[] = ['smooth', 'balanced', 'sharp']

/**
 * Isolated 1Hz transport & FPS pill.
 * Subscribes exclusively via `useSyncExternalStore` to the lightweight ref-based
 * `BrowserStreamMetricsStore`, so 1Hz ticks NEVER re-render `BrowserCdpPane`,
 * `BrowserCdpToolbar`, or the live `<canvas>`/`<video>` stage.
 */
export const BrowserStreamFpsPill = memo(function BrowserStreamFpsPill({
  metricsStore,
  zh,
  expanded = false,
  onClick,
}: {
  readonly metricsStore: BrowserStreamMetricsStore
  readonly zh: boolean
  readonly expanded?: boolean | undefined
  readonly onClick?: (() => void) | undefined
}) {
  const snapshot = useSyncExternalStore(
    metricsStore.subscribe,
    metricsStore.getSnapshot,
    metricsStore.getSnapshot,
  )
  const label = formatStreamMetricsPillText(snapshot)
  const autoReasonLabel = formatStreamAutoReason(snapshot.autoReason, zh)
  const detailParts = [
    label,
    autoReasonLabel,
    snapshot.encoder ? `(${snapshot.encoder})` : undefined,
    !autoReasonLabel && snapshot.fallbackReason ? (zh ? '已自动回退' : 'Auto fallback') : undefined,
  ].filter(Boolean)
  const title = detailParts.join(' · ')
  const ariaLabel = zh ? `当前视频流：${title}` : `Active stream: ${title}`

  if (onClick) {
    return (
      <button
        type="button"
        className="cxb-stream-pill cxb-stream-pill--interactive"
        data-browser-stream-pill="true"
        data-active-transport={snapshot.activeTransport}
        data-auto-reason={snapshot.autoReason ?? ''}
        aria-haspopup="menu"
        aria-expanded={expanded}
        title={title}
        aria-label={ariaLabel}
        onClick={onClick}
      >
        <span className="cxb-stream-pill-dot" aria-hidden="true" />
        <span className="cxb-stream-pill-text">{label}</span>
      </button>
    )
  }

  return (
    <span
      className="cxb-stream-pill"
      data-browser-stream-pill="true"
      data-active-transport={snapshot.activeTransport}
      data-auto-reason={snapshot.autoReason ?? ''}
      title={title}
      aria-label={ariaLabel}
    >
      <span className="cxb-stream-pill-dot" aria-hidden="true" />
      <span className="cxb-stream-pill-text">{label}</span>
    </span>
  )
})

export function BrowserStreamModeTriggerRow({
  zh,
  streamMode,
  active,
  metricsStore,
  onMouseEnter,
  onClick,
}: {
  readonly zh: boolean
  readonly streamMode: BrowserStreamMode
  readonly active: boolean
  readonly metricsStore?: BrowserStreamMetricsStore | undefined
  readonly onMouseEnter: () => void
  readonly onClick: () => void
}) {
  const snapshot = useSyncExternalStore(
    metricsStore ? metricsStore.subscribe : () => () => {},
    metricsStore ? metricsStore.getSnapshot : () => ({ activeTransport: 'binary' as const, fps: 0 }),
    metricsStore ? metricsStore.getSnapshot : () => ({ activeTransport: 'binary' as const, fps: 0 }),
  )
  const badgeText = metricsStore
    ? formatTransportShortLabel(snapshot.activeTransport)
    : getStreamModeOptionLabel(streamMode, zh)

  return (
    <button
      type="button"
      role="menuitem"
      className="cxb-identity-menu-row"
      data-action="menu-stream-mode-trigger"
      data-active={active ? 'true' : 'false'}
      aria-haspopup="menu"
      aria-expanded={active}
      onMouseEnter={onMouseEnter}
      onClick={onClick}
    >
      <FilmIcon size={16} />
      <span className="cxb-browser-menu-label">{zh ? '串流与画质' : 'Stream & quality'}</span>
      <span className="cxb-stream-menu-badge">{badgeText}</span>
      <ChevronRightIcon size={14} className="cxb-menu-trailing-icon" />
    </button>
  )
}

export function BrowserStreamModeSubmenu({
  zh,
  streamMode,
  streamQuality = 'balanced',
  metricsStore,
  onSelectStreamMode,
  onSelectStreamQuality,
}: {
  readonly zh: boolean
  readonly streamMode: BrowserStreamMode
  readonly streamQuality?: BrowserStreamQualityPreset | undefined
  readonly metricsStore?: BrowserStreamMetricsStore | undefined
  readonly onSelectStreamMode: (next: BrowserStreamMode) => void
  readonly onSelectStreamQuality?: ((next: BrowserStreamQualityPreset) => void) | undefined
}) {
  const snapshot = useSyncExternalStore(
    metricsStore ? metricsStore.subscribe : () => () => {},
    metricsStore ? metricsStore.getSnapshot : () => ({ activeTransport: 'binary' as const, fps: 0 }),
    metricsStore ? metricsStore.getSnapshot : () => ({ activeTransport: 'binary' as const, fps: 0 }),
  )
  const autoReasonText = formatStreamAutoReason(snapshot.autoReason, zh)

  return (
    <div
      className="cxb-submenu-panel cxb-submenu-panel--left cxb-stream-submenu"
      role="menu"
      data-browser-stream-submenu="true"
    >
      {metricsStore
        ? (
          <div className="cxb-stream-submenu-status" data-stream-submenu-status="true">
            <div>{formatStreamMetricsPillText(snapshot)}</div>
            {autoReasonText ? <div className="cxb-stream-submenu-reason">{autoReasonText}</div> : null}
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
            <span className="cxb-browser-menu-label">{getStreamModeOptionLabel(option, zh)}</span>
            {selected ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
          </button>
        )
      })}

      {onSelectStreamQuality
        ? (
          <>
            <div className="cxb-browser-menu-divider" />
            <div className="cxb-browser-menu-section-label">{zh ? '画质档位' : 'Quality'}</div>
            {STREAM_QUALITY_OPTIONS.map(preset => {
              const selected = streamQuality === preset
              return (
                <button
                  key={preset}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className="cxb-identity-menu-row"
                  data-stream-quality-option={preset}
                  data-selected={selected ? 'true' : 'false'}
                  onClick={() => onSelectStreamQuality(preset)}
                >
                  <span className="cxb-browser-menu-label">{getStreamQualityOptionLabel(preset, zh)}</span>
                  <span className="cxb-stream-menu-badge">{getStreamQualityDetailLabel(preset)}</span>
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
