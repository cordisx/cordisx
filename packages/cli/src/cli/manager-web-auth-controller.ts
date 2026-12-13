import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HomeConfigWebAccess } from '../config/home-config-web-auth.js'
import { ManagerAccountStore } from './manager-account-store.js'
import {
  evaluateGuestRendererBinding,
  filterGuestTaskListResponse,
  isGuestBlockedApiPath,
  isGuestPrincipal,
  isGuestStreamSubscriptionAllowed,
  isLoopbackAddress,
  isPrincipalExpired,
  type ManagerPrincipal,
  toSessionPrincipalV1,
} from './manager-auth-principal.js'
import { createFeishuAuthProvider } from './auth-providers/feishu-auth-provider.js'
import { type AuthProviderRegistry, defaultAuthProviderRegistry } from './manager-auth-providers.js'
import { ManagerShareStore, type ShareRecordPublic } from './manager-share-store.js'
import {
  AUTH_KEYRING_COOKIE_NAME,
  AUTH_SESSION_COOKIE_NAME,
  type BrowserSignedInAccountSummary,
  buildAuthSessionCookie,
  buildRendererSessionCookie,
  handleAuthenticatedAuthRoutes,
  handlePublicAuthRoutes,
  isSecureRequest,
  parseCookies,
  RENDERER_SESSION_COOKIE_NAME,
} from './manager-web-auth-routes.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'
import { handleMeshLocalManagerApiRoutes } from '../mesh/http-routes.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import {
  embedSessionPrincipalInHtml,
  handleAuthenticatedShareRoutes,
  handlePublicShareRoutes,
} from './manager-web-share-routes.js'
import type { ManagerWebStreamAuthorizer, ManagerWebStreamAuthorizeRequest } from './manager-web-stream.js'

export interface ManagerWebAuthControllerOptions {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly webAccess?: HomeConfigWebAccess
  readonly getPublicOrigin: () => string | undefined
  readonly authProviderRegistry?: AuthProviderRegistry
  readonly authProviderFetch?: (input: string, init?: RequestInit) => Promise<Response>
  readonly authProviderApiBaseUrl?: string
  readonly env?: NodeJS.ProcessEnv
  readonly htmlUrls: readonly URL[]
  readonly mintSessionWithPrincipal: (principal: ManagerPrincipal) => Promise<{ readonly token: string }>
  readonly getSessionByToken: (token: string) => { readonly principal: ManagerPrincipal } | undefined
  readonly hasActiveRendererSession?: (token: string) => boolean
  readonly claimInitialCookieSession?: (token: string) => boolean
  readonly bindSessionAuthGrant?: (sessionToken: string, authGrantToken: string) => void
  readonly getSessionAuthGrant?: (sessionToken: string) => string | undefined
  readonly retireSessionsByAuthGrant?: (authGrantToken: string) => Promise<void>
  readonly retireSession: (token: string) => Promise<boolean>
  readonly retireSessionsWhere: (predicate: (principal: ManagerPrincipal) => boolean) => Promise<void>
  readonly meshService?: MeshNodeService
}

interface AuthSessionGrant {
  principal: ManagerPrincipal
  readonly providerId?: string
  readonly subject?: string
  deadline: number
}

