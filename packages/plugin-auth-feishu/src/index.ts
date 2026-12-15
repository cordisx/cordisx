import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'

export const CORDISX_AUTH_PROVIDER_CONTRACT_V1 = 'cordisx.auth-provider/v1' as const

export interface FeishuAuthConfigFieldVisibility {
  readonly field: string
  readonly equals?: string | number | boolean
  readonly notEquals?: string | number | boolean
  readonly in?: readonly (string | number | boolean)[]
  readonly truthy?: boolean
}

export interface FeishuAuthConfigFieldDescriptor {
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
  readonly visibleWhen?: FeishuAuthConfigFieldVisibility
}

export interface FeishuChannelAppCredentials {
  readonly adapterId: string
  readonly appId: string
  readonly appSecret: string
}

export interface FeishuAuthHostContext {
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
  readonly resolveChannelAppCredentials?: (
    adapterIds: readonly string[],
  ) => Promise<FeishuChannelAppCredentials | undefined>
  readonly resolveSecretEnv?: (envName: string) => string | undefined
}

export interface FeishuVerifiedExternalIdentity {
  readonly providerId: string
  readonly subject: string
  readonly displayName: string
  readonly avatarUrl?: string
  readonly meta?: Readonly<Record<string, string>>
}

export interface FeishuAuthProviderStatus {
  readonly configured: boolean
  readonly callbackUrl?: string
  readonly summary?: string
  readonly summaryEn?: string
  readonly configFields?: readonly FeishuAuthConfigFieldDescriptor[]
}

export type FeishuAuthProviderConfig = Readonly<Record<string, unknown>>

export interface FeishuAuthProviderPlugin {
  readonly contract: typeof CORDISX_AUTH_PROVIDER_CONTRACT_V1
  readonly id: 'feishu'
  readonly displayName: string
  readonly displayNameEn: string
  readonly defaultDisplayName: string
  readonly defaultDisplayNameEn: string
  readonly description: string
  readonly descriptionEn: string
  readonly protocol: 'oauth2'
  readonly icon?: string
  readonly badgeColor: string
  readonly configFields: readonly FeishuAuthConfigFieldDescriptor[]
  isEnabled(config: FeishuAuthProviderConfig | undefined): boolean
  getStatus(
    config: FeishuAuthProviderConfig | undefined,
    hostCtx: FeishuAuthHostContext,
  ): Promise<FeishuAuthProviderStatus>
  createAuthorizationRequest(input: {
    readonly request: IncomingMessage
    readonly config: FeishuAuthProviderConfig | undefined
    readonly hostCtx: FeishuAuthHostContext
  }): Promise<{ readonly redirectUrl: string; readonly stateCookie?: string }>
  handleCallback(input: {
    readonly request: IncomingMessage
    readonly url: URL
    readonly config: FeishuAuthProviderConfig | undefined
    readonly hostCtx: FeishuAuthHostContext
  }): Promise<
    | {
      readonly ok: true
      readonly identity: FeishuVerifiedExternalIdentity
      readonly clearCookies?: readonly string[]
    }
    | { readonly ok: false; readonly errorCode: string; readonly clearCookies?: readonly string[] }
  >
  refreshProfile(input: {
    readonly subject: string
    readonly config: FeishuAuthProviderConfig | undefined
    readonly hostCtx: FeishuAuthHostContext
    readonly currentMeta?: Readonly<Record<string, string>>
  }): Promise<FeishuVerifiedExternalIdentity | undefined>
}

const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn'
const FEISHU_STATE_COOKIE_NAME = 'cordisx_auth_state_feishu'
const FEISHU_CHANNEL_ADAPTER_IDS = ['feishu', 'lark'] as const

export const FEISHU_CONFIG_FIELDS: readonly FeishuAuthConfigFieldDescriptor[] = [
  {
    key: 'useChannelFeishuApp',
    label: '复用已配置的飞书渠道应用',
    labelEn: 'Reuse configured Feishu channel app',
    type: 'boolean',
    defaultValue: true,
    description: '自动读取当前 Profile 渠道配置中的飞书 App ID 与密钥环境变量（密钥仅在服务端读取）。',
    descriptionEn: 'Automatically read App ID and secret env from configured Feishu channel connections.',
  },
  {
    key: 'appId',
    label: '自定义 App ID',
    labelEn: 'Custom App ID',
    type: 'string',
    placeholder: 'cli_xxxxxxxx',
    visibleWhen: { field: 'useChannelFeishuApp', equals: false },
  },
  {
    key: 'appSecretEnv',
    label: 'App Secret 环境变量名',
    labelEn: 'App Secret env var',
    type: 'string',
    placeholder: 'FEISHU_OAUTH_APP_SECRET',
    visibleWhen: { field: 'useChannelFeishuApp', equals: false },
  },
]

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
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

