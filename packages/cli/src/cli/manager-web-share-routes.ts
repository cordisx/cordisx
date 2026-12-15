import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CordisXPlatformResult, CordisXSessionProjection } from '../platform-contracts.js'
import {
  isAdminPrincipal,
  isGuestPrincipal,
  type ManagerPrincipal,
  toSessionPrincipalV1,
} from './manager-auth-principal.js'
import {
  isShareActive,
  type ManagerShareStore,
  type ShareRecordPublic,
  type ShareRecordWithUrl,
  toPublicShare,
} from './manager-share-store.js'
import {
  AUTH_SESSION_COOKIE_NAME,
  buildShareSessionCookie,
  createManagerWebCookieNames,
  isSecureRequest,
  type ManagerWebCookieNames,
  parseCookies,
  readValidatedCookieToken,
  SHARE_SESSION_COOKIE_NAME,
} from './manager-web-cookies.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'
import { renderShareErrorPageHtml, sendHtmlPage } from './manager-web-login-page.js'
import { embedModulePreloadLinksInHtml } from './manager-web-static-cache.js'

const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const SESSION_ID_PATTERN = /^[^\u0000-\u001f\u007f]{1,256}$/u
const SHARE_PATH_PREFIX = '/s/'
const SHARE_VIEW_PREFIX = '/share/'

export const SESSION_PRINCIPAL_ELEMENT_ID = 'cordisx-session-principal'

export type ReadSharedSessionFn = (input: {
  readonly providerId: string
  readonly remoteSessionId: string
}) => Promise<CordisXPlatformResult<CordisXSessionProjection>>

export interface ManagerWebShareRouteContext {
  readonly shareStore: ManagerShareStore | undefined
  readonly getPublicOrigin: () => string | undefined
  readonly requestOrigin: string
  readonly cookieNames?: ManagerWebCookieNames
  readonly mintGuestSession: (share: ShareRecordPublic) => Promise<{ readonly token: string }>
  readonly getSessionPrincipalByToken: (token: string) => ManagerPrincipal | undefined
  readonly hasInteractiveSession?: (request: IncomingMessage) => Promise<boolean> | boolean
  readonly evictShareSessions: (shareId: string) => Promise<void>
  readonly readSharedSession?: ReadSharedSessionFn | undefined
  readonly serveGuestShareDocument: (input: {
    readonly request: IncomingMessage
    readonly response: ServerResponse
    readonly share: ShareRecordPublic
    readonly principal: ManagerPrincipal
  }) => Promise<void>
}

function sendShareJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  response.end(JSON.stringify(value))
}

function buildShareTranscriptJson(share: ShareRecordPublic, projection: CordisXSessionProjection) {
  const title = projection.title ?? share.title
  return {
    schemaVersion: 'cordisx.share-transcript/v1',
    share: {
      shareId: share.shareId,
      ...(share.title ? { title: share.title } : {}),
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
      allowLiveStream: share.allowLiveStream,
    },
    session: {
      providerId: projection.ref?.providerId ?? share.providerId,
      sessionId: projection.ref?.remoteSessionId ?? share.remoteSessionId,
      ...(title ? { title } : {}),
      ...(projection.state ? { status: projection.state } : {}),
      ...(projection.model?.modelId ? { modelId: projection.model.modelId } : {}),
      ...(projection.runtimeLabel ? { runtimeLabel: projection.runtimeLabel } : {}),
      ...(projection.createdAt ? { createdAt: projection.createdAt } : {}),
      ...(projection.updatedAt ? { updatedAt: projection.updatedAt } : {}),
    },
    turns: projection.turns,
    ...(projection.totalTurnCount !== undefined ? { totalTurnCount: projection.totalTurnCount } : {}),
    ...(projection.hasOlderTurns !== undefined ? { hasOlderTurns: projection.hasOlderTurns } : {}),
  }
}

