import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFeishuAuthProvider } from '../packages/plugin-auth-feishu/src/index.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  AUTH_KEYRING_COOKIE_NAME,
  AUTH_SESSION_COOKIE_NAME,
  createManagerWebCookieNames,
  deriveCookieScopeSuffix,
  scopedCookieName,
} from '../packages/cli/src/cli/manager-web-cookies.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'

const FEISHU_STATE_COOKIE_NAME = 'cordisx_auth_state_feishu'
const INSTANCE_TOKEN = 'c'.repeat(64)

interface StoredCookie {
  readonly name: string
  readonly value: string
  readonly path: string
}

/**
 * Simulates an RFC 6265 browser host-only cookie jar for a single hostname (e.g. `127.0.0.1`
 * or `10.37.51.228`): cookies are shared across ALL ports on the same host and scoped only
 * by `(name, path)`.
 */
class SameHostBrowserCookieJar {
  private readonly entries = new Map<string, StoredCookie>()

  private key(name: string, cookiePath: string): string {
    return `${name}\0${cookiePath}`
  }

  ingest(setCookieHeaders: readonly string[]): void {
    for (const raw of setCookieHeaders) {
      const segments = raw.split(';').map(s => s.trim())
      const first = segments[0] ?? ''
      const eq = first.indexOf('=')
      if (eq <= 0) continue
      const name = first.slice(0, eq).trim()
      const value = first.slice(eq + 1).trim()
      let cookiePath = '/'
      let maxAgeZero = false
      for (const attr of segments.slice(1)) {
        const lower = attr.toLowerCase()
        if (lower.startsWith('path=')) {
          cookiePath = attr.slice(5).trim() || '/'
        } else if (lower === 'max-age=0') {
          maxAgeZero = true
        }
      }
      const k = this.key(name, cookiePath)
      if (maxAgeZero || value === '') {
        this.entries.delete(k)
      } else {
        this.entries.set(k, { name, value, path: cookiePath })
      }
    }
  }

  setRaw(name: string, value: string, cookiePath = '/'): void {
    this.entries.set(this.key(name, cookiePath), { name, value, path: cookiePath })
  }

  getValue(name: string, cookiePath = '/'): string | undefined {
    return this.entries.get(this.key(name, cookiePath))?.value
  }

  headerForPath(pathname: string): string {
    const pairs: string[] = []
    for (const entry of this.entries.values()) {
      const match = entry.path === '/'
        || pathname === entry.path
        || pathname.startsWith(entry.path.endsWith('/') ? entry.path : `${entry.path}/`)
      if (match) pairs.push(`${entry.name}=${entry.value}`)
    }
    return pairs.join('; ')
  }
}

function createFakeOwner(homeDir: string, profileId = 'default'): ManagerOwner {
  return {
    appId: 'codex',
    profileId,
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-15T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async op => {
      if (op.kind === 'query') return { status: 'ok', value: { plugins: [] } }
      return { status: 'unavailable' }
    },
  } as unknown as ManagerOwner
}

function createFakeFeishuFetch(usersByCode: Record<string, { readonly openId: string; readonly name: string }>) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith('/app_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, app_access_token: 'app-tok' }), { status: 200 })
    }
    if (url.endsWith('/oidc/access_token')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { code?: string }
      return new Response(JSON.stringify({ code: 0, data: { access_token: `tok:${body.code ?? ''}` } }), {
        status: 200,
      })
    }
    if (url.endsWith('/user_info')) {
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? ''
      const code = auth.replace(/^Bearer tok:/u, '')
      const user = usersByCode[code]
      if (!user) return new Response(JSON.stringify({ code: 1 }), { status: 200 })
      return new Response(
        JSON.stringify({ code: 0, data: { open_id: user.openId, name: user.name } }),
        { status: 200 },
      )
    }
    return new Response('{}', { status: 404 })
  }
}

