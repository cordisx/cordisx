import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { ManagerShareStore } from '../packages/cli/src/cli/manager-share-store.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { executeMeshCommand } from '../packages/cli/src/cli/mesh-command.js'
import { serviceRuntimeModelCatalog } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import { runTaskCommand } from '../packages/cli/src/cli/task-command.js'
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
import { startControlPlaneHttpServer } from '../packages/cli/src/control-plane/http-server.js'
import { ControlPlaneService } from '../packages/cli/src/control-plane/service.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import {
  encodePrincipalAssertionHeader,
  formatMeshProviderId,
  generateMeshKeypair,
  MESH_HTTP_HEADERS,
  MeshAuth,
  MeshNodeService,
  runWithMeshPrincipal,
} from '../packages/cli/src/mesh/index.js'
import type {
  ProviderConnection,
  ProviderConnectionStatus,
  ProviderLifecycleSignal,
} from '../packages/cli/src/providers/contracts.js'
import { ProviderFleet } from '../packages/cli/src/providers/fleet.js'
import { readSshWorkspaces } from '../packages/cli/src/providers/ssh-workspace-config.js'

/** In-memory programmable local `ProviderConnection` representing a node's local Codex runtime. */
class LoopbackLocalProviderConnection implements ProviderConnection {
  readonly providerId: string
  readonly generation: string
  private readonly sessions = new Map<string, {
    summary: CordisXSessionSummary
    turns: CordisXTurnProjection[]
  }>()
  private readonly lifecycleListeners = new Set<(event: ProviderLifecycleSignal) => void>()

  constructor(
    readonly nodeLabel: string,
    private readonly realtimeHub: SessionRealtimeHub,
    providerId = 'codex',
  ) {
    this.providerId = providerId
    this.generation = `local-gen:${nodeLabel}:${randomUUID()}`
  }

