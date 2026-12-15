import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ManagerRecoveryStore } from './manager-recovery-store.js'
import { managerWebBody, managerWebJson, managerWebObject } from './manager-web-http.js'

const idPattern = /^[a-f0-9]{64}$/u
const cookieName = 'cordisx_manager_resume'
// Keep a safely retired tab recoverable through a short network outage.
const graceMs = 5 * 60_000
// Service-owned tabs remain recoverable until explicitly revoked or evicted.
const persistentExpiry = Number.MAX_SAFE_INTEGER
const limit = 64

type Grant = {
  readonly id: string
  readonly verifier: string
  readonly session: string
  expiresAt: number
  parkedUntil?: number
  retirement?: Promise<boolean>
  consuming?: boolean
  attempt?: string
  issued?: { readonly token: string; readonly resumeId: string }
}

type ResumedSession = { readonly token: string; readonly resumeId: string; readonly cookie: string }
type ResumeExchange = ResumedSession & { readonly retryCookie: string; readonly previousResumeId?: string }

/** A tab-local public handle needs the separate, HttpOnly browser cookie. */
export class ManagerSessionResumeGrants {
  private readonly grants = new Map<string, Grant>()
  private readonly sessions = new Map<string, string>()

  constructor(private readonly secure = false, private readonly storage?: ManagerRecoveryStore) {
    if (!storage) return
    const now = Date.now()
    let changed = false
    for (const saved of storage.grants()) {
      if (saved.expiresAt <= now) {
        changed = true
        continue
      }
      const grant: Grant = {
        ...saved,
        expiresAt: persistentExpiry,
        session: randomBytes(32).toString('hex'),
        parkedUntil: persistentExpiry,
        retirement: Promise.resolve(true),
      }
      if (saved.expiresAt !== persistentExpiry) changed = true
      this.grants.set(grant.id, grant)
      this.sessions.set(grant.session, grant.id)
    }
    if (changed) this.persist()
  }

  private persist(): void {
    this.storage?.replace([...this.grants.values()].map(({ id, verifier, expiresAt }) => ({ id, verifier, expiresAt })))
  }

  private cookie(value: string): string {
    return this.secure ? value + '; Secure' : value
  }

  private forget(grant: Grant): void {
    if (this.grants.get(grant.id) === grant) this.grants.delete(grant.id)
    if (this.sessions.get(grant.session) === grant.id) this.sessions.delete(grant.session)
    this.persist()
  }

  private prune(): void {
    const now = Date.now()
    for (const grant of this.grants.values()) {
      if (grant.parkedUntil !== undefined && grant.parkedUntil <= now) this.forget(grant)
    }
  }

  private authenticate(
    id: string,
    header: string | undefined,
  ): { readonly grant: Grant; readonly secret: string } | undefined {
    if (!idPattern.test(id)) return undefined
    const grant = this.grants.get(id)
    const values = (header ?? '').split(';').map(item => item.trim())
      .filter(item => item.startsWith(`${cookieName}=`)).map(item => item.slice(cookieName.length + 1))
    const value = values.length === 1 ? values[0]! : ''
    return grant && idPattern.test(value)
        && timingSafeEqual(
          createHash('sha256').update(Buffer.from(value, 'hex')).digest(),
          Buffer.from(grant.verifier, 'hex'),
        )
      ? { grant, secret: value }
      : undefined
  }

  private parked(grant: Grant): boolean {
    return this.grants.get(grant.id) === grant && grant.parkedUntil !== undefined
      && grant.retirement !== undefined && grant.parkedUntil > Date.now()
  }

  /** A hint is not authorization: exchanging still requires the tab's HttpOnly cookie. */
  canReconnect(id: unknown): boolean {
    if (!this.storage || typeof id !== 'string' || !idPattern.test(id)) return false
    this.prune()
    const grant = this.grants.get(id)
    return grant !== undefined && this.parked(grant)
  }

  /** Distinguish an absent recovery credential from an unconfirmed retirement. */
  hasRecovery(id: string, cookie: string | undefined): boolean {
    this.prune()
    return this.authenticate(id, cookie) !== undefined
  }

  issue(session: string): { readonly id: string; readonly cookie: string } {
    if (!idPattern.test(session) || this.sessions.has(session)) throw new Error('manager-resume-invalid')
    this.prune()
    if (this.grants.size >= limit) {
      const parked = [...this.grants.values()].find(grant => grant.parkedUntil !== undefined && !grant.consuming)
      if (!parked) throw new Error('manager-resume-limit')
      this.forget(parked)
    }
    const secret = randomBytes(32).toString('hex')
    const grant = {
      id: randomBytes(32).toString('hex'),
      verifier: createHash('sha256').update(Buffer.from(secret, 'hex')).digest('hex'),
      session,
      expiresAt: this.storage ? persistentExpiry : Date.now() + graceMs,
    }
    this.grants.set(grant.id, grant)
    this.sessions.set(session, grant.id)
    try {
      this.persist()
    } catch (error) {
      this.grants.delete(grant.id)
      this.sessions.delete(session)
      throw error
    }
    return {
      id: grant.id,
      cookie: this.cookie(
        `${cookieName}=${secret}; Path=/api/session/resume/${grant.id}; HttpOnly; SameSite=Strict`,
      ),
    }
  }