describe('Multi-instance same-host HTTP cookie isolation', () => {
  let homeA: string
  let homeB: string

  beforeEach(async () => {
    homeA = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cookie-iso-a-'))
    homeB = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cookie-iso-b-'))
    for (const [homeDir, appId] of [[homeA, 'cli_bot_a'], [homeB, 'cli_bot_b']] as const) {
      await updateHomeConfigAtomic(
        () => ({
          ...createDefaultHomeConfig(),
          webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
          auth: {
            providers: {
              feishu: {
                enabled: true,
                useChannelFeishuApp: false,
                appId,
                appSecretEnv: 'TEST_FEISHU_SECRET',
                bootstrapFirstAdmin: true,
                allowSelfRegistration: true,
              },
            },
          },
        }),
        { env: { ...process.env, CORDISX_HOME: homeDir } },
      )
    }
  })

  afterEach(async () => {
    await rm(homeA, { recursive: true, force: true, maxRetries: 5 })
    await rm(homeB, { recursive: true, force: true, maxRetries: 5 })
  })

  it('derives deterministic, cookie-safe, path-free 8-hex suffixes per instance', () => {
    const suffixA1 = deriveCookieScopeSuffix({ homeDir: homeA, profileId: 'default' })
    const suffixA2 = deriveCookieScopeSuffix({ homeDir: `${homeA}${path.sep}.`, profileId: 'default' })
    const suffixB = deriveCookieScopeSuffix({ homeDir: homeB, profileId: 'default' })
    const suffixAOtherProfile = deriveCookieScopeSuffix({ homeDir: homeA, profileId: 'secondary' })
    const suffixOrigin1 = deriveCookieScopeSuffix({ origin: 'http://127.0.0.1:19646', profileId: 'default' })
    const suffixOrigin2 = deriveCookieScopeSuffix({ origin: 'http://127.0.0.1:25978', profileId: 'default' })

    expect(suffixA1).toMatch(/^[0-9a-f]{8}$/u)
    expect(suffixA1).toBe(suffixA2)
    expect(suffixA1).not.toBe(suffixB)
    expect(suffixA1).not.toBe(suffixAOtherProfile)
    expect(suffixOrigin1).not.toBe(suffixOrigin2)
    expect(suffixA1).not.toContain('cordisx-cookie-iso')
  })

  it('isolates auth, keyring, OAuth state/next, guest share, and logout across two ports on 127.0.0.1 sharing one cookie jar', async () => {
    const regA = new AuthProviderRegistry()
    regA.register(createFeishuAuthProvider())
    const regB = new AuthProviderRegistry()
    regB.register(createFeishuAuthProvider())

    const fetchA = createFakeFeishuFetch({ 'code-a': { openId: 'ou_alice_a', name: 'Alice A' } })
    const fetchB = createFakeFeishuFetch({ 'code-b': { openId: 'ou_bob_b', name: 'Bob B' } })

    const webA = await startManagerWeb(createFakeOwner(homeA), {
      homeDir: homeA,
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-15T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      authProviderRegistry: regA,
      authProviderFetch: fetchA,
      env: { ...process.env, CORDISX_HOME: homeA, TEST_FEISHU_SECRET: 'secret-a' },
    })
    const webB = await startManagerWeb(createFakeOwner(homeB), {
      homeDir: homeB,
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-15T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      authProviderRegistry: regB,
      authProviderFetch: fetchB,
      env: { ...process.env, CORDISX_HOME: homeB, TEST_FEISHU_SECRET: 'secret-b' },
    })

    const cookiesA = createManagerWebCookieNames(deriveCookieScopeSuffix({ homeDir: homeA, profileId: 'default' }))
    const cookiesB = createManagerWebCookieNames(deriveCookieScopeSuffix({ homeDir: homeB, profileId: 'default' }))
    expect(cookiesA.suffix).not.toBe(cookiesB.suffix)

    try {
      const originA = webA.publicListenerOrigin!
      const originB = webB.publicListenerOrigin!
      expect(new URL(originA).hostname).toBe('127.0.0.1')
      expect(new URL(originB).hostname).toBe('127.0.0.1')
      expect(new URL(originA).port).not.toBe(new URL(originB).port)

      // Single shared RFC 6265 host-only cookie jar for 127.0.0.1 across BOTH ports!
      const jar = new SameHostBrowserCookieJar()

      // 1. Concurrent OAuth starts on Server A and Server B (with different `next` paths!) must not overwrite each other's state/next cookies
      const startA = await fetch(`${originA}/api/auth/providers/feishu/start?next=%2Fmanager%2Fplugins`, {
        redirect: 'manual',
      })
      expect(startA.status).toBe(303)
      jar.ingest(startA.headers.getSetCookie())
      const stateA = new URL(startA.headers.get('location')!).searchParams.get('state')!

      const startB = await fetch(`${originB}/api/auth/providers/feishu/start?next=%2Fmanager%2Fsettings`, {
        redirect: 'manual',
      })
      expect(startB.status).toBe(303)
      jar.ingest(startB.headers.getSetCookie())
      const stateB = new URL(startB.headers.get('location')!).searchParams.get('state')!

      expect(jar.getValue(scopedCookieName(FEISHU_STATE_COOKIE_NAME, cookiesA.suffix), '/api/auth/providers/feishu'))
        .toBe(stateA)
      expect(jar.getValue(scopedCookieName(FEISHU_STATE_COOKIE_NAME, cookiesB.suffix), '/api/auth/providers/feishu'))
        .toBe(stateB)

      // Complete OAuth callback on Server A
      const cbA = await fetch(`${originA}/api/auth/providers/feishu/callback?code=code-a&state=${stateA}`, {
        redirect: 'manual',
        headers: { cookie: jar.headerForPath('/api/auth/providers/feishu/callback') },
      })
      expect(cbA.status).toBe(303)
      expect(cbA.headers.get('location')).toBe('/manager/plugins')
      jar.ingest(cbA.headers.getSetCookie())

      // Complete OAuth callback on Server B
      const cbB = await fetch(`${originB}/api/auth/providers/feishu/callback?code=code-b&state=${stateB}`, {
        redirect: 'manual',
        headers: { cookie: jar.headerForPath('/api/auth/providers/feishu/callback') },
      })
      expect(cbB.status).toBe(303)
      expect(cbB.headers.get('location')).toBe('/manager/settings')
      jar.ingest(cbB.headers.getSetCookie())

      // Both Server A and Server B stay authenticated simultaneously in the SAME browser cookie jar!
      const meA1 = await fetch(`${originA}/api/auth/me`, { headers: { cookie: jar.headerForPath('/api/auth/me') } })
      expect(meA1.status).toBe(200)
      expect(((await meA1.json()) as { activeAccount: { displayName: string } }).activeAccount.displayName).toBe(
        'Alice A',
      )

      const meB1 = await fetch(`${originB}/api/auth/me`, { headers: { cookie: jar.headerForPath('/api/auth/me') } })
      expect(meB1.status).toBe(200)
      expect(((await meB1.json()) as { activeAccount: { displayName: string } }).activeAccount.displayName).toBe(
        'Bob B',
      )

      // Public document HTML (/) returns 200 on BOTH servers (neither redirects to /login)
      const docA = await fetch(`${originA}/`, { redirect: 'manual', headers: { cookie: jar.headerForPath('/') } })
      const docB = await fetch(`${originB}/`, { redirect: 'manual', headers: { cookie: jar.headerForPath('/') } })
      expect(docA.status).toBe(200)
      expect(docB.status).toBe(200)

      // 2. Opening a guest share on Server A sets Server A's share cookie without breaking Server B
      const createShareA = await fetch(`${originA}/api/shares`, {
        method: 'POST',
        headers: {
          origin: originA,
          cookie: jar.headerForPath('/api/shares'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ providerId: 'codex', remoteSessionId: 'sess-a-1', allowLiveStream: true }),
      })
      expect(createShareA.status).toBe(201)
      const shareA = (await createShareA.json()) as {
        readonly url: string
        readonly share: { readonly shareId: string }
      }
      const sharePathA = new URL(shareA.url).pathname

      const redeemA = await fetch(`${originA}${sharePathA}`, {
        redirect: 'manual',
        headers: { cookie: jar.headerForPath(sharePathA) },
      })
      expect(redeemA.status).toBe(303)
      jar.ingest(redeemA.headers.getSetCookie())
      expect(jar.getValue(cookiesA.shareSession)).toBeTruthy()
      expect(jar.getValue(cookiesB.shareSession)).toBeUndefined()

      // Guest share view on Server A works AND Server B remains authenticated as Bob B (not downgraded to guest!)
      const viewShareA = await fetch(`${originA}/share/${shareA.share.shareId}`, {
        redirect: 'manual',
        headers: { cookie: jar.headerForPath(`/share/${shareA.share.shareId}`) },
      })
      expect(viewShareA.status).toBe(200)
      expect(await viewShareA.text()).toContain('"mode":"guest-readonly"')

      const meB2 = await fetch(`${originB}/api/auth/me`, { headers: { cookie: jar.headerForPath('/api/auth/me') } })
      expect(meB2.status).toBe(200)
      expect(((await meB2.json()) as { activeAccount: { displayName: string } }).activeAccount.displayName).toBe(
        'Bob B',
      )

      const sessB = await fetch(`${originB}/api/session`, {
        method: 'POST',
        headers: {
          origin: originB,
          cookie: jar.headerForPath('/api/session'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      })
      expect(sessB.status).toBe(200)

      // 3. Logging out of Server A does NOT log out Server B!
      const aliceTokenBeforeLogout = jar.getValue(cookiesA.authSession)!
      const logoutA = await fetch(`${originA}/api/auth/logout`, {
        method: 'POST',
        headers: {
          origin: originA,
          cookie: jar.headerForPath('/api/auth/logout'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ all: true }),
      })
      expect(logoutA.status).toBe(200)
      jar.ingest(logoutA.headers.getSetCookie())

      expect(jar.getValue(cookiesA.authSession)).toBeUndefined()
      expect(jar.getValue(cookiesA.authKeyring)).toBeUndefined()
      expect(jar.getValue(cookiesB.authSession)).toBeTruthy()
      expect(jar.getValue(cookiesB.authKeyring)).toBeTruthy()

      // Server A rejects Alice's revoked token (401), treats remaining guest share cookie as 403 on /api/auth/me,
      // and redirects / to /login
      const revokedTokenMe = await fetch(`${originA}/api/auth/me`, {
        headers: { cookie: `${cookiesA.authSession}=${aliceTokenBeforeLogout}` },
      })
      expect(revokedTokenMe.status).toBe(401)
      const meAAfter = await fetch(`${originA}/api/auth/me`, { headers: { cookie: jar.headerForPath('/api/auth/me') } })
      expect(meAAfter.status).toBe(403)
      const docAAfter = await fetch(`${originA}/`, { redirect: 'manual', headers: { cookie: jar.headerForPath('/') } })
      expect(docAAfter.status).toBe(303)
      expect(docAAfter.headers.get('location')).toBe('/login')

      // Server B stays completely authenticated!
      const meBAfter = await fetch(`${originB}/api/auth/me`, { headers: { cookie: jar.headerForPath('/api/auth/me') } })
      expect(meBAfter.status).toBe(200)
      expect(((await meBAfter.json()) as { activeAccount: { displayName: string } }).activeAccount.displayName).toBe(
        'Bob B',
      )
      const docBAfter = await fetch(`${originB}/`, { redirect: 'manual', headers: { cookie: jar.headerForPath('/') } })
      expect(docBAfter.status).toBe(200)
    } finally {
      await Promise.all([webA.close(), webB.close()])
    }
  })

  it('supports backward-compatible legacy cookie reads without failing on or clearing another instance legacy cookie', async () => {
    const regA = new AuthProviderRegistry()
    regA.register(createFeishuAuthProvider())
    const regB = new AuthProviderRegistry()
    regB.register(createFeishuAuthProvider())

    const webA = await startManagerWeb(createFakeOwner(homeA), {
      homeDir: homeA,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      authProviderRegistry: regA,
      authProviderFetch: createFakeFeishuFetch({ 'code-a': { openId: 'ou_alice_a', name: 'Alice A' } }),
      env: { ...process.env, CORDISX_HOME: homeA, TEST_FEISHU_SECRET: 'secret-a' },
    })
    const webB = await startManagerWeb(createFakeOwner(homeB), {
      homeDir: homeB,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      authProviderRegistry: regB,
      authProviderFetch: createFakeFeishuFetch({ 'code-b': { openId: 'ou_bob_b', name: 'Bob B' } }),
      env: { ...process.env, CORDISX_HOME: homeB, TEST_FEISHU_SECRET: 'secret-b' },
    })

    const cookiesA = createManagerWebCookieNames(deriveCookieScopeSuffix({ homeDir: homeA, profileId: 'default' }))
    const cookiesB = createManagerWebCookieNames(deriveCookieScopeSuffix({ homeDir: homeB, profileId: 'default' }))

    try {
      const originA = webA.publicListenerOrigin!
      const originB = webB.publicListenerOrigin!
      const jar = new SameHostBrowserCookieJar()

      // First obtain a valid token & keyring on Server B, then move them into LEGACY unsuffixed cookie names
      // (simulating an existing browser session issued before Server B upgraded).
      const startB = await fetch(`${originB}/api/auth/providers/feishu/start`, { redirect: 'manual' })
      jar.ingest(startB.headers.getSetCookie())
      const stateB = new URL(startB.headers.get('location')!).searchParams.get('state')!
      const cbB = await fetch(`${originB}/api/auth/providers/feishu/callback?code=code-b&state=${stateB}`, {
        redirect: 'manual',
        headers: { cookie: jar.headerForPath('/api/auth/providers/feishu/callback') },
      })
      jar.ingest(cbB.headers.getSetCookie())
      const bobToken = jar.getValue(cookiesB.authSession)!
      const bobKeyring = jar.getValue(cookiesB.authKeyring)!
      expect(bobToken).toBeTruthy()
      expect(bobKeyring).toBeTruthy()

      const legacyJar = new SameHostBrowserCookieJar()
      legacyJar.setRaw(AUTH_SESSION_COOKIE_NAME, bobToken)
      legacyJar.setRaw(AUTH_KEYRING_COOKIE_NAME, bobKeyring)

      // Server B accepts its own valid legacy unsuffixed cookie cleanly
      const meBLegacy = await fetch(`${originB}/api/auth/me`, {
        headers: { cookie: legacyJar.headerForPath('/api/auth/me') },
      })
      expect(meBLegacy.status).toBe(200)
      expect(((await meBLegacy.json()) as { activeAccount: { displayName: string } }).activeAccount.displayName).toBe(
        'Bob B',
      )

      // Server A ignores Server B's unknown legacy cookie (no 500, clean 401 / redirect to /login)
      const meAWithForeignLegacy = await fetch(`${originA}/api/auth/me`, {
        headers: { cookie: legacyJar.headerForPath('/api/auth/me') },
      })
      expect(meAWithForeignLegacy.status).toBe(401)
      const docAWithForeignLegacy = await fetch(`${originA}/`, {
        redirect: 'manual',
        headers: { cookie: legacyJar.headerForPath('/') },
      })
      expect(docAWithForeignLegacy.status).toBe(303)
      expect(docAWithForeignLegacy.headers.get('location')).toBe('/login')

      // User logs into Server A while legacyJar holds Server B's legacy cookie
      const startA = await fetch(`${originA}/api/auth/providers/feishu/start`, {
        redirect: 'manual',
        headers: { cookie: legacyJar.headerForPath('/api/auth/providers/feishu/start') },
      })
      legacyJar.ingest(startA.headers.getSetCookie())
      const stateA = new URL(startA.headers.get('location')!).searchParams.get('state')!
      const cbA = await fetch(`${originA}/api/auth/providers/feishu/callback?code=code-a&state=${stateA}`, {
        redirect: 'manual',
        headers: { cookie: legacyJar.headerForPath('/api/auth/providers/feishu/callback') },
      })
      expect(cbA.status).toBe(303)
      legacyJar.ingest(cbA.headers.getSetCookie())

      expect(legacyJar.getValue(cookiesA.authSession)).toBeTruthy()
      // Server B's legacy cookie MUST NOT be overwritten or cleared by Server A login
      expect(legacyJar.getValue(AUTH_SESSION_COOKIE_NAME)).toBe(bobToken)
      expect(legacyJar.getValue(AUTH_KEYRING_COOKIE_NAME)).toBe(bobKeyring)

      // Logging out of Server A MUST NOT clear Server B's legacy cookies!
      const logoutA = await fetch(`${originA}/api/auth/logout`, {
        method: 'POST',
        headers: {
          origin: originA,
          cookie: legacyJar.headerForPath('/api/auth/logout'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ all: true }),
      })
      expect(logoutA.status).toBe(200)
      const logoutACookies = logoutA.headers.getSetCookie()
      expect(logoutACookies.some(c => c.startsWith(`${AUTH_SESSION_COOKIE_NAME}=`))).toBe(false)
      expect(logoutACookies.some(c => c.startsWith(`${AUTH_KEYRING_COOKIE_NAME}=`))).toBe(false)
      legacyJar.ingest(logoutACookies)

      // Server B's legacy session is still completely intact!
      expect(legacyJar.getValue(AUTH_SESSION_COOKIE_NAME)).toBe(bobToken)
      const meBStillAlive = await fetch(`${originB}/api/auth/me`, {
        headers: { cookie: legacyJar.headerForPath('/api/auth/me') },
      })
      expect(meBStillAlive.status).toBe(200)

      // Logging out of Server B DOES clear Server B's own legacy cookies!
      const logoutB = await fetch(`${originB}/api/auth/logout`, {
        method: 'POST',
        headers: {
          origin: originB,
          cookie: legacyJar.headerForPath('/api/auth/logout'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ all: true }),
      })
      expect(logoutB.status).toBe(200)
      const logoutBCookies = logoutB.headers.getSetCookie()
      expect(logoutBCookies.some(c => c.startsWith(`${AUTH_SESSION_COOKIE_NAME}=;`) && c.includes('Max-Age=0'))).toBe(
        true,
      )
      expect(logoutBCookies.some(c => c.startsWith(`${AUTH_KEYRING_COOKIE_NAME}=;`) && c.includes('Max-Age=0'))).toBe(
        true,
      )
      legacyJar.ingest(logoutBCookies)
      expect(legacyJar.getValue(AUTH_SESSION_COOKIE_NAME)).toBeUndefined()
      expect(legacyJar.getValue(AUTH_KEYRING_COOKIE_NAME)).toBeUndefined()
    } finally {
      await Promise.all([webA.close(), webB.close()])
    }
  })
})
