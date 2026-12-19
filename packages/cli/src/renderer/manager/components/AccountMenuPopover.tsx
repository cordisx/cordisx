import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AccountRole } from '../../../cli/manager-account-store.js'
import { HostThemeProjection } from '../../host-theme.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { AccountAvatarVisual, type AuthMeResponse, ProviderBadgeIcon } from './AccountMenu.js'
import type { ManagerNavRailPosition } from '../model/ui-preferences.js'

function roleLabel(role: AccountRole, zh: boolean): string {
  if (role === 'admin') return zh ? '管理员' : 'Admin'
  if (role === 'member') return zh ? '成员' : 'Member'
  if (role === 'viewer') return zh ? '只读' : 'Viewer'
  return role
}

export function AccountMenuPopover({
  anchor,
  compact,
  surface,
  navPosition = 'left',
  zh,
  me,
  busy,
  onSwitchAccount,
  onSwitchLoopbackOwner,
  onAddAccount,
  onManageAccounts,
  onLogout,
  onClose,
}: {
  readonly anchor: HTMLButtonElement
  readonly compact: boolean
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly navPosition?: ManagerNavRailPosition
  readonly zh: boolean
  readonly me: AuthMeResponse
  readonly busy: boolean
  readonly onSwitchAccount: (accountId: string) => void
  readonly onSwitchLoopbackOwner: () => void
  readonly onAddAccount: () => void
  readonly onManageAccounts: () => void
  readonly onLogout: (accountId?: string) => void
  readonly onClose: (restoreFocus: boolean) => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const opensUpward = surface !== 'pane' && (compact || navPosition === 'bottom')
  const placement = opensUpward
    ? 'top'
    : navPosition === 'top' && surface !== 'pane'
    ? 'bottom'
    : 'right'
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
  })

  useLayoutEffect(() => {
    const node = popoverRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [])

  useLayoutEffect(() => {
    const updatePosition = () => {
      const view = anchor.ownerDocument.defaultView
      if (!view) return
      const rect = anchor.getBoundingClientRect()
      const popover = popoverRef.current
      const popWidth = Math.max(popover?.offsetWidth || 248, 224)
      const popHeight = popover?.offsetHeight || 220
      const margin = 8
      const viewportW = view.innerWidth || 1024
      const viewportH = view.innerHeight || 768

      if (opensUpward) {
        const left = Math.max(
          margin,
          Math.min(rect.right - popWidth, viewportW - popWidth - margin),
        )
        const bottom = Math.max(
          margin,
          Math.min(viewportH - rect.top + margin, viewportH - popHeight - margin),
        )
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          bottom: `${Math.round(bottom)}px`,
          visibility: 'visible',
        })
      } else if (navPosition === 'top' && surface !== 'pane') {
        const left = Math.max(
          margin,
          Math.min(rect.right - popWidth, viewportW - popWidth - margin),
        )
        const top = Math.max(margin, Math.min(rect.bottom + margin, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          top: `${Math.round(top)}px`,
          visibility: 'visible',
        })
      } else {
        const left = Math.min(rect.right + margin, viewportW - popWidth - margin)
        const bottom = Math.max(margin, Math.min(viewportH - rect.bottom, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(Math.max(margin, left))}px`,
          bottom: `${Math.round(bottom)}px`,
          visibility: 'visible',
        })
      }
    }
    updatePosition()
    const view = anchor.ownerDocument.defaultView
    view?.addEventListener('resize', updatePosition)
    return () => view?.removeEventListener('resize', updatePosition)
  }, [anchor, opensUpward, navPosition, surface, me.accounts.length, me.canLogout])

  useEffect(() => {
    const doc = anchor.ownerDocument
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose(true)
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && !popoverRef.current?.contains(target) && !anchor.contains(target)) {
        onClose(false)
      }
    }
    doc.addEventListener('keydown', onKeyDown)
    doc.addEventListener('pointerdown', onPointerDown)
    return () => {
      doc.removeEventListener('keydown', onKeyDown)
      doc.removeEventListener('pointerdown', onPointerDown)
    }
  }, [anchor, onClose])

  const active = me.activeAccount
  const isLocal = active === null
  const activeDisplayName = active?.displayName ?? (zh ? '本机所有者' : 'Local Owner')
  const activeProviderLabel = active
    ? (zh ? active.providerLabel : (active.providerLabelEn ?? active.providerLabel))
    : (zh ? '本机所有者' : 'Local Owner')
  const activeRole: AccountRole = active?.role ?? 'admin'
  const showSwitchSection = me.accounts.length >= 2 || (me.isLoopback === true && active !== null)
    || (me.isLoopback === true && active === null && me.accounts.length >= 1)
  const isAdmin = me.principal.mode === 'owner'
    || active?.role === 'admin'
    || me.permissions?.isAdmin === true
    || me.permissions?.capabilities.includes('host.accounts.manage') === true
  const hasProviders = me.enabledProviders.length > 0

  return createPortal(
    <div
      ref={popoverRef}
      className="cxr-account-popover"
      role="menu"
      aria-label={zh ? '账号菜单' : 'Account menu'}
      data-account-menu-popover="true"
      data-popover-placement={placement}
      style={positionStyle}
    >
      <div className="cxr-account-menu-header" data-account-menu-header="true">
        <AccountAvatarVisual
          displayName={activeDisplayName}
          {...(active?.avatarUrl ? { avatarUrl: active.avatarUrl } : {})}
          {...(active?.providerIcon ? { providerIcon: active.providerIcon } : {})}
          isLocal={isLocal}
          sizeClass="lg"
        />
        <div className="cxr-account-menu-identity">
          <div className="cxr-account-menu-name-row">
            <span className="cxr-account-menu-name">{activeDisplayName}</span>
            <span className="cxr-account-menu-role-pill">{roleLabel(activeRole, zh)}</span>
          </div>
          <div className="cxr-account-menu-platform">
            <span className="cxr-account-menu-platform-icon" aria-hidden="true">
              <ProviderBadgeIcon
                {...(active?.providerIcon ? { icon: active.providerIcon } : {})}
                isLocal={isLocal}
                size={12}
              />
            </span>
            <span className="cxr-account-menu-platform-label">{activeProviderLabel}</span>
          </div>
        </div>
      </div>

      {showSwitchSection
        ? (
          <>
            <div className="cxr-account-menu-divider" role="separator" />
            <div className="cxr-account-menu-section-label">{zh ? '切换账号' : 'Switch account'}</div>
            <div className="cxr-account-menu-list" data-account-menu-switch-list="true">
              {me.isLoopback === true
                ? (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={isLocal}
                    className="cxr-account-menu-item"
                    data-account-switch-target="loopback-owner"
                    disabled={busy}
                    onClick={() => {
                      if (!isLocal) onSwitchLoopbackOwner()
                    }}
                  >
                    <AccountAvatarVisual
                      displayName={zh ? '本机所有者' : 'Local Owner'}
                      isLocal={true}
                      sizeClass="sm"
                    />
                    <span className="cxr-account-menu-item-text">
                      <span className="cxr-account-menu-item-name">{zh ? '本机所有者' : 'Local Owner'}</span>
                      <span className="cxr-account-menu-item-sub">{zh ? '本机回环' : 'Loopback'}</span>
                    </span>
                    {isLocal
                      ? (
                        <span className="cxr-account-menu-check" aria-hidden="true">
                          <HostIcon token="host:review" surfaceToken="host:review" size={14} />
                        </span>
                      )
                      : null}
                  </button>
                )
                : null}
              {me.accounts.map(acc => {
                const isCurrent = active?.accountId === acc.accountId
                const pLabel = zh ? acc.providerLabel : (acc.providerLabelEn ?? acc.providerLabel)
                return (
                  <button
                    key={acc.accountId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isCurrent}
                    className="cxr-account-menu-item"
                    data-account-switch-target={acc.accountId}
                    disabled={busy}
                    onClick={() => {
                      if (!isCurrent) onSwitchAccount(acc.accountId)
                    }}
                  >
                    <AccountAvatarVisual
                      displayName={acc.displayName}
                      {...(acc.avatarUrl ? { avatarUrl: acc.avatarUrl } : {})}
                      {...(acc.providerIcon ? { providerIcon: acc.providerIcon } : {})}
                      isLocal={false}
                      sizeClass="sm"
                    />
                    <span className="cxr-account-menu-item-text">
                      <span className="cxr-account-menu-item-name">{acc.displayName}</span>
                      <span className="cxr-account-menu-item-sub">{pLabel}</span>
                    </span>
                    {isCurrent
                      ? (
                        <span className="cxr-account-menu-check" aria-hidden="true">
                          <HostIcon token="host:review" surfaceToken="host:review" size={14} />
                        </span>
                      )
                      : null}
                  </button>
                )
              })}
            </div>
          </>
        )
        : null}

      <div className="cxr-account-menu-divider" role="separator" />
      <div className="cxr-account-menu-actions">
        {hasProviders
          ? (
            <button
              type="button"
              role="menuitem"
              className="cxr-account-menu-item"
              data-account-menu-add="true"
              disabled={busy}
              onClick={onAddAccount}
            >
              <HostIcon token="add" size={16} />
              <span className="cxr-account-menu-item-label">{zh ? '添加账号' : 'Add account'}</span>
            </button>
          )
          : isAdmin
          ? (
            <button
              type="button"
              role="menuitem"
              className="cxr-account-menu-item"
              data-account-menu-configure="true"
              disabled={busy}
              onClick={onManageAccounts}
            >
              <HostIcon token="settings" size={16} />
              <span className="cxr-account-menu-item-label">{zh ? '配置登录方式' : 'Configure sign-in'}</span>
            </button>
          )
          : null}
        {isAdmin
          ? (
            <button
              type="button"
              role="menuitem"
              className="cxr-account-menu-item"
              data-account-menu-manage="true"
              disabled={busy}
              onClick={onManageAccounts}
            >
              <HostIcon token="people" surfaceToken="host:people" size={16} />
              <span className="cxr-account-menu-item-label">{zh ? '账号管理' : 'Accounts'}</span>
            </button>
          )
          : null}
      </div>

      {me.canLogout
        ? (
          <>
            <div className="cxr-account-menu-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="cxr-account-menu-item cxr-account-menu-logout"
              data-account-menu-logout="true"
              disabled={busy}
              onClick={() => onLogout(active?.accountId)}
            >
              <HostIcon token="host:log-out" surfaceToken="host:log-out" size={16} />
              <span className="cxr-account-menu-item-label">{zh ? '退出登录' : 'Sign out'}</span>
            </button>
          </>
        )
        : null}
    </div>,
    anchor.ownerDocument.body,
  )
}
