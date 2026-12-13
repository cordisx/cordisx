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
  AUTH_SESSION_COOKIE_NAME,
  buildAuthSessionCookie,
  handleAuthenticatedAuthRoutes,
  handlePublicAuthRoutes,
  isSecureRequest,
  parseCookies,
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
  readonly retireSession: (token: string) => Promise<boolean>
  readonly retireSessionsWhere: (predicate: (principal: ManagerPrincipal) => boolean) => Promise<void>
  readonly meshService?: MeshNodeService
}

export function createManagerWebAuthController(options: ManagerWebAuthControllerOptions) {
  const shareStore = options.homeDir ? new ManagerShareStore(options.homeDir) : undefined
  const accountStore = options.homeDir ? new ManagerAccountStore(options.homeDir) : undefined
  const registry = options.authProviderRegistry ?? defaultAuthProviderRegistry
  if (!options.authProviderRegistry && !registry.get('feishu')) {
    registry.register(createFeishuAuthProvider())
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
      return await options.mintSessionWithPrincipal({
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
      })
    },
    getSessionPrincipalByToken: (token: string) => options.getSessionByToken(token)?.principal,
    evictShareSessions: async (shareId: string) => {
      await options.retireSessionsWhere(principal => isGuestPrincipal(principal) && principal.shareId === shareId)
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
    mintAccountSession: options.mintSessionWithPrincipal,
    evictAccountSessions: async (accountId: string) => {
      await options.retireSessionsWhere(principal => !isGuestPrincipal(principal) && principal.accountId === accountId)
    },
  })

  return {
    shareStore,
    accountStore,
    resolvePublicOrigin,
    extractSessionToken(request: IncomingMessage): string {
      const bearer = request.headers.authorization?.startsWith('Bearer ')
        ? request.headers.authorization.slice(7)
        : ''
      if (bearer) return bearer
      return parseCookies(request.headers.cookie).get(AUTH_SESSION_COOKIE_NAME) ?? ''
    },
    allowDirectSession(request: IncomingMessage, isPublicListener: boolean, configuredPublicOrigin?: string): boolean {
      if (isPublicListener || configuredPublicOrigin !== undefined) return false
      return isLoopbackAddress(request.socket.remoteAddress)
    },
    redirectUnauthenticatedPublicDocument(request: IncomingMessage, response: ServerResponse): boolean {
      const cookieToken = parseCookies(request.headers.cookie).get(AUTH_SESSION_COOKIE_NAME) ?? ''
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
      if (isGuestPrincipal(principal)) return
      const existingCookies = response.getHeader('set-cookie')
      const authCookie = buildAuthSessionCookie(token, isSecureRequest(request, effectiveOrigin), 8 * 60 * 60)
      const nextCookies = Array.isArray(existingCookies)
        ? [...existingCookies.map(String), authCookie]
        : typeof existingCookies === 'string'
        ? [existingCookies, authCookie]
        : [authCookie]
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
          retireCurrentSession: async () => {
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
