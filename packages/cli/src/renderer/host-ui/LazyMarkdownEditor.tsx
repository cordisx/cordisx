/** @jsxImportSource react */
import * as React from 'react'
import type { MarkdownEditorHandle, MarkdownEditorProps } from '../../ui.js'

const LazyMarkdownEditorImpl = React.lazy(async () => ({
  default: (await import('./PublicMarkdownEditor.js')).PublicMarkdownEditor,
}))

/**
 * Lazy-loaded Shikitor MarkdownEditor wrapper that keeps `@shikitor/core` out of
 * the initial synchronous Host bundle while preserving imperative handle semantics.
 */
export function LazyPublicMarkdownEditor({ ref, ...props }: MarkdownEditorProps): React.ReactElement {
  const innerRef = React.useRef<MarkdownEditorHandle | null>(null)
  const pendingFocus = React.useRef<FocusOptions | undefined | null>(null)
  const pendingSelection = React.useRef<readonly [number, number] | null>(null)
  const attachInnerRef = React.useCallback((handle: MarkdownEditorHandle | null) => {
    innerRef.current = handle
    if (handle === null) return
    if (pendingSelection.current !== null) {
      const [start, end] = pendingSelection.current
      pendingSelection.current = null
      handle.setSelection(start, end)
    }
    if (pendingFocus.current !== null) {
      const focusOpts = pendingFocus.current
      pendingFocus.current = null
      handle.focus(focusOpts)
    }
  }, [])
  React.useImperativeHandle(ref, (): MarkdownEditorHandle => ({
    focus(options) {
      if (innerRef.current !== null) innerRef.current.focus(options)
      else pendingFocus.current = options
    },
    getSelection() {
      if (innerRef.current !== null) return innerRef.current.getSelection()
      if (pendingSelection.current !== null) {
        return { start: pendingSelection.current[0], end: pendingSelection.current[1] }
      }
      return { start: 0, end: 0 }
    },
    setSelection(start, end) {
      if (innerRef.current !== null) innerRef.current.setSelection(start, end)
      else pendingSelection.current = [start, end]
    },
  }), [])
  const fallbackRows = Math.max(1, Number.isFinite(props.minRows) ? Math.trunc(props.minRows!) : 1)
  return (
    <React.Suspense
      fallback={
        <div
          className={['cxr-markdown-editor', props.className].filter(Boolean).join(' ')}
          data-embedded={props.embedded ? 'true' : undefined}
          style={props.style}
        >
          <textarea
            className="cxr-markdown-editor__input"
            value={props.value}
            rows={fallbackRows}
            disabled={props.disabled}
            maxLength={props.maxLength}
            placeholder={props.placeholder}
            aria-label={props['aria-label']}
            readOnly
          />
        </div>
      }
    >
      <LazyMarkdownEditorImpl {...props} ref={attachInnerRef} />
    </React.Suspense>
  )
}
