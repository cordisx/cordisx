import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { type OverlayViewportRect, PaneActionOverlay, type PaneVisualEffectEvent } from 'cordisx/pane-effects/ui'
import type {
  BrowserFocusedInputRect,
  BrowserInspectResult,
  BrowserViewportMode,
  PublicBrowserSessionSummary,
  PublicOpenBrowserWindow,
  ViewportBox,
} from '../types.js'
import {
  computeHighlightTagPlacement,
  type DomHighlightRect,
  estimateHighlightTagWidth,
} from './browser-cdp-pane-utils.js'
import {
  BrowserAddressBanner,
  type BrowserAddressBannerState,
  BrowserStreamStatusOverlay,
} from './BrowserAddressBanner.js'
import { BrowserCdpNewTabView } from './BrowserCdpInteractBar.js'
import { BrowserCommentPopover } from './BrowserCommentPopover.js'
import {
  BrowserInlineImeProxy,
  type BrowserInlineImeProxyHandle,
  type BrowserKeyboardInputPayload,
} from './BrowserInlineImeProxy.js'
import type { BrowserStreamConnectionState } from './use-browser-pane-controls.js'

export interface BrowserPendingCommentTarget {
  readonly inspected?: BrowserInspectResult | undefined
  readonly box: ViewportBox
  readonly anchor: { readonly left: number; readonly top: number }
}

export interface BrowserCdpStageProps {
  readonly zh: boolean
  readonly locale: string
  readonly theme?: 'light' | 'dark' | undefined
  readonly mode: 'review' | 'interact'
  readonly viewportMode: BrowserViewportMode
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly addressBanner?: BrowserAddressBannerState | undefined
  readonly stageRef: RefObject<HTMLDivElement | null>
  readonly canvasRef: RefObject<HTMLCanvasElement | null>
  readonly videoRef: RefObject<HTMLVideoElement | null>
  readonly webrtcActive: boolean
  readonly hasPaintedFrame: boolean
  readonly disableWebSocket: boolean
  readonly streamState: BrowserStreamConnectionState
  readonly streamError?: string | undefined
  readonly showEffects: boolean
  readonly visualEffects: readonly PaneVisualEffectEvent[]
  readonly viewportRect: OverlayViewportRect
  readonly stageSize: { readonly width: number; readonly height: number }
  readonly frameDimensions: { readonly width: number; readonly height: number }
  readonly focusRect?: BrowserFocusedInputRect | undefined
  readonly imeProxyRef?: RefObject<BrowserInlineImeProxyHandle | null> | undefined
  readonly onInsertText?: ((text: string) => void) | undefined
  readonly onKeyAction?: ((input: BrowserKeyboardInputPayload) => void) | undefined
  readonly onReload?: ((options?: { readonly ignoreCache?: boolean | undefined }) => void) | undefined
  readonly persistentVisualEffects: boolean
  readonly highlightStyle?: CSSProperties | undefined
  readonly highlightRect?: DomHighlightRect | undefined
  readonly hoverInspect?: BrowserInspectResult | undefined
  readonly dragBoxStyle?: CSSProperties | undefined
  readonly pendingComment?: BrowserPendingCommentTarget | undefined
  readonly submittingComment: boolean
  readonly openWindows: readonly PublicOpenBrowserWindow[]
  readonly connecting: boolean
  readonly onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void
  readonly onPointerLeave: () => void
  readonly onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  readonly onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void
  readonly onPointerCancel: () => void
  readonly onUseManagedFallback: () => void
  readonly onRetryAddressOpen: () => void
  readonly onOpenManageAccounts: () => void
  readonly onDismissAddressBanner: () => void
  readonly onRetryStream: () => void
  readonly onSubmitComment: (commentText: string, submitMode: 'draft' | 'send') => Promise<void>
  readonly onCancelComment: () => void
  readonly onAttachWindow: (win: PublicOpenBrowserWindow) => void
  readonly onLoadThumbnail?:
    | ((sessionId: string, targetId?: string) => Promise<{ readonly thumbnailDataUrl?: string | undefined }>)
    | undefined
  readonly onLoadFavicon?:
    | ((
      sessionId: string,
      targetId?: string,
    ) => Promise<{ readonly faviconDataUrl?: string | undefined; readonly sourceUrl?: string | undefined }>)
    | undefined
}

