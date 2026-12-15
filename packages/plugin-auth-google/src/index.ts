import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'

export const CORDISX_AUTH_PROVIDER_CONTRACT_V1 = 'cordisx.auth-provider/v1' as const

export interface GoogleAuthConfigFieldDescriptor {
  readonly key: string
  readonly label: string
  readonly labelEn?: string
  readonly type: 'boolean' | 'string' | 'number' | 'integer' | 'enum' | 'select' | 'radio'
  readonly placeholder?: string
  readonly description?: string
  readonly descriptionEn?: string
  readonly required?: boolean
  readonly secret?: boolean
  readonly readOnly?: boolean
  readonly copyable?: boolean
  readonly defaultValue?: unknown
}

export interface GoogleAuthHostContext {
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly publicOrigin: string
  readonly callbackUrl: string
  readonly secure: boolean
  readonly instanceId?: string
  readonly cookieSuffix?: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
  readonly resolveSecretEnv?: (envName: string) => string | undefined
}

export interface GoogleVerifiedExternalIdentity {
  readonly providerId: string
  readonly subject: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly meta?: Readonly<Record<string, string>>
}

export interface GoogleAuthProviderStatus {
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly configFields?: readonly GoogleAuthConfigFieldDescriptor[]
}

export type GoogleAuthProviderConfig = Readonly<Record<string, unknown>>

export interface GoogleAuthProviderPlugin {
  readonly contract: typeof CORDISX_AUTH_PROVIDER_CONTRACT_V1
  readonly id: 'google'
  readonly displayName: string
  readonly displayNameEn: string
  readonly defaultDisplayName: string
  readonly defaultDisplayNameEn: string
  readonly description: string
  readonly descriptionEn: string
  readonly protocol: 'oidc'
  readonly icon?: string
  readonly badgeColor: string
  readonly configFields: readonly GoogleAuthConfigFieldDescriptor[]
  isEnabled(config: GoogleAuthProviderConfig | undefined): boolean
  getStatus(
    config: GoogleAuthProviderConfig | undefined,
    hostCtx: GoogleAuthHostContext,
  ): GoogleAuthProviderStatus
  createAuthorizationRequest(input: {
    readonly request: IncomingMessage
    readonly config: GoogleAuthProviderConfig | undefined
    readonly hostCtx: GoogleAuthHostContext
  }): { readonly redirectUrl: string; readonly stateCookie: string; readonly cookies: readonly string[] }
  handleCallback(input: {
    readonly request: IncomingMessage
    readonly url: URL
    readonly config: GoogleAuthProviderConfig | undefined
    readonly hostCtx: GoogleAuthHostContext
  }): Promise<
    | { readonly ok: true; readonly identity: GoogleVerifiedExternalIdentity; readonly clearCookies: readonly string[] }
    | { readonly ok: false; readonly errorCode: string; readonly clearCookies: readonly string[] }
  >
  refreshProfile(input: {
    readonly subject: string
    readonly config: GoogleAuthProviderConfig | undefined
    readonly hostCtx: GoogleAuthHostContext
    readonly currentMeta?: Readonly<Record<string, string>>
  }): Promise<GoogleVerifiedExternalIdentity | undefined>
}

const DEFAULT_GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const DEFAULT_GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const DEFAULT_GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'
const DEFAULT_GOOGLE_SECRET_ENV = 'GOOGLE_OAUTH_CLIENT_SECRET'
const GOOGLE_STATE_COOKIE_NAME = 'cordisx_auth_state_google'
const GOOGLE_PKCE_COOKIE_NAME = 'cordisx_auth_pkce_google'
const COOKIE_SUFFIX_PATTERN = /^[a-z0-9_-]{1,24}$/u

export const GOOGLE_CONFIG_FIELDS: readonly GoogleAuthConfigFieldDescriptor[] = [
  {
    key: 'clientId',
    label: 'Client ID',
    labelEn: 'Client ID',
    type: 'string',
    required: true,
    placeholder: '1234567890-xxxx.apps.googleusercontent.com',
    description: 'Google Cloud Console 中 OAuth 2.0 Web 应用客户端 ID。',
    descriptionEn: 'OAuth 2.0 Web application Client ID from Google Cloud Console.',
  },
  {
    key: 'clientSecretEnv',
    label: 'Client Secret 环境变量名',
    labelEn: 'Client Secret env var',
    type: 'string',
    defaultValue: DEFAULT_GOOGLE_SECRET_ENV,
    placeholder: DEFAULT_GOOGLE_SECRET_ENV,
    description: '密钥仅在服务端读取，不会下发给浏览器。',
    descriptionEn: 'Server-side environment variable holding the Google Client Secret (never exposed to browsers).',
  },
  {
    key: 'hostedDomain',
    label: '限制 Google Workspace 域名（可选）',
    labelEn: 'Hosted domain restriction (optional)',
    type: 'string',
    placeholder: 'example.com',
    description: '设置后同时向 Google 传递 hd 参数并在服务端校验账号所属域名。',
    descriptionEn: 'Optional Google Workspace domain (hd parameter) enforced during authorize and callback.',
  },
]

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function scopedCookieName(baseName: string, cookieSuffix?: string): string {
  const clean = cookieSuffix?.trim().toLowerCase() ?? ''
  if (!clean || !COOKIE_SUFFIX_PATTERN.test(clean)) return baseName
  return `${baseName}_${clean}`
}

