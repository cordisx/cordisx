import type { IncomingMessage, ServerResponse } from 'node:http'
import { type HomeConfig, loadHomeConfig } from '../config/home-config.js'
import {
  DEFAULT_AUTH_ONBOARDING_POLICY,
  type HomeConfigAuth,
  type HomeConfigWebAccess,
} from '../config/home-config-web-auth.js'
import { type EvaluatedPermissionPolicy, ROLE_ID_PATTERN } from '../rbac-policy.js'
import type { AccountRole, ManagerAccountStore } from './manager-account-store.js'
import type { ManagerRbacStore } from './manager-rbac-store.js'
import {
  ACCESS_REQUEST_SESSION_MAX_AGE_SECONDS,
  type AccessRequestSessionStore,
  buildAccessRequestSessionCookie,
  buildClearAccessRequestSessionCookie,
  handleAccountManagementRoutes,
  handleAdminAccessRequestReviewRoutes,
  handlePublicAccessRequestRoutes,
} from './manager-access-request-routes.js'
import { AUTH_GRANT_MAX_AGE_SECONDS } from './manager-auth-session-store.js'
import {
  isAdminPrincipal,
  isGuestPrincipal,
  type ManagerPrincipal,
  toSessionPrincipalV1,
} from './manager-auth-principal.js'
import { buildAuthProviderHostContext } from './manager-auth-host-context.js'
import {
  describeConfiguredAuthInstances,
  findAuthInstanceForRoute,
  handleAuthInstanceCrudRoutes,
  handleAuthSettingsRoute,
  resolveActivePublicOrigin,
} from './manager-auth-instances.js'
import type { AuthProviderRegistry } from './manager-auth-providers.js'
import {
  AUTH_KEYRING_COOKIE_NAME,
  AUTH_SESSION_COOKIE_NAME,
  buildAuthKeyringCookie,
  buildAuthModeCookie,
  buildAuthNextCookie,
  buildAuthSessionCookie,
  buildClearAuthKeyringCookie,
  buildClearAuthSessionCookie,
  buildClearScopedAndOwnedLegacyCookies,
  createManagerWebCookieNames,
  deriveCookieScopeSuffix,
  isSecureRequest,
  type ManagerWebCookieNames,
  type OwnedLegacyCookies,
  parseCookies,
} from './manager-web-cookies.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'
import { renderLoginPageHtml, sendHtmlPage } from './manager-web-login-page.js'

export {
  ACCESS_REQUEST_SESSION_COOKIE_NAME,
  AUTH_KEYRING_COOKIE_NAME,
  AUTH_MODE_COOKIE_NAME,
  AUTH_NEXT_COOKIE_NAME,
  AUTH_SESSION_COOKIE_NAME,
  buildAuthKeyringCookie,
  buildAuthSessionCookie,
  buildClearAuthKeyringCookie,
  buildClearAuthSessionCookie,
  buildClearRendererSessionCookie,
  buildClearShareSessionCookie,
  buildRendererSessionCookie,
  buildShareSessionCookie,
  createManagerWebCookieNames,
  deriveCookieScopeSuffix,
  isSecureRequest,
  type ManagerWebCookieNames,
  type OwnedLegacyCookies,
  parseCookies,
  RENDERER_SESSION_COOKIE_NAME,
  scopedCookieName,
  SHARE_SESSION_COOKIE_NAME,
} from './manager-web-cookies.js'

/** Validate a post-auth redirect target as a strict same-origin relative path. */
export function sanitizeAuthNextPath(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '/'
  const value = raw.trim()
  if (
    value.length === 0
    || value.length > 2048
    || !value.startsWith('/')
    || value.startsWith('//')
    || /[\r\n\u0000-\u001f\u007f\\]/u.test(value)
  ) {
    return '/'
  }
  try {
    const parsed = new URL(value, 'http://cordisx.invalid')
    if (parsed.origin !== 'http://cordisx.invalid') return '/'
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return '/'
    return parsed.pathname + parsed.search + parsed.hash
  } catch {
    return '/'
  }
}

function readAuthNextCookie(request: IncomingMessage, cookieName: string): string {
  const raw = parseCookies(request.headers.cookie).get(cookieName)
  if (!raw) return '/'
  try {
    return sanitizeAuthNextPath(decodeURIComponent(raw))
  } catch {
    return '/'
  }
}

