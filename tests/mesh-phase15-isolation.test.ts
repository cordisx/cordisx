import { randomUUID } from 'node:crypto'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { executeMeshCommand } from '../packages/cli/src/cli/mesh-command.js'
import { serviceRuntimeModelCatalog } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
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
import { ControlPlaneService } from '../packages/cli/src/control-plane/service.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import {
  formatMeshProviderId,
  MESH_SCHEMA_VERSION,
  type MeshDelegatedRouteHop,
  MeshNodeService,
  type MeshPeerLinkPolicy,
  type MeshStatusResponse,
  type MeshTaskCreateResponse,
  type MeshTaskListResponse,
  type MeshTaskReadResponse,
  type MeshTaskTurnResponse,
  type MeshZoneId,
  type MeshZoneSummary,
  runWithMeshPrincipal,
} from '../packages/cli/src/mesh/index.js'
import type {
  ProviderConnection,
  ProviderConnectionStatus,
  ProviderLifecycleSignal,
} from '../packages/cli/src/providers/contracts.js'
import { ProviderFleet } from '../packages/cli/src/providers/fleet.js'

class LoopbackZoneProviderConnection implements ProviderConnection {
  readonly providerId = 'codex'
  readonly generation: string
  private readonly sessions = new Map<string, {
    summary: CordisXSessionSummary
    turns: CordisXTurnProjection[]
  }>()
  private readonly lifecycleListeners = new Set<(event: ProviderLifecycleSignal) => void>()

  constructor(
    readonly nodeLabel: string,
    private readonly realtimeHub: SessionRealtimeHub,
  ) {
    this.generation = `local-gen:${nodeLabel}:${randomUUID()}`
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
    return {
      ok: true,
      value: {
        sessions: [...this.sessions.values()].map(entry => entry.summary),
      },
    }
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
    const turnId = `turn_${this.nodeLabel}_${entry.turns.length + 1}`
    entry.turns.push({
      turnId,
      state: 'completed',
      inputText: input.message,
      outputText: `[${this.nodeLabel}] ack: ${input.message}`,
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
    if (!entry) {
      return { ok: false, error: { code: 'task-not-found', message: 'Session not found' } }
    }
    const turnId = input.turnId ?? entry.turns[entry.turns.length - 1]?.turnId ?? `turn_${this.nodeLabel}_ctl`
    if (input.action === 'steer') {
      entry.turns.push({
        turnId: `${turnId}_steer`,
        state: 'completed',
        inputText: input.message,
        outputText: `[${this.nodeLabel}] steered: ${input.message}`,
        createdAt: new Date().toISOString(),
      })
    }
    return {
      ok: true,
      value: {
        action: input.action,
        session: input.session,
        turnId,
      },
    }
  }

  async controlSession(input: CordisXTaskControlInput): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    const entry = this.sessions.get(input.session.remoteSessionId)
    if (!entry) return { ok: false, error: { code: 'task-not-found', message: 'Session not found' } }
    return { ok: true, value: { action: 'continue', session: entry.summary } }
  }

  async decideApproval(): Promise<
    CordisXPlatformResult<
      { readonly turnId: string; readonly approvalId: string; readonly decision: 'approved' | 'denied' | 'cancelled' }
    >
  > {
    return { ok: false, error: { code: 'adapter-read-only', message: 'Not used in harness' } }
  }

  async requestMemberSelfIntroduction(): Promise<
    CordisXPlatformResult<{ readonly turnId: string; readonly messageId: string }>
  > {
    return { ok: false, error: { code: 'adapter-read-only', message: 'Not used in harness' } }
  }

  async cancelMemberSelfIntroduction(): Promise<CordisXPlatformResult<{ readonly turnId: string }>> {
    return { ok: false, error: { code: 'adapter-read-only', message: 'Not used in harness' } }
  }

  subscribeLifecycle(listener: (event: ProviderLifecycleSignal) => void): () => void {
    this.lifecycleListeners.add(listener)
    return () => {
      this.lifecycleListeners.delete(listener)
    }
  }

  async close(): Promise<void> {}
}

interface LoopbackMeshNode {
  readonly label: string
  readonly homeDir: string
  readonly origin: string
  readonly fleet: ProviderFleet
  readonly controlPlane: ControlPlaneService
  readonly meshService: MeshNodeService
  readonly localProvider: LoopbackZoneProviderConnection
  close(): Promise<void>
}

async function startLoopbackNode(label: string): Promise<LoopbackMeshNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), `cordisx-mesh-p15-${label}-`))
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify(createDefaultHomeConfig()))

  const realtimeHub = new SessionRealtimeHub({ catalogCoalesceMs: 0 })
  const localProvider = new LoopbackZoneProviderConnection(label, realtimeHub)
  const fleet = await ProviderFleet.create([])
  await fleet.publishConnections([{ connection: localProvider, displayName: `Codex (${label})` }])

  const platformAdapter = Object.assign(fleet, {
    realtimeHub,
    listRuntimeTargets: async () =>
      await serviceRuntimeModelCatalog(fleet, [{ providerId: 'codex', title: 'Codex' }], [], []),
  })
  const controlPlane = new ControlPlaneService({
    stateDirectory: path.join(homeDir, 'cp-state'),
    configPath: path.join(homeDir, 'config.json'),
    defaultCwd: homeDir,
    platform: () => platformAdapter,
  })
  const accountStore = new ManagerAccountStore(homeDir)
  const owner = {
    homeDir,
    appId: 'codex',
    profileId: 'default',
    generation: `gen-${randomUUID()}`,
    isCurrent: async () => true,
    request: async (operation: { readonly kind: string }) => {
      if (operation.kind === 'query') return { status: 'ok', plugins: [] }
      if (operation.kind === 'codex') return { status: 'ok', providers: [], preferences: {} }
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
    accountStore,
    heartbeatIntervalMs: 60_000, // Explicit ticks keep test deterministic and fast
    maxMissedHeartbeats: 3,
    requestTimeoutMs: 5_000,
    autoInitIfPresent: false,
  })

  const web = await startManagerWeb(owner, {
    homeDir,
    realtimeHub,
    meshService,
    webAccess: {
      enabled: true,
      bindHost: '127.0.0.1',
      port: 0,
    },
  })
  boundOrigin = web.publicListenerOrigin ?? web.localOrigin
  await meshService.start()

  return {
    label,
    homeDir,
    origin: boundOrigin,
    fleet,
    controlPlane,
    meshService,
    localProvider,
    async close() {
      await meshService.close()
      await web.close()
      await fleet.close()
      await rm(homeDir, { recursive: true, force: true })
    },
  }
}

