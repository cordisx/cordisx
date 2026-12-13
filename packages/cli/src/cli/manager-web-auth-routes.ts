import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { type HomeConfig, loadHomeConfig, updateHomeConfigAtomic } from '../config/home-config.js'
import {
  type HomeConfigAuth,
  type HomeConfigFeishuAuth,
  type HomeConfigWebAccess,
  parseHomeConfigFeishuAuth,
  parseHomeConfigWebAccess,
} from '../config/home-config-web-auth.js'
import type { AccountRole, AccountStatus, ManagerAccountStore } from './manager-account-store.js'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import {
  buildFeishuAuthorizeUrl,
  exchangeFeishuOAuthCode,
  type FeishuFetch,
  readChannelFeishuAppCredentials,
  resolveFeishuOAuthCredentials,
} from './manager-feishu-oauth.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'
import { renderLoginPageHtml, sendHtmlPage } from './manager-web-login-page.js'

export const AUTH_SESSION_COOKIE_NAME = 'cordisx_auth_session'
const OAUTH_STATE_COOKIE_NAME = 'cordisx_feishu_oauth_state'

export function parseCookies(cookieHeader: string | string[] | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader
  if (!raw) return map
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (key && !map.has(key)) map.set(key, val)
  }
  return map
}

export function isSecureRequest(request: IncomingMessage, publicOrigin?: string): boolean {
  if (publicOrigin?.startsWith('https://')) return true
  const proto = request.headers['x-forwarded-proto']
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') return true
  return (request.socket as { encrypted?: boolean })?.encrypted === true
}

