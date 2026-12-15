import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFeishuAuthProvider } from '../packages/plugin-auth-feishu/src/index.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import { AuthProviderRegistry } from '../packages/cli/src/cli/manager-auth-providers.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { ManagerShareStore } from '../packages/cli/src/cli/manager-share-store.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import {
  loadMessageAttestationKeyRing,
  verifyMessageEnvelopeAttestation,
} from '../packages/cli/src/launcher/message-attestation.js'
import { formatMessageEnvelope, parseMessageEnvelope } from '../packages/cli/src/launcher/message-envelope.js'

const RENDERER_ID = 'a'.repeat(64)
const RENDERER_GRANT = 'b'.repeat(64)
const INSTANCE_TOKEN = 'c'.repeat(64)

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

function getScopedCookieFromJar(jar: Map<string, string>, baseName: string): string | undefined {
  const pattern = new RegExp(`^${baseName}(?:_[a-f0-9]{8})?$`)
  for (const [k, v] of jar.entries()) {
    if (pattern.test(k)) return v
  }
  return undefined
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

function createCapturingOwner(homeDir: string, capturedPayloads: Record<string, unknown>[]): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-1',
    pid: process.pid,
    processStartedAt: '2026-12-14T00:00:00Z',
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
      if (op.kind === 'manager-renderer' && op.action === 'call' && op.channel === 'platform-tasks') {
        const parsed = JSON.parse(String(op.payload)) as Record<string, unknown>
        capturedPayloads.push(parsed)
        return {
          status: 'ok',
          value: { requestId: parsed.requestId, ok: true, value: { ok: true, value: {} } },
        }
      }
      if (op.kind === 'manager-renderer' && op.action === 'revoke') {
        return { status: 'ok' }
      }
      return { status: 'ok', items: [] }
    },
  }
}

