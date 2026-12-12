import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerWebOpenResult } from './manager-web-renderer-open.js'
import { managerWebBody as body, managerWebJson as json, managerWebObject as object } from './manager-web-http.js'

const SAFE_AVATAR_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/u
const SAFE_QUERY_ID_RE = /^[^\p{Cc}\p{Cf}\r\n]{1,256}$/u
const ALLOWED_BODY_KEYS = new Set(['adapterId', 'userId', 'accountId', 'tenantId'])

export const CHANNEL_SENDER_AVATAR_ENDPOINT = '/api/renderer/channel/sender-avatar'

interface ChannelAvatarHttpSession {
  readonly rendererOpen?: Promise<ManagerWebOpenResult>
}

/**
 * Authenticated local HTTP route resolving a normalized sender avatar `data:image/png;base64,...`
 * from Host's SSRF-safe Channel display store (respecting `img-src 'self' data:` CSP).
 */
export async function handleManagerWebChannelAvatarHttp(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly owner: ManagerOwner
  readonly session: ChannelAvatarHttpSession
  readonly activeSession: () => boolean
  readonly revoked: () => void
  readonly scopedRequest: (operation: PluginManagementRpcOperation) => Promise<unknown>
}): Promise<boolean> {
  const { request, response, url, owner, session, activeSession, revoked, scopedRequest } = input
  if (url.pathname !== CHANNEL_SENDER_AVATAR_ENDPOINT) return false
  if (request.method !== 'POST') {
    json(response, 405, { ok: false, error: 'Method not allowed', code: 'method-not-allowed' })
    return true
  }
  if (session.rendererOpen === undefined) {
    json(response, 503, { ok: false, error: 'Renderer session is not open', code: 'renderer-unavailable' })
    return true
  }
  const handle = await session.rendererOpen
  if (!activeSession()) {
    revoked()
    return true
  }
  if (typeof handle === 'string') {
    json(response, 503, { ok: false, error: 'Renderer session is unavailable', code: 'renderer-unavailable' })
    return true
  }
  if (!await owner.isCurrent().catch(() => false) || !activeSession()) {
    revoked()
    return true
  }
  let payload: Record<string, unknown> | undefined
  try {
    payload = object(await body(request))
  } catch {
    json(response, 400, { ok: false, error: 'Invalid sender avatar request', code: 'invalid-request' })
    return true
  }
  if (
    !payload
    || Object.keys(payload).some(key => !ALLOWED_BODY_KEYS.has(key))
    || typeof payload.adapterId !== 'string' || !SAFE_QUERY_ID_RE.test(payload.adapterId.trim())
    || typeof payload.userId !== 'string' || !SAFE_QUERY_ID_RE.test(payload.userId.trim())
    || (payload.accountId !== undefined
      && (typeof payload.accountId !== 'string' || !SAFE_QUERY_ID_RE.test(payload.accountId.trim())))
    || (payload.tenantId !== undefined
      && (typeof payload.tenantId !== 'string' || !SAFE_QUERY_ID_RE.test(payload.tenantId.trim())))
  ) {
    json(response, 400, { ok: false, error: 'Invalid sender avatar request', code: 'invalid-request' })
    return true
  }
  const query = {
    adapterId: payload.adapterId.trim(),
    userId: payload.userId.trim(),
    ...(typeof payload.accountId === 'string' && payload.accountId.trim()
      ? { accountId: payload.accountId.trim() }
      : {}),
    ...(typeof payload.tenantId === 'string' && payload.tenantId.trim() ? { tenantId: payload.tenantId.trim() } : {}),
  }
  try {
    const raw = await scopedRequest({ kind: 'channel', operation: 'sender-avatar-display', input: query })
    if (!activeSession()) {
      revoked()
      return true
    }
    const rec = object(raw)
    const dataUrl = typeof rec?.dataUrl === 'string' && SAFE_AVATAR_DATA_URL_RE.test(rec.dataUrl)
      ? rec.dataUrl
      : null
    json(response, 200, { ok: true, dataUrl })
  } catch {
    if (!activeSession()) {
      revoked()
      return true
    }
    json(response, 200, { ok: true, dataUrl: null })
  }
  return true
}
