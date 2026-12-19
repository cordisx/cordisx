import type { PointerEvent, RefObject } from 'react'
import type {
  AdbBounds,
  AdbDeviceDescriptor,
  AdbDeviceSnapshot,
  AdbMeshNodeSummary,
  AdbUiNode,
  MobileAdbPaneMode,
  MobileVisualActionEffect,
} from '../types.js'
import { formatAndroidWidgetBadgeParts, mapDeviceBoxToStage, type PhoneViewportRect } from '../ui-xml-parser.js'
import { computeHighlightTagPlacement } from './mobile-adb-pane-utils.js'
import { MobileActionOverlay } from './MobileActionOverlay.js'
import { MobileAdbEmptyState } from './MobileAdbEmptyState.js'
import { MobileCommentPopover } from './MobileCommentPopover.js'

export interface MobileAdbStageProps {
  readonly zh: boolean
  readonly locale: string
  readonly mode: MobileAdbPaneMode
  readonly canObserve: boolean
  readonly canFullControl?: boolean | undefined
  readonly nodesLoaded: boolean
  readonly hasEnabledNode: boolean
  readonly selectedNode?: AdbMeshNodeSummary | undefined
  readonly devices?: readonly AdbDeviceDescriptor[] | undefined
  readonly selectedDevice?: AdbDeviceDescriptor | undefined
  readonly refreshing?: boolean | undefined
  readonly snapshot?: AdbDeviceSnapshot | undefined
  readonly stageRef: RefObject<HTMLDivElement | null>
  readonly canvasRef: RefObject<HTMLCanvasElement | null>
  readonly viewportRect: PhoneViewportRect
  readonly screenWidth: number
  readonly screenHeight: number
  readonly hoverUiNode?: AdbUiNode | undefined
  readonly dragBoxStyle?: {
    readonly left: string
    readonly top: string
    readonly width: string
    readonly height: string
  } | undefined
  readonly effects: readonly MobileVisualActionEffect[]
  readonly pendingComment?: {
    readonly uiNode?: AdbUiNode | undefined
    readonly box: AdbBounds
    readonly anchor: { readonly left: number; readonly top: number }
  } | undefined
  readonly submittingComment: boolean
  readonly settingsHref: string
  readonly onSelectDevice?: ((serial: string) => void) | undefined
  readonly onRefresh?: (() => void) | undefined
  readonly onToggleWireless?: (() => void) | undefined
  readonly onNavigateToNodesSettings?: ((path: string) => void) | undefined
  readonly onPointerMove: (event: PointerEvent<HTMLDivElement>) => void
  readonly onPointerDown: (event: PointerEvent<HTMLDivElement>) => void
  readonly onPointerUp: (event: PointerEvent<HTMLDivElement>) => void
  readonly onSubmitComment: (comment: string, mode: 'draft' | 'send') => Promise<void> | void
  readonly onCancelComment: () => void
}

/**
 * Centered phone-proportioned canvas stage with Android bezel framing,
 * `uiautomator` widget highlight box, drag-box selection, live tap/swipe visual overlay,
 * native Chinese-IME comment popover, and calm empty/disabled state.
 */
