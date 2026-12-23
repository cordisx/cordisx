import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { resolveMeshReadProviderId } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import type { CordisXModelDescriptor, CordisXSessionProjection } from '../packages/cli/src/contracts.js'
import { handleMeshPeerHttpRoutes, type MeshLocalTaskBridge } from '../packages/cli/src/mesh/http-routes.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import { MeshPeerFleetCoordinator } from '../packages/cli/src/mesh/node-service-fleet.js'
import { formatMeshProviderId, type MeshNodeDescriptor } from '../packages/cli/src/mesh/protocol-v1.js'
import { ProviderFleet } from '../packages/cli/src/providers/fleet.js'

const tempDirs: string[] = []
const closeFns: (() => Promise<void>)[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startMeshPeerHttpServer(service: MeshNodeService): Promise<{
  readonly origin: string
  close(): Promise<void>
}> {
  const server = createServer((request, response) => {
    void handleMeshPeerHttpRoutes({ request, response, service }).then(handled => {
      if (!handled && !response.writableEnded) {
        response.writeHead(404)
        response.end('not found')
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${address.port}`
  const close = async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  closeFns.push(close)
  return { origin, close }
}

afterEach(async () => {
  while (closeFns.length > 0) {
    const close = closeFns.pop()
    await close?.().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Mesh fleet sync resilience and alias read routing', () => {
  it('re-publishes mesh peer providers after fleet.reconfigure() wipes them', async () => {
    const remoteHome = await makeTempDir('cx-reconf-remote-')
    const localHome = await makeTempDir('cx-reconf-local-')
    const mockModel: CordisXModelDescriptor = {
      contract: 'cordisx.platform-model/v1',
      schemaVersion: 1,
      ref: { providerId: 'fm-aiden', modelId: 'gpt-5-codex' },
      hostId: 'remote',
      label: 'GPT-5 Codex',
      isDefault: true,
    }
    const remoteBridge: MeshLocalTaskBridge = {
      providerStatuses: () => [
        { providerId: 'fm-aiden', displayName: 'FM Aiden', state: 'ready' },
        { providerId: 'openai', displayName: 'OpenAI', state: 'ready' },
      ],
      listModels: async () => ({ ok: true, value: { models: [mockModel] } }),
      listTasks: async () => ({
        ok: true,
        value: { contract: 'cordisx.platform-session-page/v1', schemaVersion: 1, query: {}, sessions: [] },
      }),
      readTask: async () => ({ ok: false, error: { code: 'task-not-found', message: 'nope' } }),
      createTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
      submitTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
      controlTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
    }

    let remoteOrigin = ''
    const remoteMesh = new MeshNodeService({
      homeDir: remoteHome,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getEndpoints: () => remoteOrigin ? [{ transport: 'lan-http', url: remoteOrigin, priority: 10 }] : [],
      getLocalTaskBridge: () => remoteBridge,
    })
    closeFns.push(() => remoteMesh.close())
    await remoteMesh.init({ displayName: 'peer-alpha' })
    const remoteServer = await startMeshPeerHttpServer(remoteMesh)
    remoteOrigin = remoteServer.origin
    await remoteMesh.start()

    const localFleet = await ProviderFleet.create([])
    closeFns.push(() => localFleet.close())
    let localOrigin = ''
    const localMesh = new MeshNodeService({
      homeDir: localHome,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getEndpoints: () => localOrigin ? [{ transport: 'lan-http', url: localOrigin, priority: 10 }] : [],
      getFleet: () => localFleet,
    })
    closeFns.push(() => localMesh.close())
    const localServer = await startMeshPeerHttpServer(localMesh)
    localOrigin = localServer.origin
    const invite = await remoteMesh.createInvite({ endpointOverride: remoteOrigin })
    await localMesh.start()
    await localMesh.joinWithInviteToken({
      token: invite.token,
      displayName: 'mac-local',
      selfEndpointOverride: localOrigin,
    })

    const remoteSelf = await remoteMesh.getSelfDescriptor()
    const meshFmAiden = formatMeshProviderId(remoteSelf.nodeId, 'fm-aiden')
    const meshOpenai = formatMeshProviderId(remoteSelf.nodeId, 'openai')
    const readyIds = () => localFleet.providerStatuses().filter(s => s.state === 'ready').map(s => s.providerId)

    expect(readyIds()).toEqual(expect.arrayContaining([meshFmAiden, meshOpenai]))

    // Simulate service-codex-platform reconfigure wiping all mesh:* providers.
    const tx = await localFleet.reconfigure([])
    await tx.finalize()
    expect(readyIds()).toEqual([])

    // Peer observedStateHash did NOT change, yet syncFleetProviders must re-publish.
    await localMesh.syncFleetProviders(localFleet)
    expect(readyIds()).toEqual(expect.arrayContaining([meshFmAiden, meshOpenai]))
  })

  it('deduplicates duplicate remoteProviders and uses 10_000ms discovery timeout', async () => {
    const fleet = await ProviderFleet.create([])
    closeFns.push(() => fleet.close())
    const peerNodeId = 'node_0123456789abcdef01234567'
    const peer: MeshNodeDescriptor = {
      schemaVersion: 'mesh/v1',
      meshId: 'mesh_0123456789abcdef01234567',
      nodeId: peerNodeId,
      displayName: 'dup-peer',
      publicKey: 'ed25519:test',
      cordisxVersion: '1.3.2',
      groups: [],
      tags: {},
      capabilities: { os: 'linux', arch: 'arm64', hasDesktopUi: false, installedRuntimes: [] },
      endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:9999', priority: 10 }],
      activeSessionCount: 0,
      health: 'healthy',
      observedStateHash: 'hash-1',
    }
    const requestPeerJson = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        schemaVersion: 'mesh/v1',
        ok: true,
        nodeId: peerNodeId,
        providers: [
          { providerId: 'fm-aiden', displayName: 'FM Aiden' },
          { providerId: 'fm-aiden', displayName: 'FM Aiden Duplicate' },
          { providerId: 'openai', displayName: 'OpenAI' },
        ],
        models: [],
      },
    })
    const registry = {
      listPeers: vi.fn().mockResolvedValue([peer]),
      listPeerEntries: vi.fn().mockResolvedValue([{
        descriptor: peer,
        admittedAtMs: 0,
        lastHeartbeatAtMs: 0,
        missedHeartbeats: 0,
      }]),
      getPeerSync: vi.fn().mockReturnValue({ descriptor: peer }),
      getLinkPolicySync: vi.fn().mockReturnValue(undefined),
      isRevokedSync: vi.fn().mockReturnValue(false),
    }
    const auth = {
      signPrincipalAssertion: vi.fn().mockReturnValue({ issuer: 'local' }),
    }
    const coordinator = new MeshPeerFleetCoordinator({
      peerRegistry: registry as never,
      httpClient: { requestPeerJson } as never,
      getSelfNodeId: () => 'node_fedcba9876543210fedcba98',
      getDefaultAuth: () => auth as never,
      getZoneRuntimes: () => [{
        zoneId: 'zone:default',
        meshId: peer.meshId,
        isLegacyDefault: true,
        registry,
        auth,
        gossip: {},
      } as never],
      getFleet: () => fleet,
      getRealtimeHub: () => undefined,
      isClosed: () => false,
    })
    closeFns.push(() => coordinator.close())

    await coordinator.syncFleetProviders(fleet)
    expect(requestPeerJson).toHaveBeenCalledWith(expect.objectContaining({
      pathAndQuery: '/mesh/v1/tasks/models',
      timeoutMs: 10_000,
    }))
    const readyIds = fleet.providerStatuses().filter(s => s.state === 'ready').map(s => s.providerId)
    expect(readyIds).toEqual([
      formatMeshProviderId(peerNodeId, 'fm-aiden'),
      formatMeshProviderId(peerNodeId, 'openai'),
    ])
  })

  it('resolves mesh:<nodeId>:codex alias by matching runtime on the same peer', () => {
    const nodeA = 'node_0123456789abcdef01234567'
    const nodeB = 'node_aaaaaaaaaaaaaaaaaaaaaaaa'
    const statuses = [
      { providerId: 'openai', state: 'ready' },
      { providerId: formatMeshProviderId(nodeA, 'agy-local'), state: 'ready' },
      { providerId: formatMeshProviderId(nodeA, 'fm-aiden'), state: 'ready' },
      { providerId: formatMeshProviderId(nodeA, 'openai'), state: 'ready' },
      { providerId: formatMeshProviderId(nodeB, 'openai'), state: 'ready' },
    ]
    // Prefers codex-runtime provider on nodeA over agy-local.
    expect(resolveMeshReadProviderId(formatMeshProviderId(nodeA, 'codex'), statuses))
      .toBe(formatMeshProviderId(nodeA, 'fm-aiden'))
    // Exact ready provider passes through untouched.
    expect(resolveMeshReadProviderId(formatMeshProviderId(nodeA, 'openai'), statuses))
      .toBe(formatMeshProviderId(nodeA, 'openai'))
    // Non-mesh provider passes through untouched.
    expect(resolveMeshReadProviderId('openai', statuses)).toBe('openai')
    // Falls back to first ready provider on the same node when no runtime matches.
    expect(resolveMeshReadProviderId(formatMeshProviderId(nodeA, 'claude-code'), statuses))
      .toBe(formatMeshProviderId(nodeA, 'agy-local'))
    // Does not cross over to a different nodeId.
    const unknownNode = 'node_bbbbbbbbbbbbbbbbbbbbbbbb'
    expect(resolveMeshReadProviderId(formatMeshProviderId(unknownNode, 'codex'), statuses))
      .toBe(formatMeshProviderId(unknownNode, 'codex'))
  })

  it('routes readTask for mesh:<nodeId>:codex alias through active mesh:<nodeId>:fm-aiden provider', async () => {
    const remoteHome = await makeTempDir('cx-alias-remote-')
    const localHome = await makeTempDir('cx-alias-local-')
    const localStateDir = await makeTempDir('cx-alias-platform-')
    const readCalls: { providerId: string; remoteSessionId: string }[] = []

    const remoteBridge: MeshLocalTaskBridge = {
      providerStatuses: () => [
        { providerId: 'agy-local', displayName: 'AGY', state: 'ready' },
        { providerId: 'fm-aiden', displayName: 'FM Aiden', state: 'ready' },
      ],
      listModels: async () => ({ ok: true, value: { models: [] } }),
      listTasks: async () => ({
        ok: true,
        value: { contract: 'cordisx.platform-session-page/v1', schemaVersion: 1, query: {}, sessions: [] },
      }),
      readTask: async req => {
        readCalls.push(req.session)
        const projection: CordisXSessionProjection = {
          contract: 'cordisx.platform-session-projection/v1',
          schemaVersion: 1,
          ref: req.session,
          hostId: 'remote',
          model: { providerId: req.session.providerId, modelId: 'gpt-5-codex' },
          cwd: '/srv/app',
          state: 'active',
          title: 'Channel Bound Session',
          turns: [],
        }
        return { ok: true, value: projection }
      },
      createTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
      submitTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
      controlTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
    }

    let remoteOrigin = ''
    const remoteMesh = new MeshNodeService({
      homeDir: remoteHome,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getEndpoints: () => remoteOrigin ? [{ transport: 'lan-http', url: remoteOrigin, priority: 10 }] : [],
      getLocalTaskBridge: () => remoteBridge,
    })
    closeFns.push(() => remoteMesh.close())
    await remoteMesh.init({ displayName: 'peer-beta' })
    const remoteServer = await startMeshPeerHttpServer(remoteMesh)
    remoteOrigin = remoteServer.origin
    await remoteMesh.start()

    const localPlatform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'openai', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: async () => ({ data: [], nextCursor: null }),
      },
      stateDirectory: localStateDir,
      generation: 'local-gen',
    })
    closeFns.push(() => localPlatform.close())

    let localOrigin = ''
    const localMesh = new MeshNodeService({
      homeDir: localHome,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getEndpoints: () => localOrigin ? [{ transport: 'lan-http', url: localOrigin, priority: 10 }] : [],
      getFleet: () => localPlatform.getFleet(),
    })
    closeFns.push(() => localMesh.close())
    const localServer = await startMeshPeerHttpServer(localMesh)
    localOrigin = localServer.origin
    const unsub = localPlatform.subscribeFleetReady(async fleet => {
      await localMesh.syncFleetProviders(fleet)
    })
    closeFns.push(async () => unsub())

    const invite = await remoteMesh.createInvite({ endpointOverride: remoteOrigin })
    await localMesh.start()
    await localMesh.joinWithInviteToken({
      token: invite.token,
      displayName: 'mac-local',
      selfEndpointOverride: localOrigin,
    })

    await localPlatform.ensureReady()
    const remoteSelf = await remoteMesh.getSelfDescriptor()
    const meshFmAiden = formatMeshProviderId(remoteSelf.nodeId, 'fm-aiden')
    await vi.waitFor(() => {
      expect(
        localPlatform.getFleet()?.providerStatuses().some(s => s.providerId === meshFmAiden && s.state === 'ready'),
      )
        .toBe(true)
    })

    const meshCodexAlias = formatMeshProviderId(remoteSelf.nodeId, 'codex')
    const result = await localPlatform.readTask({
      session: {
        providerId: meshCodexAlias,
        remoteSessionId: 'bound-sess-42',
      },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.ref).toEqual({
        providerId: meshCodexAlias,
        remoteSessionId: 'bound-sess-42',
      })
      expect(result.value.model.providerId).toBe(meshCodexAlias)
      expect(result.value.title).toBe('Channel Bound Session')
    }
    expect(readCalls).toEqual([{ providerId: 'fm-aiden', remoteSessionId: 'bound-sess-42' }])
  })
})