  park(session: string, retirement: Promise<boolean>): void {
    const id = this.sessions.get(session)
    const grant = id === undefined ? undefined : this.grants.get(id)
    if (!grant || grant.parkedUntil !== undefined) return
    grant.parkedUntil = this.storage ? grant.expiresAt : Math.min(grant.expiresAt, Date.now() + graceMs)
    grant.retirement = retirement
  }

  revoke(session: string): void {
    const id = this.sessions.get(session)
    const grant = id === undefined ? undefined : this.grants.get(id)
    if (grant) this.forget(grant)
  }

  async claim(
    id: string,
    header: string | undefined,
    retire?: (session: string) => Promise<boolean>,
  ): Promise<'pending' | 'denied' | 'accepted'> {
    this.prune()
    const grant = this.authenticate(id, header)?.grant
    if (!grant || grant.consuming || grant.attempt !== undefined) return 'denied'
    if ((grant.parkedUntil === undefined || grant.retirement === undefined) && retire === undefined) return 'pending'
    grant.consuming = true
    // A browser may drop its pagehide keepalive. A valid tab handle and cookie
    // may request retirement, but never bypass the owner's confirmation.
    const confirmed = grant.retirement === undefined
      ? await retire!(grant.session).catch(() => false)
      : await grant.retirement.catch(() => false)
    const current = this.parked(grant)
    this.forget(grant)
    return confirmed && current ? 'accepted' : 'denied'
  }

  /** Retry a lost exchange only for the same tab and before the replacement is used. */
  async exchange(
    id: string,
    header: string | undefined,
    attempt: string,
    retireOriginal: (session: string) => Promise<boolean>,
    retireIssued: (session: string) => Promise<boolean>,
    issue: () => Promise<ResumedSession | undefined>,
  ): Promise<'pending' | 'denied' | ResumeExchange> {
    this.prune()
    const authenticated = this.authenticate(id, header)
    const grant = authenticated?.grant
    if (!grant || !idPattern.test(attempt) || grant.attempt !== undefined && grant.attempt !== attempt) return 'denied'
    grant.attempt = attempt
    if (grant.consuming) return 'pending'
    grant.consuming = true
    try {
      const previous = grant.issued
      const confirmed = previous
        ? await retireIssued(previous.token).catch(() => false)
        : grant.retirement === undefined
        ? await retireOriginal(grant.session).catch(() => false)
        : await grant.retirement.catch(() => false)
      if (!confirmed || !this.parked(grant)) {
        this.forget(grant)
        return 'denied'
      }
      const issued = await issue()
      if (!issued) {
        this.forget(grant)
        return 'denied'
      }
      if (!this.parked(grant)) {
        await retireIssued(issued.token).catch(() => false)
        return 'denied'
      }
      grant.issued = { token: issued.token, resumeId: issued.resumeId }
      return {
        ...issued,
        retryCookie: this.cookie(
          `${cookieName}=${authenticated.secret}; Path=/api/session/resume/${grant.id}; HttpOnly; SameSite=Strict${
            this.storage ? '' : `; Max-Age=${graceMs / 1_000}`
          }`,
        ),
        ...(previous === undefined ? {} : { previousResumeId: previous.resumeId }),
      }
    } catch (error) {
      this.forget(grant)
      throw error
    } finally {
      grant.consuming = false
    }
  }

  /** The first authenticated request makes the previous recovery handle unusable. */
  finalizeSession(session: string): readonly string[] {
    const finalized: string[] = []
    for (const grant of this.grants.values()) {
      if (grant.issued?.token !== session) continue
      finalized.push(grant.id)
      this.forget(grant)
    }
    return finalized
  }

  deleteCookie(id: string): string {
    if (!idPattern.test(id)) throw new Error('manager-resume-invalid')
    return this.cookie(`${cookieName}=; Path=/api/session/resume/${id}; HttpOnly; SameSite=Strict; Max-Age=0`)
  }

  close(preserve = false): void {
    this.grants.clear()
    this.sessions.clear()
    if (!preserve) this.persist()
  }
}

