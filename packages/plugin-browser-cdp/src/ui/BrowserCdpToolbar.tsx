import { useState } from 'react'
import { Button, IconButton, Input, Popover, Select, StatusBadge, Switch } from 'cordisx/ui'
import type {
  BrowserMeshNodeSummary,
  BrowserProfileMode,
  CdpTargetInfo,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
} from '../types.js'
import {
  ActionEffectsIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CloseIcon,
  CommentIcon,
  CopyIcon,
  ExternalLinkIcon,
  FilmIcon,
  GlobeIcon,
  MonitorIcon,
  MoreVerticalIcon,
  PlayIcon,
  PlusIcon,
  RadarIcon,
  ReloadIcon,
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
  readonly targets: readonly CdpTargetInfo[]
  readonly urlInput: string
  readonly connecting: boolean
  readonly discovering: boolean
  readonly mode: 'review' | 'interact'
  readonly showEffects: boolean
  readonly onSelectNode: (nodeId: string) => void
  readonly onSelectSource: (source: string) => void
  readonly onSelectTarget: (targetId: string) => void
  readonly onDiscoverLocal: () => void
  readonly onConnect: () => void
  readonly onDisconnect: () => void
  readonly onNavigate: (action: 'goto' | 'back' | 'forward' | 'reload', url?: string) => void
  readonly onNewTab: () => void
  readonly onCopyUrl: (url: string) => void
  readonly onOpenExternalUrl: (url: string) => void
  readonly onUrlInputChange: (value: string) => void
  readonly onModeChange: (mode: 'review' | 'interact') => void
  readonly onToggleEffects: () => void
  readonly onNavigateToSettings: (path: string) => void
}

const BROWSER_PROFILES_SETTINGS_PATH = '/manager/app/browser-profiles-nav/browser-profiles'
const MESH_NODES_SETTINGS_PATH = '/manager/mesh/nodes'
const PANE_OBSERVABILITY_SETTINGS_PATH = '/manager/pane-observability'

function formatProfileModeLabel(mode: BrowserProfileMode, zh: boolean): string {
  switch (mode) {
    case 'auto-discover':
      return zh ? '自动发现' : 'Auto-discover'
    case 'managed-launch':
      return zh ? '托管启动' : 'Managed launch'
    case 'manual-cdp':
      return zh ? '远端 CDP' : 'Remote CDP'
  }
}

function formatProfileOptionLabel(profile: PublicBrowserProfile, zh: boolean): string {
  const identityParts: string[] = []
  if (profile.launchConfig?.profileDirectory) {
    identityParts.push(profile.launchConfig.profileDirectory)
  }
  if (profile.launchConfig?.runAsUser) {
    identityParts.push(`runAs: ${profile.launchConfig.runAsUser}`)
  }
  if (identityParts.length === 0) {
    identityParts.push(formatProfileModeLabel(profile.mode, zh))
  }
  return `${profile.name} · ${identityParts.join(' · ')}`
}

/**
 * Minimalist single-row monochrome toolbar for `BrowserCdpPane` built 100% with `cordisx/ui`:
 * - Far left: Connection manager button (`[🌐●]` -> Computer/Node + Account/Profile identity + Discover/Connect)
 *   followed by Back, Forward, Reload
 * - Center: Flexible URL `Input`
 * - Far right: Single Annotate mode toggle `IconButton` + Settings & Preferences `Popover` (`[⚙]`)
 */
