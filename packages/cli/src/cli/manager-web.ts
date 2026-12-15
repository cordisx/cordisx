import { ManagerHostCodeReader } from './manager-shared-renderer-code.js'
import { isManagerDocumentAddress } from '../independent-manager/manager-document-address.js'
import { platformObservation } from '../platform-observation.js'
import {
  handleManagerRendererGraphsHttp,
  handleManagerWebRendererBootstrapHttp,
  handleManagerWebRendererOpenHttp,
  type ManagerWebOpenResult,
} from './manager-web-renderer-open.js'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extractApiKeyFromRequest } from '../auth/api-keys.js'
import type { HomeConfigWebAccess } from '../config/home-config-web-auth.js'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import {
  isGuestPrincipal,
  isPrincipalExpired,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
  toSessionPrincipalV1,
} from './manager-auth-principal.js'
import type { AuthProviderRegistry } from './manager-auth-providers.js'
import { createManagerWebAuthController } from './manager-web-auth-controller.js'
import { handlePublicBrandingRoutes } from './manager-web-branding-routes.js'
import type { StartManagerWebOptions } from './manager-web-options.js'
import { handleManagerWebServiceRoutes } from './manager-web-service-routes.js'
import { handleManagerWebUsageRoutes } from './manager-web-usage-routes.js'
import { UsageOverviewService } from '../local-history/index.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import { createManagerRendererGraphSession } from './manager-renderer-graph-session.js'
import { createManagerRendererBootstrap, ManagerRendererBootstrapCache } from './manager-renderer-bootstrap.js'
import { handleManagerRendererBundleHttp } from './manager-bundle-encoding.js'
import { managerDocumentWrite } from './manager-document-write.js'
import { permittedTaskBindingSize } from '../platform-turn-files.js'
import { MANAGER_RENDERER_BINDING_WIRE_BYTES } from '../independent-manager/owner-document-limits.js'
import { rendererManagementWrite } from '../management/renderer-operation-mode.js'
import * as managerResume from './manager-session-resume.js'
import type { ManagerRecoveryStore } from './manager-recovery-store.js'
import { listenManagerWeb, listenManagerWebPublic } from './manager-web-listener.js'
import { makeManagerSessionRoom } from './manager-web-session-capacity.js'
import { ManagerBootstrapEntries } from './manager-bootstrap-entries.js'
import { ManagerDirectSessionAttempts } from './manager-direct-session-attempts.js'
import { createManagerWebSession } from './manager-web-session-create.js'
import { createManagerBrowserSessionIdIssuer } from './manager-browser-session-id.js'
import { ManagerObservationPolls, observationRequestId } from './manager-observation-polls.js'
import type { ManagerLifecyclePolls } from './manager-lifecycle-polls.js'
import { handleManagerRendererLifecycleHttp } from './manager-renderer-lifecycle-http.js'
import { handleManagerWebAttachmentHttp } from './manager-web-attachments.js'
import { handleManagerWebChannelAvatarHttp } from './manager-web-channel-avatars.js'
import {
  attachManagerWebStream,
  type ManagerSessionTerminationReason,
  type ManagerWebStreamAuthorizer,
} from './manager-web-stream.js'
import { createManagerWebSessionRetirer } from './manager-web-session-retire.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import { canonicalManagedConsoleBrowserOrigins } from '../launcher/managed-console-browser-gateway.js'
import { canonicalManagerBrowserOrigin, isManagerBrowserOrigin } from '../independent-manager/manager-browser-origin.js'
import { managerWebBody as body, managerWebJson as json, managerWebObject as object } from './manager-web-http.js'
import { ManagerWebCompressionCache, wrapManagerWebCompression } from './manager-web-compression.js'
import {
  MANAGER_WEB_SHARED_STYLES as sharedStyles,
  MANAGER_WEB_STATIC_FILES as files,
  ManagerWebStaticAssetCache,
  resolveManagerModulePreloadUrls,
  resolveManagerWebAssetUrls,
  serveManagerWebStaticOrDocument,
} from './manager-web-static-cache.js'
import { handleMeshPeerHttpRoutes } from '../mesh/http-routes.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import { runWithMeshPrincipal } from '../mesh/principal-context.js'
import * as development from './manager-web-development.js'
import {
  createManagerPublicConsoleMapping,
  parseManagerPublicConsoleRequest,
  projectManagerPublicConsoleResult,
} from './manager-public-console.js'

const assets = new URL('../../assets/manager/', import.meta.url)
const distAssets = new URL('../../dist/assets/manager/', import.meta.url)

