import type { ReactNode } from 'react'
import { Button } from 'cordisx/ui'
import type { BrowserHistoryEntry, BrowserMeshNodeSummary, PublicBrowserProfile } from '../types.js'
import {
  CheckIcon,
  ChevronRightIcon,
  GlobeIcon,
  HistoryIcon,
  LockIcon,
  MonitorIcon,
  SettingsIcon,
  UserIcon,
} from './browser-cdp-icons.js'
import { formatHistoryRelativeTime } from './browser-history-store.js'

export interface BrowserToolbarAccountItem {
  readonly value: string
  readonly label: string
  readonly avatarUrl?: string | undefined
}

export type BrowserIdentitySubmenuKind = 'account' | 'device'

export function formatAccountRowLabel(profile: PublicBrowserProfile): string {
  const identity = profile.accountLabel?.trim()
    || profile.launchConfig?.profileDirectory?.trim()
    || profile.launchConfig?.runAsUser?.trim()
  if (identity && identity !== profile.name) {
    return `${profile.name} · ${identity}`
  }
  return profile.name
}

export function formatDeviceRowLabel(node: BrowserMeshNodeSummary, zh: boolean): string {
  if (node.isSelf) {
    return node.displayName && node.displayName !== '本机' && node.displayName !== 'Local'
      ? `${zh ? '本机' : 'Local'} · ${node.displayName}`
      : (zh ? '本机' : 'Local')
  }
  return node.displayName
}

export interface BrowserIdentityMenuRowsProps {
  readonly activeAccountLabel: string
  readonly activeAccountAvatar?: string | undefined
  readonly activeDeviceLabel: string
  readonly isPageOpened: boolean
  readonly readonlyTooltip: string
  readonly activeSubmenu: BrowserIdentitySubmenuKind | null
  readonly onHoverSubmenu: (submenu: BrowserIdentitySubmenuKind) => void
  readonly onToggleSubmenu: (submenu: BrowserIdentitySubmenuKind) => void
}

/**
 * Shared 2-row Account + Device menu entries reused in both the standalone left
 * `[Chrome ●]` Popover (wide toolbar) and the folded top section of `[⋮]` (narrow toolbar).
 */
export function BrowserIdentityMenuRows({
  activeAccountLabel,
  activeAccountAvatar,
  activeDeviceLabel,
  isPageOpened,
  readonlyTooltip,
  activeSubmenu,
  onHoverSubmenu,
  onToggleSubmenu,
}: BrowserIdentityMenuRowsProps) {
  return (
    <>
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
          if (!isPageOpened) onHoverSubmenu('account')
        }}
        onClick={() => {
          if (isPageOpened) return
          onToggleSubmenu('account')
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
          if (!isPageOpened) onHoverSubmenu('device')
        }}
        onClick={() => {
          if (isPageOpened) return
          onToggleSubmenu('device')
        }}
      >
        <MonitorIcon size={16} />
        <span className="cxb-browser-menu-label">{activeDeviceLabel}</span>
        {isPageOpened
          ? <LockIcon size={13} className="cxb-menu-trailing-icon" />
          : <ChevronRightIcon size={14} className="cxb-menu-trailing-icon" />}
      </button>
    </>
  )
}

export interface BrowserIdentitySubmenuPanelProps {
  readonly zh: boolean
  readonly activeSubmenu: BrowserIdentitySubmenuKind | null
  readonly isPageOpened: boolean
  readonly side?: 'right' | 'left' | undefined
  readonly accountItems: readonly BrowserToolbarAccountItem[]
  readonly selectedSource: string
  readonly nodes: readonly BrowserMeshNodeSummary[]
  readonly selectedNodeId?: string | undefined
  readonly onSelectSource: (source: string) => void
  readonly onSelectNode: (nodeId: string) => void
  readonly onOpenAccounts: () => void
  readonly onOpenDevices: () => void
  readonly onClose: () => void
}

