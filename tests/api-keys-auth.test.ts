import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  API_KEY_PREFIX_ADMIN,
  API_KEY_PREFIX_USER,
  ApiKeyStore,
  evaluateApiKeyEffectivePolicy,
  hashApiKey,
  USER_API_KEY_EXCLUDED_ADMIN_SCOPES,
  verifyApiKeyHash,
} from '../packages/cli/src/auth/api-keys.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { evaluateEffectivePermissions } from '../packages/cli/src/rbac-policy.js'

function createTestOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-api-keys-1',
    pid: process.pid,
    processStartedAt: '2026-12-15T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async (operation: unknown) => {
      const op = operation as Record<string, unknown>
      if (op.kind === 'codex' && op.operation === 'model-services:read') {
        return { status: 'ok', managerSafeWrite: 'cordisx.model-service-safe-write/v1', providers: [] }
      }
      if (op.kind === 'codex' && op.operation === 'model-services:save') {
        return { status: 'ok', saved: true }
      }
      return { status: 'ok', ok: true, items: [] }
    },
  }
}

async function mintAccountCookie(input: {
  readonly baseOrigin: string
  readonly homeDir: string
  readonly subject: string
  readonly displayName: string
  readonly role: string
}): Promise<{ readonly accountId: string; readonly cookie: string }> {
  const store = new ManagerAccountStore(input.homeDir)
  const created = await store.upsertExternalLogin({
    providerId: 'mock-oauth',
    subject: input.subject,
    displayName: input.displayName,
    allowSelfRegistration: true,
  })
  await store.updateAccount(created.account.accountId, {
    status: 'active',
    role: input.role,
  })
  const res = await fetch(
    `${input.baseOrigin}/api/auth/providers/mock-oauth/callback?subject=${encodeURIComponent(input.subject)}&name=${
      encodeURIComponent(input.displayName)
    }`,
    { redirect: 'manual' },
  )
  const cookie = res.headers.getSetCookie().find(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c))?.split(';')[0]
    ?? ''
  expect(cookie).toMatch(/^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u)
  return { accountId: created.account.accountId, cookie }
}

