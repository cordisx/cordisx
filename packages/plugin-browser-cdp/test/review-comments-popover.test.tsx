// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import React, { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { ConversationPanePendingReviewComment, ConversationPaneReviewCommentsController } from '../src/types.js'
import { BrowserCdpToolbar } from '../src/ui/BrowserCdpToolbar.js'
import { BrowserCommentPopover } from '../src/ui/BrowserCommentPopover.js'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..')
const SAMPLE_CROP =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='

const SAMPLE_COMMENTS: readonly ConversationPanePendingReviewComment[] = [
  {
    id: 'rc-1',
    createdAt: 1_700_000_001_000,
    paneId: 'pane-browser-1',
    paneType: 'browser-cdp',
    paneTitle: 'GitHub PR',
    sourceUrl: 'https://github.com/cordisx/cordisx/pull/918',
    targetLabel: 'Merge button',
    selector: 'button.btn-primary',
    bounds: { x: 120, y: 80, width: 148, height: 36 },
    screenshotDataUrl: SAMPLE_CROP,
    comment: '按钮内边距太窄，建议增加左右 padding',
  },
  {
    id: 'rc-2',
    createdAt: 1_700_000_002_000,
    paneId: 'pane-browser-1',
    paneType: 'browser-cdp',
    paneTitle: 'GitHub PR',
    sourceUrl: 'https://github.com/cordisx/cordisx/pull/918',
    selector: 'header .tabnav',
    bounds: { x: 16, y: 12, width: 420, height: 44 },
    comment: '对齐基线略偏下 1px',
  },
]

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  setter?.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('BrowserCdpToolbar pending review comments badge & detail popover', () => {
  let sharedRuntime: SharedReactRuntime | undefined
  let root: Root | null = null
  let container: HTMLDivElement

  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>'
    container = document.getElementById('root') as HTMLDivElement
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root?.unmount()
      root = null
    })
    sharedRuntime?.dispose()
    sharedRuntime = undefined
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  function renderToolbar(props: {
    readonly reviewComments?: ConversationPaneReviewCommentsController | undefined
    readonly onModeChange?: (mode: 'review' | 'interact') => void
    readonly mode?: 'review' | 'interact'
    readonly zh?: boolean
  }) {
    return (
      <BrowserCdpToolbar
        zh={props.zh ?? true}
        nodes={[{ nodeId: 'local', displayName: '本机', isSelf: true, health: 'healthy' }]}
        selectedNodeId="local"
        profiles={[]}
        discovered={[]}
        selectedSource=""
        urlInput="https://github.com/cordisx/cordisx"
        mode={props.mode ?? 'interact'}
        viewportMode="fit-pane"
        zoomPercent={100}
        isFullscreen={false}
        historyEntries={[]}
        reviewComments={props.reviewComments}
        onSelectNode={() => {}}
        onSelectSource={() => {}}
        onNavigate={() => {}}
        onCopyUrl={() => {}}
        onOpenExternalUrl={() => {}}
        onOpenHistoryUrl={() => {}}
        onOpenAllHistory={() => {}}
        onZoomChange={() => {}}
        onToggleFullscreen={() => {}}
        onUrlInputChange={() => {}}
        onModeChange={props.onModeChange ?? (() => {})}
        onToggleViewportMode={() => {}}
        onNavigateToSettings={() => {}}
      />
    )
  }

  it('hides corner badge when count is 0 or reviewComments is omitted, and preserves 30px toolbar button contract', async () => {
    await act(async () => {
      root!.render(
        renderToolbar({
          reviewComments: {
            items: [],
            count: 0,
            updateComment: () => {},
            removeComment: () => {},
            clearAll: () => {},
          },
        }),
      )
    })

    const annotateBtn = container.querySelector<HTMLButtonElement>('button[aria-label="批注模式"]')
    expect(annotateBtn).not.toBeNull()
    expect(annotateBtn?.closest('.cxb-annotate-anchor')).not.toBeNull()
    expect(container.querySelector('[data-action="open-review-comments"]')).toBeNull()

    const browserCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')
    const reviewCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-review-popover.css'), 'utf8')
    expect(browserCss).toContain('--cxb-toolbar-control-h: 30px;')
    expect(reviewCss).toContain('position: relative;')
    expect(reviewCss).toContain('top: -4px;')
    expect(reviewCss).toContain('right: -4px;')
    expect(reviewCss).toContain('min-width: 18px;')
    expect(reviewCss).toContain('height: 18px;')
  })

  it('caps badge display at 99+ when count > 99 and keeps no nested buttons', async () => {
    const onModeChange = vi.fn()
    await act(async () => {
      root!.render(
        renderToolbar({
          onModeChange,
          reviewComments: {
            items: SAMPLE_COMMENTS,
            count: 128,
            updateComment: () => {},
            removeComment: () => {},
            clearAll: () => {},
          },
        }),
      )
    })

    const annotateBtn = container.querySelector<HTMLButtonElement>('button[aria-label="批注模式"]')!
    const badgeBtn = container.querySelector<HTMLButtonElement>('button[data-action="open-review-comments"]')!
    expect(badgeBtn).not.toBeNull()
    expect(badgeBtn.textContent).toBe('99+')
    expect(badgeBtn.getAttribute('aria-label')).toBe('查看 128 条待发送批注')
    expect(annotateBtn.contains(badgeBtn)).toBe(false)

    // Clicking badge opens popover without toggling annotate mode
    await act(async () => {
      badgeBtn.click()
    })
    expect(onModeChange).not.toHaveBeenCalled()
    expect(badgeBtn.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).not.toBeNull()

    // Clicking annotate button still toggles mode cleanly
    await act(async () => {
      annotateBtn.click()
    })
    expect(onModeChange).toHaveBeenCalledWith('review')
  })

  it('opens detail popover, shows thumbnail & metadata, supports zoom preview, inline edit, single delete, auto-close on last remove, clearAll, and mutual exclusion', async () => {
    const onUpdate = vi.fn()
    const onRemove = vi.fn()
    const onClearAll = vi.fn()

    function StatefulHarness() {
      const [items, setItems] = useState<readonly ConversationPanePendingReviewComment[]>(SAMPLE_COMMENTS)
      const controller: ConversationPaneReviewCommentsController = {
        items,
        count: items.length,
        updateComment(id, comment) {
          onUpdate(id, comment)
          setItems(prev => prev.map(item => (item.id === id ? { ...item, comment, updatedAt: Date.now() } : item)))
        },
        removeComment(id) {
          onRemove(id)
          setItems(prev => prev.filter(item => item.id !== id))
        },
        clearAll(filter) {
          onClearAll(filter)
          setItems([])
        },
      }
      return renderToolbar({ reviewComments: controller })
    }

    await act(async () => {
      root!.render(<StatefulHarness />)
    })

    const badgeBtn = container.querySelector<HTMLButtonElement>('button[data-action="open-review-comments"]')!
    expect(badgeBtn.textContent).toBe('2')
    expect(badgeBtn.getAttribute('aria-label')).toBe('查看 2 条待发送批注')

    await act(async () => {
      badgeBtn.click()
    })

    const popover = document.body.querySelector<HTMLElement>('[data-review-comments-popover="true"]')!
    expect(popover).not.toBeNull()
    expect(popover.querySelector('[data-review-popover-title="true"]')?.textContent).toBe('待发送批注 (2)')
    expect(popover.textContent).toContain('发送消息时自动拼接附带')

    // Card #1 metadata + thumbnail
    const firstCard = popover.querySelector<HTMLElement>('[data-review-comment-id="rc-1"]')!
    expect(firstCard.textContent).toContain('#1')
    expect(firstCard.textContent).toContain('GitHub PR')
    expect(firstCard.querySelector('[data-review-comment-bounds="true"]')?.textContent).toBe('148×36')
    expect(firstCard.querySelector('[data-review-comment-target="true"]')?.textContent).toContain('button.btn-primary')
    expect(firstCard.querySelector('[data-review-comment-target="true"]')?.textContent).toContain('pull/918')

    // Click thumbnail -> zoom preview opens & closes without dismissing popover
    const thumbBtn = firstCard.querySelector<HTMLButtonElement>('[data-action="preview-review-screenshot"]')!
    expect(thumbBtn.querySelector('img')?.getAttribute('src')).toBe(SAMPLE_CROP)
    await act(async () => {
      thumbBtn.click()
    })
    expect(document.body.querySelector('[data-review-screenshot-preview="true"]')).not.toBeNull()
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-action="close-screenshot-preview"]')?.click()
    })
    expect(document.body.querySelector('[data-review-screenshot-preview="true"]')).toBeNull()
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).not.toBeNull()

    // Inline edit card #1
    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="edit-review-comment"]')?.click()
    })
    const editTextarea = firstCard.querySelector<HTMLTextAreaElement>('textarea')!
    expect(editTextarea.value).toBe('按钮内边距太窄，建议增加左右 padding')
    await act(async () => {
      setTextareaValue(editTextarea, '请把按钮左右 padding 调整为 14px')
    })
    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="save-edit-review-comment"]')?.click()
    })
    expect(onUpdate).toHaveBeenCalledWith('rc-1', '请把按钮左右 padding 调整为 14px')
    expect(firstCard.querySelector('[data-review-comment-text="true"]')?.textContent).toBe(
      '请把按钮左右 padding 调整为 14px',
    )

    // Opening settings menu mutually closes review comments popover
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-action="browser-settings-menu"]')?.click()
    })
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).toBeNull()
    expect(document.body.querySelector('[data-browser-settings-popover="true"]')).not.toBeNull()

    // Re-open review popover -> mutually closes settings popover
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-action="open-review-comments"]')?.click()
    })
    expect(document.body.querySelector('[data-browser-settings-popover="true"]')).toBeNull()
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).not.toBeNull()

    // Delete first item -> popover stays open with 1 remaining item
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-review-comment-id="rc-1"] [data-action="delete-review-comment"]')
        ?.click()
    })
    expect(onRemove).toHaveBeenCalledWith('rc-1')
    expect(document.body.querySelector('[data-review-popover-title="true"]')?.textContent).toBe('待发送批注 (1)')

    // Delete last item -> popover auto-closes & badge disappears
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-review-comment-id="rc-2"] [data-action="delete-review-comment"]')
        ?.click()
    })
    expect(onRemove).toHaveBeenCalledWith('rc-2')
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).toBeNull()
    expect(container.querySelector('[data-action="open-review-comments"]')).toBeNull()

    // Clear all path
    await act(async () => {
      root!.render(<StatefulHarness key="clear-all" />)
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-action="open-review-comments"]')?.click()
    })
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-action="clear-all-review-comments"]')?.click()
    })
    expect(onClearAll).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).toBeNull()
  })

  it('renders single-line header, concise placeholder, primary "添加批注" / "Add comment" with icon, and icon-only "立即发送" / "Send now" in BrowserCommentPopover', async () => {
    await act(async () => {
      root!.render(
        <BrowserCommentPopover
          locale="zh-CN"
          regionBox={{ x: 10, y: 10, width: 100, height: 40 }}
          anchor={{ left: 20, top: 20 }}
          onSubmit={() => {}}
          onCancel={() => {}}
        />,
      )
    })
    const draftZh = container.querySelector<HTMLButtonElement>('[data-submit-mode="draft"]')
    const sendZh = container.querySelector<HTMLButtonElement>('[data-submit-mode="send"]')
    const textareaZh = container.querySelector<HTMLTextAreaElement>('textarea')
    const dimsZh = container.querySelector<HTMLElement>('.cxb-popover-dims')
    expect(draftZh?.textContent).toBe('添加批注')
    expect(draftZh?.getAttribute('data-variant')).toBe('primary')
    expect(draftZh?.querySelector('svg')).not.toBeNull()
    expect(sendZh?.textContent).toBe('')
    expect(sendZh?.querySelector('svg')).not.toBeNull()
    expect(sendZh?.getAttribute('aria-label')).toBe('立即发送')
    expect(sendZh?.getAttribute('title')).toBe('立即发送')
    expect(textareaZh?.placeholder).toBe('输入批注…')
    expect(dimsZh?.textContent).toBe('100×40')
    expect(dimsZh?.getAttribute('title')).toBe('100×40 @ (10, 10)')
    expect(container.querySelector('.cxb-popover-meta')).toBeNull()
    expect(container.querySelector('.cxb-popover-shortcut')?.textContent).toMatch(/^(⌘↵|Ctrl↵)$/u)

    await act(async () => {
      root!.render(
        <BrowserCommentPopover
          locale="en"
          regionBox={{ x: 10, y: 10, width: 100, height: 40 }}
          anchor={{ left: 20, top: 20 }}
          onSubmit={() => {}}
          onCancel={() => {}}
        />,
      )
    })
    const draftEn = container.querySelector<HTMLButtonElement>('[data-submit-mode="draft"]')
    const sendEn = container.querySelector<HTMLButtonElement>('[data-submit-mode="send"]')
    const textareaEn = container.querySelector<HTMLTextAreaElement>('textarea')
    expect(draftEn?.textContent).toBe('Add comment')
    expect(draftEn?.getAttribute('data-variant')).toBe('primary')
    expect(draftEn?.querySelector('svg')).not.toBeNull()
    expect(sendEn?.textContent).toBe('')
    expect(sendEn?.querySelector('svg')).not.toBeNull()
    expect(sendEn?.getAttribute('aria-label')).toBe('Send now')
    expect(sendEn?.getAttribute('title')).toBe('Send now')
    expect(textareaEn?.placeholder).toBe('Add a comment…')
  })
})
