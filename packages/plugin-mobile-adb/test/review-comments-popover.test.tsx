// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import React, { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { ConversationPanePendingReviewComment, ConversationPaneReviewCommentsController } from '../src/types.js'
import { MobileAdbToolbar } from '../src/ui/MobileAdbToolbar.js'
import { MobileCommentPopover } from '../src/ui/MobileCommentPopover.js'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..')
const SAMPLE_CROP =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='

const SAMPLE_COMMENTS: readonly ConversationPanePendingReviewComment[] = [
  {
    id: 'mc-1',
    createdAt: 1_700_000_001_000,
    paneId: 'pane-mobile-1',
    paneType: 'mobile-adb',
    paneTitle: 'Pixel 9',
    targetLabel: 'Button "立即结算"',
    selector: 'com.cordisx.shop:id/btn_checkout',
    bounds: { x: 180, y: 1800, width: 720, height: 180 },
    screenshotDataUrl: SAMPLE_CROP,
    comment: '底部结算按钮距离手势条太近',
  },
  {
    id: 'mc-2',
    createdAt: 1_700_000_002_000,
    paneId: 'pane-mobile-1',
    paneType: 'mobile-adb',
    paneTitle: 'Pixel 9',
    selector: 'android:id/content',
    bounds: { x: 0, y: 0, width: 1080, height: 2400 },
    comment: '顶部状态栏文字对比度偏低',
  },
]

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  setter?.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('MobileAdbToolbar pending review comments badge & detail popover', () => {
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
    const localNode = {
      nodeId: 'local',
      displayName: '本机',
      isSelf: true,
      available: true,
      accessLevel: 'interact' as const,
    }
    const device = {
      serial: 'R5CT123ABC',
      state: 'device' as const,
      carrier: 'usb' as const,
      isTcp: false,
      displayName: 'Pixel 9 (R5CT123ABC)',
      model: 'Pixel 9',
    }
    return (
      <MobileAdbToolbar
        zh={props.zh ?? true}
        nodes={[localNode]}
        selectedNode={localNode}
        devices={[device]}
        selectedDevice={device}
        mode={props.mode ?? 'interact'}
        canObserve
        canInteract
        reviewComments={props.reviewComments}
        onNodeChange={() => {}}
        onDeviceChange={() => {}}
        onModeChange={props.onModeChange ?? (() => {})}
      />
    )
  }

  it('hides corner badge when count is 0 and preserves 30px toolbar button height', async () => {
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
    expect(annotateBtn?.closest('.cxm-annotate-anchor')).not.toBeNull()
    expect(container.querySelector('[data-action="open-review-comments"]')).toBeNull()

    const mobileCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/mobile-adb.css'), 'utf8')
    const reviewCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/mobile-adb-review-popover.css'), 'utf8')
    expect(mobileCss).toContain('--cxm-toolbar-control-h: 30px;')
    expect(reviewCss).toContain('top: -4px;')
    expect(reviewCss).toContain('right: -4px;')
    expect(reviewCss).toContain('min-width: 18px;')
  })

  it('caps badge display at 99+ when count > 99 and isolates click from annotate toggle', async () => {
    const onModeChange = vi.fn()
    await act(async () => {
      root!.render(
        renderToolbar({
          onModeChange,
          reviewComments: {
            items: SAMPLE_COMMENTS,
            count: 250,
            updateComment: () => {},
            removeComment: () => {},
            clearAll: () => {},
          },
        }),
      )
    })

    const annotateBtn = container.querySelector<HTMLButtonElement>('button[aria-label="批注模式"]')!
    const badgeBtn = container.querySelector<HTMLButtonElement>('button[data-action="open-review-comments"]')!
    expect(badgeBtn.textContent).toBe('99+')
    expect(badgeBtn.getAttribute('aria-label')).toBe('查看 250 条待发送批注')
    expect(annotateBtn.contains(badgeBtn)).toBe(false)

    await act(async () => {
      badgeBtn.click()
    })
    expect(onModeChange).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).not.toBeNull()
  })

  it('opens detail popover, views thumbnail + metadata, edits, deletes single item, auto-closes on last remove, clears all, and mutually excludes settings popover', async () => {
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

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-action="open-review-comments"]')?.click()
    })

    const popover = document.body.querySelector<HTMLElement>('[data-review-comments-popover="true"]')!
    expect(popover).not.toBeNull()
    expect(popover.querySelector('[data-review-popover-title="true"]')?.textContent).toBe('待发送批注 (2)')
    expect(popover.textContent).toContain('发送消息时自动拼接附带')

    const firstCard = popover.querySelector<HTMLElement>('[data-review-comment-id="mc-1"]')!
    expect(firstCard.querySelector('[data-review-comment-bounds="true"]')?.textContent).toBe('720×180')
    expect(firstCard.querySelector('[data-review-comment-target="true"]')?.textContent).toContain('btn_checkout')

    // Thumbnail zoom preview
    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="preview-review-screenshot"]')?.click()
    })
    expect(document.body.querySelector('[data-review-screenshot-preview="true"]')).not.toBeNull()
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-action="close-screenshot-preview"]')?.click()
    })
    expect(document.body.querySelector('[data-review-screenshot-preview="true"]')).toBeNull()

    // Inline edit
    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="edit-review-comment"]')?.click()
    })
    const textarea = firstCard.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      setTextareaValue(textarea, '请增加底部安全区域边距 16dp')
    })
    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="save-edit-review-comment"]')?.click()
    })
    expect(onUpdate).toHaveBeenCalledWith('mc-1', '请增加底部安全区域边距 16dp')
    expect(firstCard.querySelector('[data-review-comment-text="true"]')?.textContent).toBe(
      '请增加底部安全区域边距 16dp',
    )

    // Mutual exclusion with settings menu
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-action="adb-settings-menu"]')?.click()
    })
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).toBeNull()
    expect(document.body.querySelector('[data-adb-settings-popover="true"]')).not.toBeNull()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-action="open-review-comments"]')?.click()
    })
    expect(document.body.querySelector('[data-adb-settings-popover="true"]')).toBeNull()

    // Delete single item & auto-close on last remove
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-review-comment-id="mc-1"] [data-action="delete-review-comment"]')
        ?.click()
    })
    expect(onRemove).toHaveBeenCalledWith('mc-1')
    expect(document.body.querySelector('[data-review-popover-title="true"]')?.textContent).toBe('待发送批注 (1)')

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-review-comment-id="mc-2"] [data-action="delete-review-comment"]')
        ?.click()
    })
    expect(onRemove).toHaveBeenCalledWith('mc-2')
    expect(document.body.querySelector('[data-review-comments-popover="true"]')).toBeNull()
    expect(container.querySelector('[data-action="open-review-comments"]')).toBeNull()

    // Clear all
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

  it('renders single-line header, concise placeholder, primary "添加批注" / "Add comment" with icon, and icon-only "立即发送" / "Send now" in MobileCommentPopover', async () => {
    await act(async () => {
      root!.render(
        <MobileCommentPopover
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
    const dimsZh = container.querySelector<HTMLElement>('.cxm-popover-dims')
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
    expect(container.querySelector('.cxm-popover-meta')).toBeNull()
    expect(container.querySelector('.cxm-popover-shortcut')?.textContent).toMatch(/^(⌘↵|Ctrl↵)$/u)

    await act(async () => {
      root!.render(
        <MobileCommentPopover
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
