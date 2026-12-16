import { useState } from 'react'
import { Button, IconButton, Input, Popover, Switch } from 'cordisx/ui'
import type {
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
} from '../types.js'
import {
  ActionEffectsIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  CommentIcon,
  CopyIcon,
  ExternalLinkIcon,
  FilmIcon,
  GlobeIcon,
  LockIcon,
  MonitorIcon,
  MoreVerticalIcon,
  PlusIcon,
  ReloadIcon,
  ResizeViewportIcon,
  SettingsIcon,
  UserIcon,
} from './browser-cdp-icons.js'

export interface BrowserCdpToolbarProps {
  readonly zh: boolean
  readonly nodes: readonly BrowserMeshNodeSummary[]
  readonly selectedNodeId: string
  readonly profiles: readonly PublicBrowserProfile[]
  readonly discovered: readonly PublicDiscoveredChromeEndpoint[]
  readonly selectedSource: string
  readonly session?: PublicBrowserSessionSummary | undefined
  readonly urlInput: string
  readonly connecting?: boolean | undefined
  readonly mode: 'review' | 'interact'
  readonly viewportMode: BrowserViewportMode
  readonly showEffects: boolean
  readonly onSelectNode: (nodeId: string) => void
  readonly onSelectSource: (source: string) => void
  readonly onNavigate: (action: 'goto' | 'back' | 'forward' | 'reload', url?: string) => void
  readonly onNewTab: () => void
  readonly onCopyUrl: (url: string) => void
  readonly onOpenExternalUrl: (url: string) => void
  readonly onUrlInputChange: (value: string) => void
  readonly onModeChange: (mode: 'review' | 'interact') => void
  readonly onToggleViewportMode: () => void
  readonly onToggleEffects: () => void
  readonly onOpenManageTab: () => void
  readonly onNavigateToSettings: (path: string) => void
}