function StickyManageHeader({
  label,
  action,
  hasItems,
  onClick,
}: {
  readonly label: string
  readonly action: string
  readonly hasItems: boolean
  readonly onClick: () => void
}) {
  return (
    <div className="cxb-submenu-sticky-head">
      <Button
        size="small"
        variant="ghost"
        className="cxb-browser-menu-item"
        role="menuitem"
        data-action={action}
        onClick={onClick}
      >
        <SettingsIcon size={16} />
        <span>{label}</span>
      </Button>
      {hasItems ? <div className="cxb-browser-menu-divider" /> : null}
    </div>
  )
}

export function BrowserIdentitySubmenuPanel({
  zh,
  activeSubmenu,
  isPageOpened,
  side = 'right',
  accountItems,
  selectedSource,
  nodes,
  selectedNodeId,
  onSelectSource,
  onSelectNode,
  onOpenAccounts,
  onOpenDevices,
  onClose,
}: BrowserIdentitySubmenuPanelProps) {
  if (isPageOpened || !activeSubmenu) return null
  const panelClass = side === 'left' ? 'cxb-submenu-panel cxb-submenu-panel--left' : 'cxb-submenu-panel'

  if (activeSubmenu === 'account') {
    return (
      <div className={panelClass} role="menu" data-browser-account-submenu="true">
        <StickyManageHeader
          label={zh ? '管理账号' : 'Manage accounts'}
          action="open-manage-accounts"
          hasItems={accountItems.length > 0}
          onClick={() => {
            onClose()
            onOpenAccounts()
          }}
        />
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
                      onClose()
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
  }

  return (
    <div className={panelClass} role="menu" data-browser-device-submenu="true">
      <StickyManageHeader
        label={zh ? '管理设备' : 'Manage devices'}
        action="open-manage-devices"
        hasItems={nodes.length > 0}
        onClick={() => {
          onClose()
          onOpenDevices()
        }}
      />
      {nodes.length > 0
        ? (
          <div className="cxb-submenu-scroll">
            {nodes.map(node => {
              const selected = node.nodeId === selectedNodeId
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
                    onClose()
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
}

export function BrowserFoldedInstanceSection({
  zh,
  connected,
  identityTriggerIcon,
  activeAccountLabel,
  activeAccountAvatar,
  activeDeviceLabel,
  isPageOpened,
  readonlyTooltip,
  activeSubmenu,
  onHoverSubmenu,
  onToggleSubmenu,
}: BrowserIdentityMenuRowsProps & {
  readonly zh: boolean
  readonly connected: boolean
  readonly identityTriggerIcon: ReactNode
}) {
  return (
    <div className="cxb-folded-instance-section" data-folded-browser-instance="true">
      <div className="cxb-folded-instance-head">
        <span className="cxb-folded-instance-icon-wrap">
          {identityTriggerIcon}
          <span
            className="cxb-folded-instance-dot"
            data-connection-status={connected ? 'connected' : 'idle'}
            aria-hidden="true"
          />
        </span>
        <span className="cxb-folded-instance-title">{zh ? '账号与设备' : 'Account & device'}</span>
      </div>
      <BrowserIdentityMenuRows
        activeAccountLabel={activeAccountLabel}
        activeAccountAvatar={activeAccountAvatar}
        activeDeviceLabel={activeDeviceLabel}
        isPageOpened={isPageOpened}
        readonlyTooltip={readonlyTooltip}
        activeSubmenu={activeSubmenu}
        onHoverSubmenu={onHoverSubmenu}
        onToggleSubmenu={onToggleSubmenu}
      />
      <div className="cxb-browser-menu-divider" />
    </div>
  )
}

export function BrowserHistorySubmenuPanel({
  zh,
  historyEntries,
  onOpenAllHistory,
  onOpenHistoryUrl,
  onClose,
}: {
  readonly zh: boolean
  readonly historyEntries: readonly BrowserHistoryEntry[]
  readonly onOpenAllHistory: () => void
  readonly onOpenHistoryUrl: (url: string) => void
  readonly onClose: () => void
}) {
  return (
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
            onClose()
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
                  onClose()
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
}
