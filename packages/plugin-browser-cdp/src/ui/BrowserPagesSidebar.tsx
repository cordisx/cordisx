import {
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  GlobeIcon,
  PanelLeftIcon,
  PlusIcon,
  ZoomIcon,
} from './browser-cdp-icons.js'
import type { BrowserScopedPageItem } from './BrowserManageSubViews.js'

export type BrowserPagesSidebarMode = 'expanded' | 'compact' | 'hidden'

export const PAGES_SIDEBAR_MODE_STORAGE_KEY = 'cordisx:browser-cdp:pages-sidebar-mode:v1'
export const COMPACT_HOVER_OPEN_DELAY_MS = 240
export const COMPACT_HOVER_CLOSE_DELAY_MS = 150

export function loadPagesSidebarMode(): BrowserPagesSidebarMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'compact'
    const raw = window.localStorage.getItem(PAGES_SIDEBAR_MODE_STORAGE_KEY)
    if (raw === 'expanded' || raw === 'compact' || raw === 'hidden') return raw
  } catch {
    // Ignore storage read failures
  }
  return 'compact'
}

export function savePagesSidebarMode(mode: BrowserPagesSidebarMode): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(PAGES_SIDEBAR_MODE_STORAGE_KEY, mode)
  } catch {
    // Ignore storage write failures
  }
}

export interface BrowserPagesSidebarProps {
  readonly zh: boolean
  readonly mode: BrowserPagesSidebarMode
  readonly pages: readonly BrowserScopedPageItem[]
  readonly activePageId?: string | undefined
  readonly onModeChange: (next: BrowserPagesSidebarMode) => void
  readonly onSelectPage: (page: BrowserScopedPageItem) => void
  readonly onClosePage?: ((page: BrowserScopedPageItem) => void) | undefined
  readonly onNewPage: () => void
}

interface WindowPageGroup {
  readonly key: string
  readonly ordinal: number
  readonly title: string
  readonly pages: readonly BrowserScopedPageItem[]
}

/**
 * 3-mode Chrome-style vertical tab sidebar on the left edge of `BrowserCdpPane`:
 * - `expanded` (212px docked beside canvas)
 * - `compact` (48px fixed outer rail = 8px inset + 32px icon column + 8px inset, aligning
 *   every 16px leading icon on the exact canonical 16.0px left axis / 24.0px centerline of the
 *   toolbar icon above; hovering/focusing overlays smoothly to 212px WITHOUT squeezing canvas
 *   or shifting icons!)
 * - `hidden` (0px — re-openable via top-right `更多选项` menu)
 */
