import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { serviceRuntimeModelCatalog } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import { resolveMeshNodeSelection } from '../packages/cli/src/cli/task-command.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import type {
  CordisXModelDescriptor,
  CordisXPlatformModelRef,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlInput,
  CordisXTaskControlOutcome,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnProjection,
  CordisXTurnStart,
} from '../packages/cli/src/contracts.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import {
  buildMeshNodeDescriptor,
  formatMeshProviderId,
  MESH_SCHEMA_VERSION,
  MeshIdentityStore,
  MeshNodeService,
  MeshPeerRegistry,
  type MeshTaskCreateResponse,
  type MeshTaskListResponse,
  type MeshTaskReadResponse,
  type MeshZoneId,
  runWithMeshPrincipal,
} from '../packages/cli/src/mesh/index.js'
import { MeshAuth } from '../packages/cli/src/mesh/auth.js'
import { MeshPeerHttpClient } from '../packages/cli/src/mesh/http-client.js'
import { MeshPeerFleetCoordinator, type MeshZoneRuntime } from '../packages/cli/src/mesh/node-service-fleet.js'
import type { MeshGossipEngine } from '../packages/cli/src/mesh/gossip-engine.js'
import type {
  ProviderConnection,
  ProviderConnectionStatus,
  ProviderLifecycleSignal,
} from '../packages/cli/src/providers/contracts.js'
import { ProviderFleet } from '../packages/cli/src/providers/fleet.js'

class LoopbackProvider implements ProviderConnection {
  readonly providerId = 'codex'
  readonly generation: string
  private readonly sessions = new Map<string, { summary: CordisXSessionSummary; turns: CordisXTurnProjection[] }>()

  constructor(readonly label: string, private readonly realtimeHub: SessionRealtimeHub) {
    this.generation = `gen:${label}:${randomUUID()}`
  }

  status(): ProviderConnectionStatus {
    return {
      providerId: this.providerId,
      displayName: 'Codex',
      generation: this.generation,
      state: 'ready',
      external: false,
      nativeCurrentConnection: false,
      rawBridgeExposed: false,
    }
  }

  async listModels(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>> {
    return {
      ok: true,
      value: [{
        contract: 'cordisx.platform-model/v1',
        schemaVersion: 1,
        ref: { providerId: this.providerId, modelId: 'gpt-5-codex' },
        hostId: 'local',
        label: `GPT-5 Codex (${this.label})`,
        isDefault: true,
      }],
    }
  }

  async listSessions(_input: Omit<CordisXTasksListInput, 'providerIds'>): Promise<
    CordisXPlatformResult<{ readonly sessions: readonly CordisXSessionSummary[] }>
  > {
    return { ok: true, value: { sessions: [...this.sessions.values()].map(entry => entry.summary) } }
  }

  async readSession(ref: CordisXPlatformSessionRef): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
    const entry = this.sessions.get(ref.remoteSessionId)
    if (!entry) return { ok: false, error: { code: 'task-not-found', message: 'Not found' } }
    return { ok: true, value: { ...entry.summary, turns: structuredClone(entry.turns) } }
  }

