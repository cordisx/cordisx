import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import {
  buildDynamicPermissionCatalog,
  discoverDynamicPermissionCatalog,
} from '../packages/cli/src/cli/manager-permission-catalog.js'
import { ManagerRbacStore } from '../packages/cli/src/cli/manager-rbac-store.js'
import { createManagerRendererGraphSession } from '../packages/cli/src/cli/manager-renderer-graph-session.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { filterShellProjectionByPolicy } from '../packages/cli/src/cli/manager-web-rbac-guard.js'
import { deterministicPluginGraphId } from '../packages/cli/src/independent-manager/plugin-graph-projection.js'
import { evaluateEffectivePermissions, matchPermissionPattern } from '../packages/cli/src/rbac-policy.js'

const RENDERER_ID = 'a'.repeat(64)
const RENDERER_GRANT = 'b'.repeat(64)
const INSTANCE_TOKEN = 'c'.repeat(64)

function createTestOwner(
  homeDir: string,
  calls: { readonly kind: string; readonly op: Record<string, unknown> }[],
): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-rbac-1',
    pid: process.pid,
    processStartedAt: '2026-12-15T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async (operation: unknown) => {
      const op = operation as Record<string, unknown>
      calls.push({ kind: String(op.kind ?? ''), op })
      if (op.kind === 'manager-renderer' && op.action === 'open') {
        return {
          status: 'ok',
          commands: true,
          channels: [
            'plugin-management',
            'platform-tasks',
            'model-services',
            'channel-credentials',
            'permission-policy',
            'desktop-package-config',
          ],
          handle: {
            rendererId: RENDERER_ID,
            grant: RENDERER_GRANT,
            ownerGeneration: 'gen-rbac-1',
          },
        }
      }
      if (op.kind === 'manager-renderer' && op.action === 'call' && op.channel === 'platform-tasks') {
        const parsed = JSON.parse(String(op.payload)) as { requestId?: string }
        return {
          status: 'ok',
          value: { requestId: parsed.requestId ?? 'r1', ok: true, value: { ok: true, value: {} } },
        }
      }
      if (op.kind === 'manager-renderer' && op.action === 'call') {
        return { status: 'ok', value: { ok: true } }
      }
      if (op.kind === 'manager-renderer' && op.action === 'revoke') {
        return { status: 'ok' }
      }
      if (op.kind === 'codex' && op.operation === 'model-services:read') {
        return { status: 'ok', managerSafeWrite: 'cordisx.model-service-safe-write/v1', providers: [] }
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
  readonly policy?: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }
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
    ...(input.policy ? { policy: input.policy } : {}),
  })
  const startRes = await fetch(
    `${input.baseOrigin}/api/auth/providers/mock-oauth/callback?subject=${encodeURIComponent(input.subject)}&name=${
      encodeURIComponent(input.displayName)
    }`,
    { redirect: 'manual' },
  )
  const setCookies = startRes.headers.getSetCookie()
  const authCookie = setCookies.find(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c))?.split(';')[0] ?? ''
  expect(authCookie).toMatch(/^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u)
  return { accountId: created.account.accountId, cookie: authCookie }
}

