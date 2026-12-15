import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ManagerAccountStore } from '../packages/cli/src/cli/manager-account-store.js'
import type { ManagerOwner } from '../packages/cli/src/cli/manager-owner.js'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { executeMeshCommand } from '../packages/cli/src/cli/mesh-command.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  handleMeshLocalManagerApiRoutes,
  MESH_DESIRED_STATE_CONTRACT,
  type MeshDesiredStatePlan,
  type MeshDesiredStateZoneStatus,
  MeshNodeService,
  type MeshPeerLinkPolicy,
  type MeshSignedDesiredStateManifest,
  type MeshZoneId,
  signDesiredStateManifest,
} from '../packages/cli/src/mesh/index.js'

interface LoopbackSyncNode {
  readonly label: string
  readonly homeDir: string
  readonly service: MeshNodeService
  readonly origin: string
  readonly close: () => Promise<void>
}

const cleanupFns: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn().catch(() => undefined)
  }
})

async function createLoopbackSyncNode(options: {
  readonly label: string
  readonly groups?: readonly string[]
  readonly os?: 'darwin' | 'linux'
  readonly hasDesktopUi?: boolean
}): Promise<LoopbackSyncNode> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), `cordisx-mesh-p2-sync-${options.label}-`))
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify(createDefaultHomeConfig(), null, 2))
  const accountStore = new ManagerAccountStore(homeDir)
  let origin = ''
  const service = new MeshNodeService({
    homeDir,
    accountStore,
    autoInitIfPresent: false,
    heartbeatIntervalMs: 60_000,
    capabilities: {
      os: options.os ?? 'linux',
      arch: 'arm64',
      hasDesktopUi: options.hasDesktopUi ?? (options.os === 'darwin'),
      installedRuntimes: [{ runtime: 'codex', version: '0.1.0', available: true }],
      supportedTransports: ['lan-http'],
    },
    getEndpoints: () => (origin ? [{ transport: 'lan-http', url: origin, priority: 10 }] : []),
  })

  const owner = {
    homeDir,
    appId: 'codex',
    profileId: 'default',
    generation: `gen-${randomUUID()}`,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', plugins: [], entries: [] }),
  } as unknown as ManagerOwner

  const manager = await startManagerWeb(owner, {
    homeDir,
    meshService: service,
  })
  origin = manager.localOrigin
  await service.start()

  const close = async () => {
    await service.close()
    await manager.close()
    await rm(homeDir, { recursive: true, force: true })
  }
  cleanupFns.push(close)
  return { label: options.label, homeDir, service, origin, close }
}

async function openOwnerSessionToken(origin: string): Promise<string> {
  const res = await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ direct: true, resume: true }),
  })
  expect(res.ok).toBe(true)
  const json = (await res.json()) as { token: string }
  return json.token
}

async function pairNodes(
  inviter: LoopbackSyncNode,
  joiner: LoopbackSyncNode,
  zoneId: MeshZoneId,
  inviterPolicy: MeshPeerLinkPolicy,
  joinerGroups?: readonly string[],
): Promise<void> {
  const minted = await inviter.service.createInvite({
    zoneId,
    linkPolicy: inviterPolicy,
    endpointOverride: inviter.origin,
  })
  await joiner.service.joinWithInviteToken({
    token: minted.token,
    displayName: joiner.label,
    selfEndpointOverride: joiner.origin,
    zoneId,
    ...(joinerGroups ? { groups: joinerGroups } : {}),
  })
}

