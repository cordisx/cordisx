import { useState } from 'react'
import { Button, IconButton, Input, Popover, Switch } from 'cordisx/ui'
import type {
  BrowserHistoryEntry,
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
} from '../types.js'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BrowserPageIcon,
  CheckIcon,
  ChevronRightIcon,
  CommentIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  HistoryIcon,
  LockIcon,
  MaximizeIcon,
  MinimizeIcon,
  MinusIcon,
  MonitorIcon,
  MoreVerticalIcon,
  PlusIcon,
  RadarIcon,
  ReloadIcon,
  ResizeViewportIcon,
  SettingsIcon,
  UserIcon,
  ZoomIcon,
} from './browser-cdp-icons.js'
import { BROWSER_ZOOM_STEPS, formatHistoryRelativeTime, stepBrowserZoom } from './browser-history-store.js'
import type { BrowserScopedPageItem } from './BrowserManageSubViews.js'

export interface BrowserCdpToolbarProps {
  readonly zh: boolean
  readonly nodes: readonly BrowserMeshNodeSummary[]
  readonly selectedNodeId: string
  readonly profiles: readonly PublicBrowserProfile[]
  readonly discovered: readonly PublicDiscoveredChromeEndpoint[]
  readonly selectedSource: string
  readonly pages?: readonly BrowserScopedPageItem[] | undefined
  readonly activePageId?: string | undefined
  readonly activePageFavicon?: string | undefined
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly urlInput: string
  readonly connecting?: boolean | undefined
  readonly mode: 'review' | 'interact'
  readonly viewportMode: BrowserViewportMode
  readonly autoConnectDefault?: boolean | undefined
  readonly zoomPercent: number
  readonly isFullscreen: boolean
  readonly historyEntries: readonly BrowserHistoryEntry[]
  readonly onSelectNode: (nodeId: string) => void
  readonly onSelectSource: (source: string) => void
  readonly onSelectPage?: ((page: BrowserScopedPageItem) => void) | undefined
  readonly onNewPage?: (() => void) | undefined
  readonly onRefreshPages?: (() => void) | undefined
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
  readonly onOpenManagePages?: (() => void) | undefined
  readonly onOpenManageAccounts?: (() => void) | undefined
  readonly onOpenManageDevices?: (() => void) | undefined
  /** @deprecated Prefer `onOpenManageAccounts`. */
  readonly onOpenManageTab?: (() => void) | undefined
  readonly onNavigateToSettings: (path: string) => void
}

const BROWSER_PROFILES_SETTINGS_PATH = '/manager/app/browser-profiles-nav/browser-profiles'

function formatAccountRowLabel(profile: PublicBrowserProfile): string {
  const identity = profile.accountLabel?.trim()
    || profile.launchConfig?.profileDirectory?.trim()
    || profile.launchConfig?.runAsUser?.trim()
  if (identity && identity !== profile.name) {
    return `${profile.name} · ${identity}`
  }
  return profile.name
}

function formatDeviceRowLabel(node: BrowserMeshNodeSummary, zh: boolean): string {
  if (node.isSelf) {
    return node.displayName && node.displayName !== '本机' && node.displayName !== 'Local'
      ? `${zh ? '本机' : 'Local'} · ${node.displayName}`
      : (zh ? '本机' : 'Local')
  }
  return node.displayName
}

/**
 * Minimalist single-row monochrome toolbar for `BrowserCdpPane` built 100% with `cordisx/ui`:
 * - Far left: Sleek 3-row cascading menu (`[🌐●]` -> 页面 ▸, 账号 ▸, 设备 ▸; 账号/设备 read-only once page loaded)
 *   followed by Back, Forward, Reload
 * - Center: Flexible URL `Input`
 * - Far right: Single Annotate mode toggle `IconButton` + Chrome-style vertical menu (`[⋮]`)
 */
