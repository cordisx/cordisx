import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CHANNEL_SERVICE_CONFIG_INITIAL,
  type ChannelRuntime,
  type ChannelRuntimeSnapshot,
  type ChannelTenantRef,
  type ChannelThreadRef,
  type ChannelTransportActivity,
  parseChannelServiceConfig,
} from '@cordisx/channel-runtime'
import type { RasterImageSnapshotV1 } from '@cordisx/protocol/raster-image/v1'
import { createLocalMeshChannelBridge } from '../../packages/cli/src/cli/local-mesh-channel-bridge.js'
import { LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../../packages/cli/src/cli/manager-auth-principal.js'
import type { HomeConfigPluginServiceProfile, JsonValue } from '../../packages/cli/src/config/home-config.js'
import { ServiceConfigConflictError } from '../../packages/cli/src/config/service-config.js'
import type { ChannelConversationConsumer } from '../../packages/cli/src/launcher/channel-conversation-consumer.js'
import { channelChatOperations } from '../../packages/cli/src/launcher/channel-chat-operations.js'
import { createChannelManagerApi } from '../../packages/cli/src/launcher/channel-manager-api.js'
import type { LocalChannelService } from '../../packages/cli/src/launcher/channel-service.js'
import type { CordisXConfigPlugin } from '../../packages/cli/src/launcher/config.js'
import type { FeishuSdkChannel } from '../../packages/cli/src/launcher/feishu-adapter.js'
import type { HostServiceConfigPersistence } from '../../packages/cli/src/launcher/service-config.js'
import {
  handleMeshLocalManagerApiRoutes,
  handleMeshPeerHttpRoutes,
  type MeshLocalChannelBridge,
  type MeshLocalTaskBridge,
  MeshNodeService,
} from '../../packages/cli/src/mesh/index.js'

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const RASTER_IMAGE_SCHEMA_URL =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/raster-image-snapshot.v1.schema.json'

export function makeValidAvatar(): RasterImageSnapshotV1 {
  return {
    $schema: RASTER_IMAGE_SCHEMA_URL,
    contract: 'cordisx.raster-image-snapshot/v1',
    schemaVersion: 1,
    mediaType: 'image/png',
    encoding: 'base64',
    data: VALID_PNG_BASE64,
    width: 1,
    height: 1,
  }
}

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

function createMemoryPersistence(
  initialConfig: JsonValue = CHANNEL_SERVICE_CONFIG_INITIAL as unknown as JsonValue,
): HostServiceConfigPersistence {
  let state: HomeConfigPluginServiceProfile = {
    revision: 1,
    lastGoodRevision: 1,
    config: structuredClone(initialConfig),
  }
  return {
    async read() {
      return structuredClone(state)
    },
    async stage(input) {
      if (state.revision !== input.expectedRevision) throw new ServiceConfigConflictError(state.revision)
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
      state = { revision: nextRev, lastGoodRevision: nextRev, config: structuredClone(state.candidate.config) }
      return { revision: state.revision, lastGoodRevision: state.lastGoodRevision }
    },
    async abort() {
      const { candidate: _c, ...rest } = state
      state = rest
    },
    async markAppRestartApplied() {
      return { revision: state.revision, lastGoodRevision: state.lastGoodRevision }
    },
  }
}

export interface SentRecord {
  readonly target: ChannelThreadRef
  readonly text: string
  readonly deliveryId: string
}

export interface ChatNodeHarness {
  readonly service: MeshNodeService
  readonly server: Server
  readonly origin: string
  readonly nodeId: string
  readonly connectionToken: string
  readonly sent: SentRecord[]
}

export async function startChatNode(
  cleanupQueue: Array<() => Promise<void>>,
  options: {
    readonly displayName: string
    readonly ref: ChannelTenantRef
    readonly enabled?: boolean
    readonly accountState?: 'ready' | 'disabled'
    readonly accountAvatar?: RasterImageSnapshotV1
    readonly entries?: readonly ChannelTransportActivity[]
    readonly remoteHistory?: (ref: ChannelTenantRef, req: { pageToken?: string }) => Promise<unknown>
    readonly legacy404?: boolean
    readonly injectInvalidAvatar?: boolean
    readonly consumerOverride?: ChannelConversationConsumer
    readonly taskBridge?: MeshLocalTaskBridge
    readonly senderName?: (event: { readonly actor?: { readonly userId: string } }) => string | undefined
    readonly resolveSenderName?: (
      event: { readonly actor?: { readonly userId: string } },
    ) => Promise<string | undefined>
    readonly senderAvatar?: (query: {
      readonly adapterId: string
      readonly userId: string
      readonly accountId?: string
      readonly tenantId?: string
    }) => Promise<RasterImageSnapshotV1 | undefined>
    readonly feishuChannel?: FeishuSdkChannel
  },
): Promise<ChatNodeHarness> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-chat-'))
  let origin = ''
  const sent: SentRecord[] = []
  const enabled = options.enabled ?? true
  const accountState = options.accountState ?? (enabled ? 'ready' : 'disabled')

  const initialConfig: JsonValue = {
    contract: 'cordisx.channel-service-config/v2',
    schemaVersion: 2,
    connections: [{
      ref: options.ref,
      adapterKind: options.ref.adapterId === 'simulator' ? 'simulator' : 'feishu',
      enabled,
      transport: options.ref.adapterId === 'simulator' ? { mode: 'simulator' } : { mode: 'websocket' },
      displayName: `${options.displayName} Bot`,
      ...(options.ref.adapterId === 'simulator' ? {} : { secretRef: 'host-secret:channel/default/test' }),
    }],
  } as unknown as JsonValue
  const activeConfig = parseChannelServiceConfig(initialConfig)

  const outboxReceipts = new Map<string, {
    readonly deliveryId: string
    readonly state: 'sent' | 'dead-letter'
    readonly externalMessageId?: string
    readonly code?: string
  }>()
  const liveEntries: ChannelTransportActivity[] = [...(options.entries ?? [])]

  const buildRuntimeSnapshot = (): ChannelRuntimeSnapshot => ({
    contract: 'cordisx.channel-runtime-snapshot/v1',
    schemaVersion: 1,
    observedAt: new Date().toISOString(),
    accounts: activeConfig.connections.map(conn => ({
      ref: { ...conn.ref },
      adapterKind: conn.adapterKind,
      implementationStatus: 'implemented',
      connectionState: accountState,
      secretState: 'ready',
      generation: 1,
      lastGoodRevision: 1,
      inbound: { pending: 0, retrying: 0, deadLetter: 0 },
      outbound: { pending: 0, retrying: 0, deadLetter: 0 },
    })),
  })

  const fakeRuntime = {
    snapshot: buildRuntimeSnapshot,
    auditSnapshot: () => [],
    accountConversationReadback: () => ({
      revision: liveEntries.length,
      entries: [...liveEntries].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id)),
    }),
    localConversationRefs: () => [
      { ...options.ref, conversationId: 'oc_group_alpha', kind: 'group' as const },
      { ...options.ref, conversationId: 'oc_dm_alice', kind: 'direct' as const },
    ],
    notifyOnce: async (
      notification: { readonly target: ChannelThreadRef; readonly text: string },
      _caller: unknown,
      deliveryId: string,
    ) => {
      sent.push({ target: notification.target, text: notification.text, deliveryId })
      const externalMessageId = `om_sent_${sent.length}`
      outboxReceipts.set(deliveryId, { deliveryId, state: 'sent', externalMessageId })
      liveEntries.push({
        conversation: {
          adapterId: notification.target.adapterId,
          accountId: notification.target.accountId,
          tenantId: notification.target.tenantId,
          conversationId: notification.target.conversationId,
          kind: notification.target.kind,
        },
        id: deliveryId,
        direction: 'outgoing',
        state: 'sent',
        occurredAt: new Date().toISOString(),
        text: notification.text,
        externalMessageId,
        ...(notification.target.semantics !== 'conversation'
          ? { replyToMessageId: notification.target.threadId }
          : {}),
      })
      return { deliveryId, cancel: async () => 'irreversible' as const }
    },
    deliverySnapshot: (deliveryId: string) => outboxReceipts.get(deliveryId),
  } as unknown as ChannelRuntime

  const groupAvatar = makeValidAvatar()
  const directory = {
    conversations: [
      { id: 'oc_group_alpha', name: '联调测试群', kind: 'group' as const },
      { id: 'oc_dm_alice', name: 'Alice', kind: 'direct' as const },
      { id: 'oc_group_beta', name: '发布值班群', kind: 'group' as const },
    ],
    complete: true,
  }
  const chatOps = channelChatOperations(
    () => options.feishuChannel,
    () => true,
  )
  const conversationAccess = {
    generation: 'gen-chat-1',
    runtime: fakeRuntime,
    accounts: () => [{ ref: options.ref, name: `${options.displayName} Bot`, state: accountState }],
    conversations: async () => directory,
    displayConversations: async () => directory,
    conversationDisplay: (ref: { conversationId: string }) =>
      ref.conversationId === 'oc_group_alpha' ? { name: '联调测试群', avatar: groupAvatar } : {},
    conversationIdentity: async (event: { conversationId: string }) =>
      event.conversationId === 'oc_group_alpha' ? { name: '联调测试群', avatar: groupAvatar } : {},
    ...chatOps,
    ...(options.remoteHistory ? { remoteHistory: options.remoteHistory } : {}),
    ...(options.senderName ? { senderName: options.senderName } : {}),
    ...(options.resolveSenderName ? { resolveSenderName: options.resolveSenderName } : {}),
    ...(options.senderAvatar ? { senderAvatar: options.senderAvatar } : {}),
    drain: async () => {},
  }

  const fakeConsumer = {
    managementReadback: () => ({
      revision: 3,
      bindings: [
        {
          id: 'binding:alpha-codex',
          channel: {
            ...options.ref,
            conversationId: 'oc_group_alpha',
            kind: 'group' as const,
            threadId: 'oc_group_alpha',
            semantics: 'conversation' as const,
          },
          sessionId: '11111111-2222-3333-4444-555555555555',
          hostId: 'local' as const,
          profileId: 'default',
          createdAt: '2026-12-18T08:00:00.000Z',
          fromSequence: 1,
          mode: 'deliver' as const,
          autoReply: true,
          state: 'active' as const,
        },
        {
          id: 'binding:alpha-claude',
          channel: {
            ...options.ref,
            conversationId: 'oc_group_alpha',
            kind: 'group' as const,
            threadId: 'oc_group_alpha',
            semantics: 'conversation' as const,
          },
          sessionId: 'cx-acp-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          hostId: 'local' as const,
          profileId: 'default',
          createdAt: '2026-12-18T08:05:00.000Z',
          fromSequence: 2,
          mode: 'deliver' as const,
          autoReply: true,
          state: 'active' as const,
        },
      ],
      externalSessions: {
        'cx-acp-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee': {
          id: 'cx-acp-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          runtime: 'claude-code' as const,
          providerId: 'claude-code',
          nativeId: 'claude-native-session-99',
          model: 'claude-sonnet-4-5',
          cwd: '/tmp',
          state: 'ready' as const,
        },
      },
      senders: [{
        event: {
          ...options.ref,
          conversationId: 'oc_group_alpha',
          kind: 'group' as const,
          threadId: 'oc_group_alpha',
          semantics: 'conversation' as const,
          eventId: 'om_in_1',
        },
        name: '张三',
      }],
      deliveries: [{
        deliveryId: 'delivery:binding-reply-1',
        sessionId: '11111111-2222-3333-4444-555555555555',
        turnId: 'turn-binding-1',
        bindingId: 'binding:alpha-codex',
        origin: 'binding' as const,
        event: {
          ...options.ref,
          conversationId: 'oc_group_alpha',
          kind: 'group' as const,
          threadId: 'oc_group_alpha',
          semantics: 'conversation' as const,
          eventId: 'om_in_1',
        },
      }],
    }),
    bindingLabels: async (ids?: readonly string[]) => {
      const all = [
        { bindingId: 'binding:alpha-codex', sessionName: '排查发布问题', conversationName: '联调测试群' },
        { bindingId: 'binding:alpha-claude', sessionName: 'Claude 代码审查', conversationName: '联调测试群' },
      ]
      return ids ? all.filter(item => ids.includes(item.bindingId)) : all
    },
  } as unknown as ChannelConversationConsumer

  const localService = {
    managementOwner: () => undefined,
    generation: () => 'gen-chat-1',
    snapshot: buildRuntimeSnapshot,
    identity: () => ({
      accountName: `${options.displayName} Bot`,
      ...(options.accountAvatar ? { accountAvatar: options.accountAvatar } : {}),
    }),
    auditSnapshot: () => [],
    readManagementSnapshot: async () => undefined,
    manager: createChannelManagerApi({ active: () => ({ generation: 'gen-chat-1', runtime: fakeRuntime }) }),
    conversationAccess: () => conversationAccess,
    observeInputs: () => () => {},
    setConversationManager: () => {},
    observeCardActions: () => () => {},
    setPairingHandler: () => {},
    dispose: async () => {},
  } as unknown as LocalChannelService

  const entryPath = path.join(homeDir, 'channel-plugin', 'index.mjs')
  const plugin: CordisXConfigPlugin = {
    id: 'channel',
    enabled: true,
    entry: entryPath,
    source: pathToFileURL(entryPath).href,
    config: {},
  }

  let selfNodeId: string | undefined
  const baseBridge = createLocalMeshChannelBridge({
    homeDir,
    configPath: path.join(homeDir, 'cordisx.json'),
    profileId: 'default',
    generation: 'owner-gen-1',
    getOwner: () => ({ plugin, service: localService }),
    getConsumer: () => options.consumerOverride ?? fakeConsumer,
    getNodeId: () => selfNodeId,
    ...(options.taskBridge ? { getTaskBridge: () => options.taskBridge } : {}),
    persistence: createMemoryPersistence(initialConfig),
  })

  const bridge: MeshLocalChannelBridge = options.injectInvalidAvatar
    ? {
      ...baseBridge,
      async getSnapshot() {
        const snap = await baseBridge.getSnapshot()
        return {
          ...snap,
          accounts: snap.accounts.map(acc => ({
            ...acc,
            accountAvatar: { contract: 'bad', data: 'not-a-png' } as unknown as RasterImageSnapshotV1,
          })),
        }
      },
    }
    : baseBridge

  const service = new MeshNodeService({
    homeDir,
    autoInitIfPresent: false,
    includeGlobalCapabilities: false,
    disableBuiltinAdbAdapter: true,
    disableBuiltinCuaAdapter: true,
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
    getLocalChannelBridge: () => bridge,
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? '/'
    if (options.legacy404 && rawUrl.includes('/conversations')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
      return
    }
    if (await handleMeshPeerHttpRoutes({ request: req, response: res, service })) return
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const identity = await service.init({ displayName: options.displayName })
  selfNodeId = identity.nodeId

  cleanupQueue.push(async () => {
    await service.close()
    server.closeAllConnections?.()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(homeDir, { recursive: true, force: true })
  })

  const snap = await baseBridge.getSnapshot()
  return {
    service,
    server,
    origin,
    nodeId: identity.nodeId,
    connectionToken: snap.accounts[0]!.connectionToken,
    sent,
  }
}

export async function pairNodes(inviter: ChatNodeHarness, joiner: ChatNodeHarness): Promise<void> {
  const invite = await inviter.service.createInvite({ endpointOverride: inviter.origin })
  await joiner.service.joinWithInviteToken({ token: invite.token, selfEndpointOverride: joiner.origin })
}

export async function callMeshChatApi(input: {
  readonly service: MeshNodeService
  readonly method: string
  readonly pathname: string
  readonly query?: Record<string, string>
  readonly body?: Record<string, unknown>
  readonly principal?: ManagerPrincipal
  readonly canManageChannels?: boolean
}) {
  const mock = makeMockResponse()
  const handled = await handleMeshLocalManagerApiRoutes({
    method: input.method,
    pathname: input.pathname,
    searchParams: new URLSearchParams(input.query ?? {}),
    ...(input.body ? { body: input.body } : {}),
    principal: input.principal ?? LOCAL_OWNER_PRINCIPAL,
    ...(input.canManageChannels !== undefined ? { canManageChannels: input.canManageChannels } : {}),
    response: mock.response,
    service: input.service,
  })
  return { handled, status: mock.status(), body: mock.body() }
}
