import { useMemo, useState } from 'react'
import { EmptyState, FilterToolbar, IconButton, SearchField } from 'cordisx/ui'
import type { BrowserHistoryEntry } from '../types.js'
import { GlobeIcon, TrashIcon, XIcon } from './browser-cdp-icons.js'
import { formatHistoryRelativeTime } from './browser-history-store.js'

export interface BrowserCdpHistoryViewProps {
  readonly zh: boolean
  readonly entries: readonly BrowserHistoryEntry[]
  readonly onOpenUrl: (url: string) => void
  readonly onRemoveEntry: (id: string) => void
  readonly onClearAll: () => void
}

function formatHostPath(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
    return `${parsed.host}${path}`
  } catch {
    return url
  }
}

/**
 * Searchable in-tab CordisX browsing history page (`params: { view: 'history' }`).
 */
export function BrowserCdpHistoryView({
  zh,
  entries,
  onOpenUrl,
  onRemoveEntry,
  onClearAll,
}: BrowserCdpHistoryViewProps) {
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return entries
    return entries.filter(entry =>
      entry.title.toLowerCase().includes(q)
      || entry.url.toLowerCase().includes(q)
      || (entry.deviceLabel?.toLowerCase().includes(q) ?? false)
      || (entry.accountLabel?.toLowerCase().includes(q) ?? false)
    )
  }, [entries, query])

  return (
    <div
      className="cxb-history-view cxr-page cxr-settings-column cxr-settings-column--browse"
      data-browser-history-view="true"
    >
      <FilterToolbar
        className="cxb-filter-toolbar"
        aria-label={zh ? '搜索历史记录' : 'Search history'}
        search={
          <SearchField
            value={query}
            onChange={setQuery}
            clearable
            clearLabel={zh ? '清空搜索' : 'Clear search'}
            placeholder={zh ? '搜索历史标题或网址…' : 'Search history…'}
            aria-label={zh ? '搜索历史记录' : 'Search history'}
          />
        }
        actions={
          <IconButton
            size="medium"
            tone="danger"
            icon={<TrashIcon size={16} />}
            label={zh ? '清空历史记录' : 'Clear history'}
            disabled={entries.length === 0}
            data-action="clear-browser-history"
            onClick={onClearAll}
          />
        }
      />

      {filtered.length === 0
        ? (
          <div className="cxb-list">
            <EmptyState
              title={entries.length === 0
                ? (zh ? '暂无 CordisX 浏览历史记录' : 'No CordisX browsing history yet')
                : (zh ? '没有匹配的历史记录' : 'No matching history entries')}
              description={entries.length === 0
                ? (zh ? '在右侧浏览器中访问的网页会自动记录在此处。' : 'Pages opened in the browser pane appear here.')
                : (zh ? '尝试更换关键词重新搜索。' : 'Try a different search keyword.')}
            />
          </div>
        )
        : (
          <div className="cxb-list" role="list" aria-label={zh ? '浏览历史列表' : 'Browsing history'}>
            {filtered.map(entry => {
              const meta = [entry.deviceLabel, entry.accountLabel].filter(Boolean).join(' · ')
              const timeLabel = formatHistoryRelativeTime(entry.visitedAt, zh)
              return (
                <div key={entry.id} role="listitem" className="cxb-history-row" data-history-entry={entry.id}>
                  <button
                    type="button"
                    className="cxb-history-row-main"
                    onClick={() => onOpenUrl(entry.url)}
                  >
                    {entry.faviconDataUrl
                      ? <img src={entry.faviconDataUrl} alt="" className="cxb-newtab-favicon" />
                      : <GlobeIcon size={16} className="cxb-newtab-row-icon" />}
                    <span className="cxb-newtab-row-copy">
                      <span className="cxb-history-row-title">{entry.title}</span>
                      <span className="cxb-history-row-url">
                        {formatHostPath(entry.url)}
                        {meta ? ` · ${meta}` : ''}
                      </span>
                    </span>
                    {timeLabel ? <span className="cxb-history-time">{timeLabel}</span> : null}
                  </button>
                  <IconButton
                    size="medium"
                    className="cxb-history-remove"
                    icon={<XIcon size={14} />}
                    label={zh ? `删除 ${entry.title}` : `Remove ${entry.title}`}
                    data-action="remove-history-entry"
                    onClick={() => onRemoveEntry(entry.id)}
                  />
                </div>
              )
            })}
          </div>
        )}
    </div>
  )
}
