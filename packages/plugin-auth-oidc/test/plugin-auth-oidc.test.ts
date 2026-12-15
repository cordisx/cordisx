import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  CORDISX_AUTH_PROVIDER_CONTRACT_V1,
  cordisxAuthProvider,
  createOidcAuthProvider,
  type OidcAuthHostContext,
} from '../src/index.js'

function createFakeRequest(cookie?: string): IncomingMessage {
  return { headers: cookie ? { cookie } : {} } as IncomingMessage
}

function extractCookie(header: string, name: string): string {
  const first = header.split(';')[0] ?? ''
  expect(first.startsWith(`${name}=`)).toBe(true)
  return first.slice(name.length + 1)
}

function createHostCtx(overrides: Partial<OidcAuthHostContext> = {}): OidcAuthHostContext {
  return {
    homeDir: '/tmp/cordisx-oidc-test',
    profileId: 'default',
    publicOrigin: 'https://cordisx.example.test',
    callbackUrl: 'https://cordisx.example.test/api/auth/providers/oidc/callback',
    secure: true,
    env: {},
    ...overrides,
  }
}

describe('@cordisx/plugin-auth-oidc standalone package', () => {
  it('declares valid manifest, validates HTTPS/loopback issuerUrl, supports custom displayName, and hides secrets', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../cordisx.plugin.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest.id).toBe('auth-oidc')
    expect(manifest.kind).toBe('auth-provider')
    expect(manifest.authProvider).toEqual({
      contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
      providerId: 'oidc',
      entry: './dist/index.js',
    })
    expect(cordisxAuthProvider.contract).toBe(CORDISX_AUTH_PROVIDER_CONTRACT_V1)
    expect(cordisxAuthProvider.id).toBe('oidc')
    expect(cordisxAuthProvider.protocol).toBe('oidc')
    expect(cordisxAuthProvider.icon?.startsWith('data:image/svg+xml;base64,')).toBe(true)

    // Non-loopback plain HTTP issuer must be rejected
    const badIssuer = cordisxAuthProvider.getStatus(
      { enabled: true, issuerUrl: 'http://insecure.example.com', clientId: 'c1' },
      createHostCtx({ env: { OIDC_CLIENT_SECRET: 'oidc-sec' } }),
    )
    expect(badIssuer.configured).toBe(false)

    // Valid HTTPS issuer + custom displayName -> configured and secret never echoed
    const goodStatus = cordisxAuthProvider.getStatus(
      {
        enabled: true,
        displayName: 'Okta Enterprise',
        issuerUrl: 'https://acme.okta.com/oauth2/default',
        clientId: 'okta-client-1',
      },
      createHostCtx({ env: { OIDC_CLIENT_SECRET: 'super-secret-oidc-val' } }),
    )
    expect(goodStatus.configured).toBe(true)
    expect(goodStatus.displayName).toBe('Okta Enterprise')
    expect(JSON.stringify(goodStatus)).not.toContain('super-secret-oidc-val')
  })

  it('performs .well-known/openid-configuration discovery, enforces PKCE S256 & CSRF state, and normalizes userinfo claims', async () => {
    const provider = createOidcAuthProvider()
    let capturedTokenParams: URLSearchParams | undefined
    const discoveryUrl = 'https://sso.example.test/realms/cordisx/.well-known/openid-configuration'

    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === discoveryUrl) {
        return new Response(
          JSON.stringify({
            issuer: 'https://sso.example.test/realms/cordisx',
            authorization_endpoint: 'https://sso.example.test/realms/cordisx/protocol/openid-connect/auth',
            token_endpoint: 'https://sso.example.test/realms/cordisx/protocol/openid-connect/token',
            userinfo_endpoint: 'https://sso.example.test/realms/cordisx/protocol/openid-connect/userinfo',
          }),
          { status: 200 },
        )
      }
      if (url === 'https://sso.example.test/realms/cordisx/protocol/openid-connect/token') {
        capturedTokenParams = new URLSearchParams(String(init?.body ?? ''))
        return new Response(JSON.stringify({ access_token: 'oidc-access-tok' }), { status: 200 })
      }
      if (url === 'https://sso.example.test/realms/cordisx/protocol/openid-connect/userinfo') {
        return new Response(
          JSON.stringify({
            sub: 'kc-user-77',
            name: 'Grace Hopper',
            preferred_username: 'ghopper',
            email: 'grace@example.test',
            picture: 'https://sso.example.test/avatars/grace.png',
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const hostCtx = createHostCtx({
      cookieSuffix: '11223344',
      fetchImpl,
      resolveSecretEnv: name => name === 'OIDC_CLIENT_SECRET' ? 'kc-secret-xyz' : undefined,
    })
    const config = {
      enabled: true,
      displayName: 'Keycloak SSO',
      issuerUrl: 'https://sso.example.test/realms/cordisx',
      clientId: 'cordisx-web',
      scopes: 'profile email groups',
    }

    const authReq = await provider.createAuthorizationRequest({
      request: createFakeRequest(),
      config,
      hostCtx,
    })
    const redirect = new URL(authReq.redirectUrl)
    expect(redirect.origin).toBe('https://sso.example.test')
    expect(redirect.pathname).toBe('/realms/cordisx/protocol/openid-connect/auth')
    expect(redirect.searchParams.get('scope')).toContain('openid')
    expect(redirect.searchParams.get('scope')).toContain('groups')
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256')

    const state = extractCookie(authReq.stateCookie, 'cordisx_auth_state_oidc_11223344')
    const verifier = extractCookie(authReq.cookies[0]!, 'cordisx_auth_pkce_oidc_11223344')
    expect(redirect.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(verifier).digest('base64url'),
    )

    // Mismatched state -> invalid_state
    const badState = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_oidc_11223344=${state}; cordisx_auth_pkce_oidc_11223344=${verifier}`,
      ),
      url: new URL('https://cordisx.example.test/api/auth/providers/oidc/callback?code=c1&state=wrong'),
      config,
      hostCtx,
    })
    expect(badState.ok).toBe(false)
    if (!badState.ok) expect(badState.errorCode).toBe('invalid_state')

    // Valid callback -> sends PKCE code_verifier & returns normalized OIDC identity
    const goodCb = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_oidc_11223344=${state}; cordisx_auth_pkce_oidc_11223344=${verifier}`,
      ),
      url: new URL(`https://cordisx.example.test/api/auth/providers/oidc/callback?code=kc-code&state=${state}`),
      config,
      hostCtx,
    })
    expect(capturedTokenParams?.get('code_verifier')).toBe(verifier)
    expect(capturedTokenParams?.get('client_secret')).toBe('kc-secret-xyz')
    expect(goodCb.ok).toBe(true)
    if (goodCb.ok) {
      expect(goodCb.identity).toEqual({
        providerId: 'oidc',
        subject: 'kc-user-77',
        displayName: 'Grace Hopper',
        avatarUrl: 'https://sso.example.test/avatars/grace.png',
        meta: {
          issuer: 'https://sso.example.test/realms/cordisx',
          email: 'grace@example.test',
          username: 'ghopper',
        },
      })
    }
  })

  it('falls back to verified id_token claims when userinfo_endpoint is absent', async () => {
    const provider = createOidcAuthProvider()
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'http://127.0.0.1:8080/oidc',
        aud: 'local-client',
        sub: 'cf-sub-1',
        email: 'pilot@cf.test',
      }),
      'utf8',
    ).toString('base64url')
    const idToken = `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url === 'http://127.0.0.1:8080/oidc/.well-known/openid-configuration') {
        return new Response(
          JSON.stringify({
            issuer: 'http://127.0.0.1:8080/oidc',
            authorization_endpoint: 'http://127.0.0.1:8080/oidc/authorize',
            token_endpoint: 'http://127.0.0.1:8080/oidc/token',
          }),
          { status: 200 },
        )
      }
      if (url === 'http://127.0.0.1:8080/oidc/token') {
        return new Response(JSON.stringify({ access_token: 'tok', id_token: idToken }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }
    const hostCtx = createHostCtx({ fetchImpl, env: { OIDC_CLIENT_SECRET: 'local-sec' } })
    const config = { enabled: true, issuerUrl: 'http://127.0.0.1:8080/oidc', clientId: 'local-client' }
    const authReq = await provider.createAuthorizationRequest({ request: createFakeRequest(), config, hostCtx })
    const state = extractCookie(authReq.stateCookie, 'cordisx_auth_state_oidc')
    const verifier = extractCookie(authReq.cookies[0]!, 'cordisx_auth_pkce_oidc')
    const cb = await provider.handleCallback({
      request: createFakeRequest(`cordisx_auth_state_oidc=${state}; cordisx_auth_pkce_oidc=${verifier}`),
      url: new URL(`https://cordisx.example.test/api/auth/providers/oidc/callback?code=c2&state=${state}`),
      config,
      hostCtx,
    })
    expect(cb.ok).toBe(true)
    if (cb.ok) {
      expect(cb.identity.subject).toBe('cf-sub-1')
      expect(cb.identity.displayName).toBe('pilot@cf.test')
    }
  })
})
