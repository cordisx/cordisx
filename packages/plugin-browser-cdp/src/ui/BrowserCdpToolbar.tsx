import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button, IconButton, Input, Popover, Switch } from 'cordisx/ui'
import type {
  BrowserHistoryEntry,
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  ConversationPaneReviewCommentsController,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
} from '../types.js'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BrowserBrandIcon,
  ChevronRightIcon,
  CommentIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  HistoryIcon,
  MaximizeIcon,
  MinimizeIcon,
  MinusIcon,
  MoreVerticalIcon,
  PanelLeftIcon,
  PlusIcon,
  RadarIcon,
  ReloadIcon,
  ResizeViewportIcon,
  SettingsIcon,
  SidebarCompactIcon,
  SidebarExpandedIcon,
  SidebarHiddenIcon,
  ZoomIcon,
} from './browser-cdp-icons.js'
import { ANONYMOUS_ACCOUNT_RE, detectKnownBrowserBrand } from './browser-cdp-pane-utils.js'
import { BROWSER_ZOOM_STEPS, stepBrowserZoom } from './browser-history-store.js'
import {
  BrowserFoldedInstanceSection,
  BrowserHistorySubmenuPanel,
  BrowserIdentityMenuRows,
  type BrowserIdentitySubmenuKind,
  BrowserIdentitySubmenuPanel,
  type BrowserToolbarAccountItem,
  formatAccountRowLabel,
  formatDeviceRowLabel,
} from './BrowserCdpToolbarMenus.js'
import type { BrowserPagesSidebarMode } from './BrowserPagesSidebar.js'
import { BrowserReviewCommentsPopover } from './BrowserReviewCommentsPopover.js'
import { BrowserStreamFpsPill, BrowserStreamModeMenuPanel } from './BrowserStreamModeMenu.js'
import type {
  BrowserStreamMetricsStore,
  BrowserStreamMode,
  BrowserStreamPillDensity,
  StreamQualityMode,
} from './stream-transport.js'

export const TOOLBAR_FOLD_INSTANCE_BELOW_PX = 500
export const TOOLBAR_ICON_STREAM_BELOW_PX = 430
export const TOOLBAR_HYSTERESIS_PX = 16

export type BrowserToolbarDensity = 'wide' | 'compact' | 'narrow'

/**
 * Resolves the responsive toolbar density for a measured `.cxb-toolbar` width
 * with hysteresis so dragging a split-pane divider near breakpoints never flickers.
 */
export function resolveBrowserToolbarDensity(
  width: number,
  previous?: BrowserToolbarDensity,
): BrowserToolbarDensity {
  if (!Number.isFinite(width) || width <= 0) return 'wide'
  if (previous === undefined || previous === 'wide') {
    if (width < TOOLBAR_ICON_STREAM_BELOW_PX) return 'narrow'
    if (width < TOOLBAR_FOLD_INSTANCE_BELOW_PX) return 'compact'
    return 'wide'
  }
  if (previous === 'compact') {
    if (width < TOOLBAR_ICON_STREAM_BELOW_PX) return 'narrow'
    if (width >= TOOLBAR_FOLD_INSTANCE_BELOW_PX + TOOLBAR_HYSTERESIS_PX) return 'wide'
    return 'compact'
  }
  if (width >= TOOLBAR_FOLD_INSTANCE_BELOW_PX + TOOLBAR_HYSTERESIS_PX) return 'wide'
  if (width >= TOOLBAR_ICON_STREAM_BELOW_PX + TOOLBAR_HYSTERESIS_PX) return 'compact'
  return 'narrow'
}

