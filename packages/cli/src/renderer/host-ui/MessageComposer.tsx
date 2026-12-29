/** @jsxImportSource react */
import * as React from 'react'
import { createImeCompositionGuard, type ImeCompositionGuard } from '../../ime-composition.js'
import { matchesShortcutEvent } from '../../shortcuts.js'
import type { MessageComposerProps } from '../../ui.js'
import { LazyPublicMarkdownEditor } from './LazyMarkdownEditor.js'

function joinClassName(...values: (string | undefined)[]): string {
  return values.filter((value): value is string => value !== undefined && value !== '').join(' ')
}

function hasRenderableSlot(node: React.ReactNode): boolean {
  if (node === undefined || node === null || typeof node === 'boolean' || node === '') return false
  if (Array.isArray(node)) return node.some(hasRenderableSlot)
  return true
}

const WRAP_COLLAPSE_HYSTERESIS_PX = 24

function detectInputWrapped(input: HTMLTextAreaElement, view: Window): boolean {
  const metrics = view.getComputedStyle(input)
  const parsedLineHeight = Number.parseFloat(metrics.lineHeight)
  const fontSize = Number.parseFloat(metrics.fontSize) || 14
  const lineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0 ? parsedLineHeight : fontSize * 1.5
  const padding = (Number.parseFloat(metrics.paddingTop) || 0) + (Number.parseFloat(metrics.paddingBottom) || 0)
  const borders = (Number.parseFloat(metrics.borderTopWidth) || 0) + (Number.parseFloat(metrics.borderBottomWidth) || 0)
  const singleLineHeight = lineHeight + padding + borders
  const styleHeight = Number.parseFloat(input.style.height) || 0
  const rectHeight = input.getBoundingClientRect().height
  const measuredHeight = Math.max(input.scrollHeight + borders, rectHeight, styleHeight)
  return measuredHeight > singleLineHeight + lineHeight * 0.45
}

function readInputContentWidth(input: HTMLTextAreaElement, view: Window): number {
  const metrics = view.getComputedStyle(input)
  const padInline = (Number.parseFloat(metrics.paddingLeft) || 0) + (Number.parseFloat(metrics.paddingRight) || 0)
  return Math.max(0, input.clientWidth - padInline)
}

function measureSingleLineTextWidth(
  input: HTMLTextAreaElement,
  view: Window,
  text: string,
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
): number | null {
  try {
    let canvas = canvasRef.current
    if (canvas === null) {
      canvas = input.ownerDocument.createElement('canvas')
      canvasRef.current = canvas
    }
    const context = canvas.getContext('2d')
    if (context === null) return null
    const metrics = view.getComputedStyle(input)
    const font = metrics.font && metrics.font.trim() !== ''
      ? metrics.font
      : `${metrics.fontStyle || 'normal'} ${metrics.fontWeight || '400'} ${metrics.fontSize || '14px'} ${
        metrics.fontFamily || 'sans-serif'
      }`
    context.font = font
    return context.measureText(text).width
  } catch {
    return null
  }
}

