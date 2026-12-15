import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DEFAULT_AUTH_ONBOARDING_POLICY, type HomeConfigAuthOnboardingPolicy } from '../config/home-config-web-auth.js'
import { type AccountPermissionPolicy, ROLE_ID_PATTERN, sanitizeAccountPermissionPolicy } from '../rbac-policy.js'
import type { AccountRole, AccountStatus, ManagerAccountRecord, ManagerAccountStore } from './manager-account-store.js'
import { AUTH_GRANT_MAX_AGE_SECONDS } from './manager-auth-session-store.js'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import type { AuthProviderRegistry } from './manager-auth-providers.js'
import type { ManagerRbacStore } from './manager-rbac-store.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'
import { sendHtmlPage } from './manager-web-login-page.js'
import {
  ACCESS_REQUEST_SESSION_COOKIE_NAME,
  buildAuthKeyringCookie,
  buildAuthSessionCookie,
  buildClearRendererSessionCookie,
  createManagerWebCookieNames,
  isSecureRequest,
  type ManagerWebCookieNames,
  parseCookies,
} from './manager-web-cookies.js'

export { ACCESS_REQUEST_SESSION_COOKIE_NAME }
export const ACCESS_REQUEST_SESSION_MAX_AGE_SECONDS = 24 * 60 * 60

export interface AccessRequestSessionEntry {
  readonly accountId: string
  readonly providerId?: string
  readonly subject?: string
  readonly expiresAt: number
}

