import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  CORDISX_AUTH_PROVIDER_CONTRACT_V1,
  cordisxAuthProvider,
  createGitHubAuthProvider,
  type GitHubAuthHostContext,
} from '../src/index.js'

function createFakeRequest(cookie?: string): IncomingMessage {
  return { headers: cookie ? { cookie } : {} } as IncomingMessage
}

function extractCookie(header: string, name: string): string {
  const first = header.split(';')[0] ?? ''
  expect(first.startsWith(`${name}=`)).toBe(true)
  return first.slice(name.length + 1)
}

function createHostCtx(overrides: Partial<GitHubAuthHostContext> = {}): GitHubAuthHostContext {
  return {
    homeDir: '/tmp/cordisx-github-test',
    profileId: 'default',
    publicOrigin: 'https://cordisx.example.test',
    callbackUrl: 'https://cordisx.example.test/api/auth/providers/github/callback',
    secure: true,
    env: {},
    ...overrides,
  }
}

describe('@cordisx/plugin-auth-github standalone package', () => {
  it('declares valid manifest, contract metadata, brand icon, and config fields without leaking secrets', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../cordisx.plugin.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest.id).toBe('auth-github')
    expect(manifest.kind).toBe('auth-provider')
    expect(manifest.authProvider).toEqual({
      contract: CORDISX_AUTH_PROVIDER_CONTRACT_V1,
      providerId: 'github',
      entry: './dist/index.js',
    })
    expect(cordisxAuthProvider.contract).toBe(CORDISX_AUTH_PROVIDER_CONTRACT_V1)
    expect(cordisxAuthProvider.id).toBe('github')
    expect(cordisxAuthProvider.protocol).toBe('oauth2')
    expect(cordisxAuthProvider.icon?.startsWith('data:image/svg+xml;base64,')).toBe(true)

    const status = cordisxAuthProvider.getStatus(
      { enabled: true, clientId: 'Ov23li_test_id' },
      createHostCtx({ env: { GITHUB_OAUTH_CLIENT_SECRET: 'super-secret-gh-value' } }),
    )
    expect(status.configured).toBe(true)
    expect(JSON.stringify(status)).not.toContain('super-secret-gh-value')
  })

  it('enforces CSRF state, PKCE S256, cookieSuffix scoping, /user/emails fallback, and allowedOrgs', async () => {
    const provider = createGitHubAuthProvider()
    let capturedTokenBody: Record<string, unknown> | undefined
    let userOrgs: Array<{ login: string }> = [{ login: 'cordisx-org' }]

    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'https://github.com/login/oauth/access_token') {
        capturedTokenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ access_token: 'gho_test_token' }), { status: 200 })
      }
      if (url === 'https://api.github.com/user') {
        return new Response(
          JSON.stringify({
            id: 987654321,
            login: 'octocat',
            name: 'The Octocat',
            email: null,
            avatar_url: 'https://avatars.githubusercontent.com/u/987654321',
          }),
          { status: 200 },
        )
      }
      if (url === 'https://api.github.com/user/orgs') {
        return new Response(JSON.stringify(userOrgs), { status: 200 })
      }
      if (url === 'https://api.github.com/user/emails') {
        return new Response(
          JSON.stringify([
            { email: 'secondary@example.com', primary: false, verified: true },
            { email: 'octocat@example.com', primary: true, verified: true },
          ]),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const hostCtx = createHostCtx({
      cookieSuffix: 'a1b2c3d4',
      fetchImpl,
      resolveSecretEnv: name => name === 'GITHUB_OAUTH_CLIENT_SECRET' ? 'gh-secret-999' : undefined,
    })
    const config = {
      enabled: true,
      clientId: 'Ov23li_client',
      allowedOrgs: 'cordisx-org, backup-org',
    }

    const authReq = provider.createAuthorizationRequest({
      request: createFakeRequest(),
      config,
      hostCtx,
    })
    const redirect = new URL(authReq.redirectUrl)
    expect(redirect.origin).toBe('https://github.com')
    expect(redirect.pathname).toBe('/login/oauth/authorize')
    expect(redirect.searchParams.get('scope')).toBe('read:user user:email read:org')
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256')

    const state = extractCookie(authReq.stateCookie, 'cordisx_auth_state_github_a1b2c3d4')
    const verifier = extractCookie(authReq.cookies[0]!, 'cordisx_auth_pkce_github_a1b2c3d4')
    expect(redirect.searchParams.get('state')).toBe(state)
    expect(redirect.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(verifier).digest('base64url'),
    )

    // Mismatched CSRF state -> rejected
    const badState = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_github_a1b2c3d4=${state}; cordisx_auth_pkce_github_a1b2c3d4=${verifier}`,
      ),
      url: new URL('https://cordisx.example.test/api/auth/providers/github/callback?code=c1&state=wrong'),
      config,
      hostCtx,
    })
    expect(badState.ok).toBe(false)
    if (!badState.ok) expect(badState.errorCode).toBe('invalid_state')

    // Valid callback -> verifies PKCE code_verifier sent to token endpoint & normalizes stable numeric id
    const goodCb = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_github_a1b2c3d4=${state}; cordisx_auth_pkce_github_a1b2c3d4=${verifier}`,
      ),
      url: new URL(`https://cordisx.example.test/api/auth/providers/github/callback?code=gh-code&state=${state}`),
      config,
      hostCtx,
    })
    expect(capturedTokenBody).toMatchObject({
      client_id: 'Ov23li_client',
      client_secret: 'gh-secret-999',
      code: 'gh-code',
      code_verifier: verifier,
    })
    expect(goodCb.ok).toBe(true)
    if (goodCb.ok) {
      expect(goodCb.identity).toEqual({
        providerId: 'github',
        subject: '987654321',
        displayName: 'The Octocat',
        avatarUrl: 'https://avatars.githubusercontent.com/u/987654321',
        meta: {
          login: 'octocat',
          email: 'octocat@example.com',
        },
      })
    }

    // Disallowed org -> org_not_allowed
    userOrgs = [{ login: 'other-org' }]
    const blockedOrg = await provider.handleCallback({
      request: createFakeRequest(
        `cordisx_auth_state_github_a1b2c3d4=${state}; cordisx_auth_pkce_github_a1b2c3d4=${verifier}`,
      ),
      url: new URL(`https://cordisx.example.test/api/auth/providers/github/callback?code=gh-code&state=${state}`),
      config,
      hostCtx,
    })
    expect(blockedOrg.ok).toBe(false)
    if (!blockedOrg.ok) expect(blockedOrg.errorCode).toBe('org_not_allowed')
  })

  it('supports GitHub Enterprise origin (/api/v3)', async () => {
    const provider = createGitHubAuthProvider()
    const visitedUrls: string[] = []
    const hostCtx = createHostCtx({
      fetchImpl: async url => {
        visitedUrls.push(url)
        if (url === 'https://git.corp.test/login/oauth/access_token') {
          return new Response(JSON.stringify({ access_token: 'ghe_tok' }), { status: 200 })
        }
        if (url === 'https://git.corp.test/api/v3/user') {
          return new Response(JSON.stringify({ id: 42, login: 'corp-dev', email: 'dev@corp.test' }), { status: 200 })
        }
        return new Response('not found', { status: 404 })
      },
      env: { GITHUB_OAUTH_CLIENT_SECRET: 'ghe-secret' },
    })
    const config = {
      enabled: true,
      clientId: 'ghe_client',
      enterpriseOrigin: 'https://git.corp.test',
    }
    const authReq = provider.createAuthorizationRequest({ request: createFakeRequest(), config, hostCtx })
    const redirect = new URL(authReq.redirectUrl)
    expect(redirect.origin).toBe('https://git.corp.test')
    const state = extractCookie(authReq.stateCookie, 'cordisx_auth_state_github')
    const verifier = extractCookie(authReq.cookies[0]!, 'cordisx_auth_pkce_github')
    const cb = await provider.handleCallback({
      request: createFakeRequest(`cordisx_auth_state_github=${state}; cordisx_auth_pkce_github=${verifier}`),
      url: new URL(`https://cordisx.example.test/api/auth/providers/github/callback?code=c2&state=${state}`),
      config,
      hostCtx,
    })
    expect(cb.ok).toBe(true)
    expect(visitedUrls).toEqual([
      'https://git.corp.test/login/oauth/access_token',
      'https://git.corp.test/api/v3/user',
    ])
  })
})