  async createSession(input: {
    readonly model: CordisXPlatformModelRef
    readonly cwd: string
  }): Promise<CordisXPlatformResult<CordisXSessionSummary>> {
    const remoteSessionId = `sess_${this.label}_${randomUUID().slice(0, 8)}`
    const nowIso = new Date().toISOString()
    const summary: CordisXSessionSummary = {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref: { providerId: this.providerId, remoteSessionId },
      hostId: 'local',
      runtime: 'codex',
      runtimeId: 'codex',
      model: { providerId: this.providerId, modelId: input.model.modelId },
      cwd: input.cwd,
      title: `Session on ${this.label}`,
      state: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    this.sessions.set(remoteSessionId, { summary, turns: [] })
    return { ok: true, value: summary }
  }

  async submitTurn(input: {
    readonly session: CordisXPlatformSessionRef
    readonly message: string
  }): Promise<CordisXPlatformResult<CordisXTurnStart>> {
    const entry = this.sessions.get(input.session.remoteSessionId)
    if (!entry) return { ok: false, error: { code: 'task-not-found', message: 'Not found' } }
    const turnId = `turn_${entry.turns.length + 1}`
    entry.turns.push({
      turnId,
      state: 'completed',
      inputText: input.message,
      outputText: `ack: ${input.message}`,
      createdAt: new Date().toISOString(),
    })
    this.realtimeHub.publish({
      contract: 'cordisx.platform-task-stream/v1',
      schemaVersion: 1,
      kind: 'turn',
      providerId: this.providerId,
      sessionId: input.session.remoteSessionId,
      turnId,
      status: 'completed',
    })
    return { ok: true, value: { session: input.session, turnId } }
  }

  async controlTurn(input: CordisXTurnControlInput): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> {
    const entry = this.sessions.get(input.session.remoteSessionId)
    if (!entry) return { ok: false, error: { code: 'task-not-found', message: 'Not found' } }
    return { ok: true, value: { action: input.action, session: input.session, turnId: input.turnId ?? 't1' } }
  }

  async controlSession(input: CordisXTaskControlInput): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    const entry = this.sessions.get(input.session.remoteSessionId)
    if (!entry) return { ok: false, error: { code: 'task-not-found', message: 'Not found' } }
    return { ok: true, value: { action: 'continue', session: entry.summary } }
  }

  async decideApproval(): Promise<
    CordisXPlatformResult<
      { readonly turnId: string; readonly approvalId: string; readonly decision: 'approved' | 'denied' | 'cancelled' }
    >
  > {
    return { ok: false, error: { code: 'adapter-read-only', message: 'Not used' } }
  }

  async requestMemberSelfIntroduction(): Promise<
    CordisXPlatformResult<{ readonly turnId: string; readonly messageId: string }>
  > {
    return { ok: false, error: { code: 'adapter-read-only', message: 'Not used' } }
  }

  async cancelMemberSelfIntroduction(): Promise<CordisXPlatformResult<{ readonly turnId: string }>> {
    return { ok: false, error: { code: 'adapter-read-only', message: 'Not used' } }
  }

  subscribeLifecycle(_listener: (event: ProviderLifecycleSignal) => void): () => void {
    return () => {}
  }

  async close(): Promise<void> {}
}

interface TestNode {
  readonly homeDir: string
  readonly fleet: ProviderFleet
  readonly meshService: MeshNodeService
  close(): Promise<void>
}

async function startNode(label: string): Promise<TestNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), `cordisx-single-zone-${label}-`))
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify(createDefaultHomeConfig()))
  const realtimeHub = new SessionRealtimeHub({ catalogCoalesceMs: 0 })
  const localProvider = new LoopbackProvider(label, realtimeHub)
  const fleet = await ProviderFleet.create([])
  await fleet.publishConnections([{ connection: localProvider, displayName: `Codex (${label})` }])
  const platformAdapter = Object.assign(fleet, {
    realtimeHub,
    listRuntimeTargets: async () =>
      await serviceRuntimeModelCatalog(fleet, [{ providerId: 'codex', title: 'Codex' }], [], []),
  })
  const owner = {
    homeDir,
    appId: 'codex',
    profileId: 'default',
    generation: `gen-${randomUUID()}`,
    isCurrent: async () => true,
    request: async (op: { readonly kind: string }) => {
      if (op.kind === 'query') return { status: 'ok', plugins: [] }
      if (op.kind === 'codex') return { status: 'ok', providers: [], preferences: {} }
      return { status: 'ok', entries: [] }
    },
  } as unknown as ManagerOwner

  let boundOrigin = ''
  const meshService = new MeshNodeService({
    homeDir,
    getEndpoints: () => (boundOrigin ? [{ transport: 'lan-http', url: boundOrigin, priority: 10 }] : []),
    getFleet: () => fleet,
    getLocalTaskBridge: () => platformAdapter,
    getRealtimeHub: () => realtimeHub,
    accountStore: new ManagerAccountStore(homeDir),
    heartbeatIntervalMs: 60_000,
    maxMissedHeartbeats: 3,
    requestTimeoutMs: 5_000,
    autoInitIfPresent: false,
  })
  const web = await startManagerWeb(owner, {
    homeDir,
    realtimeHub,
    meshService,
    webAccess: { enabled: true, bindHost: '127.0.0.1', port: 0 },
  })
  boundOrigin = web.publicListenerOrigin ?? web.localOrigin
  await meshService.start()
  return {
    homeDir,
    fleet,
    meshService,
    async close() {
      await meshService.close()
      await web.close()
      await fleet.close()
      await rm(homeDir, { recursive: true, force: true })
    },
  }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

