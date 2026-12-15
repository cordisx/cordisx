import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'

export const AUTH_SESSION_COOKIE_NAME = 'cordisx_auth_session'
export const AUTH_KEYRING_COOKIE_NAME = 'cordisx_auth_keyring'
export const SHARE_SESSION_COOKIE_NAME = 'cordisx_share_session'
export const RENDERER_SESSION_COOKIE_NAME = 'cordisx_renderer_session'
export const AUTH_MODE_COOKIE_NAME = 'cordisx_auth_mode'
export const AUTH_NEXT_COOKIE_NAME = 'cordisx_auth_next'
export const ACCESS_REQUEST_SESSION_COOKIE_NAME = 'cordisx_access_request_session'

const COOKIE_SUFFIX_PATTERN = /^[a-z0-9_-]{1,24}$/u

export interface ManagerWebCookieNames {
  readonly suffix: string
  readonly authSession: string
  readonly authKeyring: string
  readonly shareSession: string
  readonly rendererSession: string
  readonly authMode: string
  readonly authNext: string
  readonly accessRequestSession: string
}

export interface OwnedLegacyCookies {
  readonly authSession: boolean
  readonly authKeyring: boolean
  readonly rendererSession: boolean
}

export function scopedCookieName(baseName: string, suffix?: string): string {
  const clean = suffix?.trim().toLowerCase() ?? ''
  if (!clean || !COOKIE_SUFFIX_PATTERN.test(clean)) return baseName
  return `${baseName}_${clean}`
}

/**
 * Derive a deterministic, cookie-safe 8-hex-char instance suffix so multiple
 * CordisX services on different ports of the same host never collide under
 * RFC 6265 host-scoped browser cookie jars, without leaking filesystem paths.
 */
export function deriveCookieScopeSuffix(input: {
  readonly homeDir?: string | undefined
  readonly profileId?: string | undefined
  readonly origin?: string | undefined
}): string {
  const profile = (input.profileId ?? 'default').trim() || 'default'
  const home = input.homeDir?.trim()
  const origin = input.origin?.trim()
  const seed = home
    ? `home:${path.resolve(home)}\0profile:${profile}`
    : origin
    ? `origin:${origin}\0profile:${profile}`
    : `profile:${profile}`
  return createHash('sha256').update(`cordisx-cookie-scope:v1\0${seed}`).digest('hex').slice(0, 8)
}

export function createManagerWebCookieNames(suffix: string): ManagerWebCookieNames {
  const clean = suffix.trim().toLowerCase()
  const normalized = COOKIE_SUFFIX_PATTERN.test(clean) ? clean : ''
  return {
    suffix: normalized,
    authSession: scopedCookieName(AUTH_SESSION_COOKIE_NAME, normalized),
    authKeyring: scopedCookieName(AUTH_KEYRING_COOKIE_NAME, normalized),
    shareSession: scopedCookieName(SHARE_SESSION_COOKIE_NAME, normalized),
    rendererSession: scopedCookieName(RENDERER_SESSION_COOKIE_NAME, normalized),
    authMode: scopedCookieName(AUTH_MODE_COOKIE_NAME, normalized),
    authNext: scopedCookieName(AUTH_NEXT_COOKIE_NAME, normalized),
    accessRequestSession: scopedCookieName(ACCESS_REQUEST_SESSION_COOKIE_NAME, normalized),
  }
}

export function createCookieNamesResolver(input: {
  readonly cookieSuffix?: string | undefined
  readonly homeDir?: string | undefined
  readonly profileId?: string | undefined
  readonly getOrigin: () => string | undefined
}): () => ManagerWebCookieNames {
  const explicit = input.cookieSuffix?.trim().toLowerCase() ?? ''
  let cached: ManagerWebCookieNames | undefined = explicit && COOKIE_SUFFIX_PATTERN.test(explicit)
    ? createManagerWebCookieNames(explicit)
    : input.homeDir
    ? createManagerWebCookieNames(deriveCookieScopeSuffix({ homeDir: input.homeDir, profileId: input.profileId }))
    : undefined
  return () => {
    if (cached) return cached
    const origin = input.getOrigin()
    const computed = createManagerWebCookieNames(
      deriveCookieScopeSuffix({ homeDir: input.homeDir, profileId: input.profileId, origin }),
    )
    if (origin) cached = computed
    return computed
  }
}