function parseCssPx(value: string | number | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value !== 'string') return 0
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export function BrowserCdpStage({
  zh,
  locale,
  theme,
  mode,
  viewportMode,
  session,
  addressBanner,
  stageRef,
  canvasRef,
  videoRef,
  webrtcActive,
  hasPaintedFrame,
  disableWebSocket,
  streamState,
  streamError,
  showEffects,
  visualEffects,
  viewportRect,
  stageSize,
  frameDimensions,
  focusRect,
  imeProxyRef,
  onInsertText,
  onKeyAction,
  onReload,
  persistentVisualEffects,
  highlightStyle,
  highlightRect,
  hoverInspect,
  dragBoxStyle,
  pendingComment,
  submittingComment,
  openWindows,
  connecting,
  onPointerMove,
  onPointerLeave,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onUseManagedFallback,
  onRetryAddressOpen,
  onOpenManageAccounts,
  onDismissAddressBanner,
  onRetryStream,
  onSubmitComment,
  onCancelComment,
  onAttachWindow,
  onLoadThumbnail,
  onLoadFavicon,
}: BrowserCdpStageProps) {
  const highlightTagRef = useRef<HTMLSpanElement>(null)
  const [measuredTagSize, setMeasuredTagSize] = useState<{ readonly width: number; readonly height: number } | null>(
    null,
  )
  const highlightSelector = hoverInspect?.selector ?? ''
  const highlightSize = hoverInspect ? `${hoverInspect.box.width}×${hoverInspect.box.height}` : ''
  const highlightLabel = hoverInspect ? `${highlightSelector} · ${highlightSize}` : ''
  const resolvedHighlightRect: DomHighlightRect | undefined = highlightRect
    ?? (highlightStyle
      ? {
        left: parseCssPx(highlightStyle.left),
        top: parseCssPx(highlightStyle.top),
        width: parseCssPx(highlightStyle.width),
        height: parseCssPx(highlightStyle.height),
        stageWidth: stageRef.current?.clientWidth || frameDimensions.width,
        stageHeight: stageRef.current?.clientHeight || frameDimensions.height,
      }
      : undefined)

  useLayoutEffect(() => {
    const el = highlightTagRef.current
    if (!el || !highlightLabel) {
      setMeasuredTagSize(null)
      return
    }
    const width = Math.ceil(el.offsetWidth)
    const height = Math.ceil(el.offsetHeight)
    if (width > 0 && height > 0) {
      setMeasuredTagSize(prev => (prev && prev.width === width && prev.height === height ? prev : { width, height }))
    }
  }, [highlightLabel, resolvedHighlightRect?.stageWidth])

  const tagPlacement = resolvedHighlightRect && hoverInspect
    ? computeHighlightTagPlacement({
      boxLeft: resolvedHighlightRect.left,
      boxTop: resolvedHighlightRect.top,
      boxWidth: resolvedHighlightRect.width,
      boxHeight: resolvedHighlightRect.height,
      stageWidth: resolvedHighlightRect.stageWidth,
      stageHeight: resolvedHighlightRect.stageHeight,
      tagWidth: measuredTagSize?.width ?? estimateHighlightTagWidth(highlightLabel, 320),
      tagHeight: measuredTagSize?.height ?? 22,
    })
    : undefined

  return (
    <div
      ref={stageRef}
      className="cxb-stage"
      data-mode={mode}
      data-viewport-mode={viewportMode}
      data-browser-viewport="true"
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      {session
        ? (
          <>
            {addressBanner
              ? (
                <BrowserAddressBanner
                  zh={zh}
                  banner={addressBanner}
                  layout="overlay"
                  onUseManagedFallback={onUseManagedFallback}
                  onRetry={onRetryAddressOpen}
                  onOpenManage={onOpenManageAccounts}
                  onDismiss={onDismissAddressBanner}
                />
              )
              : null}
            <canvas
              ref={canvasRef}
              className="cxb-canvas"
              hidden={webrtcActive}
              aria-label={zh ? '浏览器实时画面' : 'Live browser viewport'}
            />
            <video
              ref={videoRef}
              className="cxb-video"
              autoPlay
              playsInline
              muted
              hidden={!webrtcActive}
              data-webrtc-video="true"
              aria-label={zh ? '浏览器实时视频流' : 'Live browser WebRTC stream'}
            />
            {onInsertText && onKeyAction
              ? (
                <BrowserInlineImeProxy
                  zh={zh}
                  enabled={mode === 'interact'}
                  stageWidth={stageSize.width}
                  stageHeight={stageSize.height}
                  frameDimensions={frameDimensions}
                  focusRect={focusRect}
                  onInsertText={onInsertText}
                  onKeyAction={onKeyAction}
                  onReload={onReload}
                  proxyRef={imeProxyRef}
                />
              )
              : null}
            {!hasPaintedFrame && !disableWebSocket
                && (streamState === 'connecting' || streamState === 'reconnecting' || streamState === 'error')
              ? (
                <BrowserStreamStatusOverlay
                  zh={zh}
                  streamState={streamState}
                  streamError={streamError}
                  onRetry={onRetryStream}
                />
              )
              : null}
            <PaneActionOverlay
              enabled={showEffects}
              effects={visualEffects}
              viewportRect={viewportRect}
              contentWidth={frameDimensions.width}
              contentHeight={frameDimensions.height}
              locale={locale}
              theme={theme}
              persistent={persistentVisualEffects}
            />
            {highlightStyle && hoverInspect
              ? (
                <>
                  <div className="cxb-highlight-box" data-dom-highlight="true" style={highlightStyle} />
                  {tagPlacement
                    ? (
                      <span
                        ref={highlightTagRef}
                        className="cxb-highlight-tag"
                        data-dom-highlight-tag="true"
                        data-placement={tagPlacement.placement}
                        style={{
                          left: `${tagPlacement.left}px`,
                          top: `${tagPlacement.top}px`,
                          maxWidth: `min(${tagPlacement.maxWidth}px, 85%)`,
                        }}
                      >
                        <span className="cxb-highlight-tag-label">{highlightSelector}</span>
                        <span className="cxb-highlight-tag-size">{highlightSize}</span>
                      </span>
                    )
                    : null}
                </>
              )
              : null}
            {dragBoxStyle
              ? <div className="cxb-selection-box" data-drag-selection="true" style={dragBoxStyle} />
              : null}
            {pendingComment
              ? (
                <BrowserCommentPopover
                  locale={locale}
                  inspected={pendingComment.inspected}
                  regionBox={pendingComment.box}
                  anchor={pendingComment.anchor}
                  submitting={submittingComment}
                  onSubmit={onSubmitComment}
                  onCancel={onCancelComment}
                />
              )
              : null}
          </>
        )
        : addressBanner
        ? (
          <BrowserAddressBanner
            zh={zh}
            banner={addressBanner}
            layout="full-pane"
            onUseManagedFallback={onUseManagedFallback}
            onRetry={onRetryAddressOpen}
            onOpenManage={onOpenManageAccounts}
            onDismiss={onDismissAddressBanner}
          />
        )
        : (
          <BrowserCdpNewTabView
            zh={zh}
            openWindows={openWindows}
            connecting={connecting}
            onAttachWindow={onAttachWindow}
            onLoadThumbnail={onLoadThumbnail}
            onLoadFavicon={onLoadFavicon}
          />
        )}
    </div>
  )
}