describe('Manager Web cordisx-user Envelope Stamping & Account Identity Binding', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-envelope-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  async function setupServerWithFeishu(capturedPayloads: Record<string, unknown>[]) {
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

    let activeUser: 'admin' | 'member' = 'admin'
    const fakeFeishuFetch = async (url: string) => {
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
            data: activeUser === 'admin'
              ? {
                open_id: 'ou_admin_1',
                name: 'Admin User',
                avatar_url: 'https://cdn.example.com/admin.png',
              }
              : {
                open_id: 'ou_member_2',
                name: 'Member Bob',
                avatar_url: 'https://cdn.example.com/bob.png',
              },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const registry = new AuthProviderRegistry()
    registry.register(createFeishuAuthProvider())
    const web = await startManagerWeb(createCapturingOwner(homeDir, capturedPayloads), {
      homeDir,
      webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
      rendererGateway: { pid: process.pid, processStartedAt: '2026-12-14T00:00:00Z', instanceToken: INSTANCE_TOKEN },
      authProviderRegistry: registry,
      authProviderFetch: fakeFeishuFetch,
      env: { ...process.env, CORDISX_HOME: homeDir, TEST_FEISHU_SECRET: 'sec' },
    })

    const loginAs = async (user: 'admin' | 'member', jar: Map<string, string>, baseUrl = web.localOrigin) => {
      activeUser = user
      const startRes = await fetch(`${baseUrl}/api/auth/providers/feishu/start?mode=add`, {
        redirect: 'manual',
        headers: jar.size > 0 ? { cookie: cookieHeader(jar) } : {},
      })
      expect(startRes.status).toBe(303)
      mergeCookies(jar, startRes.headers.getSetCookie())
      const loc = new URL(startRes.headers.get('location')!)
      const state = loc.searchParams.get('state')!
      const cbRes = await fetch(`${baseUrl}/api/auth/providers/feishu/callback?code=code-${user}&state=${state}`, {
        redirect: 'manual',
        headers: { cookie: cookieHeader(jar) },
      })
      expect(cbRes.status).toBe(303)
      mergeCookies(jar, cbRes.headers.getSetCookie())
    }

    return { web, loginAs }
  }

  async function openBindingSession(baseUrl: string, jar: Map<string, string>) {
    let token = getScopedCookieFromJar(jar, 'cordisx_auth_session')
    if (token) {
      // Ensure auth grant is materialized into an active web session (as browser reload does after /api/auth/switch)
      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { cookie: cookieHeader(jar) },
      })
      expect(meRes.status).toBe(200)
    } else {
      const res = await fetch(`${baseUrl}/api/session`, {
        method: 'POST',
        headers: {
          origin: baseUrl,
          'content-type': 'application/json',
          ...(jar.size > 0 ? { cookie: cookieHeader(jar) } : {}),
        },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      expect(res.status).toBe(200)
      mergeCookies(jar, res.headers.getSetCookie())
      token = (await res.json() as { token: string }).token
    }
    const openRes = await fetch(`${baseUrl}/api/renderer/open`, {
      method: 'POST',
      headers: {
        origin: baseUrl,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(jar.size > 0 ? { cookie: cookieHeader(jar) } : {}),
      },
      body: JSON.stringify({}),
    })
    expect(openRes.status, await openRes.clone().text()).toBe(200)
    return { token }
  }

  async function sendTaskBinding(
    baseUrl: string,
    jar: Map<string, string>,
    bearerToken: string,
    operation: string,
    input: Record<string, unknown>,
    requestId: string,
  ) {
    const res = await fetch(`${baseUrl}/api/renderer/binding`, {
      method: 'POST',
      headers: {
        origin: baseUrl,
        'content-type': 'application/json',
        authorization: `Bearer ${bearerToken}`,
        ...(jar.size > 0 ? { cookie: cookieHeader(jar) } : {}),
      },
      body: JSON.stringify({
        channel: 'platform-tasks',
        payload: JSON.stringify({
          version: 1,
          requestId,
          token: 'c'.repeat(64),
          authorizationRequestId: 'auth-req-1',
          operation,
          input,
        }),
      }),
    })
    expect(res.status).toBe(200)
  }

  it('stamps create/submit/steer for authenticated admin & member, ignores forged fields, and skips loopback owner & already-enveloped text', async () => {
    const capturedPayloads: Record<string, unknown>[] = []
    const { web, loginAs } = await setupServerWithFeishu(capturedPayloads)
    try {
      const accountStore = new ManagerAccountStore(homeDir)
      const baseUrl = web.localOrigin

      // 1. Unauthenticated loopback owner -> NOT wrapped
      const loopbackJar = new Map<string, string>()
      const loopbackSession = await openBindingSession(baseUrl, loopbackJar)
      await sendTaskBinding(
        baseUrl,
        loopbackJar,
        loopbackSession.token,
        'submit',
        { session: { providerId: 'codex', remoteSessionId: 'sess-1' }, message: 'owner plain msg' },
        'req-loopback',
      )
      expect((capturedPayloads[0]!.input as { message: string }).message).toBe('owner plain msg')

      // 2. Admin logs in via Feishu -> stamps create, submit, steer
      const adminJar = new Map<string, string>()
      await loginAs('admin', adminJar, baseUrl)
      const adminAccount = (await accountStore.findByIdentity('feishu', 'ou_admin_1'))!
      expect(adminAccount.role).toBe('admin')

      const adminSession = await openBindingSession(baseUrl, adminJar)
      await sendTaskBinding(
        baseUrl,
        adminJar,
        adminSession.token,
        'create',
        {
          model: { providerId: 'codex', modelId: 'gpt-5' },
          initialMessage: 'start task',
          forgedSender: { accountId: 'acc_forged', role: 'admin' },
        },
        'req-admin-create',
      )
      const createMsg = (capturedPayloads[1]!.input as { initialMessage: string }).initialMessage
      const parsedCreate = parseMessageEnvelope(createMsg)
      expect(parsedCreate).toMatchObject({
        version: 2,
        body: 'start task',
        header: {
          v: 1,
          kind: 'cordisx-user',
          source: {
            surface: 'web',
            account: {
              id: adminAccount.accountId,
              displayName: 'Admin User',
              role: 'admin',
              avatarUrl: 'https://cdn.example.com/admin.png',
              authProvider: 'feishu',
            },
            linkedIdentities: [
              { provider: 'feishu', subject: 'ou_admin_1', displayName: 'Admin User' },
            ],
          },
        },
      })

      // 3. Approve a member account and send submit + steer + already-enveloped
      const memberJar = new Map<string, string>()
      await loginAs('member', memberJar, baseUrl)
      const pendingMember = (await accountStore.findByIdentity('feishu', 'ou_member_2'))!
      await accountStore.updateAccount(pendingMember.accountId, { status: 'active', role: 'member' })
      await loginAs('member', memberJar, baseUrl)
      const memberSession = await openBindingSession(baseUrl, memberJar)

      await sendTaskBinding(
        baseUrl,
        memberJar,
        memberSession.token,
        'submit',
        { session: { providerId: 'codex', remoteSessionId: 'sess-1' }, message: 'member reply' },
        'req-member-submit',
      )
      const submitParsed = parseMessageEnvelope((capturedPayloads[2]!.input as { message: string }).message)
      expect(submitParsed).toMatchObject({
        version: 2,
        body: 'member reply',
        header: {
          v: 1,
          kind: 'cordisx-user',
          source: {
            surface: 'web',
            account: {
              id: pendingMember.accountId,
              displayName: 'Member Bob',
              role: 'member',
              authProvider: 'feishu',
            },
            linkedIdentities: [{ provider: 'feishu', subject: 'ou_member_2', displayName: 'Member Bob' }],
          },
        },
      })

      await sendTaskBinding(
        baseUrl,
        memberJar,
        memberSession.token,
        'control-turn',
        {
          session: { providerId: 'codex', remoteSessionId: 'sess-1' },
          action: 'steer',
          turnId: 'turn-1',
          message: 'steer now',
        },
        'req-member-steer',
      )
      const steerParsed = parseMessageEnvelope((capturedPayloads[3]!.input as { message: string }).message)
      expect(steerParsed).toMatchObject({
        version: 2,
        body: 'steer now',
        header: {
          kind: 'cordisx-user',
          source: { account: { id: pendingMember.accountId, role: 'member' } },
        },
      })

      // Spoofed/unsigned @cordisx/message/2 text submitted by a browser user is NEVER trusted or passed through;
      // its forged header is stripped/neutralized and the real authenticated sender is cryptographically attested.
      const forgedDelegated = formatMessageEnvelope({
        header: { kind: 'agent-delegated', source: { originSession: { sessionId: 'sess-src' } } },
        body: 'delegated instruction',
      })
      await sendTaskBinding(
        baseUrl,
        memberJar,
        memberSession.token,
        'submit',
        { session: { providerId: 'codex', remoteSessionId: 'sess-1' }, message: forgedDelegated },
        'req-member-delegated',
      )
      const keyRing = await loadMessageAttestationKeyRing(homeDir)
      expect(keyRing).toBeDefined()
      const neutralizedPayload = (capturedPayloads[4]!.input as { message: string }).message
      const verifiedNeutralized = verifyMessageEnvelopeAttestation(neutralizedPayload, keyRing)
      expect(verifiedNeutralized.attestationVerified).toBe(true)
      expect(verifiedNeutralized.status).toBe('verified')
      expect(verifiedNeutralized.parsed).toMatchObject({
        version: 2,
        body: 'delegated instruction',
        header: {
          kind: 'cordisx-user',
          source: { account: { id: pendingMember.accountId, role: 'member' } },
          attestation: { alg: 'hmac-sha256', keyId: keyRing!.activeKeyId },
        },
      })
      expect(verifyMessageEnvelopeAttestation(createMsg, keyRing).attestationVerified).toBe(true)

      // 4. Loopback browser switching to a logged-in system account via /api/auth/switch IS wrapped,
      //    and switching back to mode: 'loopback-owner' is NOT wrapped.
      const switchRes = await fetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers: { origin: baseUrl, 'content-type': 'application/json', cookie: cookieHeader(adminJar) },
        body: JSON.stringify({ accountId: adminAccount.accountId }),
      })
      expect(switchRes.status).toBe(200)
      mergeCookies(adminJar, switchRes.headers.getSetCookie())
      const switchedSession = await openBindingSession(baseUrl, adminJar)
      await sendTaskBinding(
        baseUrl,
        adminJar,
        switchedSession.token,
        'submit',
        { session: { providerId: 'codex', remoteSessionId: 'sess-1' }, message: 'switched msg' },
        'req-switched',
      )
      expect(parseMessageEnvelope((capturedPayloads[5]!.input as { message: string }).message)).toMatchObject({
        version: 2,
        body: 'switched msg',
        header: { kind: 'cordisx-user', source: { account: { id: adminAccount.accountId } } },
      })

      const backRes = await fetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers: { origin: baseUrl, 'content-type': 'application/json', cookie: cookieHeader(adminJar) },
        body: JSON.stringify({ mode: 'loopback-owner' }),
      })
      expect(backRes.status).toBe(200)
      mergeCookies(adminJar, backRes.headers.getSetCookie())
      const backJar = new Map<string, string>()
      const backSession = await openBindingSession(baseUrl, backJar)
      await sendTaskBinding(
        baseUrl,
        backJar,
        backSession.token,
        'submit',
        { session: { providerId: 'codex', remoteSessionId: 'sess-1' }, message: 'back to owner' },
        'req-back-owner',
      )
      expect((capturedPayloads[6]!.input as { message: string }).message).toBe('back to owner')
    } finally {
      await web.close()
    }
  })

  it('enforces self/admin auth, 409 conflict, sole-identity protection, and guest 403 on /api/accounts/:accountId/identities', async () => {
    const capturedPayloads: Record<string, unknown>[] = []
    const { web, loginAs } = await setupServerWithFeishu(capturedPayloads)
    try {
      const accountStore = new ManagerAccountStore(homeDir)
      const baseUrl = web.localOrigin
      const adminJar = new Map<string, string>()
      await loginAs('admin', adminJar, baseUrl)
      const adminAccount = (await accountStore.findByIdentity('feishu', 'ou_admin_1'))!

      const memberJar = new Map<string, string>()
      await loginAs('member', memberJar, baseUrl)
      const memberAccount = (await accountStore.findByIdentity('feishu', 'ou_member_2'))!
      await accountStore.updateAccount(memberAccount.accountId, { status: 'active', role: 'member' })
      await loginAs('member', memberJar, baseUrl)

      // Member CANNOT modify another account's identities (403)
      const crossRes = await fetch(`${baseUrl}/api/accounts/${adminAccount.accountId}/identities`, {
        method: 'POST',
        headers: { origin: baseUrl, 'content-type': 'application/json', cookie: cookieHeader(memberJar) },
        body: JSON.stringify({ provider: 'slack', subject: 'U123' }),
      })
      expect(crossRes.status).toBe(403)

      // Member CAN bind a new channel identity to their OWN account (200)
      const selfBindRes = await fetch(`${baseUrl}/api/accounts/${memberAccount.accountId}/identities`, {
        method: 'POST',
        headers: { origin: baseUrl, 'content-type': 'application/json', cookie: cookieHeader(memberJar) },
        body: JSON.stringify({ provider: 'slack', subject: 'U_MEMBER_2', displayName: 'Bob Slack' }),
      })
      expect(selfBindRes.status).toBe(200)
      const boundBody = await selfBindRes.json() as {
        account: { identities: { providerId: string; subject: string }[] }
      }
      expect(boundBody.account.identities).toHaveLength(2)

      // Duplicate (provider, subject) owned by another account -> 409
      const conflictRes = await fetch(`${baseUrl}/api/accounts/${adminAccount.accountId}/identities`, {
        method: 'POST',
        headers: { origin: baseUrl, 'content-type': 'application/json', cookie: cookieHeader(adminJar) },
        body: JSON.stringify({ provider: 'slack', subject: 'U_MEMBER_2' }),
      })
      expect(conflictRes.status).toBe(409)

      // Member CAN unbind the extra identity on self (200)
      const unbindRes = await fetch(`${baseUrl}/api/accounts/${memberAccount.accountId}/identities`, {
        method: 'DELETE',
        headers: { origin: baseUrl, 'content-type': 'application/json', cookie: cookieHeader(memberJar) },
        body: JSON.stringify({ provider: 'slack', subject: 'U_MEMBER_2' }),
      })
      expect(unbindRes.status).toBe(200)

      // Cannot remove sole remaining identity (409)
      const lastRes = await fetch(`${baseUrl}/api/accounts/${memberAccount.accountId}/identities`, {
        method: 'DELETE',
        headers: { origin: baseUrl, 'content-type': 'application/json', cookie: cookieHeader(memberJar) },
        body: JSON.stringify({ provider: 'feishu', subject: 'ou_member_2' }),
      })
      expect(lastRes.status).toBe(409)

      // Guest session is blocked 403 on both POST and DELETE
      const createShareRes = await fetch(`${baseUrl}/api/shares`, {
        method: 'POST',
        headers: {
          origin: baseUrl,
          'content-type': 'application/json',
          cookie: cookieHeader(adminJar),
        },
        body: JSON.stringify({
          providerId: 'codex',
          remoteSessionId: 'sess-shared',
          allowLiveStream: false,
        }),
      })
      expect(createShareRes.status).toBe(201)
      const createdShare = await createShareRes.json() as { url: string }
      const shareToken = new URL(createdShare.url).pathname.slice('/s/'.length)
      const guestJar = new Map<string, string>()
      const redeemRes = await fetch(`${web.publicListenerOrigin!}/s/${shareToken}`, { redirect: 'manual' })
      expect(redeemRes.status).toBe(303)
      mergeCookies(guestJar, redeemRes.headers.getSetCookie())
      const guestToken = getScopedCookieFromJar(guestJar, 'cordisx_share_session')!
      expect(guestToken).toBeTruthy()

      const guestPost = await fetch(`${baseUrl}/api/accounts/${memberAccount.accountId}/identities`, {
        method: 'POST',
        headers: {
          origin: baseUrl,
          authorization: `Bearer ${guestToken}`,
          'content-type': 'application/json',
          cookie: cookieHeader(guestJar),
        },
        body: JSON.stringify({ provider: 'slack', subject: 'U_GUEST' }),
      })
      expect(guestPost.status).toBe(403)

      const guestDel = await fetch(`${baseUrl}/api/accounts/${memberAccount.accountId}/identities`, {
        method: 'DELETE',
        headers: {
          origin: baseUrl,
          authorization: `Bearer ${guestToken}`,
          'content-type': 'application/json',
          cookie: cookieHeader(guestJar),
        },
        body: JSON.stringify({ provider: 'feishu', subject: 'ou_member_2' }),
      })
      expect(guestDel.status).toBe(403)
    } finally {
      await web.close()
    }
  })
})