export async function serveGuestShareHtmlDocument(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly htmlUrls: readonly URL[]
  readonly principal: ManagerPrincipal
  readonly modulePreloadUrls?: readonly string[] | undefined
}): Promise<void> {
  let contents: Buffer | undefined
  for (const candidate of input.htmlUrls) {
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
    input.modulePreloadUrls,
  )
  input.response.setHeader('x-cordisx-manager-document', '1')
  input.response.setHeader('cache-control', 'no-store')
  input.response.setHeader('referrer-policy', 'no-referrer')
  input.response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  input.response.end(input.request.method === 'HEAD' ? undefined : embedded)
}

export function embedSessionPrincipalInHtml(html: Buffer, principal: ManagerPrincipal): Buffer {
  const serialized = JSON.stringify(toSessionPrincipalV1(principal))
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
  const tag = `<script id="${SESSION_PRINCIPAL_ELEMENT_ID}" type="application/json">${serialized}</script>`
  const text = html.toString('utf8')
  const headClose = text.indexOf('</head>')
  if (headClose < 0) return Buffer.from(`${tag}\n${text}`, 'utf8')
  return Buffer.from(`${text.slice(0, headClose)}${tag}\n${text.slice(headClose)}`, 'utf8')
}

/** Handle public `/s/:token` redemption and `/share/:shareId` guest entry routes. */
export async function handlePublicShareRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly ctx: ManagerWebShareRouteContext
}): Promise<boolean> {
  const { request, response, url, ctx } = input

  if (request.method === 'GET' && url.pathname.startsWith(SHARE_PATH_PREFIX)) {
    const rawSegment = decodeURIComponent(url.pathname.slice(SHARE_PATH_PREFIX.length))
    const wantsJsonByExt = rawSegment.endsWith('.json')
    const wantsJsonByQuery = url.searchParams.get('format')?.toLowerCase() === 'json'
    const wantsJson = wantsJsonByExt || wantsJsonByQuery
    const token = wantsJsonByExt ? rawSegment.slice(0, -'.json'.length) : rawSegment
    if (!token || token.includes('/') || !ctx.shareStore) {
      if (wantsJson) {
        sendShareJson(response, 404, { error: 'SHARE_NOT_FOUND' })
        return true
      }
      sendHtmlPage(
        response,
        404,
        renderShareErrorPageHtml({
          status: 404,
          title: '分享链接无效',
          message: '分享链接已失效或已撤销。',
        }),
      )
      return true
    }
    const redeemed = await ctx.shareStore.redeemShareToken(token)
    if (redeemed.status !== 'ok') {
      const status = redeemed.status === 'not-found' ? 404 : 410
      if (wantsJson) {
        const error = redeemed.status === 'not-found'
          ? 'SHARE_NOT_FOUND'
          : redeemed.status === 'revoked'
          ? 'SHARE_REVOKED'
          : 'SHARE_EXPIRED'
        sendShareJson(response, status, { error })
        return true
      }
      sendHtmlPage(
        response,
        status,
        renderShareErrorPageHtml({
          status,
          title: '分享链接已失效',
          message: '分享链接已失效或已撤销。',
        }),
      )
      return true
    }
    if (wantsJson) {
      if (!ctx.readSharedSession) {
        sendShareJson(response, 503, { error: 'SHARE_READ_UNAVAILABLE' })
        return true
      }
      const read = await ctx.readSharedSession({
        providerId: redeemed.share.providerId,
        remoteSessionId: redeemed.share.remoteSessionId,
      })
      if (!read.ok) {
        const status = read.error.code === 'task-not-found' ? 404 : 503
        sendShareJson(response, status, { error: read.error.code, message: read.error.message })
        return true
      }
      sendShareJson(response, 200, buildShareTranscriptJson(redeemed.share, read.value))
      return true
    }
    const cookieNames = ctx.cookieNames ?? createManagerWebCookieNames('')
    const minted = await ctx.mintGuestSession(redeemed.share)
    const secure = isSecureRequest(request, ctx.getPublicOrigin())
    const maxAge = redeemed.share.expiresAt
      ? Math.max(1, Math.floor((Date.parse(redeemed.share.expiresAt) - Date.now()) / 1000))
      : 8 * 60 * 60
    response.writeHead(303, {
      location: `${SHARE_VIEW_PREFIX}${encodeURIComponent(redeemed.share.shareId)}`,
      'set-cookie': buildShareSessionCookie(minted.token, secure, maxAge, cookieNames.shareSession),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    })
    response.end()
    return true
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith(SHARE_VIEW_PREFIX)) {
    const shareId = decodeURIComponent(url.pathname.slice(SHARE_VIEW_PREFIX.length))
    if (!shareId || shareId.includes('/') || !ctx.shareStore) {
      sendHtmlPage(
        response,
        404,
        renderShareErrorPageHtml({
          status: 404,
          title: '分享不存在',
          message: '分享链接已失效或已撤销。',
        }),
      )
      return true
    }
    const cookieNames = ctx.cookieNames ?? createManagerWebCookieNames('')
    const cookies = parseCookies(request.headers.cookie)
    const isKnownPrincipal = (token: string) => ctx.getSessionPrincipalByToken(token) !== undefined
    const sessionToken = readValidatedCookieToken(
      cookies,
      cookieNames.shareSession,
      SHARE_SESSION_COOKIE_NAME,
      isKnownPrincipal,
    ) || readValidatedCookieToken(
      cookies,
      cookieNames.authSession,
      AUTH_SESSION_COOKIE_NAME,
      isKnownPrincipal,
    )
    let principal = sessionToken ? ctx.getSessionPrincipalByToken(sessionToken) : undefined
    if (!principal || !isGuestPrincipal(principal) || principal.shareId !== shareId) {
      const interactive = await ctx.hasInteractiveSession?.(request)
      if (!interactive) {
        sendHtmlPage(
          response,
          401,
          renderShareErrorPageHtml({
            status: 401,
            title: '需要通过分享链接访问',
            message: '当前访问未获得有效授权，请重新打开原始分享链接。',
          }),
        )
        return true
      }
      const activeShare = await ctx.shareStore.getActiveShareById(shareId)
      if (!activeShare) {
        await ctx.evictShareSessions(shareId)
        sendHtmlPage(
          response,
          410,
          renderShareErrorPageHtml({
            status: 410,
            title: '分享链接已失效',
            message: '分享链接已失效或已撤销。',
          }),
        )
        return true
      }
      const minted = await ctx.mintGuestSession(activeShare)
      const secure = isSecureRequest(request, ctx.getPublicOrigin())
      const maxAge = activeShare.expiresAt
        ? Math.max(1, Math.floor((Date.parse(activeShare.expiresAt) - Date.now()) / 1000))
        : 8 * 60 * 60
      response.setHeader('set-cookie', buildShareSessionCookie(minted.token, secure, maxAge, cookieNames.shareSession))
      principal = ctx.getSessionPrincipalByToken(minted.token)
      if (!principal || !isGuestPrincipal(principal)) {
        sendHtmlPage(
          response,
          401,
          renderShareErrorPageHtml({
            status: 401,
            title: '需要通过分享链接访问',
            message: '当前访问未获得有效授权，请重新打开原始分享链接。',
          }),
        )
        return true
      }
      await ctx.serveGuestShareDocument({
        request,
        response,
        share: activeShare,
        principal,
      })
      return true
    }
    const activeShare = await ctx.shareStore.getActiveShareById(shareId)
    if (!activeShare) {
      await ctx.evictShareSessions(shareId)
      sendHtmlPage(
        response,
        410,
        renderShareErrorPageHtml({
          status: 410,
          title: '分享链接已失效',
          message: '分享链接已失效或已撤销。',
        }),
      )
      return true
    }
    await ctx.serveGuestShareDocument({
      request,
      response,
      share: activeShare,
      principal,
    })
    return true
  }

  return false
}