function parseCookies(cookieHeader: string | string[] | undefined): ReadonlyMap<string, string> {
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

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return timingSafeEqual(bufA, bufB)
}

function sanitizeCookieSegment(value: string): string {
  const clean = value.trim().toLowerCase().replace(/[^a-z0-9_-]/gu, '_')
  return clean || 'google'
}

function cookieBasesForInstance(instanceId: string): { readonly stateBase: string; readonly pkceBase: string } {
  if (instanceId === 'google') {
    return { stateBase: GOOGLE_STATE_COOKIE_NAME, pkceBase: GOOGLE_PKCE_COOKIE_NAME }
  }
  const seg = sanitizeCookieSegment(instanceId)
  return { stateBase: `cordisx_auth_state_${seg}`, pkceBase: `cordisx_auth_pkce_${seg}` }
}

function buildProviderCookie(
  cookieName: string,
  value: string,
  secure: boolean,
  maxAgeSeconds = 600,
  instanceId = 'google',
): string {
  const parts = [
    `${cookieName}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=/api/auth/providers/${encodeURIComponent(instanceId)}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function computePkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

function resolveSecretValue(envName: string, hostCtx: GoogleAuthHostContext): string | undefined {
  const fromHost = hostCtx.resolveSecretEnv?.(envName)?.trim()
  if (fromHost) return fromHost
  return hostCtx.env[envName]?.trim() || undefined
}

function resolveGoogleEndpoints(hostCtx: GoogleAuthHostContext): {
  readonly authorizeUrl: string
  readonly tokenUrl: string
  readonly userInfoUrl: string
} {
  if (hostCtx.apiBaseUrl) {
    const base = hostCtx.apiBaseUrl.replace(/\/+$/u, '')
    return {
      authorizeUrl: `${base}/o/oauth2/v2/auth`,
      tokenUrl: `${base}/token`,
      userInfoUrl: `${base}/v1/userinfo`,
    }
  }
  return {
    authorizeUrl: DEFAULT_GOOGLE_AUTHORIZE_URL,
    tokenUrl: DEFAULT_GOOGLE_TOKEN_URL,
    userInfoUrl: DEFAULT_GOOGLE_USERINFO_URL,
  }
}

function resolveGoogleCredentials(
  config: GoogleAuthProviderConfig | undefined,
  hostCtx: GoogleAuthHostContext,
):
  | {
    readonly clientId: string
    readonly clientSecret: string
    readonly hostedDomain?: string
  }
  | undefined
{
  const clientId = typeof config?.clientId === 'string' ? config.clientId.trim() : ''
  const secretEnv = typeof config?.clientSecretEnv === 'string' && config.clientSecretEnv.trim()
    ? config.clientSecretEnv.trim()
    : DEFAULT_GOOGLE_SECRET_ENV
  const clientSecret = resolveSecretValue(secretEnv, hostCtx)
  if (!clientId || !clientSecret) return undefined
  const hostedDomain = typeof config?.hostedDomain === 'string' && config.hostedDomain.trim()
    ? config.hostedDomain.trim().toLowerCase()
    : undefined
  return {
    clientId,
    clientSecret,
    ...(hostedDomain ? { hostedDomain } : {}),
  }
}

async function fetchGoogleUserInfo(input: {
  readonly accessToken: string
  readonly userInfoUrl: string
  readonly instanceId?: string
  readonly hostedDomain?: string
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
}): Promise<
  | { readonly ok: true; readonly identity: GoogleVerifiedExternalIdentity }
  | { readonly ok: false; readonly errorCode: string }
> {
  const doFetch = input.fetchImpl ?? fetch
  const res = await doFetch(input.userInfoUrl, {
    method: 'GET',
    headers: { authorization: `Bearer ${input.accessToken}` },
  })
  if (!res.ok) return { ok: false, errorCode: 'oauth_failed' }
  const info = asRecord(await res.json())
  const sub = typeof info?.sub === 'string' ? info.sub.trim() : ''
  if (!sub) return { ok: false, errorCode: 'oauth_failed' }

  const email = typeof info?.email === 'string' && info.email.trim() ? info.email.trim() : undefined
  const emailVerified = info?.email_verified === true
  const hd = typeof info?.hd === 'string' && info.hd.trim() ? info.hd.trim().toLowerCase() : undefined

  if (input.hostedDomain) {
    const emailDomain = email && emailVerified && email.includes('@')
      ? email.split('@')[1]?.toLowerCase()
      : undefined
    const domainMatches = hd === input.hostedDomain || emailDomain === input.hostedDomain
    if (!domainMatches) {
      return { ok: false, errorCode: 'domain_not_allowed' }
    }
  }

  const displayName = (typeof info?.name === 'string' && info.name.trim()) || email || sub
  const avatarUrl = typeof info?.picture === 'string' && /^https?:\/\//u.test(info.picture)
    ? info.picture
    : undefined
  const instanceId = input.instanceId ?? 'google'
  const meta: Record<string, string> = {}
  if (instanceId !== 'google') meta.providerType = 'google'
  if (email) meta.email = email
  if (hd) meta.hostedDomain = hd

  return {
    ok: true,
    identity: {
      providerId: instanceId,
      subject: sub,
      displayName,
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    },
  }
}

function loadGoogleProviderIcon(): string | undefined {
  try {
    const svg = readFileSync(new URL('../assets/google.svg', import.meta.url), 'utf8')
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
  } catch {
    return undefined
  }
}

const GOOGLE_PROVIDER_ICON = loadGoogleProviderIcon()

/** Create a standalone Google OAuth2 / OIDC Auth Provider Plugin implementing `cordisx.auth-provider/v1`. */
export function createGoogleAuthProvider(): GoogleAuthProviderPlugin {
  return {
    contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
    id: 'google',
    displayName: 'Google',
    displayNameEn: 'Google',
    defaultDisplayName: 'Google',
    defaultDisplayNameEn: 'Google',
    description: 'Google 账号与 Google Workspace OAuth2 / OIDC 登录，支持 PKCE S256 与域名限制。',
    descriptionEn: 'Google & Google Workspace OAuth2 / OIDC sign-in with PKCE S256 and hosted domain restriction.',
    protocol: 'oidc',
    badgeColor: '#4285f4',
    ...(GOOGLE_PROVIDER_ICON ? { icon: GOOGLE_PROVIDER_ICON } : {}),
    configFields: GOOGLE_CONFIG_FIELDS,
    isEnabled(config) {
      return config?.enabled === true
    },
    getStatus(config, hostCtx) {
      const creds = resolveGoogleCredentials(config, hostCtx)
      const redirectUri = typeof config?.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const secretEnv = typeof config?.clientSecretEnv === 'string' && config.clientSecretEnv.trim()
        ? config.clientSecretEnv.trim()
        : DEFAULT_GOOGLE_SECRET_ENV
      return {
        configured: creds !== undefined,
        callbackUrl: redirectUri,
        summary: creds
          ? `已配置 Google OAuth 客户端（密钥来自 ${secretEnv}，仅在服务端读取）`
          : `请填写 Google Client ID 并在服务端设置 ${secretEnv} 环境变量。`,
        summaryEn: creds
          ? `Configured Google OAuth client (secret from ${secretEnv}, server-side only)`
          : `Configure Google Client ID and set ${secretEnv} on the server.`,
        configFields: GOOGLE_CONFIG_FIELDS,
      }
    },
    createAuthorizationRequest({ config, hostCtx }) {
      if (!config || config.enabled !== true) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const creds = resolveGoogleCredentials(config, hostCtx)
      if (!creds) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const endpoints = resolveGoogleEndpoints(hostCtx)
      const state = randomBytes(24).toString('base64url')
      const codeVerifier = randomBytes(32).toString('base64url')
      const codeChallenge = computePkceChallenge(codeVerifier)
      const redirectUri = typeof config.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const authorizeUrl = new URL(endpoints.authorizeUrl)
      authorizeUrl.searchParams.set('client_id', creds.clientId)
      authorizeUrl.searchParams.set('redirect_uri', redirectUri)
      authorizeUrl.searchParams.set('response_type', 'code')
      authorizeUrl.searchParams.set('scope', 'openid email profile')
      authorizeUrl.searchParams.set('state', state)
      authorizeUrl.searchParams.set('code_challenge', codeChallenge)
      authorizeUrl.searchParams.set('code_challenge_method', 'S256')
      if (creds.hostedDomain) authorizeUrl.searchParams.set('hd', creds.hostedDomain)
      const instanceId = hostCtx.instanceId?.trim() || 'google'
      const { stateBase, pkceBase } = cookieBasesForInstance(instanceId)
      const stateCookieName = scopedCookieName(stateBase, hostCtx.cookieSuffix)
      const pkceCookieName = scopedCookieName(pkceBase, hostCtx.cookieSuffix)
      return {
        redirectUrl: authorizeUrl.toString(),
        stateCookie: buildProviderCookie(stateCookieName, state, hostCtx.secure, 600, instanceId),
        cookies: [buildProviderCookie(pkceCookieName, codeVerifier, hostCtx.secure, 600, instanceId)],
      }
    },
    async handleCallback({ request, url, config, hostCtx }) {
      const instanceId = hostCtx.instanceId?.trim() || 'google'
      const { stateBase, pkceBase } = cookieBasesForInstance(instanceId)
      const stateCookieName = scopedCookieName(stateBase, hostCtx.cookieSuffix)
      const pkceCookieName = scopedCookieName(pkceBase, hostCtx.cookieSuffix)
      const clearCookies = [
        buildProviderCookie(stateCookieName, '', hostCtx.secure, 0, instanceId),
        buildProviderCookie(pkceCookieName, '', hostCtx.secure, 0, instanceId),
        ...(stateCookieName !== stateBase
          ? [
            buildProviderCookie(stateBase, '', hostCtx.secure, 0, instanceId),
            buildProviderCookie(pkceBase, '', hostCtx.secure, 0, instanceId),
          ]
          : []),
      ]
      const cookies = parseCookies(request.headers.cookie)
      const expectedState = (cookies.get(stateCookieName) ?? '')
        || (stateCookieName !== stateBase ? (cookies.get(stateBase) ?? '') : '')
      const codeVerifier = (cookies.get(pkceCookieName) ?? '')
        || (pkceCookieName !== pkceBase ? (cookies.get(pkceBase) ?? '') : '')
      const actualState = url.searchParams.get('state') ?? ''
      const code = url.searchParams.get('code') ?? ''
      if (!expectedState || !actualState || !safeStringEqual(expectedState, actualState) || !code || !codeVerifier) {
        return { ok: false, errorCode: 'invalid_state', clearCookies }
      }
      if (!config || config.enabled !== true) {
        return { ok: false, errorCode: 'provider_not_configured', clearCookies }
      }
      const creds = resolveGoogleCredentials(config, hostCtx)
      if (!creds) {
        return { ok: false, errorCode: 'provider_not_configured', clearCookies }
      }
      const endpoints = resolveGoogleEndpoints(hostCtx)
      const redirectUri = typeof config.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const doFetch = hostCtx.fetchImpl ?? fetch
      try {
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        })
        const tokenRes = await doFetch(endpoints.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        })
        if (!tokenRes.ok) return { ok: false, errorCode: 'oauth_failed', clearCookies }
        const tokenJson = asRecord(await tokenRes.json())
        const accessToken = typeof tokenJson?.access_token === 'string' ? tokenJson.access_token.trim() : ''
        if (!accessToken) return { ok: false, errorCode: 'oauth_failed', clearCookies }
        const fetched = await fetchGoogleUserInfo({
          accessToken,
          userInfoUrl: endpoints.userInfoUrl,
          instanceId,
          ...(creds.hostedDomain ? { hostedDomain: creds.hostedDomain } : {}),
          ...(hostCtx.fetchImpl ? { fetchImpl: hostCtx.fetchImpl } : {}),
        })
        if (!fetched.ok) return { ok: false, errorCode: fetched.errorCode, clearCookies }
        return { ok: true, identity: fetched.identity, clearCookies }
      } catch {
        return { ok: false, errorCode: 'oauth_failed', clearCookies }
      }
    },
    async refreshProfile({ subject, config, hostCtx, currentMeta }) {
      const accessToken = currentMeta?.userAccessToken?.trim()
      if (!accessToken) return undefined
      const endpoints = resolveGoogleEndpoints(hostCtx)
      const hostedDomain = typeof config?.hostedDomain === 'string' && config.hostedDomain.trim()
        ? config.hostedDomain.trim().toLowerCase()
        : undefined
      try {
        const fetched = await fetchGoogleUserInfo({
          accessToken,
          userInfoUrl: endpoints.userInfoUrl,
          ...(hostedDomain ? { hostedDomain } : {}),
          ...(hostCtx.fetchImpl ? { fetchImpl: hostCtx.fetchImpl } : {}),
        })
        if (!fetched.ok || fetched.identity.subject !== subject) return undefined
        return fetched.identity
      } catch {
        return undefined
      }
    },
  }
}

/** Standard CordisX auth provider plugin export discovered via `cordisx.plugin.json`. */
export const cordisxAuthProvider = createGoogleAuthProvider()

export default cordisxAuthProvider
