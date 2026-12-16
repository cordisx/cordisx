import { useMemo, useState } from 'react'
import { Button, Input } from 'cordisx/ui'
import type { BrowserHistoryEntry } from '../types.js'
import { GlobeIcon, HistoryIcon, SearchIcon, TrashIcon, XIcon } from './browser-cdp-icons.js'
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
    <div className="cxb-history-view" data-browser-history-view="true">
      <div className="cxb-history-header">
        <div className="cxb-history-title-wrap">
          <HistoryIcon size={16} />
          <span className="cxb-history-title">{zh ? '历史记录' : 'History'}</span>
        </div>
        <div className="cxb-history-actions">
          <div className="cxb-newtab-search">
            <SearchIcon size={14} className="cxb-newtab-search-icon" />
            <Input
              size="small"
              type="text"
              value={query}
              placeholder={zh ? '搜索历史标题或网址…' : 'Search history…'}
              aria-label={zh ? '搜索历史记录' : 'Search history'}
              onChange={setQuery}
            />
          </div>
          <Button
            size="small"
            variant="secondary"
            disabled={entries.length === 0}
            data-action="clear-browser-history"
            onClick={onClearAll}
          >
            <TrashIcon size={14} />
            <span>{zh ? '清空' : 'Clear'}</span>
          </Button>
        </div>
      </div>

      {filtered.length === 0
        ? (
          <div className="cxb-newtab cxb-newtab--empty">
            <HistoryIcon size={24} className="cxb-newtab-empty-icon" />
            <p className="cxb-newtab-hint">
              {entries.length === 0
                ? (zh ? '暂无 CordisX 浏览历史记录。' : 'No CordisX browsing history yet.')
                : (zh ? '没有匹配的历史记录。' : 'No matching history entries.')}
            </p>
          </div>
        )
        : (
          <div className="cxb-newtab-list">
            {filtered.map(entry => {
              const meta = [entry.deviceLabel, entry.accountLabel].filter(Boolean).join(' · ')
              const timeLabel = formatHistoryRelativeTime(entry.visitedAt, zh)
              return (
                <div key={entry.id} className="cxb-history-row" data-history-entry={entry.id}>
                  <button
                    type="button"
                    className="cxb-history-row-main"
                    onClick={() => onOpenUrl(entry.url)}
                  >
                    {entry.faviconDataUrl
                      ? <img src={entry.faviconDataUrl} alt="" className="cxb-newtab-favicon" />
                      : <GlobeIcon size={16} className="cxb-newtab-row-icon" />}
                    <span className="cxb-newtab-row-copy">
                      <span className="cxb-newtab-row-title">{entry.title}</span>
                      <span className="cxb-newtab-row-url">
                        {formatHostPath(entry.url)}
                        {meta ? ` · ${meta}` : ''}
                      </span>
                    </span>
                    {timeLabel ? <span className="cxb-history-time">{timeLabel}</span> : null}
                  </button>
                  <button
                    type="button"
                    className="cxb-history-remove"
                    aria-label={zh ? `删除 ${entry.title}` : `Remove ${entry.title}`}
                    data-action="remove-history-entry"
                    onClick={() => onRemoveEntry(entry.id)}
                  >
                    <XIcon size={13} />
                  </button>
                </div>
              )
            })}
          </div>
        )}
    </div>
  )
}