describe('Extensible RBAC System & Server Security Hardening', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-rbac-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(
      () => ({
        ...config,
        auth: {
          providers: {
            'mock-oauth': { enabled: true },
          },
        },
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('dynamically discovers arbitrary plugins, sub-pages, and custom scopes without hardcoding IDs', async () => {
    const cacheDir = path.join(homeDir, 'state', 'profiles', 'default')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(
      path.join(cacheDir, 'manager-shell-projection-cache.json'),
      JSON.stringify({
        version: 1,
        entries: {
          'acme-analytics': {
            pluginId: 'acme-analytics',
            moduleGeneration: 'gen-1',
            settingsNavigationItems: [
              {
                id: 'acme-analytics:dashboard',
                owner: 'acme-analytics',
                title: 'Analytics Dashboard',
                placement: 'app-rail',
                route: { id: 'dashboard' },
              },
              {
                id: 'acme-analytics:billing-settings',
                owner: 'acme-analytics',
                title: 'Billing Preferences',
                placement: 'settings',
                route: { id: 'billing-settings' },
              },
            ],
            routes: [],
            pages: [{ id: 'dashboard', title: 'Analytics Dashboard' }],
          },
        },
      }),
    )

    const catalog = await discoverDynamicPermissionCatalog({
      homeDir,
      profileId: 'default',
      locale: 'en-US',
    })
    expect(catalog.systemCapabilities.some(c => c.scope === 'host.plugins.manage')).toBe(true)
    expect(catalog.systemCapabilities.some(c => c.scope === 'host.settings.platform')).toBe(true)

    const acme = catalog.plugins.find(p => p.pluginId === 'acme-analytics')
    expect(acme).toBeDefined()
    expect(acme?.accessScope).toBe('plugin:acme-analytics:access')
    expect(acme?.configReadScope).toBe('plugin:acme-analytics:config:read')
    expect(acme?.configWriteScope).toBe('plugin:acme-analytics:config:write')
    expect(acme?.permissionsManageScope).toBe('plugin:acme-analytics:permissions:manage')
    expect(acme?.pages.map(p => p.scope)).toEqual([
      'plugin:acme-analytics:page:dashboard',
      'plugin:acme-analytics:page:billing-settings',
    ])

    // Pure builder also supports plugin-declared custom scopes
    const customCatalog = buildDynamicPermissionCatalog([
      {
        pluginId: 'custom-board',
        title: 'Custom Board',
        pages: [{ pageId: 'kanban', title: 'Kanban' }],
        customScopes: [{ scopeId: 'export-csv', label: 'Export CSV' }],
      },
    ])
    expect(customCatalog.plugins[0]?.customScopes[0]?.scope).toBe('plugin:custom-board:custom:export-csv')
  })

  it('evaluates wildcards, implications, custom roles, and deny-overrides-allow deterministically', async () => {
    expect(matchPermissionPattern('*', 'host.plugins.manage')).toBe(true)
    expect(matchPermissionPattern('plugin:*:access', 'plugin:acme:access')).toBe(true)
    expect(matchPermissionPattern('plugin:acme:*', 'plugin:acme:page:overview')).toBe(true)
    expect(matchPermissionPattern('plugin:acme:*', 'plugin:other:access')).toBe(false)

    // Member with explicit deny on one plugin + one sub-page + explicit allow on one plugin's config
    const policy = evaluateEffectivePermissions({
      roleId: 'member',
      accountPolicy: {
        allow: ['plugin:alpha:config:write'],
        deny: ['plugin:secret-ops:access', 'plugin:acme:page:admin-panel'],
      },
    })

    // Default member cannot manage host endpoints
    expect(policy.can('host.plugins.manage')).toBe(false)
    expect(policy.can('host.models.manage')).toBe(false)
    expect(policy.can('host.channels.manage')).toBe(false)
    expect(policy.can('host.accounts.manage')).toBe(false)
    expect(policy.can('host.settings.platform')).toBe(false)

    // Per-plugin config write implies read for alpha, NOT for beta
    expect(policy.canWritePluginConfig('alpha')).toBe(true)
    expect(policy.canReadPluginConfig('alpha')).toBe(true)
    expect(policy.canReadPluginConfig('beta')).toBe(false)
    expect(policy.canWritePluginConfig('beta')).toBe(false)

    // Deny overrides wildcard plugin:*:access and plugin:*:page:*
    expect(policy.canAccessPlugin('secret-ops')).toBe(false)
    expect(policy.canAccessPluginPage('secret-ops', 'home')).toBe(false)
    expect(policy.canAccessPlugin('acme')).toBe(true)
    expect(policy.canAccessPluginPage('acme', 'dashboard')).toBe(true)
    expect(policy.canAccessPluginPage('acme', 'admin-panel')).toBe(false)

    // Admin is always immutable wildcard `*`, even if someone passes deny overrides
    const adminPolicy = evaluateEffectivePermissions({
      roleId: 'admin',
      accountPolicy: { deny: ['*', 'host.plugins.manage'] },
    })
    expect(adminPolicy.isAdmin).toBe(true)
    expect(adminPolicy.can('host.plugins.manage')).toBe(true)
    expect(adminPolicy.canAccessPlugin('secret-ops')).toBe(true)

    // Persisted custom role store with mode 0600
    const rbacStore = new ManagerRbacStore(homeDir)
    const immutableAttempt = await rbacStore.upsertRole({ id: 'admin', label: 'Hacked', allow: [] })
    expect(immutableAttempt.ok).toBe(false)
    const createdRole = await rbacStore.upsertRole({
      id: 'ops-editor',
      label: 'Ops Editor',
      allow: ['plugin:ops:access', 'plugin:ops:page:*', 'plugin:ops:config:write'],
      deny: ['plugin:ops:page:danger'],
    })
    expect(createdRole.ok).toBe(true)
    const fileStat = await stat(rbacStore.filePath)
    expect(fileStat.mode & 0o777).toBe(0o600)
    const opsPolicy = evaluateEffectivePermissions({
      roleId: 'ops-editor',
      role: createdRole.ok ? createdRole.role : undefined,
    })
    expect(opsPolicy.canAccessPluginPage('ops', 'status')).toBe(true)
    expect(opsPolicy.canAccessPluginPage('ops', 'danger')).toBe(false)
    expect(opsPolicy.canAccessPlugin('other')).toBe(false)
  })

  it('filters plugin graphs & shellProjection server-side for restricted accounts and returns 403 on excluded graph assets', async () => {
    const restrictedPolicy = evaluateEffectivePermissions({
      roleId: 'member',
      accountPolicy: {
        deny: ['plugin:secret-ops:access', 'plugin:acme:page:hidden'],
      },
    })

    const leaseAllowed = '1'.repeat(64)
    const leaseDenied = '2'.repeat(64)
    const graphSession = createManagerRendererGraphSession({
      managerOrigin: 'http://127.0.0.1:19646',
      profileId: 'default',
      generation: 'gen-1',
      rendererId: RENDERER_ID,
      isCurrent: () => true,
      forbiddenSecrets: [INSTANCE_TOKEN],
      isPluginAllowed: pluginId => restrictedPolicy.canAccessPlugin(pluginId),
    })

    const projected = graphSession.projectInitial([
      {
        leaseId: leaseAllowed,
        pluginId: 'acme',
        moduleGeneration: 'acme-1',
        baseUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'3'.repeat(64)}/${leaseAllowed}/`,
        entryUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'3'.repeat(64)}/${leaseAllowed}/module.js`,
        initialStyleUrls: [],
      },
      {
        leaseId: leaseDenied,
        pluginId: 'secret-ops',
        moduleGeneration: 'ops-1',
        baseUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'4'.repeat(64)}/${leaseDenied}/`,
        entryUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'4'.repeat(64)}/${leaseDenied}/module.js`,
        initialStyleUrls: [],
      },
    ])

    expect(projected.map(g => g.pluginId)).toEqual(['acme'])

    // Attempting to fetch the excluded plugin's deterministic graph URL must return 403 FORBIDDEN!
    const deniedGraphId = deterministicPluginGraphId({
      pluginId: 'secret-ops',
      moduleGeneration: 'ops-1',
      relativeEntry: 'module.js',
      relativeInitialStyles: [],
    })
    const deniedAssetRes = await graphSession.resolve({
      method: 'GET',
      target: `/api/renderer/graphs/${deniedGraphId}/module.js`,
    })
    expect(deniedAssetRes.status).toBe(403)
    graphSession.close()

    // ShellProjection filtering removes denied plugins and denied sub-pages
    const filteredShell = filterShellProjectionByPolicy(
      {
        version: 1,
        profileId: 'default',
        settingsNavigationItems: [
          {
            id: 'acme:dashboard',
            owner: 'acme',
            group: 'before-settings',
            navigationGroup: 'other',
            order: 0,
            disabled: false,
            title: 'Dashboard',
            description: '',
            pageTitle: 'Dashboard',
            pageDescription: '',
            icon: 'host:plugins',
            route: { id: 'dashboard' },
          },
          {
            id: 'acme:hidden',
            owner: 'acme',
            group: 'before-settings',
            navigationGroup: 'other',
            order: 1,
            disabled: false,
            title: 'Hidden',
            description: '',
            pageTitle: 'Hidden',
            pageDescription: '',
            icon: 'host:plugins',
            route: { id: 'hidden' },
          },
          {
            id: 'secret-ops:main',
            owner: 'secret-ops',
            group: 'before-settings',
            navigationGroup: 'other',
            order: 2,
            disabled: false,
            title: 'Secret Ops',
            description: '',
            pageTitle: 'Secret Ops',
            pageDescription: '',
            icon: 'host:plugins',
            route: { id: 'main' },
          },
        ],
        routes: [
          {
            id: 'dashboard',
            owner: 'acme',
            qualifiedId: 'acme:dashboard',
            path: '/dashboard',
            outlet: 'manager.content',
            valid: true,
            authorized: true,
          },
          {
            id: 'hidden',
            owner: 'acme',
            qualifiedId: 'acme:hidden',
            path: '/hidden',
            outlet: 'manager.content',
            valid: true,
            authorized: true,
          },
          {
            id: 'main',
            owner: 'secret-ops',
            qualifiedId: 'secret-ops:main',
            path: '/ops',
            outlet: 'manager.content',
            valid: true,
            authorized: true,
          },
        ],
        pages: [
          { id: 'dashboard', owner: 'acme', qualifiedId: 'acme:dashboard' },
          { id: 'hidden', owner: 'acme', qualifiedId: 'acme:hidden' },
          { id: 'main', owner: 'secret-ops', qualifiedId: 'secret-ops:main' },
        ],
        plugins: [
          { id: 'acme', navigationSourceKey: 'k1' },
          { id: 'secret-ops', navigationSourceKey: 'k2' },
        ],
      },
      restrictedPolicy,
    )
    expect(filteredShell?.settingsNavigationItems.map(i => i.id)).toEqual(['acme:dashboard'])
    expect(filteredShell?.plugins?.map(p => p.id)).toEqual(['acme'])
  })

  it('enforces fail-closed 403 on all sensitive endpoints for member/viewer while honoring explicit fine-grained grants', async () => {
    const ownerCalls: { readonly kind: string; readonly op: Record<string, unknown> }[] = []
    const owner = createTestOwner(homeDir, ownerCalls)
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
          subject: url.searchParams.get('subject') ?? 'sub_unknown',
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
      const admin = await mintAccountCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_admin',
        displayName: 'Admin User',
        role: 'admin',
      })
      const member = await mintAccountCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_member',
        displayName: 'Member User',
        role: 'member',
        policy: { allow: ['plugin:alpha:config:write'] },
      })
      const viewer = await mintAccountCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_viewer',
        displayName: 'Viewer User',
        role: 'viewer',
      })

      const post = (cookie: string, pathname: string, body: unknown) =>
        fetch(`${origin}${pathname}`, {
          method: 'POST',
          headers: {
            cookie,
            origin,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        })

      // 1. Member & Viewer receive 403 fail-closed on ALL sensitive management/config/model/credential endpoints
      const forbiddenMemberRequests: [string, unknown][] = [
        ['/api/management', { kind: 'plan', request: { kind: 'disable', pluginId: 'alpha' } }],
        ['/api/plugin-configuration', { action: 'update', pluginId: 'beta', value: {} }],
        ['/api/plugin-configuration', { action: 'read', pluginId: 'beta' }],
        ['/api/permission-review', { expectedRevision: 1, userConfirmed: true, decision: { pluginId: 'beta' } }],
        ['/api/model-services', { providers: [] }],
        ['/api/model-preferences', { defaultProvider: 'openai' }],
        ['/api/channel-credentials', { action: 'view' }],
        ['/api/managed-services', { action: 'list' }],
        ['/api/catalog', { action: 'refresh' }],
      ]
      for (const [pathname, body] of forbiddenMemberRequests) {
        const resM = await post(member.cookie, pathname, body)
        expect(resM.status, `member POST ${pathname} must be 403`).toBe(403)
        const resV = await post(viewer.cookie, pathname, body)
        expect(resV.status, `viewer POST ${pathname} must be 403`).toBe(403)
      }

      // Member also gets 403 on RBAC admin routes
      const memberCatalog = await fetch(`${origin}/api/rbac/catalog`, { headers: { cookie: member.cookie } })
      expect(memberCatalog.status).toBe(403)

      // 2. Fine-grained grant: Member has `plugin:alpha:config:write` -> allowed for `alpha`, still 403 for `beta`!
      const alphaConfigRes = await post(member.cookie, '/api/plugin-configuration', {
        action: 'update',
        pluginId: 'alpha',
        value: { enabled: true },
      })
      expect(alphaConfigRes.status).toBe(200)

      // 3. Admin succeeds on management, model services, RBAC catalog, and live account policy updates
      const adminCatalog = await fetch(`${origin}/api/rbac/catalog`, { headers: { cookie: admin.cookie } })
      expect(adminCatalog.status).toBe(200)
      const adminCatalogJson = await adminCatalog.json() as {
        catalog: { systemCapabilities: unknown[] }
        roles: unknown[]
      }
      expect(adminCatalogJson.catalog.systemCapabilities.length).toBeGreaterThan(5)
      expect(adminCatalogJson.roles.length).toBeGreaterThanOrEqual(3)

      const adminModels = await post(admin.cookie, '/api/model-services', { providers: [] })
      expect(adminModels.status).toBe(200)

      // 4. `/api/auth/me` exposes effective permissions snapshot for client UI filtering
      const meMemberRes = await fetch(`${origin}/api/auth/me`, { headers: { cookie: member.cookie } })
      expect(meMemberRes.status).toBe(200)
      const meMember = await meMemberRes.json() as {
        permissions: { isAdmin: boolean; roleId: string; allow: string[]; capabilities: string[] }
      }
      expect(meMember.permissions.isAdmin).toBe(false)
      expect(meMember.permissions.roleId).toBe('member')
      expect(meMember.permissions.allow).toContain('plugin:alpha:config:write')
      expect(meMember.permissions.capabilities).not.toContain('host.plugins.manage')

      // 5. Admin updates member's policy via PUT /api/accounts/:id/policy -> takes effect immediately!
      const grantRes = await fetch(`${origin}/api/accounts/${encodeURIComponent(member.accountId)}/policy`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          role: 'member',
          policy: { allow: ['host.models.manage'] },
        }),
      })
      expect(grantRes.status).toBe(200)
      const memberModelsNow = await post(member.cookie, '/api/model-services', { providers: [] })
      expect(memberModelsNow.status).toBe(200)
    } finally {
      await web.close()
    }
  })

  it('enforces end-to-end access-request flow, fail-closed pending boundary, admin approve/reject, and onboardingPolicy modes', async () => {
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(
      () => ({
        ...config,
        auth: {
          providers: {
            'mock-oauth': {
              enabled: true,
              autoApproveAdminSubjects: ['sub_preseeded_admin'],
            },
          },
        },
      }),
      { env: { ...process.env, CORDISX_HOME: homeDir } },
    )

    const { AuthProviderRegistry } = await import('../packages/cli/src/cli/manager-auth-providers.js')
    const registry = new AuthProviderRegistry()
    registry.register({
      id: 'mock-oauth',
      label: 'Mock SSO',
      kind: 'oauth2',
      isEnabled: cfg => Boolean(cfg?.enabled),
      buildAuthorizeRedirect: async () => ({ redirectUrl: '/mock' }),
      handleCallback: async (_req, url) => ({
        ok: true,
        identity: {
          providerId: 'mock-oauth',
          subject: url.searchParams.get('subject') ?? 'sub_unknown',
          displayName: url.searchParams.get('name') ?? 'Applicant',
        },
      }),
    })

    const owner = createTestOwner(homeDir, [])
    const web = await startManagerWeb(owner, {
      homeDir,
      authProviderRegistry: registry,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
    })

    try {
      const origin = web.publicListenerOrigin!
      const admin = await mintAccountCookie({
        baseOrigin: origin,
        homeDir,
        subject: 'sub_admin',
        displayName: 'Admin Boss',
        role: 'admin',
      })

      // Unauthenticated GET /access-request redirects cleanly to /login
      const unauthPage = await fetch(`${origin}/access-request`, { redirect: 'manual' })
      expect(unauthPage.status).toBe(303)
      expect(unauthPage.headers.get('location')).toBe('/login')

      // 1. Default onboardingPolicy ('approval'): new SSO user -> 303 /access-request with scoped cookie ONLY
      const cbPending = await fetch(
        `${origin}/api/auth/providers/mock-oauth/callback?subject=sub_alice&name=Alice`,
        { redirect: 'manual' },
      )
      expect(cbPending.status).toBe(303)
      expect(cbPending.headers.get('location')).toBe('/access-request')
      const setCookies = cbPending.headers.getSetCookie()
      const arCookiePair = setCookies.find(c => /^cordisx_access_request_session(?:_[a-z0-9_-]+)?=/u.test(c))
        ?.split(';')[0]
      expect(arCookiePair).toBeTruthy()
      expect(setCookies.some(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c))).toBe(false)

      // Pending user visiting `/` on public listener is redirected to `/access-request`
      const rootRedirect = await fetch(`${origin}/`, {
        headers: { cookie: arCookiePair! },
        redirect: 'manual',
      })
      expect(rootRedirect.status).toBe(303)
      expect(rootRedirect.headers.get('location')).toBe('/access-request')

      // Pending user loads branded `/access-request` shell HTML
      const arHtmlRes = await fetch(`${origin}/access-request`, { headers: { cookie: arCookiePair! } })
      expect(arHtmlRes.status).toBe(200)
      const arHtml = await arHtmlRes.text()
      expect(arHtml).toContain('/manager-access-request.js')
      expect(arHtml).toContain('/manager-host.css')

      // 2. Fail-closed boundary: pending cookie MUST receive 401 on every management/config/RBAC API
      for (const blockedPath of ['/api/accounts', '/api/rbac/catalog', '/api/config/layers/host.ui', '/api/auth/me']) {
        const res = await fetch(`${origin}${blockedPath}`, { headers: { cookie: arCookiePair! } })
        expect(res.status, `pending cookie GET ${blockedPath} must be 401`).toBe(401)
      }

      // 3. Admin enables requireApplicationNote via PUT /api/auth/settings
      const settingsPut = await fetch(`${origin}/api/auth/settings`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          onboardingPolicy: { mode: 'approval', defaultRoleId: 'member', requireApplicationNote: true },
        }),
      })
      expect(settingsPut.status).toBe(200)
      const settingsJson = await settingsPut.json() as {
        onboardingPolicy: { mode: string; defaultRoleId: string; requireApplicationNote: boolean }
      }
      expect(settingsJson.onboardingPolicy).toEqual({
        allowLogin: true,
        allowRegistration: true,
        approvalMode: 'approval',
        mode: 'approval',
        defaultRoleId: 'member',
        requireApplicationNote: true,
      })

      // Empty note rejected when requireApplicationNote=true; requesting 'admin' role rejected
      const emptyNoteRes = await fetch(`${origin}/api/auth/access-request`, {
        method: 'POST',
        headers: { cookie: arCookiePair!, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ note: '   ' }),
      })
      expect(emptyNoteRes.status).toBe(400)

      const adminRoleReq = await fetch(`${origin}/api/auth/access-request`, {
        method: 'POST',
        headers: { cookie: arCookiePair!, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'Need access', requestedRoleId: 'admin' }),
      })
      expect(adminRoleReq.status).toBe(400)

      // Valid access request submission succeeds
      const submitRes = await fetch(`${origin}/api/auth/access-request`, {
        method: 'POST',
        headers: { cookie: arCookiePair!, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ note: '前端研发团队协作', requestedRoleId: 'member' }),
      })
      expect(submitRes.status).toBe(200)
      const submitted = await submitRes.json() as {
        account: { accountId: string; status: string; accessRequest?: { note?: string; requestedRoleId?: string } }
      }
      expect(submitted.account.status).toBe('pending')
      expect(submitted.account.accessRequest?.note).toBe('前端研发团队协作')
      expect(submitted.account.accessRequest?.requestedRoleId).toBe('member')

      // 4. Admin rejects with reason -> user sees rejected state + reason -> user re-applies -> back to pending
      const rejectRes = await fetch(
        `${origin}/api/accounts/${encodeURIComponent(submitted.account.accountId)}/reject`,
        {
          method: 'POST',
          headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({ rejectionReason: '请补充所属业务线信息' }),
        },
      )
      expect(rejectRes.status).toBe(200)

      const statusAfterReject = await fetch(`${origin}/api/auth/access-request`, {
        headers: { cookie: arCookiePair! },
      })
      expect(statusAfterReject.status).toBe(200)
      const rejectedPayload = await statusAfterReject.json() as {
        status: string
        accessRequest?: { rejectionReason?: string }
      }
      expect(rejectedPayload.status).toBe('rejected')
      expect(rejectedPayload.accessRequest?.rejectionReason).toBe('请补充所属业务线信息')

      const reapplyRes = await fetch(`${origin}/api/auth/access-request`, {
        method: 'POST',
        headers: { cookie: arCookiePair!, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ note: '平台基础设施组 · 前端研发', requestedRoleId: 'member' }),
      })
      expect(reapplyRes.status).toBe(200)
      const reapplied = await reapplyRes.json() as {
        status: string
        accessRequest?: { note?: string; rejectionReason?: string }
      }
      expect(reapplied.status).toBe('pending')
      expect(reapplied.accessRequest?.note).toBe('平台基础设施组 · 前端研发')
      expect(reapplied.accessRequest?.rejectionReason).toBeUndefined()

      // 5. Admin approves via /api/auth/accounts/:id/approve -> GET /api/auth/access-request upgrades cookie!
      const approveRes = await fetch(
        `${origin}/api/auth/accounts/${encodeURIComponent(submitted.account.accountId)}/approve`,
        {
          method: 'POST',
          headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({ roleId: 'member' }),
        },
      )
      expect(approveRes.status).toBe(200)

      const upgradeRes = await fetch(`${origin}/api/auth/access-request`, {
        headers: { cookie: arCookiePair! },
      })
      expect(upgradeRes.status).toBe(200)
      const upgradeJson = await upgradeRes.json() as { status: string; activated: boolean; redirectUrl: string }
      expect(upgradeJson.status).toBe('active')
      expect(upgradeJson.activated).toBe(true)
      expect(upgradeJson.redirectUrl).toBe('/')
      const upgradedCookies = upgradeRes.headers.getSetCookie()
      const aliceAuthCookie = upgradedCookies.find(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c))
        ?.split(';')[0]
      expect(aliceAuthCookie).toBeTruthy()
      expect(
        upgradedCookies.some(c =>
          /^cordisx_access_request_session(?:_[a-z0-9_-]+)?=;/u.test(c) || c.includes('Max-Age=0')
        ),
      )
        .toBe(true)

      // Upgraded cookie enters Web Manager cleanly
      const aliceMe = await fetch(`${origin}/api/auth/me`, { headers: { cookie: aliceAuthCookie! } })
      expect(aliceMe.status).toBe(200)

      // 6. onboardingPolicy.mode = 'auto-approve' activates brand-new user with defaultRoleId immediately
      await fetch(`${origin}/api/auth/settings`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          onboardingPolicy: { mode: 'auto-approve', defaultRoleId: 'member', requireApplicationNote: false },
        }),
      })
      const cbAuto = await fetch(
        `${origin}/api/auth/providers/mock-oauth/callback?subject=sub_auto&name=AutoMember`,
        { redirect: 'manual' },
      )
      expect(cbAuto.status).toBe(303)
      expect(cbAuto.headers.get('location')).toBe('/')
      expect(cbAuto.headers.getSetCookie().some(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c))).toBe(true)

      // 7. allowRegistration=false (legacy 'invite-only' compatible): existing active user signs in normally,
      //    brand-new unknown user is rejected with registration_disabled (NEVER creates pending account!),
      //    and pre-seeded admin still auto-activates cleanly!
      await fetch(`${origin}/api/auth/settings`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          onboardingPolicy: {
            allowLogin: true,
            allowRegistration: false,
            approvalMode: 'approval',
            defaultRoleId: 'member',
            requireApplicationNote: false,
          },
        }),
      })
      const cbExistingWhileRegOff = await fetch(
        `${origin}/api/auth/providers/mock-oauth/callback?subject=sub_alice&name=Alice`,
        { redirect: 'manual' },
      )
      expect(cbExistingWhileRegOff.status).toBe(303)
      expect(cbExistingWhileRegOff.headers.get('location')).toBe('/')
      expect(cbExistingWhileRegOff.headers.getSetCookie().some(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c)))
        .toBe(true)

      const cbBlocked = await fetch(
        `${origin}/api/auth/providers/mock-oauth/callback?subject=sub_stranger&name=Stranger`,
        { redirect: 'manual' },
      )
      expect(cbBlocked.status).toBe(303)
      expect(cbBlocked.headers.get('location')).toBe('/login?error=registration_disabled')

      const cbPreseededAdmin = await fetch(
        `${origin}/api/auth/providers/mock-oauth/callback?subject=sub_preseeded_admin&name=PreseededAdmin`,
        { redirect: 'manual' },
      )
      expect(cbPreseededAdmin.status).toBe(303)
      expect(cbPreseededAdmin.headers.get('location')).toBe('/')
      expect(cbPreseededAdmin.headers.getSetCookie().some(c => /^cordisx_auth_session(?:_[a-z0-9_-]+)?=/u.test(c)))
        .toBe(true)

      // 8. allowLogin=false globally pauses ALL external SSO logins (even existing active users) + shows /login notice
      await fetch(`${origin}/api/auth/settings`, {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          onboardingPolicy: {
            allowLogin: false,
            allowRegistration: true,
            approvalMode: 'approval',
            defaultRoleId: 'member',
            requireApplicationNote: false,
          },
        }),
      })
      const loginPausedHtml = await (await fetch(`${origin}/login`)).text()
      expect(loginPausedHtml).toContain('data-login-status="login-disabled"')
      expect(loginPausedHtml).not.toContain('data-auth-provider-button=')

      const startPaused = await fetch(`${origin}/api/auth/providers/mock-oauth/start`, { redirect: 'manual' })
      expect(startPaused.status).toBe(303)
      expect(startPaused.headers.get('location')).toBe('/login?error=login_disabled')

      const cbPausedExisting = await fetch(
        `${origin}/api/auth/providers/mock-oauth/callback?subject=sub_alice&name=Alice`,
        { redirect: 'manual' },
      )
      expect(cbPausedExisting.status).toBe(303)
      expect(cbPausedExisting.headers.get('location')).toBe('/login?error=login_disabled')

      // 9. Account-level live enforcement: disabling Alice immediately rejects her existing cookie on the next request!
      const disableAliceRes = await fetch(
        `${origin}/api/accounts/${encodeURIComponent(submitted.account.accountId)}`,
        {
          method: 'PATCH',
          headers: { cookie: admin.cookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'disabled' }),
        },
      )
      expect(disableAliceRes.status).toBe(200)
      const aliceAfterDisable = await fetch(`${origin}/api/auth/me`, { headers: { cookie: aliceAuthCookie! } })
      expect(aliceAfterDisable.status).toBe(401)
      const aliceErr = await aliceAfterDisable.json() as { error: string }
      expect(aliceErr.error).toBe('ACCOUNT_DISABLED')
    } finally {
      await web.close()
    }
  })
})
