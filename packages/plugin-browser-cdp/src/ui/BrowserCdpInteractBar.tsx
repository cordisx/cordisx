import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input, SidebarSearchBar } from 'cordisx/ui'
import type { PublicOpenBrowserWindow } from '../types.js'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  GlobeIcon,
  GripVerticalIcon,
  MonitorIcon,
  SendIcon,
} from './browser-cdp-icons.js'

const COLLAPSED_STORAGE_KEY = 'cordisx:browser-cdp:newtab-collapsed:v1'
const GROUP_ORDER_STORAGE_KEY = 'cordisx:browser-cdp:newtab-group-order:v1'
const ANON_LABEL_RE = /^(?:anonymous|guest|incognito|default|游客|无痕|匿名)$/iu
const INITIAL_VISIBLE_CARDS = 10
const LOAD_MORE_STEP = 10

interface LazyWindowGridProps {
  readonly items: readonly PublicOpenBrowserWindow[]
  readonly resetKey: string
  readonly zh: boolean
  readonly renderCard: (win: PublicOpenBrowserWindow) => ReactNode
}

function LazyWindowGrid({ items, resetKey, zh, renderCard }: LazyWindowGridProps) {
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_CARDS)
  const scrollRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_CARDS)
  }, [resetKey])

  const hasMore = visibleCount < items.length
  const shown = Math.min(visibleCount, items.length)

  useEffect(() => {
    if (!hasMore || typeof IntersectionObserver === 'undefined') return
    const rootEl = scrollRef.current
    const targetEl = sentinelRef.current
    if (!rootEl || !targetEl) return
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setVisibleCount(prev => Math.min(items.length, prev + LOAD_MORE_STEP))
        }
      },
      { root: rootEl, rootMargin: '80px' },
    )
    observer.observe(targetEl)
    return () => observer.disconnect()
  }, [hasMore, items.length])

  return (
    <div ref={scrollRef} className="cxb-newtab-cards-scroll" data-group-scroll="true">
      <div className="cxb-newtab-cards" data-card-grid="true">
        {items.slice(0, shown).map(renderCard)}
      </div>
      {hasMore
        ? (
          <div className="cxb-newtab-lazy-footer">
            <div ref={sentinelRef} className="cxb-newtab-lazy-sentinel" data-lazy-sentinel="true" aria-hidden="true" />
            <button
              type="button"
              className="cxb-newtab-lazy-more"
              data-action="load-more-windows"
              onClick={() => setVisibleCount(prev => Math.min(items.length, prev + LOAD_MORE_STEP))}
            >
              {zh
                ? `显示更多（已显示 ${shown} / ${items.length}）`
                : `Show more (${shown} / ${items.length})`}
            </button>
          </div>
        )
        : null}
    </div>
  )
}

export interface BrowserCdpNewTabViewProps {
  readonly zh: boolean
  readonly openWindows: readonly PublicOpenBrowserWindow[]
  readonly connecting: boolean
  readonly onAttachWindow: (win: PublicOpenBrowserWindow) => void
  readonly onLoadThumbnail?:
    | ((sessionId: string, targetId?: string) => Promise<{ readonly thumbnailDataUrl?: string | undefined }>)
    | undefined
  readonly onLoadFavicon?:
    | ((sessionId: string, targetId?: string) => Promise<{ readonly faviconDataUrl?: string | undefined }>)
    | undefined
}

