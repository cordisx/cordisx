import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'

export const CORDISX_AUTH_PROVIDER_CONTRACT_V1 = 'cordisx.auth-provider/v1' as const

export interface OidcAuthConfigFieldDescriptor {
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

export interface OidcAuthHostContext {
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

export interface OidcVerifiedExternalIdentity {
  readonly providerId: string
  readonly subject: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly meta?: Readonly<Record<string, string>>
}

export interface OidcAuthProviderStatus {
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly displayName?: string
  readonly displayNameEn?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly configFields?: readonly OidcAuthConfigFieldDescriptor[]
}

export type OidcAuthProviderConfig = Readonly<Record<string, unknown>>

export interface OidcAuthProviderPlugin {
  readonly contract: typeof CORDISX_AUTH_PROVIDER_CONTRACT_V1
  readonly id: 'oidc'
  readonly displayName: string
  readonly displayNameEn: string
  readonly defaultDisplayName: string
  readonly defaultDisplayNameEn: string
  readonly description: string
  readonly descriptionEn: string
  readonly protocol: 'oidc'
  readonly icon?: string
  readonly badgeColor: string
  readonly configFields: readonly OidcAuthConfigFieldDescriptor[]
  isEnabled(config: OidcAuthProviderConfig | undefined): boolean
  getStatus(
    config: OidcAuthProviderConfig | undefined,
    hostCtx: OidcAuthHostContext,
  ): OidcAuthProviderStatus
  createAuthorizationRequest(input: {
    readonly request: IncomingMessage
    readonly config: OidcAuthProviderConfig | undefined
    readonly hostCtx: OidcAuthHostContext
  }): Promise<{ readonly redirectUrl: string; readonly stateCookie: string; readonly cookies: readonly string[] }>
  handleCallback(input: {
    readonly request: IncomingMessage
    readonly url: URL
    readonly config: OidcAuthProviderConfig | undefined
    readonly hostCtx: OidcAuthHostContext
  }): Promise<
    | { readonly ok: true; readonly identity: OidcVerifiedExternalIdentity; readonly clearCookies: readonly string[] }
    | { readonly ok: false; readonly errorCode: string; readonly clearCookies: readonly string[] }
  >
  refreshProfile(input: {
    readonly subject: string
    readonly config: OidcAuthProviderConfig | undefined
    readonly hostCtx: OidcAuthHostContext
    readonly currentMeta?: Readonly<Record<string, string>>
  }): Promise<OidcVerifiedExternalIdentity | undefined>
}

interface OidcDiscoveryDocument {
  readonly issuer?: string
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly userInfoEndpoint?: string
}

const DEFAULT_OIDC_DISPLAY_NAME = 'OIDC / SSO'
const DEFAULT_OIDC_SECRET_ENV = 'OIDC_CLIENT_SECRET'
const DEFAULT_OIDC_SCOPES = 'openid profile email'
const OIDC_STATE_COOKIE_NAME = 'cordisx_auth_state_oidc'
const OIDC_PKCE_COOKIE_NAME = 'cordisx_auth_pkce_oidc'
const DISCOVERY_CACHE_TTL_MS = 5 * 60_000
const COOKIE_SUFFIX_PATTERN = /^[a-z0-9_-]{1,24}$/u

export const OIDC_CONFIG_FIELDS: readonly OidcAuthConfigFieldDescriptor[] = [
  {
    key: 'displayName',
    label: '登录按钮名称',
    labelEn: 'Sign-in button label',
    type: 'string',
    defaultValue: DEFAULT_OIDC_DISPLAY_NAME,
    placeholder: DEFAULT_OIDC_DISPLAY_NAME,
    description: '显示在登录页按钮上的 SSO 名称（例如「公司 SSO」「Okta」）。',
    descriptionEn: 'Button label displayed on the login page (e.g. "Acme SSO", "Okta").',
  },
  {
    key: 'issuerUrl',
    label: 'Issuer URL',
    labelEn: 'Issuer URL',
    type: 'string',
    required: true,
    placeholder: 'https://sso.example.com',
    description: '标准 OIDC Issuer 根地址（将自动发现 /.well-known/openid-configuration；仅允许 HTTPS 或本机回环）。',
    descriptionEn:
      'Standard OIDC issuer URL (auto-discovers /.well-known/openid-configuration; HTTPS or loopback only).',
  },
  {
    key: 'clientId',
    label: 'Client ID',
    labelEn: 'Client ID',
    type: 'string',
    required: true,
    placeholder: 'cordisx-web',
    description: 'OIDC Identity Provider 分配的 Client ID。',
    descriptionEn: 'Client ID issued by your OIDC Identity Provider.',
  },
  {
    key: 'clientSecretEnv',
    label: 'Client Secret 环境变量名',
    labelEn: 'Client Secret env var',
    type: 'string',
    defaultValue: DEFAULT_OIDC_SECRET_ENV,
    placeholder: DEFAULT_OIDC_SECRET_ENV,
    description:
      '密钥仅在服务端读取，不会下发给浏览器（兼容 Okta / Auth0 / Keycloak / Authentik / Authelia / Cloudflare Access）。',
    descriptionEn:
      'Server-side environment variable holding the OIDC Client Secret (compatible with Okta, Auth0, Keycloak, Authentik, Authelia, Cloudflare Access).',
  },
  {
    key: 'scopes',
    label: 'OAuth Scopes',
    labelEn: 'OAuth Scopes',
    type: 'string',
    defaultValue: DEFAULT_OIDC_SCOPES,
    placeholder: DEFAULT_OIDC_SCOPES,
    description: '空格分隔的 OIDC Scope，默认 openid profile email。',
    descriptionEn: 'Space-separated OIDC scopes; defaults to "openid profile email".',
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
  return clean || 'oidc'
}

function cookieBasesForInstance(instanceId: string): { readonly stateBase: string; readonly pkceBase: string } {
  if (instanceId === 'oidc') {
    return { stateBase: OIDC_STATE_COOKIE_NAME, pkceBase: OIDC_PKCE_COOKIE_NAME }
  }
  const seg = sanitizeCookieSegment(instanceId)
  return { stateBase: `cordisx_auth_state_${seg}`, pkceBase: `cordisx_auth_pkce_${seg}` }
}

function buildProviderCookie(
  cookieName: string,
  value: string,
  secure: boolean,
  maxAgeSeconds = 600,
  instanceId = 'oidc',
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

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
}

function parseSafeEndpointUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) return undefined
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
      return undefined
    }
    return parsed.toString()
  } catch {
    return undefined
  }
}

