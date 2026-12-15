import { useEffect, useRef, useState } from 'react'
import type { CuaAxNode, CuaBounds } from '../types.js'
import { CloseIcon, SendIcon } from './desktop-cua-icons.js'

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
 * so Chinese IME composition is 100% native and never steals focus from the target desktop app.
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
    : (zh
      ? `框选区域 (${regionBox.width}×${regionBox.height})`
      : `Region (${regionBox.width}×${regionBox.height})`)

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
        <span className="cxc-popover-selector" title={selectorLabel}>
          {selectorLabel}
        </span>
        <button
          type="button"
          className="cxc-icon-btn cxc-icon-btn--ghost"
          aria-label={zh ? '关闭批注框' : 'Close comment popover'}
          onClick={onCancel}
        >
          <CloseIcon size={13} />
        </button>
      </div>

      <div className="cxc-popover-meta">
        {axNode
          ? (
            <>
              {axNode.value ? `“${axNode.value}” · ` : ''}
              {regionBox.width}×{regionBox.height} @ ({regionBox.x}, {regionBox.y})
            </>
          )
          : `${regionBox.width}×${regionBox.height} @ (${regionBox.x}, ${regionBox.y})`}
      </div>

      <textarea
        ref={textareaRef}
        className="cxc-popover-textarea"
        value={comment}
        disabled={submitting}
        placeholder={zh
          ? '输入修改建议或审查意见（支持原生中文输入法，⌘/Ctrl+Enter 插入草稿）…'
          : 'Write review comment (⌘/Ctrl+Enter to insert draft)…'}
        aria-label={zh ? '批注内容' : 'Comment text'}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
        }}
        onChange={event => setComment(event.target.value)}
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
        <button
          type="button"
          className="cxc-btn"
          disabled={!comment.trim() || submitting}
          data-submit-mode="draft"
          onClick={() => triggerSubmit('draft')}
        >
          {zh ? '插入左侧草稿' : 'Insert draft'}
        </button>
        <button
          type="button"
          className="cxc-btn cxc-btn--primary"
          disabled={!comment.trim() || submitting}
          data-submit-mode="send"
          onClick={() => triggerSubmit('send')}
        >
          <SendIcon size={13} />
          <span>{zh ? '立即发送' : 'Send now'}</span>
        </button>
      </div>
    </div>
  )
}