export interface AccessRequestSessionStore {
  readonly mint: (input: {
    readonly accountId: string
    readonly providerId?: string
    readonly subject?: string
  }) => string
  readonly get: (token: string) => AccessRequestSessionEntry | undefined
  readonly revoke: (token: string) => void
  readonly evictAccount: (accountId: string) => void
  readonly readFromRequest: (
    request: IncomingMessage,
    cookieName?: string,
  ) => {
    readonly token: string
    readonly entry: AccessRequestSessionEntry
  } | undefined
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function buildAccessRequestSessionCookie(
  token: string,
  secure: boolean,
  maxAgeSeconds = ACCESS_REQUEST_SESSION_MAX_AGE_SECONDS,
  cookieName = ACCESS_REQUEST_SESSION_COOKIE_NAME,
): string {
  const parts = [
    `${cookieName}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

export function buildClearAccessRequestSessionCookie(
  secure: boolean,
  cookieName = ACCESS_REQUEST_SESSION_COOKIE_NAME,
): string {
  return buildAccessRequestSessionCookie('', secure, 0, cookieName)
}

/** Dedicated scoped session store for pending/rejected SSO users (never grants Web Manager API access). */
export function createAccessRequestSessionStore(): AccessRequestSessionStore {
  const entries = new Map<string, AccessRequestSessionEntry>()
  const get = (token: string): AccessRequestSessionEntry | undefined => {
    if (!token) return undefined
    const key = hashToken(token)
    const entry = entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      entries.delete(key)
      return undefined
    }
    return entry
  }
  return {
    mint(input) {
      const token = randomBytes(32).toString('hex')
      entries.set(hashToken(token), {
        accountId: input.accountId,
        ...(input.providerId ? { providerId: input.providerId } : {}),
        ...(input.subject ? { subject: input.subject } : {}),
        expiresAt: Date.now() + ACCESS_REQUEST_SESSION_MAX_AGE_SECONDS * 1000,
      })
      return token
    },
    get,
    revoke(token) {
      if (!token) return
      entries.delete(hashToken(token))
    },
    evictAccount(accountId) {
      for (const [key, entry] of entries.entries()) {
        if (entry.accountId === accountId) entries.delete(key)
      }
    },
    readFromRequest(request, cookieName = ACCESS_REQUEST_SESSION_COOKIE_NAME) {
      const cookies = parseCookies(request.headers.cookie)
      const token = cookies.get(cookieName)
        ?? (cookieName !== ACCESS_REQUEST_SESSION_COOKIE_NAME
          ? cookies.get(ACCESS_REQUEST_SESSION_COOKIE_NAME)
          : undefined)
        ?? ''
      if (!token) return undefined
      const entry = get(token)
      if (!entry) return undefined
      return { token, entry }
    },
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Minimal strict-CSP HTML shell that mounts the real React + TDesign AccessRequestPage bundle. */
export function renderAccessRequestPageHtml(input?: {
  readonly appName?: string
  readonly iconUrl?: string
}): string {
  const appName = input?.appName?.trim() || 'CordisX'
  const iconUrl = input?.iconUrl?.trim() || '/pwa-icon-192.png'
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#17191d" media="(prefers-color-scheme: dark)">
  <meta name="theme-color" content="#f8fafc" media="(prefers-color-scheme: light)">
  <title>申请使用 · ${escapeHtml(appName)}</title>
  <link rel="icon" type="image/png" href="${escapeHtml(iconUrl)}">
  <style>
    :root{color-scheme:light dark;background-color:#f6f7f9;color:#18212f}
    @media (prefers-color-scheme: dark){:root:not([data-theme="light"]){color-scheme:dark;background-color:#0f1115;color:#eef0f3}}
    :root[data-theme="dark"]{color-scheme:dark;background-color:#0f1115;color:#eef0f3}
    :root[data-theme="light"]{color-scheme:light;background-color:#f6f7f9;color:#18212f}
    html,body{margin:0;min-height:100%;background-color:inherit;color:inherit}
  </style>
  <link id="cordisx-manager-startup-style" rel="stylesheet" href="/manager-host.css">
  <script defer src="/manager-access-request.js"></script>
</head>
<body>
  <div id="cordisx-access-request-root" data-cordisx-access-request-shell="true"></div>
</body>
</html>`
}

export function principalForActiveAccount(account: ManagerAccountRecord): ManagerPrincipal {
  return account.role === 'admin'
    ? {
      kind: 'owner',
      accountId: account.accountId,
      role: 'admin',
      displayName: account.displayName,
      ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
    }
    : {
      kind: 'member',
      accountId: account.accountId,
      role: account.role,
      displayName: account.displayName,
      ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
    }
}

export interface AccessRequestPublicRoutesInput {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly requestOrigin: string
  readonly accountStore?: ManagerAccountStore
  readonly rbacStore?: ManagerRbacStore
  readonly authProviderRegistry: AuthProviderRegistry
  readonly sessionStore: AccessRequestSessionStore
  readonly cookieNames?: ManagerWebCookieNames
  readonly getPublicOrigin: () => string | undefined
  readonly getActiveAccountId: (request: IncomingMessage) => string | undefined
  readonly loadOnboardingPolicy: () => Promise<HomeConfigAuthOnboardingPolicy>
  readonly loadBranding?: () => Promise<{ readonly appName: string; readonly iconUrl: string }>
  readonly mintAccountSession: (
    principal: ManagerPrincipal,
    meta?: { readonly providerId?: string; readonly subject?: string },
  ) => Promise<{ readonly token: string }>
  readonly addGrantToBrowserKeyring?: (
    request: IncomingMessage,
    grantToken: string,
    accountId: string,
  ) => Promise<string> | string
}

/** Handle `/access-request` document & `/api/auth/access-request*` endpoints for pending/rejected SSO users. */
export async function handlePublicAccessRequestRoutes(input: AccessRequestPublicRoutesInput): Promise<boolean> {
  const { request, response, url, sessionStore, accountStore, rbacStore, authProviderRegistry } = input
  const secure = isSecureRequest(request, input.getPublicOrigin())
  const cookieNames = input.cookieNames ?? createManagerWebCookieNames('')
  const arCookieName = cookieNames.accessRequestSession

  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/access-request') {
    const pendingSession = sessionStore.readFromRequest(request, arCookieName)
    const activeAccountId = input.getActiveAccountId(request)
    if (!pendingSession && !activeAccountId) {
      const cookies = parseCookies(request.headers.cookie)
      const hasStaleCookie = cookies.has(arCookieName) || cookies.has(ACCESS_REQUEST_SESSION_COOKIE_NAME)
      const headers: Record<string, string | string[]> = {
        location: '/login',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      }
      if (hasStaleCookie) headers['set-cookie'] = [buildClearAccessRequestSessionCookie(secure, arCookieName)]
      response.writeHead(303, headers)
      response.end()
      return true
    }
    const branding = input.loadBranding
      ? await input.loadBranding()
      : { appName: 'CordisX', iconUrl: '/pwa-icon-192.png' }
    sendHtmlPage(response, 200, renderAccessRequestPageHtml(branding))
    return true
  }

  if (url.pathname === '/api/auth/access-request/logout') {
    if (request.method !== 'POST') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    if (request.headers.origin !== undefined && request.headers.origin !== input.requestOrigin) {
      managerWebJson(response, 403, { error: 'INVALID_ORIGIN' })
      return true
    }
    const pendingSession = sessionStore.readFromRequest(request, arCookieName)
    if (pendingSession) sessionStore.revoke(pendingSession.token)
    response.setHeader('set-cookie', [buildClearAccessRequestSessionCookie(secure, arCookieName)])
    managerWebJson(response, 200, { loggedOut: true, redirectTo: '/login?status=logged-out' })
    return true
  }

  if (url.pathname !== '/api/auth/access-request') return false

  if (!accountStore) {
    managerWebJson(response, 503, { error: 'ACCOUNT_STORE_UNAVAILABLE' })
    return true
  }

  if (request.method === 'GET') {
    const pendingSession = sessionStore.readFromRequest(request, arCookieName)
    const activeAccountId = input.getActiveAccountId(request)
    const accountId = pendingSession?.entry.accountId ?? activeAccountId
    if (!accountId || accountId === 'local-owner') {
      managerWebJson(response, 401, { error: 'UNAUTHORIZED' })
      return true
    }
    const account = await accountStore.getAccount(accountId)
    if (!account) {
      if (pendingSession) {
        sessionStore.revoke(pendingSession.token)
        response.setHeader('set-cookie', [buildClearAccessRequestSessionCookie(secure, arCookieName)])
      }
      managerWebJson(response, 401, { error: 'ACCOUNT_NOT_FOUND' })
      return true
    }
    const [onboardingPolicy, branding, roles] = await Promise.all([
      input.loadOnboardingPolicy().catch(() => DEFAULT_AUTH_ONBOARDING_POLICY),
      input.loadBranding
        ? input.loadBranding().catch(() => ({ appName: 'CordisX', iconUrl: '/pwa-icon-192.png' }))
        : Promise.resolve({ appName: 'CordisX', iconUrl: '/pwa-icon-192.png' }),
      rbacStore ? rbacStore.listRoles() : Promise.resolve([]),
    ])
    const availableRoles = roles
      .filter(role => role.id !== 'admin')
      .map(role => ({
        id: role.id,
        label: role.label,
        ...(role.labelEn ? { labelEn: role.labelEn } : {}),
        ...(role.description ? { description: role.description } : {}),
      }))
    const identities = account.identities.map(identity => {
      const provider = authProviderRegistry.get(identity.providerId)
      return {
        providerId: identity.providerId,
        providerLabel: provider?.label ?? identity.providerId,
        ...(provider?.labelEn ? { providerLabelEn: provider.labelEn } : {}),
        subject: identity.subject,
        ...(identity.displayName ? { displayName: identity.displayName } : {}),
      }
    })

    // Seamless upgrade: once admin approves the account, mint a real session cookie and clear pending cookie.
    let activated = false
    if (account.status === 'active' && pendingSession) {
      const principal = principalForActiveAccount(account)
      const minted = await input.mintAccountSession(principal, {
        ...(pendingSession.entry.providerId ? { providerId: pendingSession.entry.providerId } : {}),
        ...(pendingSession.entry.subject ? { subject: pendingSession.entry.subject } : {}),
      })
      const keyringId = await input.addGrantToBrowserKeyring?.(request, minted.token, account.accountId)
      sessionStore.revoke(pendingSession.token)
      response.setHeader('set-cookie', [
        buildAuthSessionCookie(minted.token, secure, AUTH_GRANT_MAX_AGE_SECONDS, cookieNames.authSession),
        ...(keyringId
          ? [buildAuthKeyringCookie(keyringId, secure, AUTH_GRANT_MAX_AGE_SECONDS, cookieNames.authKeyring)]
          : []),
        buildClearAccessRequestSessionCookie(secure, arCookieName),
        buildClearRendererSessionCookie(secure, cookieNames.rendererSession),
      ])
      activated = true
    }

    managerWebJson(response, 200, {
      authenticated: true,
      accountId: account.accountId,
      displayName: account.displayName,
      ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
      role: account.role,
      status: account.status,
      ...(account.accessRequest ? { accessRequest: account.accessRequest } : {}),
      identities,
      branding,
      onboardingPolicy,
      availableRoles,
      ...(account.status === 'active' ? { activated, redirectUrl: '/' } : {}),
    })
    return true
  }

  if (request.method === 'POST') {
    if (request.headers.origin !== input.requestOrigin) {
      managerWebJson(response, 403, { error: 'INVALID_ORIGIN' })
      return true
    }
    const pendingSession = sessionStore.readFromRequest(request, arCookieName)
    if (!pendingSession) {
      managerWebJson(response, 401, { error: 'UNAUTHORIZED' })
      return true
    }
    const rawBody = managerWebObject(await managerWebBody(request))
    if (!rawBody) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const note = typeof rawBody.note === 'string' ? rawBody.note.trim() : ''
    if (note.length > 500) {
      managerWebJson(response, 400, { error: 'NOTE_TOO_LONG', message: '申请说明不能超过 500 个字符。' })
      return true
    }
    const onboardingPolicy = await input.loadOnboardingPolicy().catch(() => DEFAULT_AUTH_ONBOARDING_POLICY)
    if (onboardingPolicy.requireApplicationNote && note.length === 0) {
      managerWebJson(response, 400, { error: 'NOTE_REQUIRED', message: '请填写申请说明后再提交。' })
      return true
    }
    let requestedRoleId: AccountRole | undefined
    if (typeof rawBody.requestedRoleId === 'string' && rawBody.requestedRoleId.trim().length > 0) {
      const candidate = rawBody.requestedRoleId.trim()
      if (!ROLE_ID_PATTERN.test(candidate) || candidate === 'admin') {
        managerWebJson(response, 400, { error: 'INVALID_ROLE', message: '无效的目标角色组。' })
        return true
      }
      if (rbacStore) {
        const known = await rbacStore.getRole(candidate)
        if (!known) {
          managerWebJson(response, 400, { error: 'UNKNOWN_ROLE', message: '目标角色组不存在。' })
          return true
        }
      }
      requestedRoleId = candidate
    }

    const result = await accountStore.submitAccessRequest(pendingSession.entry.accountId, {
      ...(note ? { note } : {}),
      ...(requestedRoleId ? { requestedRoleId } : {}),
    })
    if (!result.ok) {
      const status = result.error === 'not-found' ? 404 : result.error === 'invalid-status' ? 409 : 400
      managerWebJson(response, status, { error: result.error.toUpperCase().replaceAll('-', '_') })
      return true
    }
    managerWebJson(response, 200, {
      ok: true,
      account: result.account,
      status: result.account.status,
      ...(result.account.accessRequest ? { accessRequest: result.account.accessRequest } : {}),
    })
    return true
  }

  managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
  return true
}

/** Handle admin `POST /api/accounts/:id/(approve|reject)` & `/api/auth/accounts/:id/(approve|reject)` routes. */
export async function handleAdminAccessRequestReviewRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly canManageAccounts: boolean
  readonly accountStore?: ManagerAccountStore
  readonly rbacStore?: ManagerRbacStore
  readonly evictAccountSessions: (accountId: string) => Promise<void>
}): Promise<boolean> {
  const match = /^\/api\/(?:auth\/)?accounts\/([^/]+)\/(approve|reject)$/u.exec(input.url.pathname)
  if (!match) return false

  if (isGuestPrincipal(input.principal) || !input.canManageAccounts) {
    managerWebJson(input.response, 403, { error: 'FORBIDDEN' })
    return true
  }
  if (input.request.method !== 'POST') {
    managerWebJson(input.response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (!input.accountStore) {
    managerWebJson(input.response, 503, { error: 'ACCOUNT_STORE_UNAVAILABLE' })
    return true
  }
  const accountId = decodeURIComponent(match[1]!)
  const action = match[2] as 'approve' | 'reject'
  let body: Record<string, unknown> = {}
  if (input.request.headers['content-type']?.includes('application/json')) {
    const parsed = managerWebObject(await managerWebBody(input.request).catch(() => undefined))
    if (!parsed) {
      managerWebJson(input.response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    body = parsed
  }
  const reviewedBy = input.principal.displayName ?? input.principal.accountId

  if (action === 'approve') {
    const rawRole = typeof body.roleId === 'string'
      ? body.roleId.trim()
      : typeof body.role === 'string'
      ? body.role.trim()
      : ''
    let role: AccountRole | undefined
    if (rawRole) {
      if (!ROLE_ID_PATTERN.test(rawRole)) {
        managerWebJson(input.response, 400, { error: 'INVALID_ROLE' })
        return true
      }
      if (input.rbacStore && !['admin', 'member', 'viewer'].includes(rawRole)) {
        const known = await input.rbacStore.getRole(rawRole)
        if (!known) {
          managerWebJson(input.response, 400, { error: 'UNKNOWN_ROLE' })
          return true
        }
      }
      role = rawRole
    }
    const result = await input.accountStore.reviewAccessRequest(accountId, {
      decision: 'approve',
      ...(role ? { role } : {}),
      reviewedBy,
    })
    if (!result.ok) {
      managerWebJson(input.response, result.error === 'not-found' ? 404 : 400, {
        error: result.error === 'not-found' ? 'NOT_FOUND' : 'INVALID_REQUEST',
      })
      return true
    }
    managerWebJson(input.response, 200, { account: result.account })
    return true
  }

  const rawReason = typeof body.rejectionReason === 'string'
    ? body.rejectionReason.trim()
    : typeof body.reason === 'string'
    ? body.reason.trim()
    : ''
  if (rawReason.length > 500) {
    managerWebJson(input.response, 400, { error: 'REASON_TOO_LONG' })
    return true
  }
  const result = await input.accountStore.reviewAccessRequest(accountId, {
    decision: 'reject',
    ...(rawReason ? { rejectionReason: rawReason } : {}),
    reviewedBy,
  })
  if (!result.ok) {
    managerWebJson(input.response, result.error === 'not-found' ? 404 : 400, {
      error: result.error === 'not-found' ? 'NOT_FOUND' : 'INVALID_REQUEST',
    })
    return true
  }
  await input.evictAccountSessions(accountId)
  managerWebJson(input.response, 200, { account: result.account })
  return true
}

/** Handle `/api/accounts/:id/identities` and `/api/accounts*` account CRUD endpoints. */
export async function handleAccountManagementRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly canManageAccounts: boolean
  readonly accountStore?: ManagerAccountStore
  readonly rbacStore?: ManagerRbacStore
  readonly accessRequestSessionStore?: AccessRequestSessionStore
  readonly evictAccountSessions: (accountId: string) => Promise<void>
}): Promise<boolean> {
  const { request, response, url, principal, canManageAccounts } = input
  const identitiesMatch = /^\/api\/accounts\/([^/]+)\/identities$/u.exec(url.pathname)
  if (identitiesMatch) {
    if (isGuestPrincipal(principal)) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    const accountId = decodeURIComponent(identitiesMatch[1]!)
    const isSelf = principal.accountId !== 'local-owner' && principal.accountId === accountId
    if (!isSelf && !canManageAccounts) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    if (!input.accountStore) {
      managerWebJson(response, 503, { error: 'ACCOUNT_STORE_UNAVAILABLE' })
      return true
    }
    if (request.method !== 'POST' && request.method !== 'DELETE') {
      managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const body = managerWebObject(await managerWebBody(request))
    if (!body) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const rawProvider = typeof body.provider === 'string'
      ? body.provider
      : typeof body.providerId === 'string'
      ? body.providerId
      : ''
    const rawSubject = typeof body.subject === 'string' ? body.subject : ''
    if (!rawProvider.trim() || !rawSubject.trim()) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    if (request.method === 'POST') {
      const displayName = typeof body.displayName === 'string' ? body.displayName : undefined
      const result = await input.accountStore.linkIdentity(accountId, {
        providerId: rawProvider,
        subject: rawSubject,
        ...(displayName !== undefined ? { displayName } : {}),
      })
      if (!result.ok) {
        const status = result.error === 'conflict' ? 409 : result.error === 'not-found' ? 404 : 400
        const errorCode = result.error === 'conflict'
          ? 'IDENTITY_ALREADY_BOUND'
          : result.error === 'not-found'
          ? 'NOT_FOUND'
          : 'INVALID_REQUEST'
        managerWebJson(response, status, { error: errorCode })
        return true
      }
      managerWebJson(response, 200, { account: result.account })
      return true
    }
    const result = await input.accountStore.unlinkIdentity(accountId, {
      providerId: rawProvider,
      subject: rawSubject,
    })
    if (!result.ok) {
      const status = result.error === 'last-identity'
        ? 409
        : result.error === 'not-found' || result.error === 'identity-not-found'
        ? 404
        : 400
      const errorCode = result.error === 'last-identity'
        ? 'CANNOT_REMOVE_LAST_IDENTITY'
        : result.error === 'not-found' || result.error === 'identity-not-found'
        ? 'NOT_FOUND'
        : 'INVALID_REQUEST'
      managerWebJson(response, status, { error: errorCode })
      return true
    }
    managerWebJson(response, 200, { account: result.account })
    return true
  }

  if (url.pathname === '/api/accounts' || url.pathname.startsWith('/api/accounts/')) {
    if (isGuestPrincipal(principal) || !canManageAccounts) {
      managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.accounts.manage' })
      return true
    }
    if (!input.accountStore) {
      managerWebJson(response, 503, { error: 'ACCOUNT_STORE_UNAVAILABLE' })
      return true
    }
    if (url.pathname === '/api/accounts') {
      if (request.method !== 'GET') {
        managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return true
      }
      const accounts = await input.accountStore.listAccounts()
      managerWebJson(response, 200, { accounts })
      return true
    }
    const accountId = decodeURIComponent(url.pathname.slice('/api/accounts/'.length))
    if (!accountId || accountId.includes('/')) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    if (request.method === 'PATCH' || request.method === 'POST') {
      const patch = managerWebObject(await managerWebBody(request))
      if (!patch) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const role = typeof patch.role === 'string' && ROLE_ID_PATTERN.test(patch.role.trim())
        ? patch.role.trim() as AccountRole
        : undefined
      if (role !== undefined && input.rbacStore && !['admin', 'member', 'viewer'].includes(role)) {
        const knownRole = await input.rbacStore.getRole(role)
        if (!knownRole) {
          managerWebJson(response, 400, { error: 'UNKNOWN_ROLE' })
          return true
        }
      }
      const status = typeof patch.status === 'string'
          && ['active', 'pending', 'rejected', 'disabled'].includes(patch.status)
        ? patch.status as AccountStatus
        : undefined
      const displayName = typeof patch.displayName === 'string' ? patch.displayName : undefined
      let policyPatch: AccountPermissionPolicy | null | undefined
      if (patch.policy === null) {
        policyPatch = null
      } else if (patch.policy !== undefined) {
        policyPatch = sanitizeAccountPermissionPolicy(patch.policy) ?? null
      }
      if (role === undefined && status === undefined && displayName === undefined && policyPatch === undefined) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const updated = await input.accountStore.updateAccount(accountId, {
        ...(role !== undefined ? { role } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(policyPatch !== undefined ? { policy: policyPatch } : {}),
      })
      if (!updated) {
        managerWebJson(response, 404, { error: 'NOT_FOUND' })
        return true
      }
      if (status === 'disabled' || status === 'rejected') {
        await input.evictAccountSessions(accountId)
      }
      managerWebJson(response, 200, { account: updated })
      return true
    }
    if (request.method === 'DELETE') {
      const deleted = await input.accountStore.deleteAccount(accountId)
      if (!deleted) {
        managerWebJson(response, 404, { error: 'NOT_FOUND' })
        return true
      }
      await input.evictAccountSessions(accountId)
      input.accessRequestSessionStore?.evictAccount(accountId)
      managerWebJson(response, 200, { deleted: true, accountId })
      return true
    }
    managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  return false
}
