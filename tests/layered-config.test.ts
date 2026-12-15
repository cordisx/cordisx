import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import {
  type ConfigLayerProvider,
  CONVERSATIONS_UI_CONFIG_NAMESPACE,
  HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE,
  HOST_PLATFORM_CONFIG_NAMESPACE,
  HOST_UI_CONFIG_NAMESPACE,
  LayeredConfigEngine,
  resolveLayeredConfig,
  validateUserLayerMutation,
} from '../packages/cli/src/config/layered-config.js'
import { createHostLayeredConfigSystem, UserConfigLayerStore } from '../packages/cli/src/config/layered-config-store.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'

function createFakeOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-cfg-1',
    pid: process.pid,
    processStartedAt: '2026-12-15T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok' }),
  }
}

async function mintCookie(input: {
  readonly baseOrigin: string
  readonly homeDir: string
  readonly subject: string
  readonly displayName: string
  readonly role: 'admin' | 'member' | 'viewer'
}): Promise<{ readonly accountId: string; readonly cookie: string }> {
  const store = new ManagerAccountStore(input.homeDir)
  const created = await store.upsertExternalLogin({
    providerId: 'mock-oauth',
    subject: input.subject,
    displayName: input.displayName,
    allowSelfRegistration: true,
  })
  await store.updateAccount(created.account.accountId, { status: 'active', role: input.role })
  const res = await fetch(
    `${input.baseOrigin}/api/auth/providers/mock-oauth/callback?subject=${encodeURIComponent(input.subject)}&name=${
      encodeURIComponent(input.displayName)
    }`,
    { redirect: 'manual' },
  )
  const cookie = res.headers.getSetCookie().find(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c))
    ?.split(';')[0] ?? ''
  expect(cookie).toMatch(/^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u)
  return { accountId: created.account.accountId, cookie }
}

