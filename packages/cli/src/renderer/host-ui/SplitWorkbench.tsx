import * as React from 'react'
import type {
  SplitWorkbenchBranchNode,
  SplitWorkbenchDirection,
  SplitWorkbenchDropZone,
  SplitWorkbenchLeafNode,
  SplitWorkbenchNode,
  SplitWorkbenchProps,
} from '../../split-workbench-types.js'
import {
  closeWorkbenchPane,
  computeDropZoneInRect,
  equalizeWorkbenchBranch,
  findLeafById,
  focusWorkbenchPane,
  listWorkbenchLeaves,
  moveOrSwapWorkbenchPane,
  resizeWorkbenchBranch,
  splitWorkbenchPane,
  toggleMaximizeWorkbenchPane,
} from './split-workbench-model.js'

const DEFAULT_MIN_PANE_WIDTH = 320
const DEFAULT_MIN_PANE_HEIGHT = 240
const DEFAULT_NARROW_BREAKPOINT = 720
const DEFAULT_MAX_PANES = 8
const DRAG_START_THRESHOLD_PX = 6

type ActiveInternalDrag = {
  readonly sourcePaneId: string
  readonly pointerId: number
  readonly targetPaneId: string | null
  readonly zone: SplitWorkbenchDropZone | null
}

type ActiveGutterDrag = {
  readonly branchId: string
  readonly index: number
  readonly direction: SplitWorkbenchDirection
}

function hitTestPaneDropTarget(
  root: HTMLElement | null,
  clientX: number,
  clientY: number,
): { readonly paneId: string; readonly zone: SplitWorkbenchDropZone } | null {
  if (!root) return null
  const panes = root.querySelectorAll<HTMLElement>('[data-workbench-pane-id]')
  for (const el of panes) {
    const paneId = el.dataset.workbenchPaneId
    if (!paneId) continue
    const rect = el.getBoundingClientRect()
    const zone = computeDropZoneInRect(rect, clientX, clientY)
    if (zone) return { paneId, zone }
  }
  return null
}

