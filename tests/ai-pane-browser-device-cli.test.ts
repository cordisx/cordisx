import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { API_KEY_HEADER_NAME, ApiKeyStore } from '../packages/cli/src/auth/api-keys.js'
import { createDefaultHomeConfig, updateHomeConfigAtomic } from '../packages/cli/src/config/home-config.js'
import { executeBrowserCommand } from '../packages/cli/src/cli/browser-command.js'
import { executeDeviceCommand } from '../packages/cli/src/cli/device-command.js'
import { HELP } from '../packages/cli/src/cli/help.js'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { executePaneCommand } from '../packages/cli/src/cli/pane-command.js'
import { prepareCliCommand } from '../packages/cli/src/cli/run-command-dispatch.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import { PaneCommandHub, type PaneControlCommand } from '../packages/cli/src/pane-control/index.js'

function createTestOwner(homeDir: string): ManagerOwner {
  return {
    appId: 'codex',
    profileId: 'default',
    generation: 'gen-ai-cli-1',
    pid: process.pid,
    processStartedAt: '2026-12-16T00:00:00Z',
    homeDir,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', ok: true }),
  }
}

describe('AI Orchestration CLIs: cordisx pane, cordisx browser, cordisx device', () => {
  let homeDir: string

  beforeEach(async () => {
    homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-ai-orch-cli-'))
    const config = createDefaultHomeConfig()
    await updateHomeConfigAtomic(() => config, { env: { ...process.env, CORDISX_HOME: homeDir } })
  })

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true })
  })

  it('registers pane, browser, and device in HELP and prepareCliCommand', async () => {
    expect(HELP).toContain('cordisx pane <open|focus|update|close|list>')
    expect(HELP).toContain('cordisx browser <discover|profiles|sessions|start|stop>')
    expect(HELP).toContain('cordisx device <list|discover-ssh|connect-ssh|enable-capability>')

    const out: string[] = []
    await prepareCliCommand(['pane', '--help'], { stdout: line => out.push(line) })
    await prepareCliCommand(['browser', '--help'], { stdout: line => out.push(line) })
    await prepareCliCommand(['device', '--help'], { stdout: line => out.push(line) })
    expect(out.join('\n')).toContain('cordisx pane open')
    expect(out.join('\n')).toContain('cordisx browser discover')
    expect(out.join('\n')).toContain('cordisx device list')
  })

  it('runs cordisx pane open|focus|update|close|list with auto-defaulted CORDISX_CONVERSATION_ID / CORDISX_THREAD_ID', async () => {
    const hub = new PaneCommandHub()
    const received: PaneControlCommand[] = []
    hub.subscribe({
      clientId: 'conv-ui-1',
      accountId: 'local-owner',
      isAdmin: true,
      sendCommand: cmd => {
        received.push(cmd)
        return true
      },
      close: () => {},
    })

    const web = await startManagerWeb(createTestOwner(homeDir), {
      homeDir,
      discoverAuthPlugins: false,
      discoverBrowserCdpPlugin: false,
      paneCommandHub: hub,
    })

    try {
      // 1. Auto-default conversationId from CORDISX_CONVERSATION_ID
      const opened = await executePaneCommand(
        [
          'open',
          '--type',
          'browser-cdp',
          '--node',
          'node_0123456789abcdef01234567',
          '--url',
          'https://cordisx.dev/docs',
          '--profile',
          'local-chrome-discover',
          '--title',
          'Docs Preview',
          '--pin',
          '--json',
        ],
        {
          managerOrigin: web.origin,
          env: { CORDISX_CONVERSATION_ID: 'conv_env_1' },
        },
      )
      const openJson = JSON.parse(opened.output) as {
        ok: boolean
        commandId: string
        deliveredClients: number
        command: PaneControlCommand
      }
      expect(openJson.ok).toBe(true)
      expect(openJson.deliveredClients).toBe(1)
      expect(openJson.command.conversationId).toBe('conv_env_1')
      expect(openJson.command.type).toBe('browser-cdp')
      expect(openJson.command.targetNodeId).toBe('node_0123456789abcdef01234567')
      expect(openJson.command.title).toBe('Docs Preview')
      expect(openJson.command.pin).toBe(true)
      expect(openJson.command.scope).toBe('global')
      expect(openJson.command.params).toEqual({
        url: 'https://cordisx.dev/docs',
        profileId: 'local-chrome-discover',
      })

      // 2. Fallback to CORDISX_THREAD_ID for desktop-cua / mobile-adb / side-conversation shortcuts
      await executePaneCommand(
        ['open', '--type', 'desktop-cua', '--app', 'Finder', '--window', 'Projects', '--json'],
        { managerOrigin: web.origin, env: { CORDISX_THREAD_ID: 'thr_env_2' } },
      )
      await executePaneCommand(
        ['open', '--type', 'mobile-adb', '--device', 'emulator-5554', '--json'],
        { managerOrigin: web.origin, env: { CORDISX_THREAD_ID: 'thr_env_2' } },
      )
      await executePaneCommand(
        ['open', '--type', 'side-conversation', '--thread', 'thr_side_9', '--json'],
        { managerOrigin: web.origin, env: { CORDISX_THREAD_ID: 'thr_env_2' } },
      )

      expect(received[1]?.conversationId).toBe('thr_env_2')
      expect(received[1]?.params).toEqual({ appName: 'Finder', windowTitle: 'Projects' })
      expect(received[2]?.params).toEqual({ deviceSerial: 'emulator-5554' })
      expect(received[3]?.params).toEqual({ threadId: 'thr_side_9' })

      // 3. focus / update / close
      const focused = await executePaneCommand(['focus', 'pane_1', '--json'], {
        managerOrigin: web.origin,
        env: { CORDISX_CONVERSATION_ID: 'conv_env_1' },
      })
      expect(JSON.parse(focused.output).command).toMatchObject({
        action: 'focus',
        paneId: 'pane_1',
        conversationId: 'conv_env_1',
      })

      const updated = await executePaneCommand(
        [
          'update',
          'pane_1',
          '--url',
          'https://cordisx.dev/changelog',
          '--title',
          'Changelog',
          '--params',
          '{"zoom":1.2}',
          '--json',
        ],
        { managerOrigin: web.origin, env: { CORDISX_CONVERSATION_ID: 'conv_env_1' } },
      )
      expect(JSON.parse(updated.output).command).toMatchObject({
        action: 'update',
        paneId: 'pane_1',
        title: 'Changelog',
        params: { zoom: 1.2, url: 'https://cordisx.dev/changelog' },
      })

      const closed = await executePaneCommand(['close', 'pane_1', '--json'], {
        managerOrigin: web.origin,
        env: { CORDISX_CONVERSATION_ID: 'conv_env_1' },
      })
      expect(JSON.parse(closed.output).command).toMatchObject({
        action: 'close',
        paneId: 'pane_1',
        conversationId: 'conv_env_1',
      })

      // 4. list reads synced pane state scoped to CORDISX_CONVERSATION_ID (plus --all)
      hub.syncState(
        {
          clientId: 'conv-ui-1',
          conversationId: 'conv_env_1',
          activePaneId: 'pane_1',
          dockOpen: true,
          panes: [
            { paneId: 'pane_1', type: 'browser-cdp', title: 'Changelog', conversationId: 'conv_env_1', active: true },
            { paneId: 'pane_2', type: 'desktop-cua', title: 'Other Conv', conversationId: 'conv_other' },
          ],
        },
        { accountId: 'local-owner', isAdmin: true },
      )
      const listedScoped = await executePaneCommand(['list', '--json'], {
        managerOrigin: web.origin,
        env: { CORDISX_CONVERSATION_ID: 'conv_env_1' },
      })
      expect(JSON.parse(listedScoped.output).panes.map((p: { paneId: string }) => p.paneId)).toEqual(['pane_1'])

      const listedAll = await executePaneCommand(['list', '--all', '--json'], {
        managerOrigin: web.origin,
        env: { CORDISX_CONVERSATION_ID: 'conv_env_1' },
      })
      expect(JSON.parse(listedAll.output).panes.map((p: { paneId: string }) => p.paneId)).toEqual(['pane_1', 'pane_2'])
    } finally {
      await web.close()
    }
  })

  it('runs cordisx browser discover|profiles|start --open-pane|stop and offline discover fallback', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ method, url, body })

      if (url.endsWith('/api/session')) {
        return new Response(JSON.stringify({ token: 'tok_local' }), { status: 200 })
      }
      if (url.endsWith('/api/browser-cdp/discover')) {
        return new Response(
          JSON.stringify({
            endpoints: [
              {
                id: 'cdp-daily-1',
                browserName: 'Google Chrome',
                browserVersion: 'Chrome/159.0',
                source: 'devtools-active-port',
                label: 'Google Chrome (127.0.0.1)',
                targetCount: 4,
                discoveredAt: '2026-12-16T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/api/browser-cdp/profiles')) {
        return new Response(
          JSON.stringify({
            profiles: [
              {
                id: 'local-chrome-discover',
                name: '本机 Chrome 自动发现',
                mode: 'auto-discover',
                enabled: true,
                meshAccessLevel: 'interact',
              },
              {
                id: 'managed-isolated-chrome',
                name: '隔离托管 Chrome',
                mode: 'managed-launch',
                enabled: true,
                meshAccessLevel: 'interact',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/api/browser-cdp/sessions') && method === 'POST') {
        return new Response(
          JSON.stringify({
            session: {
              sessionId: 'bs-live-001',
              profileId: body?.profileId ?? 'local-chrome-discover',
              profileName: '本机 Chrome 自动发现',
              mode: 'auto-discover',
              status: 'connected',
              activeUrl: 'about:blank',
              meshDeviceId: 'browser:bs-live-001',
            },
          }),
          { status: 201 },
        )
      }
      if (url.endsWith('/api/browser-cdp/sessions/bs-live-001/navigate')) {
        return new Response(JSON.stringify({ ok: true, url: body?.url }), { status: 200 })
      }
      if (url.endsWith('/api/pane-control/commands')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 'cordisx.pane-control/v1',
            ok: true,
            commandId: 'pcmd_open_browser',
            deliveredClients: 1,
            command: {
              schemaVersion: 'cordisx.pane-control/v1',
              commandId: 'pcmd_open_browser',
              ts: '2026-12-16T00:00:01Z',
              ...body,
            },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/api/browser-cdp/sessions/bs-live-001') && method === 'DELETE') {
        return new Response(JSON.stringify({ stopped: true, sessionId: 'bs-live-001' }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 })
    }

    const discovered = await executeBrowserCommand(['discover', '--json'], {
      managerOrigin: 'http://127.0.0.1:19999',
      fetch: mockFetch,
    })
    expect(JSON.parse(discovered.output).endpoints[0].id).toBe('cdp-daily-1')

    const profiles = await executeBrowserCommand(['profiles', '--json'], {
      managerOrigin: 'http://127.0.0.1:19999',
      fetch: mockFetch,
    })
    expect(JSON.parse(profiles.output).profiles).toHaveLength(2)

    const started = await executeBrowserCommand(
      ['start', '--mode', 'auto-discover', '--url', 'https://cordisx.dev', '--open-pane', '--json'],
      {
        managerOrigin: 'http://127.0.0.1:19999',
        env: { CORDISX_CONVERSATION_ID: 'conv_browser_7' },
        fetch: mockFetch,
      },
    )
    const startedJson = JSON.parse(started.output) as {
      ok: boolean
      navigated: boolean
      session: { sessionId: string; activeUrl: string }
      paneCommand: { commandId: string; command: PaneControlCommand }
    }
    expect(startedJson.ok).toBe(true)
    expect(startedJson.navigated).toBe(true)
    expect(startedJson.session.sessionId).toBe('bs-live-001')
    expect(startedJson.session.activeUrl).toBe('https://cordisx.dev')
    expect(startedJson.paneCommand.commandId).toBe('pcmd_open_browser')
    expect(startedJson.paneCommand.command).toMatchObject({
      action: 'open',
      type: 'browser-cdp',
      conversationId: 'conv_browser_7',
      params: {
        sessionId: 'bs-live-001',
        profileId: 'local-chrome-discover',
        url: 'https://cordisx.dev',
      },
    })

    const stopped = await executeBrowserCommand(['stop', 'bs-live-001', '--json'], {
      managerOrigin: 'http://127.0.0.1:19999',
      fetch: mockFetch,
    })
    expect(JSON.parse(stopped.output)).toEqual({ stopped: true, sessionId: 'bs-live-001' })

    // Offline localDiscover fallback when Manager is unreachable
    const offlineDiscover = await executeBrowserCommand(['discover', '--json'], {
      managerOrigin: 'http://127.0.0.1:1',
      fetch: async () => {
        throw new Error('ECONNREFUSED')
      },
      localDiscover: async () => [
        {
          id: 'cdp-offline-1',
          browserName: 'Google Chrome',
          source: 'devtools-active-port',
          label: 'Local Chrome',
          targetCount: 2,
          discoveredAt: '2026-12-16T00:00:00Z',
        },
      ],
    })
    const offlineJson = JSON.parse(offlineDiscover.output) as { source: string; endpoints: { id: string }[] }
    expect(offlineJson.source).toBe('local-fallback')
    expect(offlineJson.endpoints[0]?.id).toBe('cdp-offline-1')
  })

  it('runs cordisx device list|discover-ssh|connect-ssh|enable-capability with Mesh RBAC', async () => {
    const meshService = new MeshNodeService({
      homeDir,
      autoInitIfPresent: false,
      disableBuiltinCuaAdapter: true,
      includeGlobalCapabilities: false,
    })
    await meshService.init({ displayName: 'MacBook Studio' })
    meshService.capabilities.registerDeviceEndpoint({
      id: 'browser:bs-demo-1',
      displayName: 'Daily Chrome CDP',
      kind: 'browser',
      deviceClass: 'abstract',
      carrier: 'cdp',
      health: 'healthy',
      capabilityIds: ['browser-cdp'],
      defaultAccessLevel: 'comment-inspect',
    })
    meshService.capabilities.registerHandler({
      id: 'desktop-cua',
      describe: () => ({
        id: 'desktop-cua',
        kind: 'desktop',
        deviceClass: 'physical',
        carrier: 'cua-driver',
        label: 'Desktop CUA',
        version: '1.0.0',
        available: true,
        transport: 'local',
        actions: ['list_windows', 'screenshot', 'click'],
        defaultAccessLevel: 'disabled',
      }),
      invoke: async () => ({ ok: true }),
    })

    const accountStore = new ManagerAccountStore(homeDir)
    const member = await accountStore.upsertExternalLogin({
      providerId: 'mock-oauth',
      subject: 'member-dev',
      displayName: 'Member User',
      allowSelfRegistration: true,
    })
    await accountStore.updateAccount(member.account.accountId, { status: 'active', role: 'member' })
    const apiKeyStore = new ApiKeyStore(homeDir)
    const memberKey = await apiKeyStore.createKey({
      kind: 'user',
      name: 'Member Key',
      accountId: member.account.accountId,
      createdByAccountId: member.account.accountId,
    })
    expect(memberKey.ok).toBe(true)
    if (!memberKey.ok) return

    const web = await startManagerWeb(createTestOwner(homeDir), {
      homeDir,
      meshService,
      discoverAuthPlugins: false,
      discoverBrowserCdpPlugin: false,
    })

    try {
      // 1. Unified physical + abstract device list
      const allDevices = await executeDeviceCommand(['list', '--json'], { managerOrigin: web.origin })
      const allJson = JSON.parse(allDevices.output) as {
        ok: boolean
        physicalCount: number
        abstractCount: number
        devices: readonly { id: string; deviceClass: string; kind: string }[]
      }
      expect(allJson.ok).toBe(true)
      expect(allJson.physicalCount).toBeGreaterThanOrEqual(1)
      expect(allJson.abstractCount).toBe(1)
      expect(allJson.devices.some(d => d.id === 'browser:bs-demo-1' && d.deviceClass === 'abstract')).toBe(true)

      const abstractOnly = await executeDeviceCommand(['list', '--class', 'abstract', '--kind', 'browser', '--json'], {
        managerOrigin: web.origin,
      })
      const absJson = JSON.parse(abstractOnly.output) as { devices: readonly { id: string }[] }
      expect(absJson.devices.map(d => d.id)).toEqual(['browser:bs-demo-1'])

      // 2. enable-capability succeeds for local owner/admin and fails closed (403) for non-admin user API key
      const enabledCap = await executeDeviceCommand(
        ['enable-capability', 'self', 'desktop-cua', '--level', 'interact', '--json'],
        { managerOrigin: web.origin },
      )
      expect(JSON.parse(enabledCap.output)).toMatchObject({
        ok: true,
        capabilityId: 'desktop-cua',
        effectiveAccessLevel: 'interact',
      })

      await expect(
        executeDeviceCommand(
          ['enable-capability', 'self', 'desktop-cua', '--level', 'full-control', '--json'],
          { managerOrigin: web.origin, apiKey: memberKey.rawKey },
        ),
      ).rejects.toThrow(/host\.mesh\.manage|FORBIDDEN/iu)

      // 3. discover-ssh & connect-ssh wire cleanly to /api/mesh/discovery/ssh and /api/mesh/discovery/ssh/enable
      const sshCalls: Array<{ method: string; url: string; body?: unknown; headers?: Record<string, string> }> = []
      const sshMockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        sshCalls.push({ method, url, body, headers: init?.headers as Record<string, string> | undefined })
        if (url.includes('/api/mesh/discovery/ssh?refresh=1')) {
          return new Response(
            JSON.stringify({
              schemaVersion: 'mesh/v1',
              ok: true,
              scannedAt: '2026-12-16T00:00:00Z',
              sshConfigPath: '~/.ssh/config',
              candidates: [
                {
                  hostAlias: 'gear-dev',
                  hostname: '10.37.51.228',
                  status: 'cordisx-ready',
                  hasCordisx: true,
                  alreadyPaired: false,
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (url.endsWith('/api/mesh/discovery/ssh/enable')) {
          return new Response(
            JSON.stringify({
              schemaVersion: 'mesh/v1',
              ok: true,
              carrier: 'ssh',
              sshHostAlias: body?.hostAlias,
              hostname: '10.37.51.228',
              port: 22,
              zoneId: body?.zoneId ?? 'zone:default',
              node: { nodeId: 'node_aaaaaaaaaaaaaaaaaaaaaaaa', displayName: 'gear-dev' },
              alreadyConnected: false,
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 })
      }

      const sshDisc = await executeDeviceCommand(['discover-ssh', '--json'], {
        managerOrigin: 'http://127.0.0.1:19999',
        apiKey: 'cxk_adm_test_key_12345678901234567890123456789012',
        fetch: sshMockFetch,
      })
      expect(JSON.parse(sshDisc.output).candidates[0].hostAlias).toBe('gear-dev')
      expect(sshCalls[0]?.headers?.[API_KEY_HEADER_NAME]).toBe('cxk_adm_test_key_12345678901234567890123456789012')

      const sshConn = await executeDeviceCommand(
        ['connect-ssh', 'gear-dev', '--zone', 'zone:dev', '--json'],
        {
          managerOrigin: 'http://127.0.0.1:19999',
          apiKey: 'cxk_adm_test_key_12345678901234567890123456789012',
          fetch: sshMockFetch,
        },
      )
      expect(JSON.parse(sshConn.output)).toMatchObject({
        ok: true,
        sshHostAlias: 'gear-dev',
        zoneId: 'zone:dev',
      })

      // Fail-closed validation against unsafe SSH host aliases (e.g. option injection)
      await expect(
        executeDeviceCommand(['connect-ssh', '-oProxyCommand=evil', '--json'], {
          managerOrigin: 'http://127.0.0.1:19999',
          apiKey: 'cxk_adm_test_key_12345678901234567890123456789012',
          fetch: sshMockFetch,
        }),
      ).rejects.toThrow(/Invalid SSH host alias|Unknown option/iu)
    } finally {
      await web.close()
      await meshService.close()
    }
  })
})
