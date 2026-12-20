// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BrowserPagesSidebar,
  type BrowserPagesSidebarMode,
  COMPACT_HOVER_CLOSE_DELAY_MS,
  COMPACT_HOVER_OPEN_DELAY_MS,
} from '../src/ui/BrowserPagesSidebar.js'
import { BrowserStreamFpsPill } from '../src/ui/BrowserStreamModeMenu.js'
import {
  createBrowserStreamMetricsStore,
  formatStreamFpsText,
  formatStreamFpsValue,
} from '../src/ui/stream-transport.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function extractRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const re = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'u')
  const match = re.exec(css)
  if (!match) throw new Error(`Selector "${selector}" not found in stylesheet`)
  return match[1]!
}

describe('BrowserPagesSidebar expand sync / zero-jump 16px icon axis & fixed-width FPS numeric slot', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function mount(
    element: React.JSX.Element,
  ): Promise<{ host: HTMLDivElement; rerender: (el: React.JSX.Element) => Promise<void> }> {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | null = createRoot(host)
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount()
        root = null
      })
      host.remove()
      ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    })
    await act(async () => {
      root!.render(element)
    })
    return {
      host,
      rerender: async nextEl => {
        await act(async () => {
          root!.render(nextEl)
        })
      },
    }
  }

  it('enforces single-source-of-truth compact expand (no CSS :hover/:focus-within race), fixed 16px left icon axis, zero justify-content: center jumps, and reduced-motion rules', () => {
    const sidebarCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-sidebar.css'), 'utf8')

    // 1. Compact rail width is 48px (16px + 16px icon + 16px = 48px) and ONLY [data-hover-expanded="true"] widens it
    expect(sidebarCss).toMatch(
      /\.cxb-pages-rail\[data-sidebar-mode="compact"\]\s*\{[^}]*flex:\s*0 0 48px;[^}]*width:\s*48px;/su,
    )
    expect(sidebarCss).toMatch(
      /\.cxb-pages-rail\[data-sidebar-mode="compact"\]\s+\.cxb-pages-rail-panel\s*\{[^}]*width:\s*48px;/su,
    )
    expect(sidebarCss).not.toContain('.cxb-pages-rail-panel:hover')
    expect(sidebarCss).not.toContain('.cxb-pages-rail-panel:focus-within')
    expect(sidebarCss).toMatch(
      /\.cxb-pages-rail\[data-sidebar-mode="compact"\]\s+\.cxb-pages-rail-panel\[data-hover-expanded="true"\]\s*\{[^}]*width:\s*212px;/su,
    )

    // 2. Fixed 8px container inset + 8px row padding = exact 16.0px canonical left icon axis across ALL collapsible rows
    for (const containerSel of ['.cxb-pages-sidebar-head', '.cxb-pages-sidebar-scroll', '.cxb-pages-sidebar-foot']) {
      const block = extractRuleBlock(sidebarCss, containerSel)
      expect(block, `${containerSel} must use 6px 8px padding`).toMatch(/padding:\s*6px 8px;/u)
    }

    for (
      const rowSel of [
        '.cxb-vtab-head-toggle',
        '.cxb-vtab-icon-btn',
        '.cxb-pages-sidebar-search',
        '.cxb-vtab-row-main',
        '.cxb-pages-sidebar-new',
      ]
    ) {
      const block = extractRuleBlock(sidebarCss, rowSel)
      expect(block, `${rowSel} must align left with justify-content: flex-start`).toMatch(
        /justify-content:\s*flex-start;/u,
      )
      expect(block, `${rowSel} must keep 8px left padding for 16px icon axis`).toMatch(
        /padding:\s*0 (?:8px|6px 0 8px);/u,
      )
    }

    // 3. NEVER switch collapsible sidebar rows to justify-content: center or display: none labels in collapsed state!
    const collapsedBlocks = Array.from(
      sidebarCss.matchAll(/\.cxb-pages-rail-panel\[data-hover-expanded="false"\][^{]*\{[^}]*\}/gu),
      m => m[0],
    )
    expect(collapsedBlocks.length).toBeGreaterThan(0)
    for (const block of collapsedBlocks) {
      expect(block, 'collapsed compact rules must never center icons').not.toContain('justify-content: center')
      if (
        block.includes('.cxb-vtab-head-label')
        || block.includes('.cxb-vtab-label')
        || block.includes('.cxb-pages-sidebar-new-label')
      ) {
        expect(block, 'collapsed labels must fade via opacity instead of abrupt display: none').not.toContain(
          'display: none',
        )
        expect(block).toMatch(/opacity:\s*0;/u)
      }
    }

    // 4. Labels stay clipped cleanly via overflow: hidden + white-space: nowrap + smooth opacity transition
    for (const labelSel of ['.cxb-vtab-head-label', '.cxb-vtab-label', '.cxb-pages-sidebar-new-label']) {
      const block = extractRuleBlock(sidebarCss, labelSel)
      expect(block).toMatch(/white-space:\s*nowrap;/u)
      expect(block).toMatch(/overflow:\s*hidden;/u)
      expect(block).toMatch(/opacity:\s*1;/u)
      expect(block).toMatch(/transition:\s*opacity\s+\d+ms/u)
    }

    // 5. Leading icons never shrink in the 48px collapsed rail, and reduced motion disables transitions
    expect(sidebarCss).toMatch(
      /\.cxb-vtab-head-toggle > svg,\s*\.cxb-pages-sidebar-new > svg,\s*\.cxb-vtab-icon-btn > svg\s*\{[^}]*flex:\s*none;/su,
    )
    expect(sidebarCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*transition:\s*none;/u)
  })

  it('keeps compact panel collapsed during 0..239ms hover-intent delay, expands in lockstep with labels at 240ms, and never gets stuck wide after click focus', async () => {
    vi.useFakeTimers()
    const onSelectPage = vi.fn()
    const onModeChange = vi.fn<(next: BrowserPagesSidebarMode) => void>()
    const pages = [
      { id: 'bs:t1', title: 'GitHub', url: 'https://github.com/', sessionId: 'bs', targetId: 't1', active: true },
      { id: 'bs:t2', title: 'CordisX Docs', url: 'https://cordisx.dev/', sessionId: 'bs', targetId: 't2' },
    ]

    const { host, rerender } = await mount(
      <BrowserPagesSidebar
        zh
        mode="compact"
        pages={pages}
        activePageId="bs:t1"
        onModeChange={onModeChange}
        onSelectPage={onSelectPage}
        onNewPage={() => {}}
      />,
    )

    const panel = host.querySelector<HTMLElement>('[data-pages-rail-panel="true"]')!
    expect(panel.getAttribute('data-sidebar-mode')).toBe('compact')
    expect(panel.getAttribute('data-hover-expanded')).toBe('false')
    // Labels remain mounted in DOM (faded & clipped by CSS) so icons never jump on expand/collapse
    expect(panel.querySelector('.cxb-vtab-head-label')?.textContent).toBe('固定展开')
    expect(panel.querySelector('[data-page-option="bs:t1"] .cxb-vtab-label')?.textContent).toBe('GitHub')
    expect(panel.querySelector('.cxb-pages-sidebar-new-label')?.textContent).toBe('新建页面')

    // 1. Hover enters -> during 0..239ms intent window, data-hover-expanded MUST remain "false" (zero premature widening)
    await act(async () => {
      panel.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, buttons: 0 }))
      vi.advanceTimersByTime(COMPACT_HOVER_OPEN_DELAY_MS - 1)
    })
    expect(panel.getAttribute('data-hover-expanded')).toBe('false')
    expect(panel.querySelector('[data-action="sidebar-compact-search"]')).not.toBeNull()
    expect(panel.querySelector('[data-action="filter-pages-input"]')).toBeNull()

    // 2. At >= 240ms -> data-hover-expanded flips "true" in exact lockstep with expanded search input
    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(panel.getAttribute('data-hover-expanded')).toBe('true')
    expect(panel.querySelector('[data-action="filter-pages-input"]')).not.toBeNull()

    // 3. Clicking a tab row (mousedown + focus + click) and moving mouse away collapses cleanly
    const tab2 = panel.querySelector<HTMLButtonElement>('[data-page-option="bs:t2"]')!
    await act(async () => {
      tab2.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      tab2.focus()
      tab2.click()
    })
    expect(onSelectPage).toHaveBeenCalledWith(pages[1])
    await act(async () => {
      panel.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
      vi.advanceTimersByTime(COMPACT_HOVER_CLOSE_DELAY_MS + 10)
    })
    expect(panel.getAttribute('data-hover-expanded')).toBe('false')

    // 4. Keyboard Tab focus expands immediately and blurring outside collapses cleanly
    await act(async () => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      tab2.dispatchEvent(new KeyboardEvent('keyup', { key: 'Tab', bubbles: true }))
    })
    expect(panel.getAttribute('data-hover-expanded')).toBe('true')
    await act(async () => {
      tab2.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }))
    })
    expect(panel.getAttribute('data-hover-expanded')).toBe('false')

    // 5. Pinning to expanded and collapsing back to compact resets hover-expanded cleanly
    const toggleBtn = panel.querySelector<HTMLButtonElement>('[data-action="toggle-sidebar-expand"]')!
    await act(async () => {
      toggleBtn.click()
    })
    expect(onModeChange).toHaveBeenCalledWith('expanded')

    await rerender(
      <BrowserPagesSidebar
        zh
        mode="expanded"
        pages={pages}
        activePageId="bs:t1"
        onModeChange={onModeChange}
        onSelectPage={onSelectPage}
        onNewPage={() => {}}
      />,
    )
    expect(panel.getAttribute('data-sidebar-mode')).toBe('expanded')
    expect(panel.getAttribute('data-hover-expanded')).toBe('false')
    expect(panel.querySelector('.cxb-vtab-head-label')?.textContent).toBe('收起为窄轨')
  })

  it('renders a fixed-width tabular-nums numeric slot inside BrowserStreamFpsPill across -- / 1-digit / 2-digit / 3-digit FPS values', async () => {
    expect(formatStreamFpsValue(0)).toBe('--')
    expect(formatStreamFpsValue(8)).toBe('8')
    expect(formatStreamFpsValue(57)).toBe('57')
    expect(formatStreamFpsValue(103)).toBe('103')
    expect(formatStreamFpsText(0)).toBe('-- fps')
    expect(formatStreamFpsText(120)).toBe('120 fps')

    const browserCss = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp.css'), 'utf8')
    const fpsBlock = extractRuleBlock(browserCss, '.cxb-stream-pill-fps')
    expect(fpsBlock).toMatch(/font-variant-numeric:\s*tabular-nums;/u)
    expect(fpsBlock).toMatch(/white-space:\s*nowrap;/u)

    const numBlock = extractRuleBlock(browserCss, '.cxb-stream-pill-fps-num')
    expect(numBlock).toMatch(/display:\s*inline-block;/u)
    expect(numBlock).toMatch(/width:\s*2\.5ch;/u)
    expect(numBlock).toMatch(/text-align:\s*right;/u)
    expect(numBlock).toMatch(/font-variant-numeric:\s*tabular-nums;/u)

    vi.useFakeTimers()
    let now = 1_000
    const metricsStore = createBrowserStreamMetricsStore({
      sampleIntervalMs: 1_000,
      now: () => now,
    })
    metricsStore.setTransport('webrtc', { qualityMode: 'auto', resolvedQuality: 'sharp' })
    metricsStore.start()
    cleanups.push(() => metricsStore.stop())

    const { host } = await mount(
      <BrowserStreamFpsPill metricsStore={metricsStore} qualityPreset="auto" zh onClick={() => {}} />,
    )

    const pill = host.querySelector<HTMLButtonElement>('[data-browser-stream-pill="true"]')!
    const fpsContainer = pill.querySelector<HTMLElement>('[data-stream-pill-fps="true"]')!
    const fpsNum = pill.querySelector<HTMLElement>('.cxb-stream-pill-fps-num[data-stream-pill-fps-num="true"]')!
    expect(fpsContainer).not.toBeNull()
    expect(fpsNum).not.toBeNull()
    expect(fpsNum.textContent).toBe('--')
    expect(fpsContainer.textContent).toBe('--')
    expect(pill.textContent).not.toContain('fps')

    for (const sampleFps of [8, 57, 60, 103, 120, 0]) {
      await act(async () => {
        if (sampleFps > 0) metricsStore.recordFrame(sampleFps)
        now += 1_000
        vi.advanceTimersByTime(1_000)
      })
      const expectedNum = sampleFps > 0 ? String(sampleFps) : '--'
      expect(fpsNum.textContent).toBe(expectedNum)
      expect(fpsContainer.textContent).toBe(expectedNum)
      expect(pill.textContent).not.toContain('fps')
      if (sampleFps > 0) {
        expect(pill.title).toContain(`${sampleFps} fps`)
        expect(pill.getAttribute('aria-label')).toContain(`${sampleFps} fps`)
      }
    }
  })
})
