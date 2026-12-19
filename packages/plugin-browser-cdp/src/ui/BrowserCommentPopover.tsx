import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button, IconButton, Textarea } from 'cordisx/ui'
import type { BrowserInspectResult, ViewportBox } from '../types.js'
import { CloseIcon, PlusIcon, SendIcon } from './browser-cdp-icons.js'

export interface BrowserCommentPopoverProps {
  readonly locale?: string | undefined
  readonly inspected?: BrowserInspectResult | undefined
  readonly regionBox: ViewportBox
  readonly anchor: { readonly left: number; readonly top: number }
  readonly submitting?: boolean | undefined
  readonly onSubmit: (comment: string, mode: 'draft' | 'send') => Promise<void> | void
  readonly onCancel: () => void
}

/**
 * Local native React comment popover rendered directly inside CordisX DOM
 * using `cordisx/ui` primitives so Chinese IME composition is 100% native
 * and never conflicts with remote page editors.
 */
export function BrowserCommentPopover({
  locale = 'zh-CN',
  inspected,
  regionBox,
  anchor,
  submitting = false,
  onSubmit,
  onCancel,
}: BrowserCommentPopoverProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [comment, setComment] = useState('')
  const popoverRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const [resolvedAnchor, setResolvedAnchor] = useState(anchor)

  useEffect(() => {
    setResolvedAnchor(anchor)
  }, [anchor.left, anchor.top])

  useLayoutEffect(() => {
    const el = popoverRef.current
    const parent = el?.offsetParent as HTMLElement | null
    if (!el || !parent) return
    const pw = parent.clientWidth
    const ph = parent.clientHeight
    const ew = el.offsetWidth
    const eh = el.offsetHeight
    if (pw <= 0 || ph <= 0 || ew <= 0 || eh <= 0) return
    const margin = 10
    const nextLeft = Math.round(Math.max(margin, Math.min(Math.max(margin, pw - ew - margin), anchor.left)))
    const nextTop = Math.round(Math.max(margin, Math.min(Math.max(margin, ph - eh - margin), anchor.top)))
    setResolvedAnchor(
      prev => (prev.left === nextLeft && prev.top === nextTop ? prev : { left: nextLeft, top: nextTop }),
    )
  }, [anchor.left, anchor.top, inspected?.textSnippet])

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const selectorLabel = inspected?.selector ?? (zh ? '框选区域' : 'Region')
  const dimensionsLabel = `${regionBox.width}×${regionBox.height}`
  const coordinatesTitle = `${dimensionsLabel} @ (${regionBox.x}, ${regionBox.y})`
  const snippet = inspected?.textSnippet?.trim()
  const isApplePlatform = typeof navigator !== 'undefined'
    && /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent)
  const shortcutHint = isApplePlatform ? '⌘↵' : 'Ctrl↵'

  const triggerSubmit = (mode: 'draft' | 'send') => {
    const trimmed = comment.trim()
    if (!trimmed || submitting) return
    void onSubmit(trimmed, mode)
  }

  return (
    <div
      ref={popoverRef}
      className="cxb-popover"
      role="dialog"
      aria-label={zh ? '添加页面评论批注' : 'Add page review comment'}
      data-browser-comment-popover="true"
      style={{ left: `${resolvedAnchor.left}px`, top: `${resolvedAnchor.top}px` }}
      onClick={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
    >
      <div className="cxb-popover-head">
        <div className="cxb-popover-target">
          <span className="cxb-popover-selector" title={selectorLabel}>
            {selectorLabel}
          </span>
          {snippet
            ? (
              <span className="cxb-popover-snippet" title={snippet}>
                “{snippet}”
              </span>
            )
            : null}
          <span className="cxb-popover-dims" title={coordinatesTitle}>
            {dimensionsLabel}
          </span>
        </div>
        <IconButton
          className="cxb-popover-close"
          icon={<CloseIcon size={13} />}
          label={zh ? '关闭批注框' : 'Close comment popover'}
          onClick={onCancel}
        />
      </div>

      <Textarea
        ref={textareaRef}
        size="small"
        className="cxb-popover-textarea"
        value={comment}
        disabled={submitting}
        placeholder={zh ? '输入批注…' : 'Add a comment…'}
        aria-label={zh ? '批注内容' : 'Comment text'}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
        }}
        onChange={setComment}
        onKeyDown={event => {
          if (composingRef.current) return
          if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
          } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            triggerSubmit('draft')
          }
        }}
      />

      <div className="cxb-popover-actions">
        <span className="cxb-popover-shortcut" aria-hidden="true">
          {shortcutHint}
        </span>
        <div className="cxb-popover-actions-group">
          <IconButton
            className="cxb-popover-send-btn"
            icon={<SendIcon size={13} />}
            label={zh ? '立即发送' : 'Send now'}
            disabled={!comment.trim() || submitting}
            data-submit-mode="send"
            onClick={() => triggerSubmit('send')}
          />
          <Button
            size="small"
            variant="primary"
            className="cxb-popover-primary-btn"
            disabled={!comment.trim() || submitting}
            data-submit-mode="draft"
            onClick={() => triggerSubmit('draft')}
          >
            <PlusIcon size={13} />
            <span>{zh ? '添加批注' : 'Add comment'}</span>
          </Button>
        </div>
      </div>
    </div>
  )
}
