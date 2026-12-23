import * as React from 'react'
import { createPortal } from 'react-dom'
import type {
  ResourceViewerAction,
  ResourceViewerCloseReason,
  ResourceViewerController,
  ResourceViewerImageItem,
  ResourceViewerItem,
  ResourceViewerLabels,
  ResourceViewerOpenOptions,
  ResourceViewerProps,
  ResourceViewerProviderProps,
} from '../../ui-resource-viewer.js'
import { HostThemeProjection } from '../host-theme.js'
import { HostIcon } from './HostIcon.js'
import { resolveFullscreenElement } from './portal-target.js'

const MIN_SCALE = 0.25
const MAX_SCALE = 6
const ZOOM_STEP = 1.25
const DRAG_THRESHOLD = 4
const COPIED_FEEDBACK_MS = 1600
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/iu
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u

const EN_LABELS: ResourceViewerLabels = {
  dialogLabel: 'Resource preview',
  close: 'Close',
  previous: 'Previous',
  next: 'Next',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  fit: 'Fit to window',
  actualSize: 'Actual size (1:1)',
  download: 'Download',
  copy: 'Copy image',
  copied: 'Copied',
  loadError: 'Unable to display this image',
}

const ZH_LABELS: ResourceViewerLabels = {
  dialogLabel: '资源预览',
  close: '关闭',
  previous: '上一项',
  next: '下一项',
  zoomIn: '放大',
  zoomOut: '缩小',
  fit: '适应窗口',
  actualSize: '原始尺寸 (1:1)',
  download: '下载',
  copy: '复制图片',
  copied: '已复制',
  loadError: '无法显示此图片',
}

interface ViewTransform {
  readonly scale: number
  readonly x: number
  readonly y: number
}

interface DragState {
  readonly pointerId: number
  readonly startX: number
  readonly startY: number
  readonly origin: ViewTransform
  readonly moved: boolean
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

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return el.isContentEditable === true
}

function focusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(
    'button:not(:disabled),[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])',
  )].filter(element => {
    for (let current: HTMLElement | null = element; current !== null; current = current.parentElement) {
      if (current.hidden || current.inert || current.getAttribute('aria-hidden') === 'true') return false
      const style = current.ownerDocument.defaultView?.getComputedStyle(current)
      if (style?.display === 'none' || style?.visibility === 'hidden') return false
      if (current === root) break
    }
    return true
  })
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

function resolveDefaultLabels(doc: Document | null): ResourceViewerLabels {
  const lang = doc?.documentElement.lang || (typeof navigator !== 'undefined' ? navigator.language : '')
  return /^zh/iu.test(lang) ? ZH_LABELS : EN_LABELS
}

/** Validate image resource URLs fail-closed before passing them to `<img>`, download, or copy handlers. */
export function isSafeResourceImageUrl(src: string | undefined): src is string {
  if (typeof src !== 'string') return false
  const trimmed = src.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false
  if (trimmed.startsWith('//')) return false
  if (/^blob:/iu.test(trimmed)) return true
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return true
  if (/^\/(?!\/)/u.test(trimmed)) return true
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function resolveDownloadName(item: ResourceViewerImageItem): string {
  const explicit = item.downloadName?.trim()
  if (explicit) return explicit
  const title = item.title?.trim() || item.alt?.trim()
  if (title && !title.includes('/')) return title
  return `resource-${item.id || 'image'}`
}

async function copyImageToClipboard(doc: Document, src: string): Promise<boolean> {
  const view = doc.defaultView
  const clipboard = view?.navigator?.clipboard
  const ClipboardItemCtor = view?.ClipboardItem ?? globalThis.ClipboardItem
  if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItemCtor !== 'function') {
    return false
  }
  try {
    const response = await fetch(src)
    if (!response.ok) return false
    const blob = await response.blob()
    const pngBlob = blob.type === 'image/png' ? blob : await rasterBlobToPng(doc, blob)
    if (!pngBlob) return false
    await clipboard.write([new ClipboardItemCtor({ 'image/png': pngBlob })])
    return true
  } catch {
    return false
  }
}

