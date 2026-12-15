import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'

export const CORDISX_AUTH_PROVIDER_CONTRACT_V1 = 'cordisx.auth-provider/v1' as const

export interface GitHubAuthConfigFieldDescriptor {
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

export interface GitHubAuthHostContext {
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

export interface GitHubVerifiedExternalIdentity {
  readonly providerId: string
  readonly subject: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly meta?: Readonly<Record<string, string>>
}

export interface GitHubAuthProviderStatus {
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly configFields?: readonly GitHubAuthConfigFieldDescriptor[]
}

export type GitHubAuthProviderConfig = Readonly<Record<string, unknown>>

export interface GitHubAuthProviderPlugin {
  readonly contract: typeof CORDISX_AUTH_PROVIDER_CONTRACT_V1
  readonly id: 'github'
  readonly displayName: string
  readonly displayNameEn: string
  readonly defaultDisplayName: string
  readonly defaultDisplayNameEn: string
  readonly description: string
  readonly descriptionEn: string
  readonly protocol: 'oauth2'
  readonly icon?: string
  readonly badgeColor: string
  readonly configFields: readonly GitHubAuthConfigFieldDescriptor[]
  isEnabled(config: GitHubAuthProviderConfig | undefined): boolean
  getStatus(
    config: GitHubAuthProviderConfig | undefined,
    hostCtx: GitHubAuthHostContext,
  ): GitHubAuthProviderStatus
  createAuthorizationRequest(input: {
    readonly request: IncomingMessage
    readonly config: GitHubAuthProviderConfig | undefined
    readonly hostCtx: GitHubAuthHostContext
  }): { readonly redirectUrl: string; readonly stateCookie: string; readonly cookies: readonly string[] }
  handleCallback(input: {
    readonly request: IncomingMessage
    readonly url: URL
    readonly config: GitHubAuthProviderConfig | undefined
    readonly hostCtx: GitHubAuthHostContext
  }): Promise<
    | { readonly ok: true; readonly identity: GitHubVerifiedExternalIdentity; readonly clearCookies: readonly string[] }
    | { readonly ok: false; readonly errorCode: string; readonly clearCookies: readonly string[] }
  >
  refreshProfile(input: {
    readonly subject: string
    readonly config: GitHubAuthProviderConfig | undefined
    readonly hostCtx: GitHubAuthHostContext
    readonly currentMeta?: Readonly<Record<string, string>>
  }): Promise<GitHubVerifiedExternalIdentity | undefined>
}

const DEFAULT_GITHUB_WEB_ORIGIN = 'https://github.com'
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com'
const DEFAULT_GITHUB_SECRET_ENV = 'GITHUB_OAUTH_CLIENT_SECRET'
const GITHUB_STATE_COOKIE_NAME = 'cordisx_auth_state_github'
const GITHUB_PKCE_COOKIE_NAME = 'cordisx_auth_pkce_github'
const COOKIE_SUFFIX_PATTERN = /^[a-z0-9_-]{1,24}$/u

export const GITHUB_CONFIG_FIELDS: readonly GitHubAuthConfigFieldDescriptor[] = [
  {
    key: 'clientId',
    label: 'Client ID',
    labelEn: 'Client ID',
    type: 'string',
    required: true,
    placeholder: 'Ov23liXXXXXXXXXXXXXX',
    description: 'GitHub OAuth App 或 GitHub App 的 Client ID。',
    descriptionEn: 'Client ID of your GitHub OAuth App or GitHub App.',
  },
  {
    key: 'clientSecretEnv',
    label: 'Client Secret 环境变量名',
    labelEn: 'Client Secret env var',
    type: 'string',
    defaultValue: DEFAULT_GITHUB_SECRET_ENV,
    placeholder: DEFAULT_GITHUB_SECRET_ENV,
    description: '密钥仅在服务端读取，不会下发给浏览器。',
    descriptionEn: 'Server-side environment variable holding the GitHub Client Secret (never exposed to browsers).',
  },
  {
    key: 'enterpriseOrigin',
    label: 'GitHub Enterprise 根地址（可选）',
    labelEn: 'GitHub Enterprise origin (optional)',
    type: 'string',
    placeholder: 'https://github.example.com',
    description: '留空默认使用 github.com；填写私有部署根地址将自动使用 /api/v3 接口。',
    descriptionEn: 'Leave empty for github.com, or specify your GitHub Enterprise Server origin.',
  },
  {
    key: 'allowedOrgs',
    label: '允许登录的组织（可选，逗号分隔）',
    labelEn: 'Allowed organizations (optional, comma-separated)',
    type: 'string',
    placeholder: 'my-org,another-org',
    description: '非空时仅允许属于所列 GitHub 组织的账号登录。',
    descriptionEn: 'When non-empty, only members of the listed GitHub organizations can sign in.',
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
  return clean || 'github'
}

function cookieBasesForInstance(instanceId: string): { readonly stateBase: string; readonly pkceBase: string } {
  if (instanceId === 'github') {
    return { stateBase: GITHUB_STATE_COOKIE_NAME, pkceBase: GITHUB_PKCE_COOKIE_NAME }
  }
  const seg = sanitizeCookieSegment(instanceId)
  return { stateBase: `cordisx_auth_state_${seg}`, pkceBase: `cordisx_auth_pkce_${seg}` }
}

function buildProviderCookie(
  cookieName: string,
  value: string,
  secure: boolean,
  maxAgeSeconds = 600,
  instanceId = 'github',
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

function parseSafeOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) return undefined
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
      return undefined
    }
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

function parseAllowedOrgs(raw: unknown): readonly string[] {
  if (typeof raw === 'string') {
    return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  }
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string').map(s => s.trim().toLowerCase()).filter(Boolean)
  }
  return []
}

function resolveSecretValue(envName: string, hostCtx: GitHubAuthHostContext): string | undefined {
  const fromHost = hostCtx.resolveSecretEnv?.(envName)?.trim()
  if (fromHost) return fromHost
  return hostCtx.env[envName]?.trim() || undefined
}

function resolveGitHubEndpoints(
  config: GitHubAuthProviderConfig | undefined,
  hostCtx: GitHubAuthHostContext,
): { readonly webOrigin: string; readonly apiBase: string; readonly enterpriseOrigin?: string } | undefined {
  if (hostCtx.apiBaseUrl) {
    const base = hostCtx.apiBaseUrl.replace(/\/+$/u, '')
    return { webOrigin: base, apiBase: base }
  }
  const rawEnterprise = typeof config?.enterpriseOrigin === 'string' ? config.enterpriseOrigin.trim() : ''
  if (rawEnterprise) {
    const origin = parseSafeOrigin(rawEnterprise)
    if (!origin) return undefined
    return {
      webOrigin: origin,
      apiBase: `${origin}/api/v3`,
      enterpriseOrigin: origin,
    }
  }
  return {
    webOrigin: DEFAULT_GITHUB_WEB_ORIGIN,
    apiBase: DEFAULT_GITHUB_API_BASE,
  }
}

function resolveGitHubCredentials(
  config: GitHubAuthProviderConfig | undefined,
  hostCtx: GitHubAuthHostContext,
):
  | {
    readonly clientId: string
    readonly clientSecret: string
    readonly webOrigin: string
    readonly apiBase: string
    readonly enterpriseOrigin?: string
    readonly allowedOrgs: readonly string[]
  }
  | undefined
{
  const clientId = typeof config?.clientId === 'string' ? config.clientId.trim() : ''
  const secretEnv = typeof config?.clientSecretEnv === 'string' && config.clientSecretEnv.trim()
    ? config.clientSecretEnv.trim()
    : DEFAULT_GITHUB_SECRET_ENV
  const clientSecret = resolveSecretValue(secretEnv, hostCtx)
  const endpoints = resolveGitHubEndpoints(config, hostCtx)
  if (!clientId || !clientSecret || !endpoints) return undefined
  return {
    clientId,
    clientSecret,
    ...endpoints,
    allowedOrgs: parseAllowedOrgs(config?.allowedOrgs),
  }
}

async function fetchGitHubIdentity(input: {
  readonly accessToken: string
  readonly apiBase: string
  readonly instanceId?: string
  readonly enterpriseOrigin?: string
  readonly allowedOrgs?: readonly string[]
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
}): Promise<
  | { readonly ok: true; readonly identity: GitHubVerifiedExternalIdentity }
  | { readonly ok: false; readonly errorCode: string }
> {
  const doFetch = input.fetchImpl ?? fetch
  const headers = {
    authorization: `Bearer ${input.accessToken}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'CordisX-Auth-GitHub',
  }

  const userRes = await doFetch(`${input.apiBase}/user`, { method: 'GET', headers })
  if (!userRes.ok) return { ok: false, errorCode: 'oauth_failed' }
  const userJson = asRecord(await userRes.json())
  const rawId = userJson?.id
  if (typeof rawId !== 'number' && typeof rawId !== 'string') return { ok: false, errorCode: 'oauth_failed' }
  const subject = String(rawId).trim()
  if (!subject) return { ok: false, errorCode: 'oauth_failed' }

  if (input.allowedOrgs && input.allowedOrgs.length > 0) {
    const orgsRes = await doFetch(`${input.apiBase}/user/orgs`, { method: 'GET', headers })
    if (!orgsRes.ok) return { ok: false, errorCode: 'org_not_allowed' }
    const orgsJson = await orgsRes.json()
    const logins = Array.isArray(orgsJson)
      ? orgsJson
        .map(item => asRecord(item)?.login)
        .filter((v): v is string => typeof v === 'string')
        .map(s => s.trim().toLowerCase())
      : []
    const matched = input.allowedOrgs.some(allowed => logins.includes(allowed))
    if (!matched) return { ok: false, errorCode: 'org_not_allowed' }
  }

  let email = typeof userJson?.email === 'string' && userJson.email.trim() ? userJson.email.trim() : undefined
  if (!email) {
    try {
      const emailsRes = await doFetch(`${input.apiBase}/user/emails`, { method: 'GET', headers })
      if (emailsRes.ok) {
        const emailsJson = await emailsRes.json()
        if (Array.isArray(emailsJson)) {
          const records = emailsJson
            .map(item => asRecord(item))
            .filter((item): item is Record<string, unknown> => item !== undefined && typeof item.email === 'string')
          const primaryVerified = records.find(item => item.primary === true && item.verified === true)
          const anyVerified = records.find(item => item.verified === true)
          const chosen = primaryVerified ?? anyVerified
          if (chosen && typeof chosen.email === 'string' && chosen.email.trim()) {
            email = chosen.email.trim()
          }
        }
      }
    } catch {
      // /user/emails is optional fallback.
    }
  }

  const login = typeof userJson?.login === 'string' ? userJson.login.trim() : ''
  const displayName = (typeof userJson?.name === 'string' && userJson.name.trim()) || login || subject
  const avatarUrl = typeof userJson?.avatar_url === 'string' && /^https?:\/\//u.test(userJson.avatar_url)
    ? userJson.avatar_url
    : undefined
  const instanceId = input.instanceId ?? 'github'
  const meta: Record<string, string> = {}
  if (instanceId !== 'github') meta.providerType = 'github'
  if (login) meta.login = login
  if (email) meta.email = email
  if (input.enterpriseOrigin) meta.enterpriseOrigin = input.enterpriseOrigin

  return {
    ok: true,
    identity: {
      providerId: instanceId,
      subject,
      displayName,
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    },
  }
}

function loadGitHubProviderIcon(): string | undefined {
  try {
    const svg = readFileSync(new URL('../assets/github.svg', import.meta.url), 'utf8')
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
  } catch {
    return undefined
  }
}

const GITHUB_PROVIDER_ICON = loadGitHubProviderIcon()

/** Create a standalone GitHub OAuth2 Auth Provider Plugin implementing `cordisx.auth-provider/v1`. */
export function createGitHubAuthProvider(): GitHubAuthProviderPlugin {
  return {
    contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
    id: 'github',
    displayName: 'GitHub',
    displayNameEn: 'GitHub',
    defaultDisplayName: 'GitHub',
    defaultDisplayNameEn: 'GitHub',
    description: 'GitHub.com 与 GitHub Enterprise OAuth2 登录，支持 PKCE S256 与组织白名单。',
    descriptionEn: 'GitHub.com and GitHub Enterprise Server OAuth2 with PKCE S256 and organization allowlists.',
    protocol: 'oauth2',
    badgeColor: '#24292f',
    ...(GITHUB_PROVIDER_ICON ? { icon: GITHUB_PROVIDER_ICON } : {}),
    configFields: GITHUB_CONFIG_FIELDS,
    isEnabled(config) {
      return config?.enabled === true
    },
    getStatus(config, hostCtx) {
      const creds = resolveGitHubCredentials(config, hostCtx)
      const redirectUri = typeof config?.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const secretEnv = typeof config?.clientSecretEnv === 'string' && config.clientSecretEnv.trim()
        ? config.clientSecretEnv.trim()
        : DEFAULT_GITHUB_SECRET_ENV
      const enterpriseInvalid = typeof config?.enterpriseOrigin === 'string'
        && config.enterpriseOrigin.trim().length > 0
        && parseSafeOrigin(config.enterpriseOrigin) === undefined
      return {
        configured: creds !== undefined,
        callbackUrl: redirectUri,
        summary: enterpriseInvalid
          ? 'GitHub Enterprise 根地址格式无效（需为 https:// 根地址）。'
          : creds
          ? `已配置 GitHub OAuth 应用 ${creds.clientId}（密钥来自 ${secretEnv}，仅在服务端读取）`
          : `请填写 GitHub Client ID 并在服务端设置 ${secretEnv} 环境变量。`,
        summaryEn: enterpriseInvalid
          ? 'Invalid GitHub Enterprise origin (must be a valid https:// origin).'
          : creds
          ? `Configured GitHub OAuth app ${creds.clientId} (secret from ${secretEnv}, server-side only)`
          : `Configure GitHub Client ID and set ${secretEnv} on the server.`,
        configFields: GITHUB_CONFIG_FIELDS,
      }
    },
    createAuthorizationRequest({ config, hostCtx }) {
      if (!config || config.enabled !== true) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const creds = resolveGitHubCredentials(config, hostCtx)
      if (!creds) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const state = randomBytes(24).toString('base64url')
      const codeVerifier = randomBytes(32).toString('base64url')
      const codeChallenge = computePkceChallenge(codeVerifier)
      const redirectUri = typeof config.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const scopes = creds.allowedOrgs.length > 0 ? 'read:user user:email read:org' : 'read:user user:email'
      const authorizeUrl = new URL(`${creds.webOrigin}/login/oauth/authorize`)
      authorizeUrl.searchParams.set('client_id', creds.clientId)
      authorizeUrl.searchParams.set('redirect_uri', redirectUri)
      authorizeUrl.searchParams.set('scope', scopes)
      authorizeUrl.searchParams.set('state', state)
      authorizeUrl.searchParams.set('code_challenge', codeChallenge)
      authorizeUrl.searchParams.set('code_challenge_method', 'S256')
      const instanceId = hostCtx.instanceId?.trim() || 'github'
      const { stateBase, pkceBase } = cookieBasesForInstance(instanceId)
      const stateCookieName = scopedCookieName(stateBase, hostCtx.cookieSuffix)
      const pkceCookieName = scopedCookieName(pkceBase, hostCtx.cookieSuffix)
      const stateCookie = buildProviderCookie(stateCookieName, state, hostCtx.secure, 600, instanceId)
      const pkceCookie = buildProviderCookie(pkceCookieName, codeVerifier, hostCtx.secure, 600, instanceId)
      return {
        redirectUrl: authorizeUrl.toString(),
        stateCookie,
        cookies: [pkceCookie],
      }
    },
    async handleCallback({ request, url, config, hostCtx }) {
      const instanceId = hostCtx.instanceId?.trim() || 'github'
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
      const creds = resolveGitHubCredentials(config, hostCtx)
      if (!creds) {
        return { ok: false, errorCode: 'provider_not_configured', clearCookies }
      }
      const redirectUri = typeof config.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const doFetch = hostCtx.fetchImpl ?? fetch
      try {
        const tokenRes = await doFetch(`${creds.webOrigin}/login/oauth/access_token`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
            code,
            redirect_uri: redirectUri,
            code_verifier: codeVerifier,
          }),
        })
        if (!tokenRes.ok) return { ok: false, errorCode: 'oauth_failed', clearCookies }
        const tokenJson = asRecord(await tokenRes.json())
        const accessToken = typeof tokenJson?.access_token === 'string' ? tokenJson.access_token.trim() : ''
        if (!accessToken) return { ok: false, errorCode: 'oauth_failed', clearCookies }
        const fetched = await fetchGitHubIdentity({
          accessToken,
          apiBase: creds.apiBase,
          instanceId,
          ...(creds.enterpriseOrigin ? { enterpriseOrigin: creds.enterpriseOrigin } : {}),
          allowedOrgs: creds.allowedOrgs,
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
      const endpoints = resolveGitHubEndpoints(config, hostCtx)
      if (!endpoints) return undefined
      try {
        const fetched = await fetchGitHubIdentity({
          accessToken,
          apiBase: endpoints.apiBase,
          ...(endpoints.enterpriseOrigin ? { enterpriseOrigin: endpoints.enterpriseOrigin } : {}),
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
export const cordisxAuthProvider = createGitHubAuthProvider()

export default cordisxAuthProvider