export function createManagerWebAuthController(options: ManagerWebAuthControllerOptions) {
  const shareStore = options.homeDir ? new ManagerShareStore(options.homeDir) : undefined
  const accountStore = options.homeDir ? new ManagerAccountStore(options.homeDir) : undefined
  const authGrants = new Map<string, AuthSessionGrant>()
  const browserKeyrings = new Map<string, Set<string>>()
  const registry = options.authProviderRegistry ?? defaultAuthProviderRegistry
  if (!options.authProviderRegistry && !registry.get('feishu')) {
    registry.register(createFeishuAuthProvider())
  }

  const computeGrantLifetimeMs = (principal: ManagerPrincipal): number =>
    principal.kind === 'guest' && principal.expiresAt !== undefined
      ? Math.max(1_000, Math.min(8 * 60 * 60_000, principal.expiresAt - Date.now()))
      : 8 * 60 * 60_000

  const registerAuthGrant = (
    token: string,
    principal: ManagerPrincipal,
    meta?: { readonly providerId?: string; readonly subject?: string },
  ): void => {
    authGrants.set(token, {
      principal,
      ...(meta?.providerId ? { providerId: meta.providerId } : {}),
      ...(meta?.subject ? { subject: meta.subject } : {}),
      deadline: Date.now() + computeGrantLifetimeMs(principal),
    })
    options.bindSessionAuthGrant?.(token, token)
  }

  const getValidAuthGrant = (token: string): AuthSessionGrant | undefined => {
    if (!token) return undefined
    const grant = authGrants.get(token)
    if (!grant) return undefined
    if (grant.deadline <= Date.now() || isPrincipalExpired(grant.principal)) {
      authGrants.delete(token)
      return undefined
    }
    return grant
  }

  const purgeAuthGrantsWhere = (predicate: (principal: ManagerPrincipal) => boolean): void => {
    const removedTokens = new Set<string>()
    for (const [token, grant] of authGrants.entries()) {
      if (predicate(grant.principal)) {
        authGrants.delete(token)
        removedTokens.add(token)
      }
    }
    if (removedTokens.size > 0) {
      for (const [keyringId, tokens] of browserKeyrings.entries()) {
        for (const token of removedTokens) tokens.delete(token)
        if (tokens.size === 0) browserKeyrings.delete(keyringId)
      }
    }
  }

  const getBrowserKeyringState = (request: IncomingMessage): {
    readonly keyringId: string | undefined
    readonly tokens: string[]
  } => {
    const cookies = parseCookies(request.headers.cookie)
    const rawKeyringId = cookies.get(AUTH_KEYRING_COOKIE_NAME) ?? ''
    const keyringId = rawKeyringId && browserKeyrings.has(rawKeyringId) ? rawKeyringId : undefined
    const seen = new Set<string>()
    const tokens: string[] = []
    if (keyringId) {
      const set = browserKeyrings.get(keyringId)!
      for (const token of [...set]) {
        const grant = getValidAuthGrant(token)
        if (!grant || isGuestPrincipal(grant.principal)) {
          set.delete(token)
          continue
        }
        if (!seen.has(token)) {
          seen.add(token)
          tokens.push(token)
        }
      }
    }
    const activeToken = cookies.get(AUTH_SESSION_COOKIE_NAME) ?? ''
    if (activeToken && !seen.has(activeToken)) {
      const grant = getValidAuthGrant(activeToken)
      if (grant && !isGuestPrincipal(grant.principal)) {
        seen.add(activeToken)
        tokens.push(activeToken)
      }
    }
    return { keyringId, tokens }
  }

  const addGrantToBrowserKeyring = (request: IncomingMessage, grantToken: string, accountId: string): string => {
    const state = getBrowserKeyringState(request)
    const keyringId = state.keyringId ?? randomBytes(32).toString('hex')
    let set = browserKeyrings.get(keyringId)
    if (!set) {
      set = new Set<string>()
      browserKeyrings.set(keyringId, set)
    }
    for (const existingToken of state.tokens) {
      const existingGrant = getValidAuthGrant(existingToken)
      if (!existingGrant || isGuestPrincipal(existingGrant.principal)) continue
      if (existingGrant.principal.accountId === accountId) {
        set.delete(existingToken)
      } else {
        set.add(existingToken)
      }
    }
    set.add(grantToken)
    return keyringId
  }

  const listBrowserAccounts = async (
    request: IncomingMessage,
    activeAccountId: string,
  ): Promise<readonly BrowserSignedInAccountSummary[]> => {
    const { tokens } = getBrowserKeyringState(request)
    const byAccount = new Map<string, BrowserSignedInAccountSummary>()
    for (const token of tokens) {
      const grant = getValidAuthGrant(token)
      if (!grant || isGuestPrincipal(grant.principal) || grant.principal.accountId === 'local-owner') continue
      const accountId = grant.principal.accountId
      const stored = accountStore ? await accountStore.getAccount(accountId) : undefined
      if (accountStore && (!stored || stored.status !== 'active')) continue
      const identity = stored?.identities.find(id => !grant.providerId || id.providerId === grant.providerId)
        ?? stored?.identities[0]
      const providerId = grant.providerId ?? identity?.providerId ?? 'external'
      const provider = registry.get(providerId)
      const displayName = stored?.displayName ?? grant.principal.displayName ?? accountId
      const avatarUrl = stored?.avatarUrl ?? grant.principal.avatarUrl
      const role = stored?.role ?? grant.principal.role
      const subject = grant.subject ?? identity?.subject ?? accountId
      byAccount.set(accountId, {
        accountId,
        displayName,
        ...(avatarUrl ? { avatarUrl } : {}),
        role,
        providerId,
        providerLabel: provider?.label ?? providerId,
        ...(provider?.labelEn ? { providerLabelEn: provider.labelEn } : {}),
        ...(provider?.icon ? { providerIcon: provider.icon } : {}),
        subject,
        active: accountId === activeAccountId,
      })
    }
    return [...byAccount.values()]
  }

  const switchBrowserAccount = async (
    request: IncomingMessage,
    targetAccountId: string,
  ): Promise<
    | { readonly ok: true; readonly grantToken: string; readonly keyringId: string; readonly accountId: string }
    | { readonly ok: false; readonly error: 'ACCOUNT_NOT_SIGNED_IN' | 'ACCOUNT_UNAVAILABLE' }
  > => {
    const state = getBrowserKeyringState(request)
    let matchedToken: string | undefined
    let matchedGrant: AuthSessionGrant | undefined
    for (const token of state.tokens) {
      const grant = getValidAuthGrant(token)
      if (grant && !isGuestPrincipal(grant.principal) && grant.principal.accountId === targetAccountId) {
        matchedToken = token
        matchedGrant = grant
      }
    }
    if (!matchedToken || !matchedGrant) {
      return { ok: false, error: 'ACCOUNT_NOT_SIGNED_IN' }
    }
    if (accountStore) {
      const stored = await accountStore.getAccount(targetAccountId)
      if (!stored || stored.status !== 'active') {
        authGrants.delete(matchedToken)
        if (state.keyringId) browserKeyrings.get(state.keyringId)?.delete(matchedToken)
        return { ok: false, error: 'ACCOUNT_UNAVAILABLE' }
      }
      matchedGrant.principal = stored.role === 'admin'
        ? {
          kind: 'owner',
          accountId: stored.accountId,
          role: 'admin',
          displayName: stored.displayName,
          ...(stored.avatarUrl ? { avatarUrl: stored.avatarUrl } : {}),
        }
        : {
          kind: 'member',
          accountId: stored.accountId,
          role: stored.role,
          displayName: stored.displayName,
          ...(stored.avatarUrl ? { avatarUrl: stored.avatarUrl } : {}),
        }
    }
    matchedGrant.deadline = Math.max(matchedGrant.deadline, Date.now() + computeGrantLifetimeMs(matchedGrant.principal))
    const keyringId = addGrantToBrowserKeyring(request, matchedToken, targetAccountId)
    return { ok: true, grantToken: matchedToken, keyringId, accountId: targetAccountId }
  }

  const revokeBrowserGrants = async (
    request: IncomingMessage,
    opts: { readonly activeAccountId: string; readonly accountId?: string; readonly all?: boolean },
  ): Promise<{
    readonly loggedOutActive: boolean
    readonly nextGrantToken?: string
    readonly nextAccountId: string | null
    readonly keyringId?: string
    readonly remainingCount: number
  }> => {
    const state = getBrowserKeyringState(request)
    if (opts.all) {
      for (const token of state.tokens) {
        authGrants.delete(token)
        await options.retireSessionsByAuthGrant?.(token)
      }
      if (state.keyringId) browserKeyrings.delete(state.keyringId)
      return { loggedOutActive: true, nextAccountId: null, remainingCount: 0 }
    }

    const targetAccountId = opts.accountId ?? opts.activeAccountId
    const loggedOutActive = targetAccountId === opts.activeAccountId
    const revokedTokens: string[] = []
    const remainingTokens: string[] = []
    for (const token of state.tokens) {
      const grant = getValidAuthGrant(token)
      if (!grant || isGuestPrincipal(grant.principal)) continue
      if (grant.principal.accountId === targetAccountId) {
        revokedTokens.push(token)
      } else {
        remainingTokens.push(token)
      }
    }
    for (const token of revokedTokens) {
      authGrants.delete(token)
      if (state.keyringId) browserKeyrings.get(state.keyringId)?.delete(token)
      await options.retireSessionsByAuthGrant?.(token)
    }
    if (state.keyringId && remainingTokens.length === 0) {
      browserKeyrings.delete(state.keyringId)
    }
    let nextGrantToken: string | undefined
    let nextAccountId: string | null = null
    if (loggedOutActive) {
      for (const candidate of remainingTokens) {
        const grant = getValidAuthGrant(candidate)
        if (!grant || isGuestPrincipal(grant.principal)) continue
        if (accountStore) {
          const stored = await accountStore.getAccount(grant.principal.accountId)
          if (!stored || stored.status !== 'active') continue
        }
        nextGrantToken = candidate
        nextAccountId = grant.principal.accountId
        break
      }
    } else {
      nextAccountId = opts.activeAccountId
    }
    return {
      loggedOutActive,
      ...(nextGrantToken ? { nextGrantToken } : {}),
      nextAccountId,
      ...(state.keyringId && remainingTokens.length > 0 ? { keyringId: state.keyringId } : {}),
      remainingCount: remainingTokens.length,
    }
  }

  const resolvePublicOrigin = (): string | undefined => options.webAccess?.publicOrigin ?? options.getPublicOrigin()

  const serveGuestShareDocument = async (input: {
    readonly request: IncomingMessage
    readonly response: ServerResponse
    readonly share: ShareRecordPublic
    readonly principal: ManagerPrincipal
  }): Promise<void> => {
    let contents: Buffer | undefined
    for (const candidate of options.htmlUrls) {
      try {
        contents = await readFile(candidate)
        break
      } catch {
        // Try fallback asset URL
      }
    }
    if (!contents) {
      managerWebJson(input.response, 503, { error: 'MANAGER_ASSETS_UNAVAILABLE' })
      return
    }
    const embedded = embedSessionPrincipalInHtml(contents, input.principal)
    input.response.setHeader('x-cordisx-manager-document', '1')
    input.response.setHeader('cache-control', 'no-store')
    input.response.setHeader('referrer-policy', 'no-referrer')
    input.response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    input.response.end(input.request.method === 'HEAD' ? undefined : embedded)
  }

  const shareContext = (requestOrigin: string) => ({
    shareStore,
    getPublicOrigin: resolvePublicOrigin,
    requestOrigin,
    mintGuestSession: async (share: ShareRecordPublic) => {
      const expiresAt = share.expiresAt ? Date.parse(share.expiresAt) : undefined
      const principal: ManagerPrincipal = {
        kind: 'guest',
        shareId: share.shareId,
        role: 'viewer',
        scope: {
          kind: 'session',
          providerId: share.providerId,
          remoteSessionId: share.remoteSessionId,
          allowLiveStream: share.allowLiveStream,
        },
        ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
      }
      const minted = await options.mintSessionWithPrincipal(principal)
      registerAuthGrant(minted.token, principal)
      return minted
    },
    getSessionPrincipalByToken: (token: string) =>
      options.getSessionByToken(token)?.principal ?? getValidAuthGrant(token)?.principal,
    evictShareSessions: async (shareId: string) => {
      const match = (principal: ManagerPrincipal) => isGuestPrincipal(principal) && principal.shareId === shareId
      purgeAuthGrantsWhere(match)
      await options.retireSessionsWhere(match)
    },
    serveGuestShareDocument,
  })

  const authOptions = (requestOrigin: string) => ({
    homeDir: options.homeDir,
    profileId: options.profileId,
    accountStore,
    authProviderRegistry: registry,
    getPublicOrigin: resolvePublicOrigin,
    requestOrigin,
    ...(options.authProviderFetch ? { authProviderFetch: options.authProviderFetch } : {}),
    ...(options.authProviderApiBaseUrl ? { authProviderApiBaseUrl: options.authProviderApiBaseUrl } : {}),
    ...(options.env ? { env: options.env } : {}),
    mintAccountSession: async (
      principal: ManagerPrincipal,
      meta?: { readonly providerId?: string; readonly subject?: string },
    ) => {
      const minted = await options.mintSessionWithPrincipal(principal)
      registerAuthGrant(minted.token, principal, meta)
      return minted
    },
    evictAccountSessions: async (accountId: string) => {
      const match = (principal: ManagerPrincipal) => !isGuestPrincipal(principal) && principal.accountId === accountId
      purgeAuthGrantsWhere(match)
      await options.retireSessionsWhere(match)
    },
    addGrantToBrowserKeyring,
    listBrowserAccounts,
    switchBrowserAccount,
    revokeBrowserGrants,
  })

  return {
    shareStore,
    accountStore,
    resolvePublicOrigin,
    getValidAuthGrant,
    purgeAuthGrantsWhere,
    clearAuthGrants(): void {
      authGrants.clear()
      browserKeyrings.clear()
    },
    extractSessionToken(request: IncomingMessage, pathname?: string): string {
      const bearer = request.headers.authorization?.startsWith('Bearer ')
        ? request.headers.authorization.slice(7)
        : ''
      if (bearer) return bearer
      const cookies = parseCookies(request.headers.cookie)
      if (pathname?.startsWith('/api/renderer/')) {
        const rendererToken = cookies.get(RENDERER_SESSION_COOKIE_NAME) ?? ''
        if (rendererToken && (options.hasActiveRendererSession?.(rendererToken) ?? true)) {
          return rendererToken
        }
      }
      return cookies.get(AUTH_SESSION_COOKIE_NAME) ?? ''
    },
    async exchangeCookieSession(request: IncomingMessage): Promise<{ readonly token: string } | undefined> {
      const cookieToken = parseCookies(request.headers.cookie).get(AUTH_SESSION_COOKIE_NAME) ?? ''
      if (!cookieToken) return undefined
      if (options.claimInitialCookieSession?.(cookieToken) === true) {
        return { token: cookieToken }
      }
      const grant = getValidAuthGrant(cookieToken)
      if (!grant) return undefined
      const minted = await options.mintSessionWithPrincipal(grant.principal)
      options.bindSessionAuthGrant?.(minted.token, cookieToken)
      grant.deadline = Math.max(grant.deadline, Date.now() + computeGrantLifetimeMs(grant.principal))
      return minted
    },
    allowDirectSession(request: IncomingMessage, isPublicListener: boolean, configuredPublicOrigin?: string): boolean {
      if (isPublicListener || configuredPublicOrigin !== undefined) return false
      return isLoopbackAddress(request.socket.remoteAddress)
    },
    redirectUnauthenticatedPublicDocument(request: IncomingMessage, response: ServerResponse): boolean {
      const cookieToken = parseCookies(request.headers.cookie).get(AUTH_SESSION_COOKIE_NAME) ?? ''
      if (getValidAuthGrant(cookieToken)) return false
      const existing = cookieToken ? options.getSessionByToken(cookieToken) : undefined
      if (existing && !isPrincipalExpired(existing.principal)) return false
      response.writeHead(303, {
        location: '/login',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      response.end()
      return true
    },
    attachOwnerAuthCookie(
      request: IncomingMessage,
      response: ServerResponse,
      token: string,
      principal: ManagerPrincipal,
      effectiveOrigin: string,
    ): void {
      const secure = isSecureRequest(request, effectiveOrigin)
      const addedCookies: string[] = [buildRendererSessionCookie(token, secure, 8 * 60 * 60)]
      if (!isGuestPrincipal(principal)) {
        const existingAuthCookie = parseCookies(request.headers.cookie).get(AUTH_SESSION_COOKIE_NAME) ?? ''
        const hasValidAuth = existingAuthCookie !== ''
          && (getValidAuthGrant(existingAuthCookie) !== undefined
            || options.getSessionByToken(existingAuthCookie) !== undefined)
        if (!hasValidAuth) {
          registerAuthGrant(token, principal)
          addedCookies.push(buildAuthSessionCookie(token, secure, 8 * 60 * 60))
        }
      }
      const existingCookies = response.getHeader('set-cookie')
      const nextCookies = Array.isArray(existingCookies)
        ? [...existingCookies.map(String), ...addedCookies]
        : typeof existingCookies === 'string'
        ? [existingCookies, ...addedCookies]
        : addedCookies
      response.setHeader('set-cookie', nextCookies)
    },
    async handlePublicRoutes(input: {
      readonly request: IncomingMessage
      readonly response: ServerResponse
      readonly url: URL
      readonly requestOrigin: string
    }): Promise<boolean> {
      if (
        await handlePublicShareRoutes({
          request: input.request,
          response: input.response,
          url: input.url,
          ctx: shareContext(input.requestOrigin),
        })
      ) return true
      if (
        await handlePublicAuthRoutes({
          request: input.request,
          response: input.response,
          url: input.url,
          auth: authOptions(input.requestOrigin),
        })
      ) return true
      return false
    },
    async handleAuthenticatedRoutes(input: {
      readonly request: IncomingMessage
      readonly response: ServerResponse
      readonly url: URL
      readonly requestOrigin: string
      readonly token: string
      readonly principal: ManagerPrincipal
      readonly isLoopbackOwnerAllowed?: boolean
      readonly isPublicListener?: boolean
    }): Promise<boolean> {
      if (
        await handleAuthenticatedShareRoutes({
          request: input.request,
          response: input.response,
          url: input.url,
          principal: input.principal,
          ctx: shareContext(input.requestOrigin),
        })
      ) return true
      if (
        await handleAuthenticatedAuthRoutes({
          request: input.request,
          response: input.response,
          url: input.url,
          principal: input.principal,
          auth: authOptions(input.requestOrigin),
          ...(input.isLoopbackOwnerAllowed !== undefined
            ? { isLoopbackOwnerAllowed: input.isLoopbackOwnerAllowed }
            : {}),
          ...(input.isPublicListener !== undefined ? { isPublicListener: input.isPublicListener } : {}),
          retireCurrentSession: async () => {
            const grantToken = options.getSessionAuthGrant?.(input.token)
              ?? (authGrants.has(input.token) ? input.token : undefined)
            if (grantToken) {
              authGrants.delete(grantToken)
              await options.retireSessionsByAuthGrant?.(grantToken)
            }
            await options.retireSession(input.token)
          },
          retireRendererSession: async () => {
            await options.retireSession(input.token)
          },
        })
      ) return true
      if (isGuestPrincipal(input.principal) && isGuestBlockedApiPath(input.url.pathname)) {
        managerWebJson(input.response, 403, { error: 'FORBIDDEN' })
        return true
      }
      if (
        options.meshService
        && (input.url.pathname === '/api/mesh' || input.url.pathname.startsWith('/api/mesh/'))
      ) {
        const method = (input.request.method ?? 'GET').toUpperCase()
        let parsedBody: Record<string, unknown> | undefined
        if (method === 'POST') {
          if (!input.request.headers['content-type']?.startsWith('application/json')) {
            managerWebJson(input.response, 400, { error: 'INVALID_REQUEST' })
            return true
          }
          parsedBody = managerWebObject(await managerWebBody(input.request))
          if (!parsedBody) {
            managerWebJson(input.response, 400, { error: 'INVALID_REQUEST' })
            return true
          }
        }
        return await handleMeshLocalManagerApiRoutes({
          method,
          pathname: input.url.pathname,
          ...(parsedBody ? { body: parsedBody } : {}),
          principal: input.principal,
          response: input.response,
          service: options.meshService,
        })
      }
      return false
    },
    guestStateProjection(owner: { readonly appId: string; readonly profileId: string }, principal: ManagerPrincipal) {
      return {
        owner: { appId: owner.appId, profileId: owner.profileId },
        principal: toSessionPrincipalV1(principal),
        management: { status: 'restricted' },
        services: { status: 'restricted' },
        rendererPlugins: { status: 'restricted', allowedPluginIds: ['conversations'] },
      }
    },
    evaluateBinding(principal: ManagerPrincipal, channel: string, payload: string) {
      return evaluateGuestRendererBinding(principal, channel, payload)
    },
    filterBindingResult(principal: ManagerPrincipal, filterTaskList: boolean | undefined, value: unknown) {
      return filterTaskList ? filterGuestTaskListResponse(principal, value) : value
    },
    wrapStreamAuthorizer(
      getPrincipalBySessionId: (browserSessionId: string) => ManagerPrincipal | undefined,
      delegate?: ManagerWebStreamAuthorizer,
    ): ManagerWebStreamAuthorizer {
      return async (request: ManagerWebStreamAuthorizeRequest) => {
        const principal = getPrincipalBySessionId(request.browserSessionId)
        if (principal && isGuestPrincipal(principal)) {
          if (isPrincipalExpired(principal)) return false
          if (shareStore) {
            const active = await shareStore.getActiveShareById(principal.shareId)
            if (!active) return false
          }
          if (!isGuestStreamSubscriptionAllowed(principal, request)) return false
          return delegate ? await delegate(request) : true
        }
        return delegate ? await delegate(request) : true
      }
    },
  }
}
