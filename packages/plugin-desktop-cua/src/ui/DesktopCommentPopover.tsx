import { useEffect, useRef, useState } from 'react'
import { Button, IconButton, Textarea } from 'cordisx/ui'
import type { CuaAxNode, CuaBounds } from '../types.js'
import { CloseIcon, PlusIcon, SendIcon } from './desktop-cua-icons.js'

export interface DesktopCommentPopoverProps {
  readonly locale?: string | undefined
  readonly axNode?: CuaAxNode | undefined
  readonly regionBox: CuaBounds
  readonly anchor: { readonly left: number; readonly top: number }
  readonly submitting?: boolean | undefined
  readonly onSubmit: (comment: string, mode: 'draft' | 'send') => Promise<void> | void
  readonly onCancel: () => void
}

/**
 * Local native React comment popover rendered directly inside CordisX DOM
 * using `cordisx/ui` primitives so Chinese IME composition is 100% native
 * and never steals focus from the target desktop app.
 */
export function DesktopCommentPopover({
  locale = 'zh-CN',
  axNode,
  regionBox,
  anchor,
  submitting = false,
  onSubmit,
  onCancel,
}: DesktopCommentPopoverProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [comment, setComment] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const selectorLabel = axNode
    ? `ax:${axNode.elementIndex} · ${axNode.role}${axNode.title ? ` "${axNode.title}"` : ''}`
    : (zh ? '框选区域' : 'Region')
  const dimensionsLabel = `${regionBox.width}×${regionBox.height}`
  const coordinatesTitle = axNode?.value
    ? `“${axNode.value}” · ${dimensionsLabel} @ (${regionBox.x}, ${regionBox.y})`
    : `${dimensionsLabel} @ (${regionBox.x}, ${regionBox.y})`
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
      className="cxc-popover"
      role="dialog"
      aria-label={zh ? '添加桌面应用批注' : 'Add desktop review comment'}
      data-desktop-comment-popover="true"
      style={{ left: `${anchor.left}px`, top: `${anchor.top}px` }}
      onClick={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
    >
      <div className="cxc-popover-head">
        <div className="cxc-popover-target">
          <span className="cxc-popover-selector" title={selectorLabel}>
            {selectorLabel}
          </span>
          <span className="cxc-popover-dims" title={coordinatesTitle}>
            {dimensionsLabel}
          </span>
        </div>
        <IconButton
          className="cxc-popover-close"
          icon={<CloseIcon size={13} />}
          label={zh ? '关闭批注框' : 'Close comment popover'}
          onClick={onCancel}
        />
      </div>

      <Textarea
        ref={textareaRef}
        size="small"
        className="cxc-popover-textarea"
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

      <div className="cxc-popover-actions">
        <span className="cxc-popover-shortcut" aria-hidden="true">
          {shortcutHint}
        </span>
        <div className="cxc-popover-actions-group">
          <IconButton
            className="cxc-popover-send-btn"
            icon={<SendIcon size={13} />}
            label={zh ? '立即发送' : 'Send now'}
            disabled={!comment.trim() || submitting}
            data-submit-mode="send"
            onClick={() => triggerSubmit('send')}
          />
          <Button
            size="small"
            variant="primary"
            className="cxc-popover-primary-btn"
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
