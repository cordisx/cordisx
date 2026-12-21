import * as React from 'react'
import type { HorizontalSplitPaneProps } from '../../ui.js'

const KEYBOARD_STEP = 8
const KEYBOARD_LARGE_STEP = 32
const SEPARATOR_SIZE = 9

function assertSize(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`)
  }
}

function constrainedSize(value: number, minimum: number, maximum: number): number {
  return Math.round(Math.min(Math.max(value, minimum), maximum))
}

export interface ControlledHorizontalSplitPaneProps extends HorizontalSplitPaneProps {
  readonly onLeftSizeChange?: (size: number) => void
  readonly singlePane?: 'left' | 'right'
  readonly overlayLeft?: boolean
  readonly leftCollapsed?: boolean
  readonly mountLeft?: boolean
  readonly separatorSize?: number
}

export function HorizontalSplitPane(props: HorizontalSplitPaneProps): React.ReactElement {
  return <ControlledHorizontalSplitPane {...props} />
}

export function ControlledHorizontalSplitPane({
  left,
  right,
  initialLeftSize,
  minLeftSize,
  maxLeftSize,
  separatorLabel,
  className,
  style,
  onLeftSizeChange,
  singlePane,
  overlayLeft = false,
  leftCollapsed = false,
  mountLeft = true,
  separatorSize = SEPARATOR_SIZE,
  ...props
}: ControlledHorizontalSplitPaneProps): React.ReactElement {
  assertSize('initialLeftSize', initialLeftSize)
  assertSize('minLeftSize', minLeftSize)
  assertSize('separatorSize', separatorSize)
  if (maxLeftSize !== undefined) {
    assertSize('maxLeftSize', maxLeftSize)
    if (maxLeftSize < minLeftSize) throw new RangeError('maxLeftSize must be greater than or equal to minLeftSize')
  }

  const configuredMaximum = maxLeftSize ?? Number.MAX_SAFE_INTEGER
  const root = React.useRef<HTMLDivElement>(null)
  const leftPaneRef = React.useRef<HTMLDivElement>(null)
  const drag = React.useRef<
    { readonly pointerId: number; readonly startX: number; readonly startSize: number } | undefined
  >(undefined)
  const [dragging, setDragging] = React.useState(false)
  const [availableMaximum, setAvailableMaximum] = React.useState(configuredMaximum)
  const [leftSize, setLeftSizeState] = React.useState(() =>
    constrainedSize(initialLeftSize, minLeftSize, configuredMaximum)
  )
  const leftSizeRef = React.useRef(leftSize)
  const effectiveMaximum = Math.max(minLeftSize, Math.min(configuredMaximum, availableMaximum))

  const setLeftSize = React.useCallback((next: number) => {
    const value = constrainedSize(next, minLeftSize, effectiveMaximum)
    leftSizeRef.current = value
    setLeftSizeState(value)
  }, [effectiveMaximum, minLeftSize])

  const single = singlePane !== undefined || overlayLeft || !mountLeft
  const collapsedLeft = overlayLeft ? leftCollapsed : (!single && leftCollapsed)

  React.useEffect(() => {
    const pane = leftPaneRef.current as (HTMLDivElement & { inert: boolean }) | null
    if (pane !== null) pane.inert = collapsedLeft
  }, [collapsedLeft])

  React.useLayoutEffect(() => {
    if (single || collapsedLeft) return
    const element = root.current
    if (element === null) return
    const measure = () => {
      const width = element.getBoundingClientRect().width
      const nextMaximum = Math.max(minLeftSize, width - separatorSize)
      setAvailableMaximum(nextMaximum)
    }
    measure()
    const ResizeObserverConstructor = element.ownerDocument.defaultView?.ResizeObserver
    const observer = ResizeObserverConstructor === undefined ? undefined : new ResizeObserverConstructor(measure)
    observer?.observe(element)
    const view = element.ownerDocument.defaultView
    view?.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      view?.removeEventListener('resize', measure)
    }
  }, [collapsedLeft, minLeftSize, separatorSize, single])

  React.useLayoutEffect(() => {
    if (single || collapsedLeft) return
    setLeftSize(leftSizeRef.current)
  }, [collapsedLeft, setLeftSize, single])

  React.useLayoutEffect(() => {
    if (single || collapsedLeft) return
    onLeftSizeChange?.(leftSize)
  }, [collapsedLeft, leftSize, onLeftSizeChange, single])

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || collapsedLeft) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startSize: leftSizeRef.current }
    setDragging(true)
  }
  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const active = drag.current
    if (active === undefined || active.pointerId !== event.pointerId) return
    setLeftSize(active.startSize + event.clientX - active.startX)
  }
  const finishPointer = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = undefined
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (collapsedLeft) return
    const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP
    let next: number | undefined
    if (event.key === 'ArrowLeft') next = leftSizeRef.current - step
    if (event.key === 'ArrowRight') next = leftSizeRef.current + step
    if (event.key === 'Home') next = minLeftSize
    if (event.key === 'End') next = effectiveMaximum
    if (next === undefined) return
    event.preventDefault()
    setLeftSize(next)
  }

  const hideLeft = !overlayLeft && singlePane === 'right'
  const hideRight = !overlayLeft && singlePane === 'left'
  const rootStyle = {
    ...style,
    '--cxr-split-left-size': `${leftSize}px`,
    gridTemplateColumns: single
      ? 'minmax(0,1fr)'
      : collapsedLeft
      ? '0px 0px minmax(0,1fr)'
      : `${leftSize}px ${separatorSize}px minmax(0,1fr)`,
  } as React.CSSProperties

  return (
    <div
      {...props}
      ref={root}
      className={['cxr-ui-horizontal-split-pane', className].filter(Boolean).join(' ')}
      data-left-collapsed={!single ? (collapsedLeft ? 'true' : 'false') : undefined}
      data-overlay-left={overlayLeft ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      style={rootStyle}
    >
      {mountLeft
        ? (
          <div
            ref={leftPaneRef}
            className="cxr-ui-horizontal-split-pane__pane"
            data-pane="left"
            data-collapsed={collapsedLeft ? 'true' : undefined}
            hidden={hideLeft || undefined}
            aria-hidden={hideLeft || collapsedLeft ? true : undefined}
          >
            {left}
          </div>
        )
        : null}
      {!single
        ? (
          <div
            className="cxr-ui-horizontal-split-pane__separator"
            data-separator={separatorSize <= 1 ? 'hairline' : undefined}
            data-collapsed={collapsedLeft ? 'true' : undefined}
            role={collapsedLeft ? undefined : 'separator'}
            aria-label={collapsedLeft ? undefined : separatorLabel}
            aria-orientation={collapsedLeft ? undefined : 'vertical'}
            aria-valuemin={collapsedLeft ? undefined : minLeftSize}
            aria-valuemax={collapsedLeft ? undefined : effectiveMaximum}
            aria-valuenow={collapsedLeft ? undefined : leftSize}
            aria-hidden={collapsedLeft ? true : undefined}
            tabIndex={collapsedLeft ? -1 : 0}
            onKeyDown={handleKeyDown}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishPointer}
            onPointerCancel={finishPointer}
            onLostPointerCapture={finishPointer}
          />
        )
        : null}
      <div
        className="cxr-ui-horizontal-split-pane__pane"
        data-pane="right"
        hidden={hideRight || undefined}
        aria-hidden={hideRight ? true : undefined}
      >
        {right}
      </div>
    </div>
  )
}