async function waitFor<T>(
  predicate: () => Promise<T | undefined | false>,
  timeoutMs = 8_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(
    `Timed out waiting for condition after ${timeoutMs}ms${lastError ? `: ${String(lastError)}` : ''}`,
  )
}

const ZONE_WORK: MeshZoneId = 'zone:work'
const ZONE_PERSONAL: MeshZoneId = 'zone:personal'

describe('CordisX Mesh Phase 1.5 — 5-Node A / B / C / D / E Multi-Zone Isolation & Delegated Subtree Harness', () => {
  const nodes: LoopbackMeshNode[] = []

  afterEach(async () => {
    while (nodes.length > 0) {
      const node = nodes.pop()!
      await node.close().catch(() => undefined)
    }
  })

  it('enforces multi-zone isolation, directed link policy, scoped context export, topology walls, and delegated A -> B -> D/E routing', async () => {
    const [nodeA, nodeB, nodeC, nodeD, nodeE] = await Promise.all([
      startLoopbackNode('node-a-work-mac'),
      startLoopbackNode('node-b-work-lead'),
      startLoopbackNode('node-c-home-mac'),
      startLoopbackNode('node-d-worker-1'),
      startLoopbackNode('node-e-worker-2'),
    ])
    nodes.push(nodeA, nodeB, nodeC, nodeD, nodeE)

    // 1. Initialize Work Mac A in BOTH `zone:work` and `zone:personal` with ONE machine-local Ed25519 identity.
    const idAWork = await nodeA.meshService.init({ displayName: 'Work Mac A', zoneId: ZONE_WORK, groups: ['work'] })
    const idAPersonal = await nodeA.meshService.init({
      displayName: 'Work Mac A',
      zoneId: ZONE_PERSONAL,
      groups: ['work', 'personal'],
    })
    expect(idAWork.nodeId).toBe(idAPersonal.nodeId)
    expect(idAPersonal.zoneIds).toEqual([ZONE_WORK, ZONE_PERSONAL])
    expect(idAPersonal.zones[ZONE_WORK]?.meshId).not.toBe(idAPersonal.zones[ZONE_PERSONAL]?.meshId)

    // 2. Pair A <-> B in `zone:work` (mutual, relayMembership: true, exportScopes: ['zone:work']).
    const inviteAB = await nodeA.meshService.createInvite({
      zoneId: ZONE_WORK,
      linkPolicy: {
        zoneId: ZONE_WORK,
        controlDirection: 'mutual',
        exportScopes: [ZONE_WORK],
        relayMembership: true,
        maxDelegatedHops: 4,
      },
    })
    await nodeB.meshService.joinWithInviteToken({ token: inviteAB.token, displayName: 'Work Lead B' })

    // 3. Pair B -> D and B -> E in `zone:work` (manage-outbound on B -> managed-inbound on D/E, relayMembership: true).
    const inviteBD = await nodeB.meshService.createInvite({
      zoneId: ZONE_WORK,
      linkPolicy: {
        zoneId: ZONE_WORK,
        controlDirection: 'manage-outbound',
        exportScopes: [ZONE_WORK],
        relayMembership: true,
        maxDelegatedHops: 4,
      },
    })
    await nodeD.meshService.joinWithInviteToken({ token: inviteBD.token, displayName: 'Work Worker D' })

    const inviteBE = await nodeB.meshService.createInvite({
      zoneId: ZONE_WORK,
      linkPolicy: {
        zoneId: ZONE_WORK,
        controlDirection: 'manage-outbound',
        exportScopes: [ZONE_WORK],
        relayMembership: true,
        maxDelegatedHops: 4,
      },
    })
    await nodeE.meshService.joinWithInviteToken({ token: inviteBE.token, displayName: 'Work Worker E' })

    // 4. Pair A -> C in `zone:personal` (manage-outbound, exportScopes: ['zone:personal'], relayMembership: false).
    const inviteAC = await nodeA.meshService.createInvite({
      zoneId: ZONE_PERSONAL,
      linkPolicy: {
        zoneId: ZONE_PERSONAL,
        controlDirection: 'manage-outbound',
        exportScopes: [ZONE_PERSONAL],
        relayMembership: false,
        maxDelegatedHops: 0,
      },
    })
    const joinAC = await nodeC.meshService.joinWithInviteToken({ token: inviteAC.token, displayName: 'Home Mac C' })
    expect(joinAC.peers.map(p => p.nodeId)).toEqual([idAWork.nodeId])

    // Verify isolated per-zone storage files exist on disk under `<CORDISX_HOME>/mesh/zones/<zoneId>/peers.json`.
    const workPeersFile = path.join(
      nodeA.homeDir,
      'mesh',
      'zones',
      process.platform === 'win32' ? 'zone_work' : 'zone:work',
      'peers.json',
    )
    const personalPeersFile = path.join(
      nodeA.homeDir,
      'mesh',
      'zones',
      process.platform === 'win32' ? 'zone_personal' : 'zone:personal',
      'peers.json',
    )
    await expect(access(workPeersFile)).resolves.toBeUndefined()
    await expect(access(personalPeersFile)).resolves.toBeUndefined()

    const nodeIdA = (await nodeA.meshService.getSelfDescriptor()).nodeId
    const nodeIdB = (await nodeB.meshService.getSelfDescriptor()).nodeId
    const nodeIdC = (await nodeC.meshService.getSelfDescriptor()).nodeId
    const nodeIdD = (await nodeD.meshService.getSelfDescriptor()).nodeId
    const nodeIdE = (await nodeE.meshService.getSelfDescriptor()).nodeId

    // Run several gossip ticks across all 5 nodes to verify convergence within `zone:work` and ZERO leakage to `C`.
    for (let round = 0; round < 3; round += 1) {
      await Promise.all([
        nodeA.meshService.triggerHeartbeatTick(),
        nodeB.meshService.triggerHeartbeatTick(),
        nodeC.meshService.triggerHeartbeatTick(),
        nodeD.meshService.triggerHeartbeatTick(),
        nodeE.meshService.triggerHeartbeatTick(),
      ])
    }

    // Wait for ProviderFleet on A, B, C to reflect converged topology.
    await Promise.all([
      nodeA.meshService.syncFleetProviders(),
      nodeB.meshService.syncFleetProviders(),
      nodeC.meshService.syncFleetProviders(),
    ])

    // === Assertion 1: Topology & Zone Membership ===
    const statusAWork = await nodeA.meshService.getStatus(ZONE_WORK)
    const statusAPersonal = await nodeA.meshService.getStatus(ZONE_PERSONAL)
    const statusB = await nodeB.meshService.getStatus(ZONE_WORK)
    const statusC = await nodeC.meshService.getStatus(ZONE_PERSONAL)

    expect(statusAWork.peers.map(p => p.nodeId).sort()).toEqual([nodeIdB, nodeIdD, nodeIdE].sort())
    expect(statusAPersonal.peers.map(p => p.nodeId)).toEqual([nodeIdC])
    expect(statusB.peers.map(p => p.nodeId).sort()).toEqual([nodeIdA, nodeIdD, nodeIdE].sort())
    expect(statusB.peers.some(p => p.nodeId === nodeIdC)).toBe(false)
    // C MUST see ONLY A — ZERO peers from {B, D, E}!
    expect(statusC.peers.map(p => p.nodeId)).toEqual([nodeIdA])
    expect(statusC.peers.some(p => p.nodeId === nodeIdB || p.nodeId === nodeIdD || p.nodeId === nodeIdE)).toBe(false)

    // Verify CLI `cordisx mesh zones`, `peers --zone`, and `policy show` on A.
    const zonesCliOut = JSON.parse(
      (await executeMeshCommand(['zones', '--json'], { homeDir: nodeA.homeDir })).output,
    ) as { readonly ok: true; readonly zones: readonly MeshZoneSummary[] }
    expect(zonesCliOut.ok).toBe(true)
    expect(zonesCliOut.zones.map(z => z.zoneId).sort()).toEqual([ZONE_PERSONAL, ZONE_WORK])

    const policyShowOut = JSON.parse(
      (await executeMeshCommand(['policy', 'show', nodeIdC, '--zone', ZONE_PERSONAL, '--json'], {
        homeDir: nodeA.homeDir,
      })).output,
    ) as { readonly ok: true; readonly policy: MeshPeerLinkPolicy }
    expect(policyShowOut.policy.controlDirection).toBe('manage-outbound')
    expect(policyShowOut.policy.relayMembership).toBe(false)
    expect(policyShowOut.policy.exportScopes).toEqual([ZONE_PERSONAL])

    // === Assertion 2: Scoped Context Export on A ===
    // Create 3 local sessions on A: one tagged `zone:work`, one tagged `zone:personal`, and one untagged.
    const workSessionA = await nodeA.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: nodeA.homeDir,
    })
    expect(workSessionA.ok).toBe(true)
    if (!workSessionA.ok) throw new Error('Failed to create work session on A')
    nodeA.meshService.setSessionZones(workSessionA.value.ref.remoteSessionId, [ZONE_WORK])

    const personalSessionA = await nodeA.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: nodeA.homeDir,
    })
    expect(personalSessionA.ok).toBe(true)
    if (!personalSessionA.ok) throw new Error('Failed to create personal session on A')
    nodeA.meshService.setSessionZones(personalSessionA.value.ref.remoteSessionId, [ZONE_PERSONAL])

    const untaggedSessionA = await nodeA.fleet.createTask({
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: nodeA.homeDir,
    })
    expect(untaggedSessionA.ok).toBe(true)
    if (!untaggedSessionA.ok) throw new Error('Failed to create untagged session on A')

    // C lists A's sessions -> MUST see ONLY `personalSessionA` (zero visibility into `workSessionA` or `untaggedSessionA`).
    const providerAOnC = formatMeshProviderId(nodeIdA, 'codex')
    await waitFor(async () =>
      nodeC.fleet.providerStatuses().some(s => s.providerId === providerAOnC && s.state === 'ready')
    )
    const ownerPrincipal = {
      kind: 'owner' as const,
      accountId: 'local-owner',
      role: 'admin' as const,
      displayName: 'Home Owner',
    }
    const cListA = await runWithMeshPrincipal(
      ownerPrincipal,
      () => nodeC.fleet.listTasks({ providerIds: [providerAOnC] }),
    )
    expect(cListA.ok).toBe(true)
    if (!cListA.ok) throw new Error('C listTasks on A failed')
    expect(cListA.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([personalSessionA.value.ref.remoteSessionId])

    // C CAN read A's `personalSessionA`.
    const cReadPersonal = await runWithMeshPrincipal(ownerPrincipal, () =>
      nodeC.fleet.readTask({
        session: { providerId: providerAOnC, remoteSessionId: personalSessionA.value.ref.remoteSessionId },
      }))
    expect(cReadPersonal.ok).toBe(true)

    // C receives 403 FORBIDDEN attempting to read A's `workSessionA` directly (even via raw signed HTTP RPC).
    const authC = nodeC.meshService.getAuth(ZONE_PERSONAL)!
    const assertionC = authC.signPrincipalAssertion(ownerPrincipal, { zoneId: ZONE_PERSONAL })
    const peerAOnC = nodeC.meshService.getPeerRegistry(ZONE_PERSONAL).getPeerSync(nodeIdA)!.descriptor

    const cReadWorkRaw = await nodeC.meshService.httpClient.requestPeerJson<MeshTaskReadResponse>({
      peer: peerAOnC,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/read',
      body: {
        schemaVersion: MESH_SCHEMA_VERSION,
        assertion: assertionC,
        providerId: 'codex',
        remoteSessionId: workSessionA.value.ref.remoteSessionId,
        zoneId: ZONE_PERSONAL,
      },
      principalAssertion: assertionC,
      authOverride: authC,
    })
    expect(cReadWorkRaw.ok).toBe(false)
    expect(cReadWorkRaw.status).toBe(403)

    // C receives 403 FORBIDDEN attempting to open SSE stream on A's `workSessionA`.
    const cSseWork = await nodeC.meshService.httpClient.openPeerSseStream({
      peer: peerAOnC,
      pathAndQuery: `/mesh/v1/tasks/events?providerId=codex&sessionId=${
        encodeURIComponent(workSessionA.value.ref.remoteSessionId)
      }&zoneId=${encodeURIComponent(ZONE_PERSONAL)}`,
      principalAssertion: assertionC,
      authOverride: authC,
      onFrame: () => {},
    })
    expect(cSseWork.ok).toBe(false)
    if (!cSseWork.ok) expect(cSseWork.status).toBe(403)

    // B lists A's sessions -> sees ONLY `workSessionA` (ZERO visibility into `personalSessionA` or `untaggedSessionA`).
    const providerAOnB = formatMeshProviderId(nodeIdA, 'codex')
    await waitFor(async () =>
      nodeB.fleet.providerStatuses().some(s => s.providerId === providerAOnB && s.state === 'ready')
    )
    const bListA = await runWithMeshPrincipal(
      ownerPrincipal,
      () => nodeB.fleet.listTasks({ providerIds: [providerAOnB] }),
    )
    expect(bListA.ok).toBe(true)
    if (!bListA.ok) throw new Error('B listTasks on A failed')
    expect(bListA.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([workSessionA.value.ref.remoteSessionId])

    // === Assertion 3: Directed Edge Policy (`manage-outbound` on A -> C blocks C from mutating A) ===
    // Origin-side enforcement on C (`managed-inbound` blocks `outbound.manage`):
    const cCreateOnAOrigin = await runWithMeshPrincipal(ownerPrincipal, () =>
      nodeC.fleet.createTask({
        model: { providerId: providerAOnC, modelId: 'gpt-5-codex' },
        cwd: nodeC.homeDir,
      }))
    expect(cCreateOnAOrigin.ok).toBe(false)
    if (!cCreateOnAOrigin.ok) expect(cCreateOnAOrigin.error.code).toBe('permission-denied')

    // Target-side enforcement on A (`manage-outbound` blocks `inbound.manage` even if C bypasses local check):
    const cCreateOnATarget = await nodeC.meshService.httpClient.requestPeerJson<MeshTaskCreateResponse>({
      peer: peerAOnC,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/create',
      body: {
        schemaVersion: MESH_SCHEMA_VERSION,
        assertion: assertionC,
        providerId: 'codex',
        prompt: 'unauthorized mutation from C',
        zoneId: ZONE_PERSONAL,
      },
      principalAssertion: assertionC,
      authOverride: authC,
    })
    expect(cCreateOnATarget.ok).toBe(false)
    expect(cCreateOnATarget.status).toBe(403)

    // Meanwhile, A CAN create & dispatch tasks on C (`A -> C` is `manage-outbound`, `C -> A` is `managed-inbound`).
    const providerCOnA = formatMeshProviderId(nodeIdC, 'codex')
    await waitFor(async () =>
      nodeA.fleet.providerStatuses().some(s => s.providerId === providerCOnA && s.state === 'ready')
    )
    const aCreateOnC = await runWithMeshPrincipal(ownerPrincipal, () =>
      nodeA.fleet.createTask({
        model: { providerId: providerCOnA, modelId: 'gpt-5-codex' },
        cwd: nodeC.homeDir,
      }))
    expect(aCreateOnC.ok).toBe(true)

    // === Assertion 4: C cannot route to B/D/E or spoof zone:work ===
    for (const guessedTarget of [nodeIdB, nodeIdD, nodeIdE]) {
      const cRouteToWork = await nodeC.meshService.httpClient.requestPeerJson({
        peer: peerAOnC,
        method: 'POST',
        pathAndQuery: '/mesh/v1/tasks/list',
        body: {
          schemaVersion: MESH_SCHEMA_VERSION,
          assertion: assertionC,
          zoneId: ZONE_PERSONAL,
          targetNodeId: guessedTarget,
        },
        principalAssertion: assertionC,
        authOverride: authC,
      })
      expect(cRouteToWork.ok).toBe(false)
      expect(cRouteToWork.status).toBe(403)
    }

    // C spoofing `zoneId: 'zone:work'` on A -> rejected 403!
    const cSpoofZone = await nodeC.meshService.httpClient.requestPeerJson({
      peer: peerAOnC,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: {
        schemaVersion: MESH_SCHEMA_VERSION,
        assertion: assertionC,
        zoneId: ZONE_WORK,
      },
      principalAssertion: assertionC,
      authOverride: authC,
    })
    expect(cSpoofZone.ok).toBe(false)
    expect(cSpoofZone.status).toBe(403)

    // === Assertion 5: Delegated Subtree Routing `A -> B -> D` and `A -> B -> E` ===
    const delegatedCreateD = await nodeA.meshService.invokeDelegatedTask<MeshTaskCreateResponse>({
      viaNodeId: nodeIdB,
      targetNodeId: nodeIdD,
      zoneId: ZONE_WORK,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/create',
      body: {
        providerId: 'codex',
        cwd: '/srv/worker-d',
        prompt: 'hello worker D via B',
      },
    })
    expect(delegatedCreateD.ok).toBe(true)
    expect(delegatedCreateD.data?.nodeId).toBe(nodeIdD)
    const sessionOnD = delegatedCreateD.data!.remoteSessionId

    const delegatedSteerD = await nodeA.meshService.invokeDelegatedTask<MeshTaskTurnResponse>({
      viaNodeId: nodeIdB,
      targetNodeId: nodeIdD,
      zoneId: ZONE_WORK,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/turn',
      body: {
        providerId: 'codex',
        remoteSessionId: sessionOnD,
        action: 'steer',
        prompt: 'focus on phase 1.5',
      },
    })
    expect(delegatedSteerD.ok).toBe(true)
    expect(delegatedSteerD.data?.nodeId).toBe(nodeIdD)

    const delegatedReadD = await nodeA.meshService.invokeDelegatedTask<MeshTaskReadResponse>({
      viaNodeId: nodeIdB,
      targetNodeId: nodeIdD,
      zoneId: ZONE_WORK,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/read',
      body: {
        providerId: 'codex',
        remoteSessionId: sessionOnD,
      },
    })
    expect(delegatedReadD.ok).toBe(true)
    expect(delegatedReadD.data?.nodeId).toBe(nodeIdD)

    // Also verify `A -> B -> E` delegated create + list:
    const delegatedCreateE = await nodeA.meshService.invokeDelegatedTask<MeshTaskCreateResponse>({
      viaNodeId: nodeIdB,
      targetNodeId: nodeIdE,
      zoneId: ZONE_WORK,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/create',
      body: {
        providerId: 'codex',
        cwd: '/srv/worker-e',
        prompt: 'hello worker E via B',
      },
    })
    expect(delegatedCreateE.ok).toBe(true)
    expect(delegatedCreateE.data?.nodeId).toBe(nodeIdE)

    const delegatedListE = await nodeA.meshService.invokeDelegatedTask<MeshTaskListResponse>({
      viaNodeId: nodeIdB,
      targetNodeId: nodeIdE,
      zoneId: ZONE_WORK,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: { providerId: 'codex' },
    })
    expect(delegatedListE.ok).toBe(true)
    expect(delegatedListE.data?.sessions.some(s => s.remoteSessionId === delegatedCreateE.data!.remoteSessionId)).toBe(
      true,
    )

    // === Assertion 6: Loop, Cross-Zone Hop, & Observe-Only Policy Attacks Rejected (`403`) ===
    const authAWork = nodeA.meshService.getAuth(ZONE_WORK)!
    const authBWork = nodeB.meshService.getAuth(ZONE_WORK)!
    const assertionAWork = authAWork.signPrincipalAssertion(ownerPrincipal, { zoneId: ZONE_WORK })
    const peerDOnB = nodeB.meshService.getPeerRegistry(ZONE_WORK).getPeerSync(nodeIdD)!.descriptor

    // 6a. Cross-zone hop attack (`zone:personal` hop sent to `zone:work` target D):
    const crossZoneHop: MeshDelegatedRouteHop = {
      nodeId: nodeIdB,
      zoneId: ZONE_PERSONAL,
      forwardedAtMs: Date.now(),
      signature: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    }
    const crossZoneAttack = await nodeB.meshService.httpClient.requestPeerJson({
      peer: peerDOnB,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: {
        schemaVersion: MESH_SCHEMA_VERSION,
        assertion: assertionAWork,
        zoneId: ZONE_WORK,
        targetNodeId: nodeIdD,
        delegatedRoute: [crossZoneHop],
      },
      principalAssertion: assertionAWork,
      authOverride: authBWork,
    })
    expect(crossZoneAttack.ok).toBe(false)
    expect(crossZoneAttack.status).toBe(403)

    // 6b. Route-loop attack (`[B, B]`):
    const validHopB = authBWork.signDelegatedRouteHop({
      assertion: assertionAWork,
      targetNodeId: nodeIdD,
      zoneId: ZONE_WORK,
    })
    const loopAttack = await nodeB.meshService.httpClient.requestPeerJson({
      peer: peerDOnB,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: {
        schemaVersion: MESH_SCHEMA_VERSION,
        assertion: assertionAWork,
        zoneId: ZONE_WORK,
        targetNodeId: nodeIdD,
        delegatedRoute: [validHopB, validHopB],
      },
      principalAssertion: assertionAWork,
      authOverride: authBWork,
    })
    expect(loopAttack.ok).toBe(false)
    expect(loopAttack.status).toBe(403)

    // 6c. `observe-only` edge policy blocks mutations (`403`) while preserving read access:
    await nodeD.meshService.setPeerLinkPolicy(nodeIdB, {
      zoneId: ZONE_WORK,
      controlDirection: 'observe-only',
      exportScopes: [ZONE_WORK],
      relayMembership: true,
      maxDelegatedHops: 4,
    })
    const observeOnlyWrite = await nodeA.meshService.invokeDelegatedTask<MeshTaskCreateResponse>({
      viaNodeId: nodeIdB,
      targetNodeId: nodeIdD,
      zoneId: ZONE_WORK,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/create',
      body: {
        providerId: 'codex',
        cwd: '/srv/worker-d',
        prompt: 'should be blocked by observe-only',
      },
    })
    expect(observeOnlyWrite.ok).toBe(false)
    expect(observeOnlyWrite.status).toBe(403)

    const observeOnlyRead = await nodeA.meshService.invokeDelegatedTask<MeshTaskListResponse>({
      viaNodeId: nodeIdB,
      targetNodeId: nodeIdD,
      zoneId: ZONE_WORK,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/list',
      body: { providerId: 'codex' },
    })
    expect(observeOnlyRead.ok).toBe(true)

    // Verify final status on C still contains ONLY A and zero work peers.
    const finalStatusC = (await nodeC.meshService.getStatus()) as MeshStatusResponse
    expect(finalStatusC.peers.map(p => p.nodeId)).toEqual([nodeIdA])
  })
})