/** Only a same-origin read may ask whether a parked tab can reconnect. */
export function mayHintManagerReconnect(
  request: IncomingMessage,
  origin: string,
  pathname: string,
  grants: ManagerSessionResumeGrants,
): boolean {
  return request.method === 'POST' && request.headers.origin === origin
    && request.headers['content-type']?.startsWith('application/json') === true
    && (pathname === '/api/renderer/session' || pathname === '/api/renderer/poll')
    && grants.canReconnect(request.headers['x-cordisx-resume-id'])
}

/** Validate and exchange one resume request, including the legacy one-use form. */
export async function exchangeManagerSessionResume(input: {
  readonly id: string
  readonly cookie: string | undefined
  readonly payload: Record<string, unknown>
  readonly grants: ManagerSessionResumeGrants
  readonly retireOriginal: (session: string) => Promise<boolean>
  readonly retireIssued: (session: string) => Promise<boolean>
  readonly issue: () => Promise<ResumedSession | undefined>
}): Promise<{ readonly status: number; readonly value: unknown; readonly cookies?: readonly string[] }> {
  const keys = Object.keys(input.payload)
  if (keys.length === 1 && typeof input.payload.attempt === 'string' && idPattern.test(input.payload.attempt)) {
    const exchanged = await input.grants.exchange(
      input.id,
      input.cookie,
      input.payload.attempt,
      input.retireOriginal,
      input.retireIssued,
      input.issue,
    )
    if (exchanged === 'pending') return { status: 409, value: { error: 'RESUME_PENDING' } }
    if (exchanged === 'denied') return { status: 401, value: { error: 'UNAUTHORIZED' } }
    return {
      status: 200,
      value: { token: exchanged.token, resumeId: exchanged.resumeId },
      cookies: [
        ...(exchanged.previousResumeId === undefined ? [] : [input.grants.deleteCookie(exchanged.previousResumeId)]),
        exchanged.retryCookie,
        exchanged.cookie,
      ],
    }
  }
  if (keys.length !== 0) return { status: 400, value: { error: 'INVALID_REQUEST' } }
  const claimed = await input.grants.claim(input.id, input.cookie, input.retireOriginal)
  if (claimed === 'pending') return { status: 409, value: { error: 'RESUME_PENDING' } }
  if (claimed !== 'accepted') return { status: 401, value: { error: 'UNAUTHORIZED' } }
  const issued = await input.issue()
  if (!issued) return { status: 401, value: { error: 'UNAUTHORIZED' } }
  return {
    status: 200,
    value: { token: issued.token, resumeId: issued.resumeId },
    cookies: [input.grants.deleteCookie(input.id), issued.cookie],
  }
}

/** Handle `POST /api/session/resume/:id` HTTP requests for resilient tab recovery. */
export async function handleManagerSessionResumeHttp(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly pathname: string
  readonly origin: string | undefined
  readonly managerOrigin: string
  readonly publicOrigin: string | undefined
  readonly grants: ManagerSessionResumeGrants
  readonly retireOriginal: (session: string) => Promise<boolean>
  readonly retireIssued: (session: string) => Promise<boolean>
  readonly issue: () => Promise<ResumedSession | undefined>
}): Promise<boolean> {
  const resumeMatch = /^\/api\/session\/resume\/([a-f0-9]{64})$/u.exec(input.pathname)
  if (!resumeMatch) return false
  if (
    input.request.method !== 'POST' || input.origin !== input.managerOrigin
    || !input.request.headers['content-type']?.startsWith('application/json')
  ) {
    managerWebJson(input.response, 403, { error: 'INVALID_ORIGIN' })
    return true
  }
  try {
    const payload = managerWebObject(await managerWebBody(input.request))
    if (!payload) {
      managerWebJson(input.response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const validResumeRequest = Object.keys(payload).length === 0
      || (Object.keys(payload).length === 1 && typeof payload.attempt === 'string' && idPattern.test(payload.attempt))
    if (
      input.publicOrigin === undefined && validResumeRequest
      && !input.grants.hasRecovery(resumeMatch[1]!, input.request.headers.cookie)
    ) {
      managerWebJson(input.response, 401, { error: 'RESUME_EXPIRED' })
      return true
    }
    const exchanged = await exchangeManagerSessionResume({
      id: resumeMatch[1]!,
      cookie: input.request.headers.cookie,
      payload,
      grants: input.grants,
      retireOriginal: input.retireOriginal,
      retireIssued: input.retireIssued,
      issue: input.issue,
    })
    if (exchanged.cookies) input.response.setHeader('set-cookie', exchanged.cookies)
    managerWebJson(input.response, exchanged.status, exchanged.value)
    return true
  } catch {
    managerWebJson(input.response, 400, { error: 'INVALID_REQUEST' })
    return true
  }
}
