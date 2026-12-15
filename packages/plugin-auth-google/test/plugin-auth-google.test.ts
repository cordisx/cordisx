import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  CORDISX_AUTH_PROVIDER_CONTRACT_V1,
  cordisxAuthProvider,
  createGoogleAuthProvider,
  type GoogleAuthHostContext,
} from '../src/index.js'

function createFakeRequest(cookie?: string): IncomingMessage {
  return { headers: cookie ? { cookie } : {} } as IncomingMessage
}

function extractCookie(header: string, name: string): string {
  const first = header.split(';')[0] ?? ''
  expect(first.startsWith(`${name}=`)).toBe(true)
  return first.slice(name.length + 1)
}

function createHostCtx(overrides: Partial<GoogleAuthHostContext> = {}): GoogleAuthHostContext {
  return {
    homeDir: '/tmp/cordisx-google-test',
    profileId: 'default',
    publicOrigin: 'https://cordisx.example.test',
    callbackUrl: 'https://cordisx.example.test/api/auth/providers/google/callback',
    secure: true,
    env: {},
    ...overrides,
  }
}

describe('@cordisx/plugin-auth-google standalone package', () => {
  it('declares valid manifest, contract metadata, brand icon, and hides server secrets', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../cordisx.plugin.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest.id).toBe('auth-google')
    expect(manifest.kind).toBe('auth-provider')
    expect(manifest.authProvider).toEqual({
      contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
      providerId: 'google',
      entry: './dist/index.js',
    })
    expect(cordisxAuthProvider.contract).toBe(CORDISX_AUTH_PROVIDER_CONTRACT_V1)
    expect(cordisxAuthProvider.id).toBe('google')
    expect(cordisxAuthProvider.protocol).toBe('oidc')
    expect(cordisxAuthProvider.icon?.startsWith('data:image/svg+xml;base64,')).toBe(true)

    const status = cordisxAuthProvider.getStatus(
      { enabled: true, clientId: '12345.apps.googleusercontent.com' },
      createHostCtx({ env: { GOOGLE_OAUTH_CLIENT_SECRET: 'google-top-secret-val' } }),
    )
    expect(status.configured).toBe(true)
    expect(JSON.stringify(status)).not.toContain('google-top-secret-val')
  })

  it('enforces PKCE S256, CSRF state, cookieSuffix scoping, and hostedDomain (hd) restriction', async () => {
    const provider = createGoogleAuthProvider()
    let capturedTokenParams: URLSearchParams | undefined
    let mockUserInfo: Record<string, unknown> = {
      sub: '110248495921238986420',
      name: 'Ada Lovelace',
      email: 'ada@acme.example',
      email_verified: true,
      hd: 'acme.example',
      picture: 'https://lh3.googleusercontent.com/a/ada',
    }

    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'https://oauth2.googleapis.com/token') {
        capturedTokenParams = new URLSearchParams(String(init?.body ?? ''))
        return new Response(JSON.stringify({ access_token: 'ya29.test_access' }), { status: 200 })
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return new Response(JSON.stringify(mockUserInfo), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const hostCtx = createHostCtx({
      cookieSuffix: '9f8e7d6c',
      fetchImpl,
      resolveSecretEnv: name => name === 'GOOGLE_OAUTH_CLIENT_SECRET' ? 'google-sec-123' : undefined,
    })
    const config = {
      enabled: true,
      clientId: 'client-google-1.apps.googleusercontent.com',
      hostedDomain: 'acme.example',
    }

    const authReq = provider.createAuthorizationRequest({
      request: createFakeRequest(),
      config,
      hostCtx,
    })
    const redirect = new URL(authReq.redirectUrl)
    expect(redirect.origin).toBe('https://accounts.google.com')
    expect(redirect.pathname).toBe('/o/oauth2/v2/auth')
    expect(redirect.searchParams.get('hd')).toBe('acme.example')
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256')

    const state = extractCookie(authReq.stateCookie, 'cordisx_auth_state_google_9f8e7d6c')
    const verifier = extractCookie(authReq.cookies[0]!, 'cordisx_auth_pkce_google_9f8e7d6c')
    expect(redirect.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(verifier).digest('base64url'),
    )

    // Wrong CSRF state rejected
    const badState = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_google_9f8e7d6c=${state}; cordisx_auth_pkce_google_9f8e7d6c=${verifier}`,
      ),
      url: new URL('https://cordisx.example.test/api/auth/providers/google/callback?code=g1&state=bad'),
      config,
      hostCtx,
    })
    expect(badState.ok).toBe(false)
    if (!badState.ok) expect(badState.errorCode).toBe('invalid_state')

    // Valid callback -> verifies PKCE code_verifier & normalizes sub/name/picture
    const goodCb = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_google_9f8e7d6c=${state}; cordisx_auth_pkce_google_9f8e7d6c=${verifier}`,
      ),
      url: new URL(`https://cordisx.example.test/api/auth/providers/google/callback?code=g1&state=${state}`),
      config,
      hostCtx,
    })
    expect(capturedTokenParams?.get('code_verifier')).toBe(verifier)
    expect(capturedTokenParams?.get('client_secret')).toBe('google-sec-123')
    expect(goodCb.ok).toBe(true)
    if (goodCb.ok) {
      expect(goodCb.identity).toEqual({
        providerId: 'google',
        subject: '110248495921238986420',
        displayName: 'Ada Lovelace',
        avatarUrl: 'https://lh3.googleusercontent.com/a/ada',
        meta: {
          email: 'ada@acme.example',
          hostedDomain: 'acme.example',
        },
      })
    }

    // Mismatched hostedDomain -> domain_not_allowed
    mockUserInfo = {
      sub: '110248495921238986421',
      name: 'Outsider',
      email: 'outsider@gmail.com',
      email_verified: true,
    }
    const blockedDomain = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_google_9f8e7d6c=${state}; cordisx_auth_pkce_google_9f8e7d6c=${verifier}`,
      ),
      url: new URL(`https://cordisx.example.test/api/auth/providers/google/callback?code=g2&state=${state}`),
      config,
      hostCtx,
    })
    expect(blockedDomain.ok).toBe(false)
    if (!blockedDomain.ok) expect(blockedDomain.errorCode).toBe('domain_not_allowed')
  })
})