export function parseCookies(cookieHeader: string | string[] | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader
  if (!raw) return map
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (key && !map.has(key)) map.set(key, val)
  }
  return map
}

export function isSecureRequest(request: IncomingMessage, publicOrigin?: string): boolean {
  if (publicOrigin?.startsWith('https://')) return true
  const proto = request.headers['x-forwarded-proto']
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') return true
  return (request.socket as { encrypted?: boolean })?.encrypted === true
}

/**
 * Read the instance-scoped cookie first; if absent, fall back to the legacy
 * unsuffixed cookie ONLY when its value validates in this instance's store.
 */
export function readValidatedCookieToken(
  cookies: ReadonlyMap<string, string>,
  scopedName: string,
  legacyName: string,
  validate: (value: string) => boolean,
): string {
  const scoped = cookies.get(scopedName) ?? ''
  if (scoped) return validate(scoped) ? scoped : ''
  if (scopedName === legacyName) return ''
  const legacy = cookies.get(legacyName) ?? ''
  return legacy && validate(legacy) ? legacy : ''
}

function buildCookieHeader(input: {
  readonly name: string
  readonly value: string
  readonly path: string
  readonly secure: boolean
  readonly maxAgeSeconds?: number | undefined
}): string {
  const parts = [
    `${input.name}=${input.value}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${input.path}`,
  ]
  if (input.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(input.maxAgeSeconds))}`)
  }
  if (input.secure) parts.push('Secure')
  return parts.join('; ')
}

export function buildAuthSessionCookie(
  token: string,
  secure: boolean,
  maxAgeSeconds?: number,
  cookieName = AUTH_SESSION_COOKIE_NAME,
): string {
  return buildCookieHeader({ name: cookieName, value: token, path: '/', secure, maxAgeSeconds })
}

export function buildClearAuthSessionCookie(
  secure: boolean,
  cookieName = AUTH_SESSION_COOKIE_NAME,
): string {
  return buildAuthSessionCookie('', secure, 0, cookieName)
}

export function buildAuthKeyringCookie(
  keyringId: string,
  secure: boolean,
  maxAgeSeconds?: number,
  cookieName = AUTH_KEYRING_COOKIE_NAME,
): string {
  return buildCookieHeader({ name: cookieName, value: keyringId, path: '/', secure, maxAgeSeconds })
}

export function buildClearAuthKeyringCookie(
  secure: boolean,
  cookieName = AUTH_KEYRING_COOKIE_NAME,
): string {
  return buildAuthKeyringCookie('', secure, 0, cookieName)
}

export function buildShareSessionCookie(
  token: string,
  secure: boolean,
  maxAgeSeconds?: number,
  cookieName = SHARE_SESSION_COOKIE_NAME,
): string {
  return buildCookieHeader({ name: cookieName, value: token, path: '/', secure, maxAgeSeconds })
}

export function buildClearShareSessionCookie(
  secure: boolean,
  cookieName = SHARE_SESSION_COOKIE_NAME,
): string {
  return buildShareSessionCookie('', secure, 0, cookieName)
}

export function buildRendererSessionCookie(
  token: string,
  secure: boolean,
  maxAgeSeconds?: number,
  cookieName = RENDERER_SESSION_COOKIE_NAME,
): string {
  return buildCookieHeader({ name: cookieName, value: token, path: '/api/renderer/', secure, maxAgeSeconds })
}

export function buildClearRendererSessionCookie(
  secure: boolean,
  cookieName = RENDERER_SESSION_COOKIE_NAME,
): string {
  return buildRendererSessionCookie('', secure, 0, cookieName)
}

export function buildAuthNextCookie(
  providerId: string,
  next: string,
  secure: boolean,
  maxAgeSeconds = 600,
  cookieName = AUTH_NEXT_COOKIE_NAME,
): string {
  return buildCookieHeader({
    name: cookieName,
    value: next ? encodeURIComponent(next) : '',
    path: `/api/auth/providers/${encodeURIComponent(providerId)}`,
    secure,
    maxAgeSeconds,
  })
}

export function buildAuthModeCookie(
  providerId: string,
  mode: string,
  secure: boolean,
  maxAgeSeconds = 600,
  cookieName = AUTH_MODE_COOKIE_NAME,
): string {
  return buildCookieHeader({
    name: cookieName,
    value: mode,
    path: `/api/auth/providers/${encodeURIComponent(providerId)}`,
    secure,
    maxAgeSeconds,
  })
}

/**
 * Build Set-Cookie clear headers for scoped cookies, plus legacy unsuffixed
 * cookies ONLY when those legacy cookies were verified to belong to this instance.
 */
export function buildClearScopedAndOwnedLegacyCookies(input: {
  readonly names: ManagerWebCookieNames
  readonly secure: boolean
  readonly legacyOwned?: OwnedLegacyCookies | undefined
  readonly authSession?: boolean
  readonly authKeyring?: boolean
  readonly rendererSession?: boolean
}): string[] {
  const out: string[] = []
  if (input.authSession) {
    out.push(buildClearAuthSessionCookie(input.secure, input.names.authSession))
    if (input.legacyOwned?.authSession && input.names.authSession !== AUTH_SESSION_COOKIE_NAME) {
      out.push(buildClearAuthSessionCookie(input.secure, AUTH_SESSION_COOKIE_NAME))
    }
  }
  if (input.authKeyring) {
    out.push(buildClearAuthKeyringCookie(input.secure, input.names.authKeyring))
    if (input.legacyOwned?.authKeyring && input.names.authKeyring !== AUTH_KEYRING_COOKIE_NAME) {
      out.push(buildClearAuthKeyringCookie(input.secure, AUTH_KEYRING_COOKIE_NAME))
    }
  }
  if (input.rendererSession) {
    out.push(buildClearRendererSessionCookie(input.secure, input.names.rendererSession))
    if (input.legacyOwned?.rendererSession && input.names.rendererSession !== RENDERER_SESSION_COOKIE_NAME) {
      out.push(buildClearRendererSessionCookie(input.secure, RENDERER_SESSION_COOKIE_NAME))
    }
  }
  return out
}

export function inspectOwnedLegacyCookiesFromHeader(input: {
  readonly cookieHeader: string | string[] | undefined
  readonly names: ManagerWebCookieNames
  readonly isOwnedAuthToken: (token: string) => boolean
  readonly isOwnedKeyringId: (keyringId: string) => boolean
  readonly isOwnedRendererToken: (token: string) => boolean
}): OwnedLegacyCookies {
  const cookies = parseCookies(input.cookieHeader)
  const legacyAuth = input.names.authSession !== AUTH_SESSION_COOKIE_NAME
    ? (cookies.get(AUTH_SESSION_COOKIE_NAME) ?? '')
    : ''
  const legacyKeyring = input.names.authKeyring !== AUTH_KEYRING_COOKIE_NAME
    ? (cookies.get(AUTH_KEYRING_COOKIE_NAME) ?? '')
    : ''
  const legacyRenderer = input.names.rendererSession !== RENDERER_SESSION_COOKIE_NAME
    ? (cookies.get(RENDERER_SESSION_COOKIE_NAME) ?? '')
    : ''
  return {
    authSession: legacyAuth !== '' && input.isOwnedAuthToken(legacyAuth),
    authKeyring: legacyKeyring !== '' && input.isOwnedKeyringId(legacyKeyring),
    rendererSession: legacyRenderer !== '' && input.isOwnedRendererToken(legacyRenderer),
  }
}

export function orderedSessionCookieSlots(
  names: ManagerWebCookieNames,
  preferShare: boolean,
): readonly { readonly scoped: string; readonly legacy: string }[] {
  const auth = { scoped: names.authSession, legacy: AUTH_SESSION_COOKIE_NAME }
  const share = { scoped: names.shareSession, legacy: SHARE_SESSION_COOKIE_NAME }
  return preferShare ? [share, auth] : [auth, share]
}

export function extractSessionTokenFromRequest(input: {
  readonly request: IncomingMessage
  readonly pathname?: string | undefined
  readonly names: ManagerWebCookieNames
  readonly hasActiveRendererSession?: ((token: string) => boolean) | undefined
  readonly isKnownRendererToken: (token: string) => boolean
  readonly isKnownAuthToken: (token: string) => boolean
  readonly isEvictedToken: (token: string) => boolean
}): string {
  const bearer = input.request.headers.authorization?.startsWith('Bearer ')
    ? input.request.headers.authorization.slice(7)
    : ''
  if (bearer) return bearer
  const cookies = parseCookies(input.request.headers.cookie)
  if (input.pathname?.startsWith('/api/renderer/')) {
    const scopedRenderer = cookies.get(input.names.rendererSession) ?? ''
    if (scopedRenderer && (input.hasActiveRendererSession?.(scopedRenderer) ?? true)) return scopedRenderer
    if (!scopedRenderer && input.names.rendererSession !== RENDERER_SESSION_COOKIE_NAME) {
      const legacyRenderer = cookies.get(RENDERER_SESSION_COOKIE_NAME) ?? ''
      if (legacyRenderer && input.isKnownRendererToken(legacyRenderer)) return legacyRenderer
    }
  }
  const auth = readValidatedCookieToken(
    cookies,
    input.names.authSession,
    AUTH_SESSION_COOKIE_NAME,
    input.isKnownAuthToken,
  )
  if (auth) return auth
  const share = readValidatedCookieToken(
    cookies,
    input.names.shareSession,
    SHARE_SESSION_COOKIE_NAME,
    input.isKnownAuthToken,
  )
  if (share) return share
  const scopedRaw = cookies.get(input.names.authSession) ?? cookies.get(input.names.shareSession) ?? ''
  if (scopedRaw) return scopedRaw
  for (const legacyName of [AUTH_SESSION_COOKIE_NAME, SHARE_SESSION_COOKIE_NAME]) {
    const legacyVal = cookies.get(legacyName) ?? ''
    if (legacyVal && input.isEvictedToken(legacyVal)) return legacyVal
  }
  return ''
}

export async function resolveExchangedCookieSession<TResult>(input: {
  readonly cookieHeader: string | string[] | undefined
  readonly names: ManagerWebCookieNames
  readonly preferShare: boolean
  readonly tryToken: (token: string) => Promise<TResult | undefined>
}): Promise<TResult | undefined> {
  const cookies = parseCookies(input.cookieHeader)
  for (const slot of orderedSessionCookieSlots(input.names, input.preferShare)) {
    const scoped = cookies.get(slot.scoped) ?? ''
    if (scoped) {
      const res = await input.tryToken(scoped)
      if (res !== undefined) return res
      continue
    }
    if (slot.scoped !== slot.legacy) {
      const legacy = cookies.get(slot.legacy) ?? ''
      if (legacy) {
        const res = await input.tryToken(legacy)
        if (res !== undefined) return res
      }
    }
  }
  return undefined
}

export function buildOwnerAuthSetCookies(input: {
  readonly request: IncomingMessage
  readonly names: ManagerWebCookieNames
  readonly token: string
  readonly isGuest: boolean
  readonly secure: boolean
  readonly maxAgeSeconds: number
  readonly isKnownAuthToken: (token: string) => boolean
  readonly onMintAuthGrant: () => void
}): string[] {
  const addedCookies: string[] = [
    buildRendererSessionCookie(input.token, input.secure, input.maxAgeSeconds, input.names.rendererSession),
  ]
  if (!input.isGuest) {
    const cookies = parseCookies(input.request.headers.cookie)
    const scopedAuth = cookies.get(input.names.authSession) ?? ''
    if (!input.isKnownAuthToken(scopedAuth)) {
      const legacyAuth = input.names.authSession !== AUTH_SESSION_COOKIE_NAME
        ? (cookies.get(AUTH_SESSION_COOKIE_NAME) ?? '')
        : ''
      if (input.isKnownAuthToken(legacyAuth)) {
        addedCookies.push(
          buildAuthSessionCookie(legacyAuth, input.secure, input.maxAgeSeconds, input.names.authSession),
        )
      } else {
        input.onMintAuthGrant()
        addedCookies.push(
          buildAuthSessionCookie(input.token, input.secure, input.maxAgeSeconds, input.names.authSession),
        )
      }
    }
  }
  return addedCookies
}