const BROWSER_PROFILES_SETTINGS_PATH = '/manager/app/browser-profiles-nav/browser-profiles'
const MESH_NODES_SETTINGS_PATH = '/manager/mesh/nodes'
const PANE_OBSERVABILITY_SETTINGS_PATH = '/manager/pane-observability'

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
 * - Far left: Sleek 2-row cascading Identity/Device menu (`[🌐●]` -> Account ▸, Device ▸; read-only once page loaded)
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
  session,
  urlInput,
  connecting = false,
  mode,
  viewportMode,
  showEffects,
  onSelectNode,
  onSelectSource,
  onNavigate,
  onNewTab,
  onCopyUrl,
  onOpenExternalUrl,
  onUrlInputChange,
  onModeChange,
  onToggleViewportMode,
  onToggleEffects,
  onOpenManageTab,
  onNavigateToSettings,
}: BrowserCdpToolbarProps) {
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [activeSubmenu, setActiveSubmenu] = useState<'account' | 'device' | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const selectedNode = nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0]
  const isLocalNodeSelected = !selectedNode || selectedNode.isSelf

  const accountItems = [
    ...(isLocalNodeSelected
      ? discovered.map(ep => ({
        value: `discovered:${ep.id}`,
        label: ep.label,
        avatarUrl: undefined as string | undefined,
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
    : session?.profileName
      ?? accountItems.find(item => item.value === selectedSource)?.label
      ?? (zh ? '选择账号' : 'Select account')
  const activeAccountAvatar = selectedProfile && !selectedProfile.incognito
    ? selectedProfile.accountAvatarUrl
    : undefined

  const activeDeviceLabel = selectedNode
    ? formatDeviceRowLabel(selectedNode, zh)
    : (zh ? '本机' : 'Local')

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

  const renderStickyManageHeader = () => (
    <div className="cxb-submenu-sticky-head">
      <Button
        size="small"
        variant="ghost"
        className="cxb-browser-menu-item"
        role="menuitem"
        data-action="open-manage-devices-accounts"
        onClick={() => {
          closeConnectionMenu()
          onOpenManageTab()
        }}
      >
        <SettingsIcon size={16} />
        <span>{zh ? '管理设备与账号' : 'Manage devices & accounts'}</span>
      </Button>
      <div className="cxb-browser-menu-divider" />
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
            if (open) setSettingsOpen(false)
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '账号与设备' : 'Account & device'}
          className="cxb-popover-panel"
          trigger={
            <IconButton
              icon={<GlobeIcon size={16} />}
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
                {/* Row 1: Account / Profile */}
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

                {/* Row 2: Device / Computer */}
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

              {/* Cascading Submenu: Accounts under selected device */}
              {!isPageOpened && activeSubmenu === 'account'
                ? (
                  <div className="cxb-submenu-panel" role="menu" data-browser-account-submenu="true">
                    {renderStickyManageHeader()}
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
                  </div>
                )
                : null}

              {/* Cascading Submenu: Devices / Computers */}
              {!isPageOpened && activeSubmenu === 'device'
                ? (
                  <div className="cxb-submenu-panel" role="menu" data-browser-device-submenu="true">
                    {renderStickyManageHeader()}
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
                  </div>
                )
                : null}
            </div>
          }
        />

        <IconButton
          icon={<ArrowLeftIcon size={16} />}
          label={zh ? '后退' : 'Back'}
          disabled={!session}
          data-action="nav-back"
          onClick={() => onNavigate('back')}
        />
        <IconButton
          icon={<ArrowRightIcon size={16} />}
          label={zh ? '前进' : 'Forward'}
          disabled={!session}
          data-action="nav-forward"
          onClick={() => onNavigate('forward')}
        />
        <IconButton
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
        />
      </form>

      <div className="cxb-toolbar-cluster">
        <IconButton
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
            if (open) closeConnectionMenu()
          }}
          placement="bottom"
          align="end"
          aria-label={zh ? '浏览器菜单' : 'Browser menu'}
          className="cxb-popover-panel"
          trigger={
            <IconButton
              icon={<MoreVerticalIcon size={16} />}
              label={zh ? '更多选项' : 'More options'}
              aria-haspopup="menu"
              aria-expanded={settingsOpen}
              data-action="browser-settings-menu"
              onClick={() => setSettingsOpen(open => !open)}
            />
          }
          content={
            <div className="cxb-browser-menu" role="menu" data-browser-settings-popover="true">
              {session
                ? (
                  <>
                    <Button
                      size="small"
                      variant="ghost"
                      className="cxb-browser-menu-item"
                      role="menuitem"
                      data-action="menu-new-tab"
                      onClick={() => {
                        setSettingsOpen(false)
                        onNewTab()
                      }}
                    >
                      <PlusIcon size={16} />
                      <span>{zh ? '新建标签页' : 'New tab'}</span>
                    </Button>
                    <Button
                      size="small"
                      variant="ghost"
                      className="cxb-browser-menu-item"
                      role="menuitem"
                      disabled={!activeUrl}
                      data-action="menu-copy-url"
                      onClick={() => {
                        if (!activeUrl) return
                        setSettingsOpen(false)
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
                      onClick={() => {
                        if (!externalUrl) return
                        setSettingsOpen(false)
                        onOpenExternalUrl(externalUrl)
                      }}
                    >
                      <ExternalLinkIcon size={16} />
                      <span>{zh ? '在外部浏览器打开' : 'Open in browser'}</span>
                    </Button>
                    <div className="cxb-browser-menu-divider" />
                  </>
                )
                : null}

              <div className="cxb-browser-menu-toggle">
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

              <div className="cxb-browser-menu-toggle">
                <span className="cxb-browser-menu-toggle-lead">
                  <ActionEffectsIcon size={16} />
                  <span>{zh ? '显示操作效果' : 'Action overlay'}</span>
                </span>
                <Switch
                  size="small"
                  checked={showEffects}
                  aria-label={zh ? '显示操作效果' : 'Action overlay'}
                  data-action="toggle-action-overlay"
                  onChange={() => onToggleEffects()}
                />
              </div>

              <div className="cxb-browser-menu-divider" />

              <div className="cxb-browser-menu-section-label">
                <SettingsIcon size={12} />
                <span>{zh ? '更多设置' : 'More settings'}</span>
              </div>
              <Button
                size="small"
                variant="ghost"
                className="cxb-browser-menu-item"
                role="menuitem"
                data-action="open-browser-profiles-settings"
                onClick={() => {
                  setSettingsOpen(false)
                  onNavigateToSettings(BROWSER_PROFILES_SETTINGS_PATH)
                }}
              >
                <GlobeIcon size={16} />
                <span>{zh ? '管理浏览器配置' : 'Manage browser profiles'}</span>
              </Button>
              <Button
                size="small"
                variant="ghost"
                className="cxb-browser-menu-item"
                role="menuitem"
                data-action="open-nodes-settings"
                onClick={() => {
                  setSettingsOpen(false)
                  onNavigateToSettings(MESH_NODES_SETTINGS_PATH)
                }}
              >
                <MonitorIcon size={16} />
                <span>{zh ? '节点与设备管理' : 'Nodes & Devices'}</span>
              </Button>
              <Button
                size="small"
                variant="ghost"
                className="cxb-browser-menu-item"
                role="menuitem"
                data-action="open-observability-settings"
                onClick={() => {
                  setSettingsOpen(false)
                  onNavigateToSettings(PANE_OBSERVABILITY_SETTINGS_PATH)
                }}
              >
                <FilmIcon size={16} />
                <span>{zh ? '记录与录屏设置' : 'Activity & Recording'}</span>
              </Button>
            </div>
          }
        />
      </div>
    </div>
  )
}