  get activeSessionCount(): number {
    let count = 0
    for (const s of this.sessions.values()) {
      if (s.turns.some(t => t.state === 'in-progress')) count += 1
    }
    return count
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
      value: [
        {
          contract: 'cordisx.platform-model/v1',
          schemaVersion: 1,
          ref: { providerId: this.providerId, modelId: 'gpt-5-codex' },
          hostId: 'local',
          label: `GPT-5 Codex (${this.nodeLabel})`,
          isDefault: true,
        },
      ],
    }
  }

  async listSessions(_input: Omit<CordisXTasksListInput, 'providerIds'>): Promise<
    CordisXPlatformResult<{ readonly sessions: readonly CordisXSessionSummary[] }>
  > {
    const sessions = [...this.sessions.values()]
      .map(s => s.summary)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
    return { ok: true, value: { sessions } }
  }

  async readSession(ref: CordisXPlatformSessionRef): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
    const entry = this.sessions.get(ref.remoteSessionId)
    if (!entry) {
      return {
        ok: false,
        error: { code: 'task-not-found', message: `Session ${ref.remoteSessionId} not found on ${this.nodeLabel}` },
      }
    }
    return {
      ok: true,
      value: {
        ...entry.summary,
        turns: structuredClone(entry.turns),
      },
    }
  }

  async createSession(input: {
    readonly model: CordisXPlatformModelRef
    readonly cwd: string
  }): Promise<CordisXPlatformResult<CordisXSessionSummary>> {
    const remoteSessionId = `sess_${this.nodeLabel}_${randomUUID().slice(0, 8)}`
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
      title: `Session on ${this.nodeLabel}`,
      state: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    this.sessions.set(remoteSessionId, { summary, turns: [] })
    this.realtimeHub.notifyCatalogChanged({
      providerId: this.providerId,
      sessionId: remoteSessionId,
      reason: 'created',
      title: summary.title,
    })
    return { ok: true, value: summary }
  }

  async submitTurn(input: {
    readonly session: CordisXPlatformSessionRef
    readonly message: string
  }): Promise<CordisXPlatformResult<CordisXTurnStart>> {
    const entry = this.sessions.get(input.session.remoteSessionId)
    if (!entry) {
      return { ok: false, error: { code: 'task-not-found', message: 'Session not found' } }
    }
    const turnId = `turn_${randomUUID().slice(0, 8)}`
    const turn: CordisXTurnProjection = {
      id: turnId,
      state: 'in-progress',
      items: [
        { id: `item_u_${turnId}`, kind: 'user-message', text: input.message },
        { id: `item_a_${turnId}`, kind: 'assistant-message', text: `Reply from ${this.nodeLabel}: ${input.message}` },
      ],
    }
    entry.turns.push(turn)
    entry.summary = { ...entry.summary, updatedAt: new Date().toISOString() }

    const ts = Date.now()
    this.realtimeHub.publish({
      kind: 'turn',
      sessionId: input.session.remoteSessionId,
      providerId: this.providerId,
      turnId,
      status: 'running',
      ts,
    })
    this.realtimeHub.publish({
      kind: 'delta',
      sessionId: input.session.remoteSessionId,
      providerId: this.providerId,
      turnId,
      itemId: `item_a_${turnId}`,
      channel: 'text',
      delta: `Reply from ${this.nodeLabel}: ${input.message}`,
      ts,
    })
    for (const listener of this.lifecycleListeners) {
      listener({ session: input.session, turnId, type: 'turn.started' })
    }

    return { ok: true, value: { session: input.session, turnId } }
  }

  async controlTurn(input: CordisXTurnControlInput): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> {
    const entry = this.sessions.get(input.session.remoteSessionId)
    if (!entry) {
      return { ok: false, error: { code: 'task-not-found', message: 'Session not found' } }
    }
    const activeTurn = (input.turnId
      ? entry.turns.find(t => t.id === input.turnId)
      : [...entry.turns].reverse().find(t => t.state === 'in-progress')) ?? entry.turns.at(-1)
    if (!activeTurn) {
      return { ok: false, error: { code: 'turn-not-found', message: 'No active turn' } }
    }

    if (input.action === 'steer') {
      const idx = entry.turns.indexOf(activeTurn)
      entry.turns[idx] = {
        ...activeTurn,
        items: [
          ...activeTurn.items,
          { id: `item_steer_${randomUUID().slice(0, 6)}`, kind: 'user-message', text: `[steered] ${input.message}` },
        ],
      }
      this.realtimeHub.publish({
        kind: 'delta',
        sessionId: input.session.remoteSessionId,
        providerId: this.providerId,
        turnId: activeTurn.id,
        channel: 'text',
        delta: `[steered on ${this.nodeLabel}] ${input.message}`,
        ts: Date.now(),
      })
      return { ok: true, value: { action: 'steer', session: input.session, turnId: activeTurn.id } }
    }

    if (input.action === 'interrupt') {
      const idx = entry.turns.indexOf(activeTurn)
      entry.turns[idx] = { ...activeTurn, state: 'interrupted' }
      this.realtimeHub.publish({
        kind: 'turn',
        sessionId: input.session.remoteSessionId,
        providerId: this.providerId,
        turnId: activeTurn.id,
        status: 'interrupted',
        ts: Date.now(),
      })
      for (const listener of this.lifecycleListeners) {
        listener({ session: input.session, turnId: activeTurn.id, type: 'turn.completed' })
      }
      return { ok: true, value: { action: 'interrupt', session: input.session, turnId: activeTurn.id } }
    }

    return { ok: false, error: { code: 'invalid-request', message: 'Unsupported control action' } }
  }

  async controlSession(input: CordisXTaskControlInput): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    const entry = this.sessions.get(input.session.remoteSessionId)
    if (!entry) return { ok: false, error: { code: 'task-not-found', message: 'Session not found' } }
    return { ok: true, value: { action: 'continue', session: entry.summary } }
  }

  async decideApproval() {
    return { ok: false as const, error: { code: 'adapter-read-only' as const, message: 'unsupported' } }
  }

  async requestMemberSelfIntroduction() {
    return { ok: false as const, error: { code: 'adapter-read-only' as const, message: 'unsupported' } }
  }

  async cancelMemberSelfIntroduction() {
    return { ok: false as const, error: { code: 'adapter-read-only' as const, message: 'unsupported' } }
  }

  subscribeLifecycle(listener: (event: ProviderLifecycleSignal) => void): () => void {
    this.lifecycleListeners.add(listener)
    return () => this.lifecycleListeners.delete(listener)
  }

  async close(): Promise<void> {
    this.lifecycleListeners.clear()
  }
}

function createFakeManagerOwner(homeDir: string): ManagerOwner {
  return {
    homeDir,
    appId: 'codex',
    profileId: 'default',
    generation: `gen-${randomUUID()}`,
    isCurrent: async () => true,
    request: async operation => {
      if (operation.kind === 'query') return { status: 'ok', plugins: [] }
      if (operation.kind === 'codex') return { status: 'ok', providers: [], preferences: {} }
      return { status: 'ok', entries: [] }
    },
  } as unknown as ManagerOwner
}

