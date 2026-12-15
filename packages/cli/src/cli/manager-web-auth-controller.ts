import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { type HomeConfigWebAccess } from '../config/home-config-web-auth.js'
import { stampWebTaskBindingText } from '../launcher/message-attestation.js'
import { type ManagerAccountRecord, ManagerAccountStore } from './manager-account-store.js'
import {
  AUTH_GRANT_LIFETIME_MS,
  hashAuthToken,
  ManagerAuthSessionStore,
  type PersistedAuthGrantRecord,
  type PersistedAuthKeyringRecord,
} from './manager-auth-session-store.js'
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
import { loadHomeConfig } from '../config/home-config.js'
import { resolveConfiguredAuthInstances } from './manager-auth-instances.js'
import { createControllerAuthProviderRegistry } from './manager-auth-plugin-loader.js'
import type { AuthProviderRegistry } from './manager-auth-providers.js'
import { ManagerShareStore, type ShareRecordPublic } from './manager-share-store.js'
import { embedModulePreloadLinksInHtml } from './manager-web-static-cache.js'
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
  sanitizeAuthNextPath,
  SHARE_SESSION_COOKIE_NAME,
} from './manager-web-auth-routes.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'
import { handleMeshLocalManagerApiRoutes } from '../mesh/http-routes.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import {
  embedSessionPrincipalInHtml,
  handleAuthenticatedShareRoutes,
  handlePublicShareRoutes,
  type ReadSharedSessionFn,
} from './manager-web-share-routes.js'
import type {
  ManagerSessionTerminationReason,
  ManagerWebStreamAuthorizer,
  ManagerWebStreamAuthorizeRequest,
} from './manager-web-stream.js'

export interface ManagerWebAuthControllerOptions {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly webAccess?: HomeConfigWebAccess
  readonly getPublicOrigin: () => string | undefined
  readonly authProviderRegistry?: AuthProviderRegistry
  readonly authProviderPluginDirs?: readonly string[]
  readonly discoverAuthPlugins?: boolean
  readonly authProviderFetch?: (input: string, init?: RequestInit) => Promise<Response>
  readonly authProviderApiBaseUrl?: string
  readonly cookieSuffix?: string
  readonly env?: NodeJS.ProcessEnv
  readonly htmlUrls: readonly URL[]
  readonly getModulePreloadUrls?: () => readonly string[] | undefined
  readonly mintSessionWithPrincipal: (principal: ManagerPrincipal) => Promise<{ readonly token: string }>
  readonly getSessionByToken: (token: string) => { readonly principal: ManagerPrincipal } | undefined
  readonly hasActiveRendererSession?: (token: string) => boolean
  readonly claimInitialCookieSession?: (token: string) => boolean
  readonly bindSessionAuthGrant?: (sessionToken: string, authGrantToken: string) => void
  readonly getSessionAuthGrant?: (sessionToken: string) => string | undefined
  readonly retireSessionsByAuthGrant?: (
    authGrantToken: string,
    reason?: ManagerSessionTerminationReason,
  ) => Promise<void>
  readonly retireSession: (token: string, reason?: ManagerSessionTerminationReason) => Promise<boolean>
  readonly retireSessionsWhere: (
    predicate: (principal: ManagerPrincipal) => boolean,
    reason?: ManagerSessionTerminationReason,
  ) => Promise<void>
  readonly meshService?: MeshNodeService
  readonly readSharedSession?: ReadSharedSessionFn | undefined
}

interface AuthSessionGrant {
  readonly tokenHash: string
  principal: ManagerPrincipal
  readonly providerId?: string
  readonly subject?: string
  readonly createdAt: string
  deadline: number
}

interface BrowserKeyringEntry {
  readonly tokenHashes: Set<string>
  expiresAt: number
}