export function BrowserCdpToolbar({
  zh,
  nodes,
  selectedNodeId,
  profiles,
  discovered,
  selectedSource,
  session,
  targets,
  urlInput,
  connecting,
  discovering,
  mode,
  showEffects,
  onSelectNode,
  onSelectSource,
  onSelectTarget,
  onDiscoverLocal,
  onConnect,
  onDisconnect,
  onNavigate,
  onNewTab,
  onCopyUrl,
  onOpenExternalUrl,
  onUrlInputChange,
  onModeChange,
  onToggleEffects,
  onNavigateToSettings,
}: BrowserCdpToolbarProps) {
  const [connectionOpen, setConnectionOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const nodeOptions = nodes.map(node => ({
    value: node.nodeId,
    label: node.isSelf
      ? (node.displayName && node.displayName !== '本机' && node.displayName !== 'Local'
        ? `${zh ? '本机' : 'Local'} · ${node.displayName}`
        : (zh ? '本机' : 'Local'))
      : `${zh ? '远端' : 'Remote'} · ${node.displayName}`,
  }))

  const selectedNode = nodes.find(node => node.nodeId === selectedNodeId) ?? nodes[0]
  const isLocalNodeSelected = !selectedNode || selectedNode.isSelf

  const sourceOptions = [
    ...(isLocalNodeSelected
      ? discovered.map(ep => ({ value: `discovered:${ep.id}`, label: ep.label }))
      : []),
    ...profiles.map(profile => ({
      value: `profile:${profile.id}`,
      label: formatProfileOptionLabel(profile, zh),
    })),
  ]

  const selectedProfile = selectedSource.startsWith('profile:')
    ? profiles.find(profile => `profile:${profile.id}` === selectedSource)
    : undefined

  const targetOptions = targets.map(target => ({
    value: target.targetId,
    label: target.title?.trim() || target.url?.trim() || (zh ? '新标签页' : 'New Tab'),
  }))

  const activeNodeLabel = selectedNode?.isSelf
    ? (zh ? '本机' : 'Local')
    : selectedNode?.displayName
  const activeProfileLabel = session?.profileName
    ?? selectedProfile?.name
    ?? sourceOptions.find(option => option.value === selectedSource)?.label
    ?? (zh ? '未选择浏览器配置' : 'No browser profile')
  const connectionTooltip = activeNodeLabel
    ? `${activeNodeLabel} · ${activeProfileLabel}`
    : activeProfileLabel

  const isAnnotating = mode === 'review'
  const activeUrl = (urlInput || session?.activeUrl || '').trim()
  const externalUrl = /^https?:\/\//iu.test(activeUrl) ? activeUrl : undefined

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
            if (open) setSettingsOpen(false)
          }}
          placement="bottom"
          align="start"
          aria-label={zh ? '浏览器连接管理' : 'Browser connection manager'}
          className="cxb-popover-panel"
          trigger={
            <IconButton
              icon={<GlobeIcon size={16} />}
              label={zh ? '连接管理（电脑 / 账号）' : 'Connection manager (computer / account)'}
              description={connectionTooltip}
              statusDot={session ? 'connected' : 'idle'}
              aria-haspopup="dialog"
              aria-expanded={connectionOpen}
              data-action="browser-instance-menu"
              onClick={() => setConnectionOpen(open => !open)}
            />
          }
          content={
            <div
              className="cxb-menu cxb-menu--connection"
              data-browser-connection-popover="true"
              data-browser-instance-popover="true"
            >
              <div className="cxb-menu-header">
                <span className="cxb-menu-title">
                  <GlobeIcon size={14} />
                  <span>{zh ? '浏览器连接' : 'Browser connection'}</span>
                </span>
                <StatusBadge tone={session ? 'success' : 'neutral'}>
                  {session ? (zh ? '已连接' : 'Connected') : (zh ? '未连接' : 'Idle')}
                </StatusBadge>
              </div>

              <div className="cxb-menu-field">
                <span className="cxb-menu-field-label">
                  <MonitorIcon size={13} />
                  <span>{zh ? '设备 / 电脑' : 'Computer / Node'}</span>
                </span>
                <Select
                  className="cxb-menu-select"
                  density="compact"
                  prefixIcon={<MonitorIcon size={14} />}
                  aria-label={zh ? '选择设备或电脑' : 'Select computer or Mesh node'}
                  placeholder={zh ? '选择电脑节点…' : 'Select computer…'}
                  data-select-id="browser-node"
                  value={selectedNode?.nodeId ?? ''}
                  options={nodeOptions}
                  disabled={nodeOptions.length === 0}
                  onChange={onSelectNode}
                />
              </div>

              <div className="cxb-menu-field">
                <span className="cxb-menu-field-label">
                  <UserIcon size={13} />
                  <span>{zh ? '账号 / 浏览器配置' : 'Account / Browser profile'}</span>
                </span>
                <Select
                  className="cxb-menu-select"
                  density="compact"
                  prefixIcon={<UserIcon size={14} />}
                  aria-label={zh ? '选择账号或浏览器配置' : 'Select account or browser profile'}
                  placeholder={zh ? '选择浏览器配置…' : 'Select browser profile…'}
                  data-select-id="browser-profile"
                  value={selectedSource}
                  options={sourceOptions}
                  disabled={sourceOptions.length === 0}
                  onChange={onSelectSource}
                />
                {selectedProfile
                  ? (
                    <div className="cxb-identity-badges" data-browser-profile-identity="true">
                      <StatusBadge tone="neutral">{formatProfileModeLabel(selectedProfile.mode, zh)}</StatusBadge>
                      {selectedProfile.launchConfig?.profileDirectory
                        ? (
                          <StatusBadge tone="neutral">
                            {selectedProfile.launchConfig.profileDirectory}
                          </StatusBadge>
                        )
                        : null}
                      {selectedProfile.launchConfig?.runAsUser
                        ? (
                          <StatusBadge tone="neutral">
                            {`runAs: ${selectedProfile.launchConfig.runAsUser}`}
                          </StatusBadge>
                        )
                        : null}
                      {selectedProfile.cdpHostLabel
                        ? <StatusBadge tone="neutral">{selectedProfile.cdpHostLabel}</StatusBadge>
                        : null}
                    </div>
                  )
                  : null}
              </div>

              {session && targetOptions.length > 0
                ? (
                  <div className="cxb-menu-field">
                    <span className="cxb-menu-field-label">
                      <GlobeIcon size={13} />
                      <span>{zh ? '当前页面' : 'Current page'}</span>
                    </span>
                    <Select
                      className="cxb-menu-select"
                      density="compact"
                      prefixIcon={<GlobeIcon size={14} />}
                      aria-label={zh ? '切换当前查看的浏览器页面' : 'Switch active browser page'}
                      placeholder={zh ? '选择页面…' : 'Select page…'}
                      data-select-id="browser-target"
                      value={session.activeTargetId ?? targetOptions[0]?.value ?? ''}
                      options={targetOptions}
                      onChange={targetId => {
                        onSelectTarget(targetId)
                        setConnectionOpen(false)
                      }}
                    />
                  </div>
                )
                : null}

              <div className="cxb-menu-actions">
                <Button
                  size="small"
                  variant="secondary"
                  disabled={discovering}
                  data-action="discover-local"
                  onClick={onDiscoverLocal}
                >
                  <RadarIcon size={14} />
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
                        setConnectionOpen(false)
                      }}
                    >
                      <CloseIcon size={14} />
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
                        setConnectionOpen(false)
                      }}
                    >
                      <PlayIcon size={14} />
                      <span>{zh ? '连接 / 启动' : 'Connect'}</span>
                    </Button>
                  )}
              </div>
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
          disabled={!session}
          placeholder={zh ? '输入网址并回车…' : 'Enter URL and press Enter…'}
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
            if (open) setConnectionOpen(false)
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
