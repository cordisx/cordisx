// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSharedReactRuntime, type SharedReactRuntime } from '../../cli/src/renderer/react-runtime.js'
import type { PublicOpenBrowserWindow } from '../src/types.js'
import { BrowserCdpNewTabView } from '../src/ui/BrowserCdpInteractBar.js'
import { NEWTAB_LOAD_MORE_REVEAL_MS, parseGridColumnCount } from '../src/ui/BrowserNewTabWindowGrid.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeWindows(count: number, sessionBacked = false): PublicOpenBrowserWindow[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `win-${idx + 1}`,
    nodeId: 'node-mac',
    nodeLabel: '本机 · MacBook Pro',
    isLocalNode: true,
    browserName: 'Google Chrome',
    sessionId: sessionBacked ? 'bs-main' : undefined,
    targetId: sessionBacked ? `target-${idx + 1}` : undefined,
    title: idx === count - 1 ? `Unique Deep Target #${idx + 1}` : `Workspace Tab ${idx + 1}`,
    url: `https://example.com/tab-${idx + 1}`,
  }))
}

describe('Browser New-Tab 4-row exact viewport height & progressive scroll-to-load', () => {
  let container: HTMLElement
  let root: Root
  let sharedRuntime: SharedReactRuntime

  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div id="root"></div>'
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    container = document.getElementById('root')!
    sharedRuntime = installSharedReactRuntime(document)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    sharedRuntime.dispose()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('enforces exact 4-row CSS custom-property formula with fixed card rows and zero clipped 5th row', () => {
    const css = readFileSync(path.join(PLUGIN_ROOT, 'src/ui/browser-cdp-settings.css'), 'utf8')
    expect(css).toMatch(/\.cxb-newtab-cards-scroll\s*\{[^}]*--cxb-card-height:\s*62px;/su)
    expect(css).toMatch(/\.cxb-newtab-cards-scroll\s*\{[^}]*--cxb-card-gap:\s*8px;/su)
    expect(css).toMatch(
      /\.cxb-newtab-cards-scroll\s*\{[^}]*max-height:\s*calc\(4 \* var\(--cxb-card-height\) \+ 3 \* var\(--cxb-card-gap\)\);/su,
    )
    expect(css).toMatch(/\.cxb-newtab-cards-scroll\s*\{[^}]*overflow-y:\s*auto;/su)
    expect(css).toMatch(/\.cxb-newtab-cards-scroll\s*\{[^}]*overscroll-behavior:\s*contain;/su)
    expect(css).toMatch(/\.cxb-newtab-cards\s*\{[^}]*grid-auto-rows:\s*var\(--cxb-card-height\);/su)
    expect(css).toMatch(/\.cxb-newtab-cards\s*\{[^}]*gap:\s*var\(--cxb-card-gap\);/su)
    expect(css).toMatch(/\.cxb-newtab-card\s*\{[^}]*height:\s*var\(--cxb-card-height\);/su)
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
  })

  it('parses responsive 1/2/3 column tracks cleanly and adapts initial 4-row batch size via ResizeObserver', async () => {
    expect(parseGridColumnCount('240px')).toBe(1)
    expect(parseGridColumnCount('240px 240px')).toBe(2)
    expect(parseGridColumnCount('240px 240px 240px')).toBe(3)
    expect(parseGridColumnCount('repeat(2, minmax(0, 1fr))')).toBe(2)
    expect(parseGridColumnCount('minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)')).toBe(3)
    expect(parseGridColumnCount('')).toBeNull()
    expect(parseGridColumnCount('none')).toBeNull()

    let currentTrack = '240px 240px'
    const origGetComputedStyle = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = origGetComputedStyle.call(window, el)
      if (el instanceof HTMLElement && el.getAttribute('data-card-grid') === 'true') {
        return new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === 'gridTemplateColumns') return currentTrack
            const value = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      }
      return base
    })

    let resizeCb: ResizeObserverCallback | undefined
    const origRo = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb
      }
      observe() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver

    try {
      await act(async () => {
        root.render(
          React.createElement(BrowserCdpNewTabView, {
            zh: false,
            openWindows: makeWindows(20),
            connecting: false,
            onAttachWindow: vi.fn(),
          }),
        )
      })

      // 2-col layout => 4 rows = 8 cards initially
      const scrollEl = container.querySelector('[data-group-scroll="true"]') as HTMLElement
      expect(scrollEl.getAttribute('data-grid-columns')).toBe('2')
      expect(scrollEl.getAttribute('data-page-size')).toBe('8')
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(8)
      expect(container.querySelector('[data-action="load-more-windows"]')?.textContent).toContain(
        'Scroll to load more (12 more)',
      )

      // Resize narrower to 1-col => 4 rows = 4 cards
      currentTrack = '360px'
      await act(async () => {
        resizeCb?.([], {} as ResizeObserver)
      })
      expect(scrollEl.getAttribute('data-grid-columns')).toBe('1')
      expect(scrollEl.getAttribute('data-page-size')).toBe('4')
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(4)
      expect(container.querySelector('[data-action="load-more-windows"]')?.textContent).toContain(
        'Scroll to load more (16 more)',
      )

      // Resize wider to 3-col => 4 rows = 12 cards
      currentTrack = '240px 240px 240px'
      await act(async () => {
        resizeCb?.([], {} as ResizeObserver)
      })
      expect(scrollEl.getAttribute('data-grid-columns')).toBe('3')
      expect(scrollEl.getAttribute('data-page-size')).toBe('12')
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(12)
      expect(container.querySelector('[data-action="load-more-windows"]')?.textContent).toContain(
        'Scroll to load more (8 more)',
      )
    } finally {
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origRo
    }
  })

  it('triggers progressive scroll/wheel-to-load with loading cue, hydrates newly revealed batch thumbnails, and searches all items beyond first 4 rows', async () => {
    const onLoadThumbnail = vi.fn(async (_sessionId: string, targetId?: string) => ({
      thumbnailDataUrl: `data:image/jpeg;base64,THUMB_${targetId}`,
    }))
    const windows = makeWindows(26, true)

    await act(async () => {
      root.render(
        React.createElement(BrowserCdpNewTabView, {
          zh: true,
          openWindows: windows,
          connecting: false,
          onAttachWindow: vi.fn(),
          onLoadThumbnail,
        }),
      )
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Initially 12 cards (3 cols × 4 rows) visible, and only batch 1 thumbnails requested
    const scrollEl = container.querySelector('[data-group-scroll="true"]') as HTMLElement
    expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(12)
    expect(onLoadThumbnail).toHaveBeenCalledTimes(12)
    expect(scrollEl.getAttribute('data-loading-more')).toBe('false')

    // Wheel downward at bottom triggers pull-to-load visual cue & loading state immediately
    await act(async () => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: 90, bubbles: true }))
    })
    expect(scrollEl.getAttribute('data-loading-more')).toBe('true')
    expect(scrollEl.getAttribute('data-pulling')).toBe('true')
    expect(container.querySelector('[data-action="load-more-windows"]')?.textContent).toContain('正在加载更多')
    expect(container.querySelectorAll('.cxb-newtab-pull-dot')).toHaveLength(3)

    // After progressive reveal delay, rows 5-8 (cards 13..24) appear and hydrate their thumbnails
    await act(async () => {
      vi.advanceTimersByTime(NEWTAB_LOAD_MORE_REVEAL_MS)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(scrollEl.getAttribute('data-loading-more')).toBe('false')
    expect(scrollEl.getAttribute('data-pulling')).toBe('false')
    expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(24)
    expect(container.querySelectorAll('[data-progressive-reveal="true"]')).toHaveLength(12)
    expect(onLoadThumbnail).toHaveBeenCalledTimes(24)

    // Scroll-to-bottom event reveals final 2 items (26 total) and removes footer
    Object.defineProperty(scrollEl, 'clientHeight', { value: 272, configurable: true })
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 584, configurable: true })
    scrollEl.scrollTop = 312
    await act(async () => {
      scrollEl.dispatchEvent(new Event('scroll', { bubbles: true }))
    })
    expect(scrollEl.getAttribute('data-loading-more')).toBe('true')
    await act(async () => {
      vi.advanceTimersByTime(NEWTAB_LOAD_MORE_REVEAL_MS)
    })
    expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(26)
    expect(container.querySelector('[data-lazy-footer="true"]')).toBeNull()

    // Search filters across ALL 26 items before slicing (matches item #26 even after resetting pagination)
    const searchInput = container.querySelector('.cxb-newtab-search-bar input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, 'Unique Deep Target #26')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const matchedCards = container.querySelectorAll('[data-open-window-item]')
    expect(matchedCards).toHaveLength(1)
    expect(matchedCards[0]?.getAttribute('data-open-window-item')).toBe('win-26')
    expect(container.querySelector('[data-lazy-footer="true"]')).toBeNull()

    // Clearing search resets visible count cleanly back to initial 4 rows (12 cards)
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(searchInput, '')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(12)
    expect(container.querySelector('[data-action="load-more-windows"]')?.textContent).toContain('剩余 14 个')
  })

  it('does not auto-load batch 2 on initial mount when overflowing at scrollTop=0', async () => {
    let intersectCb: ((entries: Array<{ isIntersecting: boolean }>) => void) | undefined
    const origIo = globalThis.IntersectionObserver
    class MockIO {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        intersectCb = cb
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = MockIO

    try {
      await act(async () => {
        root.render(
          React.createElement(BrowserCdpNewTabView, {
            zh: true,
            openWindows: makeWindows(20),
            connecting: false,
            onAttachWindow: vi.fn(),
          }),
        )
      })

      const scrollEl = container.querySelector('[data-group-scroll="true"]') as HTMLElement
      Object.defineProperty(scrollEl, 'clientHeight', { value: 272, configurable: true })
      Object.defineProperty(scrollEl, 'scrollHeight', { value: 304, configurable: true })
      scrollEl.scrollTop = 0

      // Spurious mount intersection at scrollTop === 0 while overflowing MUST NOT trigger batch 2
      await act(async () => {
        intersectCb?.([{ isIntersecting: true }])
        vi.advanceTimersByTime(NEWTAB_LOAD_MORE_REVEAL_MS)
      })
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(12)

      // Once user scrolls down (scrollTop > 0), intersection DOES load batch 2
      scrollEl.scrollTop = 24
      await act(async () => {
        intersectCb?.([{ isIntersecting: true }])
        vi.advanceTimersByTime(NEWTAB_LOAD_MORE_REVEAL_MS)
      })
      expect(container.querySelectorAll('[data-open-window-item]')).toHaveLength(20)
    } finally {
      ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = origIo
    }
  })
})
