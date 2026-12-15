import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFeishuAuthProvider } from '../packages/plugin-auth-feishu/src/index.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { ManagerShareStore } from '../packages/cli/src/cli/manager-share-store.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'

const RENDERER_ID = 'a'.repeat(64)
const RENDERER_GRANT = 'b'.repeat(64)

function extractCookieValue(setCookieHeaders: readonly string[], name: string): string | undefined {
  const scopedPrefix = new RegExp(`^${name}(?:_[a-f0-9]{8})?=`)
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0]?.trim() ?? ''
    if (scopedPrefix.test(first)) return first.slice(first.indexOf('=') + 1)
  }
  return undefined
}

function getScopedCookieFromJar(jar: Map<string, string>, baseName: string): string | undefined {
  const pattern = new RegExp(`^${baseName}(?:_[a-f0-9]{8})?$`)
  for (const [k, v] of jar.entries()) {
    if (pattern.test(k)) return v
  }
  return undefined
}

function mergeCookies(jar: Map<string, string>, setCookieHeaders: readonly string[]): void {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0]?.trim() ?? ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const key = first.slice(0, eq).trim()
    const val = first.slice(eq + 1).trim()
    if (!val || header.toLowerCase().includes('max-age=0')) {
      jar.delete(key)
    } else {
      jar.set(key, val)
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

function createFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-13T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async (operation: unknown) => {
      const op = operation as Record<string, unknown>
      if (op.kind === 'manager-renderer' && op.action === 'open') {
        return {
          status: 'ok',
          commands: true,
          channels: ['plugin-management', 'platform-tasks', 'model-services'],
          handle: {
            rendererId: RENDERER_ID,
            grant: RENDERER_GRANT,
            ownerGeneration: 'gen-1',
          },
        }
      }
      if (op.kind === 'manager-renderer' && op.action === 'revoke') {
        return { status: 'ok' }
      }
      return { status: 'ok', items: [] }
    },
  }
}