function accountRecordToPrincipal(account: ManagerAccountRecord): ManagerPrincipal {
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

export function createManagerWebAuthController(options: ManagerWebAuthControllerOptions) {
  const shareStore = options.homeDir ? new ManagerShareStore(options.homeDir) : undefined
  const accountStore = options.homeDir ? new ManagerAccountStore(options.homeDir) : undefined
  const sessionStore = options.homeDir ? new ManagerAuthSessionStore(options.homeDir) : undefined
  const authGrants = new Map<string, AuthSessionGrant>()
  const rawTokensByHash = new Map<string, string>()
  const evictedGrants = new Map<
    string,
    { readonly reason: ManagerSessionTerminationReason; readonly deadline: number }
  >()
  const browserKeyrings = new Map<string, BrowserKeyringEntry>()
  const recordEvictedGrant = (tokenHash: string, reason: ManagerSessionTerminationReason): void => {
    evictedGrants.set(tokenHash, { reason, deadline: Date.now() + 5 * 60_000 })
    while (evictedGrants.size > 256) evictedGrants.delete(evictedGrants.keys().next().value!)
  }
  const getEvictedGrantReason = (token: string): ManagerSessionTerminationReason | undefined => {
    if (!token) return undefined
    const tokenHash = hashAuthToken(token)
    const entry = evictedGrants.get(tokenHash)
    if (!entry) return undefined
    if (entry.deadline <= Date.now()) {
      evictedGrants.delete(tokenHash)
      return undefined
    }
    return entry.reason
  }
  const { registry: effectiveRegistry, ensureLoaded: ensureAuthProvidersLoaded } = createControllerAuthProviderRegistry(
    {
      authProviderRegistry: options.authProviderRegistry,
      authProviderPluginDirs: options.authProviderPluginDirs,
      discoverAuthPlugins: options.discoverAuthPlugins,
      homeDir: options.homeDir,
      env: options.env,
    },
  )

  if (sessionStore && accountStore) {
    const now = Date.now()
    const loaded = sessionStore.loadSync(now)
    const accountsById = new Map(accountStore.readAllSync().map(a => [a.accountId, a]))
    for (const rec of loaded.grants) {
      const account = accountsById.get(rec.accountId)
      if (!account || account.status !== 'active') continue
      authGrants.set(rec.tokenHash, {
        tokenHash: rec.tokenHash,
        principal: accountRecordToPrincipal(account),
        ...(rec.providerId ? { providerId: rec.providerId } : {}),
        ...(rec.subject ? { subject: rec.subject } : {}),
        createdAt: rec.createdAt,
        deadline: rec.expiresAt,
      })
    }
    for (const kr of loaded.keyrings) {
      const validHashes = kr.tokenHashes.filter(h => authGrants.has(h))
      if (validHashes.length > 0) {
        browserKeyrings.set(kr.keyringIdHash, {
          tokenHashes: new Set(validHashes),
          expiresAt: kr.expiresAt,
        })
      }
    }
  }

  const persistAuthSessions = (): Promise<void> => {
    if (!sessionStore) return Promise.resolve()
    const now = Date.now()
    const grants: PersistedAuthGrantRecord[] = []
    const validHashes = new Set<string>()
    for (const [tokenHash, grant] of authGrants.entries()) {
      if (grant.deadline <= now || isGuestPrincipal(grant.principal) || grant.principal.accountId === 'local-owner') {
        continue
      }
      validHashes.add(tokenHash)
      grants.push({
        tokenHash,
        accountId: grant.principal.accountId,
        ...(grant.providerId ? { providerId: grant.providerId } : {}),
        ...(grant.subject ? { subject: grant.subject } : {}),
        createdAt: grant.createdAt,
        expiresAt: grant.deadline,
      })
    }
    const keyrings: PersistedAuthKeyringRecord[] = []
    for (const [keyringIdHash, entry] of browserKeyrings.entries()) {
      if (entry.expiresAt <= now) continue
      const tokenHashes = [...entry.tokenHashes].filter(h => validHashes.has(h))
      if (tokenHashes.length === 0) continue
      keyrings.push({ keyringIdHash, tokenHashes, expiresAt: entry.expiresAt })
    }
    return sessionStore.save({ grants, keyrings })
  }

  const computeGrantLifetimeMs = (principal: ManagerPrincipal): number => {
    if (isGuestPrincipal(principal)) {
      return principal.expiresAt !== undefined
        ? Math.max(1_000, Math.min(8 * 60 * 60_000, principal.expiresAt - Date.now()))
        : 8 * 60 * 60_000
    }
    return principal.accountId === 'local-owner' ? 8 * 60 * 60_000 : AUTH_GRANT_LIFETIME_MS
  }

  const registerAuthGrant = (
    token: string,
    principal: ManagerPrincipal,
    meta?: { readonly providerId?: string; readonly subject?: string },
  ): string => {
    const tokenHash = hashAuthToken(token)
    authGrants.set(tokenHash, {
      tokenHash,
      principal,
      ...(meta?.providerId ? { providerId: meta.providerId } : {}),
      ...(meta?.subject ? { subject: meta.subject } : {}),
      createdAt: new Date().toISOString(),
      deadline: Date.now() + computeGrantLifetimeMs(principal),
    })
    rawTokensByHash.set(tokenHash, token)
    options.bindSessionAuthGrant?.(token, token)
    return tokenHash
  }

  const getValidAuthGrant = (token: string): AuthSessionGrant | undefined => {
    if (!token) return undefined
    const tokenHash = hashAuthToken(token)
    const grant = authGrants.get(tokenHash)
    if (!grant) return undefined
    if (grant.deadline <= Date.now() || isPrincipalExpired(grant.principal)) {
      authGrants.delete(tokenHash)
      rawTokensByHash.delete(tokenHash)
      void persistAuthSessions()
      return undefined
    }
    return grant
  }

  const purgeAuthGrantsWhere = (
    predicate: (principal: ManagerPrincipal) => boolean,
    reason?: ManagerSessionTerminationReason,
  ): void => {
    const removedHashes = new Set<string>()
    for (const [tokenHash, grant] of authGrants.entries()) {
      if (predicate(grant.principal)) {
        authGrants.delete(tokenHash)
        rawTokensByHash.delete(tokenHash)
        removedHashes.add(tokenHash)
        if (reason) recordEvictedGrant(tokenHash, reason)
      }
    }
    if (removedHashes.size > 0) {
      for (const [keyringIdHash, entry] of browserKeyrings.entries()) {
        for (const h of removedHashes) entry.tokenHashes.delete(h)
        if (entry.tokenHashes.size === 0) browserKeyrings.delete(keyringIdHash)
      }
      void persistAuthSessions()
    }
  }

  const getBrowserKeyringState = (request: IncomingMessage): {
    readonly keyringId: string | undefined
    readonly keyringIdHash: string | undefined
    readonly tokenHashes: string[]
  } => {
    const cookies = parseCookies(request.headers.cookie)
    const rawKeyringId = cookies.get(AUTH_KEYRING_COOKIE_NAME) ?? ''
    const candidateKeyringHash = rawKeyringId ? hashAuthToken(rawKeyringId) : ''
    const existingEntry = candidateKeyringHash ? browserKeyrings.get(candidateKeyringHash) : undefined
    const keyringId = existingEntry && existingEntry.expiresAt > Date.now() ? rawKeyringId : undefined
    const keyringIdHash = keyringId ? candidateKeyringHash : undefined
    const seen = new Set<string>()
    const tokenHashes: string[] = []
    if (keyringIdHash && existingEntry) {
      for (const tokenHash of [...existingEntry.tokenHashes]) {
        const grant = authGrants.get(tokenHash)
        if (
          !grant || grant.deadline <= Date.now() || isPrincipalExpired(grant.principal)
          || isGuestPrincipal(grant.principal)
        ) {
          existingEntry.tokenHashes.delete(tokenHash)
          continue
        }
        if (!seen.has(tokenHash)) {
          seen.add(tokenHash)
          tokenHashes.push(tokenHash)
        }
      }
    }
    const activeToken = cookies.get(AUTH_SESSION_COOKIE_NAME) ?? ''
    if (activeToken) {
      const activeGrant = getValidAuthGrant(activeToken)
      if (activeGrant && !isGuestPrincipal(activeGrant.principal) && !seen.has(activeGrant.tokenHash)) {
        seen.add(activeGrant.tokenHash)
        tokenHashes.push(activeGrant.tokenHash)
      }
    }
    return { keyringId, keyringIdHash, tokenHashes }
  }

  const addGrantToBrowserKeyring = async (
    request: IncomingMessage,
    grantToken: string,
    accountId: string,
  ): Promise<string> => {
    const state = getBrowserKeyringState(request)
    const keyringId = state.keyringId ?? randomBytes(32).toString('hex')
    const keyringIdHash = hashAuthToken(keyringId)
    let entry = browserKeyrings.get(keyringIdHash)
    if (!entry) {
      entry = { tokenHashes: new Set<string>(), expiresAt: Date.now() + AUTH_GRANT_LIFETIME_MS }
      browserKeyrings.set(keyringIdHash, entry)
    } else {
      entry.expiresAt = Date.now() + AUTH_GRANT_LIFETIME_MS
    }
    for (const existingHash of state.tokenHashes) {
      const existingGrant = authGrants.get(existingHash)
      if (!existingGrant || isGuestPrincipal(existingGrant.principal)) continue
      if (existingGrant.principal.accountId === accountId) {
        entry.tokenHashes.delete(existingHash)
      } else {
        entry.tokenHashes.add(existingHash)
      }
    }
    entry.tokenHashes.add(hashAuthToken(grantToken))
    await persistAuthSessions()
    return keyringId
  }

  const listBrowserAccounts = async (
    request: IncomingMessage,
    activeAccountId: string,
  ): Promise<readonly BrowserSignedInAccountSummary[]> => {
    await ensureAuthProvidersLoaded()
    const configuredInstances = options.homeDir
      ? resolveConfiguredAuthInstances(
        (await loadHomeConfig({ env: { ...(options.env ?? process.env), CORDISX_HOME: options.homeDir } }).catch(
          () => undefined,
        ))?.auth,
        effectiveRegistry,
      )
      : []
    const { tokenHashes } = getBrowserKeyringState(request)
    const byAccount = new Map<string, BrowserSignedInAccountSummary>()
    for (const tokenHash of tokenHashes) {
      const grant = authGrants.get(tokenHash)
      if (
        !grant || grant.deadline <= Date.now() || isGuestPrincipal(grant.principal)
        || grant.principal.accountId === 'local-owner'
      ) {
        continue
      }
      const accountId = grant.principal.accountId
      const stored = accountStore ? await accountStore.getAccount(accountId) : undefined
      if (accountStore && (!stored || stored.status !== 'active')) continue
      const identity = stored?.identities.find(id => !grant.providerId || id.providerId === grant.providerId)
        ?? stored?.identities[0]
      const providerId = grant.providerId ?? identity?.providerId ?? 'external'
      const matchedInstance = configuredInstances.find(item => item.id === providerId)
      const provider = effectiveRegistry.get(matchedInstance?.type ?? providerId)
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
        providerLabel: matchedInstance?.displayName ?? provider?.label ?? providerId,
        ...(provider?.labelEn && !matchedInstance ? { providerLabelEn: provider.labelEn } : {}),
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
    let matchedHash: string | undefined
    let matchedGrant: AuthSessionGrant | undefined
    for (const tokenHash of state.tokenHashes) {
      const grant = authGrants.get(tokenHash)
      if (
        grant && grant.deadline > Date.now() && !isGuestPrincipal(grant.principal)
        && grant.principal.accountId === targetAccountId
      ) {
        matchedHash = tokenHash
        matchedGrant = grant
      }
    }
    if (!matchedHash || !matchedGrant) {
      return { ok: false, error: 'ACCOUNT_NOT_SIGNED_IN' }
    }
    if (accountStore) {
      const stored = await accountStore.getAccount(targetAccountId)
      if (!stored || stored.status !== 'active') {
        authGrants.delete(matchedHash)
        rawTokensByHash.delete(matchedHash)
        if (state.keyringIdHash) browserKeyrings.get(state.keyringIdHash)?.tokenHashes.delete(matchedHash)
        await persistAuthSessions()
        return { ok: false, error: 'ACCOUNT_UNAVAILABLE' }
      }
      matchedGrant.principal = accountRecordToPrincipal(stored)
    }
    let grantToken = rawTokensByHash.get(matchedHash)
    if (!grantToken) {
      const minted = await options.mintSessionWithPrincipal(matchedGrant.principal)
      grantToken = minted.token
      const newHash = registerAuthGrant(grantToken, matchedGrant.principal, {
        ...(matchedGrant.providerId ? { providerId: matchedGrant.providerId } : {}),
        ...(matchedGrant.subject ? { subject: matchedGrant.subject } : {}),
      })
      authGrants.delete(matchedHash)
      if (state.keyringIdHash) {
        const entry = browserKeyrings.get(state.keyringIdHash)
        entry?.tokenHashes.delete(matchedHash)
        entry?.tokenHashes.add(newHash)
      }
    } else {
      matchedGrant.deadline = Math.max(
        matchedGrant.deadline,
        Date.now() + computeGrantLifetimeMs(matchedGrant.principal),
      )
    }
    const keyringId = await addGrantToBrowserKeyring(request, grantToken, targetAccountId)
    return { ok: true, grantToken, keyringId, accountId: targetAccountId }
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
    const activeCookieToken = parseCookies(request.headers.cookie).get(AUTH_SESSION_COOKIE_NAME) ?? ''
    const activeCookieHash = activeCookieToken ? hashAuthToken(activeCookieToken) : ''

    if (opts.all) {
      for (const tokenHash of state.tokenHashes) {
        const raw = rawTokensByHash.get(tokenHash) ?? (tokenHash === activeCookieHash ? activeCookieToken : undefined)
        authGrants.delete(tokenHash)
        rawTokensByHash.delete(tokenHash)
        recordEvictedGrant(tokenHash, 'LOGGED_OUT')
        if (raw) await options.retireSessionsByAuthGrant?.(raw, 'LOGGED_OUT')
      }
      if (state.keyringIdHash) browserKeyrings.delete(state.keyringIdHash)
      await persistAuthSessions()
      return { loggedOutActive: true, nextAccountId: null, remainingCount: 0 }
    }

    const targetAccountId = opts.accountId ?? opts.activeAccountId
    const loggedOutActive = targetAccountId === opts.activeAccountId
    const revokedHashes: string[] = []
    const remainingHashes: string[] = []
    for (const tokenHash of state.tokenHashes) {
      const grant = authGrants.get(tokenHash)
      if (!grant || grant.deadline <= Date.now() || isGuestPrincipal(grant.principal)) continue
      if (grant.principal.accountId === targetAccountId) {
        revokedHashes.push(tokenHash)
      } else {
        remainingHashes.push(tokenHash)
      }
    }
    for (const tokenHash of revokedHashes) {
      const raw = rawTokensByHash.get(tokenHash) ?? (tokenHash === activeCookieHash ? activeCookieToken : undefined)
      authGrants.delete(tokenHash)
      rawTokensByHash.delete(tokenHash)
      recordEvictedGrant(tokenHash, 'LOGGED_OUT')
      if (state.keyringIdHash) browserKeyrings.get(state.keyringIdHash)?.tokenHashes.delete(tokenHash)
      if (raw) await options.retireSessionsByAuthGrant?.(raw, 'LOGGED_OUT')
    }
    if (state.keyringIdHash && remainingHashes.length === 0) {
      browserKeyrings.delete(state.keyringIdHash)
    }
    let nextGrantToken: string | undefined
    let nextAccountId: string | null = null
    if (loggedOutActive) {
      for (const candidateHash of remainingHashes) {
        const grant = authGrants.get(candidateHash)
        if (!grant) continue
        const candidatePrincipal = grant.principal
        if (isGuestPrincipal(candidatePrincipal)) continue
        let resolvedPrincipal = candidatePrincipal
        if (accountStore) {
          const stored = await accountStore.getAccount(candidatePrincipal.accountId)
          if (!stored || stored.status !== 'active') continue
          const updated = accountRecordToPrincipal(stored)
          if (isGuestPrincipal(updated)) continue
          resolvedPrincipal = updated
          grant.principal = updated
        }
        nextAccountId = resolvedPrincipal.accountId
        nextGrantToken = rawTokensByHash.get(candidateHash)
        if (!nextGrantToken) {
          const minted = await options.mintSessionWithPrincipal(grant.principal)
          nextGrantToken = minted.token
          const newHash = registerAuthGrant(nextGrantToken, grant.principal, {
            ...(grant.providerId ? { providerId: grant.providerId } : {}),
            ...(grant.subject ? { subject: grant.subject } : {}),
          })
          authGrants.delete(candidateHash)
          if (state.keyringIdHash) {
            const entry = browserKeyrings.get(state.keyringIdHash)
            entry?.tokenHashes.delete(candidateHash)
            entry?.tokenHashes.add(newHash)
          }
        }
        break
      }
    } else {
      nextAccountId = opts.activeAccountId
    }
    await persistAuthSessions()
    return {
      loggedOutActive,
      ...(nextGrantToken ? { nextGrantToken } : {}),
      nextAccountId,
      ...(state.keyringId && remainingHashes.length > 0 ? { keyringId: state.keyringId } : {}),
      remainingCount: remainingHashes.length,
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
    const embedded = embedModulePreloadLinksInHtml(
      embedSessionPrincipalInHtml(contents, input.principal),
      options.getModulePreloadUrls?.(),
    )
    input.response.setHeader('x-cordisx-manager-document', '1')
    input.response.setHeader('cache-control', 'no-store')
    input.response.setHeader('referrer-policy', 'no-referrer')
    input.response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    input.response.end(input.request.method === 'HEAD' ? undefined : embedded)
  }

  const hasInteractiveSessionFor = (isPublicListener: boolean) => async (request: IncomingMessage) => {
    const cookies = parseCookies(request.headers.cookie)
    const authToken = cookies.get(AUTH_SESSION_COOKIE_NAME) ?? ''
    if (authToken) {
      const grant = getValidAuthGrant(authToken)
      const principal = grant?.principal ?? options.getSessionByToken(authToken)?.principal
      if (principal && !isGuestPrincipal(principal) && !isPrincipalExpired(principal)) {
        if (accountStore && principal.accountId !== 'local-owner') {
          const stored = await accountStore.getAccount(principal.accountId)
          if (stored && stored.status === 'active') return true
        } else {
          return true
        }
      }
    }
    return !isPublicListener && isLoopbackAddress(request.socket?.remoteAddress)
  }

  const shareContext = (requestOrigin: string, isPublicListener = false) => ({
    shareStore,
    getPublicOrigin: resolvePublicOrigin,
    requestOrigin,
    hasInteractiveSession: hasInteractiveSessionFor(isPublicListener),
    ...(options.readSharedSession ? { readSharedSession: options.readSharedSession } : {}),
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
      purgeAuthGrantsWhere(match, 'SHARE_REVOKED')
      await options.retireSessionsWhere(match, 'SHARE_REVOKED')
    },
    serveGuestShareDocument,
  })

  const authOptions = (requestOrigin: string, isPublicListener = false) => ({
    homeDir: options.homeDir,
    profileId: options.profileId,
    accountStore,
    authProviderRegistry: effectiveRegistry,
    ensureAuthProvidersLoaded,
    getPublicOrigin: resolvePublicOrigin,
    requestOrigin,
    ...(options.authProviderFetch ? { authProviderFetch: options.authProviderFetch } : {}),
    ...(options.authProviderApiBaseUrl ? { authProviderApiBaseUrl: options.authProviderApiBaseUrl } : {}),
    ...(options.cookieSuffix ? { cookieSuffix: options.cookieSuffix } : {}),
    ...(options.env ? { env: options.env } : {}),
    mintAccountSession: async (
      principal: ManagerPrincipal,
      meta?: { readonly providerId?: string; readonly subject?: string },
    ) => {
      const minted = await options.mintSessionWithPrincipal(principal)
      registerAuthGrant(minted.token, principal, meta)
      await persistAuthSessions()
      return minted
    },
    hasInteractiveSession: hasInteractiveSessionFor(isPublicListener),
    evictAccountSessions: async (accountId: string) => {
      const match = (principal: ManagerPrincipal) => !isGuestPrincipal(principal) && principal.accountId === accountId
      purgeAuthGrantsWhere(match, 'ACCOUNT_DISABLED')
      await options.retireSessionsWhere(match, 'ACCOUNT_DISABLED')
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
      rawTokensByHash.clear()
      browserKeyrings.clear()
    },
    hasValidAuthCookie(request: IncomingMessage): boolean {
      const cookies = parseCookies(request.headers.cookie)
      const authToken = cookies.get(AUTH_SESSION_COOKIE_NAME) ?? ''
      if (
        authToken && (getValidAuthGrant(authToken) !== undefined || options.getSessionByToken(authToken) !== undefined)
      ) {
        return true
      }
      const rendererToken = cookies.get(RENDERER_SESSION_COOKIE_NAME) ?? ''
      return rendererToken !== '' && (options.hasActiveRendererSession?.(rendererToken) ?? false)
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
      return cookies.get(AUTH_SESSION_COOKIE_NAME) ?? cookies.get(SHARE_SESSION_COOKIE_NAME) ?? ''
    },
    async exchangeCookieSession(
      request: IncomingMessage,
      opts?: { readonly preferShare?: boolean },
    ): Promise<
      | { readonly token: string }
      | { readonly error: ManagerSessionTerminationReason; readonly status: number }
      | undefined
    > {
      const cookies = parseCookies(request.headers.cookie)
      const cookieToken = opts?.preferShare
        ? (cookies.get(SHARE_SESSION_COOKIE_NAME) ?? cookies.get(AUTH_SESSION_COOKIE_NAME) ?? '')
        : (cookies.get(AUTH_SESSION_COOKIE_NAME) ?? cookies.get(SHARE_SESSION_COOKIE_NAME) ?? '')
      if (!cookieToken) return undefined
      if (options.claimInitialCookieSession?.(cookieToken) === true) {
        return { token: cookieToken }
      }
      const grant = getValidAuthGrant(cookieToken)
      if (!grant) {
        const evicted = getEvictedGrantReason(cookieToken)
        if (evicted) {
          return {
            error: evicted,
            status: evicted === 'SHARE_REVOKED' || evicted === 'SHARE_EXPIRED' ? 410 : 401,
          }
        }
        return undefined
      }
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
      const grant = getValidAuthGrant(cookieToken)
      if (grant && !isGuestPrincipal(grant.principal)) return false
      const existing = cookieToken ? options.getSessionByToken(cookieToken) : undefined
      if (existing && !isGuestPrincipal(existing.principal) && !isPrincipalExpired(existing.principal)) return false
      const next = sanitizeAuthNextPath(request.url)
      const preserveNext = next !== '/' && next !== '/manager' && next !== '/manager/'
      response.writeHead(303, {
        location: preserveNext ? `/login?next=${encodeURIComponent(next)}` : '/login',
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
      readonly isPublicListener?: boolean
    }): Promise<boolean> {
      if (
        await handlePublicShareRoutes({
          request: input.request,
          response: input.response,
          url: input.url,
          ctx: shareContext(input.requestOrigin, input.isPublicListener === true),
        })
      ) return true
      if (
        await handlePublicAuthRoutes({
          request: input.request,
          response: input.response,
          url: input.url,
          auth: authOptions(input.requestOrigin, input.isPublicListener === true),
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
              ?? (authGrants.has(hashAuthToken(input.token)) ? input.token : undefined)
            if (grantToken) {
              const grantHash = hashAuthToken(grantToken)
              authGrants.delete(grantHash)
              rawTokensByHash.delete(grantHash)
              recordEvictedGrant(grantHash, 'LOGGED_OUT')
              for (const [keyringIdHash, entry] of browserKeyrings.entries()) {
                entry.tokenHashes.delete(grantHash)
                if (entry.tokenHashes.size === 0) browserKeyrings.delete(keyringIdHash)
              }
              await persistAuthSessions()
              await options.retireSessionsByAuthGrant?.(grantToken, 'LOGGED_OUT')
            }
            await options.retireSession(input.token, 'LOGGED_OUT')
          },
          retireRendererSession: async () => {
            await options.retireSession(input.token, 'LOGGED_OUT')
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
    async stampTaskBindingPayload(
      principal: ManagerPrincipal,
      sessionToken: string,
      rawPayload: string,
    ): Promise<string> {
      if (isGuestPrincipal(principal)) return rawPayload
      let parsed: unknown
      try {
        parsed = JSON.parse(rawPayload)
      } catch {
        return rawPayload
      }
      const envelope = managerWebObject(parsed)
      if (!envelope) return rawPayload
      const taskInput = managerWebObject(envelope.input)
      if (!taskInput) return rawPayload
      const isLoopbackOwner = principal.accountId === 'local-owner' || !accountStore
      const account = !isLoopbackOwner ? await accountStore.getAccount(principal.accountId) : undefined
      if (!isLoopbackOwner && (!account || account.status !== 'active')) return rawPayload
      const authGrantToken = options.getSessionAuthGrant?.(sessionToken) ?? sessionToken
      const grant = account ? getValidAuthGrant(authGrantToken) : undefined
      const authProvider = grant?.providerId ?? account?.identities[0]?.providerId
      const stampAccount = account
        ? {
          id: account.accountId,
          displayName: account.displayName,
          role: account.role,
          ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
          ...(authProvider ? { authProvider } : {}),
          linkedIdentities: account.identities.map(identity => ({
            provider: identity.providerId,
            subject: identity.subject,
            ...(identity.displayName ? { displayName: identity.displayName } : {}),
          })),
        }
        : undefined
      const stampText = (text: string) =>
        stampWebTaskBindingText({
          text,
          homeDir: options.homeDir,
          principalAccountId: principal.accountId,
          ...(stampAccount ? { account: stampAccount } : {}),
        })
      let modified = false
      if (envelope.operation === 'create') {
        const hasAttachments = taskInput.stagedAttachments !== undefined || taskInput.fileReferences !== undefined
        if (
          typeof taskInput.initialMessage === 'string'
          && (taskInput.initialMessage.length > 0 || hasAttachments)
        ) {
          const next = await stampText(taskInput.initialMessage)
          if (next !== taskInput.initialMessage) {
            taskInput.initialMessage = next
            modified = true
          }
        } else if (account && taskInput.initialMessage === undefined && hasAttachments) {
          taskInput.initialMessage = await stampText('')
          modified = true
        }
      } else if (envelope.operation === 'submit') {
        if (typeof taskInput.message === 'string') {
          const next = await stampText(taskInput.message)
          if (next !== taskInput.message) {
            taskInput.message = next
            modified = true
          }
        }
      } else if (envelope.operation === 'control-turn' && taskInput.action === 'steer') {
        if (typeof taskInput.message === 'string') {
          const next = await stampText(taskInput.message)
          if (next !== taskInput.message) {
            taskInput.message = next
            modified = true
          }
        }
      }
      return modified ? JSON.stringify(envelope) : rawPayload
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
