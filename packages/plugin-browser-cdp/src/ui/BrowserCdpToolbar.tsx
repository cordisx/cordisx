import { useState } from 'react'
import { Button, IconButton, Input, Popover, Select, StatusBadge, Switch } from 'cordisx/ui'
import type { PublicBrowserProfile, PublicBrowserSessionSummary, PublicDiscoveredChromeEndpoint } from '../types.js'
import {
  ActionEffectsIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CloseIcon,
  CommentIcon,
  GlobeIcon,
  PlayIcon,
  RadarIcon,
  ReloadIcon,
  SettingsIcon,
} from './browser-cdp-icons.js'

export interface BrowserCdpToolbarProps {
  readonly zh: boolean
  readonly profiles: readonly PublicBrowserProfile[]
  readonly discovered: readonly PublicDiscoveredChromeEndpoint[]
  readonly selectedSource: string
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly urlInput: string
  readonly connecting: boolean
  readonly discovering: boolean
  readonly mode: 'review' | 'interact'
  readonly showEffects: boolean
  readonly onSelectSource: (source: string) => void
  readonly onDiscoverLocal: () => void
  readonly onConnect: () => void
  readonly onDisconnect: () => void
  readonly onNavigate: (action: 'goto' | 'back' | 'forward' | 'reload', url?: string) => void
  readonly onUrlInputChange: (value: string) => void
  readonly onModeChange: (mode: 'review' | 'interact') => void
  readonly onToggleEffects: () => void
}

/**
 * Minimalist single-row monochrome toolbar for `BrowserCdpPane` built 100% with `cordisx/ui`:
 * - Far left: Browser instance button (with live status dot + quick instance popover), Back, Forward, Reload
 * - Center: Flexible URL `Input`
 * - Far right: Single Annotate mode toggle `IconButton` (default OFF = operate mode) + Settings `Popover`
 */
