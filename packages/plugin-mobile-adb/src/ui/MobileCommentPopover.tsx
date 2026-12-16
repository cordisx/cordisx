import { useEffect, useRef, useState } from 'react'
import type { AdbBounds, AdbUiNode } from '../types.js'
import { formatAndroidWidgetSelector } from '../ui-xml-parser.js'
import { CloseIcon, SendIcon } from './mobile-adb-icons.js'

export interface MobileCommentPopoverProps {
  readonly locale?: string | undefined
  readonly uiNode?: AdbUiNode | undefined
  readonly regionBox: AdbBounds
  readonly anchor: { readonly left: number; readonly top: number }
  readonly submitting?: boolean | undefined
  readonly onSubmit: (comment: string, mode: 'draft' | 'send') => Promise<void> | void
  readonly onCancel: () => void
}

/**
 * Local native React comment popover rendered directly inside CordisX DOM
 * so Chinese IME composition is 100% native while reviewing Android screens.
 */
export function MobileCommentPopover({
  locale = 'zh-CN',
  uiNode,
  regionBox,
  anchor,
  submitting = false,
  onSubmit,
  onCancel,
}: MobileCommentPopoverProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [comment, setComment] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const selectorLabel = uiNode
    ? formatAndroidWidgetSelector(uiNode)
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
      className="cxm-popover"
      role="dialog"
      aria-label={zh ? '添加安卓界面批注' : 'Add Android review comment'}
      data-mobile-comment-popover="true"
      style={{ left: `${anchor.left}px`, top: `${anchor.top}px` }}
      onClick={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
    >
      <div className="cxm-popover-head">
        <span className="cxm-popover-selector" title={selectorLabel}>
          {selectorLabel}
        </span>
        <button
          type="button"
          className="cxm-icon-btn cxm-icon-btn--ghost"
          aria-label={zh ? '关闭批注框' : 'Close comment popover'}
          onClick={onCancel}
        >
          <CloseIcon size={13} />
        </button>
      </div>

      <div className="cxm-popover-meta">
        {uiNode
          ? (
            <>
              {uiNode.text || uiNode.contentDesc ? `“${(uiNode.text || uiNode.contentDesc).slice(0, 32)}” · ` : ''}
              {regionBox.width}×{regionBox.height} @ ({regionBox.x}, {regionBox.y})
            </>
          )
          : `${regionBox.width}×${regionBox.height} @ (${regionBox.x}, ${regionBox.y})`}
      </div>

      <textarea
        ref={textareaRef}
        className="cxm-popover-textarea"
        value={comment}
        disabled={submitting}
        placeholder={zh
          ? '输入安卓 UI 审查意见或修改建议（原生中文输入法，⌘/Ctrl+Enter 插入草稿）…'
          : 'Write Android review comment (⌘/Ctrl+Enter to insert draft)…'}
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

      <div className="cxm-popover-actions">
        <button
          type="button"
          className="cxm-btn"
          disabled={!comment.trim() || submitting}
          data-submit-mode="draft"
          onClick={() => triggerSubmit('draft')}
        >
          {zh ? '插入左侧草稿' : 'Insert draft'}
        </button>
        <button
          type="button"
          className="cxm-btn cxm-btn--primary"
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