async function rasterBlobToPng(doc: Document, blob: Blob): Promise<Blob | null> {
  const view = doc.defaultView
  if (!view || typeof view.URL?.createObjectURL !== 'function') return null
  const objectUrl = view.URL.createObjectURL(blob)
  try {
    const img = doc.createElement('img')
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('image-decode-failed'))
      img.src = objectUrl
    })
    const canvas = doc.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(img, 0, 0)
    return await new Promise<Blob | null>(resolve => canvas.toBlob(result => resolve(result), 'image/png'))
  } catch {
    return null
  } finally {
    view.URL.revokeObjectURL(objectUrl)
  }
}

function triggerDownload(doc: Document, item: ResourceViewerImageItem, safeSrc: string): void {
  const isSameOriginOrLocal = safeSrc.startsWith('blob:') || safeSrc.startsWith('data:') || safeSrc.startsWith('/')
  const anchor = doc.createElement('a')
  anchor.href = safeSrc
  anchor.download = resolveDownloadName(item)
  if (!isSameOriginOrLocal) {
    anchor.target = '_blank'
    anchor.rel = 'noopener noreferrer'
  }
  anchor.style.display = 'none'
  doc.body?.append(anchor)
  anchor.click()
  anchor.remove()
}

function renderCustomAction(action: ResourceViewerAction): React.ReactElement {
  const isIconOnly = Boolean(action.icon) && !action.label
  return (
    <button
      key={action.id}
      type="button"
      className={isIconOnly ? 'cxr-ui-rv__btn cxr-ui-rv__btn--icon' : 'cxr-ui-rv__btn'}
      disabled={action.disabled}
      aria-label={action.label}
      title={action.label}
      onClick={event => {
        event.stopPropagation()
        action.onClick()
      }}
    >
      {action.icon
        ? <HostIcon token={action.icon} className="cxr-ui-rv__btn-icon" size={16} />
        : null}
      {action.label ? <span>{action.label}</span> : null}
    </button>
  )
}