/** A browser-only adapter over the existing local owner; it has no profile authority of its own. */
export async function startManagerWeb(owner: ManagerOwner, options: StartManagerWebOptions = {}) {
  type BrowserSession = development.ManagerWebDevelopmentSession & {
    id: string
    principal: ManagerPrincipal
    authGrantToken?: string
    claimedByCookieExchange?: boolean
    deadline: number
    timer: NodeJS.Timeout
    controller: AbortController
    managedServicesUsed: boolean
    channelCredentialsUsed: boolean
    managedServicesStateful: boolean
    channelCredentialsStateful: boolean
    rendererOpenAttempted?: boolean
    rendererOpen?: Promise<ManagerWebOpenResult>
    rendererCommands: boolean
    rendererChannels: readonly string[]
    graphs?: ReturnType<typeof createManagerRendererGraphSession>
    rendererBootstrap?: ReturnType<typeof createManagerRendererBootstrap>
    rendererBundle?: Promise<Awaited<ReturnType<ReturnType<typeof createManagerRendererBootstrap>['prepare']>>>
    rendererPermissionKey?: string
    resources?: Set<ServerResponse>
    observations?: ManagerObservationPolls
    lifecyclePolls?: ManagerLifecyclePolls
  }
  const publicOrigin = options.publicOrigin === undefined
    ? undefined
    : canonicalManagerBrowserOrigin(options.publicOrigin)
  const devChannel = new development.ManagerWebDevelopmentChannel(options.development)
  const hostCode = new ManagerHostCodeReader()
  const bootstrapCache = new ManagerRendererBootstrapCache()
  const staticCache = new ManagerWebStaticAssetCache()
  const compressionCache = new ManagerWebCompressionCache()
  const shellHomeDir = options.homeDir ?? owner.homeDir
  const ownedUsageOverview = options.usageOverview
    ? undefined
    : new UsageOverviewService({
      ...(options.localHistory ? { localHistory: options.localHistory } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(shellHomeDir ? { homeDir: shellHomeDir } : {}),
    })
  const usageOverview = options.usageOverview ?? ownedUsageOverview
  const sessions = new Map<string, BrowserSession>()
  const browserSessionId = createManagerBrowserSessionIdIssuer(options.rendererGateway)
  const resumes = new managerResume.ManagerSessionResumeGrants(
    publicOrigin?.startsWith('https://') ?? false,
    options.recovery,
  )
  let authority = ''
  let managerOrigin = ''
  let publicListenerOrigin: string | undefined
  let publicListenerAuthority: string | undefined
  let publicServer: Server | undefined
  let streamController: ReturnType<typeof attachManagerWebStream> | undefined
  let publicStreamController: ReturnType<typeof attachManagerWebStream> | undefined
  const ownerConsoleOrigins = owner.managerConsoleOrigins === undefined
    ? undefined
    : canonicalManagedConsoleBrowserOrigins(owner.managerConsoleOrigins)
  if (
    options.publicConsoleOriginTemplates !== undefined
    && (!publicOrigin || !Array.isArray(options.publicConsoleOriginTemplates))
  ) {
    throw new Error('MANAGER_CONSOLE_MAPPING_INVALID')
  }
  const publicConsoles = options.publicConsoleOriginTemplates === undefined
    ? undefined
    : createManagerPublicConsoleMapping(publicOrigin!, ownerConsoleOrigins, options.publicConsoleOriginTemplates)
  const consoleOrigins = publicOrigin === undefined ? ownerConsoleOrigins : publicConsoles?.origins
  let bootstraps!: ManagerBootstrapEntries
  const { closedSessions, retireSession, getActiveTerminalReason } = createManagerWebSessionRetirer({
    owner,
    rendererGateway: options.rendererGateway,
    sessions,
    resumes,
    getBootstraps: () => bootstraps,
    getStreamControllers: () => [streamController, publicStreamController],
  })
  bootstraps = new ManagerBootstrapEntries(async token => await retireSession(token, false, true))
  const directAttempts = new ManagerDirectSessionAttempts(bootstraps)
  const issueUrl = (onRetire?: () => Promise<void>) => `${managerOrigin}/#${bootstraps.issue(onRetire)}`
  const revokeUrl = async (url: string) => await bootstraps.revoke(new URL(url).hash.slice(1))
  const touchSession = (
    token: string,
    id: string,
    managedServicesUsed: boolean,
    principal: ManagerPrincipal = LOCAL_OWNER_PRINCIPAL,
  ): BrowserSession => {
    const previous = sessions.get(token)
    if (previous) clearTimeout(previous.timer)
    const maxLifetimeMs = previous?.principal.kind === 'guest' && previous.principal.expiresAt !== undefined
      ? Math.max(1_000, Math.min(8 * 60 * 60_000, previous.principal.expiresAt - Date.now()))
      : principal.kind === 'guest' && principal.expiresAt !== undefined
      ? Math.max(1_000, Math.min(8 * 60 * 60_000, principal.expiresAt - Date.now()))
      : 8 * 60 * 60_000
    const timer = setTimeout(() => {
      void retireSession(token, options.recovery !== undefined && (previous?.principal ?? principal).kind !== 'guest')
    }, maxLifetimeMs)
    timer.unref()
    const session = previous ?? {
      id,
      principal,
      deadline: 0,
      timer,
      controller: new AbortController(),
      managedServicesUsed,
      channelCredentialsUsed: false,
      managedServicesStateful: false,
      channelCredentialsStateful: false,
      rendererCommands: false,
      rendererChannels: [],
    }
    session.deadline = Date.now() + maxLifetimeMs
    session.timer = timer
    sessions.set(token, session)
    return session
  }
  const makeSessionRoom = () => makeManagerSessionRoom(sessions, retireSession, options.recovery !== undefined)
  const mintSessionWithPrincipal = async (principal: ManagerPrincipal): Promise<{ readonly token: string }> => {
    const token = randomBytes(32).toString('hex')
    await makeSessionRoom()
    touchSession(token, browserSessionId(), false, principal)
    return { token }
  }
  const retireSessionsWhere = async (
    predicate: (principal: ManagerPrincipal) => boolean,
    terminationReason?: ManagerSessionTerminationReason,
  ): Promise<void> => {
    const tokens: string[] = []
    for (const [token, session] of sessions.entries()) {
      if (predicate(session.principal)) tokens.push(token)
    }
    await Promise.allSettled(
      tokens.map(token => retireSession(token, false, false, false, terminationReason)),
    )
  }
  const getSessionByToken = (token: string) => {
    const s = sessions.get(token)
    return s && s.deadline > Date.now() && !isPrincipalExpired(s.principal) ? s : undefined
  }
  const authController = createManagerWebAuthController({
    homeDir: shellHomeDir,
    profileId: owner.profileId,
    ...(options.webAccess ? { webAccess: options.webAccess } : {}),
    getPublicOrigin: () => publicOrigin ?? options.webAccess?.publicOrigin ?? publicListenerOrigin,
    getLocalOrigin: () => managerOrigin || undefined,
    ...(options.authProviderRegistry ? { authProviderRegistry: options.authProviderRegistry } : {}),
    ...(options.authProviderPluginDirs ? { authProviderPluginDirs: options.authProviderPluginDirs } : {}),
    ...(options.discoverAuthPlugins !== undefined ? { discoverAuthPlugins: options.discoverAuthPlugins } : {}),
    ...(options.authProviderFetch ? { authProviderFetch: options.authProviderFetch } : {}),
    ...(options.authProviderApiBaseUrl ? { authProviderApiBaseUrl: options.authProviderApiBaseUrl } : {}),
    ...(options.authCookieSuffix ? { cookieSuffix: options.authCookieSuffix } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.meshService ? { meshService: options.meshService } : {}),
    ...(options.readSharedSession ? { readSharedSession: options.readSharedSession } : {}),
    ...(options.teamConfigLayerProvider ? { teamConfigLayerProvider: options.teamConfigLayerProvider } : {}),
    htmlUrls: resolveManagerWebAssetUrls({
      assetsRoot: assets,
      distAssetsBase: distAssets,
      file: files['/'],
      shared: undefined,
    }),
    getModulePreloadUrls: () => resolveManagerModulePreloadUrls(hostCode.current),
    mintSessionWithPrincipal,
    getSessionByToken,
    hasActiveRendererSession: token => getSessionByToken(token) !== undefined,
    claimInitialCookieSession: token => {
      const existing = getSessionByToken(token)
      if (!existing || existing.rendererOpenAttempted || existing.claimedByCookieExchange) return false
      existing.claimedByCookieExchange = true
      return true
    },
    bindSessionAuthGrant: (sessionToken, authGrantToken) => {
      const targetSession = sessions.get(sessionToken)
      if (targetSession) targetSession.authGrantToken = authGrantToken
    },
    getSessionAuthGrant: sessionToken => sessions.get(sessionToken)?.authGrantToken,
    retireSessionsByAuthGrant: async (authGrantToken, terminationReason) => {
      const matchingTokens: string[] = []
      for (const [sToken, session] of sessions.entries()) {
        if (sToken === authGrantToken || session.authGrantToken === authGrantToken) matchingTokens.push(sToken)
      }
      await Promise.allSettled(
        matchingTokens.map(sToken => retireSession(sToken, false, false, false, terminationReason)),
      )
    },
    retireSession: async (token, terminationReason) =>
      await retireSession(token, false, false, false, terminationReason),
    retireSessionsWhere,
  })
  const issueResumedSession = async () => {
    if (!await owner.isCurrent().catch(() => false)) return undefined
    const token = randomBytes(32).toString('hex')
    await makeSessionRoom()
    const resume = resumes.issue(token)
    touchSession(token, browserSessionId(), false)
    return { token, resumeId: resume.id, cookie: resume.cookie }
  }
  const frameAncestors = publicOrigin === undefined
    ? "'self' app: vscode-webview: file: http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:*"
    : "'none'"
  const handleHttpRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
    isPublicListener: boolean,
  ) => {
    wrapManagerWebCompression(request, response, compressionCache)
    if (options.meshService && await handleMeshPeerHttpRoutes({ request, response, service: options.meshService })) {
      return
    }
    const dynamicPublicOrigin = isPublicListener && publicListenerAuthority === undefined && request.headers.host
        && isManagerBrowserOrigin(`http://${request.headers.host}`)
      ? `http://${request.headers.host}`
      : undefined
    const effectiveOrigin = isPublicListener
      ? (dynamicPublicOrigin ?? publicListenerOrigin ?? `http://${request.headers.host ?? authority}`)
      : managerOrigin
    const effectiveAuthority = isPublicListener
      ? (publicListenerAuthority ?? request.headers.host ?? authority)
      : authority
    response.setHeader('cache-control', 'no-store')
    response.setHeader('referrer-policy', 'no-referrer')
    response.setHeader('x-content-type-options', 'nosniff')
    if (publicOrigin !== undefined || isPublicListener) response.setHeader('x-frame-options', 'DENY')
    // Browser annotation tools inject style elements; inline scripts and style attributes stay restricted.
    response.setHeader(
      'content-security-policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; manifest-src 'self'; worker-src 'self'; connect-src 'self'; "
        + (consoleOrigins === undefined ? '' : `frame-src ${consoleOrigins.join(' ')}; `)
        + `base-uri 'none'; frame-ancestors ${isPublicListener ? "'none'" : frameAncestors}; form-action 'self'`,
    )
    if (!isPublicListener && request.headers.host !== effectiveAuthority) {
      return json(response, 403, { error: 'INVALID_HOST' })
    }
    if (
      isPublicListener && publicListenerAuthority !== undefined && request.headers.host !== publicListenerAuthority
    ) {
      return json(response, 403, { error: 'INVALID_HOST' })
    }
    const hasApiKeyHeader = extractApiKeyFromRequest(request) !== undefined
    const origin = request.headers.origin
    if (origin !== undefined && origin !== effectiveOrigin && !(hasApiKeyHeader && !request.headers.cookie)) {
      return json(response, 403, { error: 'INVALID_ORIGIN' })
    }
    const target = request.url ?? '/'
    if (target.length > 8192 || !target.startsWith('/') || target.startsWith('//')) {
      return json(response, 400, { error: 'INVALID_REQUEST' })
    }
    let url: URL
    try {
      url = new URL(target, effectiveOrigin)
      if (url.origin !== effectiveOrigin) return json(response, 400, { error: 'INVALID_REQUEST' })
    } catch {
      return json(response, 400, { error: 'INVALID_REQUEST' })
    }
    if (
      await authController.handlePublicRoutes({
        request,
        response,
        url,
        requestOrigin: effectiveOrigin,
        isPublicListener,
      })
    ) return
    if (
      await handlePublicBrandingRoutes({
        request,
        response,
        url,
        assetsRoots: [assets, distAssets],
        ...(authController.layeredConfig ? { engine: authController.layeredConfig.engine } : {}),
        ...(authController.brandingIconStore ? { iconStore: authController.brandingIconStore } : {}),
        resolveOptionalPrincipal: req => {
          const tok = authController.extractSessionToken(req, url.pathname)
          const p = tok
            ? (getSessionByToken(tok)?.principal ?? authController.getValidAuthGrant(tok)?.principal)
            : undefined
          return p && !isPrincipalExpired(p) && !isGuestPrincipal(p) ? p : undefined
        },
        resolvePolicy: authController.resolvePolicy,
      })
    ) return
    if (await devChannel.read(request, response, url, publicOrigin, sessions)) return
    if (
      (request.method === 'GET' || request.method === 'HEAD')
      && (url.pathname === '/manager' || url.pathname === '/manager/')
    ) {
      if (isPublicListener && authController.redirectUnauthenticatedPublicDocument(request, response)) {
        return
      }
      response.writeHead(303, {
        location: `/${url.search}`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      response.end()
      return
    }
    const document = isManagerDocumentAddress(url.pathname + url.search)
    const file = document ? files['/'] : url.pathname === '/' ? undefined : files[url.pathname]
    const shared = sharedStyles[url.pathname]
    if ((request.method === 'GET' || request.method === 'HEAD') && (file !== undefined || shared !== undefined)) {
      if (document && isPublicListener && authController.redirectUnauthenticatedPublicDocument(request, response)) {
        return
      }
      await serveManagerWebStaticOrDocument({
        request,
        response,
        pathname: url.pathname,
        document,
        urls: resolveManagerWebAssetUrls({ assetsRoot: assets, distAssetsBase: distAssets, file, shared }),
        staticCache,
        publicOrigin: isPublicListener ? effectiveOrigin : publicOrigin,
        homeDir: shellHomeDir,
        profileId: owner.profileId,
        modulePreloadUrls: document && authController.hasValidAuthCookie(request)
          ? resolveManagerModulePreloadUrls(hostCode.current)
          : undefined,
      })
      return
    }
    if (!url.pathname.startsWith('/api/')) return json(response, 404, { error: 'NOT_FOUND' })
    if (url.pathname === '/api/session') {
      return await createManagerWebSession({
        request,
        response,
        managerOrigin: effectiveOrigin,
        allowDirect: authController.allowDirectSession(request, isPublicListener, publicOrigin),
        issueDirect: async attempt => await directAttempts.issue(attempt, issueResumedSession),
        exchange: async (bootstrap, attempt, wantsResume) =>
          await bootstraps.exchange(bootstrap, attempt, async () => {
            const token = randomBytes(32).toString('hex')
            await makeSessionRoom()
            const resume = wantsResume ? resumes.issue(token) : undefined
            touchSession(token, browserSessionId(), false)
            return { token, ...(resume ? { resumeId: resume.id, cookie: resume.cookie } : {}) }
          }),
        exchangeCookie: async preferShare => await authController.exchangeCookieSession(request, { preferShare }),
        deleteCookie: id => resumes.deleteCookie(id),
      })
    }
    const resumeMatch = /^\/api\/session\/resume\/([a-f0-9]{64})$/u.exec(url.pathname)
    if (resumeMatch) {
      if (
        request.method !== 'POST' || origin !== managerOrigin
        || !request.headers['content-type']?.startsWith('application/json')
      ) return json(response, 403, { error: 'INVALID_ORIGIN' })
      try {
        const input = object(await body(request))
        if (!input) return json(response, 400, { error: 'INVALID_REQUEST' })
        const validResumeRequest = Object.keys(input).length === 0
          || Object.keys(input).length === 1 && typeof input.attempt === 'string'
            && /^[a-f0-9]{64}$/u.test(input.attempt)
        if (
          publicOrigin === undefined && validResumeRequest
          && !resumes.hasRecovery(resumeMatch[1]!, request.headers.cookie)
        ) {
          return json(response, 401, { error: 'RESUME_EXPIRED' })
        }
        const exchanged = await managerResume.exchangeManagerSessionResume({
          id: resumeMatch[1]!,
          cookie: request.headers.cookie,
          payload: input,
          grants: resumes,
          retireOriginal: async session => await retireSession(session, true),
          retireIssued: async session => await retireSession(session, false, false, true),
          issue: issueResumedSession,
        })
        if (exchanged.cookies) response.setHeader('set-cookie', exchanged.cookies)
        return json(response, exchanged.status, exchanged.value)
      } catch {
        return json(response, 400, { error: 'INVALID_REQUEST' })
      }
    }
    const apiKeyAuth = await authController.authenticateApiKey(request)
    if (apiKeyAuth && !apiKeyAuth.ok) {
      return json(response, 401, { error: apiKeyAuth.error })
    }
    const isApiKeyAuth = apiKeyAuth?.ok === true
    let token = ''
    let session: BrowserSession
    if (apiKeyAuth?.ok) {
      session = {
        id: `apikey_${apiKeyAuth.key.id}`,
        principal: apiKeyAuth.principal,
        deadline: Date.now() + 60_000,
        timer: undefined as unknown as NodeJS.Timeout,
        controller: new AbortController(),
        managedServicesUsed: false,
        channelCredentialsUsed: false,
        managedServicesStateful: false,
        channelCredentialsStateful: false,
        rendererCommands: false,
        rendererChannels: [],
      }
    } else {
      token = authController.extractSessionToken(request, url.pathname)
      let previousSession = sessions.get(token)
      const isImmutableRendererStatic = (request.method === 'GET' || request.method === 'HEAD')
        && (url.pathname.startsWith('/api/renderer/host/') || url.pathname.startsWith('/api/renderer/bundle/'))
      if (
        previousSession === undefined && token
        && (!url.pathname.startsWith('/api/renderer/') || isImmutableRendererStatic)
      ) {
        const grant = authController.getValidAuthGrant(token)
        if (grant) {
          previousSession = touchSession(token, browserSessionId(), false, grant.principal)
          previousSession.authGrantToken = token
          previousSession.claimedByCookieExchange = true
        }
      }
      if (
        previousSession === undefined || previousSession.deadline <= Date.now()
        || isPrincipalExpired(previousSession.principal)
      ) {
        if (
          previousSession === undefined && request.method === 'POST' && url.pathname === '/api/renderer/close'
          && origin === effectiveOrigin && (closedSessions.get(token)?.deadline ?? 0) > Date.now()
          && request.headers['content-type']?.startsWith('application/json')
        ) {
          const input = object(await body(request).catch(() => undefined))
          if (
            input
            && (Object.keys(input).length === 0 || (Object.keys(input).length === 1 && input.preserveResume === true))
          ) {
            return await retireSession(token)
              ? json(response, 200, { closed: true })
              : json(response, 503, { error: 'RENDERER_CLOSE_UNAVAILABLE' })
          }
        }
        await retireSession(
          token,
          previousSession !== undefined && options.recovery !== undefined
            && !isGuestPrincipal(previousSession.principal),
        )
        const terminalReason = getActiveTerminalReason(token)
        if (terminalReason) {
          return json(response, 401, { error: terminalReason })
        }
        if (managerResume.mayHintManagerReconnect(request, effectiveOrigin, url.pathname, resumes)) {
          return json(response, 409, { error: 'RECONNECT_REQUIRED' })
        }
        return json(response, 401, { error: 'UNAUTHORIZED' })
      }
      session = touchSession(
        token,
        previousSession.id,
        previousSession.managedServicesUsed,
        previousSession.principal,
      )
      if (
        (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH'
          || request.method === 'DELETE') && origin !== effectiveOrigin
      ) {
        return json(response, 403, { error: 'INVALID_ORIGIN' })
      }
      if (await devChannel.write(request, response, url, publicOrigin, session)) return
      bootstraps.finalizeSession(token)
      directAttempts.finalizeSession(token)
      const finalizedResumes = resumes.finalizeSession(token)
      if (finalizedResumes.length > 0) {
        response.setHeader(
          'set-cookie',
          finalizedResumes.map(id => resumes.deleteCookie(id)),
        )
      }
    }
    const activeSession = isApiKeyAuth
      ? () => !response.destroyed && !session.controller.signal.aborted
      : () =>
        sessions.get(token) === session && session.deadline > Date.now()
        && !session.controller.signal.aborted
    let mutationDispatched = false
    let rendererWriteDispatched = false
    const scopedRequest = async (operation: PluginManagementRpcOperation, mutation = false) => {
      if (!activeSession()) throw new Error('MANAGER_SESSION_REVOKED')
      if (mutation) mutationDispatched = true
      const result = await runWithMeshPrincipal(
        session.principal,
        () => owner.request(operation, { signal: session.controller.signal }),
      )
      if (!activeSession()) throw new Error('MANAGER_SESSION_REVOKED')
      return result
    }
    const revoked = () =>
      json(response, mutationDispatched ? 503 : 401, {
        error: mutationDispatched ? 'OPERATION_RESULT_UNKNOWN' : 'UNAUTHORIZED',
      })
    const scopedReply = (value: unknown) => activeSession() ? json(response, 200, value) : revoked()
    try {
      if (!(await authController.verifyActivePrincipal(session.principal))) {
        return json(response, 401, { error: 'ACCOUNT_DISABLED' })
      }
      const policy = apiKeyAuth?.ok ? apiKeyAuth.policy : await authController.resolvePolicy(session.principal)
      if (
        await authController.handleAuthenticatedRoutes({
          request,
          response,
          url,
          requestOrigin: effectiveOrigin,
          token,
          principal: session.principal,
          policy,
          isLoopbackOwnerAllowed: authController.allowDirectSession(request, isPublicListener, publicOrigin),
          isPublicListener,
        })
      ) return
      if (
        await handleManagerRendererBundleHttp({
          request,
          response,
          target,
          pathname: url.pathname,
          owner,
          session,
          hostCode,
          activeSession,
          retireSession: async () => await retireSession(token),
        })
      ) return
      if (
        await handleManagerRendererGraphsHttp({
          request,
          response,
          pathname: url.pathname,
          target,
          owner,
          session,
          allSessions: sessions.values(),
          activeSession,
          retireSession: async () => await retireSession(token),
        })
      ) return
      if (request.method === 'GET' && url.pathname === '/api/model-preferences') {
        return scopedReply(await scopedRequest({ kind: 'codex', operation: 'model-preferences:read', input: {} }))
      }
      if (
        await handleManagerWebUsageRoutes({
          request,
          response,
          url,
          principal: session.principal,
          canManageModels: policy.can('host.models.manage'),
          usageOverview,
          activeSession,
          revoked,
        })
      ) return
      if (request.method === 'GET' && url.pathname === '/api/state') {
        if (isGuestPrincipal(session.principal)) {
          return json(response, 200, authController.guestStateProjection(owner, session.principal))
        }
        const canQueryManagement = policy.isAdmin || policy.can('host.plugins.manage')
        const canQueryServices = policy.isAdmin || policy.can('host.models.manage')
        const canQueryConfigs = policy.isAdmin || policy.hasAnyPluginConfigAccess()
        const [management, services, rendererPlugins] = await Promise.allSettled([
          canQueryManagement ? scopedRequest({ kind: 'query' }) : Promise.resolve({ status: 'restricted' }),
          canQueryServices
            ? scopedRequest({ kind: 'codex', operation: 'model-services:read', input: {} })
            : Promise.resolve({ status: 'restricted' }),
          canQueryConfigs
            ? scopedRequest({ kind: 'plugin-configuration', action: 'list' } as unknown as PluginManagementRpcOperation)
            : Promise.resolve({ status: 'restricted' }),
        ])
        if (!activeSession()) return json(response, 401, { error: 'UNAUTHORIZED' })
        return json(response, 200, {
          owner: { appId: owner.appId, profileId: owner.profileId },
          principal: toSessionPrincipalV1(session.principal, policy.toSnapshot()),
          management: management.status === 'fulfilled' ? management.value : { status: 'unavailable' },
          services: services.status === 'fulfilled' ? services.value : { status: 'unavailable' },
          rendererPlugins: rendererPlugins.status === 'fulfilled' ? rendererPlugins.value : { status: 'unavailable' },
        })
      }
      if (
        await handleManagerWebAttachmentHttp({
          request,
          response,
          url,
          owner,
          ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
          session,
          activeSession,
          revoked,
        })
      ) return
      if (
        await handleManagerWebChannelAvatarHttp({
          request,
          response,
          url,
          owner,
          session,
          activeSession,
          revoked,
          scopedRequest,
        })
      ) return
      if (request.method !== 'POST' || !request.headers['content-type']?.startsWith('application/json')) {
        return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      }
      const input = object(await body(request))
      if (!activeSession()) return json(response, 401, { error: 'UNAUTHORIZED' })
      if (!input) return json(response, 400, { error: 'INVALID_REQUEST' })
      if (!isApiKeyAuth && url.pathname === '/api/renderer/open') {
        authController.attachOwnerAuthCookie(request, response, token, session.principal, effectiveOrigin)
      }
      if (
        await handleManagerWebRendererOpenHttp({
          request,
          response,
          pathname: url.pathname,
          input,
          owner,
          gateway: options.rendererGateway,
          session,
          managerOrigin: effectiveOrigin,
          isPublicListener,
          token,
          activeSession,
          retireSession: async preserveResume => await retireSession(token, preserveResume),
          hostCode,
          bootstrapCache,
          homeDir: shellHomeDir,
          policy,
          scopedReply,
          revoked,
        })
      ) return
      if (
        await handleManagerWebRendererBootstrapHttp({
          response,
          pathname: url.pathname,
          input,
          session,
          effectiveOrigin,
          isPublicListener,
          policy,
          activeSession,
          retireSession: async preserveResume => await retireSession(token, preserveResume),
          revoked,
        })
      ) return
      if (
        url.pathname.startsWith('/api/renderer/') && await handleManagerRendererLifecycleHttp({
          path: url.pathname,
          body: input,
          session,
          gateway: options.rendererGateway,
          active: activeSession,
          request: scopedRequest,
          send: (status, value) => json(response, status, value),
          reply: scopedReply,
          revoked,
          retire: async () => await retireSession(token),
        })
      ) return
      if (url.pathname === '/api/renderer/binding') {
        if (
          Object.keys(input).length !== 2 || typeof input.channel !== 'string'
          || !session.rendererChannels.includes(input.channel) || typeof input.payload !== 'string'
          || !(input.channel === 'platform-tasks'
            ? permittedTaskBindingSize(
              input.payload,
              Buffer.byteLength(JSON.stringify(input)),
              MANAGER_RENDERER_BINDING_WIRE_BYTES,
            )
            : Buffer.byteLength(JSON.stringify(input)) <= MANAGER_RENDERER_BINDING_WIRE_BYTES)
          || session.rendererOpen === undefined || options.rendererGateway === undefined
        ) return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
        const guestBindingDecision = authController.evaluateBinding(
          session.principal,
          input.channel,
          input.payload,
          policy,
        )
        if (!guestBindingDecision.allowed) {
          return json(response, 403, { error: guestBindingDecision.reason })
        }
        const handle = await session.rendererOpen
        if (!activeSession()) return revoked()
        if (typeof handle === 'string') return json(response, 503, { error: 'RENDERER_UNAVAILABLE' })
        let rendererWrite = input.channel === 'channel-credentials' || input.channel === 'desktop-package-config'
          || input.channel === 'permission-policy' || input.channel === 'permission-once'
          || input.channel === 'platform-models' || input.channel === 'platform-tasks'
          || input.channel === 'platform-mcp-apps'
        if (
          input.channel === 'platform-tasks' || input.channel === 'platform-models'
          || input.channel === 'platform-mcp-apps'
        ) {
          const envelope = object(JSON.parse(input.payload))
          if (!envelope) return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
          rendererWrite = !platformObservation(input.channel, envelope.operation)
        }
        if (input.channel === 'plugin-management') {
          const write = rendererManagementWrite(input.payload)
          if (write === undefined) return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
          rendererWrite = write
        }
        if (input.channel === 'owner-document') {
          const write = managerDocumentWrite(input.payload)
          if (write === undefined) return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
          rendererWrite = write
        }
        let accountToggle = false
        let consoleRequest: ReturnType<typeof parseManagerPublicConsoleRequest>
        if (input.channel === 'service-config') {
          try {
            const envelope = object(JSON.parse(input.payload))
            if (!envelope || !['list', 'mutate'].includes(String(envelope.operation))) {
              return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
            }
            rendererWrite = envelope.operation === 'mutate'
          } catch {
            return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
          }
        }
        if (input.channel === 'managed-service-ui') {
          try {
            const envelope = object(JSON.parse(input.payload))
            accountToggle = envelope?.operation === 'toggleAccount'
            if (envelope?.operation === 'consoleBrowser') {
              consoleRequest = parseManagerPublicConsoleRequest(envelope, session.id, session.controller.signal)
              if (!consoleRequest) return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
              if (consoleRequest.action === 'retire') publicConsoles?.retire(consoleRequest.view)
            }
            rendererWrite = envelope?.operation === 'authenticate' || envelope?.operation === 'logout' || accountToggle
          } catch {
            return json(response, 400, { error: 'RENDERER_BINDING_UNAVAILABLE' })
          }
        }
        if (rendererWrite) {
          rendererWriteDispatched = true
          response.once('close', () => {
            if (!response.writableFinished) void retireSession(token).catch(() => false)
          })
        }
        const stampedPayload = input.channel === 'platform-tasks'
          ? await authController.stampTaskBindingPayload(session.principal, token, input.payload)
          : input.payload
        // The owner validates channels; the browser cannot choose its private session handle.
        const operation: PluginManagementRpcOperation = {
          kind: 'manager-renderer',
          action: 'call',
          gateway: options.rendererGateway,
          browserSessionId: session.id,
          handle,
          channel: input.channel,
          payload: stampedPayload,
        }
        const observationId = observationRequestId(input.channel, input.payload)
        let result: Record<string, unknown> | undefined
        if (observationId !== undefined) {
          session.observations ??= new ManagerObservationPolls()
          const respondAsync = request.headers.prefer === 'respond-async'
          const polled = await session.observations.poll(
            observationId,
            input.payload,
            async () => await scopedRequest(operation),
            respondAsync,
          )
          if (!activeSession()) return revoked()
          if (polled.status === 'pending') {
            if (respondAsync) response.setHeader('preference-applied', 'respond-async')
            return json(response, 202, { status: 'pending' })
          }
          result = object(polled.value)
        } else {
          result = object(await scopedRequest(operation, rendererWrite))
        }
        if (rendererWrite && result?.status === 'unknown') {
          await retireSession(token)
          return json(response, 503, { error: 'OPERATION_RESULT_UNKNOWN' })
        }
        if (
          input.channel === 'permission-policy' && result?.status === 'unavailable'
          && Object.keys(result).length === 1
        ) {
          // The owner returns unavailable only before dispatch. This exact
          // receipt permits a bounded transport retry of the same user proof.
          mutationDispatched = false
          if (!activeSession()) return revoked()
          return json(response, 503, { error: 'PERMISSION_WRITE_NOT_DISPATCHED' })
        }
        if (
          (input.channel === 'desktop-package-config' || accountToggle) && result?.status === 'unavailable'
          && Object.keys(result).length === 1
        ) {
          // An unavailable write has not reached its handler. Preserve the
          // session instead of treating a busy owner as an uncertain mutation.
          let requestId: unknown
          try {
            requestId = object(JSON.parse(input.payload))?.requestId
          } catch { /* Invalid requests remain unavailable. */ }
          if (typeof requestId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/u.test(requestId)) {
            mutationDispatched = false
            return scopedReply(
              accountToggle
                ? { requestId, ok: false, code: 'owner-unavailable' }
                : { requestId, ok: true, value: { status: 'rejected', reason: 'busy' } },
            )
          }
        }
        if (result?.status !== 'ok') return json(response, 503, { error: 'RENDERER_BINDING_UNAVAILABLE' })
        if (publicOrigin !== undefined && consoleRequest) {
          try {
            return scopedReply(projectManagerPublicConsoleResult(result.value, publicConsoles, consoleRequest))
          } catch {
            return json(response, 503, { error: 'RENDERER_BINDING_UNAVAILABLE' })
          }
        }
        return scopedReply(
          authController.filterBindingResult(session.principal, guestBindingDecision.filterTaskList, result.value),
        )
      }
      if (
        await handleManagerWebServiceRoutes({
          pathname: url.pathname,
          input,
          response,
          session,
          policy,
          activeSession,
          revoked,
          scopedRequest,
          scopedReply,
        })
      ) return
      return json(response, 404, { error: 'NOT_FOUND' })
    } catch (error) {
      // Reflect only closed categories, never backend exception text or request data.
      if (rendererWriteDispatched && mutationDispatched) {
        await retireSession(token).catch(() => false)
        if (!response.destroyed) json(response, 503, { error: 'OPERATION_RESULT_UNKNOWN' })
        return
      }
      const code = error instanceof Error ? error.message : ''
      if (code === 'MANAGER_SESSION_REVOKED' || !activeSession()) {
        return revoked()
      }
      const category = ['MANAGER_OWNER_CHANGED', 'MANAGER_OWNER_UNAVAILABLE'].includes(code)
        ? code
        : request.method === 'POST'
        ? 'OPERATION_RESULT_UNKNOWN'
        : 'OWNER_UNAVAILABLE'
      return json(response, 503, { error: category })
    }
  }
  const server = createServer((request, response) => {
    void handleHttpRequest(request, response, false)
  })
  const getPrincipalBySessionId = (id: string): ManagerPrincipal | undefined =>
    [...sessions.values()].find(s => s.id === id)?.principal
  const principalStreamAuthorizer = authController.wrapStreamAuthorizer(getPrincipalBySessionId)
  if (options.onUnavailable) server.on('error', options.onUnavailable)
  if (options.realtimeHub) {
    streamController = attachManagerWebStream({
      server,
      owner,
      hub: options.realtimeHub,
      getAuthority: () => authority,
      getManagerOrigin: () => managerOrigin,
      getSession: token => sessions.get(token),
      ...(options.rendererGateway === undefined ? {} : { rendererGateway: options.rendererGateway }),
      ...(options.authorizeStreamSubscription === undefined
        ? {}
        : { authorizeSubscription: options.authorizeStreamSubscription }),
      authorizePrincipal: principalStreamAuthorizer,
    })
  }
  const localOrigin = await listenManagerWeb(server, publicOrigin === undefined ? options.recovery : undefined)
  managerOrigin = publicOrigin ?? localOrigin
  authority = new URL(managerOrigin).host
  if (options.webAccess?.enabled) {
    const bindHost = options.webAccess.bindHost ?? '0.0.0.0'
    const bindPort = options.webAccess.port ?? 19646
    publicServer = createServer((request, response) => {
      void handleHttpRequest(request, response, true)
    })
    if (options.onUnavailable) publicServer.on('error', options.onUnavailable)
    const bound = await listenManagerWebPublic(publicServer, bindHost, bindPort)
    publicListenerOrigin = options.webAccess.publicOrigin
      ?? `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${bound.port}`
    publicListenerAuthority = options.webAccess.publicOrigin ? new URL(options.webAccess.publicOrigin).host : undefined
    if (options.realtimeHub) {
      publicStreamController = attachManagerWebStream({
        server: publicServer,
        owner,
        hub: options.realtimeHub,
        getAuthority: req =>
          publicListenerAuthority
            ?? (req?.headers.host && isManagerBrowserOrigin(`http://${req.headers.host}`)
              ? req.headers.host
              : new URL(publicListenerOrigin!).host),
        getManagerOrigin: req =>
          publicListenerAuthority === undefined && req?.headers.host
            && isManagerBrowserOrigin(`http://${req.headers.host}`)
            ? `http://${req.headers.host}`
            : publicListenerOrigin!,
        getSession: token => sessions.get(token),
        ...(options.rendererGateway === undefined ? {} : { rendererGateway: options.rendererGateway }),
        ...(options.authorizeStreamSubscription === undefined
          ? {}
          : { authorizeSubscription: options.authorizeStreamSubscription }),
        authorizePrincipal: principalStreamAuthorizer,
      })
    }
  }
  return {
    url: issueUrl(),
    origin: managerOrigin,
    localOrigin,
    publicListenerOrigin,
    directLocal: publicOrigin === undefined,
    consoleMapping: publicConsoles,
    issueUrl,
    revokeUrl,
    bootstrapCacheStats: () => bootstrapCache.stats(),
    async close(input: { readonly preserveResume?: boolean } = {}) {
      ownedUsageOverview?.close()
      devChannel.close()
      bootstrapCache.clear()
      compressionCache.clear()
      authController.clearAuthGrants()
      publicConsoles?.close()
      await bootstraps.close()
      directAttempts.close()
      const preserve = input.preserveResume === true && options.recovery !== undefined
      await Promise.allSettled([...sessions.keys()].map(token => retireSession(token, preserve)))
      await streamController?.close()
      await publicStreamController?.close()
      resumes.close(preserve)
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      if (publicServer) {
        publicServer.closeAllConnections()
        await new Promise<void>((resolve, reject) => publicServer!.close(error => error ? reject(error) : resolve()))
      }
    },
  }
}