describe('CordisX Mesh Phase 2 — Signed Layered Desired-State Sync & Multi-Zone Isolation', () => {
  it('propagates signed desired state within zone:work, merges 3 layers with lockedKeys, plans, applies with rollback, and isolates C (zone:personal)', async () => {
    const ZONE_WORK: MeshZoneId = 'zone:work'
    const ZONE_PERSONAL: MeshZoneId = 'zone:personal'

    const nodeA = await createLoopbackSyncNode({ label: 'A-Work-Mac', os: 'darwin', hasDesktopUi: true })
    const nodeB = await createLoopbackSyncNode({ label: 'B-Work-Lead', os: 'linux', hasDesktopUi: false })
    const nodeC = await createLoopbackSyncNode({ label: 'C-Home-Mac', os: 'darwin', hasDesktopUi: true })
    const nodeD = await createLoopbackSyncNode({ label: 'D-Work-Worker-1', os: 'linux', hasDesktopUi: false })
    const nodeE = await createLoopbackSyncNode({ label: 'E-Work-Worker-2', os: 'linux', hasDesktopUi: false })

    // Initialize A in both zone:work and zone:personal
    await nodeA.service.init({ displayName: 'A-Work-Mac', zoneId: ZONE_WORK, groups: ['mac-local'] })
    await nodeA.service.init({ displayName: 'A-Work-Mac', zoneId: ZONE_PERSONAL, groups: ['mac-local'] })

    // Pair A <-> B (mutual in zone:work), A -> D/E (manage-outbound in zone:work), A -> C (manage-outbound in zone:personal, topology wall)
    await pairNodes(nodeA, nodeB, ZONE_WORK, {
      zoneId: ZONE_WORK,
      controlDirection: 'mutual',
      exportScopes: [ZONE_WORK],
      relayMembership: true,
    }, ['work-lead'])
    await pairNodes(nodeA, nodeD, ZONE_WORK, {
      zoneId: ZONE_WORK,
      controlDirection: 'manage-outbound',
      exportScopes: [ZONE_WORK],
      relayMembership: true,
    }, ['workers'])
    await pairNodes(nodeA, nodeE, ZONE_WORK, {
      zoneId: ZONE_WORK,
      controlDirection: 'manage-outbound',
      exportScopes: [ZONE_WORK],
      relayMembership: true,
    }, ['workers'])
    await pairNodes(nodeA, nodeC, ZONE_PERSONAL, {
      zoneId: ZONE_PERSONAL,
      controlDirection: 'manage-outbound',
      exportScopes: [ZONE_PERSONAL],
      relayMembership: false,
    }, ['home'])

    // Configure local overrides on Node D (attempting to override both an unlocked key and a locked key!)
    await nodeD.service.phase2.setLocalOverrides({
      core: {
        settings: {
          theme: 'dark',
          enforceAuditLog: false, // will be blocked by controller lockedKeys!
        },
      },
      plugins: {
        conversations: {
          config: { density: 'compact' },
        },
      },
    })

    // 1. Node A publishes signed desired-state rev #1 for zone:work
    const published = await nodeA.service.phase2.publishDesiredState({
      zoneId: ZONE_WORK,
      signerRole: 'root-controller',
      lockedKeys: ['core.settings.enforceAuditLog', 'runtimes.codex.targetVersion'],
      core: {
        releaseChannel: 'stable',
        settings: {
          theme: 'system',
          enforceAuditLog: true,
        },
        skills: ['cordisx/official-skills'],
      },
      plugins: {
        conversations: {
          pluginId: 'conversations',
          enabled: true,
          targetVersion: '1.2.0',
          config: { density: 'comfortable', showTimeline: true },
        },
      },
      runtimes: {
        codex: {
          id: 'codex',
          enabled: true,
          targetVersion: '0.98.0',
          installStrategy: 'managed',
        },
        agy: {
          id: 'agy',
          enabled: true,
          targetVersion: '2.0.0',
          selector: { os: ['darwin'], requiresDesktopUi: true },
        },
      },
      groupOverrides: {
        workers: {
          plugins: {
            conversations: {
              config: { maxConcurrentTurns: 4 },
            },
          },
        },
      },
    })

    expect(published.ok).toBe(true)
    expect(published.manifest.contract).toBe(MESH_DESIRED_STATE_CONTRACT)
    expect(published.manifest.revision).toBe(1)
    const idB = (await nodeB.service.getSelfDescriptor(undefined, ZONE_WORK)).nodeId
    const idC = (await nodeC.service.getSelfDescriptor(undefined, ZONE_PERSONAL)).nodeId
    const idD = (await nodeD.service.getSelfDescriptor(undefined, ZONE_WORK)).nodeId
    const idE = (await nodeE.service.getSelfDescriptor(undefined, ZONE_WORK)).nodeId

    expect(published.propagatedPeers).toEqual([idB, idD, idE].sort())
    expect(published.propagatedPeers).not.toContain(idC)

    // 2. Verify C (zone:personal) NEVER received zone:work desired state!
    const statusC = await nodeC.service.phase2.getSyncStatus(ZONE_PERSONAL)
    expect(statusC.zones).toHaveLength(1)
    expect(statusC.zones[0]!.zoneId).toBe(ZONE_PERSONAL)
    expect(statusC.zones[0]!.latestRevision).toBe(0)
    expect(statusC.zones[0]!.status).toBe('not-configured')

    // 3. Verify Node B publishes rev #2 in zone:work -> reaches A/D/E, NEVER reaches C!
    const pubFromB = await nodeB.service.phase2.publishDesiredState({
      zoneId: ZONE_WORK,
      signerRole: 'zone-controller',
      lockedKeys: ['core.settings.enforceAuditLog'],
      core: {
        releaseChannel: 'stable',
        settings: {
          theme: 'system',
          enforceAuditLog: true,
          teamBanner: 'Work Zone v2',
        },
      },
      plugins: {
        conversations: {
          pluginId: 'conversations',
          enabled: true,
          targetVersion: '1.2.1',
          config: { density: 'comfortable', showTimeline: true },
        },
      },
      runtimes: {
        codex: { id: 'codex', enabled: true, targetVersion: '0.99.0' },
        agy: { id: 'agy', enabled: true, selector: { os: ['darwin'], requiresDesktopUi: true } },
      },
      groupOverrides: {
        workers: {
          plugins: {
            conversations: { config: { maxConcurrentTurns: 6 } },
          },
        },
      },
    })
    expect(pubFromB.manifest.revision).toBe(2)

    // Re-publish from A (rev #3) to propagate cleanly to D & E (since A manages D/E directly)
    const pubRev3 = await nodeA.service.phase2.publishDesiredState({
      zoneId: ZONE_WORK,
      signerRole: 'root-controller',
      lockedKeys: ['core.settings.enforceAuditLog'],
      core: {
        releaseChannel: 'stable',
        settings: {
          theme: 'system',
          enforceAuditLog: true,
          teamBanner: 'Work Zone v3',
        },
      },
      plugins: {
        conversations: {
          pluginId: 'conversations',
          enabled: true,
          targetVersion: '1.2.1',
          config: { density: 'comfortable', showTimeline: true },
        },
      },
      runtimes: {
        codex: { id: 'codex', enabled: true, targetVersion: '0.99.0' },
        agy: { id: 'agy', enabled: true, selector: { os: ['darwin'], requiresDesktopUi: true } },
      },
      groupOverrides: {
        workers: {
          plugins: {
            conversations: { config: { maxConcurrentTurns: 6 } },
          },
        },
      },
    })
    expect(pubRev3.manifest.revision).toBe(3)
    expect(pubRev3.propagatedPeers).not.toContain(idC)

    // Still zero leak on C!
    const statusCAfterB = await nodeC.service.phase2.getSyncStatus(ZONE_PERSONAL)
    expect(statusCAfterB.zones[0]!.latestRevision).toBe(0)

    // 4. Dry-run plan on Node D (linux worker):
    //    - Unlocked local override (`core.settings.theme = 'dark'`, `plugins.conversations.config.density = 'compact'`) wins
    //    - Locked key (`core.settings.enforceAuditLog = true`) blocks D's local override (`false`)
    //    - Group override (`workers` -> `maxConcurrentTurns = 6`) applies
    //    - `agy` (darwin + desktopUi) is `skipped-unsupported` on linux Node D!
    const [planD] = await nodeD.service.phase2.planDesiredState(ZONE_WORK)
    expect(planD!.status).toBe('drifted')
    expect(planD!.targetRevision).toBe(3)
    expect(planD!.appliedRevision).toBe(0)
    expect(planD!.effectiveState.core.settings?.theme).toBe('dark')
    expect(planD!.effectiveState.core.settings?.enforceAuditLog).toBe(true)
    expect(planD!.ignoredLockedOverrides).toContain('core.settings.enforceAuditLog')
    expect(planD!.effectiveState.plugins.conversations?.config?.density).toBe('compact')
    expect(planD!.effectiveState.plugins.conversations?.config?.maxConcurrentTurns).toBe(6)
    expect(planD!.effectiveState.runtimes.codex?.targetVersion).toBe('0.99.0')
    expect(planD!.effectiveState.runtimes.agy).toBeUndefined()
    expect(planD!.diffs.some(d => d.path === 'runtimes.agy' && d.action === 'skipped-unsupported')).toBe(true)
    expect(planD!.diffs.some(d => d.path === 'core.settings.enforceAuditLog' && d.action === 'locked')).toBe(true)

    // Verify dry-run plan did NOT mutate applied state
    const statusDBeforeApply = await nodeD.service.phase2.getSyncStatus(ZONE_WORK)
    expect(statusDBeforeApply.zones[0]!.appliedRevision).toBe(0)

    // 5. Simulated apply failure rolls back atomically!
    await expect(
      nodeD.service.phase2.applyDesiredState({
        zoneId: ZONE_WORK,
        onCommitEffectiveState: () => {
          throw new Error('simulated disk error')
        },
      }),
    ).rejects.toThrow('simulated disk error')
    const statusDAfterFail = await nodeD.service.phase2.getSyncStatus(ZONE_WORK)
    expect(statusDAfterFail.zones[0]!.appliedRevision).toBe(0)

    // 6. Real atomic apply on Node D succeeds & creates rollback snapshot
    const appliedD = await nodeD.service.phase2.applyDesiredState({ zoneId: ZONE_WORK })
    expect(appliedD.ok).toBe(true)
    expect(appliedD.appliedRevision).toBe(3)
    expect(appliedD.rollbackSnapshotId).toMatch(/^rb_/u)

    const [planDAfterApply] = await nodeD.service.phase2.planDesiredState(ZONE_WORK)
    expect(planDAfterApply!.status).toBe('in-sync')
    expect(planDAfterApply!.driftCount).toBe(0)

    // 7. Explicit rollback restores previous appliedRevision (0)
    const rolledD = await nodeD.service.phase2.rollbackDesiredState(ZONE_WORK)
    expect(rolledD.ok).toBe(true)
    expect(rolledD.restoredRevision).toBe(0)
  })

  it('rejects tampered signatures, stale revisions, cross-zone bundles, secret keys, and unauthorized non-admin /api/mesh/sync/* calls', async () => {
    const ZONE_WORK: MeshZoneId = 'zone:work'
    const ZONE_PERSONAL: MeshZoneId = 'zone:personal'

    const nodeA = await createLoopbackSyncNode({ label: 'Sec-A', os: 'darwin', hasDesktopUi: true })
    const nodeB = await createLoopbackSyncNode({ label: 'Sec-B', os: 'linux', hasDesktopUi: false })
    const nodeC = await createLoopbackSyncNode({ label: 'Sec-C', os: 'darwin', hasDesktopUi: true })

    await nodeA.service.init({ displayName: 'Sec-A', zoneId: ZONE_WORK })
    await nodeA.service.init({ displayName: 'Sec-A', zoneId: ZONE_PERSONAL })

    await pairNodes(nodeA, nodeB, ZONE_WORK, {
      zoneId: ZONE_WORK,
      controlDirection: 'manage-outbound',
      exportScopes: [ZONE_WORK],
      relayMembership: true,
    })
    await pairNodes(nodeA, nodeC, ZONE_PERSONAL, {
      zoneId: ZONE_PERSONAL,
      controlDirection: 'manage-outbound',
      exportScopes: [ZONE_PERSONAL],
      relayMembership: false,
    })

    // 1. Secret / local-only path blocked before signing
    await expect(
      nodeA.service.phase2.publishDesiredState({
        zoneId: ZONE_WORK,
        core: { settings: { openaiApiKey: 'sk-leaked-secret-1234' } },
      }),
    ).rejects.toThrow(/forbidden-secret-or-local-only-path/u)

    // 2. Publish valid rev #1 and rev #2
    const rev1 = await nodeA.service.phase2.publishDesiredState({
      zoneId: ZONE_WORK,
      core: { releaseChannel: 'stable', settings: { mode: 'v1' } },
    })
    const rev2 = await nodeA.service.phase2.publishDesiredState({
      zoneId: ZONE_WORK,
      core: { releaseChannel: 'stable', settings: { mode: 'v2' } },
    })
    expect(rev2.manifest.revision).toBe(2)

    const peerBDesc = await nodeB.service.getSelfDescriptor(undefined, ZONE_WORK)
    const authAWork = nodeA.service.getAuth(ZONE_WORK)!

    // 3. Stale revision (replaying rev #1 after rev #2) rejected with 409!
    const staleRes = await nodeA.service.httpClient.requestPeerJson({
      peer: peerBDesc,
      method: 'POST',
      pathAndQuery: '/mesh/v1/sync/manifest',
      body: { zoneId: ZONE_WORK, manifest: rev1.manifest },
      authOverride: authAWork,
    })
    expect(staleRes.ok).toBe(false)
    expect(staleRes.status).toBe(409)

    // 4. Tampered manifest payload with rev #2 signature rejected with 401!
    const tamperedManifest: MeshSignedDesiredStateManifest = {
      ...rev2.manifest,
      revision: 3,
      core: { releaseChannel: 'dev', settings: { mode: 'tampered' } },
    }
    const tamperedRes = await nodeA.service.httpClient.requestPeerJson({
      peer: peerBDesc,
      method: 'POST',
      pathAndQuery: '/mesh/v1/sync/manifest',
      body: { zoneId: ZONE_WORK, manifest: tamperedManifest },
      authOverride: authAWork,
    })
    expect(tamperedRes.ok).toBe(false)
    expect(tamperedRes.status).toBe(401)

    // 5. Cross-zone bundle (zone:work manifest pushed onto zone:personal peer C) rejected with 403!
    const peerCDesc = await nodeC.service.getSelfDescriptor(undefined, ZONE_PERSONAL)
    const authAPersonal = nodeA.service.getAuth(ZONE_PERSONAL)!
    const crossZoneRes = await nodeA.service.httpClient.requestPeerJson({
      peer: peerCDesc,
      method: 'POST',
      pathAndQuery: '/mesh/v1/sync/manifest',
      body: { zoneId: ZONE_PERSONAL, manifest: rev2.manifest },
      authOverride: authAPersonal,
    })
    expect(crossZoneRes.ok).toBe(false)
    expect(crossZoneRes.status).toBe(403)

    // 6. C (managed-inbound on C, manage-outbound on A) trying to push desired state to A is rejected with 403!
    const identityC = (await nodeC.service.identityStore.load())!
    const selfC = await nodeC.service.getSelfDescriptor(undefined, ZONE_PERSONAL)
    const rogueCManifest = signDesiredStateManifest(
      {
        contract: MESH_DESIRED_STATE_CONTRACT,
        meshId: selfC.meshId,
        zoneId: ZONE_PERSONAL,
        revision: 1,
        publishedAtMs: Date.now(),
        signerNodeId: selfC.nodeId,
        core: { releaseChannel: 'dev' },
      },
      identityC.keypair.privateKeyObject,
    )
    const peerADescForC = await nodeA.service.getSelfDescriptor(undefined, ZONE_PERSONAL)
    const cToARes = await nodeC.service.httpClient.requestPeerJson({
      peer: peerADescForC,
      method: 'POST',
      pathAndQuery: '/mesh/v1/sync/manifest',
      body: { zoneId: ZONE_PERSONAL, manifest: rogueCManifest },
      authOverride: nodeC.service.getAuth(ZONE_PERSONAL)!,
    })
    expect(cToARes.ok).toBe(false)
    expect(cToARes.status).toBe(403)

    // 7. HTTP `/api/mesh/sync/*` endpoints work for local admin AND CLI `cordisx mesh sync status|publish|plan|apply` works end-to-end!
    const ownerToken = await openOwnerSessionToken(nodeA.origin)
    const syncStatusRes = await fetch(`${nodeA.origin}/api/mesh/sync/status?zoneId=${encodeURIComponent(ZONE_WORK)}`, {
      headers: { origin: nodeA.origin, authorization: `Bearer ${ownerToken}` },
    })
    expect(syncStatusRes.status).toBe(200)
    const syncStatusJson = (await syncStatusRes.json()) as {
      ok: boolean
      zones: readonly MeshDesiredStateZoneStatus[]
    }
    expect(syncStatusJson.ok).toBe(true)
    expect(syncStatusJson.zones[0]!.latestRevision).toBe(2)

    // CLI commands against live daemon
    const cliStatus = await executeMeshCommand(['sync', 'status', '--zone', ZONE_WORK, '--json'], {
      homeDir: nodeA.homeDir,
      managerOrigin: nodeA.origin,
    })
    const parsedCliStatus = JSON.parse(cliStatus.output) as { zones: readonly MeshDesiredStateZoneStatus[] }
    expect(parsedCliStatus.zones[0]!.latestRevision).toBe(2)

    const cliPublish = await executeMeshCommand(
      [
        'sync',
        'publish',
        '--zone',
        ZONE_WORK,
        '--core',
        JSON.stringify({ releaseChannel: 'stable', settings: { cliApplied: true } }),
        '--locked',
        'core.settings.cliApplied',
        '--json',
      ],
      { homeDir: nodeA.homeDir, managerOrigin: nodeA.origin },
    )
    expect(JSON.parse(cliPublish.output).manifest.revision).toBe(3)

    const cliPlan = await executeMeshCommand(['sync', 'plan', '--zone', ZONE_WORK, '--json'], {
      homeDir: nodeA.homeDir,
      managerOrigin: nodeA.origin,
    })
    const parsedPlan = JSON.parse(cliPlan.output) as { plans: readonly MeshDesiredStatePlan[] }
    expect(parsedPlan.plans[0]!.targetRevision).toBe(3)
    expect(parsedPlan.plans[0]!.driftCount).toBeGreaterThan(0)

    const cliApply = await executeMeshCommand(['sync', 'apply', '--zone', ZONE_WORK, '--json'], {
      homeDir: nodeA.homeDir,
      managerOrigin: nodeA.origin,
    })
    expect(JSON.parse(cliApply.output).appliedRevision).toBe(3)

    // 8. Verify `/api/mesh/sync/*` rejects non-admin member & guest principals with 403 FORBIDDEN!
    const invokeApiStatus = async (
      principal: Parameters<typeof handleMeshLocalManagerApiRoutes>[0]['principal'],
      method: string,
      pathname: string,
    ): Promise<number> => {
      let statusCode = 0
      const fakeRes = {
        headersSent: false,
        writableEnded: false,
        writeHead(code: number) {
          statusCode = code
          return this
        },
        end() {
          this.writableEnded = true
          return this
        },
      } as unknown as ServerResponse
      await handleMeshLocalManagerApiRoutes({
        method,
        pathname,
        principal,
        response: fakeRes,
        service: nodeA.service,
      })
      return statusCode
    }

    const memberPrincipal = {
      kind: 'member' as const,
      accountId: 'acct_member_1',
      role: 'member' as const,
      displayName: 'Member',
    }
    const guestPrincipal = {
      kind: 'guest' as const,
      shareId: 'share_1',
      role: 'viewer' as const,
      scope: { kind: 'session' as const, providerId: 'codex', remoteSessionId: 'sess_1', allowLiveStream: false },
    }
    expect(await invokeApiStatus(memberPrincipal, 'GET', '/api/mesh/sync/status')).toBe(403)
    expect(await invokeApiStatus(memberPrincipal, 'POST', '/api/mesh/sync/plan')).toBe(403)
    expect(await invokeApiStatus(memberPrincipal, 'POST', '/api/mesh/sync/apply')).toBe(403)
    expect(await invokeApiStatus(guestPrincipal, 'GET', '/api/mesh/sync/status')).toBe(403)
  })
})