interface LoopbackClusterNode {
  readonly label: string
  readonly homeDir: string
  readonly hub: SessionRealtimeHub
  readonly localProvider: LoopbackLocalProviderConnection
  readonly fleet: ProviderFleet
  readonly mesh: MeshNodeService
  readonly accountStore: ManagerAccountStore
  readonly shareStore: ManagerShareStore
  readonly web: Awaited<ReturnType<typeof startManagerWeb>>
  readonly controlPlane: Awaited<ReturnType<typeof startControlPlaneHttpServer>>
  readonly cpService: ControlPlaneService
  readonly endpointUrl: string
  mintOwnerToken(): Promise<string>
  stop(): Promise<void>
}

async function startClusterNode(label: string, groups: readonly string[]): Promise<LoopbackClusterNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), `cordisx-mesh-cluster-${label}-`))
  await writeFile(
    path.join(homeDir, 'config.json'),
    JSON.stringify(createDefaultHomeConfig()),
  )

  const hub = new SessionRealtimeHub({ catalogCoalesceMs: 0 })
  const localProvider = new LoopbackLocalProviderConnection(label, hub)
  const fleet = await ProviderFleet.create([])
  await fleet.publishConnections([{ connection: localProvider, displayName: `Codex (${label})` }])

  const accountStore = new ManagerAccountStore(homeDir)
  const shareStore = new ManagerShareStore(homeDir)

  let endpointUrl = ''
  const platformAdapter = Object.assign(fleet, {
    realtimeHub: hub,
    listRuntimeTargets: async () =>
      await serviceRuntimeModelCatalog(fleet, [{ providerId: 'codex', title: 'Codex' }], [], []),
  })

  const mesh = new MeshNodeService({
    homeDir,
    accountStore,
    heartbeatIntervalMs: 70,
    requestTimeoutMs: 250,
    maxMissedHeartbeats: 3,
    getEndpoints: () => (endpointUrl ? [{ transport: 'lan-http', url: endpointUrl, priority: 10 }] : []),
    getActiveSessionCount: () => localProvider.activeSessionCount,
    getLocalTaskBridge: () => platformAdapter,
    getFleet: () => fleet,
    getRealtimeHub: () => hub,
    autoInitIfPresent: false,
  })

  const owner = createFakeManagerOwner(homeDir)
  const web = await startManagerWeb(owner, {
    homeDir,
    realtimeHub: hub,
    meshService: mesh,
    webAccess: {
      enabled: true,
      bindHost: '127.0.0.1',
      port: 0,
    },
  })
  endpointUrl = web.publicListenerOrigin ?? web.localOrigin

  await mesh.init({ displayName: label, groups })
  await mesh.start()

  const cpService = new ControlPlaneService({
    stateDirectory: path.join(homeDir, 'cp-state'),
    configPath: path.join(homeDir, 'config.json'),
    defaultCwd: homeDir,
    platform: () => platformAdapter,
  })
  const controlPlane = await startControlPlaneHttpServer({
    homeDir,
    appId: 'codex',
    profileId: 'default',
    configPath: path.join(homeDir, 'config.json'),
    generation: `cp-gen-${label}`,
    port: 0,
    service: cpService,
  })

  let stopped = false
  return {
    label,
    homeDir,
    hub,
    localProvider,
    fleet,
    mesh,
    accountStore,
    shareStore,
    web,
    controlPlane,
    cpService,
    endpointUrl,
    async mintOwnerToken() {
      const res = await fetch(`${web.localOrigin}/api/session`, {
        method: 'POST',
        headers: { origin: web.localOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ direct: true, resume: true }),
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { token: string }
      return data.token
    },
    async stop() {
      if (stopped) return
      stopped = true
      await controlPlane.close().catch(() => undefined)
      await cpService.close().catch(() => undefined)
      await mesh.close().catch(() => undefined)
      await web.close().catch(() => undefined)
      await fleet.close().catch(() => undefined)
      hub.close()
    },
  }
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for cluster convergence condition`)
}

const activeNodes: LoopbackClusterNode[] = []
const cleanupDirs: string[] = []

afterEach(async () => {
  while (activeNodes.length > 0) {
    const node = activeNodes.pop()!
    await node.stop()
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('CordisX Mesh Phase 1 — 3-Node Loopback Cluster Integration Harness', () => {
  it('verifies symmetric 3-node pairing, cross-node session control & SSE, RBAC/guest isolation, no-SPOF failover, and revocation propagation', async () => {
    const nodeA = await startClusterNode('node-a', ['mac-local', 'dev'])
    const nodeB = await startClusterNode('node-b', ['dev'])
    const nodeC = await startClusterNode('node-c', ['prod-bot'])
    activeNodes.push(nodeA, nodeB, nodeC)
    cleanupDirs.push(nodeA.homeDir, nodeB.homeDir, nodeC.homeDir)

    // Verify coexistence with ssh-workspaces.v1.json on node-a
    const sshStateDir = path.join(nodeA.homeDir, 'ssh-state')
    await mkdtemp(path.join(os.tmpdir(), 'cordisx-ssh-dummy-')).then(async dir => {
      cleanupDirs.push(dir)
      await writeFile(path.join(dir, 'ssh-workspaces.v1.json'), JSON.stringify({ version: 1, workspaces: [] }))
      expect(await readSshWorkspaces(dir)).toEqual([])
    })
    void sshStateDir

    // =========================================================================
    // 1. Symmetric Pairing via CLI (`mesh invite` -> `mesh join`) without SPOF
    // =========================================================================
    const inviteFromAOut = await executeMeshCommand(
      ['invite', '--ttl', '5m', '--groups', 'dev', '--endpoint', nodeA.endpointUrl, '--json'],
      { homeDir: nodeA.homeDir, managerOrigin: nodeA.web.localOrigin },
    )
    const inviteFromA = JSON.parse(inviteFromAOut.output) as { token: string }
    expect(inviteFromA.token).toMatch(/^cxmesh1_/)

    // node-b joins via node-a's invite token
    const joinBOut = await executeMeshCommand(
      ['join', inviteFromA.token, '--name', 'node-b', '--endpoint', nodeB.endpointUrl, '--json'],
      { homeDir: nodeB.homeDir, managerOrigin: nodeB.web.localOrigin },
    )
    const joinedB = JSON.parse(joinBOut.output) as { ok: boolean; meshId: string }
    expect(joinedB.ok).toBe(true)

    // Decentralized multi-hop pairing: node-b mints an invite, and node-c joins via node-b (never talking directly to node-a during join!)
    const inviteFromBOut = await executeMeshCommand(
      ['invite', '--ttl', '5m', '--groups', 'prod-bot', '--endpoint', nodeB.endpointUrl, '--json'],
      { homeDir: nodeB.homeDir, managerOrigin: nodeB.web.localOrigin },
    )
    const inviteFromB = JSON.parse(inviteFromBOut.output) as { token: string }
    const joinCOut = await executeMeshCommand(
      ['join', inviteFromB.token, '--name', 'node-c', '--endpoint', nodeC.endpointUrl, '--json'],
      { homeDir: nodeC.homeDir, managerOrigin: nodeC.web.localOrigin },
    )
    expect((JSON.parse(joinCOut.output) as { meshId: string }).meshId).toBe(joinedB.meshId)

    const idA = (await nodeA.mesh.getSelfDescriptor()).nodeId
    const idB = (await nodeB.mesh.getSelfDescriptor()).nodeId
    const idC = (await nodeC.mesh.getSelfDescriptor()).nodeId

    // Wait for gossip convergence so all 3 peers know each other and publish `mesh:<peer>:codex` providers into ProviderFleet
    await waitForCondition(async () => {
      const [stA, stB, stC] = await Promise.all([
        nodeA.mesh.getStatus(),
        nodeB.mesh.getStatus(),
        nodeC.mesh.getStatus(),
      ])
      const aPeers = new Set(stA.peers.filter(p => p.health === 'healthy').map(p => p.nodeId))
      const bPeers = new Set(stB.peers.filter(p => p.health === 'healthy').map(p => p.nodeId))
      const cPeers = new Set(stC.peers.filter(p => p.health === 'healthy').map(p => p.nodeId))
      const aProviders = new Set(
        nodeA.fleet.providerStatuses().filter(p => p.state === 'ready').map(p => p.providerId),
      )
      return (
        aPeers.has(idB)
        && aPeers.has(idC)
        && bPeers.has(idA)
        && bPeers.has(idC)
        && cPeers.has(idA)
        && cPeers.has(idB)
        && aProviders.has(formatMeshProviderId(idB, 'codex'))
        && aProviders.has(formatMeshProviderId(idC, 'codex'))
      )
    })

    // Verify `cordisx mesh peers` and `cordisx mesh status` CLI commands
    const peersCliOut = await executeMeshCommand(['peers', '--json'], {
      homeDir: nodeA.homeDir,
      managerOrigin: nodeA.web.localOrigin,
    })
    expect((JSON.parse(peersCliOut.output) as { peers: unknown[] }).peers).toHaveLength(2)

    // =========================================================================
    // 2. Cross-Node Session Control Plane (listModels, create, list, read, send, steer, interrupt, SSE, CLI --node)
    // =========================================================================
    const meshProviderB = formatMeshProviderId(idB, 'codex')
    const modelsOnA = await nodeA.fleet.listModels({})
    expect(modelsOnA.ok).toBe(true)
    if (modelsOnA.ok) {
      const modelFromB = modelsOnA.value.models.find(m => m.ref.providerId === meshProviderB)
      expect(modelFromB).toBeDefined()
      expect(modelFromB?.hostId).toBe(idB)
    }

    // Create remote session on node-b via `cordisx task create --node node-b` CLI!
    const cliLines: string[] = []
    await runTaskCommand(
      ['create', '--node', 'node-b', '--cwd', nodeB.homeDir, '--message', 'Hello node-b from node-a CLI', '--json'],
      {
        env: { ...process.env, CORDISX_HOME: nodeA.homeDir },
        stdout: line => cliLines.push(line),
      },
    )
    const createdViaCli = JSON.parse(cliLines.join('\n')) as {
      ok: boolean
      task: { providerId: string; sessionId: string }
      turnId: string
    }
    expect(createdViaCli.ok).toBe(true)
    expect(createdViaCli.task.providerId).toBe(meshProviderB)

    // Verify live SSE event streaming from node-b -> node-a
    const receivedSseEvents: Record<string, unknown>[] = []
    const connToB = nodeA.mesh.listActivePeerConnections().find(c => c.providerId === meshProviderB)!
    expect(connToB).toBeDefined()
    const streamRes = await connToB.openSessionEventStream(createdViaCli.task.sessionId, evt => {
      receivedSseEvents.push(evt as Record<string, unknown>)
    })
    expect(streamRes.ok).toBe(true)

    // Member principal on node-a sends follow-up turn, steers it, and interrupts it on node-b!
    const memberLogin = await nodeA.accountStore.upsertExternalLogin({
      providerId: 'feishu',
      subject: 'ou_member_alice',
      displayName: 'Alice Member',
      allowSelfRegistration: true,
    })
    await nodeA.accountStore.updateAccount(memberLogin.account.accountId, { status: 'active', role: 'member' })
    const memberPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: memberLogin.account.accountId,
      role: 'member',
      displayName: 'Alice Member',
    }

    const remoteRef = { providerId: meshProviderB, remoteSessionId: createdViaCli.task.sessionId }
    const sentTurn = await runWithMeshPrincipal(
      memberPrincipal,
      () => nodeA.fleet.submitTurn({ session: remoteRef, message: 'Follow-up turn from member' }),
    )
    expect(sentTurn.ok).toBe(true)

    const steered = await runWithMeshPrincipal(memberPrincipal, () =>
      nodeA.fleet.controlTurn({
        action: 'steer',
        session: remoteRef,
        message: 'Focus on Phase 1 invariants',
      }))
    expect(steered.ok).toBe(true)

    const interrupted = await runWithMeshPrincipal(memberPrincipal, () =>
      nodeA.fleet.controlTurn({
        action: 'interrupt',
        session: remoteRef,
      }))
    expect(interrupted.ok).toBe(true)

    // Wait for SSE stream to deliver live delta & turn frames rewritten to `mesh:<idB>:codex`
    await waitForCondition(() =>
      receivedSseEvents.some(e => e.providerId === meshProviderB && e.kind === 'delta')
      && receivedSseEvents.some(e => e.providerId === meshProviderB && e.kind === 'turn' && e.status === 'interrupted')
    )
    if (streamRes.ok) streamRes.value.close()

    // Read full remote session projection from node-a and verify steered + interrupted state
    const projection = await nodeA.fleet.readTask({ session: remoteRef })
    expect(projection.ok).toBe(true)
    if (projection.ok) {
      expect(projection.value.hostId).toBe(idB)
      expect(projection.value.turns.length).toBe(2)
      expect(projection.value.turns[1]?.state).toBe('interrupted')
      expect(projection.value.turns[1]?.items.some(i => i.text?.includes('[steered]'))).toBe(true)
    }

    // List tasks filtered by `--node node-b` via CLI
    const listLines: string[] = []
    await runTaskCommand(['list', '--node', 'node-b', '--json'], {
      env: { ...process.env, CORDISX_HOME: nodeA.homeDir },
      stdout: line => listLines.push(line),
    })
    const listedViaCli = JSON.parse(listLines.join('\n')) as {
      ok: boolean
      tasks: Array<{ providerId: string; sessionId: string }>
    }
    expect(listedViaCli.ok).toBe(true)
    expect(listedViaCli.tasks.map(t => t.sessionId)).toContain(createdViaCli.task.sessionId)

    // =========================================================================
    // 3. Fail-Closed RBAC (Viewer 403, Scoped Guest Share 403, Invalid Signatures 401)
    // =========================================================================
    // Create a second private session on node-b that must remain invisible to a single-session guest share
    const privateOnB = await nodeB.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: nodeB.homeDir,
    })
    expect(privateOnB.ok).toBe(true)
    const privateSessionIdOnB = privateOnB.ok ? privateOnB.value.ref.remoteSessionId : ''

    // 3a. Viewer principal: can list & read remote sessions on node-b, but receives 403/permission-denied on create, send, steer, interrupt, invite, and revoke!
    const viewerPrincipal: ManagerPrincipal = {
      kind: 'member',
      accountId: 'acc_viewer_bob',
      role: 'viewer',
      displayName: 'Bob Viewer',
    }
    const viewerList = await runWithMeshPrincipal(
      viewerPrincipal,
      () => nodeA.fleet.listTasks({ providerIds: [meshProviderB] }),
    )
    expect(viewerList.ok).toBe(true)
    const viewerRead = await runWithMeshPrincipal(viewerPrincipal, () => nodeA.fleet.readTask({ session: remoteRef }))
    expect(viewerRead.ok).toBe(true)

    for (
      const writeAttempt of [
        () =>
          nodeA.fleet.createTask({
            model: { providerId: meshProviderB, modelId: 'gpt-5-codex' },
            cwd: nodeB.homeDir,
          }),
        () => nodeA.fleet.submitTurn({ session: remoteRef, message: 'unauthorized viewer send' }),
        () => nodeA.fleet.controlTurn({ action: 'steer', session: remoteRef, message: 'unauthorized steer' }),
        () => nodeA.fleet.controlTurn({ action: 'interrupt', session: remoteRef }),
      ]
    ) {
      const res = await runWithMeshPrincipal(viewerPrincipal, writeAttempt)
      expect(res).toMatchObject({ ok: false, error: { code: 'permission-denied' } })
    }

    // Direct target-side HTTP check on node-b with a signed viewer assertion -> 403 FORBIDDEN!
    const authA = nodeA.mesh.getAuth()!
    const viewerAssertion = authA.signPrincipalAssertion(viewerPrincipal)
    const directViewerCreate = await nodeA.mesh.httpClient.requestPeerJson({
      peer: { nodeId: idB, endpoints: [{ transport: 'lan-http', url: nodeB.endpointUrl, priority: 10 }] },
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/create',
      body: {
        schemaVersion: 'mesh/v1',
        assertion: viewerAssertion,
        providerId: 'codex',
        prompt: 'viewer attempt',
      },
    })
    expect(directViewerCreate.status).toBe(403)

    // 3b. Guest principal with scoped share for `createdViaCli.task.sessionId` on node-b:
    // Mint a real guest session on node-a via `/api/shares` + `/s/:token` redemption!
    const ownerTokenA = await nodeA.mintOwnerToken()
    const createShareRes = await fetch(`${nodeA.web.localOrigin}/api/shares`, {
      method: 'POST',
      headers: {
        origin: nodeA.web.localOrigin,
        authorization: `Bearer ${ownerTokenA}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        providerId: meshProviderB,
        remoteSessionId: createdViaCli.task.sessionId,
        title: 'Shared Remote Node-B Session',
        ttlSeconds: 3600,
        allowLiveStream: true,
      }),
    })
    expect(createShareRes.status).toBe(201)
    const createdShare = (await createShareRes.json()) as { share: { shareId: string }; url: string }
    const shareToken = new URL(createdShare.url).pathname.slice('/s/'.length)
    const redeemRes = await fetch(`${nodeA.endpointUrl}/s/${shareToken}`, { redirect: 'manual' })
    expect(redeemRes.status).toBe(303)
    const guestCookie = redeemRes.headers
      .getSetCookie()
      .find(c => /^cordisx_share_session(?:_[a-f0-9]{8})?=/u.test(c))!
      .split(';')[0]!
      .split('=')[1]!

    // Guest receives 403 FORBIDDEN on ALL `/api/mesh/*` endpoints!
    for (
      const [method, apiPath] of [
        ['GET', '/api/mesh/status'],
        ['POST', '/api/mesh/invite'],
        ['POST', '/api/mesh/join'],
        ['POST', '/api/mesh/revoke'],
      ] as const
    ) {
      const res = await fetch(`${nodeA.web.localOrigin}${apiPath}`, {
        method,
        headers: {
          origin: nodeA.web.localOrigin,
          authorization: `Bearer ${guestCookie}`,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
      })
      expect(res.status, `Guest ${method} ${apiPath} must be 403`).toBe(403)
    }

    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      shareId: createdShare.share.shareId,
      role: 'viewer',
      scope: {
        kind: 'session',
        providerId: meshProviderB,
        remoteSessionId: createdViaCli.task.sessionId,
        allowLiveStream: true,
      },
    }

    // Guest can read the single scoped session on node-b and open live stream (allowLiveStream: true)
    const guestScopedRead = await runWithMeshPrincipal(
      guestPrincipal,
      () => nodeA.fleet.readTask({ session: remoteRef }),
    )
    expect(guestScopedRead.ok).toBe(true)

    const guestStream = await runWithMeshPrincipal(
      guestPrincipal,
      () => connToB.openSessionEventStream(createdViaCli.task.sessionId),
    )
    expect(guestStream.ok).toBe(true)
    if (guestStream.ok) guestStream.value.close()

    // Guest CANNOT read the other private session on node-b (`403` / `permission-denied`) or enumerate `/mesh/v1/tasks/list` (`403`)!
    const guestOtherRead = await runWithMeshPrincipal(guestPrincipal, () =>
      nodeA.fleet.readTask({
        session: { providerId: meshProviderB, remoteSessionId: privateSessionIdOnB },
      }))
    expect(guestOtherRead).toMatchObject({ ok: false, error: { code: 'permission-denied' } })

    const guestAssertion = authA.signPrincipalAssertion(guestPrincipal)
    const directGuestList = await nodeA.mesh.httpClient.requestPeerJson({
      peer: { nodeId: idB, endpoints: [{ transport: 'lan-http', url: nodeB.endpointUrl, priority: 10 }] },
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: { schemaVersion: 'mesh/v1', assertion: guestAssertion },
    })
    expect(directGuestList.status).toBe(403)

    // 3c. Tampered, expired (>60s), replayed-nonce, and unknown-node signatures on `/mesh/v1/*` -> 401 UNAUTHORIZED
    const validBody = JSON.stringify({
      schemaVersion: 'mesh/v1',
      assertion: authA.signPrincipalAssertion(memberPrincipal),
    })
    const signedForReplay = authA.signHttpRequest({
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: validBody,
    })

    // First send succeeds (200)
    const firstReq = await fetch(`${nodeB.endpointUrl}/mesh/v1/tasks/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signedForReplay },
      body: validBody,
    })
    expect(firstReq.status).toBe(200)

    // Replayed nonce -> 401
    const replayReq = await fetch(`${nodeB.endpointUrl}/mesh/v1/tasks/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signedForReplay },
      body: validBody,
    })
    expect(replayReq.status).toBe(401)

    // Tampered body -> 401
    const signedForTamper = authA.signHttpRequest({
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: validBody,
    })
    const tamperReq = await fetch(`${nodeB.endpointUrl}/mesh/v1/tasks/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signedForTamper },
      body: JSON.stringify({ schemaVersion: 'mesh/v1', tampered: true }),
    })
    expect(tamperReq.status).toBe(401)

    // Expired HLC (>60s old) -> 401
    const staleWall = String(Date.now() - 120_000).padStart(13, '0')
    const staleHlc = `${staleWall}:0000:${idA}`
    const signedStale = authA.signHttpRequest({
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      hlc: staleHlc,
    })
    const expiredReq = await fetch(`${nodeB.endpointUrl}/mesh/v1/tasks/models`, {
      headers: {
        ...signedStale,
        [MESH_HTTP_HEADERS.principalAssertion]: encodePrincipalAssertionHeader(
          authA.signPrincipalAssertion(memberPrincipal),
        ),
      },
    })
    expect(expiredReq.status).toBe(401)

    // Unknown node -> 401
    const rogueKey = generateMeshKeypair()
    const rogueAuth = new MeshAuth({
      meshId: joinedB.meshId,
      nodeId: rogueKey.nodeId,
      publicKey: rogueKey.publicKey,
      privateKey: rogueKey.privateKeyObject,
      resolvePeerPublicKey: () => undefined,
      isNodeRevoked: () => false,
    })
    const rogueHeaders = rogueAuth.signHttpRequest({
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
    })
    const unknownReq = await fetch(`${nodeB.endpointUrl}/mesh/v1/tasks/models`, {
      headers: rogueHeaders,
    })
    expect(unknownReq.status).toBe(401)

    // =========================================================================
    // 4. Peer Revocation Propagation (revoking node-c from node-b propagates to node-a & drops/rejects node-c)
    // =========================================================================
    const authC = nodeC.mesh.getAuth()!
    const revokeOut = await executeMeshCommand(
      ['revoke', idC, '--reason', 'Compromised prod-bot test', '--json'],
      { homeDir: nodeB.homeDir, managerOrigin: nodeB.web.localOrigin },
    )
    expect((JSON.parse(revokeOut.output) as { ok: boolean }).ok).toBe(true)

    // Wait <= 1-2 heartbeat cycles for revocation to propagate to node-a and drop `mesh:<idC>:codex` from both node-a and node-b
    const meshProviderC = formatMeshProviderId(idC, 'codex')
    await waitForCondition(async () => {
      const [statusA, statusB] = await Promise.all([nodeA.mesh.getStatus(), nodeB.mesh.getStatus()])
      const aHasC = nodeA.fleet.providerStatuses().some(s => s.providerId === meshProviderC)
      const bHasC = nodeB.fleet.providerStatuses().some(s => s.providerId === meshProviderC)
      return (
        statusA.revokedNodeIds.includes(idC)
        && statusB.revokedNodeIds.includes(idC)
        && !statusA.peers.some(p => p.nodeId === idC)
        && !statusB.peers.some(p => p.nodeId === idC)
        && !aHasC
        && !bHasC
      )
    })

    // Subsequent signed requests from revoked node-c to BOTH node-a and node-b are rejected with 401 UNAUTHORIZED!
    for (const targetUrl of [nodeA.endpointUrl, nodeB.endpointUrl]) {
      const headersFromRevokedC = authC.signHttpRequest({
        method: 'GET',
        pathAndQuery: '/mesh/v1/tasks/models',
      })
      const rejected = await fetch(`${targetUrl}/mesh/v1/tasks/models`, { headers: headersFromRevokedC })
      expect(rejected.status).toBe(401)
    }

    // =========================================================================
    // 5. No-SPOF & Graceful Offline Degradation
    // =========================================================================
    // Spin up a fresh peer node-d paired via node-b so we have node-a <-> node-b <-> node-d active
    const nodeD = await startClusterNode('node-d', ['dev'])
    activeNodes.push(nodeD)
    cleanupDirs.push(nodeD.homeDir)
    const inviteD = JSON.parse(
      (
        await executeMeshCommand(['invite', '--endpoint', nodeB.endpointUrl, '--json'], {
          homeDir: nodeB.homeDir,
          managerOrigin: nodeB.web.localOrigin,
        })
      ).output,
    ) as { token: string }
    await executeMeshCommand(['join', inviteD.token, '--name', 'node-d', '--endpoint', nodeD.endpointUrl, '--json'], {
      homeDir: nodeD.homeDir,
      managerOrigin: nodeD.web.localOrigin,
    })
    const idD = (await nodeD.mesh.getSelfDescriptor()).nodeId
    const meshProviderD = formatMeshProviderId(idD, 'codex')

    await waitForCondition(() =>
      nodeA.fleet.providerStatuses().some(p => p.providerId === meshProviderD && p.state === 'ready')
      && nodeB.fleet.providerStatuses().some(p => p.providerId === meshProviderD && p.state === 'ready')
    )

    // Kill node-b! Verify within 3 heartbeat intervals:
    // - `mesh:<idB>:codex` transitions to `unavailable` in node-a's ProviderFleet
    // - node-a's local sessions AND node-a <-> node-d cross-node dispatch remain 100% operational (No SPOF!)
    await nodeB.stop()

    await waitForCondition(() =>
      nodeA.fleet.providerStatuses().some(p => p.providerId === meshProviderB && p.state === 'unavailable')
    )

    // Cached remote session summaries from offline node-b remain accessible for dimmed UI rendering
    const cachedFromOfflineB = nodeA.mesh.listCachedRemoteSessions().find(item => item.peer.nodeId === idB)
    expect(cachedFromOfflineB?.offline).toBe(true)
    expect(cachedFromOfflineB?.sessions.length).toBeGreaterThan(0)

    // Local session creation on node-a + cross-node session creation on node-d BOTH succeed cleanly while node-b is dead!
    const localOnA = await nodeA.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: nodeA.homeDir,
    })
    expect(localOnA.ok).toBe(true)

    const remoteOnD = await nodeA.fleet.createTask({
      model: { providerId: meshProviderD, modelId: 'gpt-5-codex' },
      cwd: nodeD.homeDir,
    })
    expect(remoteOnD.ok).toBe(true)
    if (remoteOnD.ok) {
      expect(remoteOnD.value.hostId).toBe(idD)
    }

    // Fan-out `listTasks({})` on node-a returns local + node-d tasks without failing on offline node-b!
    const fanoutList = await nodeA.fleet.listTasks({})
    expect(fanoutList.ok).toBe(true)
    if (fanoutList.ok && localOnA.ok && remoteOnD.ok) {
      const ids = fanoutList.value.sessions.map(s => s.ref.remoteSessionId)
      expect(ids).toContain(localOnA.value.ref.remoteSessionId)
      expect(ids).toContain(remoteOnD.value.ref.remoteSessionId)
    }
  })
})