export interface BrowserCdpToolbarProps {
  readonly zh: boolean
  readonly nodes: readonly BrowserMeshNodeSummary[]
  readonly selectedNodeId: string
  readonly profiles: readonly PublicBrowserProfile[]
  readonly discovered: readonly PublicDiscoveredChromeEndpoint[]
  readonly selectedSource: string
  readonly pagesSidebarMode?: BrowserPagesSidebarMode | undefined
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly urlInput: string
  readonly connecting?: boolean | undefined
  readonly mode: 'review' | 'interact'
  readonly viewportMode: BrowserViewportMode
  readonly streamMode?: BrowserStreamMode | undefined
  readonly streamQuality?: StreamQualityMode | undefined
  readonly streamMetricsStore?: BrowserStreamMetricsStore | undefined
  readonly autoConnectDefault?: boolean | undefined
  readonly zoomPercent: number
  readonly isFullscreen: boolean
  readonly historyEntries: readonly BrowserHistoryEntry[]
  readonly reviewComments?: ConversationPaneReviewCommentsController | undefined
  readonly onSelectNode: (nodeId: string) => void
  readonly onSelectSource: (source: string) => void
  readonly onPagesSidebarModeChange?: ((next: BrowserPagesSidebarMode) => void) | undefined
  readonly onStreamModeChange?: ((next: BrowserStreamMode) => void) | undefined
  readonly onStreamQualityChange?: ((next: StreamQualityMode) => void) | undefined
  readonly onNavigate: (action: 'goto' | 'back' | 'forward' | 'reload', url?: string) => void
  readonly onCopyUrl: (url: string) => void
  readonly onOpenExternalUrl: (url: string) => void
  readonly onOpenHistoryUrl: (url: string) => void
  readonly onOpenAllHistory: () => void
  readonly onZoomChange: (nextZoom: number) => void
  readonly onToggleFullscreen: () => void
  readonly onUrlInputChange: (value: string) => void
  readonly onModeChange: (mode: 'review' | 'interact') => void
  readonly onToggleViewportMode: () => void
  readonly onToggleAutoConnectDefault?: (() => void) | undefined
  readonly onOpenManageAccounts?: (() => void) | undefined
  readonly onOpenManageDevices?: (() => void) | undefined
  /** @deprecated Prefer `onOpenManageAccounts`. */
  readonly onOpenManageTab?: (() => void) | undefined
  readonly onNavigateToSettings: (path: string) => void
}

const BROWSER_PROFILES_SETTINGS_PATH = '/manager/app/browser-profiles-nav/browser-profiles'

type SettingsSubmenuKind = 'history' | BrowserIdentitySubmenuKind | null

/**
 * Minimalist single-row monochrome toolbar for `BrowserCdpPane` built 100% with `cordisx/ui`:
 * - Wide (`>= 500px`): Left `[🌐●]` identity button + Back/Forward/Reload, URL input, compact stream pill, Annotate, `[⋮]`
 * - Compact (`430–499px`): Folds `[🌐●]` into `[⋮]` More menu while keeping Back/Forward/Reload and full stream pill
 * - Narrow (`< 430px`): Also collapses stream pill into a `30×30px` quality+FPS icon trigger
 */