export function buildAuthSessionCookie(token: string, secure: boolean, maxAgeSeconds?: number): string {
  const parts = [
    `${AUTH_SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
  ]
  if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`)
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

export function buildClearAuthSessionCookie(secure: boolean): string {
  return buildAuthSessionCookie('', secure, 0)
}

function buildOAuthStateCookie(state: string, secure: boolean, maxAgeSeconds = 600): string {
  const parts = [
    `${OAUTH_STATE_COOKIE_NAME}=${state}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth/feishu',
    `Max-Age=${maxAgeSeconds}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return timingSafeEqual(bufA, bufB)
}

function redirect303(response: ServerResponse, location: string, cookies?: readonly string[]): void {
  const headers: Record<string, string | string[]> = {
    location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  }
  if (cookies && cookies.length > 0) headers['set-cookie'] = [...cookies]
  response.writeHead(303, headers)
  response.end()
}

export interface ManagerWebAuthOptions {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly accountStore: ManagerAccountStore | undefined
  readonly getPublicOrigin: () => string | undefined
  readonly requestOrigin: string
  readonly feishuFetch?: FeishuFetch
  readonly feishuApiBaseUrl?: string
  readonly env?: NodeJS.ProcessEnv
  readonly mintAccountSession: (principal: ManagerPrincipal) => Promise<{ readonly token: string }>
  readonly evictAccountSessions: (accountId: string) => Promise<void>
}

async function loadWebAuthHomeConfig(homeDir: string | undefined, env?: NodeJS.ProcessEnv): Promise<{
  readonly webAccess?: HomeConfigWebAccess
  readonly auth?: HomeConfigAuth
}> {
  if (!homeDir) return {}
  try {
    const config = await loadHomeConfig({ env: { ...(env ?? process.env), CORDISX_HOME: homeDir } })
    return {
      ...(config.webAccess ? { webAccess: config.webAccess } : {}),
      ...(config.auth ? { auth: config.auth } : {}),
    }
  } catch {
    return {}
  }
}

/** Handle unauthenticated `/login`, `/api/auth/feishu/start`, and `/api/auth/feishu/callback` routes. */
export async function handlePublicAuthRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly auth: ManagerWebAuthOptions
}): Promise<boolean> {
  const { request, response, url, auth } = input
  if (request.method === 'GET' && url.pathname === '/login') {
    const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
    const creds = await resolveFeishuOAuthCredentials({
      ...(cfg.auth?.feishu ? { config: cfg.auth.feishu } : {}),
      ...(auth.homeDir ? { homeDir: auth.homeDir } : {}),
      profileId: auth.profileId,
      ...(auth.env ? { env: auth.env } : {}),
    })
    sendHtmlPage(
      response,
      200,
      renderLoginPageHtml({
        feishuEnabled: creds !== undefined,
        ...(url.searchParams.get('status') ? { status: url.searchParams.get('status')! } : {}),
        ...(url.searchParams.get('error') ? { error: url.searchParams.get('error')! } : {}),
      }),
    )
    return true
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/feishu/start') {
    const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
    const creds = await resolveFeishuOAuthCredentials({
      ...(cfg.auth?.feishu ? { config: cfg.auth.feishu } : {}),
      ...(auth.homeDir ? { homeDir: auth.homeDir } : {}),
      profileId: auth.profileId,
      ...(auth.env ? { env: auth.env } : {}),
    })
    if (!creds) {
      redirect303(response, '/login?error=feishu_not_configured')
      return true
    }
    const state = randomBytes(24).toString('base64url')
    const baseOrigin = auth.getPublicOrigin() ?? cfg.webAccess?.publicOrigin ?? auth.requestOrigin
    const redirectUri = cfg.auth?.feishu?.redirectUri ?? `${baseOrigin}/api/auth/feishu/callback`
    const authorizeUrl = buildFeishuAuthorizeUrl({
      appId: creds.appId,
      redirectUri,
      state,
      ...(auth.feishuApiBaseUrl ? { apiBaseUrl: auth.feishuApiBaseUrl } : {}),
    })
    const secure = isSecureRequest(request, baseOrigin)
    redirect303(response, authorizeUrl, [buildOAuthStateCookie(state, secure, 600)])
    return true
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/feishu/callback') {
    const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
    const baseOrigin = auth.getPublicOrigin() ?? cfg.webAccess?.publicOrigin ?? auth.requestOrigin
    const secure = isSecureRequest(request, baseOrigin)
    const clearStateCookie = buildOAuthStateCookie('', secure, 0)
    const cookies = parseCookies(request.headers.cookie)
    const expectedState = cookies.get(OAUTH_STATE_COOKIE_NAME) ?? ''
    const actualState = url.searchParams.get('state') ?? ''
    const code = url.searchParams.get('code') ?? ''
    if (!expectedState || !actualState || !safeStringEqual(expectedState, actualState) || !code) {
      redirect303(response, '/login?error=invalid_state', [clearStateCookie])
      return true
    }
    const creds = await resolveFeishuOAuthCredentials({
      ...(cfg.auth?.feishu ? { config: cfg.auth.feishu } : {}),
      ...(auth.homeDir ? { homeDir: auth.homeDir } : {}),
      profileId: auth.profileId,
      ...(auth.env ? { env: auth.env } : {}),
    })
    if (!creds || !auth.accountStore) {
      redirect303(response, '/login?error=feishu_not_configured', [clearStateCookie])
      return true
    }
    try {
      const profile = await exchangeFeishuOAuthCode({
        appId: creds.appId,
        appSecret: creds.appSecret,
        code,
        ...(auth.feishuFetch ? { fetchImpl: auth.feishuFetch } : {}),
        ...(auth.feishuApiBaseUrl ? { apiBaseUrl: auth.feishuApiBaseUrl } : {}),
      })
      const feishuCfg = cfg.auth?.feishu
      const result = await auth.accountStore.upsertFeishuLogin({
        openId: profile.openId,
        ...(profile.unionId ? { unionId: profile.unionId } : {}),
        ...(profile.tenantKey ? { tenantKey: profile.tenantKey } : {}),
        appId: creds.appId,
        displayName: profile.displayName,
        ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
        ...(feishuCfg?.autoApproveAdminOpenIds ? { autoApproveAdminOpenIds: feishuCfg.autoApproveAdminOpenIds } : {}),
        ...(feishuCfg?.bootstrapFirstFeishuAdmin !== undefined
          ? { bootstrapFirstFeishuAdmin: feishuCfg.bootstrapFirstFeishuAdmin }
          : {}),
        ...(feishuCfg?.allowSelfRegistration !== undefined
          ? { allowSelfRegistration: feishuCfg.allowSelfRegistration }
          : {}),
      })
      if (result.rejected || result.account.status === 'disabled') {
        redirect303(response, '/login?status=disabled', [clearStateCookie])
        return true
      }
      if (result.account.status === 'pending') {
        redirect303(response, '/login?status=pending', [clearStateCookie])
        return true
      }
      const account = result.account
      const principal: ManagerPrincipal = account.role === 'admin'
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
      const minted = await auth.mintAccountSession(principal)
      const sessionCookie = buildAuthSessionCookie(minted.token, secure, 8 * 60 * 60)
      redirect303(response, '/manager/', [clearStateCookie, sessionCookie])
      return true
    } catch {
      redirect303(response, '/login?error=oauth_failed', [clearStateCookie])
      return true
    }
  }

  return false
}

