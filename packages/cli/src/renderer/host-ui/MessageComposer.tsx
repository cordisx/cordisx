/** @jsxImportSource react */
import * as React from 'react'
import type { MessageComposerProps } from '../../ui.js'
import { LazyPublicMarkdownEditor } from './LazyMarkdownEditor.js'

function joinClassName(...values: (string | undefined)[]): string {
  return values.filter((value): value is string => value !== undefined && value !== '').join(' ')
}

function hasRenderableSlot(node: React.ReactNode): boolean {
  return node !== undefined && node !== null && typeof node !== 'boolean'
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
  const composingRef = React.useRef(false)
  React.useEffect(() => {
    const card = cardRef.current
    if (card === null) return
    const onStart = () => {
      composingRef.current = true
    }
    const onEnd = () => {
      composingRef.current = false
    }
    card.addEventListener('compositionstart', onStart, true)
    card.addEventListener('compositionend', onEnd, true)
    return () => {
      card.removeEventListener('compositionstart', onStart, true)
      card.removeEventListener('compositionend', onEnd, true)
    }
  }, [])
  const editorDisabled = disabled || submitting
  const effectiveSubmitDisabled = disabled
    || submitting
    || (submitDisabled !== undefined ? submitDisabled : value.trim().length === 0)

  const handleCompositionStart: React.CompositionEventHandler<HTMLTextAreaElement> = event => {
    composingRef.current = true
    onCompositionStart?.(event)
  }

  const handleCompositionEnd: React.CompositionEventHandler<HTMLTextAreaElement> = event => {
    composingRef.current = false
    onCompositionEnd?.(event)
  }

  const handleKeyDown: React.KeyboardEventHandler<HTMLTextAreaElement> = event => {
    onKeyDown?.(event)
    if (event.defaultPrevented) return
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key !== 'Enter') return

    if (submitShortcut === 'enter') {
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      event.preventDefault()
      if (!effectiveSubmitDisabled) void onSubmit()
      return
    }

    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      if (!effectiveSubmitDisabled) void onSubmit()
    }
  }

  const resolvedSubmitTitle = submitTitle ?? submitLabel

  return (
    <div
      className={joinClassName('cxr-message-composer', className)}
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
        {hasRenderableSlot(topSlot) ? <div className="cxr-message-composer__top">{topSlot}</div> : null}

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

      {hasRenderableSlot(footerSlot) ? <div className="cxr-message-composer__footer">{footerSlot}</div> : null}
    </div>
  )
}