export function BrowserCdpToolbar({
  zh,
  nodes,
  selectedNodeId,
  profiles,
  discovered,
  selectedSource,
  pages = [],
  activePageId,
  activePageFavicon,
  session,
  urlInput,
  connecting = false,
  mode,
  viewportMode,
  autoConnectDefault = true,
  zoomPercent,
  isFullscreen,
  historyEntries,
  onSelectNode,
  onSelectSource,
  onSelectPage,
  onNewPage,
  onRefreshPages,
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
  onOpenManagePages,
  onOpenManageAccounts,
  onOpenManageDevices,
  onOpenManageTab,
  onNavigateToSettings,
}: BrowserCdpToolbarProps) {
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [activeSubmenu, setActiveSubmenu] = useState<'page' | 'account' | 'device' | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [historySubmenuOpen, setHistorySubmenuOpen] = useState(false)

  const selectedNode = nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0]
  const isLocalNodeSelected = !selectedNode || selectedNode.isSelf

  const accountItems = [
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

  const activeAccountLabel = selectedProfile
    ? formatAccountRowLabel(selectedProfile)
    : session?.accountLabel
      ?? session?.profileName
      ?? accountItems.find(item => item.value === selectedSource)?.label
      ?? (zh ? '账号' : 'Account')
  const activeAccountAvatar = (selectedProfile && !selectedProfile.incognito
    ? selectedProfile.accountAvatarUrl
    : undefined)
    ?? session?.accountAvatarUrl
    ?? accountItems.find(item => item.value === selectedSource)?.avatarUrl

  const activeDeviceLabel = selectedNode
    ? formatDeviceRowLabel(selectedNode, zh)
    : (zh ? '设备' : 'Device')

  const isAnnotating = mode === 'review'
  const activeUrl = (urlInput || session?.activeUrl || '').trim()
  const externalUrl = /^https?:\/\//iu.test(activeUrl) ? activeUrl : undefined
  const isPageOpened = Boolean(session && activeUrl && activeUrl.toLowerCase() !== 'about:blank')
  const activePageEntry = pages.find(p => (activePageId ? p.id === activePageId : p.active))
  const activePageLabel = isPageOpened
    ? (activePageEntry?.title?.trim() || session?.activeTitle?.trim() || (zh ? '页面' : 'Pages'))
    : (zh ? '页面' : 'Pages')
  const activePageIcon = activePageFavicon ?? activePageEntry?.faviconDataUrl
  const readonlyTooltip = zh
    ? '网页已打开，账号与设备为只读；如需切换请新建页面'
    : 'Page loaded — account & device are read-only; open a new page to switch'

  const closeConnectionMenu = () => {
    setConnectionOpen(false)
    setActiveSubmenu(null)
  }

  const handleOpenAccounts = onOpenManageAccounts ?? onOpenManageTab ?? (() => {})
  const handleOpenDevices = onOpenManageDevices ?? onOpenManageTab ?? (() => {})
  const handleOpenPages = onOpenManagePages ?? (() => {})

  const renderStickyManageHeader = (input: {
    readonly label: string
    readonly action: string
    readonly hasItems: boolean
    readonly onClick: () => void
  }) => (
    <div className="cxb-submenu-sticky-head">
      <Button
        size="small"
        variant="ghost"
        className="cxb-browser-menu-item"
        role="menuitem"
        data-action={input.action}
        onClick={() => {
          closeConnectionMenu()
          input.onClick()
        }}
      >
        <SettingsIcon size={16} />
        <span>{input.label}</span>
      </Button>
      {input.hasItems ? <div className="cxb-browser-menu-divider" /> : null}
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
          open={connectionOpen}
          onOpenChange={open => {
            setConnectionOpen(open)
            if (!open) setActiveSubmenu(null)
            if (open) {
              setSettingsOpen(false)
              onRefreshPages?.()
            }
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '页面、账号与设备' : 'Pages, account & device'}
          className="cxb-popover-panel"
          style={{ padding: 0, overflow: 'visible' }}
          trigger={
            <IconButton
              size="medium"
              icon={<GlobeIcon size={16} />}
              label={zh ? '页面、账号与设备' : 'Pages, account & device'}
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
                    setSettingsOpen(false)
                    onRefreshPages?.()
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
                {/* Row 1: Pages (always interactive) */}
                <button
                  type="button"
                  role="menuitem"
                  className="cxb-identity-menu-row"
                  data-menu-row="page"
                  data-readonly="false"
                  data-active={activeSubmenu === 'page' ? 'true' : 'false'}
                  aria-haspopup="menu"
                  aria-expanded={activeSubmenu === 'page'}
                  title={activePageLabel}
                  onMouseEnter={() => setActiveSubmenu('page')}
                  onClick={() => setActiveSubmenu(cur => (cur === 'page' ? null : 'page'))}
                >
                  {activePageIcon
                    ? <img src={activePageIcon} alt="" className="cxb-menu-avatar" />
                    : <BrowserPageIcon size={16} />}
                  <span className="cxb-browser-menu-label">{activePageLabel}</span>
                  <ChevronRightIcon size={14} className="cxb-menu-trailing-icon" />
                </button>

                {/* Row 2: Account / Profile */}
                <button
                  type="button"
                  role="menuitem"
                  className="cxb-identity-menu-row"
                  data-menu-row="account"
                  data-readonly={isPageOpened ? 'true' : 'false'}
                  data-active={activeSubmenu === 'account' ? 'true' : 'false'}
                  aria-disabled={isPageOpened || undefined}
                  aria-haspopup={!isPageOpened ? 'menu' : undefined}
                  aria-expanded={!isPageOpened ? activeSubmenu === 'account' : undefined}
                  title={isPageOpened ? readonlyTooltip : activeAccountLabel}
                  onMouseEnter={() => {
                    if (!isPageOpened) setActiveSubmenu('account')
                  }}
                  onClick={() => {
                    if (isPageOpened) return
                    setActiveSubmenu(cur => (cur === 'account' ? null : 'account'))
                  }}
                >
                  {activeAccountAvatar
                    ? <img src={activeAccountAvatar} alt="" className="cxb-menu-avatar" />
                    : <UserIcon size={16} />}
                  <span className="cxb-browser-menu-label">{activeAccountLabel}</span>
                  {isPageOpened
                    ? <LockIcon size={13} className="cxb-menu-trailing-icon" />
                    : <ChevronRightIcon size={14} className="cxb-menu-trailing-icon" />}
                </button>

                {/* Row 3: Device / Computer */}
                <button
                  type="button"
                  role="menuitem"
                  className="cxb-identity-menu-row"
                  data-menu-row="device"
                  data-readonly={isPageOpened ? 'true' : 'false'}
                  data-active={activeSubmenu === 'device' ? 'true' : 'false'}
                  aria-disabled={isPageOpened || undefined}
                  aria-haspopup={!isPageOpened ? 'menu' : undefined}
                  aria-expanded={!isPageOpened ? activeSubmenu === 'device' : undefined}
                  title={isPageOpened ? readonlyTooltip : activeDeviceLabel}
                  onMouseEnter={() => {
                    if (!isPageOpened) setActiveSubmenu('device')
                  }}
                  onClick={() => {
                    if (isPageOpened) return
                    setActiveSubmenu(cur => (cur === 'device' ? null : 'device'))
                  }}
                >
                  <MonitorIcon size={16} />
                  <span className="cxb-browser-menu-label">{activeDeviceLabel}</span>
                  {isPageOpened
                    ? <LockIcon size={13} className="cxb-menu-trailing-icon" />
                    : <ChevronRightIcon size={14} className="cxb-menu-trailing-icon" />}
                </button>
              </div>

              {/* Cascading Submenu: Pages for current account & device */}
              {activeSubmenu === 'page'
                ? (
                  <div className="cxb-submenu-panel" role="menu" data-browser-page-submenu="true">
                    <div className="cxb-submenu-sticky-head">
                      <Button
                        size="small"
                        variant="ghost"
                        className="cxb-browser-menu-item"
                        role="menuitem"
                        data-action="menu-new-page"
                        onClick={() => {
                          closeConnectionMenu()
                          onNewPage?.()
                        }}
                      >
                        <PlusIcon size={16} />
                        <span>{zh ? '新建页面' : 'New page'}</span>
                      </Button>
                      <Button
                        size="small"
                        variant="ghost"
                        className="cxb-browser-menu-item"
                        role="menuitem"
                        data-action="open-manage-pages"
                        onClick={() => {
                          closeConnectionMenu()
                          handleOpenPages()
                        }}
                      >
                        <SettingsIcon size={16} />
                        <span>{zh ? '管理页面' : 'Manage pages'}</span>
                      </Button>
                      {pages.length > 0 ? <div className="cxb-browser-menu-divider" /> : null}
                    </div>
                    {pages.length > 0
                      ? (
                        <div className="cxb-submenu-scroll">
                          {pages.map(page => {
                            const selected = activePageId ? page.id === activePageId : Boolean(page.active)
                            return (
                              <button
                                key={page.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxb-identity-menu-row"
                                data-page-option={page.id}
                                data-selected={selected ? 'true' : 'false'}
                                title={page.url || page.title}
                                onClick={() => {
                                  onSelectPage?.(page)
                                  closeConnectionMenu()
                                }}
                              >
                                {page.faviconDataUrl
                                  ? <img src={page.faviconDataUrl} alt="" className="cxb-menu-avatar" />
                                  : <GlobeIcon size={15} className="cxb-menu-trailing-icon" />}
                                <span className="cxb-browser-menu-label">{page.title}</span>
                                {selected ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
                              </button>
                            )
                          })}
                        </div>
                      )
                      : null}
                  </div>
                )
                : null}

              {/* Cascading Submenu: Accounts under selected device */}
              {!isPageOpened && activeSubmenu === 'account'
                ? (
                  <div className="cxb-submenu-panel" role="menu" data-browser-account-submenu="true">
                    {renderStickyManageHeader({
                      label: zh ? '管理账号' : 'Manage accounts',
                      action: 'open-manage-accounts',
                      hasItems: accountItems.length > 0,
                      onClick: handleOpenAccounts,
                    })}
                    {accountItems.length > 0
                      ? (
                        <div className="cxb-submenu-scroll">
                          {accountItems.map(item => {
                            const selected = item.value === selectedSource
                            return (
                              <button
                                key={item.value}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxb-identity-menu-row"
                                data-account-option={item.value}
                                data-selected={selected ? 'true' : 'false'}
                                onClick={() => {
                                  onSelectSource(item.value)
                                  closeConnectionMenu()
                                }}
                              >
                                {item.avatarUrl
                                  ? <img src={item.avatarUrl} alt="" className="cxb-menu-avatar" />
                                  : <UserIcon size={16} />}
                                <span className="cxb-browser-menu-label">{item.label}</span>
                                {selected ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
                              </button>
                            )
                          })}
                        </div>
                      )
                      : null}
                  </div>
                )
                : null}

              {/* Cascading Submenu: Devices / Computers */}
              {!isPageOpened && activeSubmenu === 'device'
                ? (
                  <div className="cxb-submenu-panel" role="menu" data-browser-device-submenu="true">
                    {renderStickyManageHeader({
                      label: zh ? '管理设备' : 'Manage devices',
                      action: 'open-manage-devices',
                      hasItems: nodes.length > 0,
                      onClick: handleOpenDevices,
                    })}
                    {nodes.length > 0
                      ? (
                        <div className="cxb-submenu-scroll">
                          {nodes.map(node => {
                            const selected = node.nodeId === selectedNode?.nodeId
                            const label = formatDeviceRowLabel(node, zh)
                            return (
                              <button
                                key={node.nodeId}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className="cxb-identity-menu-row"
                                data-device-option={node.nodeId}
                                data-selected={selected ? 'true' : 'false'}
                                onClick={() => {
                                  onSelectNode(node.nodeId)
                                  closeConnectionMenu()
                                }}
                              >
                                <MonitorIcon size={16} />
                                <span className="cxb-browser-menu-label">{label}</span>
                                {selected ? <CheckIcon size={14} className="cxb-menu-trailing-icon" /> : null}
                              </button>
                            )
                          })}
                        </div>
                      )
                      : null}
                  </div>
                )
                : null}
            </div>
          }
        />

        <IconButton
          size="medium"
          icon={<ArrowLeftIcon size={16} />}
          label={zh ? '后退' : 'Back'}
          disabled={!session}
          data-action="nav-back"
          onClick={() => onNavigate('back')}
        />
        <IconButton
          size="medium"
          icon={<ArrowRightIcon size={16} />}
          label={zh ? '前进' : 'Forward'}
          disabled={!session}
          data-action="nav-forward"
          onClick={() => onNavigate('forward')}
        />
        <IconButton
          size="medium"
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
        <IconButton
          size="medium"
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

        <Popover
          open={settingsOpen}
          onOpenChange={open => {
            setSettingsOpen(open)
            if (!open) setHistorySubmenuOpen(false)
            if (open) closeConnectionMenu()
          }}
          placement="bottom"
          align="end"
          aria-label={zh ? '浏览器菜单' : 'Browser menu'}
          className="cxb-popover-panel"
          style={{ padding: 0, overflow: 'visible' }}
          trigger={
            <IconButton
              size="medium"
              icon={<MoreVerticalIcon size={16} />}
              label={zh ? '更多选项' : 'More options'}
              aria-haspopup="menu"
              aria-expanded={settingsOpen}
              data-action="browser-settings-menu"
              onClick={() => {
                setSettingsOpen(open => {
                  const next = !open
                  if (!next) setHistorySubmenuOpen(false)
                  return next
                })
              }}
            />
          }
          content={
            <div className="cxb-identity-menu-wrap" data-browser-settings-popover="true">
              <div className="cxb-browser-menu" role="menu">
                <Button
                  size="small"
                  variant="ghost"
                  className="cxb-browser-menu-item"
                  role="menuitem"
                  disabled={!activeUrl}
                  data-action="menu-copy-url"
                  onMouseEnter={() => setHistorySubmenuOpen(false)}
                  onClick={() => {
                    if (!activeUrl) return
                    setSettingsOpen(false)
                    setHistorySubmenuOpen(false)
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
                  onMouseEnter={() => setHistorySubmenuOpen(false)}
                  onClick={() => {
                    if (!externalUrl) return
                    setSettingsOpen(false)
                    setHistorySubmenuOpen(false)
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
                  data-active={historySubmenuOpen ? 'true' : 'false'}
                  aria-haspopup="menu"
                  aria-expanded={historySubmenuOpen}
                  onMouseEnter={() => setHistorySubmenuOpen(true)}
                  onClick={() => setHistorySubmenuOpen(open => !open)}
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
                  onMouseEnter={() => setHistorySubmenuOpen(false)}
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
                        setSettingsOpen(false)
                        setHistorySubmenuOpen(false)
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
                  onMouseEnter={() => setHistorySubmenuOpen(false)}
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

                {onToggleAutoConnectDefault
                  ? (
                    <div
                      className="cxb-browser-menu-toggle"
                      onMouseEnter={() => setHistorySubmenuOpen(false)}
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
                  onMouseEnter={() => setHistorySubmenuOpen(false)}
                  onClick={() => {
                    setSettingsOpen(false)
                    setHistorySubmenuOpen(false)
                    onNavigateToSettings(BROWSER_PROFILES_SETTINGS_PATH)
                  }}
                >
                  <SettingsIcon size={16} />
                  <span>{zh ? '设置' : 'Settings'}</span>
                </Button>
              </div>

              {/* Cascading Left Submenu: CordisX-internal Browsing History */}
              {historySubmenuOpen
                ? (
                  <div
                    className="cxb-submenu-panel cxb-submenu-panel--left"
                    role="menu"
                    data-browser-history-submenu="true"
                  >
                    <div className="cxb-submenu-sticky-head">
                      <Button
                        size="small"
                        variant="ghost"
                        className="cxb-browser-menu-item"
                        role="menuitem"
                        data-action="open-all-history"
                        onClick={() => {
                          setSettingsOpen(false)
                          setHistorySubmenuOpen(false)
                          onOpenAllHistory()
                        }}
                      >
                        <HistoryIcon size={16} />
                        <span>{zh ? '全部历史记录' : 'All history'}</span>
                      </Button>
                      <div className="cxb-browser-menu-divider" />
                    </div>
                    <div className="cxb-submenu-scroll">
                      {historyEntries.length === 0
                        ? (
                          <div className="cxb-history-submenu-empty">
                            {zh ? '暂无浏览记录' : 'No recent history'}
                          </div>
                        )
                        : historyEntries.slice(0, 10).map(entry => {
                          const relTime = formatHistoryRelativeTime(entry.visitedAt, zh)
                          return (
                            <button
                              key={entry.id}
                              type="button"
                              role="menuitem"
                              className="cxb-identity-menu-row cxb-history-submenu-item"
                              title={`${entry.title}\n${entry.url}`}
                              data-history-submenu-item={entry.id}
                              onClick={() => {
                                setSettingsOpen(false)
                                setHistorySubmenuOpen(false)
                                onOpenHistoryUrl(entry.url)
                              }}
                            >
                              {entry.faviconDataUrl
                                ? <img src={entry.faviconDataUrl} alt="" className="cxb-menu-avatar" />
                                : <GlobeIcon size={15} className="cxb-menu-trailing-icon" />}
                              <span className="cxb-browser-menu-label">{entry.title}</span>
                              {relTime ? <span className="cxb-history-submenu-time">{relTime}</span> : null}
                            </button>
                          )
                        })}
                    </div>
                  </div>
                )
                : null}
            </div>
          }
        />
      </div>
    </div>
  )
}
