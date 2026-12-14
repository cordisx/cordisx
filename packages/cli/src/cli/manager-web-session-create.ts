import type { IncomingMessage, ServerResponse } from 'node:http'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'
import type { ManagerBootstrapSession } from './manager-bootstrap-entries.js'

type Issued = ManagerBootstrapSession & { readonly previousResumeId?: string }

type CookieExchangeResult =
  | Issued
  | { readonly error: string; readonly status: number }

/** Admit a page directly on the local gateway or exchange a legacy/public/cookie entry. */
export async function createManagerWebSession(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly managerOrigin: string
  readonly allowDirect: boolean
  readonly issueDirect: (attempt: string | undefined) => Promise<Issued | undefined>
  readonly exchange: (token: string, attempt: string | undefined, resume: boolean) => Promise<Issued | undefined>
  readonly exchangeCookie?: (preferShare: boolean) => Promise<CookieExchangeResult | undefined>
  readonly deleteCookie: (id: string) => string
}): Promise<void> {
  const { request, response } = input
  if (
    request.method !== 'POST' || request.headers.origin !== input.managerOrigin
    || !request.headers['content-type']?.startsWith('application/json')
  ) return managerWebJson(response, 403, { error: 'INVALID_ORIGIN' })
  try {
    const offered = managerWebObject(await managerWebBody(request))
    if (!offered) return managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
    let exchanged: Issued | undefined
    if (offered.cookie === true) {
      if (Object.keys(offered).some(key => key !== 'cookie' && !(key === 'share' && offered.share === true))) {
        return managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      }
      const cookieResult = await input.exchangeCookie?.(offered.share === true)
      if (!cookieResult) return managerWebJson(response, 401, { error: 'UNAUTHORIZED' })
      if ('error' in cookieResult) {
        return managerWebJson(response, cookieResult.status, { error: cookieResult.error })
      }
      exchanged = cookieResult
    } else if (offered.direct === true) {
      if (!input.allowDirect) return managerWebJson(response, 403, { error: 'DIRECT_SESSION_FORBIDDEN' })
      if (
        offered.resume !== true || Object.keys(offered).some(key => !['direct', 'resume', 'attempt'].includes(key))
        || offered.attempt !== undefined
          && (typeof offered.attempt !== 'string' || !/^[a-f0-9]{64}$/u.test(offered.attempt))
      ) {
        return managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      }
      exchanged = await input.issueDirect(offered.attempt as string | undefined)
      if (!exchanged) return managerWebJson(response, 503, { error: 'OWNER_UNAVAILABLE' })
    } else {
      const token = typeof offered.token === 'string' ? offered.token : ''
      const attempt = offered.attempt
      if (
        attempt !== undefined
        && (offered.resume !== true || typeof attempt !== 'string' || !/^[a-f0-9]{64}$/u.test(attempt))
      ) return managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
      exchanged = await input.exchange(token, attempt as string | undefined, offered.resume === true)
      if (!exchanged) return managerWebJson(response, 401, { error: 'UNAUTHORIZED' })
    }
    if (exchanged.cookie) {
      response.setHeader('set-cookie', [
        ...(exchanged.previousResumeId === undefined ? [] : [input.deleteCookie(exchanged.previousResumeId)]),
        exchanged.cookie,
      ])
    }
    return managerWebJson(response, 200, {
      token: exchanged.token,
      ...(exchanged.resumeId === undefined ? {} : { resumeId: exchanged.resumeId }),
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'MANAGER_OWNER_UNAVAILABLE') {
      return managerWebJson(response, 503, { error: 'OWNER_UNAVAILABLE' })
    }
    return managerWebJson(response, 400, { error: 'INVALID_REQUEST' })
  }
}
