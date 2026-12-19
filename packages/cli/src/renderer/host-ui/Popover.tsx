import { DialogOverlayContext } from '../dialogs/react.js'
import * as React from 'react'
import { createPortal } from 'react-dom'
import type { PopoverProps } from '../../ui.js'
import { HostThemeProjection } from '../host-theme.js'
import { resolveOverlayPortalTarget } from './portal-target.js'

const VIEWPORT_EDGE = 8
const POPOVER_GAP = 6

function contains(container: HTMLElement | null, target: EventTarget | null): boolean {
  if (container === null) return false
  const NodeConstructor = container.ownerDocument.defaultView?.Node
  return NodeConstructor !== undefined && target instanceof NodeConstructor && container.contains(target)
}

function focusTrigger(container: HTMLElement | null): void {
  if (container === null) return
  const focusable = container.querySelector<HTMLElement>(
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  )
  ;(focusable ?? container).focus({ preventScroll: true })
}

export function Popover({
  open,
  onOpenChange,
  trigger,
  content,
  placement = 'top',
  align = 'start',
  role = 'dialog',
  className,
  style,
  'aria-label': ariaLabel,
}: PopoverProps): React.ReactElement {
  const triggerRef = React.useRef<HTMLSpanElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const latestOnOpenChange = React.useRef(onOpenChange)
  latestOnOpenChange.current = onOpenChange
  const dialogPortal = React.useContext(DialogOverlayContext)
  const [portalTarget, setPortalTarget] = React.useState<HTMLElement | null>(null)

  React.useLayoutEffect(() => {
    if (!open) {
      setPortalTarget(null)
      return
    }
    const updateTarget = () => {
      const target = resolveOverlayPortalTarget(triggerRef.current, { dialogPortal, preferCxrRoot: true })
      setPortalTarget(current => current === target ? current : target)
    }
    updateTarget()
    const doc = triggerRef.current?.ownerDocument
    if (!doc) return
    doc.addEventListener('fullscreenchange', updateTarget)
    doc.addEventListener('webkitfullscreenchange', updateTarget)
    return () => {
      doc.removeEventListener('fullscreenchange', updateTarget)
      doc.removeEventListener('webkitfullscreenchange', updateTarget)
    }
  }, [dialogPortal, open])

  React.useLayoutEffect(() => {
    if (!open) return
    const triggerElement = triggerRef.current
    const panel = contentRef.current
    const document = triggerElement?.ownerDocument
    const view = document?.defaultView
    if (triggerElement === null || panel === null || document === undefined || view == null) return
    const theme = new HostThemeProjection(document)
    const detachTheme = theme.attach(panel)

    const position = () => {
      const triggerRect = triggerElement.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      const viewportWidth = view.innerWidth || document.documentElement.clientWidth
      const viewportHeight = view.innerHeight || document.documentElement.clientHeight
      const topFits = triggerRect.top - panelRect.height - POPOVER_GAP >= VIEWPORT_EDGE
      const bottomFits = triggerRect.bottom + panelRect.height + POPOVER_GAP <= viewportHeight - VIEWPORT_EDGE
      const side = placement === 'top'
        ? (topFits || !bottomFits ? 'top' : 'bottom')
        : (bottomFits || !topFits ? 'bottom' : 'top')
      const desiredLeft = align === 'end' ? triggerRect.right - panelRect.width : triggerRect.left
      const maximumLeft = Math.max(VIEWPORT_EDGE, viewportWidth - panelRect.width - VIEWPORT_EDGE)
      const left = Math.min(Math.max(VIEWPORT_EDGE, desiredLeft), maximumLeft)
      const desiredTop = side === 'top'
        ? triggerRect.top - panelRect.height - POPOVER_GAP
        : triggerRect.bottom + POPOVER_GAP
      const maximumTop = Math.max(VIEWPORT_EDGE, viewportHeight - panelRect.height - VIEWPORT_EDGE)
      panel.dataset.side = side
      panel.style.left = `${Math.round(left * 2) / 2}px`
      panel.style.top = `${Math.round(Math.min(Math.max(VIEWPORT_EDGE, desiredTop), maximumTop) * 2) / 2}px`
      panel.style.visibility = 'visible'
    }

    position()
    const ResizeObserverConstructor = view.ResizeObserver
    const observer = ResizeObserverConstructor === undefined ? undefined : new ResizeObserverConstructor(position)
    observer?.observe(triggerElement)
    observer?.observe(panel)
    view.addEventListener('resize', position)
    document.addEventListener('scroll', position, true)

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      latestOnOpenChange.current(false)
      queueMicrotask(() => focusTrigger(triggerElement))
    }
    const onPointerDown = (event: PointerEvent) => {
      if (contains(triggerElement, event.target) || contains(panel, event.target)) return
      latestOnOpenChange.current(false)
    }

    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      observer?.disconnect()
      view.removeEventListener('resize', position)
      document.removeEventListener('scroll', position, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      detachTheme()
      theme.dispose()
    }
  }, [align, open, placement, portalTarget])

  const panel = open && portalTarget != null
    ? createPortal(
      <div
        ref={contentRef}
        className={['cxr-ui-popover__content', className].filter(Boolean).join(' ')}
        style={{ ...style, position: 'fixed', right: 'auto', bottom: 'auto' }}
        role={role}
        aria-label={ariaLabel}
        data-side={placement}
        onClick={event => event.stopPropagation()}
        onPointerDown={event => event.stopPropagation()}
      >
        {content}
      </div>,
      portalTarget,
    )
    : null

  return (
    <>
      <span ref={triggerRef} className="cxr-ui-popover__anchor">
        {trigger}
      </span>
      {panel}
    </>
  )
}