export function MobileAdbStage({
  zh,
  locale,
  mode,
  canObserve,
  canFullControl = false,
  nodesLoaded,
  hasEnabledNode,
  selectedNode,
  devices,
  selectedDevice,
  refreshing = false,
  snapshot,
  stageRef,
  canvasRef,
  viewportRect,
  screenWidth,
  screenHeight,
  hoverUiNode,
  dragBoxStyle,
  effects,
  pendingComment,
  submittingComment,
  settingsHref,
  onSelectDevice,
  onRefresh,
  onToggleWireless,
  onNavigateToNodesSettings,
  onPointerMove,
  onPointerDown,
  onPointerUp,
  onSubmitComment,
  onCancelComment,
}: MobileAdbStageProps) {
  const highlightGeometry = hoverUiNode && mode === 'review'
    ? (() => {
      const mapped = mapDeviceBoxToStage(hoverUiNode.bounds, viewportRect)
      const badge = formatAndroidWidgetBadgeParts(hoverUiNode)
      const label = `${badge.label} · ${badge.size}`
      const stageWidth = stageRef.current?.clientWidth
        || Math.round(viewportRect.offsetX * 2 + viewportRect.renderWidth)
      const stageHeight = stageRef.current?.clientHeight
        || Math.round(viewportRect.offsetY * 2 + viewportRect.renderHeight)
      const tag = computeHighlightTagPlacement({
        boxLeft: mapped.x,
        boxTop: mapped.y,
        boxWidth: mapped.width,
        boxHeight: mapped.height,
        stageWidth,
        stageHeight,
        label,
      })
      const clampedMaxWidth = stageWidth > 0 ? Math.min(tag.maxWidth, Math.floor(stageWidth * 0.85)) : tag.maxWidth
      return {
        label: badge.label,
        size: badge.size,
        boxStyle: {
          left: `${mapped.x}px`,
          top: `${mapped.y}px`,
          width: `${mapped.width}px`,
          height: `${mapped.height}px`,
        },
        tagPlacement: tag.placement,
        tagStyle: {
          left: `${Math.round((tag.left - mapped.x - 1.5) * 2) / 2}px`,
          top: `${Math.round((tag.top - mapped.y - 1.5) * 2) / 2}px`,
          maxWidth: `${clampedMaxWidth}px`,
        },
      }
    })()
    : undefined

  return (
    <div
      ref={stageRef}
      className="cxm-stage"
      data-mode={mode}
      data-mobile-adb-viewport="true"
      onPointerMove={onPointerMove}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
    >
      {canObserve && snapshot
        ? (
          <>
            <div
              className="cxm-phone-frame"
              style={{
                left: `${Math.round(viewportRect.offsetX) - 6}px`,
                top: `${Math.round(viewportRect.offsetY) - 6}px`,
                width: `${Math.round(viewportRect.renderWidth) + 12}px`,
                height: `${Math.round(viewportRect.renderHeight) + 12}px`,
              }}
            />
            <canvas
              ref={canvasRef}
              className="cxm-canvas"
              aria-label={zh ? '安卓手机实时画面' : 'Live Android device viewport'}
              style={{
                left: `${Math.round(viewportRect.offsetX)}px`,
                top: `${Math.round(viewportRect.offsetY)}px`,
                width: `${Math.round(viewportRect.renderWidth)}px`,
                height: `${Math.round(viewportRect.renderHeight)}px`,
              }}
            />
            {highlightGeometry && hoverUiNode
              ? (
                <div className="cxm-highlight-box" data-android-ui-highlight="true" style={highlightGeometry.boxStyle}>
                  <span
                    className="cxm-highlight-tag"
                    data-placement={highlightGeometry.tagPlacement}
                    style={highlightGeometry.tagStyle}
                  >
                    <span className="cxm-highlight-tag-label">{highlightGeometry.label}</span>
                    <span className="cxm-highlight-tag-size">{highlightGeometry.size}</span>
                  </span>
                </div>
              )
              : null}
            {dragBoxStyle
              ? <div className="cxm-selection-box" data-drag-selection="true" style={dragBoxStyle} />
              : null}
            <MobileActionOverlay
              effects={effects}
              viewportRect={viewportRect}
              screenWidth={screenWidth}
              screenHeight={screenHeight}
            />
            {pendingComment
              ? (
                <MobileCommentPopover
                  locale={locale}
                  uiNode={pendingComment.uiNode}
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
        : (
          <MobileAdbEmptyState
            zh={zh}
            nodesLoaded={nodesLoaded}
            hasEnabledNode={hasEnabledNode}
            canObserve={canObserve}
            canFullControl={canFullControl}
            selectedNode={selectedNode}
            devices={devices}
            selectedDevice={selectedDevice}
            refreshing={refreshing}
            settingsHref={settingsHref}
            onSelectDevice={onSelectDevice}
            onRefresh={onRefresh}
            onToggleWireless={onToggleWireless}
            onNavigateToNodesSettings={onNavigateToNodesSettings}
          />
        )}
    </div>
  )
}
