import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AccountRole } from '../../../cli/manager-account-store.js'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import type { AuthProviderKind } from '../../../cli/manager-auth-providers.js'
import { HostThemeProjection } from '../../host-theme.js'
import { HostIcon } from '../../host-ui/HostIcon.js'

export interface AccountMenuAccountSummary {
  readonly accountId: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly role: AccountRole
  readonly providerId: string
  readonly providerLabel: string
  readonly providerLabelEn?: string
  readonly providerIcon?: string
  readonly subject: string
  readonly active?: boolean
}

export interface AccountMenuProviderSummary {
  readonly id: string
  readonly displayName: string
  readonly displayNameEn?: string
  readonly kind: AuthProviderKind
  readonly icon?: string
}

export interface AuthMeResponse {
  readonly principal: CordisXSessionPrincipalV1
  readonly isLoopback?: boolean
  readonly activeAccount: AccountMenuAccountSummary | null
  readonly accounts: readonly AccountMenuAccountSummary[]
  readonly enabledProviders: readonly AccountMenuProviderSummary[]
  readonly canLogout: boolean
}

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

function isUrlIcon(icon: string | undefined): boolean {
  return typeof icon === 'string' && (
    icon.startsWith('data:image/') || icon.startsWith('https://') || icon.startsWith('http://') || icon.startsWith('/')
  )
}

function initialLetters(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '?'
  const first = Array.from(trimmed)[0] ?? '?'
  return first.toUpperCase()
}

function roleLabel(role: AccountRole, zh: boolean): string {
  if (role === 'admin') return zh ? '管理员' : 'Admin'
  if (role === 'member') return zh ? '成员' : 'Member'
  return zh ? '只读' : 'Viewer'
}

function ProviderBadgeIcon({
  icon,
  isLocal,
  size,
}: {
  readonly icon?: string
  readonly isLocal?: boolean
  readonly size: number
}) {
  if (isLocal) {
    return <HostIcon token="launcher" size={size} />
  }
  if (isUrlIcon(icon) && icon !== undefined) {
    return <img className="cxr-account-platform-badge-img" src={icon} alt="" draggable={false} />
  }
  if (typeof icon === 'string' && icon.length > 0) {
    return (
      <HostIcon
        token={icon}
        {...(icon.startsWith('host:') ? { surfaceToken: icon } : {})}
        size={size}
      />
    )
  }
  return <HostIcon token="permissions" surfaceToken="host:key" size={size} />
}

function AccountAvatarVisual({
  displayName,
  avatarUrl,
  providerIcon,
  isLocal,
  sizeClass,
}: {
  readonly displayName: string
  readonly avatarUrl?: string
  readonly providerIcon?: string
  readonly isLocal?: boolean
  readonly sizeClass: 'sm' | 'md' | 'lg'
}) {
  const [failedUrl, setFailedUrl] = useState<string>()
  const showImage = typeof avatarUrl === 'string' && avatarUrl.length > 0 && failedUrl !== avatarUrl
  const badgeIconSize = sizeClass === 'lg' ? 10 : sizeClass === 'sm' ? 8 : 9

  return (
    <span className={`cxr-account-avatar cxr-account-avatar--${sizeClass}`} aria-hidden="true">
      {showImage
        ? (
          <img
            className="cxr-account-avatar-img"
            src={avatarUrl}
            alt=""
            draggable={false}
            onError={() => setFailedUrl(avatarUrl)}
          />
        )
        : isLocal
        ? (
          <span className="cxr-account-avatar-fallback cxr-account-avatar-fallback--local">
            <HostIcon token="people" surfaceToken="host:people" size={sizeClass === 'lg' ? 18 : 16} />
          </span>
        )
        : (
          <span className="cxr-account-avatar-fallback cxr-account-avatar-fallback--initials">
            {initialLetters(displayName)}
          </span>
        )}
      <span className="cxr-account-platform-badge" data-account-platform-badge={isLocal ? 'local' : 'external'}>
        <ProviderBadgeIcon
          {...(providerIcon !== undefined ? { icon: providerIcon } : {})}
          {...(isLocal !== undefined ? { isLocal } : {})}
          size={badgeIconSize}
        />
      </span>
    </span>
  )
}