/** Handle authenticated `/api/auth/logout`, `/api/auth/settings`, and `/api/accounts*` routes. */
export async function handleAuthenticatedAuthRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly auth: ManagerWebAuthOptions
  readonly retireCurrentSession: () => Promise<void>
}): Promise<boolean> {
  const { request, response, url, principal, auth } = input

  if (request.method === 'POST' && url.pathname === '/api/auth/logout') {
    await input.retireCurrentSession()
    const secure = isSecureRequest(request, auth.getPublicOrigin())
    response.setHeader('set-cookie', buildClearAuthSessionCookie(secure))
    managerWebJson(response, 200, { loggedOut: true })
    return true
  }

  if (url.pathname === '/api/auth/settings') {
    if (isGuestPrincipal(principal) || !isAdminPrincipal(principal)) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    if (request.method === 'GET') {
      const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
      const channelFeishu = await readChannelFeishuAppCredentials(auth.homeDir, auth.profileId, auth.env)
      const effectiveOrigin = cfg.webAccess?.publicOrigin ?? auth.getPublicOrigin() ?? auth.requestOrigin
      const callbackUrl = cfg.auth?.feishu?.redirectUri ?? `${effectiveOrigin}/api/auth/feishu/callback`
      managerWebJson(response, 200, {
        webAccess: cfg.webAccess ?? { enabled: false, bindHost: '0.0.0.0', port: 19646 },
        feishu: cfg.auth?.feishu ?? {
          enabled: false,
          useChannelFeishuApp: true,
          allowSelfRegistration: true,
          bootstrapFirstFeishuAdmin: false,
        },
        callbackUrl,
        channelFeishuAvailable: channelFeishu !== undefined,
        channelFeishuAppId: channelFeishu?.appId ?? null,
      })
      return true
    }
    if (request.method === 'PUT' || request.method === 'POST') {
      if (!auth.homeDir) {
        managerWebJson(response, 503, { error: 'HOME_CONFIG_UNAVAILABLE' })
        return true
      }
      const rawBody = managerWebObject(await managerWebBody(request))
      if (!rawBody) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      let nextWebAccess: HomeConfigWebAccess | undefined
      let nextFeishu: HomeConfigFeishuAuth | undefined
      try {
        if (rawBody.webAccess !== undefined) nextWebAccess = parseHomeConfigWebAccess(rawBody.webAccess)
        if (rawBody.feishu !== undefined) nextFeishu = parseHomeConfigFeishuAuth(rawBody.feishu)
      } catch (error) {
        managerWebJson(response, 400, {
          error: 'INVALID_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid auth settings',
        })
        return true
      }
      const updated = await updateHomeConfigAtomic(
        (current: HomeConfig) => ({
          ...current,
          ...(nextWebAccess !== undefined ? { webAccess: nextWebAccess } : {}),
          ...(nextFeishu !== undefined ? { auth: { ...current.auth, feishu: nextFeishu } } : {}),
        }),
        { env: { ...(auth.env ?? process.env), CORDISX_HOME: auth.homeDir } },
      )
      const effectiveOrigin = updated.webAccess?.publicOrigin ?? auth.getPublicOrigin() ?? auth.requestOrigin
      managerWebJson(response, 200, {
        webAccess: updated.webAccess ?? { enabled: false },
        feishu: updated.auth?.feishu ?? { enabled: false },
        callbackUrl: updated.auth?.feishu?.redirectUri ?? `${effectiveOrigin}/api/auth/feishu/callback`,
      })
      return true
    }
    managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  if (url.pathname === '/api/accounts' || url.pathname.startsWith('/api/accounts/')) {
    if (isGuestPrincipal(principal) || !isAdminPrincipal(principal)) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    if (!auth.accountStore) {
      managerWebJson(response, 503, { error: 'ACCOUNT_STORE_UNAVAILABLE' })
      return true
    }
    if (url.pathname === '/api/accounts') {
      if (request.method !== 'GET') {
        managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return true
      }
      const accounts = await auth.accountStore.listAccounts()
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
      const role = typeof patch.role === 'string' && ['admin', 'member', 'viewer'].includes(patch.role)
        ? patch.role as AccountRole
        : undefined
      const status = typeof patch.status === 'string' && ['active', 'pending', 'disabled'].includes(patch.status)
        ? patch.status as AccountStatus
        : undefined
      const displayName = typeof patch.displayName === 'string' ? patch.displayName : undefined
      if (role === undefined && status === undefined && displayName === undefined) {
        managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
        return true
      }
      const updated = await auth.accountStore.updateAccount(accountId, {
        ...(role !== undefined ? { role } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(displayName !== undefined ? { displayName } : {}),
      })
      if (!updated) {
        managerWebJson(response, 404, { error: 'NOT_FOUND' })
        return true
      }
      if (status === 'disabled') {
        await auth.evictAccountSessions(accountId)
      }
      managerWebJson(response, 200, { account: updated })
      return true
    }
    if (request.method === 'DELETE') {
      const deleted = await auth.accountStore.deleteAccount(accountId)
      if (!deleted) {
        managerWebJson(response, 404, { error: 'NOT_FOUND' })
        return true
      }
      await auth.evictAccountSessions(accountId)
      managerWebJson(response, 200, { deleted: true, accountId })
      return true
    }
    managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  return false
}
