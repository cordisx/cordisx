import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { API_KEY_HEADER_NAME, ApiKeyStore } from '../packages/cli/src/auth/api-keys.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import {
  PANE_CONTROL_COMMANDS_PATH,
  PANE_CONTROL_SCHEMA_VERSION,
  PANE_CONTROL_STATE_PATH,
  PANE_CONTROL_STREAM_PATH,
  PaneCommandHub,
  type PaneControlCommand,
  parsePaneControlCommandInput,
  parsePaneStateSyncInput,
} from '../packages/cli/src/pane-control/index.js'

function createTestOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-pane-control-1',
    pid: process.pid,
    processStartedAt: '2026-12-16T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', ok: true }),
  }
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder()
  let buffer = ''
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`SSE read timeout; received:\n${buffer}`)), remaining)
      ),
    ])
    if (chunk.done) break
    buffer += decoder.decode(chunk.value, { stream: true })
    if (predicate(buffer)) return buffer
  }
  throw new Error(`SSE predicate not satisfied; received:\n${buffer}`)
}

describe('PaneCommandHub & /api/pane-control/* HTTP/SSE Control Bus', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-pane-control-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('validates command inputs and rejects missing required fields or prototype pollution keys', () => {
    expect(parsePaneControlCommandInput({ action: 'open' }).ok).toBe(false)
    expect(parsePaneControlCommandInput({ action: 'focus' }).ok).toBe(false)
    expect(parsePaneControlCommandInput({ action: 'close' }).ok).toBe(false)
    expect(parsePaneControlCommandInput({ action: 'update' }).ok).toBe(false)

    const protoInput = JSON.parse('{"action":"open","type":"browser-cdp","params":{"__proto__":{"polluted":true}}}')
    expect(parsePaneControlCommandInput(protoInput).ok).toBe(false)

    const valid = parsePaneControlCommandInput({
      action: 'open',
      type: 'browser-cdp',
      conversationId: 'conv_42',
      targetNodeId: 'node_0123456789abcdef01234567',
      title: 'Live Preview',
      pin: true,
      params: { url: 'https://cordisx.dev', profileId: 'local-chrome-discover' },
    })
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.value.scope).toBe('global')
      expect(valid.value.pin).toBe(true)
      expect(valid.value.params).toEqual({ url: 'https://cordisx.dev', profileId: 'local-chrome-discover' })
    }

    const validState = parsePaneStateSyncInput({
      clientId: 'tab-1',
      conversationId: 'conv_42',
      open: true,
      activePaneId: 'pane_1',
      panes: [{ paneId: 'pane_1', type: 'desktop-cua', title: 'Finder' }],
    })
    expect(validState.ok).toBe(true)
    if (validState.ok) {
      expect(validState.value.dockOpen).toBe(true)
      expect(validState.value.panes).toHaveLength(1)
    }
  })

  it('enforces account isolation, conversation filtering, bounded history, and state TTL in PaneCommandHub', () => {
    let nowMs = 1_700_000_000_000
    const hub = new PaneCommandHub({ maxHistory: 2, stateTtlMs: 5_000, now: () => nowMs })
    const aliceEvents: PaneControlCommand[] = []
    const bobEvents: PaneControlCommand[] = []

    const subAlice = hub.subscribe({
      accountId: 'acc_alice',
      isAdmin: false,
      conversationId: 'conv_a',
      sendCommand: cmd => {
        aliceEvents.push(cmd)
        return true
      },
      close: () => {},
    })
    const subBob = hub.subscribe({
      accountId: 'acc_bob',
      isAdmin: false,
      sendCommand: cmd => {
        bobEvents.push(cmd)
        return true
      },
      close: () => {},
    })

    // Non-admin Alice dispatches to conv_a: only Alice receives it, never Bob.
    const d1 = hub.dispatch(
      { action: 'open', type: 'browser-cdp', conversationId: 'conv_a' },
      { accountId: 'acc_alice', isAdmin: false },
    )
    expect(d1.deliveredClients).toBe(1)
    expect(aliceEvents).toHaveLength(1)
    expect(bobEvents).toHaveLength(0)

    // Non-admin Alice dispatches to conv_b: Alice's conv_a-scoped subscriber skips it.
    const d2 = hub.dispatch(
      { action: 'open', type: 'desktop-cua', conversationId: 'conv_b' },
      { accountId: 'acc_alice', isAdmin: false },
    )
    expect(d2.deliveredClients).toBe(0)

    // Admin dispatch reaches both subscribers when unscoped by conversationId.
    const d3 = hub.dispatch(
      { action: 'open', type: 'mobile-adb' },
      { accountId: 'local-owner', isAdmin: true },
    )
    expect(d3.deliveredClients).toBe(2)
    expect(aliceEvents).toHaveLength(2)
    expect(bobEvents).toHaveLength(1)

    // History bounded to maxHistory = 2 (d1 evicted; Alice sees d2 & d3, Bob only sees admin d3).
    const recentAlice = hub.listRecentCommands({ accountId: 'acc_alice', isAdmin: false })
    expect(recentAlice.map(c => c.commandId)).toEqual([d2.commandId, d3.commandId])
    const recentBob = hub.listRecentCommands({ accountId: 'acc_bob', isAdmin: false })
    expect(recentBob.map(c => c.commandId)).toEqual([d3.commandId])

    // State isolation & TTL expiry.
    hub.syncState(
      {
        clientId: 'browser-1',
        conversationId: 'conv_a',
        activePaneId: 'p1',
        dockOpen: true,
        panes: [
          { paneId: 'p1', type: 'browser-cdp', title: 'Docs' },
          { paneId: 'p_pin', type: 'side-conversation', scope: 'global', pinned: true, title: 'Pinned' },
        ],
      },
      { accountId: 'acc_alice', isAdmin: false },
    )
    expect(hub.queryState({ accountId: 'acc_bob', isAdmin: false }).panes).toHaveLength(0)
    expect(
      hub.queryState({ accountId: 'acc_alice', isAdmin: false, conversationId: 'conv_other' }).panes.map(
        p => p.paneId,
      ),
    ).toEqual(['p_pin'])

    nowMs += 6_000
    expect(hub.queryState({ accountId: 'acc_alice', isAdmin: false }).panes).toHaveLength(0)

    subAlice.unsubscribe()
    subBob.unsubscribe()
    hub.close()
  })

  it('enforces RBAC (401 unauth, 403 viewer, 200 owner/user/admin API keys) and streams live SSE events over HTTP', async () => {
    const accountStore = new ManagerAccountStore(homeDir)
    const member = await accountStore.upsertExternalLogin({
      providerId: 'mock-oauth',
      subject: 'member-1',
      displayName: 'Alice Member',
      allowSelfRegistration: true,
    })
    await accountStore.updateAccount(member.account.accountId, { status: 'active', role: 'member' })

    const viewer = await accountStore.upsertExternalLogin({
      providerId: 'mock-oauth',
      subject: 'viewer-1',
      displayName: 'Bob Viewer',
      allowSelfRegistration: true,
    })
    await accountStore.updateAccount(viewer.account.accountId, { status: 'active', role: 'viewer' })

    const apiKeyStore = new ApiKeyStore(homeDir)
    const memberKey = await apiKeyStore.createKey({
      kind: 'user',
      name: 'Alice Agent Key',
      accountId: member.account.accountId,
      createdByAccountId: member.account.accountId,
    })
    const viewerKey = await apiKeyStore.createKey({
      kind: 'user',
      name: 'Bob Viewer Key',
      accountId: viewer.account.accountId,
      createdByAccountId: viewer.account.accountId,
    })
    const adminKey = await apiKeyStore.createKey({
      kind: 'admin',
      name: 'Platform Admin Key',
      accountId: 'local-owner',
      createdByAccountId: 'local-owner',
    })
    expect(memberKey.ok && viewerKey.ok && adminKey.ok).toBe(true)
    if (!memberKey.ok || !viewerKey.ok || !adminKey.ok) return

    const hub = new PaneCommandHub()
    const web = await startManagerWeb(createTestOwner(homeDir), {
      homeDir,
      discoverAuthPlugins: false,
      discoverBrowserCdpPlugin: false,
      paneCommandHub: hub,
    })

    try {
      // 1. Unauthenticated requests MUST fail with 401.
      const unauthStream = await fetch(`${web.origin}${PANE_CONTROL_STREAM_PATH}`)
      expect(unauthStream.status).toBe(401)
      const unauthPost = await fetch(`${web.origin}${PANE_CONTROL_COMMANDS_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'open', type: 'browser-cdp' }),
      })
      expect(unauthPost.status).toBe(401)
      const unauthState = await fetch(`${web.origin}${PANE_CONTROL_STATE_PATH}`)
      expect(unauthState.status).toBe(401)

      // 2. Viewer API key (lacks host.tasks.write) MUST fail with 403 on POST /commands.
      const viewerPost = await fetch(`${web.origin}${PANE_CONTROL_COMMANDS_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [API_KEY_HEADER_NAME]: viewerKey.rawKey,
        },
        body: JSON.stringify({ action: 'open', type: 'browser-cdp' }),
      })
      expect(viewerPost.status).toBe(403)

      // 3. Exchange local owner session + connect TWO SSE streams (owner + member user API key).
      const sessRes = await fetch(`${web.origin}/api/session`, {
        method: 'POST',
        headers: { origin: web.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      expect(sessRes.status).toBe(200)
      const { token: ownerToken } = (await sessRes.json()) as { token: string }

      const ownerAbort = new AbortController()
      const memberAbort = new AbortController()
      const ownerSseRes = await fetch(`${web.origin}${PANE_CONTROL_STREAM_PATH}?clientId=owner-ui`, {
        headers: { authorization: `Bearer ${ownerToken}` },
        signal: ownerAbort.signal,
      })
      expect(ownerSseRes.status).toBe(200)
      expect(ownerSseRes.headers.get('content-type')).toContain('text/event-stream')
      const ownerReader = ownerSseRes.body!.getReader()
      const ownerReady = await readSseUntil(ownerReader, buf => buf.includes('event: ready') && buf.includes('\n\n'))
      expect(ownerReady).toContain('owner-ui')

      const memberSseRes = await fetch(
        `${web.origin}${PANE_CONTROL_STREAM_PATH}?clientId=alice-ui&conversationId=conv_alice`,
        {
          headers: { [API_KEY_HEADER_NAME]: memberKey.rawKey },
          signal: memberAbort.signal,
        },
      )
      expect(memberSseRes.status).toBe(200)
      const memberReader = memberSseRes.body!.getReader()
      const memberReady = await readSseUntil(memberReader, buf => buf.includes('event: ready') && buf.includes('\n\n'))
      expect(memberReady).toContain('alice-ui')

      // 4. Member API key dispatches a command -> ONLY Alice's SSE stream receives it (not owner-ui).
      const memberDispatch = await fetch(`${web.origin}${PANE_CONTROL_COMMANDS_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [API_KEY_HEADER_NAME]: memberKey.rawKey,
        },
        body: JSON.stringify({
          action: 'open',
          type: 'browser-cdp',
          conversationId: 'conv_alice',
          title: 'Alice Browser',
          params: { url: 'https://example.org' },
        }),
      })
      expect(memberDispatch.status).toBe(200)
      const memberDispatchJson = (await memberDispatch.json()) as {
        ok: boolean
        commandId: string
        deliveredClients: number
      }
      expect(memberDispatchJson.ok).toBe(true)
      expect(memberDispatchJson.deliveredClients).toBe(1)

      const memberFrame = await readSseUntil(
        memberReader,
        buf => buf.includes(memberDispatchJson.commandId) && buf.includes('\n\n'),
      )
      expect(memberFrame).toContain(`id: ${memberDispatchJson.commandId}`)
      expect(memberFrame).toContain('"action":"open"')
      expect(memberFrame).toContain('"type":"browser-cdp"')

      // 5. Admin API key broadcasts unscoped command -> BOTH SSE streams receive it!
      const adminDispatch = await fetch(`${web.origin}${PANE_CONTROL_COMMANDS_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [API_KEY_HEADER_NAME]: adminKey.rawKey,
        },
        body: JSON.stringify({
          action: 'focus',
          paneId: 'pane_desktop_1',
          conversationId: 'conv_alice',
        }),
      })
      expect(adminDispatch.status).toBe(200)
      const adminDispatchJson = (await adminDispatch.json()) as {
        ok: boolean
        commandId: string
        deliveredClients: number
      }
      expect(adminDispatchJson.deliveredClients).toBe(2)

      const ownerFrame = await readSseUntil(
        ownerReader,
        buf => buf.includes(adminDispatchJson.commandId) && buf.includes('\n\n'),
      )
      expect(ownerFrame).toContain('"paneId":"pane_desktop_1"')

      // 6. State sync & conversation-scoped query round-trip.
      const syncRes = await fetch(`${web.origin}${PANE_CONTROL_STATE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [API_KEY_HEADER_NAME]: memberKey.rawKey,
        },
        body: JSON.stringify({
          clientId: 'alice-ui',
          conversationId: 'conv_alice',
          activePaneId: 'pane_cdp_1',
          dockOpen: true,
          panes: [
            { paneId: 'pane_cdp_1', type: 'browser-cdp', title: 'Staging', active: true },
            { paneId: 'pane_side_1', type: 'side-conversation', title: 'Notes', scope: 'global', pinned: true },
          ],
        }),
      })
      expect(syncRes.status).toBe(200)

      const queryRes = await fetch(`${web.origin}${PANE_CONTROL_STATE_PATH}?conversationId=conv_alice`, {
        headers: { [API_KEY_HEADER_NAME]: memberKey.rawKey },
      })
      expect(queryRes.status).toBe(200)
      const queryJson = (await queryRes.json()) as {
        schemaVersion: string
        ok: boolean
        connectedClients: number
        panes: readonly { paneId: string; type: string }[]
      }
      expect(queryJson.schemaVersion).toBe(PANE_CONTROL_SCHEMA_VERSION)
      expect(queryJson.ok).toBe(true)
      expect(queryJson.connectedClients).toBe(1)
      expect(queryJson.panes.map(p => p.paneId)).toEqual(['pane_cdp_1', 'pane_side_1'])

      // 7. Reconnect with ?since=<memberDispatchJson.commandId> replays adminDispatchJson.commandId!
      const replayAbort = new AbortController()
      const replayRes = await fetch(
        `${web.origin}${PANE_CONTROL_STREAM_PATH}?since=${encodeURIComponent(memberDispatchJson.commandId)}`,
        {
          headers: { [API_KEY_HEADER_NAME]: memberKey.rawKey },
          signal: replayAbort.signal,
        },
      )
      expect(replayRes.status).toBe(200)
      const replayReader = replayRes.body!.getReader()
      const replayed = await readSseUntil(
        replayReader,
        buf => buf.includes(adminDispatchJson.commandId) && buf.includes('\n\n'),
      )
      expect(replayed).toContain('"paneId":"pane_desktop_1"')
      expect(replayed).not.toContain(memberDispatchJson.commandId)

      ownerAbort.abort()
      memberAbort.abort()
      replayAbort.abort()
    } finally {
      await web.close()
    }
  })
})
