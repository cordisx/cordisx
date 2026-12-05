import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'

export type ManagerWebDevelopmentSession = { developmentSafeAt?: number; developmentSafe?: boolean }

/** Only an explicitly enabled loopback development listener exposes these read-only values. */
export async function managerDevelopmentRead(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  publicOrigin: string | undefined,
  sessions: ReadonlyMap<string, ManagerWebDevelopmentSession>,
): Promise<boolean> {
  if (request.method !== 'GET' || !['/api/dev/revision', '/api/dev/safety'].includes(url.pathname)) return false
  const revisionFile = process.env.CORDISX_WEB_DEV_REVISION
  if (!revisionFile || publicOrigin !== undefined) {
    managerWebJson(response, 404, { error: 'NOT_FOUND' })
  } else if (url.pathname === '/api/dev/revision') {
    const revision = await readFile(revisionFile, 'utf8').catch(() => '')
    if (!/^[a-f0-9]{64}$/u.test(revision.trim())) managerWebJson(response, 503, { error: 'DEV_NOT_READY' })
    else managerWebJson(response, 200, { revision: revision.trim() })
  } else {
    const now = Date.now()
    managerWebJson(response, 200, {
      safe: [...sessions.values()].every(session =>
        session.developmentSafe === true && (session.developmentSafeAt ?? 0) > now - 4_000
      ),
    })
  }
  return true
}

/** Caller has already authenticated the session and checked the request origin. */
export async function managerDevelopmentWrite(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  publicOrigin: string | undefined,
  session: ManagerWebDevelopmentSession,
): Promise<boolean> {
  if (url.pathname !== '/api/dev/safety' || request.method !== 'POST') return false
  if (
    !process.env.CORDISX_WEB_DEV_REVISION || publicOrigin !== undefined
    || !request.headers['content-type']?.startsWith('application/json')
  ) {
    managerWebJson(response, 404, { error: 'NOT_FOUND' })
    return true
  }
  const value = managerWebObject(await managerWebBody(request).catch(() => undefined))
  if (!value || Object.keys(value).length !== 1 || typeof value.safe !== 'boolean') {
    managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
  } else {
    session.developmentSafe = value.safe
    session.developmentSafeAt = Date.now()
    managerWebJson(response, 200, { ok: true })
  }
  return true
}
