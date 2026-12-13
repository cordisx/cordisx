import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import { loadHomeConfig } from '../../config/home-config.js'
import type { HomeConfigAuthProviderConfig } from '../../config/home-config-web-auth.js'
import type {
  AuthProviderConfigFieldDescriptor,
  ManagerAuthProviderContext,
  ManagerAuthProviderV1,
  VerifiedExternalIdentity,
} from '../manager-auth-providers.js'

const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn'
const FEISHU_STATE_COOKIE_NAME = 'cordisx_auth_state_feishu'

const FEISHU_CONFIG_FIELDS: readonly AuthProviderConfigFieldDescriptor[] = [
  {
    key: 'useChannelFeishuApp',
    label: '复用已配置的飞书渠道应用',
    labelEn: 'Reuse configured Feishu channel app',
    type: 'boolean',
    description: '自动读取当前 Profile 渠道配置中的飞书 App ID 与密钥环境变量（密钥仅在服务端读取）。',
    descriptionEn: 'Automatically read App ID and secret env from configured Feishu channel connections.',
  },
  {
    key: 'appId',
    label: '自定义 App ID',
    labelEn: 'Custom App ID',
    type: 'string',
    placeholder: 'cli_xxxxxxxx',
  },
  {
    key: 'appSecretEnv',
    label: 'App Secret 环境变量名',
    labelEn: 'App Secret env var',
    type: 'string',
    placeholder: 'FEISHU_OAUTH_APP_SECRET',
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

function buildStateCookie(state: string, secure: boolean, maxAgeSeconds = 600): string {
  const parts = [
    `${FEISHU_STATE_COOKIE_NAME}=${state}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/auth/providers/feishu',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function resolveHostSecretRef(
  secretRef: string,
  env: NodeJS.ProcessEnv,
  configuredEnvVars?: readonly { readonly name: string; readonly value?: string }[],
): string | undefined {
  if (!secretRef.startsWith('host-secret:env/')) return undefined
  const varName = secretRef.slice('host-secret:env/'.length).trim()
  if (!varName) return undefined
  for (const name of [varName, `CORDISX_${varName}`]) {
    const fromEnv = env[name]?.trim()
    if (fromEnv) return fromEnv
    const fromConfig = configuredEnvVars?.find(item => item.name === name)?.value?.trim()
    if (fromConfig) return fromConfig
  }
  return undefined
}

/**
 * Inspect existing configured Feishu Channel app credentials under `<CORDISX_HOME>`
 * without ever exposing `appSecret` to browser responses.
 */
export async function readChannelFeishuAppCredentials(
  homeDir: string | undefined,
  profileId = 'default',
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly appId: string; readonly appSecret: string } | undefined> {
  if (!homeDir) return undefined

  try {
    const config = await loadHomeConfig({ env: { ...env, CORDISX_HOME: homeDir } })
    const channelPlugin = config.plugins.find(plugin => plugin.id === 'channel')
    const runtimeService = asRecord(asRecord(channelPlugin?.services)?.runtime)
    const profiles = asRecord(runtimeService?.profiles)
    const profileEntry = asRecord(profiles?.[profileId]) ?? asRecord(profiles?.default)
    const runtimeCfg = asRecord(profileEntry?.config)
    const connections = Array.isArray(runtimeCfg?.connections) ? runtimeCfg.connections : []
    for (const rawConn of connections) {
      const conn = asRecord(rawConn)
      if (!conn || conn.enabled === false) continue
      const ref = asRecord(conn.ref)
      const adapterId = ref?.adapterId ?? conn.adapterId
      if (adapterId !== 'feishu' && adapterId !== 'lark') continue
      const appId = typeof ref?.accountId === 'string'
        ? ref.accountId.trim()
        : typeof conn.accountId === 'string'
        ? conn.accountId.trim()
        : ''
      if (!appId) continue
      const secretRef = typeof conn.secretRef === 'string' ? conn.secretRef.trim() : ''
      const appSecret = secretRef
        ? resolveHostSecretRef(
          secretRef,
          env,
          config.environmentVariables as readonly { name: string; value?: string }[],
        )
        : undefined
      if (appSecret) return { appId, appSecret }
    }
  } catch {
    // Fall through to credential file candidates.
  }

  const candidates = [
    path.join(homeDir, 'state', 'profiles', profileId, 'channel-credentials.json'),
    path.join(homeDir, 'state', 'profiles', profileId, 'plugins', 'channel', 'credentials.json'),
    path.join(homeDir, 'state', 'channel-credentials.json'),
  ]
  for (const filePath of candidates) {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = asRecord(JSON.parse(raw))
      if (!parsed) continue
      const accounts = Array.isArray(parsed.accounts)
        ? parsed.accounts
        : Array.isArray(parsed.entries)
        ? parsed.entries
        : undefined
      if (accounts) {
        for (const entry of accounts) {
          const item = asRecord(entry)
          if (!item) continue
          const adapterId = item.adapterId ?? item.platform
          if (adapterId !== 'feishu' && adapterId !== 'lark') continue
          const appId = typeof item.accountId === 'string'
            ? item.accountId
            : typeof item.appId === 'string'
            ? item.appId
            : undefined
          const appSecret = typeof item.secret === 'string'
            ? item.secret
            : typeof item.appSecret === 'string'
            ? item.appSecret
            : undefined
          if (appId && appSecret && item.enabled !== false) return { appId, appSecret }
        }
      }
      const feishu = asRecord(parsed.feishu) ?? parsed
      if (
        typeof feishu.appId === 'string' && typeof feishu.appSecret === 'string' && feishu.appId && feishu.appSecret
      ) {
        return { appId: feishu.appId, appSecret: feishu.appSecret }
      }
    } catch {
      // Ignore missing candidate files.
    }
  }
  return undefined
}

async function resolveFeishuCredentials(
  config: HomeConfigAuthProviderConfig | undefined,
  context: ManagerAuthProviderContext,
): Promise<
  { readonly appId: string; readonly appSecret: string; readonly source: 'explicit' | 'channel' } | undefined
> {
  if (!config || config.enabled !== true) return undefined
  const useChannel = config.useChannelFeishuApp !== false
  const explicitAppId = typeof config.appId === 'string' ? config.appId.trim() : ''
  const explicitSecretEnv = typeof config.appSecretEnv === 'string' ? config.appSecretEnv.trim() : ''
  if (useChannel) {
    const channelCreds = await readChannelFeishuAppCredentials(context.homeDir, context.profileId, context.env)
    if (channelCreds) return { ...channelCreds, source: 'channel' }
  }
  if (explicitAppId && explicitSecretEnv) {
    const secret = context.env[explicitSecretEnv]?.trim()
    if (secret) return { appId: explicitAppId, appSecret: secret, source: 'explicit' }
  }
  return undefined
}

async function exchangeFeishuCode(input: {
  readonly appId: string
  readonly appSecret: string
  readonly code: string
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
  readonly apiBaseUrl?: string
}): Promise<VerifiedExternalIdentity> {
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

  const userRes = await doFetch(`${base}/open-apis/authen/v1/user_info`, {
    method: 'GET',
    headers: { authorization: `Bearer ${userAccessToken}` },
  })
  if (!userRes.ok) throw new Error('FEISHU_USER_INFO_HTTP_ERROR')
  const userJson = asRecord(await userRes.json())
  const userData = asRecord(userJson?.data)
  const openId = typeof userData?.open_id === 'string' ? userData.open_id : ''
  if (userJson?.code !== 0 || !openId) throw new Error('FEISHU_USER_INFO_INVALID')

  const displayName = (typeof userData?.name === 'string' && userData.name.trim())
    || (typeof userData?.en_name === 'string' && userData.en_name.trim())
    || openId
  const avatarUrl = [userData?.avatar_url, userData?.avatar_thumb, userData?.avatar_middle, userData?.avatar_big]
    .find((v): v is string => typeof v === 'string' && v.startsWith('http'))
  const meta: Record<string, string> = { appId: input.appId }
  if (typeof userData?.union_id === 'string' && userData.union_id) meta.unionId = userData.union_id
  if (typeof userData?.tenant_key === 'string' && userData.tenant_key) meta.tenantKey = userData.tenant_key

  return {
    providerId: 'feishu',
    subject: openId,
    displayName,
    ...(avatarUrl ? { avatarUrl } : {}),
    meta,
  }
}

function loadFeishuProviderIcon(): string | undefined {
  try {
    const svg = readFileSync(new URL('../../../assets/apps/feishu.svg', import.meta.url), 'utf8')
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
  } catch {
    return undefined
  }
}

const FEISHU_PROVIDER_ICON = loadFeishuProviderIcon()

/** Built-in pluggable Feishu OAuth2 AuthProvider implementation. */
export function createFeishuAuthProvider(): ManagerAuthProviderV1 {
  return {
    id: 'feishu',
    label: '飞书',
    labelEn: 'Feishu',
    kind: 'oauth2',
    ...(FEISHU_PROVIDER_ICON ? { icon: FEISHU_PROVIDER_ICON } : {}),
    isEnabled(config) {
      return config?.enabled === true
    },
    async describeConfig(config, context) {
      const channelCreds = await readChannelFeishuAppCredentials(context.homeDir, context.profileId, context.env)
      const explicitAppId = typeof config?.appId === 'string' ? config.appId.trim() : ''
      const explicitSecretEnv = typeof config?.appSecretEnv === 'string' ? config.appSecretEnv.trim() : ''
      const explicitReady = Boolean(explicitAppId && explicitSecretEnv && context.env[explicitSecretEnv]?.trim())
      const configured = (config?.useChannelFeishuApp !== false && channelCreds !== undefined) || explicitReady
      const redirectUri = typeof config?.redirectUri === 'string' && config.redirectUri.trim()
        ? config.redirectUri.trim()
        : `${context.publicOrigin}/api/auth/providers/feishu/callback`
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
        fields: FEISHU_CONFIG_FIELDS,
      }
    },
    async buildAuthorizeRedirect(_request: IncomingMessage, context) {
      const creds = await resolveFeishuCredentials(context.providerConfig, context)
      if (!creds) throw new Error('AUTH_PROVIDER_NOT_CONFIGURED')
      const state = randomBytes(24).toString('base64url')
      const redirectUri = typeof context.providerConfig?.redirectUri === 'string'
          && context.providerConfig.redirectUri.trim()
        ? context.providerConfig.redirectUri.trim()
        : `${context.publicOrigin}/api/auth/providers/feishu/callback`
      const base = (context.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/u, '')
      const authorizeUrl = new URL(`${base}/open-apis/authen/v1/authorize`)
      authorizeUrl.searchParams.set('app_id', creds.appId)
      authorizeUrl.searchParams.set('redirect_uri', redirectUri)
      authorizeUrl.searchParams.set('state', state)
      return {
        redirectUrl: authorizeUrl.toString(),
        stateCookie: buildStateCookie(state, context.secure, 600),
      }
    },
    async handleCallback(request, url, context) {
      const clearCookie = buildStateCookie('', context.secure, 0)
      const cookies = parseCookies(request.headers.cookie)
      const expectedState = cookies.get(FEISHU_STATE_COOKIE_NAME) ?? ''
      const actualState = url.searchParams.get('state') ?? ''
      const code = url.searchParams.get('code') ?? ''
      if (!expectedState || !actualState || !safeStringEqual(expectedState, actualState) || !code) {
        return { ok: false, errorCode: 'invalid_state', clearCookies: [clearCookie] }
      }
      const creds = await resolveFeishuCredentials(context.providerConfig, context)
      if (!creds) {
        return { ok: false, errorCode: 'provider_not_configured', clearCookies: [clearCookie] }
      }
      try {
        const identity = await exchangeFeishuCode({
          appId: creds.appId,
          appSecret: creds.appSecret,
          code,
          ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
          ...(context.apiBaseUrl ? { apiBaseUrl: context.apiBaseUrl } : {}),
        })
        return { ok: true, identity, clearCookies: [clearCookie] }
      } catch {
        return { ok: false, errorCode: 'oauth_failed', clearCookies: [clearCookie] }
      }
    },
  }
}