/** Handle `/api/shares` and `/api/shares/:shareId` routes (403 unless admin or granted `host.shares.manage`). */
export async function handleAuthenticatedShareRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly principal: ManagerPrincipal
  readonly canManageShares?: boolean
  readonly ctx: ManagerWebShareRouteContext
}): Promise<boolean> {
  const { request, response, url, principal, ctx } = input
  if (url.pathname !== '/api/shares' && !url.pathname.startsWith('/api/shares/')) {
    return false
  }
  const authorized = input.canManageShares ?? isAdminPrincipal(principal)
  if (isGuestPrincipal(principal) || !authorized) {
    managerWebJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }
  if (!ctx.shareStore) {
    managerWebJson(response, 503, { error: 'SHARE_STORE_UNAVAILABLE' })
    return true
  }

  if (url.pathname === '/api/shares' && request.method === 'GET') {
    const providerId = url.searchParams.get('providerId') ?? undefined
    const remoteSessionId = url.searchParams.get('remoteSessionId') ?? undefined
    const includeInactive = url.searchParams.get('includeInactive') === '1'
    const baseOrigin = (ctx.getPublicOrigin() ?? ctx.requestOrigin).replace(/\/+$/u, '')
    const now = Date.now()
    const records = await ctx.shareStore.listStoredShares({
      ...(providerId ? { providerId } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(includeInactive ? { includeInactive: true } : {}),
    })
    const shares: ShareRecordWithUrl[] = await Promise.all(records.map(async record => {
      const publicShare = toPublicShare(record)
      if (!isShareActive(record, now)) return publicShare
      const token = await ctx.shareStore!.unsealShareToken(record)
      return token
        ? { ...publicShare, url: `${baseOrigin}/s/${token}`, jsonUrl: `${baseOrigin}/s/${token}.json` }
        : publicShare
    }))
    managerWebJson(response, 200, {
      shares,
      publicOrigin: ctx.getPublicOrigin() ?? null,
    })
    return true
  }

  if (url.pathname === '/api/shares' && request.method === 'POST') {
    const payload = managerWebObject(await managerWebBody(request))
    if (!payload) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const providerId = typeof payload.providerId === 'string' ? payload.providerId.trim() : ''
    const remoteSessionId = typeof payload.remoteSessionId === 'string' ? payload.remoteSessionId.trim() : ''
    if (!PROVIDER_PATTERN.test(providerId) || !SESSION_ID_PATTERN.test(remoteSessionId)) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const ttlSeconds = payload.ttlSeconds === null || payload.ttlSeconds === undefined
      ? null
      : typeof payload.ttlSeconds === 'number' && Number.isFinite(payload.ttlSeconds) && payload.ttlSeconds > 0
      ? payload.ttlSeconds
      : undefined
    if (ttlSeconds === undefined) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const allowLiveStream = payload.allowLiveStream === undefined
      ? true
      : typeof payload.allowLiveStream === 'boolean'
      ? payload.allowLiveStream
      : undefined
    if (allowLiveStream === undefined) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const title = typeof payload.title === 'string' ? payload.title : undefined
    const created = await ctx.shareStore.createShare({
      providerId,
      remoteSessionId,
      ...(title !== undefined ? { title } : {}),
      ttlSeconds,
      allowLiveStream,
      createdByAccountId: principal.accountId,
    })
    const baseOrigin = (ctx.getPublicOrigin() ?? ctx.requestOrigin).replace(/\/+$/u, '')
    managerWebJson(response, 201, {
      share: created.share,
      url: `${baseOrigin}/s/${created.token}`,
      jsonUrl: `${baseOrigin}/s/${created.token}.json`,
    })
    return true
  }

  if (url.pathname.startsWith('/api/shares/') && request.method === 'DELETE') {
    const shareId = decodeURIComponent(url.pathname.slice('/api/shares/'.length))
    if (!shareId || shareId.includes('/')) {
      managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const revoked = await ctx.shareStore.revokeShare(shareId)
    if (!revoked.revoked) {
      managerWebJson(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    await ctx.evictShareSessions(shareId)
    managerWebJson(response, 200, { revoked: true, shareId })
    return true
  }

  managerWebJson(response, 405, { error: 'METHOD_NOT_ALLOWED' })
  return true
}