export function BrowserPagesSidebar({
  zh,
  mode,
  pages,
  activePageId,
  onModeChange,
  onSelectPage,
  onClosePage,
  onNewPage,
}: BrowserPagesSidebarProps) {
  const [query, setQuery] = useState('')
  const [collapsedWindows, setCollapsedWindows] = useState<readonly string[]>([])
  const [hovered, setHovered] = useState(false)
  const [searchFocused, setSearchFocused] = useState(false)
  const [keyboardFocused, setKeyboardFocused] = useState(false)
  const searchWrapRef = useRef<HTMLDivElement>(null)
  const pointerActiveRef = useRef(false)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clearHoverTimers = () => {
    if (openTimerRef.current !== undefined) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = undefined
    }
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
  }

  useEffect(() => {
    if (mode !== 'compact') {
      clearHoverTimers()
      setHovered(false)
      setSearchFocused(false)
      setKeyboardFocused(false)
    }
    return () => {
      clearHoverTimers()
    }
  }, [mode])

  const filteredPages = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return pages
    return pages.filter(p => p.title.toLowerCase().includes(q) || p.url.toLowerCase().includes(q))
  }, [pages, query])

  const windowGrouping = useMemo(() => {
    const ordinals = new Map<number, number>()
    for (const page of pages) {
      if (typeof page.browserWindowId === 'number' && !ordinals.has(page.browserWindowId)) {
        ordinals.set(page.browserWindowId, ordinals.size + 1)
      }
    }
    if (ordinals.size < 2) {
      return { grouped: false as const, groups: [] as readonly WindowPageGroup[], ungrouped: filteredPages }
    }

    const byWindow = new Map<number, BrowserScopedPageItem[]>()
    const ungrouped: BrowserScopedPageItem[] = []
    for (const page of filteredPages) {
      if (typeof page.browserWindowId === 'number' && ordinals.has(page.browserWindowId)) {
        const list = byWindow.get(page.browserWindowId)
        if (list) list.push(page)
        else byWindow.set(page.browserWindowId, [page])
      } else {
        ungrouped.push(page)
      }
    }

    const groups: WindowPageGroup[] = []
    for (const [windowId, ordinal] of ordinals.entries()) {
      const items = byWindow.get(windowId)
      if (!items || items.length === 0) continue
      groups.push({
        key: `window:${windowId}`,
        ordinal,
        title: zh ? `窗口 ${ordinal}` : `Window ${ordinal}`,
        pages: items,
      })
    }
    return { grouped: true as const, groups, ungrouped }
  }, [filteredPages, pages, zh])

  if (mode === 'hidden') return null

  const isCompact = mode === 'compact'
  const isHoverExpanded = isCompact && (hovered || searchFocused || keyboardFocused)
  const showFullContent = !isCompact || isHoverExpanded

  const handlePanelMouseEnter = (event: ReactMouseEvent<HTMLElement>) => {
    if (!isCompact) return
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
    if (hovered) return
    // Do not pop open while dragging a splitter or holding a mouse button down.
    if (event.buttons !== 0) return
    if (openTimerRef.current !== undefined) return
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = undefined
      setHovered(true)
    }, COMPACT_HOVER_OPEN_DELAY_MS)
  }

  const handlePanelMouseLeave = () => {
    if (openTimerRef.current !== undefined) {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = undefined
    }
    if (!hovered) return
    if (closeTimerRef.current !== undefined) {
      clearTimeout(closeTimerRef.current)
    }
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = undefined
      setHovered(false)
    }, COMPACT_HOVER_CLOSE_DELAY_MS)
  }

  const handlePanelFocus = (event: ReactFocusEvent<HTMLElement>) => {
    if (!isCompact) return
    if (pointerActiveRef.current) return
    let focusVisible = false
    try {
      focusVisible = event.target instanceof HTMLElement && event.target.matches(':focus-visible')
    } catch {
      focusVisible = false
    }
    if (focusVisible) {
      clearHoverTimers()
      setKeyboardFocused(true)
    }
  }

  const handlePanelBlur = (event: ReactFocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      pointerActiveRef.current = false
      setKeyboardFocused(false)
    }
  }

  const toggleWindowGroup = (key: string) => {
    setCollapsedWindows(prev => (prev.includes(key) ? prev.filter(item => item !== key) : [...prev, key]))
  }

  const focusSearchInput = () => {
    window.requestAnimationFrame(() => {
      const input = searchWrapRef.current?.querySelector('input')
      input?.focus()
    })
  }

  const handleCompactSearchClick = () => {
    onModeChange('expanded')
    setSearchFocused(true)
    focusSearchInput()
  }

  const renderPageRow = (page: BrowserScopedPageItem) => {
    const selected = activePageId ? page.id === activePageId : Boolean(page.active)
    const canClose = Boolean(onClosePage && page.sessionId && page.targetId)
    const tooltip = page.url && page.url !== 'about:blank' ? `${page.title}\n${page.url}` : page.title
    return (
      <div
        key={page.id}
        className="cxb-vtab-row"
        data-selected={selected ? 'true' : 'false'}
      >
        <button
          type="button"
          className="cxb-vtab-row-main"
          aria-current={selected ? 'page' : undefined}
          data-page-option={page.id}
          data-selected={selected ? 'true' : 'false'}
          title={tooltip}
          onClick={() => onSelectPage(page)}
        >
          {page.faviconDataUrl
            ? <img src={page.faviconDataUrl} alt="" className="cxb-vtab-favicon" />
            : <GlobeIcon size={16} className="cxb-vtab-fallback-icon" />}
          <span className="cxb-vtab-label">{page.title}</span>
        </button>
        {canClose
          ? (
            <button
              type="button"
              className="cxb-vtab-close"
              aria-label={zh ? `关闭 ${page.title}` : `Close ${page.title}`}
              title={zh ? '关闭页面' : 'Close page'}
              data-action="close-page-option"
              data-page-id={page.id}
              onMouseDown={event => {
                event.stopPropagation()
              }}
              onClick={event => {
                event.preventDefault()
                event.stopPropagation()
                onClosePage?.(page)
              }}
            >
              <CloseIcon size={12} />
            </button>
          )
          : null}
      </div>
    )
  }

  return (
    <div
      className="cxb-pages-rail"
      data-browser-pages-sidebar="true"
      data-sidebar-mode={mode}
    >
      <aside
        className="cxb-pages-rail-panel"
        aria-label={zh ? '页面标签栏' : 'Browser tabs sidebar'}
        data-pages-rail-panel="true"
        data-sidebar-mode={mode}
        data-hover-expanded={isHoverExpanded ? 'true' : 'false'}
        onMouseDownCapture={() => {
          pointerActiveRef.current = true
          setKeyboardFocused(false)
        }}
        onKeyDownCapture={() => {
          pointerActiveRef.current = false
        }}
        onMouseEnter={handlePanelMouseEnter}
        onMouseLeave={handlePanelMouseLeave}
        onFocus={handlePanelFocus}
        onBlur={handlePanelBlur}
        onKeyUp={event => {
          if (isCompact && event.key === 'Tab') {
            pointerActiveRef.current = false
            clearHoverTimers()
            setKeyboardFocused(true)
          }
        }}
      >
        <div className="cxb-pages-sidebar-head" data-sidebar-head-rows="2">
          <div className="cxb-pages-sidebar-head-row" data-sidebar-head-row="toggle">
            <button
              type="button"
              className="cxb-vtab-head-toggle"
              aria-label={isCompact
                ? (zh ? '展开标签侧边栏' : 'Expand tabs sidebar')
                : (zh ? '压缩标签侧边栏' : 'Collapse to compact rail')}
              title={isCompact
                ? (zh ? '固定展开侧边栏' : 'Pin expanded sidebar')
                : (zh ? '收起为窄轨' : 'Collapse to compact rail')}
              data-action={isCompact ? 'toggle-sidebar-expand' : 'toggle-sidebar-compact'}
              onClick={() => {
                clearHoverTimers()
                setHovered(false)
                setSearchFocused(false)
                setKeyboardFocused(false)
                onModeChange(isCompact ? 'expanded' : 'compact')
              }}
            >
              <PanelLeftIcon size={16} />
              <span className="cxb-vtab-head-label">
                {isCompact
                  ? (zh ? '固定展开' : 'Pin expanded')
                  : (zh ? '收起为窄轨' : 'Collapse rail')}
              </span>
            </button>
          </div>

          <div className="cxb-pages-sidebar-head-row" data-sidebar-head-row="search">
            {showFullContent
              ? (
                <div
                  ref={searchWrapRef}
                  className="cxb-pages-sidebar-search cxb-vtab-search-input"
                  onFocus={() => setSearchFocused(true)}
                  onBlur={event => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setSearchFocused(false)
                    }
                  }}
                >
                  <ZoomIcon size={16} className="cxb-vtab-search-icon" />
                  <input
                    type="text"
                    className="cxb-vtab-search-field"
                    value={query}
                    placeholder={zh ? '搜索标签页…' : 'Search tabs…'}
                    aria-label={zh ? '搜索标签页' : 'Search tabs'}
                    data-action="filter-pages-input"
                    onChange={event => setQuery(event.target.value)}
                  />
                  {query
                    ? (
                      <button
                        type="button"
                        className="cxb-vtab-search-clear"
                        aria-label={zh ? '清除搜索' : 'Clear search'}
                        onClick={() => setQuery('')}
                      >
                        <CloseIcon size={12} />
                      </button>
                    )
                    : null}
                </div>
              )
              : (
                <button
                  type="button"
                  className="cxb-vtab-icon-btn"
                  aria-label={zh ? '搜索标签页' : 'Search tabs'}
                  title={zh ? '搜索标签页' : 'Search tabs'}
                  data-action="sidebar-compact-search"
                  onClick={handleCompactSearchClick}
                >
                  <ZoomIcon size={16} />
                </button>
              )}
          </div>
        </div>

        <div className="cxb-pages-sidebar-scroll" data-pages-sidebar-list="true">
          {pages.length === 0
            ? (
              showFullContent
                ? <div className="cxb-vtab-empty">{zh ? '暂无已打开的页面' : 'No open pages'}</div>
                : null
            )
            : filteredPages.length === 0
            ? (
              showFullContent
                ? <div className="cxb-vtab-empty">{zh ? '没有匹配的页面' : 'No matching tabs'}</div>
                : null
            )
            : windowGrouping.grouped
            ? (
              <>
                {windowGrouping.groups.map(group => {
                  const collapsed = collapsedWindows.includes(group.key)
                  return (
                    <div
                      key={group.key}
                      className="cxb-vtab-group"
                      data-page-window-group={group.key}
                      data-collapsed={collapsed ? 'true' : 'false'}
                    >
                      <button
                        type="button"
                        className="cxb-vtab-group-head"
                        aria-expanded={!collapsed}
                        title={group.title}
                        data-action="toggle-page-window-group"
                        data-window-group-key={group.key}
                        onClick={() => toggleWindowGroup(group.key)}
                      >
                        {collapsed ? <ChevronRightIcon size={12} /> : <ChevronDownIcon size={12} />}
                        {showFullContent
                          ? (
                            <>
                              <span className="cxb-vtab-group-title">{group.title}</span>
                              <span className="cxb-vtab-group-count">{group.pages.length}</span>
                            </>
                          )
                          : <span className="cxb-vtab-group-compact-badge">{group.ordinal}</span>}
                      </button>
                      {!collapsed
                        ? <div className="cxb-vtab-group-list">{group.pages.map(renderPageRow)}</div>
                        : null}
                    </div>
                  )
                })}
                {windowGrouping.ungrouped.map(renderPageRow)}
              </>
            )
            : filteredPages.map(renderPageRow)}
        </div>

        <div className="cxb-pages-sidebar-foot">
          <button
            type="button"
            className="cxb-pages-sidebar-new"
            aria-label={zh ? '新建页面' : 'New tab'}
            title={zh ? '新建页面' : 'New tab'}
            data-action="sidebar-new-page"
            onClick={onNewPage}
          >
            <PlusIcon size={16} />
            <span className="cxb-pages-sidebar-new-label">{zh ? '新建页面' : 'New tab'}</span>
          </button>
        </div>
      </aside>
    </div>
  )
}