export function ResourceViewer({
  open,
  items,
  activeIndex: controlledIndex,
  initialIndex = 0,
  onActiveIndexChange,
  onClose,
  closeOnBackdrop = true,
  loop = false,
  showThumbnails,
  enableDownload = true,
  enableCopy = true,
  labels: labelOverrides,
  className,
  'aria-label': ariaLabel,
}: ResourceViewerProps): React.ReactElement | null {
  const doc = typeof document !== 'undefined' ? document : null
  const [portalTarget, setPortalTarget] = React.useState<HTMLElement | null>(null)
  const [uncontrolledIndex, setUncontrolledIndex] = React.useState(() =>
    items.length > 0 ? clamp(initialIndex, 0, items.length - 1) : 0
  )
  const [transform, setTransform] = React.useState<ViewTransform>({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = React.useState(false)
  const [failedKey, setFailedKey] = React.useState<string | undefined>(undefined)
  const [naturalDims, setNaturalDims] = React.useState<Readonly<{ width: number; height: number }> | undefined>()
  const [copied, setCopied] = React.useState(false)
  const [pwaWco, setPwaWco] = React.useState(false)

  const rootRef = React.useRef<HTMLDivElement>(null)
  const stageRef = React.useRef<HTMLDivElement>(null)
  const imgRef = React.useRef<HTMLImageElement>(null)
  const dragRef = React.useRef<DragState | undefined>(undefined)
  const suppressBackdropRef = React.useRef(false)
  const returnFocusRef = React.useRef<HTMLElement | null>(null)
  const copiedTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const transformRef = React.useRef<ViewTransform>(transform)
  transformRef.current = transform
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose

  React.useEffect(() => {
    if (open && controlledIndex === undefined) {
      setUncontrolledIndex(items.length > 0 ? clamp(initialIndex, 0, items.length - 1) : 0)
    }
  }, [controlledIndex, initialIndex, items.length, open])

  const count = items.length
  const safeIndex = count > 0
    ? clamp(controlledIndex ?? uncontrolledIndex, 0, count - 1)
    : 0
  const activeItem: ResourceViewerItem | undefined = open && count > 0 ? items[safeIndex] : undefined
  const activeImage = activeItem?.kind === 'image' ? activeItem : undefined
  const safeImageSrc = activeImage && isSafeResourceImageUrl(activeImage.src)
    ? activeImage.src.trim()
    : undefined
  const activeItemKey = activeItem
    ? `${activeItem.id}:${activeItem.kind === 'image' ? activeItem.src : 'custom'}`
    : ''
  const hasLoadError = activeImage !== undefined && (safeImageSrc === undefined || failedKey === activeItemKey)
  const canNavigate = count > 1
  const canPrev = canNavigate && (loop || safeIndex > 0)
  const canNext = canNavigate && (loop || safeIndex < count - 1)
  const shouldShowThumbs = showThumbnails ?? count > 1

  const labels = React.useMemo<ResourceViewerLabels>(
    () => ({ ...resolveDefaultLabels(doc), ...labelOverrides }),
    [doc, labelOverrides],
  )

  const setIndex = React.useCallback((next: number) => {
    if (count === 0) return
    const normalized = loop ? ((next % count) + count) % count : clamp(next, 0, count - 1)
    if (controlledIndex === undefined) setUncontrolledIndex(normalized)
    onActiveIndexChange?.(normalized)
  }, [controlledIndex, count, loop, onActiveIndexChange])

  const goPrev = React.useCallback(() => {
    if (canPrev) setIndex(safeIndex - 1)
  }, [canPrev, safeIndex, setIndex])

  const goNext = React.useCallback(() => {
    if (canNext) setIndex(safeIndex + 1)
  }, [canNext, safeIndex, setIndex])

  const applyScale = React.useCallback((nextScale: number, centerIfFit = true) => {
    const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE)
    if (centerIfFit && clamped <= 1) {
      setTransform({ scale: clamped, x: 0, y: 0 })
      return
    }
    setTransform(prev => ({ ...prev, scale: clamped }))
  }, [])

  const resetFit = React.useCallback(() => {
    setTransform({ scale: 1, x: 0, y: 0 })
  }, [])

  const applyActualSize = React.useCallback(() => {
    const img = imgRef.current
    if (!img || !img.naturalWidth) return
    const rect = img.getBoundingClientRect()
    const currentScale = transformRef.current.scale || 1
    const baseWidth = rect.width / currentScale
    if (baseWidth <= 0) return
    const ratio = clamp(img.naturalWidth / baseWidth, MIN_SCALE, MAX_SCALE)
    setTransform({ scale: ratio, x: 0, y: 0 })
  }, [])

  React.useEffect(() => {
    setTransform({ scale: 1, x: 0, y: 0 })
    setDragging(false)
    dragRef.current = undefined
    setNaturalDims(undefined)
    setCopied(false)
    if (copiedTimerRef.current !== undefined) {
      clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = undefined
    }
  }, [activeItemKey, open])

  React.useEffect(() => () => {
    if (copiedTimerRef.current !== undefined) clearTimeout(copiedTimerRef.current)
  }, [])

  React.useLayoutEffect(() => {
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

  React.useEffect(() => {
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

  React.useEffect(() => {
    if (!open || !doc || !portalTarget) return
    returnFocusRef.current = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
    const unlockScroll = lockBodyScroll(doc)
    const root = rootRef.current
    const theme = new HostThemeProjection(doc)
    const detachTheme = root ? theme.attach(root) : () => {}
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled && root?.isConnected) {
        root.focus({ preventScroll: true })
      }
    })
    return () => {
      cancelled = true
      detachTheme()
      theme.dispose()
      unlockScroll()
      const restore = returnFocusRef.current
      returnFocusRef.current = null
      if (restore?.isConnected) {
        queueMicrotask(() => restore.focus({ preventScroll: true }))
      }
    }
  }, [doc, open, portalTarget])

  React.useEffect(() => {
    if (!open || !doc || !activeImage || hasLoadError) return
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const factor = Math.exp(clamp(-event.deltaY * 0.0018, -0.25, 0.25))
      applyScale(transformRef.current.scale * factor)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [activeImage, applyScale, doc, hasLoadError, open, portalTarget])

  React.useEffect(() => {
    if (!open || !doc) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current('escape')
        return
      }
      if (isEditableTarget(event.target)) return
      if (event.key === 'ArrowLeft' && canPrev) {
        event.preventDefault()
        goPrev()
      } else if (event.key === 'ArrowRight' && canNext) {
        event.preventDefault()
        goNext()
      } else if (activeImage && !hasLoadError) {
        if (event.key === '+' || event.key === '=') {
          event.preventDefault()
          applyScale(transformRef.current.scale * ZOOM_STEP)
        } else if (event.key === '-') {
          event.preventDefault()
          applyScale(transformRef.current.scale / ZOOM_STEP)
        } else if (event.key === '0') {
          event.preventDefault()
          resetFit()
        }
      }
    }
    doc.addEventListener('keydown', onKeyDown, true)
    return () => doc.removeEventListener('keydown', onKeyDown, true)
  }, [activeImage, applyScale, canNext, canPrev, doc, goNext, goPrev, hasLoadError, open, resetFit])

  if (!open || !activeItem || !portalTarget || !doc) return null

  const titleText = activeItem.title ?? activeImage?.alt ?? ''
  const dimsWidth = activeImage?.width ?? naturalDims?.width
  const dimsHeight = activeImage?.height ?? naturalDims?.height
  const showDims = dimsWidth !== undefined && dimsHeight !== undefined && dimsWidth > 0 && dimsHeight > 0
  const showImageTools = activeImage !== undefined && !hasLoadError && safeImageSrc !== undefined
  const scalePercent = `${Math.round(transform.scale * 100)}%`

  const handleStageBackdropClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (suppressBackdropRef.current) {
      suppressBackdropRef.current = false
      return
    }
    if (!closeOnBackdrop) return
    if (event.target === event.currentTarget) {
      onClose('backdrop')
    }
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || transformRef.current.scale <= 1) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: transformRef.current,
      moved: false,
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    if (!drag.moved) {
      dragRef.current = { ...drag, moved: true }
      suppressBackdropRef.current = true
      setDragging(true)
    }
    setTransform({ ...drag.origin, x: drag.origin.x + dx, y: drag.origin.y + dy })
  }

  const handlePointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return
    dragRef.current = undefined
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const itemsFocusable = focusableElements(event.currentTarget)
    if (itemsFocusable.length === 0) {
      event.preventDefault()
      event.currentTarget.focus()
      return
    }
    const current = itemsFocusable.indexOf(doc.activeElement as HTMLElement)
    const next = event.shiftKey
      ? (current <= 0 ? itemsFocusable.at(-1) : itemsFocusable[current - 1])
      : (current < 0 || current === itemsFocusable.length - 1 ? itemsFocusable[0] : itemsFocusable[current + 1])
    event.preventDefault()
    next?.focus()
  }

  const handleCopy = () => {
    if (!safeImageSrc) return
    void copyImageToClipboard(doc, safeImageSrc).then(ok => {
      if (!ok) return
      setCopied(true)
      if (copiedTimerRef.current !== undefined) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = undefined
        setCopied(false)
      }, COPIED_FEEDBACK_MS)
    })
  }

  return createPortal(
    <div
      ref={rootRef}
      className={['cxr-ui-rv', className].filter(Boolean).join(' ')}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? (titleText || labels.dialogLabel)}
      data-has-thumbs={shouldShowThumbs && count > 1 ? 'true' : 'false'}
      data-pwa-wco={pwaWco ? 'true' : undefined}
      data-scale={transform.scale.toFixed(3)}
      tabIndex={-1}
      onKeyDown={handleDialogKeyDown}
    >
      <div className="cxr-ui-rv__header">
        <div className="cxr-ui-rv__meta">
          {titleText ? <span className="cxr-ui-rv__title" title={titleText}>{titleText}</span> : null}
          {count > 1 ? <span className="cxr-ui-rv__counter">{safeIndex + 1} / {count}</span> : null}
          {showDims ? <span className="cxr-ui-rv__dims">{dimsWidth} × {dimsHeight}</span> : null}
        </div>
        <div className="cxr-ui-rv__toolbar" role="toolbar" aria-label={labels.dialogLabel}>
          {showImageTools
            ? (
              <>
                <button
                  type="button"
                  className="cxr-ui-rv__btn cxr-ui-rv__btn--icon"
                  aria-label={labels.zoomOut}
                  title={labels.zoomOut}
                  disabled={transform.scale <= MIN_SCALE}
                  onClick={() => applyScale(transform.scale / ZOOM_STEP)}
                >
                  <HostIcon token="control.minus" className="cxr-ui-rv__btn-icon" size={16} />
                </button>
                <span className="cxr-ui-rv__zoom-readout" aria-live="polite">{scalePercent}</span>
                <button
                  type="button"
                  className="cxr-ui-rv__btn cxr-ui-rv__btn--icon"
                  aria-label={labels.zoomIn}
                  title={labels.zoomIn}
                  disabled={transform.scale >= MAX_SCALE}
                  onClick={() => applyScale(transform.scale * ZOOM_STEP)}
                >
                  <HostIcon token="control.plus" className="cxr-ui-rv__btn-icon" size={16} />
                </button>
                <button
                  type="button"
                  className="cxr-ui-rv__btn cxr-ui-rv__btn--icon"
                  aria-label={labels.fit}
                  title={labels.fit}
                  onClick={resetFit}
                >
                  <HostIcon token={labels.fit} surfaceToken="host:fit" className="cxr-ui-rv__btn-icon" size={16} />
                </button>
                <button
                  type="button"
                  className="cxr-ui-rv__btn"
                  aria-label={labels.actualSize}
                  title={labels.actualSize}
                  onClick={applyActualSize}
                >
                  1:1
                </button>
                {(enableCopy || enableDownload) ? <span className="cxr-ui-rv__divider" aria-hidden="true" /> : null}
                {enableCopy
                  ? (
                    <button
                      type="button"
                      className="cxr-ui-rv__btn cxr-ui-rv__btn--icon"
                      aria-label={copied ? labels.copied : labels.copy}
                      title={copied ? labels.copied : labels.copy}
                      onClick={handleCopy}
                    >
                      <HostIcon
                        token={copied ? 'control.check' : 'action.copy'}
                        className="cxr-ui-rv__btn-icon"
                        size={16}
                      />
                    </button>
                  )
                  : null}
                {enableDownload
                  ? (
                    <button
                      type="button"
                      className="cxr-ui-rv__btn cxr-ui-rv__btn--icon"
                      aria-label={labels.download}
                      title={labels.download}
                      onClick={() => triggerDownload(doc, activeImage, safeImageSrc)}
                    >
                      <HostIcon token="action.export" className="cxr-ui-rv__btn-icon" size={16} />
                    </button>
                  )
                  : null}
              </>
            )
            : null}
          {activeItem.actions?.map(renderCustomAction)}
          <span className="cxr-ui-rv__divider" aria-hidden="true" />
          <button
            type="button"
            className="cxr-ui-rv__btn cxr-ui-rv__btn--icon"
            aria-label={labels.close}
            title={labels.close}
            onClick={() => onClose('button')}
          >
            <HostIcon token="action.close" className="cxr-ui-rv__btn-icon" size={16} />
          </button>
        </div>
      </div>

      <div
        ref={stageRef}
        className="cxr-ui-rv__stage"
        onClick={handleStageBackdropClick}
      >
        {canNavigate
          ? (
            <button
              type="button"
              className="cxr-ui-rv__btn cxr-ui-rv__btn--icon cxr-ui-rv__nav cxr-ui-rv__nav--prev"
              aria-label={labels.previous}
              title={labels.previous}
              disabled={!canPrev}
              onClick={event => {
                event.stopPropagation()
                goPrev()
              }}
            >
              <HostIcon token="control.chevron-left" className="cxr-ui-rv__btn-icon" size={18} />
            </button>
          )
          : null}

        {activeItem.kind === 'custom'
          ? (
            <div className="cxr-ui-rv__custom" onClick={event => event.stopPropagation()}>
              {activeItem.render()}
            </div>
          )
          : hasLoadError || !safeImageSrc
          ? (
            <div className="cxr-ui-rv__error" role="alert" onClick={event => event.stopPropagation()}>
              {labels.loadError}
            </div>
          )
          : (
            <div
              className="cxr-ui-rv__canvas"
              data-zoomed={transform.scale > 1 ? 'true' : 'false'}
              data-dragging={dragging ? 'true' : 'false'}
              style={{
                transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
              }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              onDoubleClick={event => {
                event.stopPropagation()
                if (transform.scale > 1) resetFit()
                else setTransform({ scale: 2, x: 0, y: 0 })
              }}
              onClick={event => event.stopPropagation()}
            >
              <img
                ref={imgRef}
                className="cxr-ui-rv__image"
                src={safeImageSrc}
                alt={activeImage?.alt ?? activeImage?.title ?? ''}
                draggable={false}
                onLoad={event => {
                  const target = event.currentTarget
                  if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                    setNaturalDims({ width: target.naturalWidth, height: target.naturalHeight })
                  }
                }}
                onError={() => setFailedKey(activeItemKey)}
              />
            </div>
          )}

        {canNavigate
          ? (
            <button
              type="button"
              className="cxr-ui-rv__btn cxr-ui-rv__btn--icon cxr-ui-rv__nav cxr-ui-rv__nav--next"
              aria-label={labels.next}
              title={labels.next}
              disabled={!canNext}
              onClick={event => {
                event.stopPropagation()
                goNext()
              }}
            >
              <HostIcon token="control.chevron-right" className="cxr-ui-rv__btn-icon" size={18} />
            </button>
          )
          : null}
      </div>

      {shouldShowThumbs && count > 1
        ? (
          <div className="cxr-ui-rv__thumbs" role="list" aria-label={labels.dialogLabel}>
            {items.map((item, idx) => {
              const isCurrent = idx === safeIndex
              const thumbSrc = item.kind === 'image' && isSafeResourceImageUrl(item.src)
                ? item.src.trim()
                : undefined
              return (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  className="cxr-ui-rv__thumb"
                  aria-current={isCurrent ? 'true' : undefined}
                  aria-label={item.title ?? (item.kind === 'image' ? item.alt : undefined) ?? `${idx + 1}`}
                  onClick={() => setIndex(idx)}
                >
                  {thumbSrc
                    ? <img className="cxr-ui-rv__thumb-img" src={thumbSrc} alt="" draggable={false} />
                    : <span>{idx + 1}</span>}
                </button>
              )
            })}
          </div>
        )
        : null}
    </div>,
    portalTarget,
  )
}