export function BrowserCdpToolbar({
  zh,
  profiles,
  discovered,
  selectedSource,
  session,
  urlInput,
  connecting,
  discovering,
  mode,
  showEffects,
  onSelectSource,
  onDiscoverLocal,
  onConnect,
  onDisconnect,
  onNavigate,
  onUrlInputChange,
  onModeChange,
  onToggleEffects,
}: BrowserCdpToolbarProps) {
  const [instanceOpen, setInstanceOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const sourceOptions = [
    ...discovered.map(ep => ({ value: `discovered:${ep.id}`, label: ep.label })),
    ...profiles.map(profile => ({ value: `profile:${profile.id}`, label: profile.name })),
  ]
  const activeSourceLabel = session?.profileName
    ?? sourceOptions.find(option => option.value === selectedSource)?.label
    ?? (zh ? '未选择浏览器实例' : 'No browser selected')

  const isAnnotating = mode === 'review'

  const renderInstanceControls = (closeMenu: () => void) => (
    <div className="cxb-menu-section">
      <div className="cxb-menu-header">
        <span className="cxb-menu-title">
          <GlobeIcon size={13} />
          <span>{zh ? '浏览器实例' : 'Browser instance'}</span>
        </span>
        <StatusBadge tone={session ? 'success' : 'neutral'}>
          {session ? (zh ? '已连接' : 'Connected') : (zh ? '未连接' : 'Idle')}
        </StatusBadge>
      </div>
      <Select
        className="cxb-menu-select"
        density="compact"
        prefixIcon={<GlobeIcon size={13} />}
        aria-label={zh ? '选择浏览器配置或实例' : 'Select browser profile or endpoint'}
        placeholder={zh ? '选择浏览器实例…' : 'Select browser…'}
        data-select-id="browser-profile"
        value={selectedSource}
        options={sourceOptions}
        disabled={sourceOptions.length === 0}
        onChange={onSelectSource}
      />
      <div className="cxb-menu-actions">
        <Button
          size="small"
          variant="secondary"
          disabled={discovering}
          data-action="discover-local"
          onClick={onDiscoverLocal}
        >
          <RadarIcon size={13} />
          <span>{zh ? '自动发现 Chrome' : 'Auto-discover'}</span>
        </Button>
        {session
          ? (
            <Button
              size="small"
              variant="danger"
              data-action="disconnect-session"
              onClick={() => {
                onDisconnect()
                closeMenu()
              }}
            >
              <CloseIcon size={13} />
              <span>{zh ? '断开会话' : 'Disconnect'}</span>
            </Button>
          )
          : (
            <Button
              size="small"
              variant="primary"
              disabled={connecting || !selectedSource}
              data-action="connect-session"
              onClick={() => {
                onConnect()
                closeMenu()
              }}
            >
              <PlayIcon size={13} />
              <span>{zh ? '连接 / 启动' : 'Connect'}</span>
            </Button>
          )}
      </div>
    </div>
  )

  return (
    <div
      className="cxb-toolbar"
      role="toolbar"
      aria-label={zh ? '浏览器工具栏' : 'Browser toolbar'}
      data-single-row-toolbar="true"
    >
      <div className="cxb-toolbar-cluster">
        <Popover
          open={instanceOpen}
          onOpenChange={open => {
            setInstanceOpen(open)
            if (open) setSettingsOpen(false)
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '浏览器实例菜单' : 'Browser instance menu'}
          className="cxb-popover-panel"
          trigger={
            <IconButton
              icon={<GlobeIcon size={15} />}
              label={zh ? '浏览器实例' : 'Browser instance'}
              description={activeSourceLabel}
              statusDot={session ? 'connected' : 'idle'}
              aria-haspopup="dialog"
              aria-expanded={instanceOpen}
              data-action="browser-instance-menu"
              onClick={() => setInstanceOpen(open => !open)}
            />
          }
          content={
            <div className="cxb-menu" data-browser-instance-popover="true">
              {renderInstanceControls(() => setInstanceOpen(false))}
            </div>
          }
        />

        <IconButton
          icon={<ArrowLeftIcon size={14} />}
          label={zh ? '后退' : 'Back'}
          disabled={!session}
          data-action="nav-back"
          onClick={() => onNavigate('back')}
        />
        <IconButton
          icon={<ArrowRightIcon size={14} />}
          label={zh ? '前进' : 'Forward'}
          disabled={!session}
          data-action="nav-forward"
          onClick={() => onNavigate('forward')}
        />
        <IconButton
          icon={<ReloadIcon size={14} />}
          label={zh ? '重新加载页面' : 'Reload page'}
          disabled={!session}
          data-action="nav-reload"
          onClick={() => onNavigate('reload')}
        />
      </div>

      <form
        className="cxb-url-form"
        onSubmit={event => {
          event.preventDefault()
          onNavigate('goto', urlInput)
        }}
      >
        <Input
          size="small"
          type="text"
          className="cxb-url-input"
          value={urlInput}
          disabled={!session}
          placeholder={zh ? '输入网址并回车…' : 'Enter URL and press Enter…'}
          aria-label={zh ? '页面地址' : 'Page URL'}
          onChange={onUrlInputChange}
        />
      </form>

      <div className="cxb-toolbar-cluster">
        <IconButton
          icon={<CommentIcon size={14} />}
          label={zh ? '批注模式' : 'Annotate mode'}
          title={isAnnotating
            ? (zh ? '批注模式已开启（点击切换回操作模式）' : 'Annotate mode ON (click to return to operate mode)')
            : (zh
              ? '批注模式（开启后点击或框选元素评论；关闭为操作模式）'
              : 'Annotate mode (click or drag to comment; off = operate mode)')}
          active={isAnnotating}
          aria-pressed={isAnnotating}
          data-action="toggle-annotate-mode"
          data-browser-mode-toggle="true"
          onClick={() => onModeChange(isAnnotating ? 'interact' : 'review')}
        />

        <Popover
          open={settingsOpen}
          onOpenChange={open => {
            setSettingsOpen(open)
            if (open) setInstanceOpen(false)
          }}
          placement="bottom"
          align="end"
          aria-label={zh ? '浏览器面板设置' : 'Browser pane settings'}
          className="cxb-popover-panel"
          trigger={
            <IconButton
              icon={<SettingsIcon size={14} />}
              label={zh ? '设置' : 'Settings'}
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              data-action="browser-settings-menu"
              onClick={() => setSettingsOpen(open => !open)}
            />
          }
          content={
            <div className="cxb-menu" data-browser-settings-popover="true">
              {renderInstanceControls(() => setSettingsOpen(false))}
              <div className="cxb-menu-divider" />
              <div className="cxb-menu-row">
                <div className="cxb-menu-row-lead">
                  <span className="cxb-menu-row-icon">
                    <ActionEffectsIcon size={14} />
                  </span>
                  <div className="cxb-menu-row-copy">
                    <span className="cxb-menu-row-label">{zh ? '显示操作效果' : 'Action overlay'}</span>
                    <span className="cxb-menu-row-desc">
                      {zh ? '显示实时指针、点击涟漪与滑动轨迹' : 'Show live cursor, ripples & trails'}
                    </span>
                  </div>
                </div>
                <Switch
                  size="small"
                  checked={showEffects}
                  aria-label={zh ? '显示操作效果' : 'Action overlay'}
                  data-action="toggle-action-overlay"
                  onChange={() => onToggleEffects()}
                />
              </div>
            </div>
          }
        />
      </div>
    </div>
  )
}