describe('Multi-Account Keyring, /api/auth/me, Switch, Logout, and Guest 403', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-multi-auth-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('supports Feishu avatarUrl persistence, mode=add keyring, /api/auth/me, /api/auth/switch, and /api/auth/logout', async () => {
    await updateHomeConfigAtomic(
      current => ({
        ...current,
        webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
        auth: {
          providers: {
            feishu: {
              enabled: true,
              useChannelFeishuApp: false,
              appId: 'cli_test_app',
              appSecretEnv: 'TEST_FEISHU_SECRET',
              bootstrapFirstAdmin: true,
              allowSelfRegistration: true,
            },
          },
        },
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )

    let activeCodeUser = 'user-1'
    const fakeFeishuFetch = async (url: string) => {
      if (url.endsWith('/app_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, app_access_token: 'app-tok' }), { status: 200 })
      }
      if (url.endsWith('/oidc/access_token')) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: `user-tok-${activeCodeUser}` } }), {
          status: 200,
        })
      }
      if (url.endsWith('/user_info')) {
        if (activeCodeUser === 'user-1') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                open_id: 'ou_alice',
                name: 'Alice',
                avatar_thumb: 'https://example.test/alice-thumb.png',
              },
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              open_id: 'ou_bob',
              name: 'Bob',
              avatar_middle: 'https://example.test/bob-middle.png',
            },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }

    const registry = new AuthProviderRegistry()
    const feishuProvider = createFeishuAuthProvider()
    expect(feishuProvider.icon?.startsWith('data:image/svg+xml;base64,')).toBe(true)
    registry.register(feishuProvider)

    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      authProviderRegistry: registry,
      authProviderFetch: fakeFeishuFetch,
      env: { ...process.env, CORDISX_HOME: homeDir, TEST_FEISHU_SECRET: 'secret-val' },
    })

    try {
      const baseUrl = web.publicListenerOrigin!
      const jar = new Map<string, string>()

      // 1. Login as Alice
      const start1 = await fetch(`${baseUrl}/api/auth/providers/feishu/start`, { redirect: 'manual' })
      expect(start1.status).toBe(303)
      const state1 = new URL(start1.headers.get('location')!).searchParams.get('state')!
      mergeCookies(jar, start1.headers.getSetCookie())

      activeCodeUser = 'user-1'
      const cb1 = await fetch(`${baseUrl}/api/auth/providers/feishu/callback?code=c1&state=${state1}`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      expect(cb1.status).toBe(303)
      mergeCookies(jar, cb1.headers.getSetCookie())
      expect(getScopedCookieFromJar(jar, 'cordisx_auth_session')).toBeTruthy()
      expect(getScopedCookieFromJar(jar, 'cordisx_auth_keyring')).toBeTruthy()

      // Verify /api/auth/me returns Alice with avatarUrl & providerIcon
      const me1Res = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } })
      expect(me1Res.status).toBe(200)
      const me1 = await me1Res.json() as {
        activeAccount: {
          accountId: string
          displayName: string
          avatarUrl?: string
          providerId: string
          providerIcon?: string
        }
        accounts: { accountId: string; active: boolean }[]
        enabledProviders: { id: string; icon?: string }[]
        canLogout: boolean
      }
      expect(me1.activeAccount.displayName).toBe('Alice')
      expect(me1.activeAccount.avatarUrl).toBe('https://example.test/alice-thumb.png')
      expect(me1.activeAccount.providerId).toBe('feishu')
      expect(me1.activeAccount.providerIcon?.startsWith('data:image/svg+xml;base64,')).toBe(true)
      expect(me1.accounts).toHaveLength(1)
      expect(me1.enabledProviders[0]?.id).toBe('feishu')
      expect(me1.canLogout).toBe(true)
      const aliceId = me1.activeAccount.accountId

      // 2. Add second account Bob via /login?mode=add and /start?mode=add (pre-create & approve Bob as member, or approve after pending)
      const loginAddHtml = await (await fetch(`${baseUrl}/login?mode=add`)).text()
      expect(loginAddHtml).toContain('/api/auth/providers/feishu/start?mode=add')

      const start2Pending = await fetch(`${baseUrl}/api/auth/providers/feishu/start?mode=add`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      expect(start2Pending.status).toBe(303)
      const state2Pending = new URL(start2Pending.headers.get('location')!).searchParams.get('state')!
      mergeCookies(jar, start2Pending.headers.getSetCookie())

      activeCodeUser = 'user-2'
      const cb2Pending = await fetch(`${baseUrl}/api/auth/providers/feishu/callback?code=c2p&state=${state2Pending}`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      expect(cb2Pending.status).toBe(303)
      expect(cb2Pending.headers.get('location')).toBe('/login?status=pending')
      mergeCookies(jar, cb2Pending.headers.getSetCookie())

      // Admin Alice approves Bob as member
      const listAccRes = await fetch(`${baseUrl}/api/accounts`, { headers: { cookie: cookieHeader(jar) } })
      const listAcc = await listAccRes.json() as { accounts: { accountId: string; displayName: string }[] }
      const bobRecord = listAcc.accounts.find(a => a.displayName === 'Bob')!
      expect(bobRecord).toBeTruthy()
      const approveRes = await fetch(`${baseUrl}/api/accounts/${encodeURIComponent(bobRecord.accountId)}`, {
        method: 'PATCH',
        headers: {
          cookie: cookieHeader(jar),
          origin: baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ status: 'active', role: 'member' }),
      })
      expect(approveRes.status).toBe(200)

      // Now Bob completes mode=add login
      const start2 = await fetch(`${baseUrl}/api/auth/providers/feishu/start?mode=add`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      expect(start2.status).toBe(303)
      const state2 = new URL(start2.headers.get('location')!).searchParams.get('state')!
      mergeCookies(jar, start2.headers.getSetCookie())

      const cb2 = await fetch(`${baseUrl}/api/auth/providers/feishu/callback?code=c2&state=${state2}`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      expect(cb2.status).toBe(303)
      expect(cb2.headers.get('location')).toBe('/')
      mergeCookies(jar, cb2.headers.getSetCookie())

      // Verify /api/auth/me now has 2 accounts, with Bob active
      const me2Res = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } })
      expect(me2Res.status).toBe(200)
      const me2 = await me2Res.json() as {
        activeAccount: { accountId: string; displayName: string; avatarUrl?: string; role: string }
        accounts: { accountId: string; displayName: string; active: boolean }[]
      }
      expect(me2.activeAccount.displayName).toBe('Bob')
      expect(me2.activeAccount.avatarUrl).toBe('https://example.test/bob-middle.png')
      expect(me2.activeAccount.role).toBe('member')
      expect(me2.accounts).toHaveLength(2)
      expect(me2.accounts.find(a => a.accountId === aliceId)?.active).toBe(false)
      expect(me2.accounts.find(a => a.accountId === me2.activeAccount.accountId)?.active).toBe(true)
      const bobId = me2.activeAccount.accountId

      // 3. Switch back to Alice
      const switchRes = await fetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers: {
          cookie: cookieHeader(jar),
          origin: baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ accountId: aliceId }),
      })
      expect(switchRes.status).toBe(200)
      mergeCookies(jar, switchRes.headers.getSetCookie())

      const me3 = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } })).json() as {
        activeAccount: { accountId: string; displayName: string }
      }
      expect(me3.activeAccount.accountId).toBe(aliceId)
      expect(me3.activeAccount.displayName).toBe('Alice')

      // Reject switching to account not in keyring
      const badSwitch = await fetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers: {
          cookie: cookieHeader(jar),
          origin: baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ accountId: 'acc_nonexistent_12345' }),
      })
      expect(badSwitch.status).toBe(403)

      // Reject loopback-owner switch on public listener
      const badLoopbackSwitch = await fetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers: {
          cookie: cookieHeader(jar),
          origin: baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'loopback-owner' }),
      })
      expect(badLoopbackSwitch.status).toBe(403)

      // Reject switching to a disabled account
      const disableRes = await fetch(`${baseUrl}/api/accounts/${encodeURIComponent(bobId)}`, {
        method: 'PATCH',
        headers: {
          cookie: cookieHeader(jar),
          origin: baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ status: 'disabled' }),
      })
      expect(disableRes.status).toBe(200)
      const disabledSwitch = await fetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers: {
          cookie: cookieHeader(jar),
          origin: baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ accountId: bobId }),
      })
      expect(disabledSwitch.status).toBe(403)

      // 4. Logout all
      const logoutAll = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          cookie: cookieHeader(jar),
          origin: baseUrl,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ all: true }),
      })
      expect(logoutAll.status).toBe(200)
      const logoutAllJson = await logoutAll.json() as {
        loggedOut: boolean
        nextAccountId: string | null
        redirectTo: string
      }
      expect(logoutAllJson.loggedOut).toBe(true)
      expect(logoutAllJson.nextAccountId).toBeNull()
      expect(logoutAllJson.redirectTo).toContain('/login')
    } finally {
      await web.close()
    }
  })

  it('blocks guest principals with 403 on /api/auth/me, /api/auth/switch, and /api/auth/logout', async () => {
    const shareStore = new ManagerShareStore(homeDir)
    const { token: shareToken } = await shareStore.createShare({
      providerId: 'codex',
      remoteSessionId: 'sess-guest-test',
      allowLiveStream: false,
      createdByAccountId: 'local-owner',
    })

    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
    })

    try {
      const baseUrl = web.publicListenerOrigin!
      const shareRes = await fetch(`${baseUrl}/s/${shareToken}`, { redirect: 'manual' })
      expect(shareRes.status).toBe(303)
      const guestSessionToken = extractCookieValue(shareRes.headers.getSetCookie(), 'cordisx_share_session')!
      expect(guestSessionToken).toBeTruthy()
      const cookie = `cordisx_share_session=${guestSessionToken}`

      const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })
      expect(meRes.status).toBe(403)

      const switchRes = await fetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers: { cookie, origin: baseUrl, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'acc_any_12345678' }),
      })
      expect(switchRes.status).toBe(403)

      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { cookie, origin: baseUrl, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(logoutRes.status).toBe(403)
    } finally {
      await web.close()
    }
  })

  it('persists hashed auth grants & browser keyrings across server restarts (0600, no plaintext tokens)', async () => {
    await updateHomeConfigAtomic(
      current => ({
        ...current,
        webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
        auth: {
          providers: {
            feishu: {
              enabled: true,
              useChannelFeishuApp: false,
              appId: 'cli_test_app',
              appSecretEnv: 'TEST_FEISHU_SECRET',
              bootstrapFirstAdmin: true,
              allowSelfRegistration: true,
              autoApproveAdminSubjects: ['ou_bob'],
            },
          },
        },
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )

    let activeUser = 'alice'
    const fakeFetch = async (url: string) => {
      if (url.endsWith('/app_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, app_access_token: 'app-tok' }), { status: 200 })
      }
      if (url.endsWith('/oidc/access_token')) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: `tok-${activeUser}` } }), { status: 200 })
      }
      if (url.endsWith('/user_info')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: activeUser === 'alice'
              ? { open_id: 'ou_alice', name: 'Alice' }
              : { open_id: 'ou_bob', name: 'Bob' },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    }

    const registry = new AuthProviderRegistry()
    registry.register(createFeishuAuthProvider())
    const opts = {
      homeDir,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      authProviderRegistry: registry,
      authProviderFetch: fakeFetch,
      env: { ...process.env, CORDISX_HOME: homeDir, TEST_FEISHU_SECRET: 'secret-val' },
    }

    const jar = new Map<string, string>()
    const web1 = await startManagerWeb(createFakeOwner(homeDir), opts)
    let aliceId = ''
    try {
      const base1 = web1.publicListenerOrigin!
      const s1 = await fetch(`${base1}/api/auth/providers/feishu/start`, { redirect: 'manual' })
      mergeCookies(jar, s1.headers.getSetCookie())
      const state1 = new URL(s1.headers.get('location')!).searchParams.get('state')!
      activeUser = 'alice'
      const cb1 = await fetch(`${base1}/api/auth/providers/feishu/callback?code=c1&state=${state1}`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      mergeCookies(jar, cb1.headers.getSetCookie())
      const me1 = await (await fetch(`${base1}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } })).json() as {
        activeAccount: { accountId: string }
      }
      aliceId = me1.activeAccount.accountId

      const s2 = await fetch(`${base1}/api/auth/providers/feishu/start?mode=add`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      mergeCookies(jar, s2.headers.getSetCookie())
      const state2 = new URL(s2.headers.get('location')!).searchParams.get('state')!
      activeUser = 'bob'
      const cb2 = await fetch(`${base1}/api/auth/providers/feishu/callback?code=c2&state=${state2}`, {
        headers: { cookie: cookieHeader(jar) },
        redirect: 'manual',
      })
      mergeCookies(jar, cb2.headers.getSetCookie())

      const storePath = path.join(homeDir, 'auth-sessions.json')
      const st = await stat(storePath)
      expect(st.mode & 0o777).toBe(0o600)
      const rawFile = await readFile(storePath, 'utf8')
      expect(rawFile).not.toContain(getScopedCookieFromJar(jar, 'cordisx_auth_session')!)
      expect(rawFile).not.toContain(getScopedCookieFromJar(jar, 'cordisx_auth_keyring')!)
    } finally {
      await web1.close()
    }

    // Restart: brand-new ManagerWebAuthController against the same homeDir
    const web2 = await startManagerWeb(createFakeOwner(homeDir), opts)
    try {
      const base2 = web2.publicListenerOrigin!
      const meAfterRestart = await fetch(`${base2}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } })
      expect(meAfterRestart.status).toBe(200)
      const meJson = await meAfterRestart.json() as {
        activeAccount: { displayName: string }
        accounts: { accountId: string; displayName: string }[]
      }
      expect(meJson.activeAccount.displayName).toBe('Bob')
      expect(meJson.accounts).toHaveLength(2)

      // Switch to Alice across restart (rotates persisted-only grant cleanly)
      const switchRes = await fetch(`${base2}/api/auth/switch`, {
        method: 'POST',
        headers: { cookie: cookieHeader(jar), origin: base2, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: aliceId }),
      })
      expect(switchRes.status).toBe(200)
      mergeCookies(jar, switchRes.headers.getSetCookie())

      const meSwitched = await (await fetch(`${base2}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } }))
        .json() as {
          activeAccount: { displayName: string }
        }
      expect(meSwitched.activeAccount.displayName).toBe('Alice')

      // Logout all & verify revoked grants do not survive restart
      const logoutRes = await fetch(`${base2}/api/auth/logout`, {
        method: 'POST',
        headers: { cookie: cookieHeader(jar), origin: base2, 'content-type': 'application/json' },
        body: JSON.stringify({ all: true }),
      })
      expect(logoutRes.status).toBe(200)
    } finally {
      await web2.close()
    }

    const web3 = await startManagerWeb(createFakeOwner(homeDir), opts)
    try {
      const base3 = web3.publicListenerOrigin!
      const revokedMe = await fetch(`${base3}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } })
      expect(revokedMe.status).toBe(401)
    } finally {
      await web3.close()
    }
  })
})
