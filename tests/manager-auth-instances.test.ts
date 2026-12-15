import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  createDefaultHomeConfig,
  parseHomeConfig,
  updateHomeConfigAtomic,
} from '../packages/cli/src/config/home-config.js'

function createFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-15T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', items: [] }),
  }
}

function extractCookieValue(setCookieHeaders: readonly string[], name: string): string | undefined {
  const scopedPrefix = new RegExp(`^${name}(?:_[a-z0-9_-]{1,24})?=`)
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0]?.trim() ?? ''
    if (scopedPrefix.test(first)) return first.slice(first.indexOf('=') + 1)
  }
  return undefined
}

async function mintLoopbackOwnerToken(localOrigin: string): Promise<string> {
  const res = await fetch(`${localOrigin}/api/session`, {
    method: 'POST',
    headers: { origin: localOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ direct: true, resume: true }),
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { token: string }).token
}

describe('Multi-Instance Auth Providers CRUD, Dual-Tenant Isolation, and Login vs Registration Controls', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-auth-instances-'))
    await updateHomeConfigAtomic(() => createDefaultHomeConfig(), {
      env: { ...process.env, CORDISX_HOME: homeDir },
    })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('supports providerTypes + instance CRUD, auto-slugs, dual Feishu tenants without identity collision, and last-provider delete protection', async () => {
    // Seed legacy auth.providers.feishu to prove zero-migration backward compatibility
    const initial = parseHomeConfig({
      ...createDefaultHomeConfig(),
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      auth: {
        providers: {
          feishu: {
            enabled: true,
            displayName: '公司飞书',
            useChannelFeishuApp: false,
            appId: 'cli_corp_1',
            appSecretEnv: 'FEISHU_CORP1_SECRET',
            bootstrapFirstAdmin: true,
          },
        },
      },
    })
    await updateHomeConfigAtomic(() => initial, { env: { ...process.env, CORDISX_HOME: homeDir } })

    let activeTenant: 'corp1' | 'corp2' = 'corp1'
    const authProviderFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('/open-apis/auth/v3/app_access_token/internal')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { app_id?: string }
        activeTenant = body.app_id === 'cli_corp_2' ? 'corp2' : 'corp1'
        return new Response(JSON.stringify({ code: 0, app_access_token: `app-tok-${activeTenant}` }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/oidc/access_token')) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: `user-tok-${activeTenant}` } }), {
          status: 200,
        })
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        // Deliberately return the SAME open_id across two different Feishu tenants to verify isolation!
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              open_id: 'ou_shared_numeric_id',
              name: activeTenant === 'corp1' ? 'Corp1 User' : 'Corp2 User',
            },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      ...(initial.webAccess ? { webAccess: initial.webAccess } : {}),
      authProviderFetch,
      authCookieSuffix: 'cafe1234',
      env: {
        ...process.env,
        CORDISX_HOME: homeDir,
        FEISHU_CORP1_SECRET: 'sec-corp-1',
        FEISHU_CORP2_SECRET: 'sec-corp-2',
        GITHUB_OAUTH_CLIENT_SECRET: 'sec-gh-1',
      },
    })

    try {
      const ownerToken = await mintLoopbackOwnerToken(web.localOrigin)
      const adminHeaders = {
        origin: web.localOrigin,
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      }

      // 1. GET /api/auth/settings exposes providerTypes (feishu, github, google, oidc) + migrated legacy instance
      const settingsRes = await fetch(`${web.localOrigin}/api/auth/settings`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
      expect(settingsRes.status).toBe(200)
      const settings = await settingsRes.json() as {
        providerTypes: Array<{ type: string; label: string; fields: unknown[] }>
        instances: Array<{ id: string; type: string; displayName: string; callbackUrl: string; ready: boolean }>
        providers: Array<{ id: string }>
      }
      expect(settings.providerTypes.map(t => t.type)).toEqual(['feishu', 'github', 'google', 'oidc'])
      expect(settings.instances).toHaveLength(1)
      expect(settings.instances[0]).toMatchObject({
        id: 'feishu',
        type: 'feishu',
        displayName: '公司飞书',
        ready: true,
        callbackUrl: `${web.publicListenerOrigin}/api/auth/providers/feishu/callback`,
      })
      expect(settings.providers.map(p => p.id)).toEqual(['feishu'])

      // 2. Last enabled provider cannot be deleted while webAccess.enabled === true
      const blockedDel = await fetch(`${web.localOrigin}/api/auth/providers/instances/feishu`, {
        method: 'DELETE',
        headers: adminHeaders,
      })
      expect(blockedDel.status).toBe(409)
      expect((await blockedDel.json() as { error: string }).error).toBe('LAST_ENABLED_AUTH_PROVIDER')

      // 3. Create second Feishu instance (`feishu-corp2`) + two GitHub instances (testing auto-slug `github` & `github-2`)
      const createFeishu2 = await fetch(`${web.localOrigin}/api/auth/providers/instances`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          type: 'feishu',
          id: 'feishu-corp2',
          displayName: '自建飞书',
          enabled: true,
          defaultRoleId: 'member',
          config: {
            useChannelFeishuApp: false,
            appId: 'cli_corp_2',
            appSecretEnv: 'FEISHU_CORP2_SECRET',
            autoApproveAdminSubjects: ['ou_shared_numeric_id'],
          },
        }),
      })
      expect(createFeishu2.status).toBe(201)
      const feishu2Payload = await createFeishu2.json() as {
        instance: { id: string; type: string; displayName: string; callbackUrl: string; defaultRoleId?: string }
      }
      expect(feishu2Payload.instance).toMatchObject({
        id: 'feishu-corp2',
        type: 'feishu',
        displayName: '自建飞书',
        defaultRoleId: 'member',
        callbackUrl: `${web.publicListenerOrigin}/api/auth/providers/feishu-corp2/callback`,
      })

      // Duplicate ID rejected cleanly
      const dupRes = await fetch(`${web.localOrigin}/api/auth/providers/instances`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ type: 'feishu', id: 'feishu-corp2', displayName: '重复' }),
      })
      expect(dupRes.status).toBe(409)

      // Auto-generated slugs for multiple GitHub instances
      const gh1 = await fetch(`${web.localOrigin}/api/auth/providers/instances`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ type: 'github', displayName: '个人 GitHub', enabled: false }),
      })
      expect(gh1.status).toBe(201)
      expect((await gh1.json() as { instance: { id: string } }).instance.id).toBe('github')

      const gh2 = await fetch(`${web.localOrigin}/api/auth/providers/instances`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ type: 'github', displayName: '企业 GitHub', enabled: false }),
      })
      expect(gh2.status).toBe(201)
      expect((await gh2.json() as { instance: { id: string } }).instance.id).toBe('github-2')

      // 4. Both Feishu tenants render on /login with distinct labels & isolated OAuth cookies
      const loginHtml = await (await fetch(`${web.localOrigin}/login`)).text()
      expect(loginHtml).toContain('data-auth-provider-button="feishu"')
      expect(loginHtml).toContain('使用 公司飞书 登录 / 注册')
      expect(loginHtml).toContain('data-auth-provider-button="feishu-corp2"')
      expect(loginHtml).toContain('使用 自建飞书 登录 / 注册')

      // Login via Tenant 1 (`feishu`)
      const start1 = await fetch(`${web.localOrigin}/api/auth/providers/feishu/start`, { redirect: 'manual' })
      expect(start1.status).toBe(303)
      const url1 = new URL(start1.headers.get('location')!)
      expect(url1.searchParams.get('app_id')).toBe('cli_corp_1')
      const state1 = url1.searchParams.get('state')!
      const cookie1 = extractCookieValue(start1.headers.getSetCookie(), 'cordisx_auth_state_feishu_cafe1234')!
      expect(cookie1).toBe(state1)
      const cb1 = await fetch(`${web.localOrigin}/api/auth/providers/feishu/callback?code=c1&state=${state1}`, {
        redirect: 'manual',
        headers: { cookie: `cordisx_auth_state_feishu_cafe1234=${cookie1}` },
      })
      expect(cb1.status).toBe(303)
      expect(cb1.headers.get('location')).toBe('/')

      // Login via Tenant 2 (`feishu-corp2`) with SAME open_id -> isolated state cookie & separate identity/account!
      const start2 = await fetch(`${web.localOrigin}/api/auth/providers/feishu-corp2/start`, { redirect: 'manual' })
      expect(start2.status).toBe(303)
      const url2 = new URL(start2.headers.get('location')!)
      expect(url2.searchParams.get('app_id')).toBe('cli_corp_2')
      const state2 = url2.searchParams.get('state')!
      const cookie2 = extractCookieValue(start2.headers.getSetCookie(), 'cordisx_auth_state_feishu-corp2_cafe1234')!
      expect(cookie2).toBe(state2)
      const cb2 = await fetch(`${web.localOrigin}/api/auth/providers/feishu-corp2/callback?code=c2&state=${state2}`, {
        redirect: 'manual',
        headers: { cookie: `cordisx_auth_state_feishu-corp2_cafe1234=${cookie2}` },
      })
      expect(cb2.status).toBe(303)
      expect(cb2.headers.get('location')).toBe('/')

      // Accounts list proves two separate accounts tagged by concrete instance id (`feishu` vs `feishu-corp2`)
      const accRes = await fetch(`${web.localOrigin}/api/accounts`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
      const { accounts } = await accRes.json() as {
        accounts: Array<{ displayName: string; identities: Array<{ providerId: string; subject: string }> }>
      }
      expect(accounts).toHaveLength(2)
      expect(accounts.map(a => a.identities[0]?.providerId).sort()).toEqual(['feishu', 'feishu-corp2'])

      // Delete disabled `github-2` cleanly
      const delGh2 = await fetch(`${web.localOrigin}/api/auth/providers/instances/github-2`, {
        method: 'DELETE',
        headers: adminHeaders,
      })
      expect(delGh2.status).toBe(200)
    } finally {
      await web.close()
    }
  })

  it('separates per-instance Login Control (403 LOGIN_DISABLED) from Registration Control (403 REGISTRATION_DISABLED)', async () => {
    const initial = parseHomeConfig({
      ...createDefaultHomeConfig(),
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      auth: {
        instances: [
          {
            id: 'github',
            type: 'github',
            displayName: 'GitHub',
            enabled: true,
            allowRegistration: true,
            config: {
              clientId: 'Ov23li_ctrl',
              clientSecretEnv: 'GH_CTRL_SECRET',
              bootstrapFirstAdmin: true,
            },
          },
        ],
      },
    })
    await updateHomeConfigAtomic(() => initial, { env: { ...process.env, CORDISX_HOME: homeDir } })

    let mockGhUser = { id: 5001, login: 'existing-user', name: 'Existing User' }
    const authProviderFetch = async (url: string): Promise<Response> => {
      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'gho_ctrl' }), { status: 200 })
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify(mockGhUser), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      ...(initial.webAccess ? { webAccess: initial.webAccess } : {}),
      authProviderFetch,
      env: { ...process.env, CORDISX_HOME: homeDir, GH_CTRL_SECRET: 'sec-ctrl' },
    })

    const runGitHubOAuth = async (acceptJson = false) => {
      const start = await fetch(`${web.localOrigin}/api/auth/providers/github/start`, {
        redirect: 'manual',
        headers: acceptJson ? { accept: 'application/json' } : {},
      })
      if (start.status !== 303) return start
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!
      const setCookies = start.headers.getSetCookie()
      const stateCookie = extractCookieValue(setCookies, 'cordisx_auth_state_github')!
      const pkceCookie = extractCookieValue(setCookies, 'cordisx_auth_pkce_github')!
      return await fetch(`${web.localOrigin}/api/auth/providers/github/callback?code=ok&state=${state}`, {
        redirect: 'manual',
        headers: {
          cookie: `cordisx_auth_state_github=${stateCookie}; cordisx_auth_pkce_github=${pkceCookie}`,
          ...(acceptJson ? { accept: 'application/json' } : {}),
        },
      })
    }

    try {
      const ownerToken = await mintLoopbackOwnerToken(web.localOrigin)
      const adminHeaders = {
        origin: web.localOrigin,
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      }

      // 1. Existing user signs in and creates active account while allowRegistration === true
      const firstLogin = await runGitHubOAuth()
      expect(firstLogin.status).toBe(303)
      expect(firstLogin.headers.get('location')).toBe('/')

      // 2. Disable ONLY registration (`allowRegistration: false`, `enabled: true`)
      const patchNoReg = await fetch(`${web.localOrigin}/api/auth/providers/instances/github`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ allowRegistration: false }),
      })
      expect(patchNoReg.status).toBe(200)

      // Existing bound user STILL signs in normally!
      const existingAgain = await runGitHubOAuth()
      expect(existingAgain.status).toBe(303)
      expect(existingAgain.headers.get('location')).toBe('/')
      expect(extractCookieValue(existingAgain.headers.getSetCookie(), 'cordisx_auth_session')).toMatch(
        /^[a-f0-9]{64}$/u,
      )

      // New unbound user receives 403 REGISTRATION_DISABLED (both HTML & JSON) and NO pending account is created!
      mockGhUser = { id: 9999, login: 'new-stranger', name: 'New Stranger' }
      const newHtmlRes = await runGitHubOAuth(false)
      expect(newHtmlRes.status).toBe(403)
      const newHtml = await newHtmlRes.text()
      expect(newHtml).toContain('data-login-error="REGISTRATION_DISABLED"')
      expect(newHtml).toContain('该登录方式已关闭新用户注册，仅限已有账号登录')

      const newJsonRes = await runGitHubOAuth(true)
      expect(newJsonRes.status).toBe(403)
      expect((await newJsonRes.json() as { error: string }).error).toBe('REGISTRATION_DISABLED')

      const accList = await (await fetch(`${web.localOrigin}/api/accounts`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })).json() as { accounts: Array<{ displayName: string }> }
      expect(accList.accounts.map(a => a.displayName)).toEqual(['Existing User'])

      // 3. Disable login (`enabled: false`) -> hidden from /login & BOTH /start and /callback reject ALL users with 403 LOGIN_DISABLED
      const patchDisableLogin = await fetch(`${web.localOrigin}/api/auth/providers/instances/github`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ enabled: false }),
      })
      expect(patchDisableLogin.status).toBe(200)

      const loginHtml = await (await fetch(`${web.localOrigin}/login`)).text()
      expect(loginHtml).not.toContain('data-auth-provider-button="github"')

      mockGhUser = { id: 5001, login: 'existing-user', name: 'Existing User' }
      const blockedStartJson = await fetch(`${web.localOrigin}/api/auth/providers/github/start`, {
        redirect: 'manual',
        headers: { accept: 'application/json' },
      })
      expect(blockedStartJson.status).toBe(403)
      expect((await blockedStartJson.json() as { error: string }).error).toBe('LOGIN_DISABLED')

      const blockedCbHtml = await fetch(`${web.localOrigin}/api/auth/providers/github/callback?code=c&state=s`, {
        redirect: 'manual',
      })
      expect(blockedCbHtml.status).toBe(403)
      expect(await blockedCbHtml.text()).toContain('data-login-error="LOGIN_DISABLED"')
    } finally {
      await web.close()
    }
  })
})
