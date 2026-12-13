import { mkdtemp, rm, stat } from 'node:fs/promises'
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
  evaluateGuestRendererBinding,
  filterGuestTaskListResponse,
  GUEST_ALLOWED_PLUGIN_IDS,
  isGuestStreamSubscriptionAllowed,
  type ManagerPrincipal,
} from '../packages/cli/src/cli/manager-auth-principal.js'
import { createManagerRendererGraphSession } from '../packages/cli/src/cli/manager-renderer-graph-session.js'
import { ManagerShareStore } from '../packages/cli/src/cli/manager-share-store.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import {
  createFeishuAuthProvider,
  readChannelFeishuAppCredentials,
} from '../packages/cli/src/cli/auth-providers/feishu-auth-provider.js'
import { createServiceRendererBootstrapChannel } from '../packages/cli/src/cli/service-renderer-bootstrap-channel.js'
import { validateServiceRendererGraphs } from '../packages/cli/src/cli/service-renderer-projection.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { executeShareCommand } from '../packages/cli/src/cli/share-command.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import {
  CORDISX_STREAM_AUTH_PREFIX,
  CORDISX_STREAM_PATHNAME,
  CORDISX_STREAM_SUBPROTOCOL,
} from '../packages/cli/src/platform-task-stream.js'

const RENDERER_ID = 'a'.repeat(64)
const RENDERER_GRANT = 'b'.repeat(64)
const INSTANCE_TOKEN = 'c'.repeat(64)

