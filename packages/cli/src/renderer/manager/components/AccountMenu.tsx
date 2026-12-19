import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { AccountRole } from '../../../cli/manager-account-store.js'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import type { AuthProviderKind } from '../../../cli/manager-auth-providers.js'
import type { EffectivePermissionsSnapshot } from '../../../rbac-evaluator.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { setManagerPermissionsSnapshot } from '../model/rbac-client.js'
import type { ManagerNavRailPosition } from '../model/ui-preferences.js'

const LazyAccountMenuPopover = lazy(async () => ({
  default: (await import('./AccountMenuPopover.js')).AccountMenuPopover,
}))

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
  readonly permissions?: EffectivePermissionsSnapshot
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

export function ProviderBadgeIcon({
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

export function AccountAvatarVisual({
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

/** Account avatar trigger + portal popover menu placed in the App Rail utilities group. */
export function AccountMenu({
  compact,
  surface,
  navPosition = 'left',
  zh,
  railExpanded,
  onNavigateAccounts,
}: {
  readonly compact: boolean
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly navPosition?: ManagerNavRailPosition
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
        if (data.permissions) setManagerPermissionsSnapshot(data.permissions)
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
          <Suspense fallback={null}>
            <LazyAccountMenuPopover
              anchor={triggerRef.current}
              compact={compact}
              surface={surface}
              navPosition={navPosition}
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
          </Suspense>
        )
        : null}
    </>
  )
}