function sendAuthBlockedResponse(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly errorCode: 'LOGIN_DISABLED' | 'REGISTRATION_DISABLED'
  readonly message: string
  readonly providers: readonly {
    readonly id: string
    readonly label: string
    readonly kind: string
    readonly icon?: string
    readonly badgeColor?: string
  }[]
  readonly cookies?: readonly string[]
}): void {
  if (input.cookies && input.cookies.length > 0) {
    input.response.setHeader('set-cookie', [...input.cookies])
  }
  const accept = input.request.headers.accept ?? ''
  if (accept.includes('application/json')) {
    managerWebJson(input.response, 403, { error: input.errorCode, message: input.message })
    return
  }
  sendHtmlPage(
    input.response,
    403,
    renderLoginPageHtml({
      providers: input.providers,
      error: input.errorCode,
    }),
  )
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

export interface BrowserSignedInAccountSummary {
  readonly accountId: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly role: AccountRole
  readonly providerId: string
  readonly providerLabel: string
  readonly providerLabelEn?: string
  readonly providerIcon?: string
  readonly subject: string
  readonly active: boolean
}

export interface ManagerWebAuthOptions {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly cookieNames?: ManagerWebCookieNames
  readonly inspectOwnedLegacyCookies?: (request: IncomingMessage) => OwnedLegacyCookies
  readonly accountStore: ManagerAccountStore | undefined
  readonly rbacStore?: ManagerRbacStore | undefined
  readonly accessRequestSessionStore?: AccessRequestSessionStore | undefined
  readonly getActiveAccountId?: (request: IncomingMessage) => string | undefined
  readonly authProviderRegistry: AuthProviderRegistry
  readonly ensureAuthProvidersLoaded?: () => Promise<void>
  readonly getPublicOrigin: () => string | undefined
  readonly requestOrigin: string
  readonly webAccess?: HomeConfigWebAccess | undefined
  readonly authProviderFetch?: (input: string, init?: RequestInit) => Promise<Response>
  readonly authProviderApiBaseUrl?: string
  readonly cookieSuffix?: string
  readonly env?: NodeJS.ProcessEnv
  readonly mintAccountSession: (
    principal: ManagerPrincipal,
    meta?: { readonly providerId?: string; readonly subject?: string },
  ) => Promise<{ readonly token: string }>
  readonly hasInteractiveSession?: (request: IncomingMessage) => Promise<boolean> | boolean
  readonly evictAccountSessions: (accountId: string) => Promise<void>
  readonly addGrantToBrowserKeyring?: (
    request: IncomingMessage,
    grantToken: string,
    accountId: string,
  ) => Promise<string> | string
  readonly listBrowserAccounts?: (
    request: IncomingMessage,
    activeAccountId: string,
  ) => Promise<readonly BrowserSignedInAccountSummary[]>
  readonly switchBrowserAccount?: (
    request: IncomingMessage,
    accountId: string,
  ) => Promise<
    | { readonly ok: true; readonly grantToken: string; readonly keyringId: string; readonly accountId: string }
    | { readonly ok: false; readonly error: 'ACCOUNT_NOT_SIGNED_IN' | 'ACCOUNT_UNAVAILABLE' }
  >
  readonly revokeBrowserGrants?: (
    request: IncomingMessage,
    options: { readonly activeAccountId: string; readonly accountId?: string; readonly all?: boolean },
  ) => Promise<{
    readonly loggedOutActive: boolean
    readonly nextGrantToken?: string
    readonly nextAccountId: string | null
    readonly keyringId?: string
    readonly remainingCount: number
  }>
}

async function loadWebAuthHomeConfig(homeDir: string | undefined, env?: NodeJS.ProcessEnv): Promise<{
  readonly fullConfig?: HomeConfig
  readonly webAccess?: HomeConfigWebAccess
  readonly auth?: HomeConfigAuth
}> {
  if (!homeDir) return {}
  try {
    const config = await loadHomeConfig({ env: { ...(env ?? process.env), CORDISX_HOME: homeDir } })
    return {
      fullConfig: config,
      ...(config.webAccess ? { webAccess: config.webAccess } : {}),
      ...(config.auth ? { auth: config.auth } : {}),
    }
  } catch {
    return {}
  }
}

function resolveCookieNames(auth: ManagerWebAuthOptions): ManagerWebCookieNames {
  if (auth.cookieNames) return auth.cookieNames
  if (auth.cookieSuffix?.trim()) return createManagerWebCookieNames(auth.cookieSuffix)
  return createManagerWebCookieNames(
    deriveCookieScopeSuffix({
      homeDir: auth.homeDir,
      profileId: auth.profileId,
      origin: auth.getPublicOrigin() ?? auth.requestOrigin,
    }),
  )
}

function buildHostContextForProvider(input: {
  readonly providerId: string
  readonly instanceId?: string
  readonly request: IncomingMessage
  readonly auth: ManagerWebAuthOptions
  readonly webAccess?: HomeConfigWebAccess
  readonly fullConfig?: HomeConfig
}) {
  const activeOrigin = resolveActivePublicOrigin({
    requestOrigin: input.auth.requestOrigin,
    getPublicOrigin: input.auth.getPublicOrigin,
    webAccess: input.webAccess ?? input.auth.webAccess,
  })
  const cookieNames = resolveCookieNames(input.auth)
  return buildAuthProviderHostContext({
    providerId: input.providerId,
    ...(input.instanceId ? { instanceId: input.instanceId } : {}),
    homeDir: input.auth.homeDir,
    profileId: input.auth.profileId,
    publicOrigin: activeOrigin,
    secure: isSecureRequest(input.request, activeOrigin),
    ...(cookieNames.suffix ? { cookieSuffix: cookieNames.suffix } : {}),
    env: input.auth.env ?? process.env,
    ...(input.auth.authProviderFetch ? { fetchImpl: input.auth.authProviderFetch } : {}),
    ...(input.auth.authProviderApiBaseUrl ? { apiBaseUrl: input.auth.authProviderApiBaseUrl } : {}),
    ...(input.fullConfig ? { homeConfig: input.fullConfig } : {}),
  })
}

async function describeRegisteredProviders(input: {
  readonly request: IncomingMessage
  readonly auth: ManagerWebAuthOptions
  readonly cfg: {
    readonly fullConfig?: HomeConfig
    readonly webAccess?: HomeConfigWebAccess
    readonly auth?: HomeConfigAuth
  }
  readonly includeConfig: boolean
}) {
  const activeOrigin = resolveActivePublicOrigin({
    requestOrigin: input.auth.requestOrigin,
    getPublicOrigin: input.auth.getPublicOrigin,
    webAccess: input.cfg.webAccess ?? input.auth.webAccess,
  })
  return await describeConfiguredAuthInstances({
    request: input.request,
    auth: input.auth,
    secure: isSecureRequest(input.request, activeOrigin),
    cfg: input.cfg,
    includeConfig: input.includeConfig,
  })
}

/** Handle unauthenticated `/login`, `/api/auth/providers`, `/api/auth/providers/:id/{start,callback}` routes. */
export async function handlePublicAuthRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly auth: ManagerWebAuthOptions
}): Promise<boolean> {
  const { request, response, url, auth } = input
  const cookieNames = resolveCookieNames(auth)

  if (
    auth.accessRequestSessionStore
    && await handlePublicAccessRequestRoutes({
      request,
      response,
      url,
      requestOrigin: auth.requestOrigin,
      cookieNames,
      ...(auth.accountStore ? { accountStore: auth.accountStore } : {}),
      ...(auth.rbacStore ? { rbacStore: auth.rbacStore } : {}),
      authProviderRegistry: auth.authProviderRegistry,
      sessionStore: auth.accessRequestSessionStore,
      getPublicOrigin: auth.getPublicOrigin,
      getActiveAccountId: req => auth.getActiveAccountId?.(req),
      loadOnboardingPolicy: async () => {
        const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
        return cfg.auth?.onboardingPolicy ?? DEFAULT_AUTH_ONBOARDING_POLICY
      },
      mintAccountSession: auth.mintAccountSession,
      ...(auth.addGrantToBrowserKeyring ? { addGrantToBrowserKeyring: auth.addGrantToBrowserKeyring } : {}),
    })
  ) {
    return true
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/continue') {
    const next = sanitizeAuthNextPath(url.searchParams.get('next'))
    const activeOrigin = resolveActivePublicOrigin({
      requestOrigin: auth.requestOrigin,
      getPublicOrigin: auth.getPublicOrigin,
      webAccess: auth.webAccess,
    })
    const secure = isSecureRequest(request, activeOrigin)
    const legacyOwned = auth.inspectOwnedLegacyCookies?.(request)
    // Clear only the temporary renderer cookie; keep cordisx_share_session so
    // Browser Back to /share/:shareId stays authorized without losing access.
    const clearCookies = buildClearScopedAndOwnedLegacyCookies({
      names: cookieNames,
      secure,
      legacyOwned,
      rendererSession: true,
    })
    const interactive = await auth.hasInteractiveSession?.(request)
    if (interactive) {
      redirect303(response, next, clearCookies)
    } else {
      const loginTarget = next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`
      redirect303(response, loginTarget, clearCookies)
    }
    return true
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/providers') {
    const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
    const onboardingPolicy = cfg.auth?.onboardingPolicy ?? DEFAULT_AUTH_ONBOARDING_POLICY
    if (!onboardingPolicy.allowLogin) {
      managerWebJson(response, 200, { providers: [], instances: [], loginDisabled: true })
      return true
    }
    const described = await describeRegisteredProviders({ request, auth, cfg, includeConfig: false })
    const active = described.filter(item => item.enabled && item.ready)
    managerWebJson(response, 200, { providers: active, instances: active, loginDisabled: false })
    return true
  }

  if (request.method === 'GET' && url.pathname === '/login') {
    const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
    const onboardingPolicy = cfg.auth?.onboardingPolicy ?? DEFAULT_AUTH_ONBOARDING_POLICY
    const described = await describeRegisteredProviders({ request, auth, cfg, includeConfig: false })
    const enabledProviders = onboardingPolicy.allowLogin
      ? described
        .filter(p => p.enabled && p.configured)
        .map(p => ({
          id: p.id,
          label: p.displayName,
          kind: p.protocol,
          ...(p.icon ? { icon: p.icon } : {}),
          ...(p.badgeColor ? { badgeColor: p.badgeColor } : {}),
        }))
      : []
    const mode = url.searchParams.get('mode') === 'add' ? 'add' : 'login'
    const next = sanitizeAuthNextPath(url.searchParams.get('next'))
    sendHtmlPage(
      response,
      200,
      renderLoginPageHtml({
        providers: enabledProviders,
        mode,
        loginDisabled: !onboardingPolicy.allowLogin,
        registrationDisabled: !onboardingPolicy.allowRegistration,
        ...(next !== '/' ? { next } : {}),
        ...(url.searchParams.get('status') ? { status: url.searchParams.get('status')! } : {}),
        ...(url.searchParams.get('error') ? { error: url.searchParams.get('error')! } : {}),
      }),
    )
    return true
  }

  const providerRouteMatch = /^\/api\/auth\/providers\/([a-z0-9][a-z0-9._-]{0,63})\/(start|callback)$/u.exec(
    url.pathname,
  )
  if (request.method === 'GET' && providerRouteMatch) {
    const instanceId = providerRouteMatch[1]!
    const action = providerRouteMatch[2]!
    await auth.ensureAuthProvidersLoaded?.()
    const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
    const resolved = findAuthInstanceForRoute(instanceId, cfg.auth, auth.authProviderRegistry)
    if (!resolved) {
      redirect303(response, '/login?error=provider_not_found')
      return true
    }
    const { instance, driver: provider, effectiveConfig: providerConfig } = resolved
    const onboardingPolicy = cfg.auth?.onboardingPolicy ?? DEFAULT_AUTH_ONBOARDING_POLICY
    const hostCtx = buildHostContextForProvider({
      providerId: provider.id,
      instanceId: instance.id,
      request,
      auth,
      ...(cfg.webAccess ? { webAccess: cfg.webAccess } : {}),
      ...(cfg.fullConfig ? { fullConfig: cfg.fullConfig } : {}),
    })

    if (action === 'start') {
      if (!onboardingPolicy.allowLogin) {
        if ((request.headers.accept ?? '').includes('application/json')) {
          managerWebJson(response, 403, { error: 'LOGIN_DISABLED', message: '管理员已暂停外部账号登录。' })
        } else {
          redirect303(response, '/login?error=login_disabled')
        }
        return true
      }
      if (!instance.enabled || !provider.isEnabled(providerConfig)) {
        const described = await describeRegisteredProviders({ request, auth, cfg, includeConfig: false })
        const enabledProviders = described
          .filter(p => p.enabled && p.configured)
          .map(p => ({
            id: p.id,
            label: p.displayName,
            kind: p.protocol,
            ...(p.icon ? { icon: p.icon } : {}),
            ...(p.badgeColor ? { badgeColor: p.badgeColor } : {}),
          }))
        sendAuthBlockedResponse({
          request,
          response,
          errorCode: 'LOGIN_DISABLED',
          message: '该登录方式已被管理员禁用，当前无法登录。',
          providers: enabledProviders,
        })
        return true
      }
      try {
        const started = await provider.createAuthorizationRequest({
          request,
          config: providerConfig,
          hostCtx,
        })
        const cookies: string[] = []
        if (started.stateCookie) cookies.push(started.stateCookie)
        if (started.cookies) cookies.push(...started.cookies)
        if (url.searchParams.get('mode') === 'add') {
          cookies.push(buildAuthModeCookie(instance.id, 'add', hostCtx.secure, 600, cookieNames.authMode))
        }
        const next = sanitizeAuthNextPath(url.searchParams.get('next'))
        if (next !== '/') {
          cookies.push(buildAuthNextCookie(instance.id, next, hostCtx.secure, 600, cookieNames.authNext))
        }
        redirect303(response, started.redirectUrl, cookies.length > 0 ? cookies : undefined)
      } catch {
        redirect303(response, '/login?error=provider_not_configured')
      }
      return true
    }

    // action === 'callback'
    const clearModeCookie = buildAuthModeCookie(instance.id, '', hostCtx.secure, 0, cookieNames.authMode)
    const clearNextCookie = buildAuthNextCookie(instance.id, '', hostCtx.secure, 0, cookieNames.authNext)
    const nextTarget = readAuthNextCookie(request, cookieNames.authNext)
    if (!onboardingPolicy.allowLogin) {
      if ((request.headers.accept ?? '').includes('application/json')) {
        response.setHeader('set-cookie', [clearModeCookie, clearNextCookie])
        managerWebJson(response, 403, { error: 'LOGIN_DISABLED', message: '管理员已暂停外部账号登录。' })
      } else {
        redirect303(response, '/login?error=login_disabled', [clearModeCookie, clearNextCookie])
      }
      return true
    }
    if (!instance.enabled || !provider.isEnabled(providerConfig)) {
      const described = await describeRegisteredProviders({ request, auth, cfg, includeConfig: false })
      const enabledProviders = described
        .filter(p => p.enabled && p.configured)
        .map(p => ({
          id: p.id,
          label: p.displayName,
          kind: p.protocol,
          ...(p.icon ? { icon: p.icon } : {}),
          ...(p.badgeColor ? { badgeColor: p.badgeColor } : {}),
        }))
      sendAuthBlockedResponse({
        request,
        response,
        errorCode: 'LOGIN_DISABLED',
        message: '该登录方式已被管理员禁用，当前无法登录。',
        providers: enabledProviders,
        cookies: [clearModeCookie, clearNextCookie],
      })
      return true
    }
    if (!auth.accountStore) {
      redirect303(response, '/login?error=provider_not_configured', [clearModeCookie, clearNextCookie])
      return true
    }
    const cb = await provider.handleCallback({
      request,
      url,
      config: providerConfig,
      hostCtx,
    })
    if (!cb.ok) {
      redirect303(response, `/login?error=${encodeURIComponent(cb.errorCode)}`, [
        ...(cb.clearCookies ?? []),
        clearModeCookie,
        clearNextCookie,
      ])
      return true
    }
    const rawAllowlist = Array.isArray(providerConfig?.autoApproveAdminSubjects)
      ? providerConfig.autoApproveAdminSubjects.filter((v): v is string => typeof v === 'string')
      : undefined
    const bootstrapFirstAdmin = providerConfig?.bootstrapFirstAdmin === true
    const instanceAllowRegistration = instance.allowRegistration !== false
      && providerConfig?.allowRegistration !== false
      && providerConfig?.allowSelfRegistration !== false
    const allowRegistration = onboardingPolicy.allowRegistration && instanceAllowRegistration
    const rawInstanceDefaultRole = instance.defaultRoleId
      ?? (typeof providerConfig?.defaultRoleId === 'string' ? providerConfig.defaultRoleId : undefined)
    const instanceDefaultRole = rawInstanceDefaultRole
        && ROLE_ID_PATTERN.test(rawInstanceDefaultRole.trim())
        && rawInstanceDefaultRole.trim() !== 'admin'
      ? rawInstanceDefaultRole.trim()
      : undefined

    const result = await auth.accountStore.upsertExternalLogin({
      providerId: instance.id,
      subject: cb.identity.subject,
      displayName: cb.identity.displayName,
      ...(cb.identity.avatarUrl ? { avatarUrl: cb.identity.avatarUrl } : {}),
      ...(cb.identity.meta ? { meta: cb.identity.meta } : {}),
      ...(rawAllowlist ? { autoApproveAdminSubjects: rawAllowlist } : {}),
      bootstrapFirstAdmin,
      allowSelfRegistration: allowRegistration,
      onboardingMode: !allowRegistration ? 'invite-only' : onboardingPolicy.approvalMode,
      defaultRoleId: instanceDefaultRole ?? onboardingPolicy.defaultRoleId,
    })
    if (result.rejected === 'invite-only' || result.rejected === 'registration-disabled') {
      const cleanupCookies = [...(cb.clearCookies ?? []), clearModeCookie, clearNextCookie]
      if (!onboardingPolicy.allowRegistration && !(request.headers.accept ?? '').includes('application/json')) {
        redirect303(response, '/login?error=registration_disabled', cleanupCookies)
        return true
      }
      const described = await describeRegisteredProviders({ request, auth, cfg, includeConfig: false })
      const enabledProviders = described
        .filter(p => p.enabled && p.configured)
        .map(p => ({
          id: p.id,
          label: p.displayName,
          kind: p.protocol,
          ...(p.icon ? { icon: p.icon } : {}),
          ...(p.badgeColor ? { badgeColor: p.badgeColor } : {}),
        }))
      sendAuthBlockedResponse({
        request,
        response,
        errorCode: 'REGISTRATION_DISABLED',
        message: '该登录方式已关闭新用户注册，仅限已有账号登录。',
        providers: enabledProviders,
        cookies: cleanupCookies,
      })
      return true
    }
    if (result.account.status === 'disabled') {
      redirect303(response, '/login?status=disabled', [
        ...(cb.clearCookies ?? []),
        clearModeCookie,
        clearNextCookie,
      ])
      return true
    }
    if (result.account.status === 'pending' || result.account.status === 'rejected') {
      if (auth.accessRequestSessionStore) {
        const arToken = auth.accessRequestSessionStore.mint({
          accountId: result.account.accountId,
          providerId: instance.id,
          subject: cb.identity.subject,
        })
        redirect303(response, '/access-request', [
          ...(cb.clearCookies ?? []),
          clearModeCookie,
          clearNextCookie,
          buildAccessRequestSessionCookie(
            arToken,
            hostCtx.secure,
            ACCESS_REQUEST_SESSION_MAX_AGE_SECONDS,
            cookieNames.accessRequestSession,
          ),
        ])
        return true
      }
      redirect303(response, '/login?status=pending', [
        ...(cb.clearCookies ?? []),
        clearModeCookie,
        clearNextCookie,
      ])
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
    const legacyOwned = auth.inspectOwnedLegacyCookies?.(request)
    const minted = await auth.mintAccountSession(principal, {
      providerId: instance.id,
      subject: cb.identity.subject,
    })
    const keyringId = await auth.addGrantToBrowserKeyring?.(request, minted.token, account.accountId)
    const sessionCookie = buildAuthSessionCookie(
      minted.token,
      hostCtx.secure,
      AUTH_GRANT_MAX_AGE_SECONDS,
      cookieNames.authSession,
    )
    const responseCookies = [
      ...(cb.clearCookies ?? []),
      clearModeCookie,
      clearNextCookie,
      sessionCookie,
      ...(legacyOwned?.authSession && cookieNames.authSession !== AUTH_SESSION_COOKIE_NAME
        ? [buildClearAuthSessionCookie(hostCtx.secure, AUTH_SESSION_COOKIE_NAME)]
        : []),
      ...(keyringId
        ? [
          buildAuthKeyringCookie(keyringId, hostCtx.secure, AUTH_GRANT_MAX_AGE_SECONDS, cookieNames.authKeyring),
          ...(legacyOwned?.authKeyring && cookieNames.authKeyring !== AUTH_KEYRING_COOKIE_NAME
            ? [buildClearAuthKeyringCookie(hostCtx.secure, AUTH_KEYRING_COOKIE_NAME)]
            : []),
        ]
        : []),
      ...buildClearScopedAndOwnedLegacyCookies({
        names: cookieNames,
        secure: hostCtx.secure,
        legacyOwned,
        rendererSession: true,
      }),
    ]
    redirect303(response, nextTarget, responseCookies)
    return true
  }

  return false
}

/** Handle authenticated `/api/auth/me`, `/api/auth/switch`, `/api/auth/logout`, `/api/auth/settings`, and `/api/accounts*` routes. */
export async function handleAuthenticatedAuthRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly policy?: EvaluatedPermissionPolicy
  readonly auth: ManagerWebAuthOptions
  readonly isLoopbackOwnerAllowed?: boolean
  readonly isPublicListener?: boolean
  readonly retireCurrentSession: () => Promise<void>
  readonly retireRendererSession?: () => Promise<void>
}): Promise<boolean> {
  const { request, response, url, principal, policy, auth } = input
  const cookieNames = resolveCookieNames(auth)
  const canManageAccounts = policy ? policy.can('host.accounts.manage') : isAdminPrincipal(principal)

  if (request.method === 'GET' && url.pathname === '/api/auth/me') {
    if (isGuestPrincipal(principal)) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    const cfg = await loadWebAuthHomeConfig(auth.homeDir, auth.env)
    const described = await describeRegisteredProviders({ request, auth, cfg, includeConfig: false })
    const enabledProviders = described
      .filter(p => p.enabled && p.configured)
      .map(p => ({
        id: p.id,
        displayName: p.label,
        ...(p.labelEn ? { displayNameEn: p.labelEn } : {}),
        kind: p.kind,
        ...(p.icon ? { icon: p.icon } : {}),
      }))
    const accounts = auth.listBrowserAccounts
      ? await auth.listBrowserAccounts(request, principal.accountId)
      : []
    const activeFromKeyring = accounts.find(item => item.active)
    let activeAccount: Omit<BrowserSignedInAccountSummary, 'active'> | null = null
    if (principal.accountId !== 'local-owner') {
      if (activeFromKeyring) {
        const { active: _active, ...rest } = activeFromKeyring
        activeAccount = rest
      } else {
        const stored = auth.accountStore ? await auth.accountStore.getAccount(principal.accountId) : undefined
        const identity = stored?.identities[0]
        const matchedInstance = identity
          ? described.find(item => item.id === identity.providerId)
          : undefined
        const provider = identity
          ? auth.authProviderRegistry.get(matchedInstance?.type ?? identity.providerId)
          : undefined
        const providerLabelEn = matchedInstance?.displayNameEn ?? provider?.labelEn
        const providerIcon = matchedInstance?.icon ?? provider?.icon
        activeAccount = {
          accountId: principal.accountId,
          displayName: stored?.displayName ?? principal.displayName ?? 'User',
          ...((stored?.avatarUrl ?? principal.avatarUrl)
            ? { avatarUrl: stored?.avatarUrl ?? principal.avatarUrl }
            : {}),
          role: stored?.role ?? principal.role,
          providerId: identity?.providerId ?? 'external',
          providerLabel: matchedInstance?.displayName ?? provider?.label ?? identity?.providerId ?? 'External',
          ...(providerLabelEn ? { providerLabelEn } : {}),
          ...(providerIcon ? { providerIcon } : {}),
          subject: identity?.subject ?? principal.accountId,
        }
      }
    }
    const permissionsSnapshot = policy?.toSnapshot()
    managerWebJson(response, 200, {
      principal: toSessionPrincipalV1(principal, permissionsSnapshot),
      isLoopback: input.isLoopbackOwnerAllowed === true,
      activeAccount,
      accounts,
      enabledProviders,
      canLogout: activeAccount !== null,
      ...(permissionsSnapshot ? { permissions: permissionsSnapshot } : {}),
    })
    return true
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/switch') {
    if (isGuestPrincipal(principal)) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    const rawBody = managerWebObject(await managerWebBody(request))
    if (!rawBody) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const activeOrigin = resolveActivePublicOrigin({
      requestOrigin: auth.requestOrigin,
      getPublicOrigin: auth.getPublicOrigin,
      webAccess: auth.webAccess,
    })
    const secure = isSecureRequest(request, activeOrigin)
    if (rawBody.mode === 'loopback-owner') {
      if (input.isLoopbackOwnerAllowed !== true) {
        managerWebJson(response, 403, { error: 'FORBIDDEN' })
        return true
      }
      const legacyOwned = auth.inspectOwnedLegacyCookies?.(request)
      await (input.retireRendererSession ?? input.retireCurrentSession)()
      response.setHeader(
        'set-cookie',
        buildClearScopedAndOwnedLegacyCookies({
          names: cookieNames,
          secure,
          legacyOwned,
          authSession: true,
          rendererSession: true,
        }),
      )
      managerWebJson(response, 200, { ok: true, mode: 'loopback-owner' })
      return true
    }
    const accountId = typeof rawBody.accountId === 'string' ? rawBody.accountId.trim() : ''
    if (!accountId || !auth.switchBrowserAccount) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const legacyOwned = auth.inspectOwnedLegacyCookies?.(request)
    const switched = await auth.switchBrowserAccount(request, accountId)
    if (!switched.ok) {
      managerWebJson(response, 403, { error: switched.error })
      return true
    }
    await (input.retireRendererSession ?? input.retireCurrentSession)()
    response.setHeader('set-cookie', [
      buildAuthSessionCookie(switched.grantToken, secure, AUTH_GRANT_MAX_AGE_SECONDS, cookieNames.authSession),
      ...(legacyOwned?.authSession && cookieNames.authSession !== AUTH_SESSION_COOKIE_NAME
        ? [buildClearAuthSessionCookie(secure, AUTH_SESSION_COOKIE_NAME)]
        : []),
      buildAuthKeyringCookie(switched.keyringId, secure, AUTH_GRANT_MAX_AGE_SECONDS, cookieNames.authKeyring),
      ...(legacyOwned?.authKeyring && cookieNames.authKeyring !== AUTH_KEYRING_COOKIE_NAME
        ? [buildClearAuthKeyringCookie(secure, AUTH_KEYRING_COOKIE_NAME)]
        : []),
      ...buildClearScopedAndOwnedLegacyCookies({
        names: cookieNames,
        secure,
        legacyOwned,
        rendererSession: true,
      }),
    ])
    managerWebJson(response, 200, { ok: true, accountId: switched.accountId })
    return true
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/logout') {
    if (isGuestPrincipal(principal)) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    let bodyObj: Record<string, unknown> | undefined
    if (request.headers['content-type']?.includes('application/json')) {
      bodyObj = managerWebObject(await managerWebBody(request).catch(() => undefined))
    }
    const targetAccountId = typeof bodyObj?.accountId === 'string' && bodyObj.accountId.trim()
      ? bodyObj.accountId.trim()
      : undefined
    const logoutAll = bodyObj?.all === true
    const activeOrigin = resolveActivePublicOrigin({
      requestOrigin: auth.requestOrigin,
      getPublicOrigin: auth.getPublicOrigin,
      webAccess: auth.webAccess,
    })
    const secure = isSecureRequest(request, activeOrigin)
    const legacyOwned = auth.inspectOwnedLegacyCookies?.(request)

    if (auth.revokeBrowserGrants) {
      const result = await auth.revokeBrowserGrants(request, {
        activeAccountId: principal.accountId,
        ...(targetAccountId ? { accountId: targetAccountId } : {}),
        ...(logoutAll ? { all: true } : {}),
      })
      if (result.loggedOutActive) {
        await (input.retireRendererSession ?? input.retireCurrentSession)()
        if (result.nextGrantToken) {
          response.setHeader('set-cookie', [
            buildAuthSessionCookie(result.nextGrantToken, secure, AUTH_GRANT_MAX_AGE_SECONDS, cookieNames.authSession),
            ...(legacyOwned?.authSession && cookieNames.authSession !== AUTH_SESSION_COOKIE_NAME
              ? [buildClearAuthSessionCookie(secure, AUTH_SESSION_COOKIE_NAME)]
              : []),
            ...(result.keyringId
              ? [
                buildAuthKeyringCookie(result.keyringId, secure, AUTH_GRANT_MAX_AGE_SECONDS, cookieNames.authKeyring),
                ...(legacyOwned?.authKeyring && cookieNames.authKeyring !== AUTH_KEYRING_COOKIE_NAME
                  ? [buildClearAuthKeyringCookie(secure, AUTH_KEYRING_COOKIE_NAME)]
                  : []),
              ]
              : []),
            ...buildClearScopedAndOwnedLegacyCookies({
              names: cookieNames,
              secure,
              legacyOwned,
              rendererSession: true,
            }),
          ])
          managerWebJson(response, 200, { loggedOut: true, nextAccountId: result.nextAccountId })
          return true
        }
        response.setHeader('set-cookie', [
          ...buildClearScopedAndOwnedLegacyCookies({
            names: cookieNames,
            secure,
            legacyOwned,
            authSession: true,
            authKeyring: result.remainingCount === 0,
            rendererSession: true,
          }),
          buildClearAccessRequestSessionCookie(secure, cookieNames.accessRequestSession),
        ])
        managerWebJson(response, 200, {
          loggedOut: true,
          nextAccountId: null,
          redirectTo: input.isPublicListener ? '/login?status=logged-out' : '/',
        })
        return true
      }
      managerWebJson(response, 200, { loggedOut: true, nextAccountId: principal.accountId })
      return true
    }

    await input.retireCurrentSession()
    response.setHeader('set-cookie', [
      ...buildClearScopedAndOwnedLegacyCookies({
        names: cookieNames,
        secure,
        legacyOwned,
        authSession: true,
        authKeyring: true,
        rendererSession: true,
      }),
      buildClearAccessRequestSessionCookie(secure, cookieNames.accessRequestSession),
    ])
    managerWebJson(response, 200, { loggedOut: true })
    return true
  }

  if (
    url.pathname === '/api/auth/providers/instances'
    || url.pathname.startsWith('/api/auth/providers/instances/')
  ) {
    if (isGuestPrincipal(principal) || !canManageAccounts) {
      managerWebJson(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    const activeOrigin = resolveActivePublicOrigin({
      requestOrigin: auth.requestOrigin,
      getPublicOrigin: auth.getPublicOrigin,
      webAccess: auth.webAccess,
    })
    const secure = isSecureRequest(request, activeOrigin)
    return await handleAuthInstanceCrudRoutes({ request, response, url, auth, secure })
  }

  if (url.pathname === '/api/auth/settings') {
    if (isGuestPrincipal(principal) || !canManageAccounts) {
      managerWebJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.accounts.manage' })
      return true
    }
    const activeOrigin = resolveActivePublicOrigin({
      requestOrigin: auth.requestOrigin,
      getPublicOrigin: auth.getPublicOrigin,
      webAccess: auth.webAccess,
    })
    const secure = isSecureRequest(request, activeOrigin)
    return await handleAuthSettingsRoute({
      request,
      response,
      auth,
      secure,
      loadCfg: () => loadWebAuthHomeConfig(auth.homeDir, auth.env),
    })
  }

  if (
    await handleAdminAccessRequestReviewRoutes({
      request,
      response,
      url,
      principal,
      canManageAccounts,
      ...(auth.accountStore ? { accountStore: auth.accountStore } : {}),
      ...(auth.rbacStore ? { rbacStore: auth.rbacStore } : {}),
      evictAccountSessions: auth.evictAccountSessions,
    })
  ) {
    return true
  }

  return await handleAccountManagementRoutes({
    request,
    response,
    url,
    principal,
    canManageAccounts,
    ...(auth.accountStore ? { accountStore: auth.accountStore } : {}),
    ...(auth.rbacStore ? { rbacStore: auth.rbacStore } : {}),
    ...(auth.accessRequestSessionStore ? { accessRequestSessionStore: auth.accessRequestSessionStore } : {}),
    evictAccountSessions: auth.evictAccountSessions,
  })
}