function extractCookieValue(setCookieHeaders: readonly string[], name: string): string | undefined {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0]?.trim() ?? ''
    if (first.startsWith(`${name}=`)) return first.slice(name.length + 1)
  }
  return undefined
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
          channels: ['plugin-management', 'platform-tasks', 'model-services', 'channel-credentials'],
          handle: {
            rendererId: RENDERER_ID,
            grant: RENDERER_GRANT,
            ownerGeneration: 'gen-1',
          },
        }
      }
      if (op.kind === 'manager-renderer' && op.action === 'call' && op.channel === 'platform-tasks') {
        const parsed = JSON.parse(String(op.payload)) as { requestId: string; operation?: string }
        if (parsed.operation === 'list') {
          return {
            status: 'ok',
            value: {
              requestId: parsed.requestId,
              ok: true,
              value: {
                ok: true,
                value: {
                  nextCursor: 'cursor-leak',
                  tasks: [
                    { session: { providerId: 'codex', remoteSessionId: 'sess-target' }, title: 'Shared Session' },
                    { session: { providerId: 'codex', remoteSessionId: 'sess-secret' }, title: 'Private Session' },
                  ],
                },
              },
            },
          }
        }
        return {
          status: 'ok',
          value: {
            requestId: parsed.requestId,
            ok: true,
            value: { ok: true, value: { turns: [{ id: 'turn-1' }] } },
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

describe('Host Account System, Feishu OAuth, LAN Security & Anonymous Share Links', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-auth-shares-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('parses HomeConfig.webAccess and generic HomeConfig.auth.providers cleanly', () => {
    const base = createDefaultHomeConfig()
    const parsed = parseHomeConfig({
      ...base,
      webAccess: {
        enabled: true,
        bindHost: '0.0.0.0',
        port: 19646,
        publicOrigin: 'http://10.37.51.228:19646',
      },
      auth: {
        providers: {
          feishu: {
            enabled: true,
            useChannelFeishuApp: true,
            autoApproveAdminSubjects: ['ou_admin_1'],
            bootstrapFirstAdmin: false,
            allowSelfRegistration: true,
          },
          github: {
            enabled: false,
            clientId: 'gh_client_123',
          },
        },
      },
    })
    expect(parsed.webAccess?.publicOrigin).toBe('http://10.37.51.228:19646')
    expect(parsed.auth?.providers?.feishu?.autoApproveAdminSubjects).toEqual(['ou_admin_1'])
    expect(parsed.auth?.providers?.github?.clientId).toBe('gh_client_123')
  })

  it('enforces guest plugin graph allowlist (conversations only) and task scope filtering', () => {
    const leaseA = '1'.repeat(64)
    const leaseB = '2'.repeat(64)
    const graphSession = createManagerRendererGraphSession({
      managerOrigin: 'http://127.0.0.1:19646',
      profileId: 'default',
      generation: 'gen-1',
      rendererId: RENDERER_ID,
      isCurrent: () => true,
      forbiddenSecrets: [INSTANCE_TOKEN],
      allowedPluginIds: GUEST_ALLOWED_PLUGIN_IDS,
    })
    const projected = graphSession.projectInitial([
      {
        leaseId: leaseA,
        pluginId: 'conversations',
        moduleGeneration: 'conv-1',
        baseUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'3'.repeat(64)}/${leaseA}/`,
        entryUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'3'.repeat(64)}/${leaseA}/module.js`,
        initialStyleUrls: [],
      },
      {
        leaseId: leaseB,
        pluginId: 'channel',
        moduleGeneration: 'chan-1',
        baseUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'4'.repeat(64)}/${leaseB}/`,
        entryUrl: `http://127.0.0.1:45123/cordisx-plugin-artifacts/${'4'.repeat(64)}/${leaseB}/module.js`,
        initialStyleUrls: [],
      },
    ])
    expect(projected.map(item => item.pluginId)).toEqual(['conversations'])
    graphSession.close()

    const guest: ManagerPrincipal = {
      kind: 'guest',
      shareId: 'share_1234567890123456',
      role: 'viewer',
      scope: { kind: 'session', providerId: 'codex', remoteSessionId: 'sess-1', allowLiveStream: true },
    }
    expect(evaluateGuestRendererBinding(guest, 'model-services', '{}').allowed).toBe(false)
    expect(evaluateGuestRendererBinding(guest, 'platform-tasks', JSON.stringify({ operation: 'create' })).allowed).toBe(
      false,
    )
    expect(evaluateGuestRendererBinding(guest, 'platform-tasks', JSON.stringify({ operation: 'submit' })).allowed).toBe(
      false,
    )
    expect(evaluateGuestRendererBinding(guest, 'platform-tasks', JSON.stringify({ operation: 'models' })).allowed).toBe(
      false,
    )
    expect(
      evaluateGuestRendererBinding(
        guest,
        'platform-tasks',
        JSON.stringify({ operation: 'read', input: { session: { providerId: 'codex', remoteSessionId: 'other' } } }),
      ).allowed,
    ).toBe(false)
    expect(
      evaluateGuestRendererBinding(
        guest,
        'platform-tasks',
        JSON.stringify({ operation: 'read', input: { session: { providerId: 'codex', remoteSessionId: 'sess-1' } } }),
      ).allowed,
    ).toBe(true)

    const filtered = filterGuestTaskListResponse(guest, {
      ok: true,
      value: {
        ok: true,
        value: {
          nextCursor: 'secret-cursor',
          tasks: [
            { session: { providerId: 'codex', remoteSessionId: 'sess-1' } },
            { session: { providerId: 'codex', remoteSessionId: 'sess-2' } },
          ],
        },
      },
    }) as { value: { value: { tasks: unknown[]; nextCursor?: string } } }
    expect(filtered.value.value.tasks).toHaveLength(1)
    expect(filtered.value.value.nextCursor).toBeUndefined()

    expect(isGuestStreamSubscriptionAllowed(guest, { browserSessionId: 's1', kind: 'status' })).toBe(false)
    expect(
      isGuestStreamSubscriptionAllowed(guest, {
        browserSessionId: 's1',
        kind: 'session',
        target: { providerId: 'codex', sessionId: 'other' },
      }),
    ).toBe(false)
    expect(
      isGuestStreamSubscriptionAllowed(guest, {
        browserSessionId: 's1',
        kind: 'session',
        target: { providerId: 'codex', sessionId: 'sess-1' },
      }),
    ).toBe(true)
  })

  it('enforces guest fail-closed routes, token-to-cookie redemption, share revocation + WS eviction, and non-loopback direct rejection', async () => {
    const hub = new SessionRealtimeHub()
    const owner = createFakeOwner(homeDir)
    const web = await startManagerWeb(owner, {
      homeDir,
      realtimeHub: hub,
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-13T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      webAccess: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: 0,
      },
    })

    try {
      // 1. Loopback direct session succeeds as owner
      const ownerSessionRes = await fetch(`${web.localOrigin}/api/session`, {
        method: 'POST',
        headers: { origin: web.localOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      expect(ownerSessionRes.status).toBe(200)
      const { token: ownerToken } = await ownerSessionRes.json() as { token: string }

      // 2. Public/LAN listener redirects unauthenticated page navigations to /login and rejects direct: true with 403!
      expect(web.publicListenerOrigin).toBeTruthy()
      const unauthLanPage = await fetch(`${web.publicListenerOrigin}/`, { redirect: 'manual' })
      expect(unauthLanPage.status).toBe(303)
      expect(unauthLanPage.headers.get('location')).toBe('/login')

      const publicDirectRes = await fetch(`${web.publicListenerOrigin}/api/session`, {
        method: 'POST',
        headers: { origin: web.publicListenerOrigin!, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      expect(publicDirectRes.status).toBe(403)
      expect(await publicDirectRes.json()).toEqual({ error: 'DIRECT_SESSION_FORBIDDEN' })

      // 3. Owner creates an anonymous share link via POST /api/shares
      const createShareRes = await fetch(`${web.localOrigin}/api/shares`, {
        method: 'POST',
        headers: {
          origin: web.localOrigin,
          authorization: `Bearer ${ownerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerId: 'codex',
          remoteSessionId: 'sess-target',
          title: 'Demo Shared Chat',
          ttlSeconds: 3600,
          allowLiveStream: true,
        }),
      })
      expect(createShareRes.status).toBe(201)
      const created = await createShareRes.json() as {
        share: { shareId: string; token?: string; tokenHash?: string }
        url: string
      }
      expect(created.share.token).toBeUndefined()
      expect(created.share.tokenHash).toBeUndefined()
      const shareToken = new URL(created.url).pathname.slice('/s/'.length)
      expect(shareToken.length).toBeGreaterThanOrEqual(32)

      // Verify shares.json permissions are 0600 and raw token is not persisted
      const storeStat = await stat(path.join(homeDir, 'shares.json'))
      expect(storeStat.mode & 0o777).toBe(0o600)

      // GET /api/shares never exposes raw token or tokenHash
      const listSharesRes = await fetch(`${web.localOrigin}/api/shares?providerId=codex&remoteSessionId=sess-target`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      })
      expect(listSharesRes.status).toBe(200)
      const listed = await listSharesRes.json() as { shares: Record<string, unknown>[] }
      expect(listed.shares).toHaveLength(1)
      expect(listed.shares[0]!.token).toBeUndefined()
      expect(listed.shares[0]!.tokenHash).toBeUndefined()

      // 4. Guest redeems GET /s/:token -> 303 /share/:shareId with HttpOnly cookie + no-referrer + no-store
      const redeemRes = await fetch(`${web.publicListenerOrigin}/s/${shareToken}`, {
        redirect: 'manual',
        headers: { 'x-forwarded-proto': 'https' },
      })
      expect(redeemRes.status).toBe(303)
      expect(redeemRes.headers.get('location')).toBe(`/share/${created.share.shareId}`)
      expect(redeemRes.headers.get('referrer-policy')).toBe('no-referrer')
      expect(redeemRes.headers.get('cache-control')).toBe('no-store')
      const setCookies = redeemRes.headers.getSetCookie()
      const guestCookieHeader = setCookies.find(item => item.startsWith('cordisx_auth_session=')) ?? ''
      expect(guestCookieHeader).toContain('HttpOnly')
      expect(guestCookieHeader).toContain('SameSite=Lax')
      expect(guestCookieHeader).toContain('Secure')
      const guestToken = extractCookieValue(setCookies, 'cordisx_auth_session')!
      expect(guestToken).toMatch(/^[a-f0-9]{64}$/u)

      // 5. GET /share/:shareId without cookie -> 401; with cookie -> 200 HTML with embedded principal
      const noCookieSharePage = await fetch(`${web.publicListenerOrigin}/share/${created.share.shareId}`)
      expect(noCookieSharePage.status).toBe(401)

      const guestSharePage = await fetch(`${web.publicListenerOrigin}/share/${created.share.shareId}`, {
        headers: { cookie: `cordisx_auth_session=${guestToken}` },
      })
      expect(guestSharePage.status).toBe(200)
      const html = await guestSharePage.text()
      expect(html).toContain('id="cordisx-session-principal"')
      expect(html).toContain('"mode":"guest-readonly"')

      // Cookie-backed plain-HTTP LAN session exchange (`POST /api/session { cookie: true }`) works without Bearer
      const cookieExchangeRes = await fetch(`${web.publicListenerOrigin}/api/session`, {
        method: 'POST',
        headers: {
          origin: web.publicListenerOrigin!,
          cookie: `cordisx_auth_session=${guestToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cookie: true }),
      })
      expect(cookieExchangeRes.status).toBe(200)
      expect(await cookieExchangeRes.json()).toEqual({ token: guestToken })

      // 6. Guest fail-closed check on all sensitive /api/* routes
      const forbiddenRoutes: Array<[string, string]> = [
        ['POST', '/api/channel-credentials'],
        ['POST', '/api/managed-services'],
        ['POST', '/api/model-services'],
        ['GET', '/api/model-preferences'],
        ['POST', '/api/plugin-configuration'],
        ['POST', '/api/catalog'],
        ['POST', '/api/permission-review'],
        ['POST', '/api/management'],
        ['GET', '/api/shares'],
        ['POST', '/api/shares'],
        ['GET', '/api/accounts'],
        ['GET', '/api/auth/settings'],
        ['POST', '/api/renderer/shell-cache'],
      ]
      for (const [method, routePath] of forbiddenRoutes) {
        const res = await fetch(`${web.localOrigin}${routePath}`, {
          method,
          headers: {
            origin: web.localOrigin,
            authorization: `Bearer ${guestToken}`,
            ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
          },
          ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
        })
        expect(res.status, `${method} ${routePath} should be 403 for guest`).toBe(403)
      }

      // Guest /api/state returns minimal restricted projection
      const guestStateRes = await fetch(`${web.localOrigin}/api/state`, {
        headers: { authorization: `Bearer ${guestToken}` },
      })
      expect(guestStateRes.status).toBe(200)
      const guestState = await guestStateRes.json() as {
        principal: { mode: string; canManageShares: boolean }
        management: { status: string }
      }
      expect(guestState.principal.mode).toBe('guest-readonly')
      expect(guestState.principal.canManageShares).toBe(false)
      expect(guestState.management.status).toBe('restricted')

      // Guest opens renderer & tests platform-tasks RPC scoping
      const guestOpenRes = await fetch(`${web.localOrigin}/api/renderer/open`, {
        method: 'POST',
        headers: {
          origin: web.localOrigin,
          authorization: `Bearer ${guestToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      })
      expect(guestOpenRes.status).toBe(200)
      const guestOpened = await guestOpenRes.json() as { principal: { mode: string }; channels: string[] }
      expect(guestOpened.principal.mode).toBe('guest-readonly')
      expect(guestOpened.channels).not.toContain('channel-credentials')
      expect(guestOpened.channels).not.toContain('model-services')

      // Cross-session read -> 403
      const crossReadRes = await fetch(`${web.localOrigin}/api/renderer/binding`, {
        method: 'POST',
        headers: {
          origin: web.localOrigin,
          authorization: `Bearer ${guestToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          channel: 'platform-tasks',
          payload: JSON.stringify({
            requestId: 'r1',
            operation: 'read',
            input: { session: { providerId: 'codex', remoteSessionId: 'sess-secret' } },
          }),
        }),
      })
      expect(crossReadRes.status).toBe(403)

      // Matching-session read -> 200
      const okReadRes = await fetch(`${web.localOrigin}/api/renderer/binding`, {
        method: 'POST',
        headers: {
          origin: web.localOrigin,
          authorization: `Bearer ${guestToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          channel: 'platform-tasks',
          payload: JSON.stringify({
            requestId: 'r2',
            operation: 'read',
            input: { session: { providerId: 'codex', remoteSessionId: 'sess-target' } },
          }),
        }),
      })
      expect(okReadRes.status).toBe(200)

      // List returns ONLY the single shared session
      const listRes = await fetch(`${web.localOrigin}/api/renderer/binding`, {
        method: 'POST',
        headers: {
          origin: web.localOrigin,
          authorization: `Bearer ${guestToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          channel: 'platform-tasks',
          payload: JSON.stringify({ requestId: 'r3', operation: 'list', input: {} }),
        }),
      })
      expect(listRes.status).toBe(200)
      const listBody = await listRes.json() as {
        value: { value: { tasks: Array<{ session: { remoteSessionId: string } }> } }
      }
      expect(listBody.value.value.tasks.map(t => t.session.remoteSessionId)).toEqual(['sess-target'])

      // 7. Guest WS stream subscribes to scoped session; revoking share immediately evicts WS + session!
      const wsUrl = `${web.localOrigin.replace('http://', 'ws://')}${CORDISX_STREAM_PATHNAME}`
      const ws = new WebSocket(wsUrl, [CORDISX_STREAM_SUBPROTOCOL, `${CORDISX_STREAM_AUTH_PREFIX}${guestToken}`], {
        origin: web.localOrigin,
      })
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })
      const closedPromise = new Promise<number>(resolve => {
        ws.once('close', code => resolve(code))
      })

      // Revoke share via DELETE /api/shares/:shareId
      const revokeRes = await fetch(`${web.localOrigin}/api/shares/${created.share.shareId}`, {
        method: 'DELETE',
        headers: { origin: web.localOrigin, authorization: `Bearer ${ownerToken}` },
      })
      expect(revokeRes.status).toBe(200)
      expect(await revokeRes.json()).toEqual({ revoked: true, shareId: created.share.shareId })

      const wsCloseCode = await closedPromise
      expect(wsCloseCode).toBe(4001)

      // Evicted guest token is now 401
      const afterRevokeRes = await fetch(`${web.localOrigin}/api/state`, {
        headers: { authorization: `Bearer ${guestToken}` },
      })
      expect(afterRevokeRes.status).toBe(401)

      // Redeeming revoked link returns 410
      const redeemRevokedRes = await fetch(`${web.publicListenerOrigin}/s/${shareToken}`, { redirect: 'manual' })
      expect(redeemRevokedRes.status).toBe(410)

      // Unknown link returns 404
      const redeemMissingRes = await fetch(`${web.publicListenerOrigin}/s/${'x'.repeat(43)}`, { redirect: 'manual' })
      expect(redeemMissingRes.status).toBe(404)
    } finally {
      await web.close()
    }
  })

  it('supports pluggable AuthProviderRegistry, generic /api/auth/providers/:id/{start,callback}, pending approval, and zero-provider /login', async () => {
    const emptyWeb = await startManagerWeb(createFakeOwner(homeDir), { homeDir })
    try {
      const emptyLoginRes = await fetch(`${emptyWeb.localOrigin}/login`)
      expect(emptyLoginRes.status).toBe(200)
      const emptyHtml = await emptyLoginRes.text()
      expect(emptyHtml).toContain('data-auth-providers-empty="true"')
      expect(emptyHtml).not.toContain('使用 飞书 登录')
    } finally {
      await emptyWeb.close()
    }

    const config = parseHomeConfig({
      ...createDefaultHomeConfig(),
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      auth: {
        providers: {
          feishu: {
            enabled: true,
            useChannelFeishuApp: false,
            appId: 'cli_test_app',
            appSecretEnv: 'TEST_FEISHU_SECRET',
            autoApproveAdminSubjects: ['ou_admin_boss'],
            allowSelfRegistration: true,
          },
          'custom-oidc': {
            enabled: true,
          },
        },
      },
    })
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })

    const registry = new AuthProviderRegistry()
    registry.register(createFeishuAuthProvider())
    registry.register({
      id: 'custom-oidc',
      label: '企业 SSO',
      kind: 'oidc',
      isEnabled: cfg => cfg?.enabled === true,
      describeConfig: (_cfg, ctx) => ({
        configured: true,
        callbackUrl: `${ctx.publicOrigin}/api/auth/providers/custom-oidc/callback`,
      }),
      buildAuthorizeRedirect: async () => ({ redirectUrl: 'https://sso.example.test/authorize' }),
      handleCallback: async () => ({
        ok: true,
        identity: { providerId: 'custom-oidc', subject: 'sso-user-1', displayName: 'SSO User' },
      }),
    })

    let mockUser = { open_id: 'ou_visitor_1', union_id: 'on_1', name: 'Alice', tenant_key: 'tk_1' }
    const authProviderFetch = async (url: string): Promise<Response> => {
      if (url.endsWith('/open-apis/auth/v3/app_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, app_access_token: 'app-tok' }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/oidc/access_token')) {
        return new Response(JSON.stringify({ code: 0, data: { access_token: 'user-tok' } }), { status: 200 })
      }
      if (url.endsWith('/open-apis/authen/v1/user_info')) {
        return new Response(JSON.stringify({ code: 0, data: mockUser }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const web = await startManagerWeb(createFakeOwner(homeDir), {
      homeDir,
      authProviderRegistry: registry,
      authProviderFetch,
      env: { ...process.env, CORDISX_HOME: homeDir, TEST_FEISHU_SECRET: 'secret-123' },
    })

    try {
      // GET /api/auth/providers lists all registered providers generically
      const providersRes = await fetch(`${web.localOrigin}/api/auth/providers`)
      expect(providersRes.status).toBe(200)
      const providersBody = await providersRes.json() as { providers: Array<{ id: string; enabled: boolean }> }
      expect(providersBody.providers.map(p => p.id)).toEqual(['feishu', 'custom-oidc'])

      // GET /login dynamically renders buttons for BOTH enabled providers
      const loginRes = await fetch(`${web.localOrigin}/login`)
      expect(loginRes.status).toBe(200)
      const loginHtml = await loginRes.text()
      expect(loginHtml).toContain('data-auth-provider-button="feishu"')
      expect(loginHtml).toContain('data-auth-provider-button="custom-oidc"')
      expect(loginHtml).toContain('使用 企业 SSO 登录 / 注册')

      // Start Feishu OAuth via generic /api/auth/providers/feishu/start
      const startRes = await fetch(`${web.localOrigin}/api/auth/providers/feishu/start`, { redirect: 'manual' })
      expect(startRes.status).toBe(303)
      const authorizeLoc = new URL(startRes.headers.get('location')!)
      expect(authorizeLoc.pathname).toBe('/open-apis/authen/v1/authorize')
      expect(authorizeLoc.searchParams.get('app_id')).toBe('cli_test_app')
      const state = authorizeLoc.searchParams.get('state')!
      const stateCookie = extractCookieValue(startRes.headers.getSetCookie(), 'cordisx_auth_state_feishu')!
      expect(stateCookie).toBe(state)

      // Mismatched CSRF state -> rejected
      const badStateRes = await fetch(`${web.localOrigin}/api/auth/providers/feishu/callback?code=c1&state=wrong`, {
        redirect: 'manual',
        headers: { cookie: `cordisx_auth_state_feishu=${stateCookie}` },
      })
      expect(badStateRes.status).toBe(303)
      expect(badStateRes.headers.get('location')).toBe('/login?error=invalid_state')

      // New non-allowlisted visitor -> pending approval (NEVER auto-admin!)
      const pendingRes = await fetch(`${web.localOrigin}/api/auth/providers/feishu/callback?code=c1&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: `cordisx_auth_state_feishu=${stateCookie}` },
      })
      expect(pendingRes.status).toBe(303)
      expect(pendingRes.headers.get('location')).toBe('/login?status=pending')

      // Allowlisted admin logs in immediately -> gets admin session cookie & 303 /manager/
      mockUser = { open_id: 'ou_admin_boss', union_id: 'on_boss', name: 'Boss', tenant_key: 'tk_1' }
      const adminCb = await fetch(`${web.localOrigin}/api/auth/providers/feishu/callback?code=c2&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: `cordisx_auth_state_feishu=${stateCookie}` },
      })
      expect(adminCb.status).toBe(303)
      expect(adminCb.headers.get('location')).toBe('/manager/')
      const adminToken = extractCookieValue(adminCb.headers.getSetCookie(), 'cordisx_auth_session')!
      expect(adminToken).toMatch(/^[a-f0-9]{64}$/u)

      // Admin lists accounts (generic identities array!) and approves Alice as member
      const listAccRes = await fetch(`${web.localOrigin}/api/accounts`, {
        headers: { cookie: `cordisx_auth_session=${adminToken}` },
      })
      expect(listAccRes.status).toBe(200)
      const { accounts } = await listAccRes.json() as {
        accounts: Array<{
          accountId: string
          displayName: string
          status: string
          identities: Array<{ providerId: string; subject: string }>
        }>
      }
      const alice = accounts.find(a => a.displayName === 'Alice')!
      expect(alice.status).toBe('pending')
      expect(alice.identities).toEqual([
        expect.objectContaining({ providerId: 'feishu', subject: 'ou_visitor_1' }),
      ])

      const approveRes = await fetch(`${web.localOrigin}/api/accounts/${alice.accountId}`, {
        method: 'PATCH',
        headers: {
          origin: web.localOrigin,
          cookie: `cordisx_auth_session=${adminToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ status: 'active', role: 'member' }),
      })
      expect(approveRes.status).toBe(200)

      // Now Alice logs in via generic provider route -> 303 /manager/ as member
      mockUser = { open_id: 'ou_visitor_1', union_id: 'on_1', name: 'Alice', tenant_key: 'tk_1' }
      const aliceCb = await fetch(`${web.localOrigin}/api/auth/providers/feishu/callback?code=c3&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: `cordisx_auth_state_feishu=${stateCookie}` },
      })
      expect(aliceCb.status).toBe(303)
      expect(aliceCb.headers.get('location')).toBe('/manager/')
      const aliceToken = extractCookieValue(aliceCb.headers.getSetCookie(), 'cordisx_auth_session')!
      expect(aliceToken).toMatch(/^[a-f0-9]{64}$/u)

      // Member cannot manage accounts (403)
      const memberAccountsRes = await fetch(`${web.localOrigin}/api/accounts`, {
        headers: { cookie: `cordisx_auth_session=${aliceToken}` },
      })
      expect(memberAccountsRes.status).toBe(403)

      // Logout revokes Alice's session
      const logoutRes = await fetch(`${web.localOrigin}/api/auth/logout`, {
        method: 'POST',
        headers: { origin: web.localOrigin, cookie: `cordisx_auth_session=${aliceToken}` },
      })
      expect(logoutRes.status).toBe(200)
      const afterLogout = await fetch(`${web.localOrigin}/api/state`, {
        headers: { cookie: `cordisx_auth_session=${aliceToken}` },
      })
      expect(afterLogout.status).toBe(401)
    } finally {
      await web.close()
    }
  })

  it('supports CLI cordisx share create|list|revoke and rejects expired shares', async () => {
    const createdOut = await executeShareCommand(
      ['create', 'codex::sess-cli-1', '--ttl', '24h', '--no-live', '--title', 'CLI Demo', '--json'],
      { homeDir },
    )
    const created = JSON.parse(createdOut.output) as {
      share: { shareId: string; allowLiveStream: boolean }
      url: string
    }
    expect(created.share.allowLiveStream).toBe(false)
    expect(created.url).toContain('/s/')

    const listedOut = await executeShareCommand(['list', '--json'], { homeDir })
    const listed = JSON.parse(listedOut.output) as { shares: Array<{ shareId: string }> }
    expect(listed.shares.map(s => s.shareId)).toContain(created.share.shareId)

    const revokedOut = await executeShareCommand(['revoke', created.share.shareId, '--json'], { homeDir })
    expect(JSON.parse(revokedOut.output)).toEqual({ revoked: true, shareId: created.share.shareId })

    const afterRevokeOut = await executeShareCommand(['list', '--json'], { homeDir })
    expect((JSON.parse(afterRevokeOut.output) as { shares: unknown[] }).shares).toHaveLength(0)

    // Expired share check
    const store = new ManagerShareStore(homeDir)
    const exp = await store.createShare({
      providerId: 'codex',
      remoteSessionId: 'sess-exp',
      ttlSeconds: 0.001,
      createdByAccountId: 'local-owner',
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(await store.redeemShareToken(exp.token)).toEqual({ status: 'expired' })
  })

  it('resolves Feishu Channel app credentials from HomeConfig channel runtime connections and host-secret env', async () => {
    const config = parseHomeConfig({
      ...createDefaultHomeConfig(),
      plugins: [
        {
          id: 'channel',
          entry: '/tmp/channel-0.1.7.tgz',
          services: {
            runtime: {
              profiles: {
                default: {
                  revision: 1,
                  lastGoodRevision: 1,
                  config: {
                    connections: [
                      {
                        ref: { adapterId: 'feishu', accountId: 'cli_channel_app_1' },
                        secretRef: 'host-secret:env/FEISHU_APP_SECRET',
                        enabled: true,
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      ],
    })
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
    const creds = await readChannelFeishuAppCredentials(homeDir, 'default', {
      ...process.env,
      CORDISX_FEISHU_APP_SECRET: 'chan-secret-xyz',
    })
    expect(creds).toEqual({ appId: 'cli_channel_app_1', appSecret: 'chan-secret-xyz' })
  })

  it('allows Guest filteredGraphs subset and optionalPermissionKey in ServiceRendererBootstrap channel & projection', async () => {
    let capturedOpts: unknown
    const channel = createServiceRendererBootstrapChannel({
      profileId: 'default',
      generation: 'gen-1',
      permissionProof: true,
      prepare: async () => ({ status: 'ok' }),
      status: async () => ({ status: 'ok', current: true }),
      complete: async (_ctx, _origin, _graphs, _key, _digest, opts) => {
        capturedOpts = opts
        return { status: 'ok' }
      },
    })
    const ctx = {
      profileId: 'default',
      ownerGeneration: 'gen-1',
      rendererId: RENDERER_ID,
      browserSessionId: 'bs-1',
    } as never
    // Direct complete without permissionPublicKey AND without optionalPermissionKey still fails closed!
    expect(() => channel.prepare({ action: 'complete', managerOrigin: 'http://10.37.51.228:19646', graphs: [] }, ctx))
      .toThrow('renderer-bootstrap-unavailable')

    // Guest / plain-HTTP LAN complete with filteredGraphs + optionalPermissionKey succeeds!
    const prepared = channel.prepare(
      {
        action: 'complete',
        managerOrigin: 'http://10.37.51.228:19646',
        graphs: [],
        filteredGraphs: true,
        optionalPermissionKey: true,
      },
      ctx,
    )
    await prepared.dispatch()
    expect(capturedOpts).toEqual({ filteredGraphs: true, optionalPermissionKey: true })

    // validateServiceRendererGraphs allows conversations-only subset when allowSubset=true, rejects when false
    const alias = 'd'.repeat(64)
    const leases = [
      {
        leaseId: '1'.repeat(64),
        pluginId: 'conversations',
        moduleGeneration: 'conv-1',
        baseUrl: 'http://127.0.0.1:45123/cordisx-plugin-artifacts/a/b/',
        entryUrl: 'http://127.0.0.1:45123/cordisx-plugin-artifacts/a/b/module.js',
        initialStyleUrls: [],
      },
      {
        leaseId: '2'.repeat(64),
        pluginId: 'channel',
        moduleGeneration: 'chan-1',
        baseUrl: 'http://127.0.0.1:45123/cordisx-plugin-artifacts/a/c/',
        entryUrl: 'http://127.0.0.1:45123/cordisx-plugin-artifacts/a/c/module.js',
        initialStyleUrls: [],
      },
    ] as never
    const subsetGraphs = [{
      leaseId: alias,
      pluginId: 'conversations',
      moduleGeneration: 'conv-1',
      baseUrl: `http://10.37.51.228:19646/api/renderer/graphs/${alias}/`,
      entryUrl: `http://10.37.51.228:19646/api/renderer/graphs/${alias}/module.js`,
      initialStyleUrls: [],
    }]
    expect(() => validateServiceRendererGraphs(subsetGraphs, 'http://10.37.51.228:19646', leases, false)).toThrow(
      'renderer-bootstrap-graphs-invalid',
    )
    const validated = validateServiceRendererGraphs(subsetGraphs, 'http://10.37.51.228:19646', leases, true)
    expect(validated.graphs.map(g => g.pluginId)).toEqual(['conversations'])
  })

  it('mounts guest ManagerContentPage without headerActionsSeat, hides sidebar in ManagerFrame, and allows read-only plugin-management ops', async () => {
    const guestPrincipal = {
      kind: 'guest' as const,
      role: 'viewer' as const,
      shareId: 'sh-guest-mount',
      scope: {
        kind: 'session' as const,
        providerId: 'fm-aiden',
        remoteSessionId: 'sess-guest-1',
        allowLiveStream: true,
      },
    }
    expect(
      evaluateGuestRendererBinding(
        guestPrincipal,
        'plugin-management',
        JSON.stringify({ operation: { kind: 'query' } }),
      )
        .allowed,
    ).toBe(true)
    expect(
      evaluateGuestRendererBinding(
        guestPrincipal,
        'plugin-management',
        JSON.stringify({ operation: { kind: 'query-catalog' } }),
      ).allowed,
    ).toBe(true)
    expect(
      evaluateGuestRendererBinding(
        guestPrincipal,
        'plugin-management',
        JSON.stringify({ operation: { kind: 'install' } }),
      ).allowed,
    ).toBe(false)

    const [{ JSDOM }, { createElement, act }, { createRoot }, { ManagerContentPage }, { ManagerFrame }] = await Promise
      .all([
        import('jsdom'),
        import('react'),
        import('react-dom/client'),
        import('../packages/cli/src/renderer/manager/pages/ManagerContentPage.js'),
        import('../packages/cli/src/renderer/manager/components/ManagerFrame.js'),
      ])
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://10.37.51.228:19646/share/sh-guest-mount' })
    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const prevHTMLElement = globalThis.HTMLElement
    const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    const host = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(host)
    const root = createRoot(host)
    const mountedCalls: Array<{ id: string; ref: unknown }> = []
    const model = {
      mountManagerContent: async (id: string, ref: unknown, seat: HTMLElement) => {
        mountedCalls.push({ id, ref })
        seat.textContent = 'Guest Conversations Ready'
        return { abort: () => {} }
      },
      closeManagerContent: async () => {},
    } as never
    const router = {
      route: {
        kind: 'manager-content' as const,
        id: 'conversations:open-web',
        reference: { path: 'web-chat-session', params: { providerId: 'fm-aiden', sessionId: 'sess-guest-1' } },
      },
      navigate: () => {},
      replace: () => {},
      back: () => {},
      openDetail: () => {},
      capture: () => [],
      restore: () => {},
    } as never
    try {
      await act(async () => {
        root.render(
          createElement(
            ManagerFrame,
            {
              standaloneMode: true,
              standaloneApplication: true,
              standaloneNavigationCollapsed: true,
              workspaceMode: false,
              open: true,
              surface: 'modal',
              locale: 'zh-CN',
              sidebar: null,
              header: null,
            },
            createElement(ManagerContentPage, {
              model,
              router,
              locale: 'zh-CN',
              headerActionsSeat: undefined,
            }),
          ),
        )
        await Promise.resolve()
      })
      expect(host.querySelector('.cxr-sidebar')).toBeNull()
      expect(host.querySelector('.cxr-dialog')?.getAttribute('data-standalone-no-sidebar')).toBe('true')
      expect(mountedCalls).toHaveLength(1)
      expect(mountedCalls[0]?.id).toBe('conversations:open-web')
      expect(host.textContent).toContain('Guest Conversations Ready')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
      dom.window.close()
      Object.assign(globalThis, {
        window: prevWindow,
        document: prevDocument,
        HTMLElement: prevHTMLElement,
        IS_REACT_ACT_ENVIRONMENT: prevAct,
      })
    }
  })
})
