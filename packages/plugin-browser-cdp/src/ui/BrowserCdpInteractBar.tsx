import { useMemo, useState } from 'react'
import { Button, Input } from 'cordisx/ui'
import type { PublicOpenBrowserWindow } from '../types.js'
import { GlobeIcon, MonitorIcon, SearchIcon, SendIcon } from './browser-cdp-icons.js'

export interface BrowserCdpNewTabViewProps {
  readonly zh: boolean
  readonly openWindows: readonly PublicOpenBrowserWindow[]
  readonly connecting: boolean
  readonly onAttachWindow: (win: PublicOpenBrowserWindow) => void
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

/**
 * Calm 2-path New Browser Tab surface:
 * - Path 1: Type any URL directly in the address bar above & press Enter (opens on the selected Account + Device).
 * - Path 2: 1-click direct attach to already-open browser windows/pages grouped by Device (zero manual discovery button).
 */
export function BrowserCdpNewTabView({
  zh,
  openWindows,
  connecting,
  onAttachWindow,
}: BrowserCdpNewTabViewProps) {
  const [filterQuery, setFilterQuery] = useState('')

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
    return [...map.entries()].map(([key, value]) => ({ key, ...value }))
  }, [filtered])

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
      <div className="cxb-newtab-header">
        <span className="cxb-newtab-heading">{zh ? '已打开的窗口' : 'Open browser windows'}</span>
        {openWindows.length > 3
          ? (
            <div className="cxb-newtab-search">
              <SearchIcon size={14} className="cxb-newtab-search-icon" />
              <Input
                size="small"
                type="text"
                value={filterQuery}
                placeholder={zh ? '搜索窗口、网址或设备…' : 'Search windows, URLs, devices…'}
                aria-label={zh ? '搜索已打开的窗口' : 'Search open windows'}
                onChange={setFilterQuery}
              />
            </div>
          )
          : null}
      </div>

      <div className="cxb-newtab-groups">
        {groupedByDevice.map(group => (
          <div key={group.key} className="cxb-newtab-group" data-open-window-device={group.key}>
            <div className="cxb-newtab-device-label">
              <MonitorIcon size={13} />
              <span>{group.nodeLabel}</span>
            </div>
            <div className="cxb-newtab-list">
              {group.items.map(win => {
                const domain = formatCleanHost(win.url)
                const badge = win.accountLabel
                  ? `${win.browserName} · ${win.accountLabel}`
                  : win.browserName
                return (
                  <button
                    key={win.id}
                    type="button"
                    className="cxb-newtab-row"
                    disabled={connecting}
                    data-open-window-item={win.id}
                    onClick={() => onAttachWindow(win)}
                  >
                    {win.faviconDataUrl
                      ? <img src={win.faviconDataUrl} alt="" className="cxb-newtab-favicon" />
                      : <GlobeIcon size={16} className="cxb-newtab-row-icon" />}
                    <span className="cxb-newtab-row-copy">
                      <span className="cxb-newtab-row-title">{win.title}</span>
                      {domain ? <span className="cxb-newtab-row-url">{domain}</span> : null}
                    </span>
                    <span className="cxb-newtab-row-badge">{badge}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ))}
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
