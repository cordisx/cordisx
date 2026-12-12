import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CORDISX_TOOL_PRESENTATION_CONTRACT } from '../packages/cli/src/cli/channel-tool-presentation.js'
import { loadChannelToolPresentationLabels } from '../packages/cli/src/cli/channel-tool-presentation-labels.js'

const rpc = vi.hoisted(() => vi.fn())
const homeConfigState = vi.hoisted(() => ({
  configPath: '/tmp/secret-cordisx-home-path/config.json',
  config: {
    defaultApp: 'codex',
    plugins: [] as unknown[],
    apps: { codex: { defaultProfile: 'default', profiles: { default: {} } } },
  },
}))
vi.mock('../packages/cli/src/config/home-config.js', () => ({
  resolveHomeConfigPath: () => homeConfigState.configPath,
  loadHomeConfig: async () => homeConfigState.config,
}))
vi.mock('../packages/cli/src/launcher/management-rpc.js', () => ({
  pluginManagementRpcPaths: () => ({ fixture: true }),
  readPluginManagementRpcEndpoint: async () => ({
    appId: 'codex',
    profileId: 'default',
    configPath: homeConfigState.configPath,
  }),
  usesNamespacedManagementRpc: async () => true,
  requestNamespacedManagementRpc: rpc,
  requestPluginManagementRpc: rpc,
}))
import { runConfiguredChannelCommand } from '../packages/cli/src/cli/channel-configured-command.js'

const tempDirs: string[] = []

