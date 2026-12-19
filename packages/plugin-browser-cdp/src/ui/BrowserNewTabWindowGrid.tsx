import {
  type CSSProperties,
  type ReactNode,
  type TouchEvent,
  type UIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent,
} from 'react'
import type { PublicOpenBrowserWindow } from '../types.js'
import { ChevronDownIcon } from './browser-cdp-icons.js'

export const NEWTAB_GRID_VISIBLE_ROWS = 4
export const NEWTAB_GRID_DEFAULT_COLUMNS = 3
export const NEWTAB_LOAD_MORE_REVEAL_MS = 160
const NEWTAB_BREAKPOINT_2COL = 500
const NEWTAB_BREAKPOINT_3COL = 800
const NEWTAB_SCROLL_BOTTOM_THRESHOLD_PX = 12
const NEWTAB_WHEEL_BOTTOM_EPSILON_PX = 4
const NEWTAB_TOUCH_TRIGGER_DELTA_PX = 28
const NEWTAB_PULL_MAX_PX = 18

function clampGridColumns(count: number): number {
  return Math.max(1, Math.min(3, Math.round(count)))
}

/**
 * Parses a CSS `grid-template-columns` value into a 1..3 column count.
 * Supports resolved pixel lists (`"240px 240px 240px"`) and `repeat(N, ...)` strings.
 */