function AccountMenuPopover({
  anchor,
  compact,
  surface,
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

      if (compact && surface !== 'pane') {
        const left = Math.max(
          margin,
          Math.min(rect.right - popWidth, viewportW - popWidth - margin),
        )
        const bottom = Math.max(margin, viewportH - rect.top + margin)
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          bottom: `${Math.round(bottom)}px`,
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
  }, [anchor, compact, surface, me.accounts.length, me.canLogout])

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
  const isAdmin = me.principal.mode === 'owner' || active?.role === 'admin'
  const hasProviders = me.enabledProviders.length > 0

  return createPortal(
    <div
      ref={popoverRef}
      className="cxr-account-popover"
      role="menu"
      aria-label={zh ? '账号菜单' : 'Account menu'}
      data-account-menu-popover="true"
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
              <span className="cxr-account-menu-item-label">{zh ? '管理账号与分享' : 'Accounts & shares'}</span>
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

/** Account avatar trigger + portal popover menu placed directly above Settings in the App Rail. */
export function AccountMenu({
  compact,
  surface,
  zh,
  railExpanded,
  onNavigateAccounts,
}: {
  readonly compact: boolean
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly zh: boolean
  readonly railExpanded: boolean
  readonly onNavigateAccounts: () => void
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const readFallbackAuth = useCallback((): AuthMeResponse => {
    const win = (triggerRef.current?.ownerDocument.defaultView
      ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
    const principal: CordisXSessionPrincipalV1 = win?.__cordisxSessionPrincipalV1 ?? {
      mode: 'owner',
      canManageShares: true,
    }
    if (principal.account) {
      return {
        principal,
        isLoopback: false,
        activeAccount: {
          accountId: principal.account.accountId,
          displayName: principal.account.displayName,
          ...(principal.account.avatarUrl ? { avatarUrl: principal.account.avatarUrl } : {}),
          role: principal.account.role,
          providerId: 'external',
          providerLabel: zh ? '外部账号' : 'External',
          subject: principal.account.accountId,
        },
        accounts: [],
        enabledProviders: [],
        canLogout: true,
      }
    }
    return {
      principal,
      isLoopback: true,
      activeAccount: null,
      accounts: [],
      enabledProviders: [],
      canLogout: false,
    }
  }, [zh])

  const [authMe, setAuthMe] = useState<AuthMeResponse>(() => readFallbackAuth())
  const isGuestReadOnly = authMe.principal.mode === 'guest-readonly'

  const refreshAuthMe = useCallback(async (): Promise<boolean> => {
    const win = triggerRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const livePrincipal = (win as PrincipalWindow | null)?.__cordisxSessionPrincipalV1
    if (isGuestReadOnly || livePrincipal?.mode === 'guest-readonly') return false
    const fetchFn = win?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!fetchFn) return false
    try {
      const res = await fetchFn('/api/auth/me', { credentials: 'same-origin' })
      if (!res.ok) return false
      const data = await res.json() as AuthMeResponse
      if (data && typeof data === 'object' && 'principal' in data) {
        setAuthMe(data)
        return true
      }
    } catch {
      // Keep fallback principal state when offline or in isolated unit tests.
    }
    return false
  }, [isGuestReadOnly])

  useEffect(() => {
    if (isGuestReadOnly) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    void (async () => {
      const ok = await refreshAuthMe()
      if (!ok && !cancelled) {
        timer = setTimeout(() => {
          if (!cancelled) void refreshAuthMe()
        }, 600)
      }
    })()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [isGuestReadOnly, refreshAuthMe])

  useEffect(() => {
    if (isGuestReadOnly) return
    if (menuOpen) void refreshAuthMe()
  }, [isGuestReadOnly, menuOpen, refreshAuthMe])

  if (isGuestReadOnly) return null

  const active = authMe.activeAccount
  const isLocal = active === null
  const displayName = active?.displayName ?? (zh ? '本机所有者' : 'Local Owner')
  const providerLabel = active
    ? (zh ? active.providerLabel : (active.providerLabelEn ?? active.providerLabel))
    : undefined
  const tooltip = providerLabel ? `${displayName} · ${providerLabel}` : displayName

  const win = triggerRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)

  const handleSwitchAccount = async (accountId: string) => {
    if (!win || busy) return
    setBusy(true)
    try {
      const res = await win.fetch('/api/auth/switch', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId }),
      })
      if (res.ok) {
        win.location.reload()
      }
    } finally {
      setBusy(false)
    }
  }

  const handleSwitchLoopbackOwner = async () => {
    if (!win || busy) return
    setBusy(true)
    try {
      const res = await win.fetch('/api/auth/switch', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'loopback-owner' }),
      })
      if (res.ok) {
        win.location.reload()
      }
    } finally {
      setBusy(false)
    }
  }

  const handleAddAccount = () => {
    setMenuOpen(false)
    win?.location.assign('/login?mode=add')
  }

  const handleManageAccounts = () => {
    setMenuOpen(false)
    onNavigateAccounts()
  }

  const handleLogout = async (accountId?: string) => {
    if (!win || busy) return
    setBusy(true)
    try {
      const res = await win.fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(accountId ? { accountId } : {}),
      })
      if (res.ok) {
        const data = await res.json().catch(() => ({})) as { readonly redirectTo?: string }
        if (data.redirectTo) {
          win.location.assign(data.redirectTo)
        } else {
          win.location.reload()
        }
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="cxr-application-action cxr-account-trigger"
        data-standalone-account-trigger="true"
        aria-label={tooltip}
        title={tooltip}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen(open => !open)}
      >
        <AccountAvatarVisual
          displayName={displayName}
          {...(active?.avatarUrl ? { avatarUrl: active.avatarUrl } : {})}
          {...(active?.providerIcon ? { providerIcon: active.providerIcon } : {})}
          isLocal={isLocal}
          sizeClass="md"
        />
        {railExpanded ? <span className="cxr-application-label">{displayName}</span> : null}
      </button>
      {menuOpen && triggerRef.current
        ? (
          <AccountMenuPopover
            anchor={triggerRef.current}
            compact={compact}
            surface={surface}
            zh={zh}
            me={authMe}
            busy={busy}
            onSwitchAccount={accountId => void handleSwitchAccount(accountId)}
            onSwitchLoopbackOwner={() => void handleSwitchLoopbackOwner()}
            onAddAccount={handleAddAccount}
            onManageAccounts={handleManageAccounts}
            onLogout={accountId => void handleLogout(accountId)}
            onClose={restoreFocus => {
              setMenuOpen(false)
              if (restoreFocus) triggerRef.current?.focus()
            }}
          />
        )
        : null}
    </>
  )
}