describe('Platform Admin & User Personal API Keys (Store, Security Boundary & HTTP Integration)', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-api-keys-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(
      () => ({
        ...config,
        auth: {
          providers: {
            'mock-oauth': { enabled: true, allowSelfRegistration: true },
          },
        },
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('stores only SHA-256 hashes at mode 0600, verifies with timingSafeEqual, and throttles lastUsedAt writes', async () => {
    const store = new ApiKeyStore(homeDir, { lastUsedThrottleMs: 60_000 })
    const created = await store.createKey({
      kind: 'user',
      name: 'Local CLI',
      accountId: 'acc_testuser1234',
      createdByAccountId: 'acc_testuser1234',
      expiresInDays: 30,
      nowMs: 1_700_000_000_000,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    expect(created.rawKey.startsWith(API_KEY_PREFIX_USER)).toBe(true)
    expect(created.key.prefix.startsWith(API_KEY_PREFIX_USER)).toBe(true)
    expect(created.key.prefix.endsWith('…')).toBe(true)
    expect(created.key.expiresAt).toBe(new Date(1_700_000_000_000 + 30 * 86_400_000).toISOString())

    // Persisted file is 0600 and NEVER contains plaintext rawKey
    const fileStats = await stat(store.filePath)
    expect(fileStats.mode & 0o777).toBe(0o600)
    const rawOnDisk = await readFile(store.filePath, 'utf8')
    expect(rawOnDisk).not.toContain(created.rawKey)
    expect(rawOnDisk).toContain(hashApiKey(created.rawKey))
    expect(verifyApiKeyHash(created.rawKey, hashApiKey(created.rawKey))).toBe(true)
    expect(verifyApiKeyHash(`${created.rawKey}x`, hashApiKey(created.rawKey))).toBe(false)

    // Throttled lastUsedAt updates: first call persists, call 10s later is skipped, call 61s later persists
    const first = await store.recordUsage(created.key.id, '127.0.0.1', 1_700_000_001_000)
    expect(first).toBe(true)
    const throttled = await store.recordUsage(created.key.id, '10.0.0.2', 1_700_000_011_000)
    expect(throttled).toBe(false)
    const afterThrottle = await store.getKey(created.key.id)
    expect(afterThrottle?.lastUsedIp).toBe('127.0.0.1')

    const persistedAgain = await store.recordUsage(created.key.id, '10.0.0.3', 1_700_000_062_000)
    expect(persistedAgain).toBe(true)
    const updated = await store.getKey(created.key.id)
    expect(updated?.lastUsedIp).toBe('10.0.0.3')
  })

  it('strictly excludes all platform-admin scopes from user keys even when owner is admin', () => {
    const adminOwnerPolicy = evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })
    const userKeyPolicy = evaluateApiKeyEffectivePolicy(adminOwnerPolicy, {
      kind: 'user',
      scopes: ['*'],
    })

    expect(userKeyPolicy.isAdmin).toBe(false)
    expect(userKeyPolicy.can('host.tasks.write')).toBe(true)
    expect(userKeyPolicy.can('host.usage.read')).toBe(true)
    expect(userKeyPolicy.can('host.shares.manage')).toBe(true)
    for (const adminScope of USER_API_KEY_EXCLUDED_ADMIN_SCOPES) {
      expect(userKeyPolicy.can(adminScope), `user key must exclude ${adminScope}`).toBe(false)
    }
    expect(userKeyPolicy.canWritePluginConfig('demo')).toBe(false)
    expect(userKeyPolicy.canManagePluginPermissions('demo')).toBe(false)

    // Viewer owner cannot escalate via user key
    const viewerPolicy = evaluateEffectivePermissions({ isAdmin: false, roleId: 'viewer' })
    const viewerKeyPolicy = evaluateApiKeyEffectivePolicy(viewerPolicy, {
      kind: 'user',
      scopes: ['host.tasks.write', 'plugin:*:access'],
    })
    expect(viewerKeyPolicy.can('host.tasks.write')).toBe(false)
    expect(viewerKeyPolicy.canAccessPlugin('conversations')).toBe(true)

    // Scoped admin key only grants explicitly listed scopes
    const scopedAdminPolicy = evaluateApiKeyEffectivePolicy(adminOwnerPolicy, {
      kind: 'admin',
      scopes: ['host.models.manage', 'host.usage.read'],
    })
    expect(scopedAdminPolicy.isAdmin).toBe(false)
    expect(scopedAdminPolicy.can('host.models.manage')).toBe(true)
    expect(scopedAdminPolicy.can('host.usage.read')).toBe(true)
    expect(scopedAdminPolicy.can('host.accounts.manage')).toBe(false)
    expect(scopedAdminPolicy.can('host.plugins.manage')).toBe(false)
    expect(scopedAdminPolicy.can('host.mesh.manage')).toBe(false)

    // Wildcard admin key grants full admin
    const fullAdminPolicy = evaluateApiKeyEffectivePolicy(adminOwnerPolicy, {
      kind: 'admin',
      scopes: ['*'],
    })
    expect(fullAdminPolicy.isAdmin).toBe(true)
    expect(fullAdminPolicy.can('host.accounts.manage')).toBe(true)
  })

  it('enforces full REST lifecycle, RBAC boundaries, CSRF-free Bearer/Header auth, and 401 revocation/expiry', async () => {
    const registry = new AuthProviderRegistry()
    registry.register({
      id: 'mock-oauth',
      label: 'Mock OAuth',
      kind: 'oauth2',
      isEnabled: () => true,
      buildAuthorizeRedirect: async () => ({ redirectUrl: '/mock' }),
      handleCallback: async (_req, url) => ({
        ok: true,
        identity: {
          providerId: 'mock-oauth',
          subject: url.searchParams.get('subject') ?? 'unknown',
          displayName: url.searchParams.get('name') ?? 'User',
        },
      }),
    })

    const web = await startManagerWeb(createTestOwner(homeDir), {
      homeDir,
      authProviderRegistry: registry,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
    })

    try {
      const origin = web.publicListenerOrigin!
      const admin = await mintAccountCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'admin-sub',
        displayName: 'Admin Alice',
        role: 'admin',
      })
      const member = await mintAccountCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'member-sub',
        displayName: 'Member Bob',
        role: 'member',
      })

      // 1. Non-admin cannot create admin keys (403) or list ?scope=all (403)
      const forbiddenAdminCreate = await fetch(`${origin}/api/auth/api-keys`, {
        method: 'POST',
        headers: { cookie: member.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'admin', name: 'Sneaky Admin Key', scopes: ['*'] }),
      })
      expect(forbiddenAdminCreate.status).toBe(403)
      expect(await forbiddenAdminCreate.json()).toMatchObject({
        error: 'FORBIDDEN',
        requiredScope: 'host.accounts.manage',
      })

      const forbiddenAudit = await fetch(`${origin}/api/auth/api-keys?scope=all`, {
        headers: { cookie: member.cookie },
      })
      expect(forbiddenAudit.status).toBe(403)

      // 2. Member creates personal key -> rawKey returned ONCE on POST, never on GET
      const memberCreateRes = await fetch(`${origin}/api/auth/api-keys`, {
        method: 'POST',
        headers: { cookie: member.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'user', name: 'Bob CLI', expiresInDays: 30 }),
      })
      expect(memberCreateRes.status).toBe(201)
      const memberCreated = await memberCreateRes.json() as { key: Record<string, unknown>; rawKey: string }
      expect(memberCreated.rawKey.startsWith(API_KEY_PREFIX_USER)).toBe(true)
      expect(memberCreated.key.keyHash).toBeUndefined()

      const memberListRes = await fetch(`${origin}/api/auth/api-keys`, {
        headers: { cookie: member.cookie },
      })
      expect(memberListRes.status).toBe(200)
      const memberList = await memberListRes.json() as { keys: Record<string, unknown>[]; canManageAdminKeys: boolean }
      expect(memberList.canManageAdminKeys).toBe(false)
      expect(memberList.keys).toHaveLength(1)
      expect(memberList.keys[0]?.rawKey).toBeUndefined()
      expect(memberList.keys[0]?.keyHash).toBeUndefined()
      expect(JSON.stringify(memberList)).not.toContain(memberCreated.rawKey)

      // 3. Admin creates BOTH a personal key (`cxk_usr_...`) and a scoped admin key (`cxk_adm_...`)
      const adminPersonalRes = await fetch(`${origin}/api/auth/api-keys`, {
        method: 'POST',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'user', name: 'Alice Personal Skill' }),
      })
      expect(adminPersonalRes.status).toBe(201)
      const adminPersonal = await adminPersonalRes.json() as { key: { id: string }; rawKey: string }
      expect(adminPersonal.rawKey.startsWith(API_KEY_PREFIX_USER)).toBe(true)

      const scopedAdminRes = await fetch(`${origin}/api/auth/api-keys`, {
        method: 'POST',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'admin',
          name: 'CI Model Deployer',
          scopes: ['host.models.manage'],
          expiresInDays: 7,
        }),
      })
      expect(scopedAdminRes.status).toBe(201)
      const scopedAdmin = await scopedAdminRes.json() as { key: { id: string }; rawKey: string }
      expect(scopedAdmin.rawKey.startsWith(API_KEY_PREFIX_ADMIN)).toBe(true)

      const fullAdminRes = await fetch(`${origin}/api/auth/api-keys`, {
        method: 'POST',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'admin', name: 'Root Platform Key', scopes: ['*'] }),
      })
      expect(fullAdminRes.status).toBe(201)
      const fullAdmin = await fullAdminRes.json() as { key: { id: string }; rawKey: string }

      // Admin ?scope=all sees all 4 keys (including member's key)
      const allKeysRes = await fetch(`${origin}/api/auth/api-keys?scope=all`, {
        headers: { cookie: admin.cookie },
      })
      expect(allKeysRes.status).toBe(200)
      const allKeys = await allKeysRes.json() as { keys: unknown[]; canManageAdminKeys: boolean }
      expect(allKeys.canManageAdminKeys).toBe(true)
      expect(allKeys.keys).toHaveLength(4)

      // 4. Admin's personal key (`cxk_usr_...`) accesses personal APIs WITHOUT Origin header,
      //    but gets 403 on ALL platform-admin endpoints!
      const personalMe = await fetch(`${origin}/api/auth/me`, {
        headers: { authorization: `Bearer ${adminPersonal.rawKey}` },
      })
      expect(personalMe.status).toBe(200)

      // Mutating personal user config works without Origin header (non-cookie Bearer skips CSRF check)
      const personalUserCfg = await fetch(`${origin}/api/config/user/host.ui`, {
        method: 'PUT',
        headers: {
          'x-cordisx-api-key': adminPersonal.rawKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ values: { theme: 'dark' } }),
      })
      expect(personalUserCfg.status).toBe(200)

      // Platform-admin routes MUST reject admin's personal `cxk_usr_...` key with 403 + requiredScope!
      const personalAccounts = await fetch(`${origin}/api/accounts`, {
        headers: { authorization: `Bearer ${adminPersonal.rawKey}` },
      })
      expect(personalAccounts.status).toBe(403)
      expect(await personalAccounts.json()).toMatchObject({
        error: 'FORBIDDEN',
        requiredScope: 'host.accounts.manage',
      })

      const personalPlatformCfg = await fetch(`${origin}/api/config/platform/host.ui`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${adminPersonal.rawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ values: { theme: 'light' } }),
      })
      expect(personalPlatformCfg.status).toBe(403)
      expect(await personalPlatformCfg.json()).toMatchObject({
        error: 'FORBIDDEN',
        requiredScope: 'host.settings.platform',
      })

      const personalModelWrite = await fetch(`${origin}/api/model-services`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminPersonal.rawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ providers: [] }),
      })
      expect(personalModelWrite.status).toBe(403)
      expect(await personalModelWrite.json()).toMatchObject({
        error: 'FORBIDDEN',
        requiredScope: 'host.models.manage',
      })

      // 5. Scoped admin key (`host.models.manage`) succeeds on `/api/model-services`, fails 403 on `/api/accounts` & `/api/management`
      const scopedModelWrite = await fetch(`${origin}/api/model-services`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${scopedAdmin.rawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ providers: [] }),
      })
      expect(scopedModelWrite.status).toBe(200)

      const scopedAccounts = await fetch(`${origin}/api/accounts`, {
        headers: { 'x-cordisx-api-key': scopedAdmin.rawKey },
      })
      expect(scopedAccounts.status).toBe(403)
      expect(await scopedAccounts.json()).toMatchObject({
        error: 'FORBIDDEN',
        requiredScope: 'host.accounts.manage',
      })

      const scopedManagement = await fetch(`${origin}/api/management`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${scopedAdmin.rawKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ kind: 'plan', request: { kind: 'install' } }),
      })
      expect(scopedManagement.status).toBe(403)
      expect(await scopedManagement.json()).toMatchObject({
        error: 'FORBIDDEN',
        requiredScope: 'host.plugins.manage',
      })

      // 6. Full admin key (`*`) succeeds on `/api/accounts` and `/api/config/platform/host.ui`
      const fullAccounts = await fetch(`${origin}/api/accounts`, {
        headers: { authorization: `Bearer ${fullAdmin.rawKey}` },
      })
      expect(fullAccounts.status).toBe(200)

      // 7. Disable -> 401 API_KEY_REVOKED; Re-enable -> 200; Delete -> permanent 401 API_KEY_REVOKED
      const disableRes = await fetch(`${origin}/api/auth/api-keys/${encodeURIComponent(scopedAdmin.key.id)}`, {
        method: 'PATCH',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false, name: 'CI Model Deployer (Paused)' }),
      })
      expect(disableRes.status).toBe(200)

      const disabledCall = await fetch(`${origin}/api/auth/me`, {
        headers: { authorization: `Bearer ${scopedAdmin.rawKey}` },
      })
      expect(disabledCall.status).toBe(401)
      expect(await disabledCall.json()).toEqual({ error: 'API_KEY_REVOKED' })

      const reenableRes = await fetch(`${origin}/api/auth/api-keys/${encodeURIComponent(scopedAdmin.key.id)}`, {
        method: 'PATCH',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
      expect(reenableRes.status).toBe(200)

      const reenabledCall = await fetch(`${origin}/api/auth/me`, {
        headers: { authorization: `Bearer ${scopedAdmin.rawKey}` },
      })
      expect(reenabledCall.status).toBe(200)

      const deleteRes = await fetch(`${origin}/api/auth/api-keys/${encodeURIComponent(scopedAdmin.key.id)}`, {
        method: 'DELETE',
        headers: { cookie: admin.cookie, origin },
      })
      expect(deleteRes.status).toBe(200)

      const revokedCall = await fetch(`${origin}/api/auth/me`, {
        headers: { authorization: `Bearer ${scopedAdmin.rawKey}` },
      })
      expect(revokedCall.status).toBe(401)
      expect(await revokedCall.json()).toEqual({ error: 'API_KEY_REVOKED' })

      // 8. Invalid key -> 401 API_KEY_INVALID
      const invalidCall = await fetch(`${origin}/api/auth/me`, {
        headers: { authorization: 'Bearer cxk_usr_invalid_nonexistent_token_00000000000000000000' },
      })
      expect(invalidCall.status).toBe(401)
      expect(await invalidCall.json()).toEqual({ error: 'API_KEY_INVALID' })

      // 9. Expired key -> 401 API_KEY_EXPIRED
      const directStore = new ApiKeyStore(homeDir)
      const expiredCreated = await directStore.createKey({
        kind: 'user',
        name: 'Already Expired Key',
        accountId: member.accountId,
        createdByAccountId: member.accountId,
        expiresInDays: 1,
        nowMs: Date.now() - 5 * 86_400_000,
      })
      expect(expiredCreated.ok).toBe(true)
      if (expiredCreated.ok) {
        const expiredCall = await fetch(`${origin}/api/auth/me`, {
          headers: { authorization: `Bearer ${expiredCreated.rawKey}` },
        })
        expect(expiredCall.status).toBe(401)
        expect(await expiredCall.json()).toEqual({ error: 'API_KEY_EXPIRED' })
      }

      // 10. Owner account disabled -> member's active key immediately returns 401 API_KEY_REVOKED
      const memberOkBeforeDisable = await fetch(`${origin}/api/auth/me`, {
        headers: { authorization: `Bearer ${memberCreated.rawKey}` },
      })
      expect(memberOkBeforeDisable.status).toBe(200)

      const disableAccountRes = await fetch(`${origin}/api/accounts/${encodeURIComponent(member.accountId)}`, {
        method: 'PATCH',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'disabled' }),
      })
      expect(disableAccountRes.status).toBe(200)

      const memberAfterAccountDisable = await fetch(`${origin}/api/auth/me`, {
        headers: { authorization: `Bearer ${memberCreated.rawKey}` },
      })
      expect(memberAfterAccountDisable.status).toBe(401)
      expect(await memberAfterAccountDisable.json()).toEqual({ error: 'API_KEY_REVOKED' })
    } finally {
      await web.close()
    }
  })
})
