import { useEffect, useRef, useState } from 'react'
import { Button, Popover, Textarea } from 'cordisx/ui'
import type { ConversationPanePendingReviewComment, ConversationPaneReviewCommentsController } from '../types.js'
import { CloseIcon, EditIcon, TrashIcon, ZoomIcon } from './browser-cdp-icons.js'

export interface BrowserReviewCommentsPopoverProps {
  readonly zh: boolean
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly reviewComments?: ConversationPaneReviewCommentsController | undefined
}

function formatPaneSourceLabel(item: ConversationPanePendingReviewComment, zh: boolean): string {
  const title = item.paneTitle?.trim()
  if (title) return title
  switch (item.paneType) {
    case 'browser-cdp':
      return zh ? '浏览器' : 'Browser'
    case 'desktop-cua':
      return zh ? '桌面应用' : 'Desktop'
    case 'mobile-adb':
      return zh ? '安卓手机' : 'Android'
    default:
      return item.paneType || (zh ? '视图' : 'Pane')
  }
}

function formatCommentTargetSummary(item: ConversationPanePendingReviewComment): string | undefined {
  const parts: string[] = []
  const pushUnique = (raw?: string) => {
    const trimmed = raw?.trim()
    if (!trimmed) return
    if (!parts.includes(trimmed)) parts.push(trimmed)
  }
  pushUnique(item.targetLabel)
  pushUnique(item.selector)
  pushUnique(item.sourceUrl)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

/**
 * Top-right pending review comments count badge and interactive detail Popover
 * anchored next to the `批注模式` toolbar button without altering its 30×30px height.
 */
export function BrowserReviewCommentsPopover({
  zh,
  open,
  onOpenChange,
  reviewComments,
}: BrowserReviewCommentsPopoverProps) {
  const count = reviewComments?.count ?? 0
  const items = reviewComments?.items ?? []
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [previewItem, setPreviewItem] = useState<ConversationPanePendingReviewComment | null>(null)
  const composingRef = useRef(false)
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (open && count <= 0) {
      onOpenChange(false)
    }
  }, [count, onOpenChange, open])

  useEffect(() => {
    if (!open) {
      setEditingId(null)
      setEditDraft('')
      setPreviewItem(null)
    }
  }, [open])

  useEffect(() => {
    if (editingId && !items.some(item => item.id === editingId)) {
      setEditingId(null)
      setEditDraft('')
    }
    if (previewItem && !items.some(item => item.id === previewItem.id)) {
      setPreviewItem(null)
    }
  }, [editingId, items, previewItem])

  useEffect(() => {
    if (editingId) {
      editTextareaRef.current?.focus()
    }
  }, [editingId])

  if (!reviewComments || count <= 0) return null

  const badgeText = count > 99 ? '99+' : String(count)
  const badgeAriaLabel = zh
    ? `查看 ${count} 条待发送批注`
    : `View ${count} pending review comments`

  const startEdit = (item: ConversationPanePendingReviewComment) => {
    setEditingId(item.id)
    setEditDraft(item.comment)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditDraft('')
  }

  const saveEdit = (id: string) => {
    const trimmed = editDraft.trim()
    if (!trimmed) return
    reviewComments.updateComment(id, trimmed)
    setEditingId(null)
    setEditDraft('')
  }

  const handleRemove = (id: string) => {
    const isLast = count <= 1 || items.length <= 1
    if (editingId === id) cancelEdit()
    if (previewItem?.id === id) setPreviewItem(null)
    reviewComments.removeComment(id)
    if (isLast) onOpenChange(false)
  }

  const handleClearAll = () => {
    cancelEdit()
    setPreviewItem(null)
    reviewComments.clearAll()
    onOpenChange(false)
  }

  return (
    <span className="cxb-review-badge-slot">
      <Popover
        open={open}
        onOpenChange={onOpenChange}
        placement="bottom"
        align="end"
        role="dialog"
        aria-label={zh ? '待发送批注' : 'Pending review comments'}
        className="cxb-popover-panel"
        style={{ padding: 0, overflow: 'visible' }}
        trigger={
          <button
            type="button"
            className="cxb-review-count-badge"
            data-action="open-review-comments"
            data-review-count={String(count)}
            aria-label={badgeAriaLabel}
            aria-haspopup="dialog"
            aria-expanded={open}
            title={badgeAriaLabel}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation()
              onOpenChange(!open)
            }}
          >
            {badgeText}
          </button>
        }
        content={
          <div className="cxb-review-popover" data-review-comments-popover="true">
            <div className="cxb-review-popover-head">
              <div className="cxb-review-popover-title-row">
                <span className="cxb-review-popover-title" data-review-popover-title="true">
                  {zh ? `待发送批注 (${count})` : `Pending comments (${count})`}
                </span>
                <button
                  type="button"
                  className="cxb-review-clear-btn"
                  data-action="clear-all-review-comments"
                  aria-label={zh ? '清空全部待发送批注' : 'Clear all pending review comments'}
                  title={zh ? '清空全部待发送批注' : 'Clear all pending review comments'}
                  onClick={handleClearAll}
                >
                  <TrashIcon size={13} />
                  <span>{zh ? '清空' : 'Clear'}</span>
                </button>
              </div>
              <div className="cxb-review-popover-subtitle">
                {zh ? '发送消息时自动拼接附带' : 'Automatically attached when sending messages'}
              </div>
            </div>

            <div className="cxb-review-popover-list" data-review-comments-list="true">
              {items.map((item, idx) => {
                const isEditing = editingId === item.id
                const sourceLabel = formatPaneSourceLabel(item, zh)
                const targetSummary = formatCommentTargetSummary(item)
                const boundsText = item.bounds
                  ? `${Math.round(item.bounds.width)}×${Math.round(item.bounds.height)}`
                  : undefined
                return (
                  <div
                    key={item.id}
                    className="cxb-review-card"
                    data-review-comment-id={item.id}
                  >
                    <div className="cxb-review-card-head">
                      <div className="cxb-review-card-meta">
                        <span className="cxb-review-card-index">#{idx + 1}</span>
                        <span className="cxb-review-card-source" title={sourceLabel}>
                          {sourceLabel}
                        </span>
                        {boundsText
                          ? (
                            <span className="cxb-review-card-bounds" data-review-comment-bounds="true">
                              {boundsText}
                            </span>
                          )
                          : null}
                      </div>
                      <div className="cxb-review-card-actions">
                        <button
                          type="button"
                          className="cxb-review-icon-btn"
                          data-action="edit-review-comment"
                          aria-label={zh ? '编辑批注' : 'Edit comment'}
                          title={zh ? '编辑' : 'Edit'}
                          onClick={() => (isEditing ? cancelEdit() : startEdit(item))}
                        >
                          <EditIcon size={13} />
                        </button>
                        <button
                          type="button"
                          className="cxb-review-icon-btn cxb-review-icon-btn--danger"
                          data-action="delete-review-comment"
                          aria-label={zh ? '删除批注' : 'Delete comment'}
                          title={zh ? '删除' : 'Delete'}
                          onClick={() => handleRemove(item.id)}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    </div>

                    {targetSummary
                      ? (
                        <div
                          className="cxb-review-card-target"
                          data-review-comment-target="true"
                          title={targetSummary}
                        >
                          {targetSummary}
                        </div>
                      )
                      : null}

                    {item.screenshotDataUrl
                      ? (
                        <button
                          type="button"
                          className="cxb-review-thumb-btn"
                          data-action="preview-review-screenshot"
                          aria-label={zh ? '放大查看批注截图' : 'Expand comment screenshot'}
                          title={zh ? '点击放大预览截图' : 'Click to enlarge screenshot'}
                          onClick={() => setPreviewItem(item)}
                        >
                          <img
                            src={item.screenshotDataUrl}
                            alt={zh ? `批注 #${idx + 1} 截图` : `Comment #${idx + 1} screenshot`}
                            className="cxb-review-thumb-img"
                          />
                          <span className="cxb-review-thumb-zoom" aria-hidden="true">
                            <ZoomIcon size={12} />
                          </span>
                        </button>
                      )
                      : null}

                    {isEditing
                      ? (
                        <div className="cxb-review-edit-box" data-review-comment-editor="true">
                          <Textarea
                            ref={editTextareaRef}
                            size="small"
                            className="cxb-review-edit-textarea"
                            value={editDraft}
                            aria-label={zh ? '编辑批注内容' : 'Edit comment text'}
                            onCompositionStart={() => {
                              composingRef.current = true
                            }}
                            onCompositionEnd={() => {
                              composingRef.current = false
                            }}
                            onChange={setEditDraft}
                            onKeyDown={event => {
                              if (composingRef.current) return
                              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                                event.preventDefault()
                                saveEdit(item.id)
                              } else if (event.key === 'Escape') {
                                event.preventDefault()
                                event.stopPropagation()
                                cancelEdit()
                              }
                            }}
                          />
                          <div className="cxb-review-edit-actions">
                            <Button
                              size="small"
                              variant="ghost"
                              data-action="cancel-edit-review-comment"
                              onClick={cancelEdit}
                            >
                              {zh ? '取消' : 'Cancel'}
                            </Button>
                            <Button
                              size="small"
                              variant="primary"
                              disabled={!editDraft.trim()}
                              data-action="save-edit-review-comment"
                              onClick={() => saveEdit(item.id)}
                            >
                              {zh ? '保存' : 'Save'}
                            </Button>
                          </div>
                        </div>
                      )
                      : (
                        <div className="cxb-review-card-comment" data-review-comment-text="true">
                          {item.comment}
                        </div>
                      )}
                  </div>
                )
              })}
            </div>

            {previewItem?.screenshotDataUrl
              ? (
                <div
                  className="cxb-review-zoom-backdrop"
                  role="dialog"
                  aria-label={zh ? '批注截图预览' : 'Comment screenshot preview'}
                  data-review-screenshot-preview="true"
                  onClick={event => {
                    event.stopPropagation()
                    setPreviewItem(null)
                  }}
                >
                  <div
                    className="cxb-review-zoom-dialog"
                    onClick={event => event.stopPropagation()}
                  >
                    <div className="cxb-review-zoom-head">
                      <span
                        className="cxb-review-zoom-caption"
                        title={formatCommentTargetSummary(previewItem) ?? previewItem.comment}
                      >
                        {formatCommentTargetSummary(previewItem) ?? previewItem.comment}
                      </span>
                      <button
                        type="button"
                        className="cxb-review-icon-btn"
                        data-action="close-screenshot-preview"
                        aria-label={zh ? '关闭截图预览' : 'Close screenshot preview'}
                        onClick={() => setPreviewItem(null)}
                      >
                        <CloseIcon size={14} />
                      </button>
                    </div>
                    <div className="cxb-review-zoom-body">
                      <img
                        src={previewItem.screenshotDataUrl}
                        alt={zh ? '批注放大截图' : 'Expanded comment screenshot'}
                        className="cxb-review-zoom-img"
                      />
                    </div>
                  </div>
                </div>
              )
              : null}
          </div>
        }
      />
    </span>
  )
}