function parseSafeIssuerUrl(raw: unknown): string | undefined {
  const endpoint = parseSafeEndpointUrl(raw)
  if (!endpoint) return undefined
  const parsed = new URL(endpoint)
  if (parsed.search !== '' || parsed.hash !== '') return undefined
  return endpoint.replace(/\/+$/u, '')
}

function resolveSecretValue(envName: string, hostCtx: OidcAuthHostContext): string | undefined {
  const fromHost = hostCtx.resolveSecretEnv?.(envName)?.trim()
  if (fromHost) return fromHost
  return hostCtx.env[envName]?.trim() || undefined
}

function resolveOidcConfig(
  config: OidcAuthProviderConfig | undefined,
  hostCtx: OidcAuthHostContext,
):
  | {
    readonly displayName: string
    readonly issuerUrl: string
    readonly clientId: string
    readonly clientSecret: string
    readonly scopes: string
  }
  | undefined
{
  const issuerUrl = parseSafeIssuerUrl(config?.issuerUrl)
  const clientId = typeof config?.clientId === 'string' ? config.clientId.trim() : ''
  const secretEnv = typeof config?.clientSecretEnv === 'string' && config.clientSecretEnv.trim()
    ? config.clientSecretEnv.trim()
    : DEFAULT_OIDC_SECRET_ENV
  const clientSecret = resolveSecretValue(secretEnv, hostCtx)
  if (!issuerUrl || !clientId || !clientSecret) return undefined
  const displayName = typeof config?.displayName === 'string' && config.displayName.trim()
    ? config.displayName.trim()
    : DEFAULT_OIDC_DISPLAY_NAME
  const rawScopes = typeof config?.scopes === 'string' && config.scopes.trim()
    ? config.scopes.trim()
    : DEFAULT_OIDC_SCOPES
  const scopeSet = new Set(rawScopes.split(/\s+/u).filter(Boolean))
  scopeSet.add('openid')
  return {
    displayName,
    issuerUrl,
    clientId,
    clientSecret,
    scopes: [...scopeSet].join(' '),
  }
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    return asRecord(JSON.parse(json))
  } catch {
    return undefined
  }
}

