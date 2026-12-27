/** @jsxImportSource react */
import {
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { HostThemeProjection } from '../host-theme.js'
import { HostIcon } from './HostIcon.js'
import { resolveFullscreenElement } from './portal-target.js'

const MIN_ZOOM = 0.5
const MAX_ZOOM = 1.8
const ZOOM_STEP = 0.15

const TABLE_GLYPH_PATHS = {
  fullscreen: ['M15 3H21V9', 'M21 3L14 10', 'M9 21H3V15', 'M3 21L10 14'],
  download: ['M12 3V15', 'M7 10L12 15L17 10', 'M4 17V19C4 20.1 4.9 21 6 21H18C19.1 21 20 20.1 20 19V17'],
  table: ['M3 9H21', 'M3 15H21', 'M9 9V21'],
  image: ['M21 15L16 10L5 21'],
} as const

export function TableGlyph(
  { kind, size = 14 }: { readonly kind: keyof typeof TABLE_GLYPH_PATHS; readonly size?: number },
) {
  return (
    <span
      className="cordisx-host-icon"
      data-table-icon={kind}
      aria-hidden="true"
      draggable={false}
      style={{ inlineSize: size, blockSize: size, flexBasis: size }}
    >
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {kind === 'table' || kind === 'image' ? <rect x="3" y="3" width="18" height="18" rx="3" /> : null}
        {kind === 'image' ? <circle cx="8.5" cy="8.5" r="1.5" /> : null}
        {TABLE_GLYPH_PATHS[kind].map(d => <path key={d} d={d} />)}
      </svg>
    </span>
  )
}

export interface MarkdownTableViewerLabels {
  readonly toolbar: string
  readonly copyMarkdown: string
  readonly copiedMarkdown: string
  readonly copyTable: string
  readonly copiedTable: string
  readonly copyImage: string
  readonly copiedImage: string
  readonly downloadCsv: string
  readonly copyLink: string
  readonly copiedLink: string
  readonly modalTitle: string
  readonly close: string
  readonly zoomIn: string
  readonly zoomOut: string
  readonly actualSize: string
  readonly shortMarkdown: string
  readonly shortTable: string
  readonly shortImage: string
  readonly shortCsv: string
  readonly shortLink: string
  readonly copiedShort: string
  readonly dimensions: (rows: number, cols: number) => string
}

export interface MarkdownTableViewerProps {
  readonly open: boolean
  readonly doc: Document | null
  readonly titleId: string
  readonly labels: MarkdownTableViewerLabels
  readonly dimensions: { readonly rows: number; readonly cols: number } | null
  readonly copiedKind: 'markdown' | 'table' | 'image' | 'link' | null
  readonly returnFocusRef: RefObject<HTMLButtonElement | null>
  readonly tableProps: ComponentPropsWithoutRef<'table'>
  readonly children: ComponentPropsWithoutRef<'table'>['children']
  readonly onCopyTable: () => void
  readonly onCopyMarkdown: () => void
  readonly onCopyImage: () => void
  readonly onDownloadCsv: () => void
  readonly onCopyLink: () => void
  readonly onClose: () => void
}

const bodyLockCounts = new WeakMap<Document, { count: number; previousOverflow: string }>()

function lockBodyScroll(doc: Document): () => void {
  const body = doc.body
  if (!body) return () => {}
  const existing = bodyLockCounts.get(doc)
  if (existing) {
    existing.count += 1
  } else {
    bodyLockCounts.set(doc, { count: 1, previousOverflow: body.style.overflow })
    body.style.overflow = 'hidden'
  }
  return () => {
    const state = bodyLockCounts.get(doc)
    if (!state) return
    state.count -= 1
    if (state.count <= 0) {
      body.style.overflow = state.previousOverflow
      bodyLockCounts.delete(doc)
    }
  }
}

function clampZoom(value: number): number {
  const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
  return Math.round(clamped * 100) / 100
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return el.isContentEditable === true
}

interface WindowControlsOverlayLike {
  readonly visible?: boolean
  addEventListener?(type: 'geometrychange', listener: () => void): void
  removeEventListener?(type: 'geometrychange', listener: () => void): void
}

function detectPwaWindowControlsOverlay(view: Window | null): boolean {
  if (!view) return false
  const wco = (view.navigator as { readonly windowControlsOverlay?: WindowControlsOverlayLike } | undefined)
    ?.windowControlsOverlay
  if (wco?.visible === true) return true
  return view.matchMedia?.('(display-mode: window-controls-overlay)').matches === true
}

/**
 * Full-viewport blurred lightbox viewer for Markdown tables matching `ResourceViewer` (`.cxr-ui-rv`).
 * Zoom adjusts `--cx-table-zoom` so typography stays crisp, sticky headers stay aligned, and scrolling stays native.
 */
export function MarkdownTableViewer({
  open,
  doc,
  titleId,
  labels,
  dimensions,
  copiedKind,
  returnFocusRef,
  tableProps,
  children,
  onCopyTable,
  onCopyMarkdown,
  onCopyImage,
  onDownloadCsv,
  onCopyLink,
  onClose,
}: MarkdownTableViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pwaWco, setPwaWco] = useState(false)
  const [scrollState, setScrollState] = useState({ overflowX: false, scrolledX: false, canScrollRight: false })

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const applyZoom = useCallback((next: number | ((current: number) => number)) => {
    setZoom(current => clampZoom(typeof next === 'function' ? next(current) : next))
  }, [])

  useEffect(() => {
    if (open) setZoom(1)
  }, [open])

  useLayoutEffect(() => {
    if (!open || !doc) {
      setPortalTarget(null)
      return
    }
    const updateTarget = () => {
      const target = resolveFullscreenElement(doc) ?? doc.body
      setPortalTarget(current => current === target ? current : target)
    }
    updateTarget()
    doc.addEventListener('fullscreenchange', updateTarget)
    doc.addEventListener('webkitfullscreenchange', updateTarget)
    return () => {
      doc.removeEventListener('fullscreenchange', updateTarget)
      doc.removeEventListener('webkitfullscreenchange', updateTarget)
    }
  }, [doc, open])

  useEffect(() => {
    if (!open || !doc) {
      setPwaWco(false)
      return
    }
    const view = doc.defaultView
    if (!view) {
      setPwaWco(false)
      return
    }
    const update = () => setPwaWco(detectPwaWindowControlsOverlay(view))
    update()
    const wco = (view.navigator as { readonly windowControlsOverlay?: WindowControlsOverlayLike } | undefined)
      ?.windowControlsOverlay
    const wcoQuery = view.matchMedia?.('(display-mode: window-controls-overlay)')
    wco?.addEventListener?.('geometrychange', update)
    wcoQuery?.addEventListener?.('change', update)
    return () => {
      wco?.removeEventListener?.('geometrychange', update)
      wcoQuery?.removeEventListener?.('change', update)
    }
  }, [doc, open])

  useEffect(() => {
    if (!open || !doc || !portalTarget) return
    const unlockScroll = lockBodyScroll(doc)
    const theme = new HostThemeProjection(doc)
    const root = rootRef.current
    const detachTheme = root ? theme.attach(root) : () => {}
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (isEditableTarget(event.target)) return
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        applyZoom(current => current + ZOOM_STEP)
      } else if (event.key === '-') {
        event.preventDefault()
        applyZoom(current => current - ZOOM_STEP)
      } else if (event.key === '0') {
        event.preventDefault()
        applyZoom(1)
      }
    }
    doc.addEventListener('keydown', onKeyDown, true)
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      ;(closeButtonRef.current ?? rootRef.current)?.focus({ preventScroll: true })
    })
    return () => {
      cancelled = true
      doc.removeEventListener('keydown', onKeyDown, true)
      detachTheme()
      theme.dispose()
      unlockScroll()
      const trigger = returnFocusRef.current
      if (trigger?.isConnected) {
        queueMicrotask(() => trigger.focus({ preventScroll: true }))
      }
    }
  }, [applyZoom, doc, open, portalTarget, returnFocusRef])

  useEffect(() => {
    if (!open || !doc || !portalTarget) return
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      event.stopPropagation()
      const delta = -event.deltaY * 0.002
      applyZoom(current => current + delta)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [applyZoom, doc, open, portalTarget])

  useLayoutEffect(() => {
    if (!open || !doc || !portalTarget) {
      setScrollState({ overflowX: false, scrolledX: false, canScrollRight: false })
      return
    }
    const surface = surfaceRef.current
    if (!surface) return
    const view = doc.defaultView
    const measure = () => {
      const overflowX = surface.scrollWidth > surface.clientWidth + 2
      const scrolledX = overflowX && surface.scrollLeft > 1
      const canScrollRight = overflowX && surface.scrollLeft + surface.clientWidth < surface.scrollWidth - 2
      setScrollState(prev =>
        prev.overflowX === overflowX && prev.scrolledX === scrolledX && prev.canScrollRight === canScrollRight
          ? prev
          : { overflowX, scrolledX, canScrollRight }
      )
    }
    measure()
    surface.addEventListener('scroll', measure, { passive: true })
    view?.addEventListener('resize', measure)
    const Observer = view?.ResizeObserver
    const observer = Observer ? new Observer(measure) : null
    observer?.observe(surface)
    const table = surface.querySelector('table')
    if (table) observer?.observe(table)
    return () => {
      surface.removeEventListener('scroll', measure)
      view?.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [children, doc, open, portalTarget, zoom])

  if (!open || !portalTarget || !doc) return null

  const zoomPercent = `${Math.round(zoom * 100)}%`
  const surfaceStyle = { '--cx-table-zoom': String(zoom) } as CSSProperties
  const isWideTable = Boolean(dimensions && dimensions.cols >= 5) || scrollState.overflowX

  return createPortal(
    <div
      ref={rootRef}
      className="cxr-markdown-table-viewer"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-scale={zoom.toFixed(2)}
      data-pwa-wco={pwaWco ? 'true' : undefined}
      tabIndex={-1}
    >
      <div className="cxr-markdown-table-viewer__header">
        <div className="cxr-markdown-table-viewer__meta">
          <span id={titleId} className="cxr-markdown-table-viewer__title">{labels.modalTitle}</span>
          {dimensions && dimensions.cols > 0
            ? (
              <span className="cxr-markdown-table-viewer__dims">
                {labels.dimensions(dimensions.rows, dimensions.cols)}
              </span>
            )
            : null}
        </div>
        <div className="cxr-markdown-table-viewer__toolbar" role="toolbar" aria-label={labels.toolbar}>
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn cxr-markdown-table-viewer__btn--icon"
            data-table-action="zoom-out"
            aria-label={labels.zoomOut}
            title={labels.zoomOut}
            disabled={zoom <= MIN_ZOOM}
            onClick={() => applyZoom(current => current - ZOOM_STEP)}
          >
            <HostIcon token="control.minus" size={16} />
          </button>
          <span className="cxr-markdown-table-viewer__zoom-readout" aria-live="polite">{zoomPercent}</span>
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn cxr-markdown-table-viewer__btn--icon"
            data-table-action="zoom-in"
            aria-label={labels.zoomIn}
            title={labels.zoomIn}
            disabled={zoom >= MAX_ZOOM}
            onClick={() => applyZoom(current => current + ZOOM_STEP)}
          >
            <HostIcon token="control.plus" size={16} />
          </button>
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn"
            data-table-action="zoom-reset"
            aria-label={labels.actualSize}
            title={labels.actualSize}
            disabled={zoom === 1}
            onClick={() => applyZoom(1)}
          >
            1:1
          </button>
          <span className="cxr-markdown-table-viewer__divider" aria-hidden="true" />
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn"
            data-table-action="copy-table"
            data-copied={copiedKind === 'table' ? 'true' : undefined}
            aria-label={copiedKind === 'table' ? labels.copiedTable : labels.copyTable}
            title={copiedKind === 'table' ? labels.copiedTable : labels.copyTable}
            onClick={onCopyTable}
          >
            {copiedKind === 'table'
              ? <HostIcon token="control.check" size={15} />
              : <TableGlyph kind="table" size={15} />}
            <span className="cxr-markdown-table-viewer__btn-label">
              {copiedKind === 'table' ? labels.copiedShort : labels.shortTable}
            </span>
          </button>
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn"
            data-table-action="copy-markdown"
            data-copied={copiedKind === 'markdown' ? 'true' : undefined}
            aria-label={copiedKind === 'markdown' ? labels.copiedMarkdown : labels.copyMarkdown}
            title={copiedKind === 'markdown' ? labels.copiedMarkdown : labels.copyMarkdown}
            onClick={onCopyMarkdown}
          >
            <HostIcon token={copiedKind === 'markdown' ? 'control.check' : 'action.copy'} size={15} />
            <span className="cxr-markdown-table-viewer__btn-label">
              {copiedKind === 'markdown' ? labels.copiedShort : labels.shortMarkdown}
            </span>
          </button>
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn"
            data-table-action="copy-image"
            data-copied={copiedKind === 'image' ? 'true' : undefined}
            aria-label={copiedKind === 'image' ? labels.copiedImage : labels.copyImage}
            title={copiedKind === 'image' ? labels.copiedImage : labels.copyImage}
            onClick={onCopyImage}
          >
            {copiedKind === 'image'
              ? <HostIcon token="control.check" size={15} />
              : <TableGlyph kind="image" size={15} />}
            <span className="cxr-markdown-table-viewer__btn-label">
              {copiedKind === 'image' ? labels.copiedShort : labels.shortImage}
            </span>
          </button>
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn"
            data-table-action="download-csv"
            aria-label={labels.downloadCsv}
            title={labels.downloadCsv}
            onClick={onDownloadCsv}
          >
            <TableGlyph kind="download" size={15} />
            <span className="cxr-markdown-table-viewer__btn-label">{labels.shortCsv}</span>
          </button>
          <button
            type="button"
            className="cxr-markdown-table-viewer__btn"
            data-table-action="copy-link"
            data-copied={copiedKind === 'link' ? 'true' : undefined}
            aria-label={copiedKind === 'link' ? labels.copiedLink : labels.copyLink}
            title={copiedKind === 'link' ? labels.copiedLink : labels.copyLink}
            onClick={onCopyLink}
          >
            <HostIcon
              token={copiedKind === 'link' ? 'control.check' : 'link'}
              {...(copiedKind === 'link' ? {} : { surfaceToken: 'host:link' })}
              size={15}
            />
            <span className="cxr-markdown-table-viewer__btn-label">
              {copiedKind === 'link' ? labels.copiedShort : labels.shortLink}
            </span>
          </button>
          <span className="cxr-markdown-table-viewer__divider" aria-hidden="true" />
          <button
            ref={closeButtonRef}
            type="button"
            className="cxr-markdown-table-viewer__btn cxr-markdown-table-viewer__btn--icon"
            data-table-action="close"
            aria-label={labels.close}
            title={labels.close}
            onClick={onClose}
          >
            <HostIcon token="action.close" size={16} />
          </button>
        </div>
      </div>
      <div
        ref={stageRef}
        className="cxr-markdown-table-viewer__stage"
        onClick={event => {
          if (event.target === event.currentTarget) onClose()
        }}
      >
        <div
          className="cxr-markdown-table-viewer__surface-frame"
          data-wide-table={isWideTable ? 'true' : undefined}
          data-overflow-x={scrollState.overflowX ? 'true' : undefined}
          data-scrolled-x={scrollState.scrolledX ? 'true' : undefined}
          data-can-scroll-right={scrollState.canScrollRight ? 'true' : undefined}
          onClick={event => event.stopPropagation()}
        >
          <div
            ref={surfaceRef}
            className="cxr-markdown-table-viewer__surface"
            style={surfaceStyle}
          >
            <div className="cxr-ui-markdown cxr-markdown cxr-markdown-table-viewer__content">
              <div className="cxr-markdown-table-wrap">
                <table {...tableProps}>{children}</table>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>,
    portalTarget,
  )
}
