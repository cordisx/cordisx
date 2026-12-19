import { useEffect, useRef, useState } from 'react'
import { Button, IconButton, Textarea } from 'cordisx/ui'
import type { AdbBounds, AdbUiNode } from '../types.js'
import { formatAndroidWidgetSelector } from '../ui-xml-parser.js'
import { CloseIcon, PlusIcon, SendIcon } from './mobile-adb-icons.js'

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
 * using `cordisx/ui` primitives so Chinese IME composition is 100% native
 * while reviewing Android screens.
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

  const selectorLabel = uiNode ? formatAndroidWidgetSelector(uiNode) : (zh ? '框选区域' : 'Region')
  const dimensionsLabel = `${regionBox.width}×${regionBox.height}`
  const widgetText = (uiNode?.text || uiNode?.contentDesc)?.trim()
  const coordinatesTitle = widgetText
    ? `“${widgetText.slice(0, 32)}” · ${dimensionsLabel} @ (${regionBox.x}, ${regionBox.y})`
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
      className="cxm-popover"
      role="dialog"
      aria-label={zh ? '添加安卓界面批注' : 'Add Android review comment'}
      data-mobile-comment-popover="true"
      style={{ left: `${anchor.left}px`, top: `${anchor.top}px` }}
      onClick={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
    >
      <div className="cxm-popover-head">
        <div className="cxm-popover-target">
          <span className="cxm-popover-selector" title={selectorLabel}>
            {selectorLabel}
          </span>
          <span className="cxm-popover-dims" title={coordinatesTitle}>
            {dimensionsLabel}
          </span>
        </div>
        <IconButton
          className="cxm-popover-close"
          icon={<CloseIcon size={13} />}
          label={zh ? '关闭批注框' : 'Close comment popover'}
          onClick={onCancel}
        />
      </div>

      <Textarea
        ref={textareaRef}
        size="small"
        className="cxm-popover-textarea"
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

      <div className="cxm-popover-actions">
        <span className="cxm-popover-shortcut" aria-hidden="true">
          {shortcutHint}
        </span>
        <div className="cxm-popover-actions-group">
          <IconButton
            className="cxm-popover-send-btn"
            icon={<SendIcon size={13} />}
            label={zh ? '立即发送' : 'Send now'}
            disabled={!comment.trim() || submitting}
            data-submit-mode="send"
            onClick={() => triggerSubmit('send')}
          />
          <Button
            size="small"
            variant="primary"
            className="cxm-popover-primary-btn"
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
