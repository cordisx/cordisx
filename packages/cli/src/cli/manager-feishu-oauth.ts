import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { HomeConfigFeishuAuth } from '../config/home-config-web-auth.js'

export interface ResolvedFeishuOAuthCredentials {
  readonly appId: string
  readonly appSecret: string
  readonly source: 'explicit' | 'channel-feishu'
}

export interface FeishuOAuthUserProfile {
  readonly openId: string
  readonly unionId?: string
  readonly tenantKey?: string
  readonly displayName: string
  readonly avatarUrl?: string
}

export type FeishuFetch = (input: string, init?: RequestInit) => Promise<Response>

const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Inspect existing configured Feishu Channel app credentials under `<CORDISX_HOME>`
 * without ever exposing `appSecret` to browser responses.
 */
export async function readChannelFeishuAppCredentials(
  homeDir: string | undefined,
  profileId = 'default',
): Promise<{ readonly appId: string; readonly appSecret: string } | undefined> {
  if (!homeDir) return undefined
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
          if (appId && appSecret && item.enabled !== false) {
            return { appId, appSecret }
          }
        }
      }
      // Also support flat map `{ feishu: { appId, appSecret } }` or `{ appId, appSecret }`
      const feishu = asRecord(parsed.feishu) ?? parsed
      if (
        typeof feishu.appId === 'string' && typeof feishu.appSecret === 'string' && feishu.appId && feishu.appSecret
      ) {
        return { appId: feishu.appId, appSecret: feishu.appSecret }
      }
    } catch {
      // Ignore missing or unreadable candidate files.
    }
  }
  return undefined
}

export async function resolveFeishuOAuthCredentials(input: {
  readonly config?: HomeConfigFeishuAuth
  readonly homeDir?: string
  readonly profileId?: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<ResolvedFeishuOAuthCredentials | undefined> {
  const cfg = input.config
  if (!cfg?.enabled) return undefined
  const env = input.env ?? process.env
  if (cfg.useChannelFeishuApp) {
    const channelCreds = await readChannelFeishuAppCredentials(input.homeDir, input.profileId)
    if (channelCreds) {
      return { ...channelCreds, source: 'channel-feishu' }
    }
  }
  if (cfg.appId && cfg.appSecretEnv) {
    const secret = env[cfg.appSecretEnv]?.trim()
    if (secret) {
      return { appId: cfg.appId, appSecret: secret, source: 'explicit' }
    }
  }
  if (cfg.useChannelFeishuApp !== false && !cfg.appId) {
    const channelCreds = await readChannelFeishuAppCredentials(input.homeDir, input.profileId)
    if (channelCreds) {
      return { ...channelCreds, source: 'channel-feishu' }
    }
  }
  return undefined
}

export function buildFeishuAuthorizeUrl(input: {
  readonly appId: string
  readonly redirectUri: string
  readonly state: string
  readonly apiBaseUrl?: string
}): string {
  const base = (input.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/u, '')
  const url = new URL(`${base}/open-apis/authen/v1/authorize`)
  url.searchParams.set('app_id', input.appId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('state', input.state)
  return url.toString()
}

export async function exchangeFeishuOAuthCode(input: {
  readonly appId: string
  readonly appSecret: string
  readonly code: string
  readonly fetchImpl?: FeishuFetch
  readonly apiBaseUrl?: string
}): Promise<FeishuOAuthUserProfile> {
  const doFetch = input.fetchImpl ?? fetch
  const base = (input.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/u, '')

  // 1. Obtain app_access_token
  const tokenRes = await doFetch(`${base}/open-apis/auth/v3/app_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: input.appId, app_secret: input.appSecret }),
  })
  if (!tokenRes.ok) throw new Error('FEISHU_APP_TOKEN_HTTP_ERROR')
  const tokenJson = asRecord(await tokenRes.json())
  const appAccessToken = typeof tokenJson?.app_access_token === 'string' ? tokenJson.app_access_token : ''
  if (tokenJson?.code !== 0 || !appAccessToken) {
    throw new Error('FEISHU_APP_TOKEN_INVALID')
  }

  // 2. Exchange authorization code for user access token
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
  if (oidcJson?.code !== 0 || !userAccessToken) {
    throw new Error('FEISHU_OIDC_TOKEN_INVALID')
  }

  // 3. Fetch verified user profile
  const userRes = await doFetch(`${base}/open-apis/authen/v1/user_info`, {
    method: 'GET',
    headers: { authorization: `Bearer ${userAccessToken}` },
  })
  if (!userRes.ok) throw new Error('FEISHU_USER_INFO_HTTP_ERROR')
  const userJson = asRecord(await userRes.json())
  const userData = asRecord(userJson?.data)
  const openId = typeof userData?.open_id === 'string' ? userData.open_id : ''
  if (userJson?.code !== 0 || !openId) {
    throw new Error('FEISHU_USER_INFO_INVALID')
  }

  const displayName = (typeof userData?.name === 'string' && userData.name.trim())
    || (typeof userData?.en_name === 'string' && userData.en_name.trim())
    || openId
  const avatarUrl = typeof userData?.avatar_url === 'string' && userData.avatar_url.startsWith('http')
    ? userData.avatar_url
    : typeof userData?.avatar_thumb === 'string' && userData.avatar_thumb.startsWith('http')
    ? userData.avatar_thumb
    : undefined

  return {
    openId,
    ...(typeof userData?.union_id === 'string' && userData.union_id ? { unionId: userData.union_id } : {}),
    ...(typeof userData?.tenant_key === 'string' && userData.tenant_key ? { tenantKey: userData.tenant_key } : {}),
    displayName,
    ...(avatarUrl ? { avatarUrl } : {}),
  }
}
