import { request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  createDefaultHomeConfig,
  parseHomeConfig,
  updateHomeConfigAtomic,
} from '../packages/cli/src/config/home-config.js'
import {
  configuredPublicOrigins,
  parseHomeConfigWebAccess,
  resolveMatchingPublicOrigin,
} from '../packages/cli/src/config/home-config-web-auth.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import {
  CORDISX_STREAM_AUTH_PREFIX,
  CORDISX_STREAM_PATHNAME,
  CORDISX_STREAM_SUBPROTOCOL,
} from '../packages/cli/src/platform-task-stream.js'
import { createFeishuAuthProvider } from '../packages/plugin-auth-feishu/src/index.js'
import { createGitHubAuthProvider } from '../packages/plugin-auth-github/src/index.js'
import { createGoogleAuthProvider } from '../packages/plugin-auth-google/src/index.js'
import { createOidcAuthProvider } from '../packages/plugin-auth-oidc/src/index.js'

const HTTP_ORIGIN = 'http://10.37.51.228:25978'
const HTTP_HOST = '10.37.51.228:25978'
const HTTPS_ORIGIN = 'https://n37-051-228.byted.org:25979'
const HTTPS_HOST = 'n37-051-228.byted.org:25979'

async function reserveFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(err => err ? reject(err) : resolve(port))
    })
  })
}

function createFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-21T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', items: [] }),
  } as unknown as ManagerOwner
}

