import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect } from 'vitest'
import {
  CHANNEL_SERVICE_CONFIG_INITIAL,
  type ChannelRuntime,
  type ChannelRuntimeSnapshot,
  type ChannelTenantRef,
  parseChannelServiceConfig,
} from '@cordisx/channel-runtime'
import { createLocalMeshChannelBridge } from '../../packages/cli/src/cli/local-mesh-channel-bridge.js'
import { LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../../packages/cli/src/cli/manager-auth-principal.js'
import type { HomeConfigPluginServiceProfile, JsonValue } from '../../packages/cli/src/config/home-config.js'
import { ServiceConfigConflictError } from '../../packages/cli/src/config/service-config.js'
import { createChannelManagerApi } from '../../packages/cli/src/launcher/channel-manager-api.js'
import type { LocalChannelService } from '../../packages/cli/src/launcher/channel-service.js'
import type { CordisXConfigPlugin } from '../../packages/cli/src/launcher/config.js'
import {
  type LauncherKeychainBackend,
  LauncherKeychainError,
  LauncherSecretStore,
} from '../../packages/cli/src/launcher/secret-store.js'
import type { HostServiceConfigPersistence } from '../../packages/cli/src/launcher/service-config.js'
import {
  handleMeshLocalManagerApiRoutes,
  handleMeshPeerHttpRoutes,
  type MeshChannelAccountSummary,
  type MeshLocalChannelBridge,
  MeshNodeService,
  type MeshPeerLinkPolicy,
} from '../../packages/cli/src/mesh/index.js'

export function makeMockResponse(): {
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

export interface FakeChannelHarness {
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
  } as unknown as ChannelRuntime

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

export interface StartedChannelMeshNode {
  readonly service: MeshNodeService
  readonly server: Server
  readonly origin: string
  readonly nodeId: string
  readonly harness?: FakeChannelHarness
  closeServerOnly(): Promise<void>
}

export async function startChannelMeshNode(
  cleanupQueue: Array<() => Promise<void>>,
  options: {
    readonly displayName: string
    readonly withChannel?: boolean
    readonly legacy404?: boolean
    readonly injectLeakedSecretInSnapshot?: boolean
    readonly initialConfig?: JsonValue
  },
): Promise<StartedChannelMeshNode> {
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

export async function pairNodes(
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

export async function callLocalManagerApi(input: {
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
