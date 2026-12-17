import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CHANNEL_SERVICE_CONFIG_INITIAL,
  type ChannelRuntimeSnapshot,
  type ChannelTenantRef,
  parseChannelServiceConfig,
} from '@cordisx/channel-runtime'
import { createLocalMeshChannelBridge } from '../packages/cli/src/cli/local-mesh-channel-bridge.js'
import { LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import type { HomeConfigPluginServiceProfile, JsonValue } from '../packages/cli/src/config/home-config.js'
import { ServiceConfigConflictError } from '../packages/cli/src/config/service-config.js'
import {
  type ChannelManagerLogRecord,
  createChannelManagerApi,
} from '../packages/cli/src/launcher/channel-manager-api.js'
import type { LocalChannelService } from '../packages/cli/src/launcher/channel-service.js'
import type { CordisXConfigPlugin } from '../packages/cli/src/launcher/config.js'
import {
  type LauncherKeychainBackend,
  LauncherKeychainError,
  LauncherSecretStore,
} from '../packages/cli/src/launcher/secret-store.js'
import type { HostServiceConfigPersistence } from '../packages/cli/src/launcher/service-config.js'
import {
  handleMeshLocalManagerApiRoutes,
  handleMeshPeerHttpRoutes,
  MESH_DEFAULT_ZONE_ID,
  type MeshChannelAccountSummary,
  type MeshChannelOverviewResponse,
  type MeshLocalChannelBridge,
  MeshNodeService,
  type MeshPeerLinkPolicy,
} from '../packages/cli/src/mesh/index.js'

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

function makeMockResponse(): {
  readonly response: ServerResponse
  readonly status: () => number
  readonly body: () => Record<string, unknown>
} {
  let statusCode = 0
  let raw = ''
  const response = {
    headersSent: false,
    writableEnded: false,
    writeHead(code: number) {
      statusCode = code
      this.headersSent = true
      return response
    },
    end(chunk?: string) {
      if (chunk) raw += chunk
      this.writableEnded = true
      return response
    },
  } as unknown as ServerResponse
  return {
    response,
    status: () => statusCode,
    body: () => (raw ? JSON.parse(raw) as Record<string, unknown> : {}),
  }
}

function createMemorySecretBackend(): {
  readonly backend: LauncherKeychainBackend
  readonly items: Map<string, string>
} {
  const items = new Map<string, string>()
  const key = (service: string, account: string) => `${service}::${account}`
  return {
    items,
    backend: {
      async read(service, account) {
        const value = items.get(key(service, account))
        if (value === undefined) throw new LauncherKeychainError('MISSING')
        return value
      },
      async upsert(service, account, value) {
        items.set(key(service, account), value)
      },
      async remove(service, account) {
        if (!items.delete(key(service, account))) throw new LauncherKeychainError('MISSING')
      },
      async status(service, account) {
        return items.has(key(service, account)) ? 'set' : 'unset'
      },
    },
  }
}

function createMemoryServiceConfigPersistence(
  initialConfig: JsonValue = CHANNEL_SERVICE_CONFIG_INITIAL as unknown as JsonValue,
): {
  readonly persistence: HostServiceConfigPersistence
  readonly getState: () => HomeConfigPluginServiceProfile
  setFailNextStage(fail: boolean): void
} {
  let state: HomeConfigPluginServiceProfile = {
    revision: 0,
    lastGoodRevision: 0,
    config: structuredClone(initialConfig),
  }
  let failNextStage = false
  return {
    getState: () => structuredClone(state),
    setFailNextStage(fail: boolean) {
      failNextStage = fail
    },
    persistence: {
      async read() {
        return structuredClone(state)
      },
      async stage(input) {
        if (failNextStage) {
          failNextStage = false
          throw new Error('simulated stage failure')
        }
        if (state.revision !== input.expectedRevision || state.candidate !== undefined) {
          throw new ServiceConfigConflictError(state.revision)
        }
        const candidateRevision = state.revision + 1
        state = {
          ...state,
          candidate: {
            revision: candidateRevision,
            generation: input.generation,
            ownerToken: input.ownerToken,
            applies: input.applies,
            config: structuredClone(input.config),
            stagedAt: new Date().toISOString(),
          },
        }
        return { revision: state.revision, candidateRevision }
      },
      async commit(input) {
        if (!state.candidate || state.candidate.revision !== input.candidateRevision) {
          throw new ServiceConfigConflictError(state.revision)
        }
        const nextRev = state.candidate.revision
        state = {
          revision: nextRev,
          lastGoodRevision: nextRev,
          config: structuredClone(state.candidate.config),
        }
        return { revision: state.revision, lastGoodRevision: state.lastGoodRevision }
      },
      async abort() {
        const { candidate: _candidate, ...rest } = state
        state = rest
      },
      async markAppRestartApplied() {
        return { revision: state.revision, lastGoodRevision: state.lastGoodRevision }
      },
    },
  }
}

interface FakeChannelHarness {
  readonly bridge: MeshLocalChannelBridge
  readonly secretItems: Map<string, string>
  readonly getStoredConfig: () => ReturnType<typeof parseChannelServiceConfig>
  readonly getRevision: () => number
  readonly reconnectCalls: ChannelTenantRef[]
  readonly setFailNextStage: (fail: boolean) => void
  readonly addAuditLog: (entry: {
    readonly id: string
    readonly ref: ChannelTenantRef
    readonly action: string
    readonly outcome: string
    readonly recordedAt: string
  }) => void
}

function createFakeChannelHarness(options: {
  readonly homeDir: string
  readonly initialConfig?: JsonValue
  readonly validateCredentials?: (input: { adapterId: string; accountId: string; secret: string }) => Promise<void>
  readonly discoverTenant?: (input: { adapterId: string; accountId: string; secret: string }) => Promise<string>
}): FakeChannelHarness {
  const { backend, items: secretItems } = createMemorySecretBackend()
  const secretStore = new LauncherSecretStore({
    platform: 'linux',
    backend,
    silentReadBackend: backend,
    homeDir: options.homeDir,
  })
  const store = createMemoryServiceConfigPersistence(options.initialConfig)

  let activeGeneration = 'gen-1'
  let genSeq = 1
  let activeConfig = parseChannelServiceConfig(store.getState().config)
  const reconnectCalls: ChannelTenantRef[] = []
  const auditLogs: Array<{
    readonly auditId: string
    readonly recordedAt: string
    readonly accountKey: string
    readonly generation: number
    readonly operationId: string
    readonly action: string
    readonly outcome: string
  }> = []

  const buildRuntimeSnapshot = (): ChannelRuntimeSnapshot => ({
    observedAt: new Date().toISOString(),
    accounts: activeConfig.connections.map(conn => ({
      ref: { ...conn.ref },
      adapterKind: conn.adapterKind,
      implementationStatus: conn.adapterKind === 'simulator' ? 'verified' : 'implemented',
      connectionState: conn.enabled ? 'ready' : 'disabled',
      secretState: conn.adapterKind === 'simulator' ? 'unavailable' : 'ready',
      generation: genSeq,
      lastGoodRevision: store.getState().lastGoodRevision,
      inbound: { pending: 0, retrying: 0, deadLetter: 0 },
      outbound: { pending: 0, retrying: 0, deadLetter: 0 },
    })),
  })

  const fakeRuntime = {
    snapshot: buildRuntimeSnapshot,
    auditSnapshot: () => [...auditLogs],
  } as unknown as import('@cordisx/channel-runtime').ChannelRuntime

  const manager = createChannelManagerApi({
    active: () => ({ generation: activeGeneration, runtime: fakeRuntime }),
    identity: ref => ({ accountName: `Bot ${ref.accountId}` }),
    connection: async (action, ref) => {
      if (action === 'reconnect') {
        reconnectCalls.push(ref)
        genSeq += 1
        activeGeneration = `gen-${genSeq}`
        auditLogs.push({
          auditId: `audit-reconnect-${genSeq}`,
          recordedAt: new Date(Date.UTC(2026, 11, 18, 0, 0, genSeq)).toISOString(),
          accountKey: JSON.stringify([ref.adapterId, ref.accountId, ref.tenantId]),
          generation: genSeq,
          operationId: `op-${genSeq}`,
          action: 'connection.reconnect',
          outcome: 'applied',
        })
        return 'applied'
      }
      return 'applied'
    },
  })

  const service = {
    managementOwner: () => undefined,
    generation: () => activeGeneration,
    async start(config: unknown) {
      activeConfig = parseChannelServiceConfig(config)
      return activeGeneration
    },
    async stop() {
      return undefined
    },
    async restart(candidate: unknown) {
      const prevConfig = activeConfig
      const prevGen = activeGeneration
      activeConfig = parseChannelServiceConfig(candidate)
      genSeq += 1
      activeGeneration = `gen-${genSeq}`
      return {
        generation: activeGeneration,
        async rollback() {
          activeConfig = prevConfig
          activeGeneration = prevGen
        },
        async finalize() {},
      }
    },
    snapshot: buildRuntimeSnapshot,
    identity: (ref: ChannelTenantRef) => ({ accountName: `Bot ${ref.accountId}` }),
    auditSnapshot: () => [...auditLogs],
    readManagementSnapshot: async () => undefined,
    manager,
    conversationAccess: () => undefined,
    observeInputs: () => () => {},
    setConversationManager: () => {},
    observeCardActions: () => () => {},
    setPairingHandler: () => {},
    dispose: async () => {},
  } as unknown as LocalChannelService

  const entryPath = path.join(options.homeDir, 'channel-plugin', 'index.mjs')
  const plugin: CordisXConfigPlugin = {
    id: 'channel',
    enabled: true,
    entry: entryPath,
    source: pathToFileURL(entryPath).href,
    config: {},
  }

  const bridge = createLocalMeshChannelBridge({
    homeDir: options.homeDir,
    configPath: path.join(options.homeDir, 'cordisx.json'),
    profileId: 'default',
    generation: 'owner-gen-1',
    getOwner: () => ({ plugin, service }),
    persistence: store.persistence,
    secretStore,
    validateCredentials: options.validateCredentials ?? (async ({ secret }) => {
      if (secret === 'bad-secret') throw new Error('CREDENTIAL_VALIDATION_FAILED')
    }),
    discoverTenant: options.discoverTenant ?? (async ({ accountId }) => `tenant_${accountId}`),
  })

  return {
    bridge,
    secretItems,
    getStoredConfig: () => parseChannelServiceConfig(store.getState().config),
    getRevision: () => store.getState().revision,
    reconnectCalls,
    setFailNextStage: store.setFailNextStage,
    addAuditLog(entry) {
      auditLogs.push({
        auditId: entry.id,
        recordedAt: entry.recordedAt,
        accountKey: JSON.stringify([entry.ref.adapterId, entry.ref.accountId, entry.ref.tenantId]),
        generation: genSeq,
        operationId: `op-${entry.id}`,
        action: entry.action,
        outcome: entry.outcome,
      })
    },
  }
}

interface StartedChannelMeshNode {
  readonly service: MeshNodeService
  readonly server: Server
  readonly origin: string
  readonly nodeId: string
  readonly harness?: FakeChannelHarness
  closeServerOnly(): Promise<void>
}

async function startChannelMeshNode(options: {
  readonly displayName: string
  readonly withChannel?: boolean
  readonly legacy404?: boolean
  readonly injectLeakedSecretInSnapshot?: boolean
  readonly initialConfig?: JsonValue
}): Promise<StartedChannelMeshNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-channel-'))
  let origin = ''
  const harness = options.withChannel
    ? createFakeChannelHarness({
      homeDir,
      ...(options.initialConfig ? { initialConfig: options.initialConfig } : {}),
    })
    : undefined

  const bridge: MeshLocalChannelBridge | undefined = harness
    ? options.injectLeakedSecretInSnapshot
      ? {
        ...harness.bridge,
        async getSnapshot() {
          const snap = await harness.bridge.getSnapshot()
          return {
            ...snap,
            accounts: snap.accounts.map(acc => ({
              ...acc,
              appSecret: 'SHOULD_NEVER_LEAK',
              secretRef: 'host-secret:channel/default/leaked',
            } as unknown as MeshChannelAccountSummary)),
          }
        },
      }
      : harness.bridge
    : undefined

  const service = new MeshNodeService({
    homeDir,
    autoInitIfPresent: false,
    includeGlobalCapabilities: false,
    disableBuiltinAdbAdapter: true,
    disableBuiltinCuaAdapter: true,
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
    ...(bridge ? { getLocalChannelBridge: () => bridge } : {}),
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? '/'
    if (options.legacy404 && rawUrl.startsWith('/mesh/v1/channels/')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
      return
    }
    if (await handleMeshPeerHttpRoutes({ request: req, response: res, service })) {
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  origin = `http://127.0.0.1:${port}`

  const identity = await service.init({ displayName: options.displayName })

  const closeServerOnly = async () => {
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }

  cleanupQueue.push(async () => {
    await service.close()
    if (server.listening) await closeServerOnly()
    await rm(homeDir, { recursive: true, force: true })
  })

  return {
    service,
    server,
    origin,
    nodeId: identity.nodeId,
    ...(harness ? { harness } : {}),
    closeServerOnly,
  }
}

async function pairNodes(
  inviter: StartedChannelMeshNode,
  joiner: StartedChannelMeshNode,
  linkPolicy?: MeshPeerLinkPolicy,
): Promise<void> {
  const invite = await inviter.service.createInvite({
    endpointOverride: inviter.origin,
    ...(linkPolicy ? { linkPolicy } : {}),
  })
  await joiner.service.joinWithInviteToken({
    token: invite.token,
    selfEndpointOverride: joiner.origin,
  })
}

async function callLocalManagerApi(input: {
  readonly service: MeshNodeService
  readonly method: string
  readonly pathname: string
  readonly query?: Record<string, string>
  readonly body?: Record<string, unknown>
  readonly principal?: ManagerPrincipal
  readonly canManageChannels?: boolean
}) {
  const mock = makeMockResponse()
  const searchParams = new URLSearchParams(input.query ?? {})
  const handled = await handleMeshLocalManagerApiRoutes({
    method: input.method,
    pathname: input.pathname,
    searchParams,
    ...(input.body ? { body: input.body } : {}),
    principal: input.principal ?? LOCAL_OWNER_PRINCIPAL,
    ...(input.canManageChannels !== undefined ? { canManageChannels: input.canManageChannels } : {}),
    response: mock.response,
    service: input.service,
  })
  expect(handled).toBe(true)
  return { status: mock.status(), body: mock.body() }
}

describe('Mesh Channel Proxy routes (local + peer-to-peer)', () => {
  it('supports all 5 endpoints on self node, strips secrets, preserves blank appSecret on PATCH, and paginates logs', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'MacBook Local', withChannel: true })
    const harness = nodeA.harness!

    // 1. Create Feishu connection on self node
    const created = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Ops Bot',
        selectors: ['direct', 'mentions'],
        appId: 'cli_a1b2c3d4',
        appSecret: 'super-secret-value-1',
      },
    })
    expect(created.status).toBe(200)
    expect(created.body.ok).toBe(true)
    expect(created.body.status).toBe('applied')
    expect(typeof created.body.connectionToken).toBe('string')
    expect(created.body.revision).toBe(1)

    const token = created.body.connectionToken as string
    const storedAfterCreate = harness.getStoredConfig()
    expect(storedAfterCreate.connections).toHaveLength(1)
    const originalSecretRef = storedAfterCreate.connections[0]!.secretRef!
    expect(originalSecretRef).toMatch(/^host-secret:channel\/default\//)
    expect([...harness.secretItems.values()]).toContain('super-secret-value-1')

    // 2. Overview returns public fields and NEVER leaks appSecret / secretRef
    const overviewRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
    })
    expect(overviewRes.status).toBe(200)
    const overview = overviewRes.body as unknown as MeshChannelOverviewResponse
    expect(overview.ok).toBe(true)
    expect(overview.selfNodeId).toBe(nodeA.nodeId)
    expect(overview.nodes).toHaveLength(1)
    const selfNode = overview.nodes[0]!
    expect(selfNode.isSelf).toBe(true)
    expect(selfNode.online).toBe(true)
    expect(selfNode.revision).toBe(1)
    expect(selfNode.accounts).toHaveLength(1)
    const acc = selfNode.accounts[0]!
    expect(acc.connectionToken).toBe(token)
    expect(acc.adapterKind).toBe('feishu')
    expect(acc.displayName).toBe('Ops Bot')
    expect(acc.accountName).toBe('Bot cli_a1b2c3d4')
    expect(acc.connectionState).toBe('ready')
    expect(acc.configurationState).toBe('ready')
    expect(acc.selectors).toEqual(['direct', 'mentions'])
    expect(acc.appId).toBe('cli_a1b2c3d4')
    expect(acc.tenantId).toBe('tenant_cli_a1b2c3d4')
    expect('appSecret' in acc).toBe(false)
    expect('secretRef' in acc).toBe(false)
    expect(JSON.stringify(overview)).not.toContain('super-secret-value-1')
    expect(JSON.stringify(overview)).not.toContain('host-secret:')

    // 3. PATCH with blank/omitted appSecret MUST preserve existing secretRef and stored secret
    const patchedBlank = await callLocalManagerApi({
      service: nodeA.service,
      method: 'PATCH',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${encodeURIComponent(token)}`,
      body: {
        displayName: 'Ops Bot Renamed',
        selectors: ['direct', 'group'],
        appSecret: '   ',
      },
    })
    expect(patchedBlank.status).toBe(200)
    expect(patchedBlank.body.ok).toBe(true)
    expect(patchedBlank.body.revision).toBe(2)

    const storedAfterBlankPatch = harness.getStoredConfig()
    expect(storedAfterBlankPatch.connections[0]!.secretRef).toBe(originalSecretRef)
    expect((storedAfterBlankPatch.connections[0] as { displayName?: string }).displayName).toBe('Ops Bot Renamed')
    expect((storedAfterBlankPatch.connections[0] as { selectors?: readonly string[] }).selectors).toEqual([
      'direct',
      'group',
    ])

    // 3b. PATCH with non-empty appSecret rotates the stored secret
    const patchedSecret = await callLocalManagerApi({
      service: nodeA.service,
      method: 'PATCH',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${encodeURIComponent(token)}`,
      body: {
        appSecret: 'rotated-secret-value-2',
      },
    })
    expect(patchedSecret.status).toBe(200)
    expect(patchedSecret.body.ok).toBe(true)
    expect(patchedSecret.body.revision).toBe(3)
    const rotatedSecretRef = harness.getStoredConfig().connections[0]!.secretRef!
    expect(rotatedSecretRef).not.toBe(originalSecretRef)
    expect([...harness.secretItems.values()]).toContain('rotated-secret-value-2')

    // 4. Actions: disable -> enable -> reconnect, and reject unsupported action
    const disableRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.disable' },
    })
    expect(disableRes.status).toBe(200)
    expect(disableRes.body.ok).toBe(true)
    expect(harness.getStoredConfig().connections[0]!.enabled).toBe(false)

    const enableRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.enable' },
    })
    expect(enableRes.status).toBe(200)
    expect(enableRes.body.ok).toBe(true)
    expect(harness.getStoredConfig().connections[0]!.enabled).toBe(true)

    const reconnectRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.reconnect' },
    })
    expect(reconnectRes.status).toBe(200)
    expect(reconnectRes.body.ok).toBe(true)
    expect(harness.reconnectCalls).toHaveLength(1)

    const invalidAction = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/action`,
      body: { operation: 'connection.delete' },
    })
    expect(invalidAction.status).toBe(400)
    expect(invalidAction.body.code).toBe('UNSUPPORTED_OPERATION')

    // 5. Logs pagination
    const connRef = harness.getStoredConfig().connections[0]!.ref
    harness.addAuditLog({
      id: 'log-1',
      ref: connRef,
      action: 'connection.start',
      outcome: 'applied',
      recordedAt: '2026-12-18T00:01:00.000Z',
    })
    harness.addAuditLog({
      id: 'log-2',
      ref: connRef,
      action: 'connection.retry',
      outcome: 'retrying',
      recordedAt: '2026-12-18T00:02:00.000Z',
    })
    harness.addAuditLog({
      id: 'log-3',
      ref: connRef,
      action: 'connection.stop',
      outcome: 'error',
      recordedAt: '2026-12-18T00:03:00.000Z',
    })

    const logsPage1 = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/logs`,
      query: { limit: '2' },
    })
    expect(logsPage1.status).toBe(200)
    expect(logsPage1.body.ok).toBe(true)
    const entries1 = logsPage1.body.entries as Array<Record<string, unknown>>
    expect(entries1).toHaveLength(2)
    expect(entries1[0]!.entryId).toBe('log-3')
    expect(entries1[0]!.event).toBe('connection.stopped')
    expect(entries1[0]!.level).toBe('error')
    expect(typeof logsPage1.body.nextCursor).toBe('string')

    const logsPage2 = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections/${
        encodeURIComponent(token)
      }/logs`,
      query: { limit: '2', cursor: logsPage1.body.nextCursor as string },
    })
    expect(logsPage2.status).toBe(200)
    expect((logsPage2.body.entries as unknown[]).length).toBeGreaterThanOrEqual(1)
  })

  it('fans out overview across online, legacy-404, unsupported-501, and offline peers and proxies all remote CRUD/action/log calls over Mutual-Ed25519', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'Local Hub', withChannel: true })
    const nodeB = await startChannelMeshNode({
      displayName: 'Remote Linux Peer',
      withChannel: true,
      injectLeakedSecretInSnapshot: true,
    })
    const nodeC = await startChannelMeshNode({ displayName: 'Legacy Peer', legacy404: true })
    const nodeD = await startChannelMeshNode({ displayName: 'No-Channel Peer', withChannel: false })
    const nodeE = await startChannelMeshNode({ displayName: 'Offline Peer', withChannel: true })

    await pairNodes(nodeA, nodeB)
    await pairNodes(nodeA, nodeC)
    await pairNodes(nodeA, nodeD)
    await pairNodes(nodeA, nodeE)

    // Shut down nodeE's HTTP server to simulate an unreachable/offline peer
    await nodeE.closeServerOnly()

    // Create a Feishu connection on remote Node B via Node A's proxy endpoint
    const remoteCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Remote Feishu Bot',
        selectors: ['direct', 'mentions'],
        appId: 'cli_remote999',
        appSecret: 'remote-top-secret',
      },
    })
    expect(remoteCreate.status).toBe(200)
    expect(remoteCreate.body.ok).toBe(true)
    expect(remoteCreate.body.status).toBe('applied')
    const remoteToken = remoteCreate.body.connectionToken as string
    expect(nodeB.harness!.getStoredConfig().connections).toHaveLength(1)
    const remoteOriginalSecretRef = nodeB.harness!.getStoredConfig().connections[0]!.secretRef!

    // Overview fan-out across all 5 nodes never fails and strips leaked secret fields from peer B
    const overviewRes = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
    })
    expect(overviewRes.status).toBe(200)
    const overview = overviewRes.body as unknown as MeshChannelOverviewResponse
    expect(overview.ok).toBe(true)
    expect(overview.selfNodeId).toBe(nodeA.nodeId)
    expect(overview.nodes).toHaveLength(5)
    expect(overview.nodes[0]!.nodeId).toBe(nodeA.nodeId)
    expect(overview.nodes[0]!.isSelf).toBe(true)

    const peerBNode = overview.nodes.find(n => n.nodeId === nodeB.nodeId)!
    expect(peerBNode.online).toBe(true)
    expect(peerBNode.error).toBeUndefined()
    expect(peerBNode.accounts).toHaveLength(1)
    expect(peerBNode.accounts[0]!.displayName).toBe('Remote Feishu Bot')
    expect(peerBNode.accounts[0]!.appId).toBe('cli_remote999')
    // Even though nodeB's bridge attempted to inject appSecret/secretRef, strict sanitization strips both!
    expect(JSON.stringify(peerBNode)).not.toContain('SHOULD_NEVER_LEAK')
    expect(JSON.stringify(peerBNode)).not.toContain('remote-top-secret')
    expect(JSON.stringify(peerBNode)).not.toContain('secretRef')

    const peerCNode = overview.nodes.find(n => n.nodeId === nodeC.nodeId)!
    expect(peerCNode.error).toBe('unsupported')
    expect(peerCNode.accounts).toEqual([])

    const peerDNode = overview.nodes.find(n => n.nodeId === nodeD.nodeId)!
    expect(peerDNode.error).toBe('unsupported')
    expect(peerDNode.accounts).toEqual([])

    const peerENode = overview.nodes.find(n => n.nodeId === nodeE.nodeId)!
    expect(peerENode.online).toBe(false)
    expect(peerENode.error).toBe('offline')
    expect(peerENode.accounts).toEqual([])

    // Remote PATCH with blank appSecret preserves remote secretRef
    const remotePatch = await callLocalManagerApi({
      service: nodeA.service,
      method: 'PATCH',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }`,
      body: {
        displayName: 'Remote Feishu Bot v2',
        selectors: ['direct'],
        appSecret: '',
      },
    })
    expect(remotePatch.status).toBe(200)
    expect(remotePatch.body.ok).toBe(true)
    expect(nodeB.harness!.getStoredConfig().connections[0]!.secretRef).toBe(remoteOriginalSecretRef)
    expect((nodeB.harness!.getStoredConfig().connections[0] as { displayName?: string }).displayName).toBe(
      'Remote Feishu Bot v2',
    )

    // Remote action: disable -> enable -> reconnect
    const remoteDisable = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }/action`,
      body: { operation: 'connection.disable' },
    })
    expect(remoteDisable.status).toBe(200)
    expect(nodeB.harness!.getStoredConfig().connections[0]!.enabled).toBe(false)

    const remoteReconnect = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }/action`,
      body: { operation: 'connection.reconnect' },
    })
    expect(remoteReconnect.status).toBe(200)
    expect(nodeB.harness!.reconnectCalls).toHaveLength(1)

    // Remote logs
    const remoteLogs = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections/${
        encodeURIComponent(remoteToken)
      }/logs`,
      query: { limit: '10' },
    })
    expect(remoteLogs.status).toBe(200)
    expect(remoteLogs.body.ok).toBe(true)
    expect((remoteLogs.body.entries as Array<Record<string, unknown>>).length).toBeGreaterThanOrEqual(1)
  })

  it('enforces RBAC on Manager Web routes and inbound/outbound edge control + RBAC on Peer routes', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'Controller A', withChannel: true })
    const nodeB = await startChannelMeshNode({ displayName: 'Target B', withChannel: true })

    // Pair with observe-only policy from A -> B: A can observe B, but cannot manage B!
    await pairNodes(nodeA, nodeB, {
      zoneId: MESH_DEFAULT_ZONE_ID,
      controlDirection: 'observe-only',
      exportScopes: ['*'],
      relayMembership: true,
    })

    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      shareId: 'share_test123',
      role: 'viewer',
      scope: {
        kind: 'session',
        providerId: 'codex',
        remoteSessionId: 'sess_1',
        allowLiveStream: false,
      },
    }
    const viewerPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: 'acc_viewer_1',
      role: 'viewer',
      displayName: 'Read-Only Viewer',
    }

    // Guest is blocked on all local manager channel endpoints
    const guestOverview = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
      principal: guestPrincipal,
    })
    expect(guestOverview.status).toBe(403)

    // Viewer can read overview, but is blocked from creating connections on self or remote
    const viewerOverview = await callLocalManagerApi({
      service: nodeA.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
      principal: viewerPrincipal,
      canManageChannels: false,
    })
    expect(viewerOverview.status).toBe(200)
    const viewerNodes = (viewerOverview.body as unknown as MeshChannelOverviewResponse).nodes
    expect(viewerNodes.find(n => n.nodeId === nodeB.nodeId)?.error).toBeUndefined()

    const viewerCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: { platform: 'simulator', displayName: 'Unauthorized Sim' },
      principal: viewerPrincipal,
      canManageChannels: false,
    })
    expect(viewerCreate.status).toBe(403)
    expect(viewerCreate.body.requiredScope).toBe('host.channels.manage')

    // Edge control: observe-only link allows overview read on B, but blocks write on B (403)
    const blockedRemoteCreate = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeB.nodeId)}/channels/connections`,
      body: { platform: 'simulator', displayName: 'Blocked By Edge Control' },
      principal: LOCAL_OWNER_PRINCIPAL,
      canManageChannels: true,
    })
    expect(blockedRemoteCreate.status).toBe(403)
    expect(String(blockedRemoteCreate.body.error)).toContain('edge-control-denied')

    // Direct peer-to-peer call from A to B with observe-only: B enforces inbound.manage denial even if A bypasses outbound check!
    const peerBEntry = nodeA.service.peerRegistry.getPeerSync(nodeB.nodeId)!
    const adminAssertion = nodeA.service.getAuth()!.signPrincipalAssertion(LOCAL_OWNER_PRINCIPAL)
    const directPeerWrite = await nodeA.service.httpClient.requestPeerJson({
      peer: peerBEntry.descriptor,
      method: 'POST',
      pathAndQuery: '/mesh/v1/channels/connections',
      body: { platform: 'simulator', displayName: 'Direct Bypass Attempt' },
      principalAssertion: adminAssertion,
    })
    expect(directPeerWrite.ok).toBe(false)
    expect(directPeerWrite.status).toBe(403)
    expect(directPeerWrite.errorMessage).toContain('edge-control-denied:inbound.manage')

    // Direct peer-to-peer call with viewer assertion on a mutual link: read allowed, write denied by peer.manage RBAC
    const nodeC = await startChannelMeshNode({ displayName: 'Mutual Target C', withChannel: true })
    await pairNodes(nodeA, nodeC, {
      zoneId: MESH_DEFAULT_ZONE_ID,
      controlDirection: 'mutual',
      exportScopes: ['*'],
      relayMembership: true,
    })
    const peerCEntry = nodeA.service.peerRegistry.getPeerSync(nodeC.nodeId)!
    const viewerAssertion = nodeA.service.getAuth()!.signPrincipalAssertion(viewerPrincipal)

    const directRead = await nodeA.service.httpClient.requestPeerJson({
      peer: peerCEntry.descriptor,
      method: 'GET',
      pathAndQuery: '/mesh/v1/channels/snapshot',
      principalAssertion: viewerAssertion,
    })
    expect(directRead.ok).toBe(true)
    expect(directRead.status).toBe(200)

    const directWriteAsViewer = await nodeA.service.httpClient.requestPeerJson({
      peer: peerCEntry.descriptor,
      method: 'POST',
      pathAndQuery: '/mesh/v1/channels/connections',
      body: { platform: 'simulator', displayName: 'Viewer Direct Write' },
      principalAssertion: viewerAssertion,
    })
    expect(directWriteAsViewer.ok).toBe(false)
    expect(directWriteAsViewer.status).toBe(403)
    expect(directWriteAsViewer.errorMessage).toContain('rbac-denied:peer.manage')

    // Guest assertion directly against peer snapshot is denied
    const guestAssertion = nodeA.service.getAuth()!.signPrincipalAssertion(guestPrincipal)
    const directReadAsGuest = await nodeA.service.httpClient.requestPeerJson({
      peer: peerCEntry.descriptor,
      method: 'GET',
      pathAndQuery: '/mesh/v1/channels/snapshot',
      principalAssertion: guestAssertion,
    })
    expect(directReadAsGuest.ok).toBe(false)
    expect(directReadAsGuest.status).toBe(403)
  })

  it('cleans up captured secret when config persistence fails and handles credential validation failures cleanly', async () => {
    const nodeA = await startChannelMeshNode({ displayName: 'Failure Safety Node', withChannel: true })
    const harness = nodeA.harness!

    // Failed credential validation rejects without writing any secret
    const badCreds = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Bad Creds Bot',
        selectors: ['direct'],
        appId: 'cli_badcreds',
        appSecret: 'bad-secret',
      },
    })
    expect(badCreds.status).toBe(400)
    expect(badCreds.body.ok).toBe(false)
    expect(badCreds.body.code).toBe('CREDENTIAL_VALIDATION_FAILED')
    expect(harness.secretItems.size).toBe(0)

    // Stage failure cleans up captured secret so no orphaned secret remains
    harness.setFailNextStage(true)
    const stageFail = await callLocalManagerApi({
      service: nodeA.service,
      method: 'POST',
      pathname: `/api/mesh/nodes/${encodeURIComponent(nodeA.nodeId)}/channels/connections`,
      body: {
        platform: 'feishu',
        displayName: 'Stage Fail Bot',
        selectors: ['direct'],
        appId: 'cli_stagefail',
        appSecret: 'valid-secret-that-must-rollback',
      },
    })
    expect(stageFail.body.ok).toBe(false)
    expect(harness.secretItems.size).toBe(0)
  })
})