describe('Multi-Layer Configuration Engine (default -> platform -> [team] -> user)', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-layered-cfg-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(
      () => ({
        ...config,
        auth: { providers: { 'mock-oauth': { enabled: true } } },
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('deterministically merges default -> platform -> team hook -> user and enforces lockedKeys & scopes', async () => {
    const resolved = resolveLayeredConfig({
      spec: HOST_UI_CONFIG_NAMESPACE,
      platform: {
        values: { theme: 'dark', defaultLanding: 'settings', compactSidebarDefault: true },
        lockedKeys: ['theme'],
      },
      team: {
        values: { theme: 'light', defaultLanding: 'conversations:main', compactSidebarDefault: false },
      },
      user: {
        values: { theme: 'system', compactSidebarDefault: true },
      },
    })

    // `theme` is locked by platform -> neither team nor user can override it!
    expect(resolved.effective.theme).toBe('dark')
    expect(resolved.provenance.theme).toBe('platform')
    expect(resolved.locked.theme).toBe(true)

    // `defaultLanding` is not locked -> team overrides platform, user did not override -> provenance is 'team'
    expect(resolved.effective.defaultLanding).toBe('conversations:main')
    expect(resolved.provenance.defaultLanding).toBe('team')
    expect(resolved.locked.defaultLanding).toBe(false)

    // `compactSidebarDefault` is overridden by user -> provenance is 'user'
    expect(resolved.effective.compactSidebarDefault).toBe(true)
    expect(resolved.provenance.compactSidebarDefault).toBe('user')

    // `appRailOrder` falls back to schema default
    expect(resolved.effective.appRailOrder).toEqual([])
    expect(resolved.provenance.appRailOrder).toBe('default')

    // `platform-only` keys are rejected for user mutations
    const platformSpecRes = resolveLayeredConfig({ spec: HOST_PLATFORM_CONFIG_NAMESPACE })
    const userMutation = validateUserLayerMutation({
      spec: HOST_PLATFORM_CONFIG_NAMESPACE,
      currentResolution: platformSpecRes,
      values: { publicOrigin: 'https://evil.example' },
    })
    expect(userMutation.ok).toBe(false)
    if (!userMutation.ok) {
      expect(userMutation.status).toBe(403)
      expect(userMutation.error).toBe('PLATFORM_ONLY_KEY')
    }

    // Reserved `team` extension slot works cleanly via ConfigLayerProvider
    const teamProvider: ConfigLayerProvider = {
      layer: 'team',
      read: ctx =>
        ctx.teamId === 'team-eng' && ctx.namespace === 'host.ui'
          ? { values: { defaultLanding: 'settings' }, lockedKeys: ['compactSidebarDefault'] }
          : undefined,
    }
    const engine = new LayeredConfigEngine({ teamProvider })
    const engRes = await engine.resolve({ namespace: 'host.ui', accountId: 'acc_12345678', teamId: 'team-eng' })
    expect(engRes?.effective.defaultLanding).toBe('settings')
    expect(engRes?.provenance.defaultLanding).toBe('team')
    expect(engRes?.locked.compactSidebarDefault).toBe(true)
  })

  it('persists per-user configs atomically with mode 0600 and rejects path traversal accountIds', async () => {
    const userStore = new UserConfigLayerStore(homeDir)
    expect(() => userStore.filePathForAccount('../escape')).toThrow()
    expect(() => userStore.filePathForAccount('a/b')).toThrow()

    await userStore.setUserValues('acc_alice_0001', 'host.ui', { theme: 'dark' })
    const aliceFile = userStore.filePathForAccount('acc_alice_0001')
    const info = await stat(aliceFile)
    expect(info.mode & 0o777).toBe(0o600)

    // Dynamic plugin namespace (`plugin:conversations`) persists per-user cleanly
    const system = createHostLayeredConfigSystem({ homeDir })
    await system.platformStore.setNamespace('plugin:conversations', { values: { fontSize: 14, enterToSend: true } })
    await system.userStore.setUserValues('acc_alice_0001', 'plugin:conversations', { fontSize: 16 })
    const convAlice = await system.engine.resolve({ namespace: 'plugin:conversations', accountId: 'acc_alice_0001' })
    expect(convAlice?.effective).toEqual({ fontSize: 16, enterToSend: true })
    expect(convAlice?.provenance).toEqual({ fontSize: 'user', enterToSend: 'platform' })
  })

  it('isolates per-user overrides between two accounts over HTTP and enforces platform locks & admin boundaries', async () => {
    const owner = createFakeOwner(homeDir)
    const { AuthProviderRegistry } = await import('../packages/cli/src/cli/manager-auth-providers.js')
    const registry = new AuthProviderRegistry()
    registry.register({
      id: 'mock-oauth',
      label: 'Mock OAuth',
      kind: 'oauth2',
      isEnabled: cfg => Boolean(cfg?.enabled),
      buildAuthorizeRedirect: async () => ({ redirectUrl: '/mock' }),
      handleCallback: async (_req, url) => ({
        ok: true,
        identity: {
          providerId: 'mock-oauth',
          subject: url.searchParams.get('subject') ?? 'sub_x',
          displayName: url.searchParams.get('name') ?? 'User',
        },
      }),
    })

    const teamHook: ConfigLayerProvider = {
      layer: 'team',
      read: ctx => ctx.teamId === 'design' ? { values: { defaultLanding: 'settings' } } : undefined,
    }

    const web = await startManagerWeb(owner, {
      homeDir,
      authProviderRegistry: registry,
      teamConfigLayerProvider: teamHook,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
    })

    try {
      const origin = web.publicListenerOrigin!
      const admin = await mintCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_admin',
        displayName: 'Admin',
        role: 'admin',
      })
      const alice = await mintCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_alice',
        displayName: 'Alice',
        role: 'member',
      })
      const bob = await mintCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_bob',
        displayName: 'Bob',
        role: 'member',
      })

      // 1. Non-admin cannot write platform layer (403)
      const nonAdminPlatform = await fetch(`${origin}/api/config/platform/host.ui`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { theme: 'dark' } }),
      })
      expect(nonAdminPlatform.status).toBe(403)

      // 2. Non-admin cannot write platform-only namespace via user endpoint (403 PLATFORM_ONLY_KEY)
      const platformOnlyRes = await fetch(`${origin}/api/config/user/host.platform`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { publicOrigin: 'https://hijack.example' } }),
      })
      expect(platformOnlyRes.status).toBe(403)
      const platformOnlyBody = await platformOnlyRes.json() as { error: string }
      expect(platformOnlyBody.error).toBe('PLATFORM_ONLY_KEY')

      // 3. Admin sets platform default theme = 'light'
      const setPlatRes = await fetch(`${origin}/api/config/platform/host.ui`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { theme: 'light', compactSidebarDefault: false } }),
      })
      expect(setPlatRes.status).toBe(200)

      // 4. Alice sets her personal theme = 'dark', Bob sets his personal compactSidebarDefault = true
      const alicePut = await fetch(`${origin}/api/config/user/host.ui`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { theme: 'dark' } }),
      })
      expect(alicePut.status).toBe(200)

      const bobPut = await fetch(`${origin}/api/config/user/host.ui`, {
        method: 'PUT',
        headers: { cookie: bob.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { compactSidebarDefault: true } }),
      })
      expect(bobPut.status).toBe(200)

      // 5. Verify complete persistence isolation between Alice and Bob!
      const aliceRead = await (await fetch(`${origin}/api/config/layers/host.ui?teamId=design`, {
        headers: { cookie: alice.cookie },
      })).json() as {
        effective: Record<string, unknown>
        provenance: Record<string, string>
        canManagePlatform: boolean
      }
      expect(aliceRead.effective.theme).toBe('dark')
      expect(aliceRead.provenance.theme).toBe('user')
      expect(aliceRead.effective.compactSidebarDefault).toBe(false)
      expect(aliceRead.provenance.compactSidebarDefault).toBe('platform')
      expect(aliceRead.effective.defaultLanding).toBe('settings')
      expect(aliceRead.provenance.defaultLanding).toBe('team')
      expect(aliceRead.canManagePlatform).toBe(false)

      const bobRead = await (await fetch(`${origin}/api/config/layers/host.ui`, {
        headers: { cookie: bob.cookie },
      })).json() as { effective: Record<string, unknown>; provenance: Record<string, string> }
      expect(bobRead.effective.theme).toBe('light')
      expect(bobRead.provenance.theme).toBe('platform')
      expect(bobRead.effective.compactSidebarDefault).toBe(true)
      expect(bobRead.provenance.compactSidebarDefault).toBe('user')

      // 6. Alice resets her personal `theme` override -> falls back to platform default (`light`)
      const aliceReset = await fetch(`${origin}/api/config/user/host.ui/theme`, {
        method: 'DELETE',
        headers: { cookie: alice.cookie, origin },
      })
      expect(aliceReset.status).toBe(200)
      const aliceResetBody = await aliceReset.json() as {
        effective: Record<string, unknown>
        provenance: Record<string, string>
      }
      expect(aliceResetBody.effective.theme).toBe('light')
      expect(aliceResetBody.provenance.theme).toBe('platform')

      // 7. Admin locks `theme` at platform layer -> Alice's override attempt returns 403 CONFIG_KEY_LOCKED!
      const lockRes = await fetch(`${origin}/api/config/platform/host.ui`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ lockedKeys: ['theme'] }),
      })
      expect(lockRes.status).toBe(200)

      const lockedAttempt = await fetch(`${origin}/api/config/user/host.ui`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { theme: 'dark' } }),
      })
      expect(lockedAttempt.status).toBe(403)
      const lockedBody = await lockedAttempt.json() as { error: string }
      expect(lockedBody.error).toBe('CONFIG_KEY_LOCKED')
    } finally {
      await web.close()
    }
  })

  it('validates and resolves host.model-preferences & conversations.ui layers, locks, and isolation between two users over HTTP', async () => {
    // 1. Schema validation & normalization unit assertions for both new namespaces
    const modelResolved = resolveLayeredConfig({
      spec: HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE,
      platform: {
        values: {
          defaultProvider: 'openai',
          defaultModel: 'gpt-5.4',
          defaultEffort: 'medium',
          fastMode: false,
        },
        lockedKeys: ['defaultEffort'],
      },
      team: {
        values: { defaultModel: 'gpt-5.4-mini', defaultEffort: 'high' },
      },
      user: {
        values: { defaultModel: 'gpt-5.4-pro', defaultEffort: 'xhigh', fastMode: true },
      },
    })
    expect(modelResolved.effective.defaultProvider).toBe('openai')
    expect(modelResolved.provenance.defaultProvider).toBe('platform')
    expect(modelResolved.effective.defaultModel).toBe('gpt-5.4-pro')
    expect(modelResolved.provenance.defaultModel).toBe('user')
    expect(modelResolved.effective.defaultEffort).toBe('medium')
    expect(modelResolved.provenance.defaultEffort).toBe('platform')
    expect(modelResolved.locked.defaultEffort).toBe(true)
    expect(modelResolved.effective.fastMode).toBe(true)
    expect(modelResolved.provenance.fastMode).toBe('user')

    const badEffort = validateUserLayerMutation({
      spec: HOST_MODEL_PREFERENCES_CONFIG_NAMESPACE,
      currentResolution: modelResolved,
      values: { defaultEffort: 'invalid-level' },
    })
    expect(badEffort.ok).toBe(false)
    if (!badEffort.ok) expect(badEffort.status).toBe(400)

    const convResolved = resolveLayeredConfig({
      spec: CONVERSATIONS_UI_CONFIG_NAMESPACE,
      platform: {
        values: {
          defaultTopCollapsed: false,
          groupMode: 'project',
          showSessionTimeline: true,
        },
        lockedKeys: ['groupMode'],
      },
      user: {
        values: {
          defaultTopCollapsed: true,
          groupMode: 'tag',
          showSessionTimeline: false,
          statusDockLayout: {
            version: 2,
            hiddenIds: ['token-rate'],
            topLeftOrder: ['runtime'],
          },
        },
      },
    })
    expect(convResolved.effective.defaultTopCollapsed).toBe(true)
    expect(convResolved.provenance.defaultTopCollapsed).toBe('user')
    expect(convResolved.effective.groupMode).toBe('project')
    expect(convResolved.provenance.groupMode).toBe('platform')
    expect(convResolved.locked.groupMode).toBe(true)
    expect(convResolved.effective.showSessionTimeline).toBe(false)
    expect(convResolved.effective.statusDockLayout).toEqual({
      version: 2,
      hiddenIds: ['token-rate'],
      topLeftOrder: ['runtime'],
      topRightOrder: [],
      bottomLeftOrder: [],
      bottomRightOrder: [],
    })

    const badGroupMode = validateUserLayerMutation({
      spec: CONVERSATIONS_UI_CONFIG_NAMESPACE,
      currentResolution: convResolved,
      values: { groupMode: 'not-a-mode' },
    })
    expect(badGroupMode.ok).toBe(false)
    if (!badGroupMode.ok) expect(badGroupMode.status).toBe(400)

    // 2. End-to-end HTTP multi-user isolation, lock enforcement, and reset for both namespaces
    const owner = createFakeOwner(homeDir)
    const { AuthProviderRegistry } = await import('../packages/cli/src/cli/manager-auth-providers.js')
    const registry = new AuthProviderRegistry()
    registry.register({
      id: 'mock-oauth',
      label: 'Mock OAuth',
      kind: 'oauth2',
      isEnabled: cfg => Boolean(cfg?.enabled),
      buildAuthorizeRedirect: async () => ({ redirectUrl: '/mock' }),
      handleCallback: async (_req, url) => ({
        ok: true,
        identity: {
          providerId: 'mock-oauth',
          subject: url.searchParams.get('subject') ?? 'sub_x',
          displayName: url.searchParams.get('name') ?? 'User',
        },
      }),
    })

    const web = await startManagerWeb(owner, {
      homeDir,
      authProviderRegistry: registry,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
    })

    try {
      const origin = web.publicListenerOrigin!
      const admin = await mintCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_admin_prefs',
        displayName: 'Admin',
        role: 'admin',
      })
      const alice = await mintCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_alice_prefs',
        displayName: 'Alice',
        role: 'member',
      })
      const bob = await mintCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_bob_prefs',
        displayName: 'Bob',
        role: 'member',
      })

      // Admin sets platform defaults and locks `defaultEffort` on host.model-preferences
      const setModelPlatform = await fetch(`${origin}/api/config/platform/host.model-preferences`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          values: {
            defaultProvider: 'openai',
            defaultModel: 'gpt-5.4',
            defaultEffort: 'medium',
            fastMode: false,
          },
          lockedKeys: ['defaultEffort'],
        }),
      })
      expect(setModelPlatform.status).toBe(200)

      // Alice customizes her model & fastMode; Bob customizes his provider & model
      const aliceModelPut = await fetch(`${origin}/api/config/user/host.model-preferences`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { defaultModel: 'o3', fastMode: true } }),
      })
      expect(aliceModelPut.status).toBe(200)

      const bobModelPut = await fetch(`${origin}/api/config/user/host.model-preferences`, {
        method: 'PUT',
        headers: { cookie: bob.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { defaultProvider: 'anthropic', defaultModel: 'claude-opus-4-6' } }),
      })
      expect(bobModelPut.status).toBe(200)

      // Locked key `defaultEffort` rejects Alice's mutation with 403 CONFIG_KEY_LOCKED
      const aliceLockedEffort = await fetch(`${origin}/api/config/user/host.model-preferences`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { defaultEffort: 'high' } }),
      })
      expect(aliceLockedEffort.status).toBe(403)
      expect((await aliceLockedEffort.json() as { error: string }).error).toBe('CONFIG_KEY_LOCKED')

      // Verify Alice vs Bob isolation on host.model-preferences
      const aliceModelRead = await (await fetch(`${origin}/api/config/layers/host.model-preferences`, {
        headers: { cookie: alice.cookie },
      })).json() as {
        effective: Record<string, unknown>
        provenance: Record<string, string>
        locked: Record<string, boolean>
      }
      expect(aliceModelRead.effective.defaultProvider).toBe('openai')
      expect(aliceModelRead.effective.defaultModel).toBe('o3')
      expect(aliceModelRead.effective.fastMode).toBe(true)
      expect(aliceModelRead.provenance.defaultModel).toBe('user')
      expect(aliceModelRead.locked.defaultEffort).toBe(true)

      const bobModelRead = await (await fetch(`${origin}/api/config/layers/host.model-preferences`, {
        headers: { cookie: bob.cookie },
      })).json() as { effective: Record<string, unknown>; provenance: Record<string, string> }
      expect(bobModelRead.effective.defaultProvider).toBe('anthropic')
      expect(bobModelRead.effective.defaultModel).toBe('claude-opus-4-6')
      expect(bobModelRead.effective.fastMode).toBe(false)
      expect(bobModelRead.provenance.fastMode).toBe('platform')

      // Reset Alice's defaultModel restores platform default (`gpt-5.4`)
      const aliceModelReset = await fetch(`${origin}/api/config/user/host.model-preferences/defaultModel`, {
        method: 'DELETE',
        headers: { cookie: alice.cookie, origin },
      })
      expect(aliceModelReset.status).toBe(200)
      const aliceModelResetBody = await aliceModelReset.json() as {
        effective: Record<string, unknown>
        provenance: Record<string, string>
      }
      expect(aliceModelResetBody.effective.defaultModel).toBe('gpt-5.4')
      expect(aliceModelResetBody.provenance.defaultModel).toBe('platform')

      // Admin sets platform defaults & locks `listCollapsed` on conversations.ui
      const setConvPlatform = await fetch(`${origin}/api/config/platform/conversations.ui`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          values: {
            defaultTopCollapsed: false,
            groupMode: 'project',
            listCollapsed: false,
            showSessionTimeline: true,
          },
          lockedKeys: ['listCollapsed'],
        }),
      })
      expect(setConvPlatform.status).toBe(200)

      // Alice & Bob save independent personal conversations.ui overrides
      const aliceConvPut = await fetch(`${origin}/api/config/user/conversations.ui`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          values: {
            defaultTopCollapsed: true,
            showSessionTimeline: false,
            statusDockLayout: {
              version: 2,
              hiddenIds: ['token-usage'],
              topLeftOrder: ['token-rate'],
            },
          },
        }),
      })
      expect(aliceConvPut.status).toBe(200)

      const bobConvPut = await fetch(`${origin}/api/config/user/conversations.ui`, {
        method: 'PUT',
        headers: { cookie: bob.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { groupMode: 'model', defaultBottomCollapsed: true } }),
      })
      expect(bobConvPut.status).toBe(200)

      // Locked key `listCollapsed` rejects Alice's mutation with 403 CONFIG_KEY_LOCKED
      const aliceLockedList = await fetch(`${origin}/api/config/user/conversations.ui`, {
        method: 'PUT',
        headers: { cookie: alice.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { listCollapsed: true } }),
      })
      expect(aliceLockedList.status).toBe(403)
      expect((await aliceLockedList.json() as { error: string }).error).toBe('CONFIG_KEY_LOCKED')

      // Verify Alice vs Bob isolation on conversations.ui
      const aliceConvRead = await (await fetch(`${origin}/api/config/layers/conversations.ui`, {
        headers: { cookie: alice.cookie },
      })).json() as {
        effective: Record<string, unknown>
        provenance: Record<string, string>
        locked: Record<string, boolean>
      }
      expect(aliceConvRead.effective.defaultTopCollapsed).toBe(true)
      expect(aliceConvRead.effective.groupMode).toBe('project')
      expect(aliceConvRead.provenance.groupMode).toBe('platform')
      expect(aliceConvRead.effective.showSessionTimeline).toBe(false)
      expect(aliceConvRead.locked.listCollapsed).toBe(true)

      const bobConvRead = await (await fetch(`${origin}/api/config/layers/conversations.ui`, {
        headers: { cookie: bob.cookie },
      })).json() as { effective: Record<string, unknown>; provenance: Record<string, string> }
      expect(bobConvRead.effective.defaultTopCollapsed).toBe(false)
      expect(bobConvRead.effective.defaultBottomCollapsed).toBe(true)
      expect(bobConvRead.effective.groupMode).toBe('model')
      expect(bobConvRead.provenance.groupMode).toBe('user')
      expect(bobConvRead.effective.showSessionTimeline).toBe(true)

      // Alice resets `showSessionTimeline` -> restores platform default (`true`)
      const aliceConvReset = await fetch(`${origin}/api/config/user/conversations.ui/showSessionTimeline`, {
        method: 'DELETE',
        headers: { cookie: alice.cookie, origin },
      })
      expect(aliceConvReset.status).toBe(200)
      const aliceConvResetBody = await aliceConvReset.json() as {
        effective: Record<string, unknown>
        provenance: Record<string, string>
      }
      expect(aliceConvResetBody.effective.showSessionTimeline).toBe(true)
      expect(aliceConvResetBody.provenance.showSessionTimeline).toBe('platform')
    } finally {
      await web.close()
    }
  })
})