function SendArrowIcon(): React.ReactElement {
  return (
    <svg className="cxr-message-composer__send-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 12.5V3.5M8 3.5L4 7.5M8 3.5L12 7.5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SubmittingSpinnerIcon(): React.ReactElement {
  return (
    <svg
      className="cxr-message-composer__send-icon cxr-message-composer__spinner"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.25" stroke="currentColor" strokeOpacity="0.26" strokeWidth="1.75" />
      <path d="M8 2.75A5.25 5.25 0 0 1 13.25 8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  )
}

/**
 * Shared Host chat composer backed by Shikitor `MarkdownEditor`.
 * Provides the exact Conversations pill-card geometry, IME-safe Enter/Shift+Enter
 * handling, optional top/leading/trailing/footer slots, and circular ↑ send button.
 */
export function MessageComposer({
  value,
  onValueChange,
  onSubmit,
  layout = 'stacked',
  placeholder,
  'aria-label': ariaLabel = 'Message',
  'aria-describedby': ariaDescribedBy,
  'aria-controls': ariaControls,
  'aria-activedescendant': ariaActiveDescendant,
  disabled = false,
  submitting = false,
  submitDisabled,
  submitShortcut = 'enter',
  submitLabel = 'Send',
  submitTitle,
  submitAction,
  minRows = 1,
  maxHeight = '12rem',
  maxLength,
  topSlot,
  leadingActions,
  trailingActions,
  footerSlot,
  dragActive = false,
  editorRef,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onSelectionChange,
  onPaste,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  inlineReplacements,
  onInlineReplacementHover,
  onInlineReplacementClick,
  onInlineReplacementRemove,
  className,
  style,
}: MessageComposerProps): React.ReactElement {
  const cardRef = React.useRef<HTMLDivElement>(null)
  const imeGuardRef = React.useRef<ImeCompositionGuard | undefined>(undefined)
  imeGuardRef.current ??= createImeCompositionGuard()
  const measureCanvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const wrapGeometryRef = React.useRef<
    {
      readonly inlineContentWidth: number
      readonly cardWidth: number
    } | null
  >(null)
  const [isWrapped, setIsWrapped] = React.useState(false)

  const hasTopSlot = hasRenderableSlot(topSlot)
  const hasFooterSlot = hasRenderableSlot(footerSlot)
  const normalizedMinRows = Math.max(1, Number.isFinite(minRows) ? Math.trunc(minRows) : 1)
  const hasInlineReplacements = inlineReplacements !== undefined && inlineReplacements.length > 0
  const explicitStacked = layout !== 'auto'
    || value.includes('\n')
    || hasTopSlot
    || hasFooterSlot
    || normalizedMinRows > 1
  const resolvedLayout: 'inline' | 'stacked' = layout === 'auto' && !explicitStacked && !isWrapped
    ? 'inline'
    : 'stacked'

  const autoLayoutStateRef = React.useRef({
    layout,
    value,
    explicitStacked,
    isWrapped,
    hasInlineReplacements,
  })
  autoLayoutStateRef.current = {
    layout,
    value,
    explicitStacked,
    isWrapped,
    hasInlineReplacements,
  }

  const evaluateWrap = React.useCallback(() => {
    const state = autoLayoutStateRef.current
    if (state.layout !== 'auto' || state.value.length === 0) {
      wrapGeometryRef.current = null
      setIsWrapped(false)
      return
    }
    if (state.explicitStacked) return
    const card = cardRef.current
    const view = card?.ownerDocument.defaultView
    if (card === null || view === null || view === undefined) return
    const input = card.querySelector<HTMLTextAreaElement>('.cxr-markdown-editor__input')
    if (input === null) return

    const wrappedNow = detectInputWrapped(input, view)
    if (!state.isWrapped) {
      if (wrappedNow) {
        wrapGeometryRef.current = {
          inlineContentWidth: readInputContentWidth(input, view),
          cardWidth: card.clientWidth,
        }
        setIsWrapped(true)
      }
      return
    }

    if (wrappedNow || state.hasInlineReplacements) return
    const saved = wrapGeometryRef.current
    if (saved === null || saved.inlineContentWidth <= 0) {
      wrapGeometryRef.current = null
      setIsWrapped(false)
      return
    }
    const widthDelta = Math.max(0, card.clientWidth - saved.cardWidth)
    const availableInlineWidth = saved.inlineContentWidth + widthDelta
    const textWidth = measureSingleLineTextWidth(input, view, state.value, measureCanvasRef)
    if (textWidth !== null && textWidth <= availableInlineWidth - WRAP_COLLAPSE_HYSTERESIS_PX) {
      wrapGeometryRef.current = null
      setIsWrapped(false)
    }
  }, [])

  React.useLayoutEffect(() => {
    if (layout !== 'auto') {
      wrapGeometryRef.current = null
      setIsWrapped(false)
      return
    }
    evaluateWrap()
  }, [layout, value, explicitStacked, hasInlineReplacements, evaluateWrap])

  React.useEffect(() => {
    if (layout !== 'auto') return
    const card = cardRef.current
    const view = card?.ownerDocument.defaultView
    if (card === null || view === null || view === undefined) return

    const Resize = view.ResizeObserver
    let observedInput: HTMLTextAreaElement | null = null
    const resizeObserver = Resize === undefined ? undefined : new Resize(() => {
      evaluateWrap()
    })
    resizeObserver?.observe(card)

    const syncObservedInput = () => {
      const nextInput = card.querySelector<HTMLTextAreaElement>('.cxr-markdown-editor__input')
      if (nextInput === observedInput) return
      if (observedInput !== null) resizeObserver?.unobserve(observedInput)
      observedInput = nextInput
      if (observedInput !== null) resizeObserver?.observe(observedInput)
    }
    syncObservedInput()

    const Mutation = view.MutationObserver
    const mutationObserver = Mutation === undefined ? undefined : new Mutation(() => {
      syncObservedInput()
      evaluateWrap()
    })
    mutationObserver?.observe(card, { childList: true })

    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [layout, evaluateWrap])

  React.useEffect(() => {
    const card = cardRef.current
    if (card === null) return
    const imeGuard = imeGuardRef.current!
    const onStart = (event: CompositionEvent) => {
      imeGuard.onCompositionStart(event)
    }
    const onUpdate = (event: CompositionEvent) => {
      imeGuard.onCompositionUpdate(event)
    }
    const onEnd = (event: CompositionEvent) => {
      imeGuard.onCompositionEnd(event)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      imeGuard.onKeyUp(event)
    }
    const onBlur = () => {
      imeGuard.reset()
    }
    const onPointerDown = () => {
      imeGuard.onPointerDown()
    }
    card.addEventListener('compositionstart', onStart, true)
    card.addEventListener('compositionupdate', onUpdate, true)
    card.addEventListener('compositionend', onEnd, true)
    card.addEventListener('keyup', onKeyUp, true)
    card.addEventListener('blur', onBlur, true)
    card.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      card.removeEventListener('compositionstart', onStart, true)
      card.removeEventListener('compositionupdate', onUpdate, true)
      card.removeEventListener('compositionend', onEnd, true)
      card.removeEventListener('keyup', onKeyUp, true)
      card.removeEventListener('blur', onBlur, true)
      card.removeEventListener('pointerdown', onPointerDown, true)
      imeGuard.reset()
    }
  }, [])
  const editorDisabled = disabled || submitting
  const effectiveSubmitDisabled = disabled
    || submitting
    || (submitDisabled !== undefined ? submitDisabled : value.trim().length === 0)

  const handleCompositionStart: React.CompositionEventHandler<HTMLTextAreaElement> = event => {
    imeGuardRef.current?.onCompositionStart(event.nativeEvent)
    onCompositionStart?.(event)
  }

  const handleCompositionEnd: React.CompositionEventHandler<HTMLTextAreaElement> = event => {
    imeGuardRef.current?.onCompositionEnd(event.nativeEvent)
    onCompositionEnd?.(event)
  }

  const handleKeyDown: React.KeyboardEventHandler<HTMLTextAreaElement> = event => {
    const composing = imeGuardRef.current?.onKeyDown(event) === true
    onKeyDown?.(event)
    if (event.defaultPrevented || composing) return

    if (submitShortcut === 'enter') {
      if (event.key !== 'Enter') return
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      event.preventDefault()
      if (!effectiveSubmitDisabled) void onSubmit()
      return
    }

    if (submitShortcut === 'mod-enter') {
      if (event.key !== 'Enter') return
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        event.preventDefault()
        if (!effectiveSubmitDisabled) void onSubmit()
      }
      return
    }

    if (submitShortcut && matchesShortcutEvent(event, submitShortcut)) {
      event.preventDefault()
      if (!effectiveSubmitDisabled) void onSubmit()
    }
  }

  const resolvedSubmitTitle = submitTitle ?? submitLabel

  return (
    <div
      className={joinClassName('cxr-message-composer', className)}
      data-composer-layout={resolvedLayout}
      data-disabled={editorDisabled ? 'true' : undefined}
      data-submitting={submitting ? 'true' : undefined}
      data-drag-active={dragActive ? 'true' : undefined}
      style={style}
    >
      <div
        ref={cardRef}
        className="cxr-message-composer__card"
        onPaste={onPaste}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {hasTopSlot ? <div className="cxr-message-composer__top">{topSlot}</div> : null}

        <LazyPublicMarkdownEditor
          embedded
          className="cxr-message-composer__editor"
          value={value}
          onValueChange={onValueChange}
          disabled={editorDisabled}
          minRows={minRows}
          maxHeight={maxHeight}
          aria-label={ariaLabel}
          onKeyDown={handleKeyDown}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          {...(editorRef !== undefined ? { ref: editorRef } : {})}
          {...(placeholder !== undefined ? { placeholder } : {})}
          {...(maxLength !== undefined ? { maxLength } : {})}
          {...(ariaDescribedBy !== undefined ? { 'aria-describedby': ariaDescribedBy } : {})}
          {...(ariaControls !== undefined ? { 'aria-controls': ariaControls } : {})}
          {...(ariaActiveDescendant !== undefined ? { 'aria-activedescendant': ariaActiveDescendant } : {})}
          {...(onSelectionChange !== undefined ? { onSelectionChange } : {})}
          {...(inlineReplacements !== undefined ? { inlineReplacements } : {})}
          {...(onInlineReplacementHover !== undefined ? { onInlineReplacementHover } : {})}
          {...(onInlineReplacementClick !== undefined ? { onInlineReplacementClick } : {})}
          {...(onInlineReplacementRemove !== undefined ? { onInlineReplacementRemove } : {})}
        />

        <div className="cxr-message-composer__toolbar">
          <div className="cxr-message-composer__leading">{leadingActions}</div>
          <div className="cxr-message-composer__trailing">
            {trailingActions}
            {submitAction !== undefined
              ? submitAction
              : (
                <button
                  type="button"
                  className="cxr-message-composer__send"
                  data-composer-action={submitting ? 'pending' : 'send'}
                  disabled={effectiveSubmitDisabled}
                  aria-label={submitLabel}
                  aria-busy={submitting || undefined}
                  title={resolvedSubmitTitle}
                  onClick={() => {
                    if (!effectiveSubmitDisabled) void onSubmit()
                  }}
                >
                  {submitting ? <SubmittingSpinnerIcon /> : <SendArrowIcon />}
                </button>
              )}
          </div>
        </div>
      </div>

      {hasFooterSlot ? <div className="cxr-message-composer__footer">{footerSlot}</div> : null}
    </div>
  )
}