const COOKIE_SUFFIX_PATTERN = /^[a-z0-9_-]{1,24}$/u

function scopedCookieName(baseName: string, cookieSuffix?: string): string {
  const clean = cookieSuffix?.trim().toLowerCase() ?? ''
  if (!clean || !COOKIE_SUFFIX_PATTERN.test(clean)) return baseName
  return `${baseName}_${clean}`
}

function sanitizeCookieSegment(value: string): string {
  const clean = value.trim().toLowerCase().replace(/[^a-z0-9_-]/gu, '_')
  return clean || 'feishu'
}

function stateCookieBaseForInstance(instanceId: string): string {
  return instanceId === 'feishu' ? FEISHU_STATE_COOKIE_NAME : `cordisx_auth_state_${sanitizeCookieSegment(instanceId)}`
}

function buildStateCookie(
  state: string,
  secure: boolean,
  maxAgeSeconds = 600,
  cookieName = FEISHU_STATE_COOKIE_NAME,
  instanceId = 'feishu',
): string {
  const parts = [
    `${cookieName}=${state}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=/api/auth/providers/${encodeURIComponent(instanceId)}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function resolveSecretValue(envName: string, hostCtx: FeishuAuthHostContext): string | undefined {
  const fromHost = hostCtx.resolveSecretEnv?.(envName)?.trim()
  if (fromHost) return fromHost
  return hostCtx.env[envName]?.trim() || undefined
}

async function resolveFeishuCredentials(
  config: FeishuAuthProviderConfig | undefined,
  hostCtx: FeishuAuthHostContext,
): Promise<
  { readonly appId: string; readonly appSecret: string; readonly source: 'explicit' | 'channel' } | undefined
> {
  if (!config || config.enabled !== true) return undefined
  const useChannel = config.useChannelFeishuApp !== false
  const explicitAppId = typeof config.appId === 'string' ? config.appId.trim() : ''
  const explicitSecretEnv = typeof config.appSecretEnv === 'string' ? config.appSecretEnv.trim() : ''
  if (useChannel) {
    const channelCreds = await hostCtx.resolveChannelAppCredentials?.(FEISHU_CHANNEL_ADAPTER_IDS)
    if (channelCreds) {
      return { appId: channelCreds.appId, appSecret: channelCreds.appSecret, source: 'channel' }
    }
  }
  if (explicitAppId && explicitSecretEnv) {
    const secret = resolveSecretValue(explicitSecretEnv, hostCtx)
    if (secret) return { appId: explicitAppId, appSecret: secret, source: 'explicit' }
  }
  return undefined
}

function normalizeFeishuUserInfo(
  userData: Record<string, unknown>,
  appId?: string,
  instanceId = 'feishu',
): FeishuVerifiedExternalIdentity | undefined {
  const openId = typeof userData.open_id === 'string' ? userData.open_id.trim() : ''
  if (!openId) return undefined
  const displayName = (typeof userData.name === 'string' && userData.name.trim())
    || (typeof userData.en_name === 'string' && userData.en_name.trim())
    || openId
  const avatarUrl = [userData.avatar_url, userData.avatar_thumb, userData.avatar_middle, userData.avatar_big]
    .find((v): v is string => typeof v === 'string' && v.startsWith('http'))
  const meta: Record<string, string> = {}
  if (appId) meta.appId = appId
  if (instanceId !== 'feishu') meta.providerType = 'feishu'
  if (typeof userData.union_id === 'string' && userData.union_id) meta.unionId = userData.union_id
  if (typeof userData.tenant_key === 'string' && userData.tenant_key) meta.tenantKey = userData.tenant_key
  return {
    providerId: instanceId,
    subject: openId,
    displayName,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  }
}

async function fetchFeishuUserInfo(input: {
  readonly userAccessToken: string
  readonly appId?: string
  readonly instanceId?: string
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
}): Promise<FeishuVerifiedExternalIdentity> {
  const doFetch = input.fetchImpl ?? fetch
  const base = (input.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/u, '')
  const userRes = await doFetch(`${base}/open-apis/authen/v1/user_info`, {
    method: 'GET',
    headers: { authorization: `Bearer ${input.userAccessToken}` },
  })
  if (!userRes.ok) throw new Error('FEISHU_USER_INFO_HTTP_ERROR')
  const userJson = asRecord(await userRes.json())
  const userData = asRecord(userJson?.data)
  if (userJson?.code !== 0 || !userData) throw new Error('FEISHU_USER_INFO_INVALID')
  const identity = normalizeFeishuUserInfo(userData, input.appId, input.instanceId)
  if (!identity) throw new Error('FEISHU_USER_INFO_INVALID')
  return identity
}

async function exchangeFeishuCode(input: {
  readonly appId: string
  readonly appSecret: string
  readonly code: string
  readonly instanceId?: string
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
}): Promise<FeishuVerifiedExternalIdentity> {
  const doFetch = input.fetchImpl ?? fetch
  const base = (input.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/u, '')

  const tokenRes = await doFetch(`${base}/open-apis/auth/v3/app_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: input.appId, app_secret: input.appSecret }),
  })
  if (!tokenRes.ok) throw new Error('FEISHU_APP_TOKEN_HTTP_ERROR')
  const tokenJson = asRecord(await tokenRes.json())
  const appAccessToken = typeof tokenJson?.app_access_token === 'string' ? tokenJson.app_access_token : ''
  if (tokenJson?.code !== 0 || !appAccessToken) throw new Error('FEISHU_APP_TOKEN_INVALID')

  const oidcRes = await doFetch(`${base}/open-apis/authen/v1/oidc/access_token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      authorization: `Bearer ${appAccessToken}`,
    },
    body: JSON.stringify({ grant_type: 'authorization_code', code: input.code }),
  })
  if (!oidcRes.ok) throw new Error('FEISHU_OIDC_TOKEN_HTTP_ERROR')
  const oidcJson = asRecord(await oidcRes.json())
  const oidcData = asRecord(oidcJson?.data)
  const userAccessToken = typeof oidcData?.access_token === 'string' ? oidcData.access_token : ''
  if (oidcJson?.code !== 0 || !userAccessToken) throw new Error('FEISHU_OIDC_TOKEN_INVALID')

  return await fetchFeishuUserInfo({
    userAccessToken,
    appId: input.appId,
    ...(input.instanceId ? { instanceId: input.instanceId } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    ...(input.apiBaseUrl ? { apiBaseUrl: input.apiBaseUrl } : {}),
  })
}

function loadFeishuProviderIcon(): string | undefined {
  try {
    const svg = readFileSync(new URL('../assets/feishu.svg', import.meta.url), 'utf8')
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
  } catch {
    return undefined
  }
}

const FEISHU_PROVIDER_ICON = loadFeishuProviderIcon()

/** Create a standalone Feishu OAuth2 Auth Provider Plugin implementing `cordisx.auth-provider/v1`. */
export function createFeishuAuthProvider(): FeishuAuthProviderPlugin {
  return {
    contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
    id: 'feishu',
    displayName: '飞书',
    displayNameEn: 'Feishu',
    defaultDisplayName: '飞书',
    defaultDisplayNameEn: 'Feishu',
    description: '支持复用渠道飞书应用或配置多个独立飞书 / Lark 租户 OAuth2 登录。',
    descriptionEn: 'Feishu / Lark OAuth2 sign-in with optional channel app reuse or multiple enterprise tenants.',
    protocol: 'oauth2',
    badgeColor: '#3370ff',
    ...(FEISHU_PROVIDER_ICON ? { icon: FEISHU_PROVIDER_ICON } : {}),
    configFields: FEISHU_CONFIG_FIELDS,
    isEnabled(config) {
      return config?.enabled === true
    },
    async getStatus(config, hostCtx) {
      const channelCreds = await hostCtx.resolveChannelAppCredentials?.(FEISHU_CHANNEL_ADAPTER_IDS)
      const explicitAppId = typeof config?.appId === 'string' ? config.appId.trim() : ''
      const explicitSecretEnv = typeof config?.appSecretEnv === 'string' ? config.appSecretEnv.trim() : ''
      const explicitReady = Boolean(
        explicitAppId && explicitSecretEnv && resolveSecretValue(explicitSecretEnv, hostCtx),
      )
      const configured = (config?.useChannelFeishuApp !== false && channelCreds !== undefined) || explicitReady
      const redirectUri = typeof config?.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const detectedApp = channelCreds?.appId ?? (explicitReady ? explicitAppId : undefined)
      return {
        configured,
        callbackUrl: redirectUri,
        summary: detectedApp
          ? `已检测到飞书应用 ${detectedApp}（密钥仅在服务端读取）`
          : '未检测到可用飞书应用，请复用渠道应用或配置 App ID 与密钥环境变量。',
        summaryEn: detectedApp
          ? `Detected Feishu app ${detectedApp} (secret stays server-side)`
          : 'No Feishu app credentials detected yet.',
        configFields: FEISHU_CONFIG_FIELDS,
      }
    },
    async createAuthorizationRequest({ config, hostCtx }) {
      const creds = await resolveFeishuCredentials(config, hostCtx)
      if (!creds) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const state = randomBytes(24).toString('base64url')
      const redirectUri = typeof config?.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : hostCtx.callbackUrl
      const base = (hostCtx.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/u, '')
      const authorizeUrl = new URL(`${base}/open-apis/authen/v1/authorize`)
      authorizeUrl.searchParams.set('app_id', creds.appId)
      authorizeUrl.searchParams.set('redirect_uri', redirectUri)
      authorizeUrl.searchParams.set('state', state)
      const instanceId = hostCtx.instanceId?.trim() || 'feishu'
      const stateCookieBase = stateCookieBaseForInstance(instanceId)
      const stateCookieName = scopedCookieName(stateCookieBase, hostCtx.cookieSuffix)
      return {
        redirectUrl: authorizeUrl.toString(),
        stateCookie: buildStateCookie(state, hostCtx.secure, 600, stateCookieName, instanceId),
      }
    },
    async handleCallback({ request, url, config, hostCtx }) {
      const instanceId = hostCtx.instanceId?.trim() || 'feishu'
      const stateCookieBase = stateCookieBaseForInstance(instanceId)
      const stateCookieName = scopedCookieName(stateCookieBase, hostCtx.cookieSuffix)
      const clearCookies = stateCookieName !== stateCookieBase
        ? [
          buildStateCookie('', hostCtx.secure, 0, stateCookieName, instanceId),
          buildStateCookie('', hostCtx.secure, 0, stateCookieBase, instanceId),
        ]
        : [buildStateCookie('', hostCtx.secure, 0, stateCookieName, instanceId)]
      const cookies = parseCookies(request.headers.cookie)
      const scopedState = cookies.get(stateCookieName) ?? ''
      const legacyState = stateCookieName !== stateCookieBase
        ? (cookies.get(stateCookieBase) ?? '')
        : ''
      const expectedState = scopedState || legacyState
      const actualState = url.searchParams.get('state') ?? ''
      const code = url.searchParams.get('code') ?? ''
      if (!expectedState || !actualState || !safeStringEqual(expectedState, actualState) || !code) {
        return { ok: false, errorCode: 'invalid_state', clearCookies }
      }
      const creds = await resolveFeishuCredentials(config, hostCtx)
      if (!creds) {
        return { ok: false, errorCode: 'provider_not_configured', clearCookies }
      }
      try {
        const identity = await exchangeFeishuCode({
          appId: creds.appId,
          appSecret: creds.appSecret,
          code,
          instanceId,
          ...(hostCtx.fetchImpl ? { fetchImpl: hostCtx.fetchImpl } : {}),
          ...(hostCtx.apiBaseUrl ? { apiBaseUrl: hostCtx.apiBaseUrl } : {}),
        })
        return { ok: true, identity, clearCookies }
      } catch {
        return { ok: false, errorCode: 'oauth_failed', clearCookies }
      }
    },
    async refreshProfile({ subject, hostCtx, currentMeta }) {
      const userAccessToken = currentMeta?.userAccessToken?.trim()
      if (!userAccessToken) return undefined
      const instanceId = hostCtx.instanceId?.trim() || 'feishu'
      try {
        const refreshed = await fetchFeishuUserInfo({
          userAccessToken,
          instanceId,
          ...(currentMeta?.appId ? { appId: currentMeta.appId } : {}),
          ...(hostCtx.fetchImpl ? { fetchImpl: hostCtx.fetchImpl } : {}),
          ...(hostCtx.apiBaseUrl ? { apiBaseUrl: hostCtx.apiBaseUrl } : {}),
        })
        return refreshed.subject === subject ? refreshed : undefined
      } catch {
        return undefined
      }
    },
  }
}

/** Standard CordisX auth provider plugin export discovered via `cordisx.plugin.json`. */
export const cordisxAuthProvider = createFeishuAuthProvider()

export default cordisxAuthProvider