export function BrowserCdpToolbar({
  zh,
  nodes,
  selectedNodeId,
  profiles,
  discovered,
  selectedSource,
  pagesSidebarMode = 'compact',
  session,
  urlInput,
  connecting = false,
  mode,
  viewportMode,
  streamMode = 'auto',
  streamQuality = 'auto',
  streamMetricsStore,
  autoConnectDefault = true,
  zoomPercent,
  isFullscreen,
  historyEntries,
  reviewComments,
  onSelectNode,
  onSelectSource,
  onPagesSidebarModeChange,
  onStreamModeChange,
  onStreamQualityChange,
  onNavigate,
  onCopyUrl,
  onOpenExternalUrl,
  onOpenHistoryUrl,
  onOpenAllHistory,
  onZoomChange,
  onToggleFullscreen,
  onUrlInputChange,
  onModeChange,
  onToggleViewportMode,
  onToggleAutoConnectDefault,
  onOpenManageAccounts,
  onOpenManageDevices,
  onOpenManageTab,
  onNavigateToSettings,
}: BrowserCdpToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const [toolbarDensity, setToolbarDensity] = useState<BrowserToolbarDensity>('wide')
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [activeSubmenu, setActiveSubmenu] = useState<BrowserIdentitySubmenuKind | null>(null)
  const [streamMenuOpen, setStreamMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSubmenu, setSettingsSubmenu] = useState<SettingsSubmenuKind>(null)
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)

  useLayoutEffect(() => {
    const el = toolbarRef.current
    if (!el) return
    const applyWidth = (measuredWidth: number) => {
      if (!Number.isFinite(measuredWidth) || measuredWidth <= 0) return
      setToolbarDensity(prev => resolveBrowserToolbarDensity(measuredWidth, prev))
    }
    const rectWidth = el.getBoundingClientRect().width
    const initialWidth = rectWidth > 0 ? rectWidth : el.clientWidth
    if (initialWidth > 0) {
      setToolbarDensity(resolveBrowserToolbarDensity(initialWidth))
    }
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const nextWidth = entry.contentRect.width > 0
          ? entry.contentRect.width
          : el.getBoundingClientRect().width || el.clientWidth
        applyWidth(nextWidth)
      }
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [])

  const instanceFolded = toolbarDensity !== 'wide'
  const streamDensity: BrowserStreamPillDensity = toolbarDensity === 'narrow' ? 'icon' : 'full'

  useEffect(() => {
    if (instanceFolded) {
      setConnectionOpen(false)
      setActiveSubmenu(null)
    } else {
      setSettingsSubmenu(cur => (cur === 'account' || cur === 'device' ? null : cur))
    }
  }, [instanceFolded])

  const selectedNode = nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0]
  const isLocalNodeSelected = !selectedNode || selectedNode.isSelf

  const accountItems: readonly BrowserToolbarAccountItem[] = [
    ...(isLocalNodeSelected
      ? discovered.map(ep => ({
        value: `discovered:${ep.id}`,
        label: ep.accountLabel ? `${ep.browserName} · ${ep.accountLabel}` : ep.label,
        avatarUrl: ep.accountAvatarUrl,
      }))
      : []),
    ...profiles.map(profile => ({
      value: `profile:${profile.id}`,
      label: formatAccountRowLabel(profile),
      avatarUrl: profile.incognito ? undefined : profile.accountAvatarUrl,
    })),
  ]

  const selectedProfile = selectedSource.startsWith('profile:')
    ? profiles.find(profile => `profile:${profile.id}` === selectedSource)
    : undefined

  const selectedDiscovered = selectedSource.startsWith('discovered:')
    ? discovered.find(ep => `discovered:${ep.id}` === selectedSource)
    : undefined
  const isAnonymousAccount = Boolean(
    selectedProfile?.incognito
      || selectedProfile?.launchConfig?.extraArgs?.some(arg => arg === '--incognito' || arg === '--guest')
      || (session?.accountLabel && ANONYMOUS_ACCOUNT_RE.test(session.accountLabel.trim()))
      || (selectedProfile?.accountLabel && ANONYMOUS_ACCOUNT_RE.test(selectedProfile.accountLabel.trim())),
  )

  const activeAccountLabel = selectedProfile
    ? formatAccountRowLabel(selectedProfile)
    : session?.accountLabel
      ?? session?.profileName
      ?? accountItems.find(item => item.value === selectedSource)?.label
      ?? (zh ? '账号' : 'Account')
  const activeAccountAvatar = isAnonymousAccount
    ? undefined
    : ((selectedProfile && !selectedProfile.incognito
      ? selectedProfile.accountAvatarUrl
      : undefined)
      ?? session?.accountAvatarUrl
      ?? accountItems.find(item => item.value === selectedSource)?.avatarUrl)

  const detectedBrowserBrand = detectKnownBrowserBrand(
    session?.browserVersion ?? selectedDiscovered?.browserVersion ?? selectedDiscovered?.browserName,
    selectedProfile?.name ?? session?.profileName,
  )

  const identityTriggerIcon = activeAccountAvatar
    ? (
      <img
        src={activeAccountAvatar}
        alt=""
        className="cxb-toolbar-identity-avatar"
        data-toolbar-identity-icon="avatar"
      />
    )
    : detectedBrowserBrand
    ? (
      <BrowserBrandIcon
        brand={detectedBrowserBrand.icon}
        size={16}
        data-toolbar-identity-icon="browser"
      />
    )
    : <GlobeIcon size={16} data-toolbar-identity-icon="globe" />

  const activeDeviceLabel = selectedNode
    ? formatDeviceRowLabel(selectedNode, zh)
    : (zh ? '设备' : 'Device')

  const isAnnotating = mode === 'review'
  const activeUrl = (urlInput || session?.activeUrl || '').trim()
  const externalUrl = /^https?:\/\//iu.test(activeUrl) ? activeUrl : undefined
  const isPageOpened = Boolean(session && activeUrl && activeUrl.toLowerCase() !== 'about:blank')
  const readonlyTooltip = zh
    ? '网页已打开，账号与设备为只读；如需切换请新建标签页'
    : 'Page loaded — account & device are read-only; open a new tab to switch'

  const closeConnectionMenu = () => {
    setConnectionOpen(false)
    setActiveSubmenu(null)
  }

  const closeSettingsMenu = () => {
    setSettingsOpen(false)
    setSettingsSubmenu(null)
  }

  const handleOpenAccounts = onOpenManageAccounts ?? onOpenManageTab ?? (() => {})
  const handleOpenDevices = onOpenManageDevices ?? onOpenManageTab ?? (() => {})

  const foldedIdentitySubmenu: BrowserIdentitySubmenuKind | null = settingsSubmenu === 'account'
      || settingsSubmenu === 'device'
    ? settingsSubmenu
    : null

  return (
    <div
      ref={toolbarRef}
      className="cxb-toolbar"
      role="toolbar"
      aria-label={zh ? '浏览器工具栏' : 'Browser toolbar'}
      data-single-row-toolbar="true"
      data-toolbar-density={toolbarDensity}
      data-instance-folded={instanceFolded ? 'true' : 'false'}
      data-stream-density={streamDensity}
    >
      <div className="cxb-toolbar-cluster">
        {!instanceFolded
          ? (
            <Popover
              open={connectionOpen}
              onOpenChange={open => {
                setConnectionOpen(open)
                if (!open) setActiveSubmenu(null)
                if (open) {
                  setStreamMenuOpen(false)
                  closeSettingsMenu()
                  setReviewPopoverOpen(false)
                }
              }}
              placement="bottom"
              align="start"
              aria-label={zh ? '账号与设备' : 'Account & device'}
              className="cxb-popover-panel"
              style={{ padding: 0, overflow: 'visible' }}
              trigger={
                <IconButton
                  size="small"
                  icon={identityTriggerIcon}
                  label={zh ? '账号与设备' : 'Account & device'}
                  description={`${activeAccountLabel} · ${activeDeviceLabel}`}
                  statusDot={session ? 'connected' : 'idle'}
                  aria-haspopup="menu"
                  aria-expanded={connectionOpen}
                  data-action="browser-instance-menu"
                  onClick={() => {
                    setConnectionOpen(open => {
                      const next = !open
                      if (!next) setActiveSubmenu(null)
                      if (next) {
                        setStreamMenuOpen(false)
                        closeSettingsMenu()
                        setReviewPopoverOpen(false)
                      }
                      return next
                    })
                  }}
                />
              }
              content={
                <div
                  className="cxb-identity-menu-wrap"
                  data-browser-connection-popover="true"
                  data-browser-instance-popover="true"
                  data-connection-readonly={isPageOpened ? 'true' : 'false'}
                >
                  <div className="cxb-browser-menu cxb-identity-menu" role="menu">
                    <BrowserIdentityMenuRows
                      activeAccountLabel={activeAccountLabel}
                      activeAccountAvatar={activeAccountAvatar}
                      activeDeviceLabel={activeDeviceLabel}
                      isPageOpened={isPageOpened}
                      readonlyTooltip={readonlyTooltip}
                      activeSubmenu={activeSubmenu}
                      onHoverSubmenu={setActiveSubmenu}
                      onToggleSubmenu={submenu => setActiveSubmenu(cur => (cur === submenu ? null : submenu))}
                    />
                  </div>
                  <BrowserIdentitySubmenuPanel
                    zh={zh}
                    activeSubmenu={activeSubmenu}
                    isPageOpened={isPageOpened}
                    side="right"
                    accountItems={accountItems}
                    selectedSource={selectedSource}
                    nodes={nodes}
                    selectedNodeId={selectedNode?.nodeId}
                    onSelectSource={onSelectSource}
                    onSelectNode={onSelectNode}
                    onOpenAccounts={handleOpenAccounts}
                    onOpenDevices={handleOpenDevices}
                    onClose={closeConnectionMenu}
                  />
                </div>
              }
            />
          )
          : null}

        <IconButton
          size="small"
          icon={<ArrowLeftIcon size={16} />}
          label={zh ? '后退' : 'Back'}
          disabled={!session}
          data-action="nav-back"
          onClick={() => onNavigate('back')}
        />
        <IconButton
          size="small"
          icon={<ArrowRightIcon size={16} />}
          label={zh ? '前进' : 'Forward'}
          disabled={!session}
          data-action="nav-forward"
          onClick={() => onNavigate('forward')}
        />
        <IconButton
          size="small"
          icon={<ReloadIcon size={16} />}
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
          disabled={connecting}
          placeholder={zh ? '输入网址并回车打开…' : 'Enter URL and press Enter…'}
          aria-label={zh ? '页面地址' : 'Page URL'}
          onChange={onUrlInputChange}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              onNavigate('goto', urlInput)
            }
          }}
        />
      </form>

      <div className="cxb-toolbar-cluster">
        {session && streamMetricsStore
          ? (
            onStreamModeChange
              ? (
                <Popover
                  open={streamMenuOpen}
                  onOpenChange={open => {
                    setStreamMenuOpen(open)
                    if (open) {
                      closeConnectionMenu()
                      closeSettingsMenu()
                      setReviewPopoverOpen(false)
                    }
                  }}
                  placement="bottom"
                  align="end"
                  aria-label={zh ? '串流与画质' : 'Stream & quality'}
                  className="cxb-popover-panel"
                  style={{ padding: 0, overflow: 'visible' }}
                  trigger={
                    <BrowserStreamFpsPill
                      metricsStore={streamMetricsStore}
                      qualityPreset={streamQuality}
                      density={streamDensity}
                      zh={zh}
                      expanded={streamMenuOpen}
                      onClick={() => {
                        setStreamMenuOpen(open => {
                          const next = !open
                          if (next) {
                            closeConnectionMenu()
                            closeSettingsMenu()
                            setReviewPopoverOpen(false)
                          }
                          return next
                        })
                      }}
                    />
                  }
                  content={
                    <BrowserStreamModeMenuPanel
                      zh={zh}
                      streamMode={streamMode}
                      streamQuality={streamQuality}
                      metricsStore={streamMetricsStore}
                      onSelectStreamMode={next => {
                        onStreamModeChange(next)
                        setStreamMenuOpen(false)
                      }}
                      onSelectStreamQuality={onStreamQualityChange
                        ? next => {
                          onStreamQualityChange(next)
                          setStreamMenuOpen(false)
                        }
                        : undefined}
                    />
                  }
                />
              )
              : (
                <BrowserStreamFpsPill
                  metricsStore={streamMetricsStore}
                  qualityPreset={streamQuality}
                  density={streamDensity}
                  zh={zh}
                />
              )
          )
          : null}
        <div className="cxb-annotate-anchor">
          <IconButton
            size="small"
            icon={<CommentIcon size={16} />}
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
          <BrowserReviewCommentsPopover
            zh={zh}
            open={reviewPopoverOpen}
            onOpenChange={open => {
              setReviewPopoverOpen(open)
              if (open) {
                closeConnectionMenu()
                setStreamMenuOpen(false)
                closeSettingsMenu()
              }
            }}
            reviewComments={reviewComments}
          />
        </div>

        <Popover
          open={settingsOpen}
          onOpenChange={open => {
            setSettingsOpen(open)
            if (!open) setSettingsSubmenu(null)
            if (open) {
              closeConnectionMenu()
              setStreamMenuOpen(false)
              setReviewPopoverOpen(false)
            }
          }}
          placement="bottom"
          align="end"
          aria-label={zh ? '浏览器菜单' : 'Browser menu'}
          className="cxb-popover-panel"
          style={{ padding: 0, overflow: 'visible' }}
          trigger={
            <IconButton
              size="small"
              icon={<MoreVerticalIcon size={16} />}
              label={zh ? '更多选项' : 'More options'}
              aria-haspopup="menu"
              aria-expanded={settingsOpen}
              data-action="browser-settings-menu"
              onClick={() => {
                setSettingsOpen(open => {
                  const next = !open
                  if (!next) setSettingsSubmenu(null)
                  if (next) {
                    closeConnectionMenu()
                    setStreamMenuOpen(false)
                    setReviewPopoverOpen(false)
                  }
                  return next
                })
              }}
            />
          }
          content={
            <div className="cxb-identity-menu-wrap" data-browser-settings-popover="true">
              <div className="cxb-browser-menu" role="menu">
                {instanceFolded
                  ? (
                    <BrowserFoldedInstanceSection
                      zh={zh}
                      connected={Boolean(session)}
                      identityTriggerIcon={identityTriggerIcon}
                      activeAccountLabel={activeAccountLabel}
                      activeAccountAvatar={activeAccountAvatar}
                      activeDeviceLabel={activeDeviceLabel}
                      isPageOpened={isPageOpened}
                      readonlyTooltip={readonlyTooltip}
                      activeSubmenu={foldedIdentitySubmenu}
                      onHoverSubmenu={setSettingsSubmenu}
                      onToggleSubmenu={submenu => setSettingsSubmenu(cur => (cur === submenu ? null : submenu))}
                    />
                  )
                  : null}

                <Button
                  size="small"
                  variant="ghost"
                  className="cxb-browser-menu-item"
                  role="menuitem"
                  disabled={!activeUrl}
                  data-action="menu-copy-url"
                  onMouseEnter={() => setSettingsSubmenu(null)}
                  onClick={() => {
                    if (!activeUrl) return
                    closeSettingsMenu()
                    onCopyUrl(activeUrl)
                  }}
                >
                  <CopyIcon size={16} />
                  <span>{zh ? '复制当前链接' : 'Copy current URL'}</span>
                </Button>

                <Button
                  size="small"
                  variant="ghost"
                  className="cxb-browser-menu-item"
                  role="menuitem"
                  disabled={!externalUrl}
                  data-action="menu-open-external"
                  onMouseEnter={() => setSettingsSubmenu(null)}
                  onClick={() => {
                    if (!externalUrl) return
                    closeSettingsMenu()
                    onOpenExternalUrl(externalUrl)
                  }}
                >
                  <ExternalLinkIcon size={16} />
                  <span>{zh ? '在外部浏览器打开' : 'Open in browser'}</span>
                </Button>

                <div className="cxb-browser-menu-divider" />

                <button
                  type="button"
                  role="menuitem"
                  className="cxb-identity-menu-row"
                  data-action="menu-history-trigger"
                  data-active={settingsSubmenu === 'history' ? 'true' : 'false'}
                  aria-haspopup="menu"
                  aria-expanded={settingsSubmenu === 'history'}
                  onMouseEnter={() => setSettingsSubmenu('history')}
                  onClick={() => setSettingsSubmenu(cur => (cur === 'history' ? null : 'history'))}
                >
                  <HistoryIcon size={16} />
                  <span className="cxb-browser-menu-label">{zh ? '历史记录' : 'History'}</span>
                  <ChevronRightIcon size={14} className="cxb-menu-trailing-icon" />
                </button>

                <div className="cxb-browser-menu-divider" />

                {/* 1:1 Chrome Zoom & Fullscreen Row */}
                <div
                  className="cxb-zoom-row"
                  data-browser-zoom-row="true"
                  onMouseEnter={() => setSettingsSubmenu(null)}
                >
                  <span className="cxb-browser-menu-toggle-lead">
                    <ZoomIcon size={16} />
                    <span>{zh ? '缩放' : 'Zoom'}</span>
                  </span>
                  <div className="cxb-zoom-controls">
                    <button
                      type="button"
                      className="cxb-zoom-btn"
                      disabled={zoomPercent <= BROWSER_ZOOM_STEPS[0]}
                      title={zh ? '缩小' : 'Zoom out'}
                      aria-label={zh ? '缩小' : 'Zoom out'}
                      data-action="zoom-out"
                      onClick={() => onZoomChange(stepBrowserZoom(zoomPercent, 'out'))}
                    >
                      <MinusIcon size={13} />
                    </button>
                    <button
                      type="button"
                      className="cxb-zoom-value"
                      title={zh ? '重置缩放 (100%)' : 'Reset zoom (100%)'}
                      aria-label={zh ? `当前缩放 ${zoomPercent}%，点击重置` : `Zoom ${zoomPercent}%, click to reset`}
                      data-action="zoom-reset"
                      onClick={() => onZoomChange(100)}
                    >
                      {zoomPercent}%
                    </button>
                    <button
                      type="button"
                      className="cxb-zoom-btn"
                      disabled={zoomPercent >= BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1]!}
                      title={zh ? '放大' : 'Zoom in'}
                      aria-label={zh ? '放大' : 'Zoom in'}
                      data-action="zoom-in"
                      onClick={() => onZoomChange(stepBrowserZoom(zoomPercent, 'in'))}
                    >
                      <PlusIcon size={13} />
                    </button>
                    <span className="cxb-zoom-divider" aria-hidden="true" />
                    <button
                      type="button"
                      className="cxb-zoom-btn"
                      data-active={isFullscreen ? 'true' : 'false'}
                      title={isFullscreen
                        ? (zh ? '退出全屏 (Esc)' : 'Exit full screen (Esc)')
                        : (zh ? '全屏' : 'Full screen')}
                      aria-label={isFullscreen ? (zh ? '退出全屏' : 'Exit full screen') : (zh ? '全屏' : 'Full screen')}
                      aria-pressed={isFullscreen}
                      data-action="toggle-fullscreen"
                      onClick={() => {
                        closeSettingsMenu()
                        onToggleFullscreen()
                      }}
                    >
                      {isFullscreen ? <MinimizeIcon size={14} /> : <MaximizeIcon size={14} />}
                    </button>
                  </div>
                </div>

                <div className="cxb-browser-menu-divider" />

                <div
                  className="cxb-browser-menu-toggle"
                  onMouseEnter={() => setSettingsSubmenu(null)}
                >
                  <span className="cxb-browser-menu-toggle-lead">
                    <ResizeViewportIcon size={16} />
                    <span>{zh ? '自适应窗口大小' : 'Fit pane size'}</span>
                  </span>
                  <Switch
                    size="small"
                    checked={viewportMode === 'fit-pane'}
                    aria-label={zh ? '自适应窗口大小' : 'Fit pane size'}
                    data-action="toggle-viewport-mode"
                    onChange={() => onToggleViewportMode()}
                  />
                </div>

                {onPagesSidebarModeChange
                  ? (
                    <div
                      className="cxb-browser-menu-toggle cxb-sidebar-mode-row"
                      data-browser-sidebar-mode-row="true"
                      onMouseEnter={() => setSettingsSubmenu(null)}
                    >
                      <span className="cxb-browser-menu-toggle-lead">
                        <PanelLeftIcon size={16} />
                        <span>{zh ? '标签侧边栏' : 'Tabs sidebar'}</span>
                      </span>
                      <div
                        className="cxb-sidebar-mode-pills"
                        role="group"
                        aria-label={zh ? '标签侧边栏模式' : 'Tabs sidebar layout'}
                      >
                        {(
                          [
                            [
                              'expanded',
                              zh ? '展开标签栏' : 'Expand tabs sidebar',
                              <SidebarExpandedIcon key="e" size={15} />,
                            ],
                            [
                              'compact',
                              zh ? '压缩为窄轨' : 'Collapse to compact rail',
                              <SidebarCompactIcon key="c" size={15} />,
                            ],
                            [
                              'hidden',
                              zh ? '隐藏标签栏' : 'Hide tabs sidebar',
                              <SidebarHiddenIcon key="h" size={15} />,
                            ],
                          ] as const
                        ).map(([modeValue, label, modeIcon]) => {
                          const active = pagesSidebarMode === modeValue
                          return (
                            <button
                              key={modeValue}
                              type="button"
                              className="cxb-sidebar-mode-pill"
                              title={label}
                              aria-label={label}
                              aria-pressed={active}
                              data-active={active ? 'true' : 'false'}
                              data-action={`sidebar-mode-${modeValue}`}
                              onClick={() => onPagesSidebarModeChange(modeValue)}
                            >
                              {modeIcon}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )
                  : null}

                {onToggleAutoConnectDefault
                  ? (
                    <div
                      className="cxb-browser-menu-toggle"
                      onMouseEnter={() => setSettingsSubmenu(null)}
                    >
                      <span className="cxb-browser-menu-toggle-lead">
                        <RadarIcon size={16} />
                        <span>{zh ? '自动连接默认浏览器' : 'Auto-connect default browser'}</span>
                      </span>
                      <Switch
                        size="small"
                        checked={autoConnectDefault}
                        aria-label={zh ? '自动连接默认浏览器' : 'Auto-connect default browser'}
                        data-action="toggle-auto-connect-default"
                        onChange={() => onToggleAutoConnectDefault()}
                      />
                    </div>
                  )
                  : null}

                <div className="cxb-browser-menu-divider" />

                <Button
                  size="small"
                  variant="ghost"
                  className="cxb-browser-menu-item"
                  role="menuitem"
                  data-action="open-browser-settings"
                  onMouseEnter={() => setSettingsSubmenu(null)}
                  onClick={() => {
                    closeSettingsMenu()
                    onNavigateToSettings(BROWSER_PROFILES_SETTINGS_PATH)
                  }}
                >
                  <SettingsIcon size={16} />
                  <span>{zh ? '设置' : 'Settings'}</span>
                </Button>
              </div>

              {instanceFolded
                ? (
                  <BrowserIdentitySubmenuPanel
                    zh={zh}
                    activeSubmenu={foldedIdentitySubmenu}
                    isPageOpened={isPageOpened}
                    side="left"
                    accountItems={accountItems}
                    selectedSource={selectedSource}
                    nodes={nodes}
                    selectedNodeId={selectedNode?.nodeId}
                    onSelectSource={onSelectSource}
                    onSelectNode={onSelectNode}
                    onOpenAccounts={handleOpenAccounts}
                    onOpenDevices={handleOpenDevices}
                    onClose={closeSettingsMenu}
                  />
                )
                : null}

              {settingsSubmenu === 'history'
                ? (
                  <BrowserHistorySubmenuPanel
                    zh={zh}
                    historyEntries={historyEntries}
                    onOpenAllHistory={onOpenAllHistory}
                    onOpenHistoryUrl={onOpenHistoryUrl}
                    onClose={closeSettingsMenu}
                  />
                )
                : null}
            </div>
          }
        />
      </div>
    </div>
  )
}