function claimsToIdentity(
  claims: Record<string, unknown>,
  issuerUrl: string,
  instanceId = 'oidc',
): OidcVerifiedExternalIdentity | undefined {
  const sub = typeof claims.sub === 'string' ? claims.sub.trim() : ''
  if (!sub) return undefined
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : undefined
  const preferredUsername = typeof claims.preferred_username === 'string' && claims.preferred_username.trim()
    ? claims.preferred_username.trim()
    : undefined
  const email = typeof claims.email === 'string' && claims.email.trim() ? claims.email.trim() : undefined
  const displayName = name || preferredUsername || email || sub
  const avatarUrl = typeof claims.picture === 'string' && /^https?:\/\//u.test(claims.picture)
    ? claims.picture
    : undefined
  const meta: Record<string, string> = { issuer: issuerUrl }
  if (instanceId !== 'oidc') meta.providerType = 'oidc'
  if (email) meta.email = email
  if (preferredUsername) meta.username = preferredUsername
  return {
    providerId: instanceId,
    subject: sub,
    displayName,
    ...(avatarUrl ? { avatarUrl } : {}),
    meta,
  }
}

function loadOidcProviderIcon(): string | undefined {
  try {
    const svg = readFileSync(new URL('../assets/oidc.svg', import.meta.url), 'utf8')
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
  } catch {
    return undefined
  }
}

const OIDC_PROVIDER_ICON = loadOidcProviderIcon()