const ZONE_DEFAULT: MeshZoneId = 'zone:default'
const ZONE_HOME: MeshZoneId = 'zone:home'
const OWNER_PRINCIPAL = {
  kind: 'owner' as const,
  accountId: 'local-owner',
  role: 'admin' as const,
  displayName: 'Owner',
}

describe('Single-zone export ownership, fallback discovery upgrade, and multi-zone CLI node lookup', () => {
  const cleanupFns: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      await cleanupFns.pop()!().catch(() => undefined)
    }
  })

  it('allows multi-zone work node to observe/control untagged sessions on single-zone home node while blocking reverse access', async () => {
    const [workNode, homeNode] = await Promise.all([startNode('work'), startNode('home')])
    cleanupFns.push(() => workNode.close(), () => homeNode.close())

    const workId = await workNode.meshService.init({ displayName: 'work-mac', zoneId: ZONE_DEFAULT })
    await workNode.meshService.init({ displayName: 'work-mac', zoneId: ZONE_HOME })
    const invite = await workNode.meshService.createInvite({
      zoneId: ZONE_HOME,
      linkPolicy: {
        zoneId: ZONE_HOME,
        controlDirection: 'manage-outbound',
        exportScopes: [ZONE_HOME],
        relayMembership: true,
      },
    })
    await homeNode.meshService.joinWithInviteToken({ token: invite.token, displayName: 'mbp14' })
    const homeNodeId = homeNode.meshService.getSelfNodeIdSync()!

    const sWorkRes = await workNode.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: workNode.homeDir,
    })
    const sHomeRes = await homeNode.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: homeNode.homeDir,
    })
    const sOtherRes = await homeNode.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: homeNode.homeDir,
    })
    expect(sWorkRes.ok && sHomeRes.ok && sOtherRes.ok).toBe(true)
    if (!sWorkRes.ok || !sHomeRes.ok || !sOtherRes.ok) throw new Error('createTask failed')

    const sWork = sWorkRes.value.ref.remoteSessionId
    const sHome = sHomeRes.value.ref.remoteSessionId
    const sOther = sOtherRes.value.ref.remoteSessionId
    homeNode.meshService.setSessionZones(sOther, ['zone:other'])

    const homeProviderOnWork = formatMeshProviderId(homeNodeId, 'codex')
    const workProviderOnHome = formatMeshProviderId(workId.nodeId, 'codex')
    await waitFor(async () =>
      workNode.fleet.providerStatuses().some(s => s.providerId === homeProviderOnWork && s.state === 'ready')
      && homeNode.fleet.providerStatuses().some(s => s.providerId === workProviderOnHome && s.state === 'ready')
    )

    // Work node CAN list, read, SSE-stream, and submit a turn on untagged home session `sHome`,
    // but MUST NOT see explicitly cross-tagged `sOther`.
    const workListsHome = await runWithMeshPrincipal(
      OWNER_PRINCIPAL,
      () => workNode.fleet.listTasks({ providerIds: [homeProviderOnWork] }),
    )
    expect(workListsHome.ok).toBe(true)
    if (!workListsHome.ok) throw new Error('work list failed')
    expect(workListsHome.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([sHome])

    const workReadsHome = await runWithMeshPrincipal(
      OWNER_PRINCIPAL,
      () => workNode.fleet.readTask({ session: { providerId: homeProviderOnWork, remoteSessionId: sHome } }),
    )
    expect(workReadsHome.ok).toBe(true)

    const authWorkHome = workNode.meshService.getAuth(ZONE_HOME)!
    const assertWork = authWorkHome.signPrincipalAssertion(OWNER_PRINCIPAL, { zoneId: ZONE_HOME })
    const peerHomeOnWork = workNode.meshService.getPeerRegistry(ZONE_HOME).getPeerSync(homeNodeId)!.descriptor

    const abortSse = new AbortController()
    const sseHome = await workNode.meshService.httpClient.openPeerSseStream({
      peer: peerHomeOnWork,
      pathAndQuery: `/mesh/v1/tasks/events?providerId=codex&sessionId=${encodeURIComponent(sHome)}&zoneId=${
        encodeURIComponent(ZONE_HOME)
      }`,
      principalAssertion: assertWork,
      authOverride: authWorkHome,
      signal: abortSse.signal,
      onFrame: () => {},
    })
    expect(sseHome.ok).toBe(true)
    abortSse.abort()

    const workTurnsHome = await runWithMeshPrincipal(OWNER_PRINCIPAL, () =>
      workNode.fleet.submitTurn({
        session: { providerId: homeProviderOnWork, remoteSessionId: sHome },
        message: 'hello from work',
      }))
    expect(workTurnsHome.ok).toBe(true)

    const workReadsOther = await workNode.meshService.httpClient.requestPeerJson<MeshTaskReadResponse>({
      peer: peerHomeOnWork,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/read',
      body: {
        schemaVersion: MESH_SCHEMA_VERSION,
        assertion: assertWork,
        providerId: 'codex',
        remoteSessionId: sOther,
        zoneId: ZONE_HOME,
      },
      principalAssertion: assertWork,
      authOverride: authWorkHome,
    })
    expect(workReadsOther.ok).toBe(false)
    expect(workReadsOther.status).toBe(403)

    // Home node MUST see `[]` on work node and get 403 on read/events/create.
    const homeListsWork = await runWithMeshPrincipal(
      OWNER_PRINCIPAL,
      () => homeNode.fleet.listTasks({ providerIds: [workProviderOnHome] }),
    )
    expect(homeListsWork.ok).toBe(true)
    if (!homeListsWork.ok) throw new Error('home list failed')
    expect(homeListsWork.value.sessions).toEqual([])

    const authHome = homeNode.meshService.getAuth(ZONE_HOME)!
    const assertHome = authHome.signPrincipalAssertion(OWNER_PRINCIPAL, { zoneId: ZONE_HOME })
    const peerWorkOnHome = homeNode.meshService.getPeerRegistry(ZONE_HOME).getPeerSync(workId.nodeId)!.descriptor
    for (
      const [pathAndQuery, body] of [
        ['/mesh/v1/tasks/read', {
          schemaVersion: MESH_SCHEMA_VERSION,
          assertion: assertHome,
          providerId: 'codex',
          remoteSessionId: sWork,
          zoneId: ZONE_HOME,
        }],
        ['/mesh/v1/tasks/create', {
          schemaVersion: MESH_SCHEMA_VERSION,
          assertion: assertHome,
          providerId: 'codex',
          prompt: 'blocked',
          zoneId: ZONE_HOME,
        }],
      ] as const
    ) {
      const denied = await homeNode.meshService.httpClient.requestPeerJson<
        MeshTaskReadResponse | MeshTaskCreateResponse
      >({
        peer: peerWorkOnHome,
        method: 'POST',
        pathAndQuery,
        body,
        principalAssertion: assertHome,
        authOverride: authHome,
      })
      expect(denied.ok).toBe(false)
      expect(denied.status).toBe(403)
    }

    const deniedSse = await homeNode.meshService.httpClient.openPeerSseStream({
      peer: peerWorkOnHome,
      pathAndQuery: `/mesh/v1/tasks/events?providerId=codex&sessionId=${encodeURIComponent(sWork)}&zoneId=${
        encodeURIComponent(ZONE_HOME)
      }`,
      principalAssertion: assertHome,
      authOverride: authHome,
      onFrame: () => {},
    })
    expect(deniedSse.ok).toBe(false)
    if (!deniedSse.ok) expect(deniedSse.status).toBe(403)

    // Setting `exportScopes: []` on home node blocks exporting `sHome` even on a single-zone node.
    await homeNode.meshService.setPeerLinkPolicy(workId.nodeId, {
      zoneId: ZONE_HOME,
      controlDirection: 'managed-inbound',
      exportScopes: [],
      relayMembership: true,
    })
    const emptyList = await workNode.meshService.httpClient.requestPeerJson<MeshTaskListResponse>({
      peer: peerHomeOnWork,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: { schemaVersion: MESH_SCHEMA_VERSION, assertion: assertWork, zoneId: ZONE_HOME },
      principalAssertion: assertWork,
      authOverride: authWorkHome,
    })
    expect(emptyList.ok).toBe(true)
    expect(emptyList.data?.sessions).toEqual([])
    const deniedAfterEmpty = await workNode.meshService.httpClient.requestPeerJson<MeshTaskReadResponse>({
      peer: peerHomeOnWork,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/read',
      body: {
        schemaVersion: MESH_SCHEMA_VERSION,
        assertion: assertWork,
        providerId: 'codex',
        remoteSessionId: sHome,
        zoneId: ZONE_HOME,
      },
      principalAssertion: assertWork,
      authOverride: authWorkHome,
    })
    expect(deniedAfterEmpty.ok).toBe(false)
    expect(deniedAfterEmpty.status).toBe(403)
  })

  it('retries /mesh/v1/tasks/models after fallback and upgrades peer providers without observedStateHash change', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-fallback-upgrade-'))
    const peerDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-fallback-peer-'))
    const fleet = await ProviderFleet.create([])
    cleanupFns.push(async () => {
      await fleet.close()
      await rm(homeDir, { recursive: true, force: true })
      await rm(peerDir, { recursive: true, force: true })
    })

    const selfId = await new MeshIdentityStore(homeDir).init({ displayName: 'local', zoneId: ZONE_HOME })
    const peerId = await new MeshIdentityStore(peerDir).init({ displayName: 'gcp-relay', zoneId: ZONE_HOME })
    const meshId = selfId.zones[ZONE_HOME]!.meshId
    const registry = new MeshPeerRegistry(homeDir, { zoneId: ZONE_HOME })
    await registry.open(meshId)
    const upsertedPeer = await registry.upsertPeer(
      buildMeshNodeDescriptor({
        identity: peerId,
        meshIdOverride: meshId,
        zoneId: ZONE_HOME,
        cordisxVersion: '1.3.5',
        endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:19999', priority: 10 }],
        capabilities: {
          os: 'linux',
          arch: 'x64',
          hasDesktopUi: false,
          supportedTransports: ['lan-http'],
          installedRuntimes: [{ runtime: 'codex', version: '1.3.5', available: true }],
        },
        health: 'healthy',
      }),
    )
    expect(upsertedPeer.accepted).toBe(true)

    let nowMs = 1_000
    let modelsReady = false
    const auth = new MeshAuth({
      meshId,
      nodeId: selfId.nodeId,
      publicKey: selfId.publicKey,
      privateKey: selfId.keypair.privateKeyObject,
      zoneId: ZONE_HOME,
      now: () => nowMs,
      resolvePeerPublicKey: id => registry.getPeerSync(id)?.descriptor.publicKey,
      isNodeRevoked: id => registry.isRevokedSync(id),
    })
    const httpClient = new MeshPeerHttpClient(() => auth, {
      fetch: async () => {
        if (!modelsReady) {
          return new Response(JSON.stringify({ ok: false, error: 'TIMEOUT' }), { status: 503 })
        }
        return new Response(
          JSON.stringify({
            schemaVersion: MESH_SCHEMA_VERSION,
            ok: true,
            nodeId: peerId.nodeId,
            displayName: 'gcp-relay',
            providers: [
              { providerId: 'openai', displayName: 'OpenAI', runtimeId: 'codex' },
              { providerId: 'agy-local', displayName: 'AGY', runtimeId: 'agy' },
            ],
            models: [{
              contract: 'cordisx.platform-model/v1',
              schemaVersion: 1,
              ref: { providerId: 'openai', modelId: 'gpt-5' },
              hostId: peerId.nodeId,
              label: 'GPT-5',
            }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    const zoneRt: MeshZoneRuntime = {
      zoneId: ZONE_HOME,
      meshId,
      isLegacyDefault: false,
      registry,
      auth,
      gossip: {} as MeshGossipEngine,
    }
    const coordinator = new MeshPeerFleetCoordinator({
      peerRegistry: registry,
      httpClient,
      getSelfNodeId: () => selfId.nodeId,
      getDefaultAuth: () => auth,
      getZoneRuntimes: () => [zoneRt],
      getFleet: () => fleet,
      getRealtimeHub: () => undefined,
      isClosed: () => false,
      now: () => nowMs,
      discoveryBaseBackoffMs: 50,
    })
    cleanupFns.push(() => coordinator.close())

    await coordinator.syncFleetProviders(fleet)
    expect(fleet.providerStatuses().map(s => s.providerId)).toEqual([
      formatMeshProviderId(peerId.nodeId, 'codex'),
    ])

    modelsReady = true
    nowMs += 100
    await coordinator.syncFleetProviders(fleet)
    expect(fleet.providerStatuses().map(s => s.providerId).sort()).toEqual([
      formatMeshProviderId(peerId.nodeId, 'agy-local'),
      formatMeshProviderId(peerId.nodeId, 'openai'),
    ])
  })

  it('resolves peer displayName across non-default joined zones in resolveMeshNodeSelection', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-node-sel-'))
    const peerDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-node-sel-peer-'))
    cleanupFns.push(async () => {
      await rm(homeDir, { recursive: true, force: true })
      await rm(peerDir, { recursive: true, force: true })
    })

    const idStore = new MeshIdentityStore(homeDir)
    await idStore.init({ displayName: 'work-mac', zoneId: ZONE_DEFAULT })
    const loaded = await idStore.init({ displayName: 'work-mac', zoneId: ZONE_HOME })
    const peerId = await new MeshIdentityStore(peerDir).init({ displayName: 'mbp14', zoneId: ZONE_HOME })
    const homeMeshId = loaded.zones[ZONE_HOME]!.meshId
    const homeRegistry = new MeshPeerRegistry(homeDir, { zoneId: ZONE_HOME })
    await homeRegistry.open(homeMeshId)
    const upsertedHomePeer = await homeRegistry.upsertPeer(
      buildMeshNodeDescriptor({
        identity: { ...peerId, groups: ['home'] },
        meshIdOverride: homeMeshId,
        zoneId: ZONE_HOME,
        cordisxVersion: '1.3.5',
        endpoints: [{ transport: 'lan-http', url: 'http://192.168.31.35:19646', priority: 10 }],
        capabilities: {
          os: 'darwin',
          arch: 'arm64',
          hasDesktopUi: true,
          supportedTransports: ['lan-http'],
          installedRuntimes: [],
        },
        health: 'healthy',
      }),
    )
    expect(upsertedHomePeer.accepted).toBe(true)

    expect(await resolveMeshNodeSelection(homeDir, 'mbp14')).toEqual({
      mode: 'peers',
      nodeIds: [peerId.nodeId],
    })
  })
})
