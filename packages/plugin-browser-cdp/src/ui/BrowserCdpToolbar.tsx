import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import type { PublicBrowserProfile, PublicBrowserSessionSummary, PublicDiscoveredChromeEndpoint } from '../types.js'
import {
  ActionEffectsIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CloseIcon,
  CommentIcon,
  PlayIcon,
  PointerIcon,
  RadarIcon,
  ReloadIcon,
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
 * Compact monochrome toolbar for `BrowserCdpPane`:
 * profile/endpoint picker, local Chrome discovery, navigation, URL bar, action overlay toggle,
 * and `[评论批注 | 轻操作]` segmented switch.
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
  return (
    <div className="cxb-toolbar" role="toolbar" aria-label={zh ? '浏览器工具栏' : 'Browser toolbar'}>
      <select
        className="cxb-profile-select"
        aria-label={zh ? '选择浏览器配置或实例' : 'Select browser profile or endpoint'}
        value={selectedSource}
        onChange={event => onSelectSource(event.target.value)}
      >
        {profiles.length === 0 && discovered.length === 0
          ? <option value="">{zh ? '选择浏览器实例…' : 'Select browser…'}</option>
          : null}
        {discovered.map(ep => (
          <option key={ep.id} value={`discovered:${ep.id}`}>
            {ep.label}
          </option>
        ))}
        {profiles.map(profile => (
          <option key={profile.id} value={`profile:${profile.id}`}>
            {profile.name}
          </option>
        ))}
      </select>

      <button
        type="button"
        className="cxb-icon-btn"
        title={zh ? '自动发现本机 Chrome' : 'Auto-discover local Chrome'}
        aria-label={zh ? '自动发现本机 Chrome' : 'Auto-discover local Chrome'}
        disabled={discovering}
        data-action="discover-local"
        onClick={onDiscoverLocal}
      >
        <RadarIcon size={14} />
      </button>

      {session
        ? (
          <button
            type="button"
            className="cxb-icon-btn cxb-icon-btn--danger"
            title={zh ? '断开会话' : 'Disconnect session'}
            aria-label={zh ? '断开会话' : 'Disconnect session'}
            onClick={onDisconnect}
          >
            <CloseIcon size={14} />
          </button>
        )
        : (
          <button
            type="button"
            className="cxb-icon-btn"
            title={zh ? '连接或启动浏览器' : 'Connect or launch browser'}
            aria-label={zh ? '连接或启动浏览器' : 'Connect or launch browser'}
            disabled={connecting || !selectedSource}
            data-action="connect-session"
            onClick={onConnect}
          >
            <PlayIcon size={14} />
          </button>
        )}

      <div className="cxb-nav-group">
        <button
          type="button"
          className="cxb-icon-btn"
          title={zh ? '后退' : 'Back'}
          aria-label={zh ? '后退' : 'Back'}
          disabled={!session}
          onClick={() => onNavigate('back')}
        >
          <ArrowLeftIcon size={14} />
        </button>
        <button
          type="button"
          className="cxb-icon-btn"
          title={zh ? '前进' : 'Forward'}
          aria-label={zh ? '前进' : 'Forward'}
          disabled={!session}
          onClick={() => onNavigate('forward')}
        >
          <ArrowRightIcon size={14} />
        </button>
        <button
          type="button"
          className="cxb-icon-btn"
          title={zh ? '重新加载页面' : 'Reload page'}
          aria-label={zh ? '重新加载页面' : 'Reload page'}
          disabled={!session}
          onClick={() => onNavigate('reload')}
        >
          <ReloadIcon size={14} />
        </button>
      </div>

      <form
        className="cxb-url-form"
        onSubmit={event => {
          event.preventDefault()
          onNavigate('goto', urlInput)
        }}
      >
        <input
          type="text"
          className="cxb-url-input"
          value={urlInput}
          disabled={!session}
          placeholder={zh ? '输入网址并回车…' : 'Enter URL and press Enter…'}
          aria-label={zh ? '页面地址' : 'Page URL'}
          onChange={event => onUrlInputChange(event.target.value)}
        />
      </form>

      {/* Action Overlay visibility toggle (default ON) */}
      <button
        type="button"
        className="cxb-icon-btn"
        aria-pressed={showEffects}
        aria-label={zh ? '显示操作效果' : 'Action Overlay'}
        title={showEffects
          ? (zh ? '隐藏实时操作效果（指针、点击涟漪、滑动轨迹）' : 'Hide live action overlay')
          : (zh ? '显示实时操作效果（指针、点击涟漪、滑动轨迹）' : 'Show live action overlay')}
        data-action="toggle-action-overlay"
        onClick={onToggleEffects}
      >
        <ActionEffectsIcon size={14} />
      </button>

      {/* Segmented Control with leading icons: [评论批注 | 轻操作] */}
      <div className="cxf-layered-scope-switch-wrap" data-browser-mode-switch="true">
        <RadioGroup
          className="cxf-segmented cxb-segmented"
          theme="button"
          variant="default-filled"
          size="small"
          value={mode}
          aria-label={zh ? '交互模式' : 'Interaction mode'}
          onChange={next => {
            if (next === 'review' || next === 'interact') {
              onModeChange(next)
            }
          }}
        >
          <Radio.Button value="review" data-mode-option="review">
            <span className="cxb-segmented-option-label">
              <CommentIcon size={13} />
              <span>{zh ? '评论批注' : 'Review'}</span>
            </span>
          </Radio.Button>
          <Radio.Button value="interact" data-mode-option="interact">
            <span className="cxb-segmented-option-label">
              <PointerIcon size={13} />
              <span>{zh ? '轻操作' : 'Interact'}</span>
            </span>
          </Radio.Button>
        </RadioGroup>
      </div>
    </div>
  )
}
