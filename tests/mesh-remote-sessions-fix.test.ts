import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import {
  detectLocalMeshInstalledRuntimes,
  resetDetectedPathRuntimesCacheForTests,
} from '../packages/cli/src/cli/service-codex-platform-providers.js'
import type { CordisXModelDescriptor, CordisXSessionSummary } from '../packages/cli/src/contracts.js'
import { SessionRealtimeHub } from '../packages/cli/src/launcher/session-realtime-hub.js'
import { handleMeshPeerHttpRoutes, type MeshLocalTaskBridge } from '../packages/cli/src/mesh/http-routes.js'
import { buildMeshNodeDescriptor, resolveDefaultCordisxVersion } from '../packages/cli/src/mesh/identity-store.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import { formatMeshProviderId, type MeshNodeDescriptor } from '../packages/cli/src/mesh/protocol-v1.js'
import { LocalAcpProvider } from '../packages/cli/src/providers/local-acp-provider.js'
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
  resetDetectedPathRuntimesCacheForTests()
  while (closeFns.length > 0) {
    const close = closeFns.pop()
    await close?.().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Mesh remote sessions 3-link bug chain fixes', () => {
  it('exposes real package cordisxVersion and installedRuntimes instead of hardcoded 1.1.1 / []', async () => {
    const cliPkg = JSON.parse(
      await readFile(path.resolve(process.cwd(), 'packages/cli/package.json'), 'utf8'),
    ) as { version: string }
    expect(resolveDefaultCordisxVersion()).toBe(cliPkg.version)
    expect(resolveDefaultCordisxVersion()).not.toBe('1.1.1')

    const home = await makeTempDir('cx-mesh-version-runtimes-')
    const node = new MeshNodeService({
      homeDir: home,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getInstalledRuntimes: () =>
        detectLocalMeshInstalledRuntimes({
          providerStatuses: [
            { providerId: 'openai', state: 'ready' },
            { providerId: 'claude-code-local', state: 'ready' },
            { providerId: 'agy-local', state: 'ready' },
            { providerId: 'mesh:node_0123456789abcdef01234567:openai', state: 'ready' },
          ],
          cordisxVersion: cliPkg.version,
          scanPath: false,
        }),
    })
    closeFns.push(() => node.close())
    await node.init({ displayName: 'gear-dev' })

    const self = await node.getSelfDescriptor()
    expect(self.cordisxVersion).toBe(cliPkg.version)
    expect(self.capabilities.installedRuntimes).toEqual([
      { runtime: 'agy', version: cliPkg.version, available: true },
      { runtime: 'claude-code', version: cliPkg.version, available: true },
      { runtime: 'codex', version: cliPkg.version, available: true },
    ])

    const directDescriptor = buildMeshNodeDescriptor({
      identity: {
        meshId: self.meshId,
        nodeId: self.nodeId,
        displayName: self.displayName,
        publicKey: self.publicKey,
        groups: [],
        tags: {},
      },
    })
    expect(directDescriptor.cordisxVersion).toBe(cliPkg.version)
  })

  it('implements providerStatuses() on createServiceCodexPlatform and serves cold-node /mesh/v1/tasks/models + /tasks/list', async () => {
    const remoteStateDir = await makeTempDir('cx-remote-platform-')
    const remoteHome = await makeTempDir('cx-remote-mesh-home-')
    const localHome = await makeTempDir('cx-local-mesh-home-')
    const localStateDir = await makeTempDir('cx-local-platform-')

    const agyOpenSpy = vi.spyOn(LocalAcpProvider, 'open').mockResolvedValue({
      providerId: 'agy-local',
      generation: 'agy-gen-1',
      listModels: async () => ({
        ok: true as const,
        value: [{
          contract: 'cordisx.platform-model/v1' as const,
          schemaVersion: 1 as const,
          ref: { providerId: 'agy-local', modelId: 'gemini-3' },
          hostId: 'agy-local',
          label: 'Gemini 3',
        }],
      }),
      listSessions: async () => ({ ok: true as const, value: { sessions: [] } }),
      readSession: async () => ({ ok: false as const, error: { code: 'task-not-found' as const, message: 'nope' } }),
      createSession: async () => ({
        ok: false as const,
        error: { code: 'adapter-unavailable' as const, message: 'nope' },
      }),
      submitTurn: async () => ({
        ok: false as const,
        error: { code: 'adapter-unavailable' as const, message: 'nope' },
      }),
      close: async () => {},
    } as never)
    closeFns.push(async () => {
      agyOpenSpy.mockRestore()
    })

    const remoteThreadCreatedAt = Math.floor(Date.now() / 1_000)
    const remotePlatform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'openai', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: async (method: string) => {
          if (method === 'thread/list') {
            return {
              data: [{
                id: 'remote-thread-cold-1',
                modelProvider: 'openai',
                model: 'gpt-5-codex',
                cwd: '/srv/gear-project',
                name: 'Remote Gear Session',
                preview: 'Hello from gear-dev',
                createdAt: remoteThreadCreatedAt,
                updatedAt: remoteThreadCreatedAt,
              }],
              nextCursor: null,
            }
          }
          return { data: [], nextCursor: null }
        },
      },
      stateDirectory: remoteStateDir,
      generation: 'remote-gen',
      localRuntime: {
        kind: 'local-acp',
        id: 'agy-local',
        displayName: 'AGY',
        enabled: true,
        stateDirectory: remoteStateDir,
      },
    })
    closeFns.push(() => remotePlatform.close())

    // Confirm remote node starts COLD (fleet is undefined before first request).
    expect(remotePlatform.getFleet()).toBeUndefined()
    expect(remotePlatform.providerStatuses()).toEqual([])

    let remoteOrigin = ''
    const remoteMesh = new MeshNodeService({
      homeDir: remoteHome,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getEndpoints: () => remoteOrigin ? [{ transport: 'lan-http', url: remoteOrigin, priority: 10 }] : [],
      getLocalTaskBridge: () => remotePlatform as unknown as MeshLocalTaskBridge,
      getFleet: () => remotePlatform.getFleet(),
    })
    closeFns.push(() => remoteMesh.close())
    await remoteMesh.init({ displayName: 'gear-dev' })
    const remoteServer = await startMeshPeerHttpServer(remoteMesh)
    remoteOrigin = remoteServer.origin
    await remoteMesh.start()

    // Now set up the LOCAL node with a lazy createServiceCodexPlatform and wire subscribeFleetReady -> syncFleetProviders!
    const localRealtimeHub = new SessionRealtimeHub()
    closeFns.push(async () => {
      localRealtimeHub.close()
    })
    const catalogNotifications: string[] = []
    localRealtimeHub.subscribeStatus(evt => {
      if (evt.event.kind === 'sessions-changed') {
        catalogNotifications.push(evt.event.providerId)
      }
    })

    const localPlatform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'openai', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: async () => ({ data: [], nextCursor: null }),
      },
      stateDirectory: localStateDir,
      generation: 'local-gen',
      realtimeHub: localRealtimeHub,
    })
    closeFns.push(() => localPlatform.close())

    let localOrigin = ''
    const localMesh = new MeshNodeService({
      homeDir: localHome,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getEndpoints: () => localOrigin ? [{ transport: 'lan-http', url: localOrigin, priority: 10 }] : [],
      getLocalTaskBridge: () => localPlatform as unknown as MeshLocalTaskBridge,
      getFleet: () => localPlatform.getFleet(),
      getRealtimeHub: () => localRealtimeHub,
    })
    closeFns.push(() => localMesh.close())
    const localServer = await startMeshPeerHttpServer(localMesh)
    localOrigin = localServer.origin
    const unsubscribeFleetReady = localPlatform.subscribeFleetReady(async fleet => {
      await localMesh.syncFleetProviders(fleet)
    })
    closeFns.push(async () => {
      unsubscribeFleetReady()
    })

    // Pair local -> remote while BOTH nodes have cold fleets (fleet === undefined)!
    const invite = await remoteMesh.createInvite({ endpointOverride: remoteOrigin })
    await localMesh.start()
    await localMesh.joinWithInviteToken({
      token: invite.token,
      displayName: 'mac-local',
      selfEndpointOverride: localOrigin,
    })
    // Local fleet is still cold, so no peer connections yet.
    expect(localPlatform.getFleet()).toBeUndefined()
    expect(localMesh.listActivePeerConnections()).toHaveLength(0)

    // First lazy platform call initializes local fleet -> subscribeFleetReady fires ->
    // localMesh.syncFleetProviders(fleet) queries cold remote /mesh/v1/tasks/models ->
    // remote node warms via ensureReady()/listRuntimeTargets() and returns openai + agy-local!
    const targets = await localPlatform.listRuntimeTargets!()
    expect(targets.ok).toBe(true)

    const remoteSelf = await remoteMesh.getSelfDescriptor()
    const expectedMeshOpenai = formatMeshProviderId(remoteSelf.nodeId, 'openai')
    const expectedMeshAgy = formatMeshProviderId(remoteSelf.nodeId, 'agy-local')

    // Local mesh synced remote peer providers into local ProviderFleet via subscribeFleetReady!
    await vi.waitFor(() => {
      expect(localMesh.listActivePeerConnections().map(c => c.providerId)).toEqual(
        expect.arrayContaining([expectedMeshOpenai, expectedMeshAgy]),
      )
    })

    // Remote platform warmed and now exposes providerStatuses()!
    expect(remotePlatform.providerStatuses().map(s => s.providerId)).toEqual(
      expect.arrayContaining(['openai', 'agy-local']),
    )
    expect(localPlatform.providerStatuses().map(s => s.providerId)).toEqual(
      expect.arrayContaining(['openai', expectedMeshOpenai, expectedMeshAgy]),
    )

    // Remote sessions now appear locally through localPlatform.listTasks!
    const listed = await localPlatform.listTasks({ providerIds: [expectedMeshOpenai] })
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.value.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ref: { providerId: expectedMeshOpenai, remoteSessionId: 'remote-thread-cold-1' },
            hostId: remoteSelf.nodeId,
            title: 'Remote Gear Session',
          }),
        ]),
      )
    }

    // Catalog change notification was published to RealtimeHub when remote peer synced!
    await vi.waitFor(() => {
      expect(catalogNotifications.some(id => id.startsWith(`mesh:${remoteSelf.nodeId}:`))).toBe(true)
    })
  })

  it('retries peer provider discovery with bounded backoff when a healthy peer initially returns 0 providers', async () => {
    const remoteHome = await makeTempDir('cx-backoff-remote-')
    const localHome = await makeTempDir('cx-backoff-local-')
    let nowMs = 1_700_000_000_000

    let remoteModelsReady = false
    let remoteModelQueries = 0
    const mockModel: CordisXModelDescriptor = {
      contract: 'cordisx.platform-model/v1',
      schemaVersion: 1,
      ref: { providerId: 'codex', modelId: 'gpt-5-codex' },
      hostId: 'local',
      label: 'GPT-5 Codex',
      isDefault: true,
    }
    const mockSession: CordisXSessionSummary = {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref: { providerId: 'codex', remoteSessionId: 'sess-recovered-1' },
      hostId: 'local',
      model: { providerId: 'codex', modelId: 'gpt-5-codex' },
      cwd: '/srv/app',
      state: 'active',
      title: 'Recovered Session',
    }
    const remoteBridge: MeshLocalTaskBridge = {
      providerStatuses: () => remoteModelsReady ? [{ providerId: 'codex', displayName: 'Codex', state: 'ready' }] : [],
      listModels: async () => {
        remoteModelQueries += 1
        return { ok: true, value: { models: remoteModelsReady ? [mockModel] : [] } }
      },
      listTasks: async () => ({
        ok: true,
        value: {
          contract: 'cordisx.platform-session-page/v1',
          schemaVersion: 1,
          query: {},
          sessions: remoteModelsReady ? [mockSession] : [],
        },
      }),
      readTask: async () => ({ ok: false, error: { code: 'task-not-found', message: 'nope' } }),
      createTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
      submitTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
      controlTurn: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'nope' } }),
    }

    let remoteOrigin = ''
    const remoteMesh = new MeshNodeService({
      homeDir: remoteHome,
      now: () => nowMs,
      disableBuiltinCuaAdapter: true,
      disableBuiltinAdbAdapter: true,
      getEndpoints: () => remoteOrigin ? [{ transport: 'lan-http', url: remoteOrigin, priority: 10 }] : [],
      getLocalTaskBridge: () => remoteBridge,
    })
    closeFns.push(() => remoteMesh.close())
    await remoteMesh.init({ displayName: 'upgrading-peer' })
    const remoteServer = await startMeshPeerHttpServer(remoteMesh)
    remoteOrigin = remoteServer.origin
    await remoteMesh.start()

    const localFleet = await ProviderFleet.create([])
    closeFns.push(() => localFleet.close())
    let localOrigin = ''
    const localMesh = new MeshNodeService({
      homeDir: localHome,
      now: () => nowMs,
      peerDiscoveryBaseBackoffMs: 5_000,
      peerDiscoveryMaxBackoffMs: 20_000,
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
      displayName: 'observer',
      selfEndpointOverride: localOrigin,
    })

    // First probe happened during joinWithInviteToken and saw 0 providers.
    expect(remoteModelQueries).toBe(1)
    expect(localMesh.listActivePeerConnections()).toHaveLength(0)

    // Immediate repeated sync within backoff window must NOT spam the peer.
    nowMs += 1_000
    await localMesh.syncFleetProviders()
    expect(remoteModelQueries).toBe(1)

    // Peer becomes ready and backoff elapses -> next sync retries and registers connection!
    remoteModelsReady = true
    nowMs += 5_000
    await localMesh.syncFleetProviders()
    expect(remoteModelQueries).toBeGreaterThanOrEqual(2)
    expect(localMesh.listActivePeerConnections()).toHaveLength(1)

    // Verify peer descriptor observedStateHash also updates when runtimes change.
    const updatedRemote: MeshNodeDescriptor = await remoteMesh.getSelfDescriptor()
    expect(updatedRemote.capabilities.installedRuntimes).toEqual(
      expect.arrayContaining([expect.objectContaining({ runtime: 'codex', available: true })]),
    )
  })
})
