import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  CORDISX_AUTH_PROVIDER_CONTRACT_V1,
  cordisxAuthProvider,
  createFeishuAuthProvider,
  FEISHU_CONFIG_FIELDS,
  type FeishuAuthHostContext,
} from '../src/index.js'

function createFakeRequest(cookie?: string): IncomingMessage {
  return {
    headers: cookie ? { cookie } : {},
  } as IncomingMessage
}

function createHostContext(overrides: Partial<FeishuAuthHostContext> = {}): FeishuAuthHostContext {
  return {
    homeDir: '/tmp/cordisx-test-home',
    profileId: 'default',
    publicOrigin: 'https://cordisx.example.test',
    callbackUrl: 'https://cordisx.example.test/api/auth/providers/feishu/callback',
    secure: true,
    env: {},
    ...overrides,
  }
}

describe('@cordisx/plugin-auth-feishu standalone package', () => {
  it('declares valid cordisx.plugin.json manifest and cordisx.auth-provider/v1 metadata', async () => {
    const manifestRaw = await readFile(new URL('../cordisx.plugin.json', import.meta.url), 'utf8')
    const manifest = JSON.parse(manifestRaw) as Record<string, unknown>
    expect(manifest.id).toBe('auth-feishu')
    expect(manifest.name).toBe('@cordisx/plugin-auth-feishu')
    expect(manifest.kind).toBe('auth-provider')
    expect(manifest.authProvider).toEqual({
      contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
      providerId: 'feishu',
      entry: './dist/index.js',
    })

    expect(cordisxAuthProvider.contract).toBe(CORDISX_AUTH_PROVIDER_CONTRACT_V1)
    expect(cordisxAuthProvider.id).toBe('feishu')
    expect(cordisxAuthProvider.displayName).toBe('飞书')
    expect(cordisxAuthProvider.displayNameEn).toBe('Feishu')
    expect(cordisxAuthProvider.protocol).toBe('oauth2')
    expect(cordisxAuthProvider.badgeColor).toBe('#3370ff')
    expect(cordisxAuthProvider.icon?.startsWith('data:image/svg+xml;base64,')).toBe(true)

    const appIdField = FEISHU_CONFIG_FIELDS.find(f => f.key === 'appId')
    const secretField = FEISHU_CONFIG_FIELDS.find(f => f.key === 'appSecretEnv')
    expect(appIdField?.visibleWhen).toEqual({ field: 'useChannelFeishuApp', equals: false })
    expect(secretField?.visibleWhen).toEqual({ field: 'useChannelFeishuApp', equals: false })
  })

  it('reuses configured Feishu channel app credentials strictly via hostCtx.resolveChannelAppCredentials', async () => {
    const provider = createFeishuAuthProvider()
    const requestedAdapters: readonly string[][] = []
    const hostCtx = createHostContext({
      resolveChannelAppCredentials: async adapterIds => {
        requestedAdapters.push(adapterIds)
        return { adapterId: 'feishu', appId: 'cli_channel_reused', appSecret: 'sec_channel' }
      },
    })

    const status = await provider.getStatus({ enabled: true, useChannelFeishuApp: true }, hostCtx)
    expect(requestedAdapters).toEqual([['feishu', 'lark']])
    expect(status.configured).toBe(true)
    expect(status.callbackUrl).toBe('https://cordisx.example.test/api/auth/providers/feishu/callback')
    expect(status.summary).toContain('cli_channel_reused')

    const authReq = await provider.createAuthorizationRequest({
      request: createFakeRequest(),
      config: { enabled: true, useChannelFeishuApp: true },
      hostCtx,
    })
    const redirect = new URL(authReq.redirectUrl)
    expect(redirect.origin).toBe('https://open.feishu.cn')
    expect(redirect.pathname).toBe('/open-apis/authen/v1/authorize')
    expect(redirect.searchParams.get('app_id')).toBe('cli_channel_reused')
    expect(redirect.searchParams.get('redirect_uri')).toBe(hostCtx.callbackUrl)
    expect(authReq.stateCookie).toContain('cordisx_auth_state_feishu=')
    expect(authReq.stateCookie).toContain('Secure')
  })

  it('validates CSRF state, exchanges Feishu OAuth code, normalizes identity/avatar, and refreshes profile', async () => {
    const provider = createFeishuAuthProvider()
    let userName = 'Zhang San'
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.endsWith('/open-apis/auth/v3/app_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, app_access_token: 'app-tok-1' }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/oidc/access_token')) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: 'user-tok-1' } }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              open_id: 'ou_12345',
              union_id: 'on_67890',
              tenant_key: 'tk_corp',
              name: userName,
              avatar_middle: 'https://cdn.feishu.example/avatar.png',
            },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const hostCtx = createHostContext({
      cookieSuffix: 'f0e1d2c3',
      fetchImpl,
      resolveSecretEnv: name => name === 'CUSTOM_FEISHU_SECRET' ? 'secret-val' : undefined,
    })
    const config = {
      enabled: true,
      useChannelFeishuApp: false,
      appId: 'cli_explicit_app',
      appSecretEnv: 'CUSTOM_FEISHU_SECRET',
    }

    const authReq = await provider.createAuthorizationRequest({
      request: createFakeRequest(),
      config,
      hostCtx,
    })
    const state = new URL(authReq.redirectUrl).searchParams.get('state')!
    expect(authReq.stateCookie).toContain(`cordisx_auth_state_feishu_f0e1d2c3=${state}`)

    const badCb = await provider.handleCallback({
      request: createFakeRequest(`cordisx_auth_state_feishu_f0e1d2c3=${state}`),
      url: new URL(`https://cordisx.example.test/api/auth/providers/feishu/callback?code=c1&state=wrong`),
      config,
      hostCtx,
    })
    expect(badCb.ok).toBe(false)
    if (!badCb.ok) expect(badCb.errorCode).toBe('invalid_state')

    const goodCb = await provider.handleCallback({
      request: createFakeRequest(`cordisx_auth_state_feishu_f0e1d2c3=${state}`),
      url: new URL(`https://cordisx.example.test/api/auth/providers/feishu/callback?code=c1&state=${state}`),
      config,
      hostCtx,
    })
    expect(goodCb.ok).toBe(true)
    if (goodCb.ok) {
      expect(goodCb.identity).toEqual({
        providerId: 'feishu',
        subject: 'ou_12345',
        displayName: 'Zhang San',
        avatarUrl: 'https://cdn.feishu.example/avatar.png',
        meta: {
          appId: 'cli_explicit_app',
          unionId: 'on_67890',
          tenantKey: 'tk_corp',
        },
      })
    }

    userName = 'Zhang San Updated'
    const refreshed = await provider.refreshProfile({
      subject: 'ou_12345',
      config,
      hostCtx,
      currentMeta: { appId: 'cli_explicit_app', userAccessToken: 'user-tok-1' },
    })
    expect(refreshed?.displayName).toBe('Zhang San Updated')
    expect(refreshed?.subject).toBe('ou_12345')
  })
})