export function parseGridColumnCount(gridTemplateColumns: string): number | null {
  const trimmed = gridTemplateColumns.trim()
  if (!trimmed || trimmed === 'none' || trimmed === 'auto') return null
  const repeatMatch = /^repeat\(\s*(\d+)\s*,/iu.exec(trimmed)
  if (repeatMatch) {
    const parsed = Number.parseInt(repeatMatch[1] ?? '', 10)
    return Number.isFinite(parsed) && parsed > 0 ? clampGridColumns(parsed) : null
  }
  let tracks = 0
  let depth = 0
  let inToken = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (ch === '(') {
      depth++
      inToken = true
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (/\s/u.test(ch) && depth === 0) {
      if (inToken) {
        tracks++
        inToken = false
      }
    } else {
      inToken = true
    }
  }
  if (inToken) tracks++
  return tracks > 0 ? clampGridColumns(tracks) : null
}

/**
 * Measures the effective responsive column count (1, 2, or 3) for the New-Tab card grid
 * using computed `grid-template-columns` first, then container inline width breakpoints,
 * falling back to `NEWTAB_GRID_DEFAULT_COLUMNS` when layout metrics are unavailable.
 */
export function measureGridColumns(gridEl: HTMLElement | null): number {
  if (!gridEl || typeof window === 'undefined') return NEWTAB_GRID_DEFAULT_COLUMNS
  if (typeof window.getComputedStyle === 'function') {
    const computed = window.getComputedStyle(gridEl).gridTemplateColumns ?? ''
    const parsed = parseGridColumnCount(computed)
    if (parsed !== null) return parsed
  }
  const containerEl = gridEl.closest<HTMLElement>('.cxb-newtab') ?? gridEl
  const width = containerEl.clientWidth || gridEl.clientWidth
  if (width >= NEWTAB_BREAKPOINT_3COL) return 3
  if (width >= NEWTAB_BREAKPOINT_2COL) return 2
  if (width > 0) return 1
  return NEWTAB_GRID_DEFAULT_COLUMNS
}

export interface LazyWindowGridProps {
  readonly items: readonly PublicOpenBrowserWindow[]
  readonly resetKey: string
  readonly zh: boolean
  readonly renderCard: (win: PublicOpenBrowserWindow, progressiveReveal?: boolean) => ReactNode
  readonly onVisibleItemsChange?: ((visibleItems: readonly PublicOpenBrowserWindow[]) => void) | undefined
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export function LazyWindowGrid({
  items,
  resetKey,
  zh,
  renderCard,
  onVisibleItemsChange,
}: LazyWindowGridProps) {
  const [columns, setColumns] = useState(NEWTAB_GRID_DEFAULT_COLUMNS)
  const [loadedBatches, setLoadedBatches] = useState(1)
  const [loadingMore, setLoadingMore] = useState(false)
  const [pullOffset, setPullOffset] = useState(0)

  const scrollRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const loadingMoreRef = useRef(false)
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchStartYRef = useRef<number | null>(null)
  const pullOffsetRef = useRef(0)

  const pageSize = columns * NEWTAB_GRID_VISIBLE_ROWS
  const shown = Math.min(items.length, loadedBatches * pageSize)
  const hasMore = shown < items.length
  const remaining = Math.max(0, items.length - shown)
  const visibleItems = useMemo(() => items.slice(0, shown), [items, shown])

  const clearPendingLoad = useCallback(() => {
    if (revealTimerRef.current !== null) {
      clearTimeout(revealTimerRef.current)
      revealTimerRef.current = null
    }
    loadingMoreRef.current = false
  }, [])

  const updatePullOffset = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(NEWTAB_PULL_MAX_PX, Math.round(next)))
    pullOffsetRef.current = clamped
    setPullOffset(clamped)
  }, [])

  // Reset pagination & scroll position whenever search query or group key changes
  useEffect(() => {
    clearPendingLoad()
    setLoadedBatches(1)
    setLoadingMore(false)
    updatePullOffset(0)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [clearPendingLoad, resetKey, updatePullOffset])

  useEffect(() => () => clearPendingLoad(), [clearPendingLoad])

  // Notify parent when visible cards change so thumbnails/favicons hydrate lazily per batch
  useEffect(() => {
    onVisibleItemsChange?.(visibleItems)
  }, [onVisibleItemsChange, visibleItems])

  // Track responsive 1/2/3-column grid layout via computed style + ResizeObserver
  useIsomorphicLayoutEffect(() => {
    const gridEl = gridRef.current
    if (!gridEl) return
    const syncColumns = () => {
      const next = measureGridColumns(gridRef.current)
      setColumns(prev => (prev === next ? prev : next))
    }
    syncColumns()
    if (typeof ResizeObserver === 'undefined') return
    const containerEl = gridEl.closest<HTMLElement>('.cxb-newtab') ?? gridEl
    const observer = new ResizeObserver(syncColumns)
    observer.observe(containerEl)
    if (containerEl !== gridEl) observer.observe(gridEl)
    return () => observer.disconnect()
  }, [])

  const triggerLoadMore = useCallback(
    (visualPullPx = 6) => {
      if (!hasMore || loadingMoreRef.current) return
      loadingMoreRef.current = true
      setLoadingMore(true)
      if (visualPullPx > 0) updatePullOffset(visualPullPx)
      revealTimerRef.current = setTimeout(() => {
        revealTimerRef.current = null
        loadingMoreRef.current = false
        setLoadedBatches(prev => prev + 1)
        setLoadingMore(false)
        updatePullOffset(0)
      }, NEWTAB_LOAD_MORE_REVEAL_MS)
    },
    [hasMore, updatePullOffset],
  )

  // Observe bottom sentinel once the user scrolls into the pull-to-load footer
  useEffect(() => {
    if (!hasMore || typeof IntersectionObserver === 'undefined') return
    const rootEl = scrollRef.current
    const targetEl = sentinelRef.current
    if (!rootEl || !targetEl) return
    const observer = new IntersectionObserver(
      entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        // Avoid auto-loading batch 2 on initial mount before the user has scrolled
        const hasOverflow = rootEl.scrollHeight > rootEl.clientHeight + 1
        if (hasOverflow && rootEl.scrollTop <= 0) return
        triggerLoadMore(6)
      },
      { root: rootEl, rootMargin: '0px', threshold: 0.1 },
    )
    observer.observe(targetEl)
    return () => observer.disconnect()
  }, [hasMore, items.length, shown, triggerLoadMore])

  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      if (!hasMore || loadingMoreRef.current) return
      const el = event.currentTarget
      if (el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - NEWTAB_SCROLL_BOTTOM_THRESHOLD_PX) {
        triggerLoadMore(8)
      }
    },
    [hasMore, triggerLoadMore],
  )

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLDivElement>) => {
      if (!hasMore || loadingMoreRef.current || event.deltaY <= 0) return
      const el = event.currentTarget
      const atBottom = el.scrollHeight <= el.clientHeight + 2
        || el.scrollTop + el.clientHeight >= el.scrollHeight - NEWTAB_WHEEL_BOTTOM_EPSILON_PX
      if (!atBottom) return
      const pull = Math.min(NEWTAB_PULL_MAX_PX, Math.max(6, Math.round(event.deltaY * 0.12)))
      triggerLoadMore(pull)
    },
    [hasMore, triggerLoadMore],
  )

  const handleTouchStart = useCallback(
    (event: TouchEvent<HTMLDivElement>) => {
      if (!hasMore || loadingMoreRef.current) return
      const touch = event.touches[0]
      if (!touch) return
      const el = event.currentTarget
      const atBottom = el.scrollHeight <= el.clientHeight + 2
        || el.scrollTop + el.clientHeight >= el.scrollHeight - NEWTAB_WHEEL_BOTTOM_EPSILON_PX
      touchStartYRef.current = atBottom ? touch.clientY : null
    },
    [hasMore],
  )

  const handleTouchMove = useCallback(
    (event: TouchEvent<HTMLDivElement>) => {
      if (touchStartYRef.current === null || !hasMore || loadingMoreRef.current) return
      const touch = event.touches[0]
      if (!touch) return
      const deltaUp = touchStartYRef.current - touch.clientY
      if (deltaUp <= 0) {
        updatePullOffset(0)
        return
      }
      updatePullOffset(deltaUp * 0.35)
      if (deltaUp >= NEWTAB_TOUCH_TRIGGER_DELTA_PX) {
        touchStartYRef.current = null
        triggerLoadMore(14)
      }
    },
    [hasMore, triggerLoadMore, updatePullOffset],
  )

  const handleTouchEnd = useCallback(() => {
    touchStartYRef.current = null
    if (!loadingMoreRef.current) {
      if (pullOffsetRef.current >= 8 && hasMore) {
        triggerLoadMore(pullOffsetRef.current)
      } else {
        updatePullOffset(0)
      }
    }
  }, [hasMore, triggerLoadMore, updatePullOffset])

  const scrollStyle = pullOffset > 0
    ? ({ '--cxb-pull-offset': `${pullOffset}px` } as CSSProperties)
    : undefined

  return (
    <div
      ref={scrollRef}
      className="cxb-newtab-cards-scroll"
      data-group-scroll="true"
      data-grid-columns={String(columns)}
      data-page-size={String(pageSize)}
      data-loading-more={loadingMore ? 'true' : 'false'}
      data-pulling={pullOffset > 0 ? 'true' : 'false'}
      style={scrollStyle}
      onScroll={handleScroll}
      onWheel={handleWheel}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      <div ref={gridRef} className="cxb-newtab-cards" data-card-grid="true">
        {visibleItems.map((win, index) => renderCard(win, index >= pageSize))}
      </div>
      {hasMore
        ? (
          <div
            className="cxb-newtab-lazy-footer"
            data-lazy-footer="true"
            data-loading={loadingMore ? 'true' : 'false'}
          >
            <div ref={sentinelRef} className="cxb-newtab-lazy-sentinel" data-lazy-sentinel="true" aria-hidden="true" />
            <button
              type="button"
              className="cxb-newtab-lazy-more"
              data-action="load-more-windows"
              disabled={loadingMore}
              onClick={() => triggerLoadMore(6)}
            >
              {loadingMore
                ? (
                  <>
                    <span className="cxb-newtab-pull-dots" aria-hidden="true">
                      <span className="cxb-newtab-pull-dot" />
                      <span className="cxb-newtab-pull-dot" />
                      <span className="cxb-newtab-pull-dot" />
                    </span>
                    <span>{zh ? '正在加载更多…' : 'Loading more…'}</span>
                  </>
                )
                : (
                  <>
                    <ChevronDownIcon size={12} className="cxb-newtab-pull-chevron" />
                    <span>
                      {zh
                        ? `继续下滑加载更多（剩余 ${remaining} 个）`
                        : `Scroll to load more (${remaining} more)`}
                    </span>
                  </>
                )}
            </button>
          </div>
        )
        : null}
    </div>
  )
}