function readStoredStringArray(key: string): string[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return []
    const raw = window.localStorage.getItem(key)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function writeStoredStringArray(key: string, values: readonly string[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(key, JSON.stringify(values))
  } catch {
    // Ignore storage errors
  }
}

function formatCleanHost(url: string): string {
  const trimmed = url.trim()
  if (!trimmed || trimmed.toLowerCase() === 'about:blank') return ''
  try {
    const parsed = new URL(trimmed)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
    return `${parsed.host}${path}`
  } catch {
    return trimmed
  }
}

function deriveMonogram(label: string): string {
  const cleaned = label.trim()
  if (!cleaned) return ''
  const words = cleaned.split(/[\s·._-]+/u).filter(Boolean)
  if (words.length >= 2) {
    return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase()
  }
  return cleaned.slice(0, 2).toUpperCase()
}

function reorderList(keys: readonly string[], fromKey: string, toKey: string): string[] {
  if (fromKey === toKey) return [...keys]
  const next = keys.filter(k => k !== fromKey)
  const targetIdx = next.indexOf(toKey)
  if (targetIdx < 0) return [...next, fromKey]
  next.splice(targetIdx, 0, fromKey)
  return next
}

/**
 * Centered 2-path New Browser Tab surface (#1640 + #1651):
 * - Zero redundant heading; sticky centered search input pinned at top, scrollable list below
 * - Collapsible + drag-to-reorder device groups persisted in localStorage
 * - Visual monochrome cards with 16:10 (`84×54`) CDP screenshot thumbnail on left + circular account avatar ONLY on right
 */
export function BrowserCdpNewTabView({
  zh,
  openWindows,
  connecting,
  onAttachWindow,
  onLoadThumbnail,
  onLoadFavicon,
}: BrowserCdpNewTabViewProps) {
  const [filterQuery, setFilterQuery] = useState('')
  const [collapsedIds, setCollapsedIds] = useState<string[]>(() => readStoredStringArray(COLLAPSED_STORAGE_KEY))
  const [collapsedWindowSubgroups, setCollapsedWindowSubgroups] = useState<string[]>([])
  const [groupOrder, setGroupOrder] = useState<string[]>(() => readStoredStringArray(GROUP_ORDER_STORAGE_KEY))
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null)
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({})
  const [favicons, setFavicons] = useState<Record<string, string>>({})
  const attemptedThumbnailKeysRef = useRef<Set<string>>(new Set())
  const attemptedFaviconKeysRef = useRef<Set<string>>(new Set())

  // Lazily fetch cached CDP JPEG thumbnails for session-backed windows missing a thumbnail (no retry loop on miss)
  useEffect(() => {
    if (!onLoadThumbnail) return
    let active = true
    const pending = openWindows.filter(win => {
      const cacheKey = `${win.id}\u0000${win.url}`
      return Boolean(win.sessionId && !win.thumbnailDataUrl && !attemptedThumbnailKeysRef.current.has(cacheKey))
    })
    for (const win of pending.slice(0, 12)) {
      const cacheKey = `${win.id}\u0000${win.url}`
      attemptedThumbnailKeysRef.current.add(cacheKey)
      void onLoadThumbnail(win.sessionId!, win.targetId)
        .then(res => {
          if (!active) {
            attemptedThumbnailKeysRef.current.delete(cacheKey)
            return
          }
          if (res?.thumbnailDataUrl) {
            setThumbnails(prev => (prev[cacheKey] ? prev : { ...prev, [cacheKey]: res.thumbnailDataUrl! }))
          }
        })
        .catch(() => {
          if (!active) attemptedThumbnailKeysRef.current.delete(cacheKey)
        })
    }
    return () => {
      active = false
    }
  }, [onLoadThumbnail, openWindows])

  // Lazily fetch page favicons for session-backed windows missing a favicon (no retry loop on miss)
  useEffect(() => {
    if (!onLoadFavicon) return
    let active = true
    const pending = openWindows.filter(win => {
      const cacheKey = `${win.id}\u0000${win.url}`
      return Boolean(win.sessionId && !win.faviconDataUrl && !attemptedFaviconKeysRef.current.has(cacheKey))
    })
    for (const win of pending.slice(0, 12)) {
      const cacheKey = `${win.id}\u0000${win.url}`
      attemptedFaviconKeysRef.current.add(cacheKey)
      void onLoadFavicon(win.sessionId!, win.targetId)
        .then(res => {
          if (!active) {
            attemptedFaviconKeysRef.current.delete(cacheKey)
            return
          }
          if (res?.faviconDataUrl) {
            setFavicons(prev => (prev[cacheKey] ? prev : { ...prev, [cacheKey]: res.faviconDataUrl! }))
          }
        })
        .catch(() => {
          if (!active) attemptedFaviconKeysRef.current.delete(cacheKey)
        })
    }
    return () => {
      active = false
    }
  }, [onLoadFavicon, openWindows])

  const filtered = useMemo(() => {
    const q = filterQuery.trim().toLowerCase()
    if (!q) return openWindows
    return openWindows.filter(win =>
      win.title.toLowerCase().includes(q)
      || win.url.toLowerCase().includes(q)
      || win.nodeLabel.toLowerCase().includes(q)
      || win.browserName.toLowerCase().includes(q)
      || (win.accountLabel?.toLowerCase().includes(q) ?? false)
    )
  }, [filterQuery, openWindows])

  const groupedByDevice = useMemo(() => {
    const map = new Map<string, { readonly nodeLabel: string; readonly items: PublicOpenBrowserWindow[] }>()
    for (const win of filtered) {
      const groupKey = win.nodeId || win.nodeLabel
      const existing = map.get(groupKey)
      if (existing) {
        existing.items.push(win)
      } else {
        map.set(groupKey, { nodeLabel: win.nodeLabel, items: [win] })
      }
    }
    const groups = [...map.entries()].map(([key, value]) => ({ key, ...value }))
    if (groupOrder.length === 0) return groups
    return [...groups].sort((a, b) => {
      const ai = groupOrder.indexOf(a.key)
      const bi = groupOrder.indexOf(b.key)
      if (ai === -1 && bi === -1) return 0
      if (ai === -1) return 1
      if (bi === -1) return -1
      return ai - bi
    })
  }, [filtered, groupOrder])

  const toggleCollapse = useCallback((groupKey: string) => {
    setCollapsedIds(prev => {
      const next = prev.includes(groupKey) ? prev.filter(id => id !== groupKey) : [...prev, groupKey]
      writeStoredStringArray(COLLAPSED_STORAGE_KEY, next)
      return next
    })
  }, [])

  const handleDropGroup = useCallback(
    (targetKey: string, explicitSource?: string) => {
      const sourceKey = explicitSource || draggingKey
      setDraggingKey(null)
      setDropTargetKey(null)
      if (!sourceKey || sourceKey === targetKey) return
      const currentKeys = groupedByDevice.map(g => g.key)
      const nextOrder = reorderList(currentKeys, sourceKey, targetKey)
      setGroupOrder(nextOrder)
      writeStoredStringArray(GROUP_ORDER_STORAGE_KEY, nextOrder)
    },
    [draggingKey, groupedByDevice],
  )

  if (openWindows.length === 0) {
    return (
      <div className="cxb-newtab cxb-newtab--empty" data-browser-new-tab="true">
        <GlobeIcon size={24} className="cxb-newtab-empty-icon" />
        <p className="cxb-newtab-hint">
          {zh
            ? '在上方地址栏输入网址并回车即可在所选设备上打开新页面；已开启远程调试的设备窗口会自动出现在这里。'
            : 'Enter a URL in the address bar above to open a new page on the selected device; already-open browser windows with remote debugging appear here automatically.'}
        </p>
      </div>
    )
  }

  return (
    <div className="cxb-newtab" data-browser-new-tab="true">
      {/* Universal flush Host SidebarSearchBar (borderless, bottom hairline, 12px inset) */}
      <SidebarSearchBar
        open={true}
        autoFocus={false}
        className="cxb-newtab-search-bar"
        value={filterQuery}
        onChange={setFilterQuery}
        placeholder={zh ? '搜索窗口标题、网址或设备…' : 'Search window title, URL, or device…'}
        aria-label={zh ? '搜索窗口标题、网址或设备' : 'Search window title, URL, or device'}
        clearLabel={zh ? '清除搜索' : 'Clear search'}
      />

      {/* Independently scrollable device-grouped window cards */}
      <div className="cxb-newtab-scroll">
        {groupedByDevice.length === 0
          ? (
            <div className="cxb-newtab-empty-filter">
              {zh ? '没有匹配的已打开窗口' : 'No matching open windows'}
            </div>
          )
          : (
            <div className="cxb-newtab-groups">
              {groupedByDevice.map(group => {
                const collapsed = collapsedIds.includes(group.key)
                const isDropTarget = dropTargetKey === group.key && draggingKey !== group.key
                return (
                  <div
                    key={group.key}
                    className="cxb-newtab-group"
                    data-open-window-device={group.key}
                    data-collapsed={collapsed ? 'true' : 'false'}
                    data-drop-target={isDropTarget ? 'true' : 'false'}
                    draggable
                    onDragStart={event => {
                      setDraggingKey(group.key)
                      event.dataTransfer?.setData('text/plain', group.key)
                      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragOver={event => {
                      event.preventDefault()
                      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                      if (dropTargetKey !== group.key) setDropTargetKey(group.key)
                    }}
                    onDragLeave={() => {
                      if (dropTargetKey === group.key) setDropTargetKey(null)
                    }}
                    onDrop={event => {
                      event.preventDefault()
                      const transferred = event.dataTransfer?.getData('text/plain') || undefined
                      handleDropGroup(group.key, transferred)
                    }}
                    onDragEnd={() => {
                      setDraggingKey(null)
                      setDropTargetKey(null)
                    }}
                  >
                    <div className="cxb-newtab-group-head">
                      <span
                        className="cxb-newtab-drag-handle"
                        aria-hidden="true"
                        title={zh ? '拖拽排序设备分组' : 'Drag to reorder device group'}
                      >
                        <GripVerticalIcon size={13} />
                      </span>
                      <button
                        type="button"
                        className="cxb-newtab-group-toggle"
                        aria-expanded={!collapsed}
                        data-action="toggle-device-group"
                        data-group-key={group.key}
                        onClick={() => toggleCollapse(group.key)}
                      >
                        {collapsed ? <ChevronRightIcon size={13} /> : <ChevronDownIcon size={13} />}
                        <MonitorIcon size={13} />
                        <span className="cxb-newtab-group-name">{group.nodeLabel}</span>
                        <span className="cxb-newtab-group-count">{group.items.length}</span>
                      </button>
                    </div>

                    {!collapsed
                      ? (() => {
                        const renderWindowCard = (win: PublicOpenBrowserWindow) => {
                          const cacheKey = `${win.id}\u0000${win.url}`
                          const domain = formatCleanHost(win.url)
                          const thumbSrc = win.thumbnailDataUrl ?? thumbnails[cacheKey]
                          const faviconSrc = win.faviconDataUrl ?? favicons[cacheKey]
                          const hasAccount = !win.incognito
                            && Boolean(
                              win.accountAvatarUrl
                                || (win.accountLabel && !ANON_LABEL_RE.test(win.accountLabel.trim())),
                            )
                          const avatarTitle = win.accountLabel?.trim() || (zh ? '已登录账号' : 'Account')
                          const monogram = hasAccount && !win.accountAvatarUrl ? deriveMonogram(avatarTitle) : ''
                          return (
                            <button
                              key={win.id}
                              type="button"
                              className="cxb-newtab-card"
                              disabled={connecting}
                              data-open-window-item={win.id}
                              onClick={() => onAttachWindow(win)}
                            >
                              {/* Left: 16:10 (84×54) CDP screenshot thumbnail or subtle skeleton fallback */}
                              <span className="cxb-newtab-thumb" data-has-thumb={thumbSrc ? 'true' : 'false'}>
                                {thumbSrc
                                  ? <img src={thumbSrc} alt="" className="cxb-newtab-thumb-img" />
                                  : (
                                    <span className="cxb-newtab-thumb-fallback">
                                      {faviconSrc
                                        ? <img src={faviconSrc} alt="" className="cxb-newtab-thumb-icon" />
                                        : <GlobeIcon size={16} className="cxb-newtab-row-icon" />}
                                    </span>
                                  )}
                              </span>

                              {/* Center: Favicon + 1-line title + 1-line muted domain */}
                              <span className="cxb-newtab-card-body">
                                <span className="cxb-newtab-card-title-row">
                                  {faviconSrc
                                    ? <img src={faviconSrc} alt="" className="cxb-newtab-favicon" />
                                    : <GlobeIcon size={14} className="cxb-newtab-row-icon" />}
                                  <span className="cxb-newtab-row-title">{win.title}</span>
                                </span>
                                {domain ? <span className="cxb-newtab-row-url">{domain}</span> : null}
                              </span>

                              {/* Right: Circular Account Avatar ONLY (omitted for incognito/anonymous) */}
                              {hasAccount
                                ? (
                                  <span
                                    className="cxb-newtab-avatar"
                                    title={avatarTitle}
                                    data-account-avatar="true"
                                  >
                                    {win.accountAvatarUrl
                                      ? (
                                        <img
                                          src={win.accountAvatarUrl}
                                          alt={avatarTitle}
                                          className="cxb-newtab-avatar-img"
                                        />
                                      )
                                      : <span>{monogram}</span>}
                                  </span>
                                )
                                : null}
                            </button>
                          )
                        }

                        const winOrdinals = new Map<number, number>()
                        for (const win of group.items) {
                          if (typeof win.browserWindowId === 'number' && !winOrdinals.has(win.browserWindowId)) {
                            winOrdinals.set(win.browserWindowId, winOrdinals.size + 1)
                          }
                        }

                        if (winOrdinals.size < 2) {
                          return (
                            <LazyWindowGrid
                              items={group.items}
                              resetKey={`${group.key}|${filterQuery}`}
                              zh={zh}
                              renderCard={renderWindowCard}
                            />
                          )
                        }

                        const byWindow = new Map<number, PublicOpenBrowserWindow[]>()
                        const ungrouped: PublicOpenBrowserWindow[] = []
                        for (const win of group.items) {
                          if (typeof win.browserWindowId === 'number') {
                            const list = byWindow.get(win.browserWindowId)
                            if (list) list.push(win)
                            else byWindow.set(win.browserWindowId, [win])
                          } else {
                            ungrouped.push(win)
                          }
                        }

                        return (
                          <div className="cxb-newtab-window-groups">
                            {[...winOrdinals.entries()].map(([windowId, ordinal]) => {
                              const items = byWindow.get(windowId) ?? []
                              const subKey = `${group.key}:window:${windowId}`
                              const subCollapsed = collapsedWindowSubgroups.includes(subKey)
                              const label = zh ? `窗口 ${ordinal}` : `Window ${ordinal}`
                              return (
                                <div
                                  key={subKey}
                                  className="cxb-newtab-window-subgroup"
                                  data-window-subgroup={`window:${windowId}`}
                                  data-collapsed={subCollapsed ? 'true' : 'false'}
                                >
                                  <button
                                    type="button"
                                    className="cxb-newtab-window-subhead"
                                    aria-expanded={!subCollapsed}
                                    data-action="toggle-window-subgroup"
                                    data-subgroup-key={subKey}
                                    onClick={() =>
                                      setCollapsedWindowSubgroups(prev =>
                                        prev.includes(subKey) ? prev.filter(k => k !== subKey) : [...prev, subKey]
                                      )}
                                  >
                                    {subCollapsed ? <ChevronRightIcon size={12} /> : <ChevronDownIcon size={12} />}
                                    <span>{label}</span>
                                    <span className="cxb-newtab-group-count">{items.length}</span>
                                  </button>
                                  {!subCollapsed
                                    ? (
                                      <div className="cxb-newtab-window-rail">
                                        <LazyWindowGrid
                                          items={items}
                                          resetKey={`${subKey}|${filterQuery}`}
                                          zh={zh}
                                          renderCard={renderWindowCard}
                                        />
                                      </div>
                                    )
                                    : null}
                                </div>
                              )
                            })}
                            {ungrouped.length > 0
                              ? (
                                <LazyWindowGrid
                                  items={ungrouped}
                                  resetKey={`${group.key}:ungrouped|${filterQuery}`}
                                  zh={zh}
                                  renderCard={renderWindowCard}
                                />
                              )
                              : null}
                          </div>
                        )
                      })()
                      : null}
                  </div>
                )
              })}
            </div>
          )}
      </div>
    </div>
  )
}

export interface BrowserCdpInteractBarProps {
  readonly zh: boolean
  readonly quickText: string
  readonly onQuickTextChange: (value: string) => void
  readonly onSendQuickText: () => void
  readonly onPressKey: (key: 'Enter' | 'Escape') => void
}

export function BrowserCdpInteractBar({
  zh,
  quickText,
  onQuickTextChange,
  onSendQuickText,
  onPressKey,
}: BrowserCdpInteractBarProps) {
  return (
    <div className="cxb-interact-bar" data-light-interact-bar="true">
      <Input
        size="small"
        type="text"
        className="cxb-url-input"
        value={quickText}
        placeholder={zh
          ? '轻输入文本（通过 Input.insertText 发送到当前焦点）…'
          : 'Insert simple text via Input.insertText…'}
        aria-label={zh ? '轻输入文本' : 'Quick text input'}
        onChange={onQuickTextChange}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            onSendQuickText()
          }
        }}
      />
      <Button size="small" variant="secondary" disabled={!quickText} onClick={onSendQuickText}>
        <SendIcon size={16} />
        <span>{zh ? '输入' : 'Insert'}</span>
      </Button>
      <Button size="small" variant="secondary" onClick={() => onPressKey('Enter')}>
        Enter
      </Button>
      <Button size="small" variant="secondary" onClick={() => onPressKey('Escape')}>
        Esc
      </Button>
    </div>
  )
}