const ResourceViewerContext = React.createContext<ResourceViewerController | undefined>(undefined)

interface ProviderState {
  readonly open: boolean
  readonly options?: ResourceViewerOpenOptions
  readonly activeIndex: number
}

export function ResourceViewerProvider({ children }: ResourceViewerProviderProps): React.ReactElement {
  const [state, setState] = React.useState<ProviderState>({ open: false, activeIndex: 0 })
  const stateRef = React.useRef(state)
  stateRef.current = state

  const closeWithReason = React.useCallback((reason: ResourceViewerCloseReason) => {
    const previous = stateRef.current.options
    setState({ open: false, activeIndex: 0 })
    previous?.onClose?.(reason)
  }, [])

  const controller = React.useMemo<ResourceViewerController>(() => ({
    get isOpen(): boolean {
      return stateRef.current.open
    },
    open(options: ResourceViewerOpenOptions): void {
      if (options.items.length === 0) return
      const initial = clamp(options.initialIndex ?? 0, 0, options.items.length - 1)
      setState({ open: true, options, activeIndex: initial })
    },
    close(): void {
      if (!stateRef.current.open) return
      closeWithReason('programmatic')
    },
    setActiveIndex(index: number): void {
      setState(prev => {
        if (!prev.open || !prev.options || prev.options.items.length === 0) return prev
        const next = clamp(index, 0, prev.options.items.length - 1)
        return next === prev.activeIndex ? prev : { ...prev, activeIndex: next }
      })
    },
  }), [closeWithReason])

  const options = state.options

  return (
    <ResourceViewerContext.Provider value={controller}>
      {children}
      {state.open && options
        ? (
          <ResourceViewer
            open
            items={options.items}
            activeIndex={state.activeIndex}
            onActiveIndexChange={idx => setState(prev => ({ ...prev, activeIndex: idx }))}
            onClose={closeWithReason}
            {...(options.closeOnBackdrop === undefined ? {} : { closeOnBackdrop: options.closeOnBackdrop })}
            {...(options.loop === undefined ? {} : { loop: options.loop })}
            {...(options.showThumbnails === undefined ? {} : { showThumbnails: options.showThumbnails })}
            {...(options.enableDownload === undefined ? {} : { enableDownload: options.enableDownload })}
            {...(options.enableCopy === undefined ? {} : { enableCopy: options.enableCopy })}
            {...(options.labels === undefined ? {} : { labels: options.labels })}
            {...(options['aria-label'] === undefined ? {} : { 'aria-label': options['aria-label'] })}
          />
        )
        : null}
    </ResourceViewerContext.Provider>
  )
}

export function useResourceViewer(): ResourceViewerController {
  const controller = React.useContext(ResourceViewerContext)
  if (!controller) {
    throw new Error('useResourceViewer must be called inside a CordisX ResourceViewerProvider')
  }
  return controller
}