/** Create a standalone Generic OpenID Connect / SSO Auth Provider Plugin implementing `cordisx.auth-provider/v1`. */
export function createOidcAuthProvider(): OidcAuthProviderPlugin {
  const discoveryCache = new Map<string, { readonly doc: OidcDiscoveryDocument; readonly expiresAt: number }>()

  async function discoverOidc(
    issuerUrl: string,
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
  ): Promise<OidcDiscoveryDocument> {
    const now = Date.now()
    if (!fetchImpl) {
      const cached = discoveryCache.get(issuerUrl)
      if (cached && cached.expiresAt > now) return cached.doc
    }
    const doFetch = fetchImpl ?? fetch
    const wellKnownUrl = `${issuerUrl}/.well-known/openid-configuration`
    const res = await doFetch(wellKnownUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
    if (!res.ok) throw new Error('OIDC_DISCOVERY_HTTP_ERROR')
    const json = asRecord(await res.json())
    const authorizationEndpoint = parseSafeEndpointUrl(json?.authorization_endpoint)
    const tokenEndpoint = parseSafeEndpointUrl(json?.token_endpoint)
    const userInfoEndpoint = json?.userinfo_endpoint !== undefined
      ? parseSafeEndpointUrl(json.userinfo_endpoint)
      : undefined
    if (!authorizationEndpoint || !tokenEndpoint) {
      throw new Error('OIDC_DISCOVERY_INVALID')
    }
    const doc: OidcDiscoveryDocument = {
      ...(typeof json?.issuer === 'string' && json.issuer.trim() ? { issuer: json.issuer.trim() } : {}),
      authorizationEndpoint,
      tokenEndpoint,
      ...(userInfoEndpoint ? { userInfoEndpoint } : {}),
    }
    if (!fetchImpl) {
      discoveryCache.set(issuerUrl, { doc, expiresAt: now + DISCOVERY_CACHE_TTL_MS })
      while (discoveryCache.size > 32) discoveryCache.delete(discoveryCache.keys().next().value!)
    }
    return doc
  }

  return {
    contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
    id: 'oidc',
    displayName: '通用 OIDC / SSO',
    displayNameEn: 'Generic OIDC / SSO',
    defaultDisplayName: 'OIDC / SSO',
    defaultDisplayNameEn: 'OIDC / SSO',
    description:
      '标准 OpenID Connect 发现与 PKCE S256 登录，兼容 Okta、Auth0、Keycloak、Authentik、Authelia、Cloudflare Access。',
    descriptionEn:
      'Standard OIDC discovery + PKCE S256 for Okta, Auth0, Keycloak, Authentik, Authelia, and Cloudflare Access.',
    protocol: 'oidc',
    badgeColor: '#0f766e',
    ...(OIDC_PROVIDER_ICON ? { icon: OIDC_PROVIDER_ICON } : {}),
    configFields: OIDC_CONFIG_FIELDS,
    isEnabled(config) {
      return config?.enabled === true
    },
    getStatus(config, hostCtx) {
      const resolved = resolveOidcConfig(config, hostCtx)
      const redirectUri = typeof config?.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const secretEnv = typeof config?.clientSecretEnv === 'string' && config.clientSecretEnv.trim()
        ? config.clientSecretEnv.trim()
        : DEFAULT_OIDC_SECRET_ENV
      const customLabel = typeof config?.displayName === 'string' && config.displayName.trim()
        ? config.displayName.trim()
        : undefined
      const rawIssuer = typeof config?.issuerUrl === 'string' ? config.issuerUrl.trim() : ''
      const issuerInvalid = rawIssuer.length > 0 && parseSafeIssuerUrl(rawIssuer) === undefined
      return {
        configured: resolved !== undefined,
        callbackUrl: redirectUri,
        ...(customLabel ? { displayName: customLabel, displayNameEn: customLabel } : {}),
        summary: issuerInvalid
          ? 'Issuer URL 格式无效（仅允许 HTTPS 或本机回环地址）。'
          : resolved
          ? `已配置 OIDC Issuer ${resolved.issuerUrl}（密钥来自 ${secretEnv}，仅在服务端读取）`
          : `请填写 Issuer URL、Client ID，并在服务端设置 ${secretEnv} 环境变量。`,
        summaryEn: issuerInvalid
          ? 'Invalid Issuer URL (must be HTTPS or loopback HTTP).'
          : resolved
          ? `Configured OIDC issuer ${resolved.issuerUrl} (secret from ${secretEnv}, server-side only)`
          : `Configure Issuer URL, Client ID, and set ${secretEnv} on the server.`,
        configFields: OIDC_CONFIG_FIELDS,
      }
    },
    async createAuthorizationRequest({ config, hostCtx }) {
      if (!config || config.enabled !== true) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const resolved = resolveOidcConfig(config, hostCtx)
      if (!resolved) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const discovery = await discoverOidc(resolved.issuerUrl, hostCtx.fetchImpl)
      const state = randomBytes(24).toString('base64url')
      const codeVerifier = randomBytes(32).toString('base64url')
      const codeChallenge = computePkceChallenge(codeVerifier)
      const redirectUri = typeof config.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const authorizeUrl = new URL(discovery.authorizationEndpoint)
      authorizeUrl.searchParams.set('client_id', resolved.clientId)
      authorizeUrl.searchParams.set('redirect_uri', redirectUri)
      authorizeUrl.searchParams.set('response_type', 'code')
      authorizeUrl.searchParams.set('scope', resolved.scopes)
      authorizeUrl.searchParams.set('state', state)
      authorizeUrl.searchParams.set('code_challenge', codeChallenge)
      authorizeUrl.searchParams.set('code_challenge_method', 'S256')
      const instanceId = hostCtx.instanceId?.trim() || 'oidc'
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
      const instanceId = hostCtx.instanceId?.trim() || 'oidc'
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
      const resolved = resolveOidcConfig(config, hostCtx)
      if (!resolved) {
        return { ok: false, errorCode: 'provider_not_configured', clearCookies }
      }
      const redirectUri = typeof config.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const doFetch = hostCtx.fetchImpl ?? fetch
      try {
        const discovery = await discoverOidc(resolved.issuerUrl, hostCtx.fetchImpl)
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: resolved.clientId,
          client_secret: resolved.clientSecret,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        })
        const tokenRes = await doFetch(discovery.tokenEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: body.toString(),
        })
        if (!tokenRes.ok) return { ok: false, errorCode: 'oauth_failed', clearCookies }
        const tokenJson = asRecord(await tokenRes.json())
        const accessToken = typeof tokenJson?.access_token === 'string' ? tokenJson.access_token.trim() : ''
        const idToken = typeof tokenJson?.id_token === 'string' ? tokenJson.id_token.trim() : ''

        let claims: Record<string, unknown> | undefined
        if (accessToken && discovery.userInfoEndpoint) {
          const userRes = await doFetch(discovery.userInfoEndpoint, {
            method: 'GET',
            headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
          })
          if (userRes.ok) {
            claims = asRecord(await userRes.json())
          }
        }
        if (!claims && idToken) {
          const decoded = decodeJwtPayload(idToken)
          const iss = typeof decoded?.iss === 'string' ? decoded.iss.replace(/\/+$/u, '') : ''
          const expectedIss = (discovery.issuer ?? resolved.issuerUrl).replace(/\/+$/u, '')
          const aud = decoded?.aud
          const audMatch = aud === resolved.clientId || (Array.isArray(aud) && aud.includes(resolved.clientId))
          if (decoded && iss === expectedIss && audMatch) {
            claims = decoded
          }
        }
        if (!claims) return { ok: false, errorCode: 'oauth_failed', clearCookies }
        const identity = claimsToIdentity(claims, resolved.issuerUrl, instanceId)
        if (!identity) return { ok: false, errorCode: 'oauth_failed', clearCookies }
        return { ok: true, identity, clearCookies }
      } catch {
        return { ok: false, errorCode: 'oauth_failed', clearCookies }
      }
    },
    async refreshProfile({ subject, config, hostCtx, currentMeta }) {
      const accessToken = currentMeta?.userAccessToken?.trim()
      if (!accessToken) return undefined
      const issuerUrl = parseSafeIssuerUrl(config?.issuerUrl ?? currentMeta?.issuer)
      if (!issuerUrl) return undefined
      try {
        const discovery = await discoverOidc(issuerUrl, hostCtx.fetchImpl)
        if (!discovery.userInfoEndpoint) return undefined
        const doFetch = hostCtx.fetchImpl ?? fetch
        const userRes = await doFetch(discovery.userInfoEndpoint, {
          method: 'GET',
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        })
        if (!userRes.ok) return undefined
        const claims = asRecord(await userRes.json())
        if (!claims) return undefined
        const identity = claimsToIdentity(claims, issuerUrl)
        return identity && identity.subject === subject ? identity : undefined
      } catch {
        return undefined
      }
    },
  }
}

/** Standard CordisX auth provider plugin export discovered via `cordisx.plugin.json`. */
export const cordisxAuthProvider = createOidcAuthProvider()

export default cordisxAuthProvider