function sendHttp(
  baseUrl: string,
  route: string,
  headers: Record<string, string>,
  method = 'GET',
  body?: string,
): Promise<{
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: string
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(baseUrl + route, { method, headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function setCookieList(headers: Record<string, string | string[] | undefined>): string[] {
  const raw = headers['set-cookie']
  if (Array.isArray(raw)) return raw
  return typeof raw === 'string' ? [raw] : []
}

function cookiePairMap(setCookies: readonly string[]): Map<string, { value: string; raw: string }> {
  const map = new Map<string, { value: string; raw: string }>()
  for (const header of setCookies) {
    const first = header.split(';')[0]?.trim() ?? ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    map.set(first.slice(0, eq), { value: first.slice(eq + 1), raw: header })
  }
  return map
}

function cookieHeaderFromSetCookies(setCookies: readonly string[]): string {
  return setCookies.map(header => header.split(';')[0]?.trim() ?? '').filter(Boolean).join('; ')
}

function findCookieByPrefix(
  setCookies: readonly string[],
  prefix: string,
): { name: string; value: string; raw: string } {
  const pattern = new RegExp(`^${prefix}(?:_[a-z0-9_-]+)?$`, 'u')
  for (const [name, entry] of cookiePairMap(setCookies).entries()) {
    if (pattern.test(name) && entry.value !== '') return { name, value: entry.value, raw: entry.raw }
  }
  throw new Error(`Cookie matching ${prefix} not found in: ${JSON.stringify(setCookies)}`)
}

function waitWsOutcome(
  wsUrl: string,
  protocols: string[],
  options: { origin: string; headers?: Record<string, string> },
): Promise<{ readonly opened: boolean; readonly statusCode?: number }> {
  return new Promise(resolve => {
    const ws = new WebSocket(wsUrl, protocols, options)
    ws.once('open', () => {
      ws.close()
      resolve({ opened: true })
    })
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      resolve({ opened: false, statusCode: res.statusCode })
    })
    ws.once('error', () => {
      resolve({ opened: false })
    })
  })
}

describe('parseHomeConfigWebAccess additionalOrigins', () => {
  it('parses, normalizes, deduplicates, and excludes duplicates of publicOrigin', () => {
    const parsed = parseHomeConfigWebAccess({
      enabled: true,
      bindHost: '0.0.0.0',
      port: 25978,
      publicOrigin: HTTP_ORIGIN,
      additionalOrigins: [
        `${HTTP_ORIGIN}/`,
        HTTPS_ORIGIN,
        'https://n37-051-228.byted.org:25979/',
        'https://edge.example.test:443',
      ],
    })
    expect(parsed.publicOrigin).toBe(HTTP_ORIGIN)
    expect(parsed.additionalOrigins).toEqual([
      HTTPS_ORIGIN,
      'https://edge.example.test',
    ])
    expect(configuredPublicOrigins(parsed)).toEqual([
      HTTP_ORIGIN,
      HTTPS_ORIGIN,
      'https://edge.example.test',
    ])
  })

  it('omits additionalOrigins when array is empty or only duplicates publicOrigin', () => {
    const empty = parseHomeConfigWebAccess({ enabled: true, publicOrigin: HTTP_ORIGIN, additionalOrigins: [] })
    expect(empty.additionalOrigins).toBeUndefined()
    const dupOnly = parseHomeConfigWebAccess({
      enabled: true,
      publicOrigin: HTTP_ORIGIN,
      additionalOrigins: [HTTP_ORIGIN],
    })
    expect(dupOnly.additionalOrigins).toBeUndefined()
  })

  it.each([
    { label: 'non-array', value: HTTPS_ORIGIN },
    { label: 'more than 32 entries', value: Array.from({ length: 33 }, (_, i) => `https://h${i}.example.test`) },
    { label: 'invalid URL', value: ['not-a-url'] },
    { label: 'non-http(s) protocol', value: ['ftp://example.test'] },
    { label: 'path present', value: ['https://example.test/sub'] },
    { label: 'query present', value: ['https://example.test?x=1'] },
    { label: 'hash present', value: ['https://example.test#frag'] },
    { label: 'credentials present', value: ['https://user:pass@example.test'] },
    { label: 'empty string entry', value: ['   '] },
    { label: 'non-string entry', value: [123] },
  ])('rejects invalid additionalOrigins ($label)', ({ value }) => {
    expect(() =>
      parseHomeConfigWebAccess({
        enabled: true,
        publicOrigin: HTTP_ORIGIN,
        additionalOrigins: value,
      })
    ).toThrow()
  })

  it('rejects unknown keys alongside additionalOrigins', () => {
    expect(() =>
      parseHomeConfigWebAccess({
        enabled: true,
        publicOrigin: HTTP_ORIGIN,
        additionalOrigins: [HTTPS_ORIGIN],
        bogusKey: true,
      })
    ).toThrow()
  })
})

describe('resolveMatchingPublicOrigin', () => {
  it('matches primary origin, additional HTTPS origin via X-Forwarded-Proto, and X-Forwarded-Host first hop', () => {
    const configuredOrigins = [HTTP_ORIGIN, HTTPS_ORIGIN]
    expect(resolveMatchingPublicOrigin({ configuredOrigins, requestHost: HTTP_HOST })).toBe(HTTP_ORIGIN)
    expect(resolveMatchingPublicOrigin({
      configuredOrigins,
      requestHost: HTTPS_HOST,
      forwardedProto: 'https',
    })).toBe(HTTPS_ORIGIN)
    expect(resolveMatchingPublicOrigin({
      configuredOrigins,
      requestHost: '127.0.0.1:25978',
      forwardedHost: `${HTTPS_HOST}, proxy.internal`,
      forwardedProto: 'https, http',
    })).toBe(HTTPS_ORIGIN)
  })

  it('prefers matching forwardedProto when the same host is configured for both http and https', () => {
    const configuredOrigins = ['http://dual.example.test:8443', 'https://dual.example.test:8443']
    expect(resolveMatchingPublicOrigin({
      configuredOrigins,
      requestHost: 'dual.example.test:8443',
      forwardedProto: 'https',
    })).toBe('https://dual.example.test:8443')
    expect(resolveMatchingPublicOrigin({
      configuredOrigins,
      requestHost: 'dual.example.test:8443',
      forwardedProto: 'http',
    })).toBe('http://dual.example.test:8443')
  })

  it('rejects unconfigured Host and unconfigured X-Forwarded-Host (no poisoning)', () => {
    const configuredOrigins = [HTTP_ORIGIN, HTTPS_ORIGIN]
    expect(resolveMatchingPublicOrigin({
      configuredOrigins,
      requestHost: 'evil.invalid:25979',
    })).toBeUndefined()
    expect(resolveMatchingPublicOrigin({
      configuredOrigins,
      requestHost: HTTP_HOST,
      forwardedHost: 'evil.invalid:25979',
      forwardedProto: 'https',
    })).toBeUndefined()
  })
})

describe('multi-origin public listener and OAuth flow end-to-end', () => {
  let homeDir: string
  let publicPort: number
  let capturedTokenRequests: { readonly url: string; readonly body: string }[]

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-multi-origin-'))
    publicPort = await reserveFreePort()
    capturedTokenRequests = []
    const cfg = parseHomeConfig({
      ...createDefaultHomeConfig(),
      webAccess: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: publicPort,
        publicOrigin: HTTP_ORIGIN,
        additionalOrigins: [HTTPS_ORIGIN],
      },
      auth: {
        onboardingPolicy: {
          allowLogin: true,
          allowRegistration: true,
          approvalMode: 'auto-approve',
          mode: 'auto-approve',
          defaultRoleId: 'member',
          requireApplicationNote: false,
        },
        instances: [
          {
            id: 'feishu',
            type: 'feishu',
            displayName: 'Feishu',
            enabled: true,
            config: {
              useChannelFeishuApp: false,
              appId: 'cli_feishu_multi',
              appSecretEnv: 'TEST_FEISHU_SECRET',
              bootstrapFirstAdmin: true,
            },
          },
          {
            id: 'github',
            type: 'github',
            displayName: 'GitHub',
            enabled: true,
            config: {
              clientId: 'gh_client_multi',
              clientSecretEnv: 'TEST_GITHUB_SECRET',
            },
          },
          {
            id: 'google',
            type: 'google',
            displayName: 'Google',
            enabled: true,
            config: {
              clientId: 'google_client_multi',
              clientSecretEnv: 'TEST_GOOGLE_SECRET',
            },
          },
          {
            id: 'oidc',
            type: 'oidc',
            displayName: 'OIDC',
            enabled: true,
            config: {
              issuerUrl: 'https://sso.example.test',
              clientId: 'oidc_client_multi',
              clientSecretEnv: 'TEST_OIDC_SECRET',
            },
          },
        ],
      },
    })
    await updateHomeConfigAtomic(() => cfg, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('serves dynamic OAuth callback URLs, Secure flags, strict host/origin checks, and WebSocket upgrades across all 4 auth providers', async () => {
    const registry = new AuthProviderRegistry()
    registry.register(createFeishuAuthProvider())
    registry.register(createGitHubAuthProvider())
    registry.register(createGoogleAuthProvider())
    registry.register(createOidcAuthProvider())

    const authProviderFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (typeof init?.body === 'string') {
        capturedTokenRequests.push({ url, body: init.body })
      }
      if (url.endsWith('/open-apis/auth/v3/app_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, app_access_token: 'app-tok' }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/oidc/access_token')) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: 'user-tok' } }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return new Response(JSON.stringify({ code: 0, data: { open_id: 'ou_multi_1', name: 'Multi User' } }), {
          status: 200,
        })
      }
      if (url.endsWith('/login/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'gh-tok' }), { status: 200 })
      }
      if (url.endsWith('/user')) {
        return new Response(JSON.stringify({ id: 42, login: 'multi', name: 'Multi GH' }), { status: 200 })
      }
      if (url.endsWith('/user/emails')) {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'google-tok' }), { status: 200 })
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return new Response(JSON.stringify({ sub: 'g-1', email: 'multi@example.test', email_verified: true }), {
          status: 200,
        })
      }
      if (url === 'https://sso.example.test/.well-known/openid-configuration') {
        return new Response(
          JSON.stringify({
            issuer: 'https://sso.example.test',
            authorization_endpoint: 'https://sso.example.test/authorize',
            token_endpoint: 'https://sso.example.test/token',
            userinfo_endpoint: 'https://sso.example.test/userinfo',
          }),
          { status: 200 },
        )
      }
      if (url === 'https://sso.example.test/token') {
        return new Response(JSON.stringify({ access_token: 'oidc-tok' }), { status: 200 })
      }
      if (url === 'https://sso.example.test/userinfo') {
        return new Response(JSON.stringify({ sub: 'oidc-1', name: 'Multi OIDC' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const realtimeHub = new SessionRealtimeHub()
    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      webAccess: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: publicPort,
        publicOrigin: HTTP_ORIGIN,
        additionalOrigins: [HTTPS_ORIGIN],
      },
      authProviderRegistry: registry,
      authProviderFetch,
      realtimeHub,
      env: {
        ...process.env,
        CORDISX_HOME: homeDir,
        TEST_FEISHU_SECRET: 'feishu-secret',
        TEST_GITHUB_SECRET: 'github-secret',
        TEST_GOOGLE_SECRET: 'google-secret',
        TEST_OIDC_SECRET: 'oidc-secret',
      },
    })

    const publicBaseUrl = `http://127.0.0.1:${publicPort}`
    const httpHeaders = { host: HTTP_HOST }
    const httpsHeaders = { host: HTTPS_HOST, 'x-forwarded-proto': 'https' }
    const proxyHeaders = {
      host: `127.0.0.1:${publicPort}`,
      'x-forwarded-host': `${HTTPS_HOST}, proxy.internal`,
      'x-forwarded-proto': 'https, http',
    }

    try {
      expect(web.publicListenerOrigin).toBe(HTTP_ORIGIN)

      // 1. /api/auth/providers returns origin-specific callbackUrl for all 4 providers
      const httpProvidersRes = await sendHttp(publicBaseUrl, '/api/auth/providers', httpHeaders)
      expect(httpProvidersRes.status).toBe(200)
      const httpProviders = JSON.parse(httpProvidersRes.body) as {
        providers: readonly { id: string; callbackUrl: string }[]
      }
      for (const id of ['feishu', 'github', 'google', 'oidc']) {
        expect(httpProviders.providers.find(p => p.id === id)?.callbackUrl)
          .toBe(`${HTTP_ORIGIN}/api/auth/providers/${id}/callback`)
      }

      const httpsProvidersRes = await sendHttp(publicBaseUrl, '/api/auth/providers', httpsHeaders)
      expect(httpsProvidersRes.status).toBe(200)
      const httpsProviders = JSON.parse(httpsProvidersRes.body) as {
        providers: readonly { id: string; callbackUrl: string }[]
      }
      for (const id of ['feishu', 'github', 'google', 'oidc']) {
        expect(httpsProviders.providers.find(p => p.id === id)?.callbackUrl)
          .toBe(`${HTTPS_ORIGIN}/api/auth/providers/${id}/callback`)
      }

      // 2. Feishu HTTP flow: HTTP redirect_uri, NO Secure flag
      const feishuHttpStart = await sendHttp(publicBaseUrl, '/api/auth/providers/feishu/start', httpHeaders)
      expect(feishuHttpStart.status).toBe(303)
      const feishuHttpAuthUrl = new URL(String(feishuHttpStart.headers.location))
      expect(feishuHttpAuthUrl.searchParams.get('redirect_uri'))
        .toBe(`${HTTP_ORIGIN}/api/auth/providers/feishu/callback`)
      const feishuHttpCookies = setCookieList(feishuHttpStart.headers)
      const feishuHttpState = findCookieByPrefix(feishuHttpCookies, 'cordisx_auth_state_feishu')
      expect(feishuHttpState.raw).not.toContain('Secure')

      const feishuHttpCb = await sendHttp(
        publicBaseUrl,
        `/api/auth/providers/feishu/callback?code=c1&state=${encodeURIComponent(feishuHttpState.value)}`,
        { ...httpHeaders, cookie: cookieHeaderFromSetCookies(feishuHttpCookies) },
      )
      expect(feishuHttpCb.status).toBe(303)
      expect(feishuHttpCb.headers.location).toBe('/')
      const httpSessionCookie = findCookieByPrefix(setCookieList(feishuHttpCb.headers), 'cordisx_auth_session')
      expect(httpSessionCookie.raw).not.toContain('Secure')

      // 3. Feishu HTTPS proxied flow: HTTPS redirect_uri, Secure flag, SAME cookie suffix
      const feishuHttpsStart = await sendHttp(publicBaseUrl, '/api/auth/providers/feishu/start', httpsHeaders)
      expect(feishuHttpsStart.status).toBe(303)
      const feishuHttpsAuthUrl = new URL(String(feishuHttpsStart.headers.location))
      expect(feishuHttpsAuthUrl.searchParams.get('redirect_uri'))
        .toBe(`${HTTPS_ORIGIN}/api/auth/providers/feishu/callback`)
      const feishuHttpsCookies = setCookieList(feishuHttpsStart.headers)
      const feishuHttpsState = findCookieByPrefix(feishuHttpsCookies, 'cordisx_auth_state_feishu')
      expect(feishuHttpsState.name).toBe(feishuHttpState.name)
      expect(feishuHttpsState.raw).toContain('Secure')

      const feishuHttpsCb = await sendHttp(
        publicBaseUrl,
        `/api/auth/providers/feishu/callback?code=c2&state=${encodeURIComponent(feishuHttpsState.value)}`,
        { ...httpsHeaders, cookie: cookieHeaderFromSetCookies(feishuHttpsCookies) },
      )
      expect(feishuHttpsCb.status).toBe(303)
      expect(feishuHttpsCb.headers.location).toBe('/')
      const httpsSessionCookie = findCookieByPrefix(setCookieList(feishuHttpsCb.headers), 'cordisx_auth_session')
      expect(httpsSessionCookie.name).toBe(httpSessionCookie.name)
      expect(httpsSessionCookie.raw).toContain('Secure')

      // 4. GitHub, Google, and OIDC HTTPS flows send matching HTTPS redirect_uri on both /start and /callback token exchange
      for (const providerId of ['github', 'google', 'oidc'] as const) {
        const expectedCallback = `${HTTPS_ORIGIN}/api/auth/providers/${providerId}/callback`
        const startRes = await sendHttp(publicBaseUrl, `/api/auth/providers/${providerId}/start`, proxyHeaders)
        expect(startRes.status).toBe(303)
        const authUrl = new URL(String(startRes.headers.location))
        expect(authUrl.searchParams.get('redirect_uri')).toBe(expectedCallback)
        const startCookies = setCookieList(startRes.headers)
        const stateCookie = findCookieByPrefix(startCookies, `cordisx_auth_state_${providerId}`)
        expect(stateCookie.raw).toContain('Secure')

        capturedTokenRequests = []
        const cbRes = await sendHttp(
          publicBaseUrl,
          `/api/auth/providers/${providerId}/callback?code=code-${providerId}&state=${
            encodeURIComponent(stateCookie.value)
          }`,
          { ...proxyHeaders, cookie: cookieHeaderFromSetCookies(startCookies) },
        )
        expect(cbRes.status).toBe(303)
        expect(cbRes.headers.location).toBe('/')
        const sessionCookie = findCookieByPrefix(setCookieList(cbRes.headers), 'cordisx_auth_session')
        expect(sessionCookie.name).toBe(httpSessionCookie.name)
        expect(sessionCookie.raw).toContain('Secure')
        const tokenReq = capturedTokenRequests.find(entry => entry.body.includes('redirect_uri'))
        expect(tokenReq).toBeDefined()
        if (providerId === 'github') {
          expect(JSON.parse(tokenReq!.body).redirect_uri).toBe(expectedCallback)
        } else {
          expect(new URLSearchParams(tokenReq!.body).get('redirect_uri')).toBe(expectedCallback)
        }
      }

      // 5. Security: unconfigured Host and unconfigured X-Forwarded-Host return 403 INVALID_HOST
      const evilHostRes = await sendHttp(publicBaseUrl, '/api/auth/providers', { host: 'evil.invalid:25979' })
      expect(evilHostRes.status).toBe(403)
      expect(JSON.parse(evilHostRes.body)).toEqual({ error: 'INVALID_HOST' })

      const poisonedFwdRes = await sendHttp(publicBaseUrl, '/api/auth/providers', {
        host: HTTP_HOST,
        'x-forwarded-host': 'evil.invalid:25979',
        'x-forwarded-proto': 'https',
      })
      expect(poisonedFwdRes.status).toBe(403)
      expect(JSON.parse(poisonedFwdRes.body)).toEqual({ error: 'INVALID_HOST' })

      // 6. Security: strict Origin validation per matched origin
      const crossOriginRes = await sendHttp(
        publicBaseUrl,
        '/api/auth/providers',
        { ...httpsHeaders, origin: HTTP_ORIGIN },
      )
      expect(crossOriginRes.status).toBe(403)
      expect(JSON.parse(crossOriginRes.body)).toEqual({ error: 'INVALID_ORIGIN' })

      const evilOriginRes = await sendHttp(
        publicBaseUrl,
        '/api/auth/providers',
        { ...httpsHeaders, origin: 'https://evil.invalid' },
      )
      expect(evilOriginRes.status).toBe(403)
      expect(JSON.parse(evilOriginRes.body)).toEqual({ error: 'INVALID_ORIGIN' })

      // 7. WebSocket stream upgrades work on primary HTTP origin, additional HTTPS origin, and X-Forwarded-Host,
      //    while rejecting unconfigured hosts and mismatched origins.
      const wsUrl = `ws://127.0.0.1:${publicPort}${CORDISX_STREAM_PATHNAME}`
      const protocols = [CORDISX_STREAM_SUBPROTOCOL, `${CORDISX_STREAM_AUTH_PREFIX}${httpsSessionCookie.value}`]

      expect(
        (await waitWsOutcome(wsUrl, protocols, {
          origin: HTTP_ORIGIN,
          headers: httpHeaders,
        })).opened,
      ).toBe(true)

      expect(
        (await waitWsOutcome(wsUrl, protocols, {
          origin: HTTPS_ORIGIN,
          headers: httpsHeaders,
        })).opened,
      ).toBe(true)

      expect(
        (await waitWsOutcome(wsUrl, protocols, {
          origin: HTTPS_ORIGIN,
          headers: proxyHeaders,
        })).opened,
      ).toBe(true)

      const evilWs = await waitWsOutcome(wsUrl, protocols, {
        origin: 'https://evil.invalid:25979',
        headers: { host: 'evil.invalid:25979', 'x-forwarded-proto': 'https' },
      })
      expect(evilWs.opened).toBe(false)
      expect(evilWs.statusCode).toBe(403)

      const crossOriginWs = await waitWsOutcome(wsUrl, protocols, {
        origin: HTTP_ORIGIN,
        headers: httpsHeaders,
      })
      expect(crossOriginWs.opened).toBe(false)
      expect(crossOriginWs.statusCode).toBe(403)
    } finally {
      await web.close()
    }
  })
})