export function SplitWorkbench({
  layout,
  onLayoutChange,
  renderPane,
  createSplitItemKey,
  minPaneWidth = DEFAULT_MIN_PANE_WIDTH,
  minPaneHeight = DEFAULT_MIN_PANE_HEIGHT,
  narrowBreakpoint = DEFAULT_NARROW_BREAKPOINT,
  maxPanes = DEFAULT_MAX_PANES,
  externalDrag = null,
  onNarrowModeChange,
  labels,
  className,
}: SplitWorkbenchProps): React.ReactElement {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const layoutRef = React.useRef(layout)
  layoutRef.current = layout
  const onLayoutChangeRef = React.useRef(onLayoutChange)
  onLayoutChangeRef.current = onLayoutChange
  const [containerWidth, setContainerWidth] = React.useState(0)
  const [internalDrag, setInternalDrag] = React.useState<ActiveInternalDrag | null>(null)
  const [gutterDrag, setGutterDrag] = React.useState<ActiveGutterDrag | null>(null)
  const internalDragRef = React.useRef<ActiveInternalDrag | null>(null)
  internalDragRef.current = internalDrag
  const cleanupRef = React.useRef<(() => void) | null>(null)
  const prevNarrowRef = React.useRef<boolean | null>(null)

  React.useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const update = (width: number) => {
      if (Number.isFinite(width) && width > 0) setContainerWidth(Math.round(width))
    }
    update(el.getBoundingClientRect().width)
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(entries => {
      const next = entries[0]?.contentRect?.width
      if (typeof next === 'number') update(next)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const isNarrow = containerWidth > 0 && containerWidth < narrowBreakpoint
  React.useEffect(() => {
    if (prevNarrowRef.current === isNarrow) return
    prevNarrowRef.current = isNarrow
    onNarrowModeChange?.(isNarrow)
  }, [isNarrow, onNarrowModeChange])

  React.useEffect(() => () => {
    cleanupRef.current?.()
    cleanupRef.current = null
  }, [])

  const leaves = React.useMemo(() => listWorkbenchLeaves(layout.root), [layout.root])
  const paneCount = leaves.length
  const isMultiPane = paneCount > 1 && !isNarrow
  const effectiveMaximizedId = isMultiPane
      && layout.maximizedPaneId
      && findLeafById(layout.root, layout.maximizedPaneId)
    ? layout.maximizedPaneId
    : null
  const canSplit = !isNarrow && paneCount < maxPanes

  const externalTarget = React.useMemo(() => {
    if (!externalDrag || isNarrow) return null
    return hitTestPaneDropTarget(rootRef.current, externalDrag.clientX, externalDrag.clientY)
  }, [externalDrag, isNarrow])

  const startPaneDrag = React.useCallback((sourcePaneId: string, event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || isNarrow) return
    const targetEl = event.target as HTMLElement | null
    if (targetEl?.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"]')) return
    const startX = event.clientX
    const startY = event.clientY
    const pointerId = event.pointerId
    let dragging = false

    cleanupRef.current?.()

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_START_THRESHOLD_PX) return
        dragging = true
      }
      moveEvent.preventDefault()
      const hit = hitTestPaneDropTarget(rootRef.current, moveEvent.clientX, moveEvent.clientY)
      const next: ActiveInternalDrag = {
        sourcePaneId,
        pointerId,
        targetPaneId: hit && hit.paneId !== sourcePaneId ? hit.paneId : null,
        zone: hit && hit.paneId !== sourcePaneId ? hit.zone : null,
      }
      internalDragRef.current = next
      setInternalDrag(next)
    }

    const finish = (commit: boolean, upPointerId?: number) => {
      if (upPointerId !== undefined && upPointerId !== pointerId) return
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      cleanupRef.current = null
      const current = internalDragRef.current
      internalDragRef.current = null
      setInternalDrag(null)
      if (commit && current?.targetPaneId && current.zone) {
        onLayoutChangeRef.current(
          moveOrSwapWorkbenchPane(layoutRef.current, current.sourcePaneId, current.targetPaneId, current.zone),
        )
      }
    }

    const onUp = (upEvent: PointerEvent) => finish(true, upEvent.pointerId)
    const onCancel = (cancelEvent: PointerEvent) => finish(false, cancelEvent.pointerId)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    cleanupRef.current = () => finish(false)
  }, [isNarrow])

  const startGutterResize = React.useCallback((
    branch: SplitWorkbenchBranchNode,
    index: number,
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const gutterEl = event.currentTarget
    const branchEl = gutterEl.parentElement
    if (!branchEl) return
    const rect = branchEl.getBoundingClientRect()
    const branchSize = branch.direction === 'horizontal' ? rect.width : rect.height
    if (branchSize <= 0) return

    const startPos = branch.direction === 'horizontal' ? event.clientX : event.clientY
    const startW0 = branch.weights[index] ?? 0.5
    const startW1 = branch.weights[index + 1] ?? 0.5
    const minPx = branch.direction === 'horizontal' ? minPaneWidth : minPaneHeight
    const minRatio = Math.min(0.45, Math.max(0.08, minPx / branchSize))
    const pointerId = event.pointerId

    cleanupRef.current?.()
    setGutterDrag({ branchId: branch.id, index, direction: branch.direction })

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const curPos = branch.direction === 'horizontal' ? moveEvent.clientX : moveEvent.clientY
      const deltaWeight = (curPos - startPos) / branchSize
      onLayoutChangeRef.current(
        resizeWorkbenchBranch(
          layoutRef.current,
          branch.id,
          index,
          [startW0 + deltaWeight, startW1 - deltaWeight],
          minRatio,
        ),
      )
    }

    const finish = (endPointerId?: number) => {
      if (endPointerId !== undefined && endPointerId !== pointerId) return
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      cleanupRef.current = null
      setGutterDrag(null)
    }

    const onUp = (upEvent: PointerEvent) => finish(upEvent.pointerId)
    const onCancel = (cancelEvent: PointerEvent) => finish(cancelEvent.pointerId)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    cleanupRef.current = () => finish()
  }, [minPaneHeight, minPaneWidth])

  const renderLeaf = (leaf: SplitWorkbenchLeafNode, singleMode: boolean): React.ReactElement => {
    const isFocused = leaf.id === layout.focusedPaneId || singleMode
    const isMaximized = effectiveMaximizedId === leaf.id
    const dropZone = internalDrag?.targetPaneId === leaf.id
      ? internalDrag.zone
      : externalTarget?.paneId === leaf.id
      ? externalTarget.zone
      : null
    const dropLabel = dropZone === 'left'
      ? labels?.dropLeft
      : dropZone === 'right'
      ? labels?.dropRight
      : dropZone === 'top'
      ? labels?.dropTop
      : dropZone === 'bottom'
      ? labels?.dropBottom
      : dropZone === 'center'
      ? labels?.dropCenter
      : undefined

    return (
      <div
        key={leaf.id}
        className="cxr-wb-pane"
        data-workbench-pane-id={leaf.id}
        data-focused={isFocused ? 'true' : 'false'}
        data-multi-pane={isMultiPane && !effectiveMaximizedId ? 'true' : 'false'}
        data-drag-source={internalDrag?.sourcePaneId === leaf.id ? 'true' : undefined}
        onPointerDownCapture={() => {
          if (layoutRef.current.focusedPaneId !== leaf.id) {
            onLayoutChangeRef.current(focusWorkbenchPane(layoutRef.current, leaf.id))
          }
        }}
      >
        {renderPane({
          paneId: leaf.id,
          itemKey: leaf.itemKey,
          isFocused,
          isMultiPane,
          isMaximized,
          paneCount,
          canSplit,
          focusPane: () => onLayoutChangeRef.current(focusWorkbenchPane(layoutRef.current, leaf.id)),
          splitPane: (direction, explicitItemKey) => {
            const nextItemKey = explicitItemKey ?? createSplitItemKey?.(leaf.id, direction) ?? `__split__:${leaf.id}`
            const zone = direction === 'horizontal' ? 'right' : 'bottom'
            onLayoutChangeRef.current(
              splitWorkbenchPane(layoutRef.current, leaf.id, zone, nextItemKey, { maxPanes }),
            )
          },
          closePane: () => onLayoutChangeRef.current(closeWorkbenchPane(layoutRef.current, leaf.id)),
          toggleMaximize: () => onLayoutChangeRef.current(toggleMaximizeWorkbenchPane(layoutRef.current, leaf.id)),
          dragHandleProps: {
            onPointerDown: event => startPaneDrag(leaf.id, event),
            'data-workbench-drag-handle': 'true',
          },
        })}
        {dropZone !== null && (
          <div
            className="cxr-wb-drop-overlay"
            data-zone={dropZone}
            aria-label={dropLabel}
            aria-hidden={dropLabel ? undefined : true}
          />
        )}
      </div>
    )
  }

  const renderNode = (node: SplitWorkbenchNode): React.ReactElement => {
    if (node.kind === 'leaf') return renderLeaf(node, false)
    return (
      <div
        key={node.id}
        className="cxr-wb-branch"
        data-direction={node.direction}
        data-workbench-branch-id={node.id}
      >
        {node.children.map((child, idx) => {
          const weight = node.weights[idx] ?? 1
          const isActiveGutter = gutterDrag?.branchId === node.id && gutterDrag.index === idx
          return (
            <React.Fragment key={child.id}>
              <div className="cxr-wb-branch-slot" style={{ flex: `${weight} 1 0%` }}>
                {renderNode(child)}
              </div>
              {idx < node.children.length - 1 && (
                <div
                  role="separator"
                  tabIndex={0}
                  aria-orientation={node.direction === 'horizontal' ? 'vertical' : 'horizontal'}
                  aria-label={labels?.resize ?? 'Resize split pane'}
                  className="cxr-wb-gutter"
                  data-direction={node.direction}
                  data-active={isActiveGutter ? 'true' : undefined}
                  onPointerDown={event => startGutterResize(node, idx, event)}
                  onDoubleClick={() => onLayoutChangeRef.current(equalizeWorkbenchBranch(layoutRef.current, node.id))}
                  onKeyDown={event => {
                    const step = 0.05
                    const decKey = node.direction === 'horizontal' ? 'ArrowLeft' : 'ArrowUp'
                    const incKey = node.direction === 'horizontal' ? 'ArrowRight' : 'ArrowDown'
                    if (event.key !== decKey && event.key !== incKey) return
                    event.preventDefault()
                    const delta = event.key === incKey ? step : -step
                    const w0 = node.weights[idx] ?? 0.5
                    const w1 = node.weights[idx + 1] ?? 0.5
                    onLayoutChangeRef.current(
                      resizeWorkbenchBranch(layoutRef.current, node.id, idx, [w0 + delta, w1 - delta]),
                    )
                  }}
                />
              )}
            </React.Fragment>
          )
        })}
      </div>
    )
  }

  let content: React.ReactElement
  if (paneCount <= 1 || isNarrow) {
    const activeLeaf = findLeafById(layout.root, layout.focusedPaneId) ?? leaves[0]!
    content = renderLeaf(activeLeaf, true)
  } else if (effectiveMaximizedId) {
    const maximizedLeaf = findLeafById(layout.root, effectiveMaximizedId) ?? leaves[0]!
    content = renderLeaf(maximizedLeaf, false)
  } else {
    content = renderNode(layout.root)
  }

  return (
    <div
      ref={rootRef}
      className={['cxr-wb-root', className].filter(Boolean).join(' ')}
      data-workbench-root="true"
      data-multi-pane={isMultiPane ? 'true' : 'false'}
      data-narrow={isNarrow ? 'true' : undefined}
      data-dragging={internalDrag ? 'true' : undefined}
      data-resizing={gutterDrag ? gutterDrag.direction : undefined}
    >
      {content}
    </div>
  )
}