async function createTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-tool-present-labels-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  homeConfigState.configPath = '/tmp/secret-cordisx-home-path/config.json'
  homeConfigState.config = {
    defaultApp: 'codex',
    plugins: [],
    apps: { codex: { defaultProfile: 'default', profiles: { default: {} } } },
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('channel tool presentation local label enrichment', () => {
  it('loads cached account, conversation, and sender display names safely without cross-account leaks or symlink reads', async () => {
    const homeDir = await createTempHome()
    const serviceConfigDir = path.join(homeDir, 'state', 'profiles', 'default', 'plugins', 'services', 'channel')
    const runtimeDir = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'channel-runtime')
    await mkdir(serviceConfigDir, { recursive: true })
    await mkdir(runtimeDir, { recursive: true })

    await writeFile(
      path.join(serviceConfigDir, 'runtime.json'),
      JSON.stringify({
        version: 1,
        pluginId: 'channel',
        serviceId: 'runtime',
        state: {
          revision: 1,
          lastGoodRevision: 1,
          config: {
            contract: 'cordisx.channel-service-config/v3',
            schemaVersion: 3,
            connections: [
              {
                ref: { adapterId: 'feishu', accountId: 'cli_dev', tenantId: 'tenant_dev' },
                adapterKind: 'feishu',
                displayName: 'miniapp gear[dev]',
                secretRef: 'host-secret:DO_NOT_LEAK_SECRET_REF',
              },
            ],
            pendingConnections: [],
          },
        },
      }),
    )
    await writeFile(
      path.join(runtimeDir, 'conversation-display.json'),
      JSON.stringify({
        schemaVersion: 1,
        records: [
          {
            ref: {
              adapterId: 'feishu',
              accountId: 'cli_dev',
              tenantId: 'tenant_dev',
              conversationId: 'oc_group_1',
              kind: 'group',
            },
            name: '研发协作群',
            avatar: { mediaType: 'image/png', data: 'SUPER_SECRET_AVATAR_BYTES_SHOULD_NOT_EMIT' },
            updatedAt: '2026-12-12T02:00:00.000Z',
          },
          {
            ref: {
              adapterId: 'feishu',
              accountId: 'cli_other',
              tenantId: 'tenant_other',
              conversationId: 'oc_isolated',
              kind: 'group',
            },
            name: '其他账号私密群',
            updatedAt: '2026-12-12T02:00:00.000Z',
          },
        ],
      }),
    )
    await writeFile(
      path.join(runtimeDir, 'sender-display.json'),
      JSON.stringify({
        schemaVersion: 1,
        records: [
          {
            ref: {
              adapterId: 'feishu',
              accountId: 'cli_dev',
              tenantId: 'tenant_dev',
              conversationId: 'ou_user_1',
              kind: 'direct',
            },
            name: '奉自利',
            updatedAt: '2026-12-12T02:46:19.888Z',
          },
        ],
      }),
    )

    // Non-enriched operations skip disk reads completely.
    expect(
      await loadChannelToolPresentationLabels({ homeDir, appId: 'codex', profileId: 'default', operation: 'memory' }),
    ).toBeUndefined()

    const resolver = await loadChannelToolPresentationLabels({
      homeDir,
      appId: 'codex',
      profileId: 'default',
      operation: 'send',
    })
    expect(resolver).toBeDefined()
    expect(resolver?.accountLabel?.({ adapterId: 'feishu', accountId: 'cli_dev', tenantId: 'tenant_dev' })).toBe(
      'miniapp gear[dev]',
    )
    expect(
      resolver?.targetLabel?.({
        adapterId: 'feishu',
        accountId: 'cli_dev',
        tenantId: 'tenant_dev',
        conversationId: 'oc_group_1',
        kind: 'group',
      }),
    ).toBe('研发协作群')
    // Falls back to sender-display.json for user IDs.
    expect(
      resolver?.targetLabel?.({
        adapterId: 'feishu',
        accountId: 'cli_dev',
        tenantId: 'tenant_dev',
        conversationId: 'ou_user_1',
        kind: 'direct',
      }),
    ).toBe('奉自利')
    // Never crosses account/tenant boundary when accountId is provided.
    expect(
      resolver?.targetLabel?.({
        adapterId: 'feishu',
        accountId: 'cli_dev',
        tenantId: 'tenant_dev',
        conversationId: 'oc_isolated',
        kind: 'group',
      }),
    ).toBeUndefined()

    // Symlinked display cache files are ignored safely.
    const symlinkHome = await createTempHome()
    const symlinkRuntimeDir = path.join(symlinkHome, 'apps', 'codex', 'profiles', 'default', 'channel-runtime')
    await mkdir(symlinkRuntimeDir, { recursive: true })
    await symlink(
      path.join(runtimeDir, 'conversation-display.json'),
      path.join(symlinkRuntimeDir, 'conversation-display.json'),
    )
    expect(
      await loadChannelToolPresentationLabels({
        homeDir: symlinkHome,
        appId: 'codex',
        profileId: 'default',
        operation: 'send',
      }),
    ).toBeUndefined()
  })

  it('enriches accountLabel/target.label via runConfiguredChannelCommand and never leaks secrets or home paths', async () => {
    const tempHome = await createTempHome()
    const runtimeDir = path.join(tempHome, 'apps', 'codex', 'profiles', 'default', 'channel-runtime')
    await mkdir(runtimeDir, { recursive: true })
    await writeFile(
      path.join(runtimeDir, 'conversation-display.json'),
      JSON.stringify({
        schemaVersion: 1,
        records: [
          {
            ref: {
              adapterId: 'feishu',
              accountId: 'cli_bot',
              tenantId: 'tenant_1',
              conversationId: 'oc_chat_sec',
              kind: 'direct',
            },
            name: '奉自利',
            avatar: { mediaType: 'image/png', data: 'AVATAR_SECRET_PAYLOAD_DO_NOT_EMIT' },
            updatedAt: '2026-12-12T02:46:19.888Z',
          },
        ],
      }),
    )

    homeConfigState.configPath = path.join(tempHome, 'config.json')
    homeConfigState.config = {
      defaultApp: 'codex',
      plugins: [
        {
          id: 'channel',
          services: {
            runtime: {
              profiles: {
                default: {
                  config: {
                    contract: 'cordisx.channel-service-config/v2',
                    schemaVersion: 2,
                    connections: [
                      {
                        ref: { adapterId: 'feishu', accountId: 'cli_bot', tenantId: 'tenant_1' },
                        displayName: 'miniapp gear[dev]',
                        secretRef: 'keychain:SUPER_SECRET_CREDENTIAL_HANDLE',
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      ],
      apps: { codex: { defaultProfile: 'default', profiles: { default: {} } } },
    }

    const secretContext = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718'
    const secretProgressToken = 'prog_secret_token_do_not_expose_12345'
    const secretCordisxHome = '/Users/private/.cordisx-secret-home'
    const secretThreadId = '01a10000-0000-7000-8000-secretthread'

    vi.stubEnv('CORDISX_HOME', secretCordisxHome)
    vi.stubEnv('CODEX_THREAD_ID', secretThreadId)

    rpc.mockResolvedValueOnce({
      status: 'ok',
      generation: 'gen-secret',
      operationId: 'op-progress-1',
      deliveryState: 'sent',
      receipt: {
        state: 'sent',
        externalMessageId: 'om_prog_1',
        deliveryId: 'delivery:secret-hash',
        updatedAt: '2026-12-12T06:24:00.000Z',
      },
    })

    const stdout = vi.fn()
    await runConfiguredChannelCommand([
      'send',
      '--profile',
      'default',
      '--context',
      secretContext,
      '--input',
      JSON.stringify({
        account: { adapterId: 'feishu', accountId: 'cli_bot', tenantId: 'tenant_1' },
        target: { id: 'oc_chat_sec', kind: 'direct', replyMode: 'conversation' },
        text: 'Working on it...',
        operationId: 'op-progress-1',
        progressToken: secretProgressToken,
      }),
    ], stdout)

    expect(stdout).toHaveBeenCalledOnce()
    const emitted = JSON.parse(stdout.mock.calls[0]![0]) as Record<string, unknown>
    expect(emitted.status).toBe('ok')
    expect(emitted.deliveryState).toBe('sent')
    expect(emitted.$cordisx).toEqual({
      contract: CORDISX_TOOL_PRESENTATION_CONTRACT,
      placement: 'promoted-message',
      type: 'channel.send',
      channel: { adapterId: 'feishu', platform: 'feishu', accountId: 'cli_bot', accountLabel: 'miniapp gear[dev]' },
      target: { id: 'oc_chat_sec', label: '奉自利', kind: 'direct', replyMode: 'conversation' },
      body: 'Working on it...',
      sentAt: '2026-12-12T06:24:00.000Z',
      status: 'sent',
      meta: {
        operationId: 'op-progress-1',
        externalMessageId: 'om_prog_1',
        deliveryState: 'sent',
        contentType: 'text',
      },
    })

    const serializedPresentation = JSON.stringify(emitted.$cordisx)
    for (
      const forbidden of [
        secretContext,
        secretProgressToken,
        secretCordisxHome,
        secretThreadId,
        tempHome,
        'SUPER_SECRET_CREDENTIAL_HANDLE',
        'AVATAR_SECRET_PAYLOAD_DO_NOT_EMIT',
        'delivery:secret-hash',
        'gen-secret',
        'progressToken',
        'tenant_1',
      ]
    ) {
      expect(serializedPresentation).not.toContain(forbidden)
    }
  })
})
