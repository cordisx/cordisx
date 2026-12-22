import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executeMeshCommand } from '../packages/cli/src/cli/mesh-command.js'
import { MeshAuth } from '../packages/cli/src/mesh/auth.js'
import { MeshHlcClock } from '../packages/cli/src/mesh/crypto.js'
import { MeshGossipEngine } from '../packages/cli/src/mesh/gossip-engine.js'
import { MeshPeerHttpClient } from '../packages/cli/src/mesh/http-client.js'
import { buildMeshNodeDescriptor, MeshIdentityStore } from '../packages/cli/src/mesh/identity-store.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import {
  effectivePeerDescriptor,
  effectivePeerEndpoints,
  MeshPeerRegistry,
} from '../packages/cli/src/mesh/peer-registry.js'
import {
  MESH_SCHEMA_VERSION,
  type MeshEndpoint,
  type MeshHeartbeatResponse,
  type MeshNodeDescriptor,
} from '../packages/cli/src/mesh/protocol-v1.js'
import { type ManagerWebServer, startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import type { ManagerWebOwner } from '../packages/cli/src/cli/manager-web-owner.js'

const tempDirs: string[] = []
const closers: { close(): Promise<void> }[] = []

async function createTempHome(prefix = 'cx-mesh-ep-override-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeOwner(homeDir: string): ManagerWebOwner {
  return {
    homeDir,
    appId: 'codex',
    profileId: 'default',
    generation: `gen-${Date.now()}-${Math.random()}`,
    isCurrent: async () => true,
    request: async () => ({ status: 'ok', plugins: [], entries: [] }),
    state: () => ({
      ready: true,
      appId: 'codex',
      profileId: 'default',
      locale: 'en',
      plugins: [],
      extensionPoints: [],
      routes: [],
      navigation: { routes: [] },
      settingsNavigationItems: [],
      localization: { locale: 'en', direction: 'ltr', version: 1 },
    }),
    execute: async () => ({ ok: true }),
    subscribe: () => () => {},
  } as unknown as ManagerWebOwner
}

async function createRealPeerDescriptor(input: {
  readonly meshId: string
  readonly displayName: string
  readonly endpoints: readonly MeshEndpoint[]
  readonly zoneId?: `zone:${string}`
}): Promise<{
  readonly homeDir: string
  readonly identity: Awaited<ReturnType<MeshIdentityStore['init']>>
  readonly descriptor: MeshNodeDescriptor
  readonly hlcClock: MeshHlcClock
}> {
  const homeDir = await createTempHome('cx-mesh-real-peer-')
  const store = new MeshIdentityStore(homeDir)
  const identity = await store.init({
    meshId: input.meshId,
    displayName: input.displayName,
    ...(input.zoneId ? { zoneId: input.zoneId } : {}),
  })
  const hlcClock = new MeshHlcClock(identity.nodeId)
  const descriptor = buildMeshNodeDescriptor({
    identity,
    ...(input.zoneId ? { zoneId: input.zoneId } : {}),
    endpoints: input.endpoints,
    activeSessionCount: 0,
    health: 'healthy',
    hlcClock,
  })
  return { homeDir, identity, descriptor, hlcClock }
}

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!.close().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Mesh per-peer endpointOverrides', () => {
  it('persists overrides in peers.json (0600), normalizes/deduplicates URLs, preserves them across gossip upsertPeer, and clears cleanly', async () => {
    const homeDir = await createTempHome()
    const selfStore = new MeshIdentityStore(homeDir)
    const self = await selfStore.init({ displayName: 'gcp-hub' })
    const peer = await createRealPeerDescriptor({
      meshId: self.meshId,
      displayName: 'yijie-mac',
      endpoints: [
        { transport: 'lan-http', url: 'http://192.168.31.42:19646', priority: 0 },
        { transport: 'lan-http', url: 'http://127.0.0.1:41234', priority: 1 },
      ],
    })

    const registry = new MeshPeerRegistry(homeDir)
    await registry.open(self.meshId)
    expect((await registry.upsertPeer(peer.descriptor, { resetHeartbeat: true })).accepted).toBe(true)

    // Backward-compatible: omitted overrides return advertised descriptor.endpoints verbatim.
    const before = (await registry.getPeer(peer.descriptor.nodeId))!
    expect(before.endpointOverrides).toBeUndefined()
    expect(effectivePeerEndpoints(before)).toEqual(peer.descriptor.endpoints)

    // Reject unknown peer and invalid endpoint URL.
    await expect(
      registry.setEndpointOverrides('node_000000000000000000000000', [
        { transport: 'lan-http', url: 'http://127.0.0.1:19655', priority: 0 },
      ]),
    ).rejects.toThrow(/Unknown peer/)
    await expect(
      registry.setEndpointOverrides(peer.descriptor.nodeId, [
        { transport: 'lan-http', url: 'ftp://127.0.0.1:19655', priority: 0 },
      ]),
    ).rejects.toThrow(/Invalid MeshEndpoint/)

    // Set overrides with trailing slashes and duplicate URL.
    const updated = await registry.setEndpointOverrides(peer.descriptor.nodeId, [
      { transport: 'lan-http', url: 'http://127.0.0.1:19655/', priority: 99 },
      { transport: 'lan-http', url: 'http://127.0.0.1:19655', priority: 50 },
      { transport: 'https', url: 'https://tunnel.example.com/', priority: 20 },
    ])
    expect(updated.endpointOverrides).toEqual([
      { transport: 'lan-http', url: 'http://127.0.0.1:19655', priority: 0 },
      { transport: 'https', url: 'https://tunnel.example.com', priority: 1 },
    ])

    // Verify 0600 persistence on reload.
    const mode = (await stat(registry.filePath)).mode & 0o777
    expect(mode).toBe(0o600)
    const rawDoc = JSON.parse(await readFile(registry.filePath, 'utf8')) as {
      peers: Record<string, { endpointOverrides?: MeshEndpoint[]; descriptor: MeshNodeDescriptor }>
    }
    expect(rawDoc.peers[peer.descriptor.nodeId]?.endpointOverrides).toEqual(updated.endpointOverrides)

    const reloaded = new MeshPeerRegistry(homeDir)
    await reloaded.open(self.meshId)
    const loadedEntry = (await reloaded.getPeer(peer.descriptor.nodeId))!
    expect(loadedEntry.endpointOverrides).toEqual(updated.endpointOverrides)

    // Effective endpoints place overrides strictly ahead of priority-0 advertised LAN endpoints.
    const eff = effectivePeerEndpoints(loadedEntry)
    expect(eff.map(e => e.url)).toEqual([
      'http://127.0.0.1:19655',
      'https://tunnel.example.com',
      'http://192.168.31.42:19646',
      'http://127.0.0.1:41234',
    ])
    expect(eff[0]!.priority).toBeLessThan(eff[2]!.priority)
    expect(eff[1]!.priority).toBeLessThan(eff[2]!.priority)

    // Simulate incoming direct gossip heartbeat advertising fresh LAN endpoints with newer HLC.
    const refreshedHeartbeatDesc: MeshNodeDescriptor = {
      ...peer.descriptor,
      endpoints: [
        { transport: 'lan-http', url: 'http://192.168.31.99:19646', priority: 0 },
        { transport: 'lan-http', url: 'http://127.0.0.1:19655', priority: 10 },
      ],
      lastSeenHlc: peer.hlcClock.now(),
    }
    const upsertedAfterHb = await reloaded.upsertPeer(refreshedHeartbeatDesc, { resetHeartbeat: true })
    expect(upsertedAfterHb.accepted).toBe(true)
    expect(upsertedAfterHb.entry?.endpointOverrides).toEqual(updated.endpointOverrides)
    // Advertised descriptor is updated verbatim without leaking overrides into listPeers().
    expect(upsertedAfterHb.entry?.descriptor.endpoints.map(e => e.url)).toEqual([
      'http://192.168.31.99:19646',
      'http://127.0.0.1:19655',
    ])
    const listedForGossip = await reloaded.listPeers()
    expect(listedForGossip[0]?.endpoints.map(e => e.url)).toEqual([
      'http://192.168.31.99:19646',
      'http://127.0.0.1:19655',
    ])
    // Effective endpoints still deduplicate and put overrides strictly first!
    expect(effectivePeerEndpoints(upsertedAfterHb.entry!).map(e => e.url)).toEqual([
      'http://127.0.0.1:19655',
      'https://tunnel.example.com',
      'http://192.168.31.99:19646',
    ])
    expect(effectivePeerDescriptor(upsertedAfterHb.entry!).endpoints[0]?.url).toBe('http://127.0.0.1:19655')

    // Clearing overrides removes them from peers.json and reverts cleanly to advertised endpoints.
    const cleared = await reloaded.setEndpointOverrides(peer.descriptor.nodeId, undefined)
    expect(cleared.endpointOverrides).toBeUndefined()
    expect(effectivePeerEndpoints(cleared)).toEqual(refreshedHeartbeatDesc.endpoints)
    const rawAfterClear = JSON.parse(await readFile(registry.filePath, 'utf8')) as {
      peers: Record<string, { endpointOverrides?: MeshEndpoint[] }>
    }
    expect('endpointOverrides' in rawAfterClear.peers[peer.descriptor.nodeId]!).toBe(false)
  })

  it('gossip engine dials pinned reverse-tunnel override endpoint first and keeps it across responder updates', async () => {
    const homeDir = await createTempHome()
    const selfStore = new MeshIdentityStore(homeDir)
    const selfIdentity = await selfStore.init({ displayName: 'gcp-hub' })
    const peer = await createRealPeerDescriptor({
      meshId: selfIdentity.meshId,
      displayName: 'yijie-mac',
      endpoints: [
        { transport: 'lan-http', url: 'http://192.168.31.42:19646', priority: 0 },
        { transport: 'lan-http', url: 'http://127.0.0.1:41234', priority: 1 },
      ],
    })

    const registry = new MeshPeerRegistry(homeDir)
    await registry.open(selfIdentity.meshId)
    await registry.upsertPeer(peer.descriptor, { resetHeartbeat: true })
    await registry.setEndpointOverrides(peer.descriptor.nodeId, [
      { transport: 'lan-http', url: 'http://127.0.0.1:19655', priority: 0 },
    ])

    const auth = new MeshAuth({
      meshId: selfIdentity.meshId,
      nodeId: selfIdentity.nodeId,
      publicKey: selfIdentity.publicKey,
      privateKey: selfIdentity.keypair.privateKeyObject,
      resolvePeerPublicKey: id => registry.getPeerSync(id)?.descriptor.publicKey,
      isNodeRevoked: id => registry.isRevokedSync(id),
    })

    const dialedUrls: string[] = []
    const httpClient = new MeshPeerHttpClient(() => auth, {
      fetch: async url => {
        dialedUrls.push(url)
        if (url.startsWith('http://127.0.0.1:19655/')) {
          const responder: MeshNodeDescriptor = {
            ...peer.descriptor,
            endpoints: [{ transport: 'lan-http', url: 'http://192.168.31.88:19646', priority: 0 }],
            lastSeenHlc: peer.hlcClock.now(),
          }
          const payload: MeshHeartbeatResponse = {
            schemaVersion: MESH_SCHEMA_VERSION,
            ok: true,
            responder,
            versionVector: {},
            stateMerkleRoot: responder.observedStateHash,
            knownPeers: [responder],
            revocations: [],
          }
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        throw new Error(`Unexpected dial to unreachable endpoint ${url}`)
      },
    })

    const selfDesc = buildMeshNodeDescriptor({
      identity: selfIdentity,
      endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:19646', priority: 10 }],
      activeSessionCount: 0,
      health: 'healthy',
    })
    const engine = new MeshGossipEngine({
      getSelfDescriptor: async () => selfDesc,
      auth: () => auth,
      registry,
      httpClient,
      heartbeatIntervalMs: 60_000,
    })

    await engine.tick()
    expect(dialedUrls).toEqual(['http://127.0.0.1:19655/mesh/v1/gossip/heartbeat'])

    const afterEntry = (await registry.getPeer(peer.descriptor.nodeId))!
    expect(afterEntry.endpointOverrides).toEqual([
      { transport: 'lan-http', url: 'http://127.0.0.1:19655', priority: 0 },
    ])
    expect(afterEntry.descriptor.endpoints[0]?.url).toBe('http://192.168.31.88:19646')

    // Second tick still dials the pinned reverse-tunnel URL first.
    await engine.tick()
    expect(dialedUrls).toEqual([
      'http://127.0.0.1:19655/mesh/v1/gossip/heartbeat',
      'http://127.0.0.1:19655/mesh/v1/gossip/heartbeat',
    ])

    httpClient.close()
  })

  it('supports CLI `mesh endpoint set|clear`, shows overrides in `peers`/`status`, and works via live daemon HTTP API', async () => {
    const homeDir = await createTempHome('cx-mesh-cli-ep-')
    const selfService = new MeshNodeService({
      homeDir,
      autoInitIfPresent: false,
      heartbeatIntervalMs: 60_000,
      getEndpoints: () => [{ transport: 'lan-http', url: 'http://127.0.0.1:19646', priority: 10 }],
    })
    const selfId = await selfService.init({ displayName: 'gcp-hub' })
    const peer = await createRealPeerDescriptor({
      meshId: selfId.meshId,
      displayName: 'yijie-mac',
      endpoints: [{ transport: 'lan-http', url: 'http://192.168.31.42:19646', priority: 0 }],
    })
    await selfService.peerRegistry.upsertPeer(peer.descriptor, { resetHeartbeat: true })
    await selfService.close()

    // 1. Offline CLI path (direct peers.json mutation).
    const setRes = await executeMeshCommand(
      ['endpoint', 'set', peer.descriptor.nodeId, 'http://127.0.0.1:19655/', 'https://mac.example.com', '--json'],
      { homeDir },
    )
    const setJson = JSON.parse(setRes.output) as {
      ok: boolean
      nodeId: string
      endpointOverrides: MeshEndpoint[]
    }
    expect(setJson.ok).toBe(true)
    expect(setJson.endpointOverrides).toEqual([
      { transport: 'lan-http', url: 'http://127.0.0.1:19655', priority: 0 },
      { transport: 'https', url: 'https://mac.example.com', priority: 1 },
    ])

    const peersOut = await executeMeshCommand(['peers'], { homeDir })
    expect(peersOut.output).toContain('endpoint=http://127.0.0.1:19655 [override]')

    const statusOut = await executeMeshCommand(['status'], { homeDir })
    expect(statusOut.output).toContain('Endpoint overrides: 1 peer(s)')

    const peersJson = JSON.parse((await executeMeshCommand(['peers', '--json'], { homeDir })).output) as {
      peers: MeshNodeDescriptor[]
      peerEndpointOverrides: Record<string, MeshEndpoint[]>
    }
    expect(peersJson.peers[0]?.endpoints[0]?.url).toBe('http://127.0.0.1:19655')
    expect(peersJson.peerEndpointOverrides[peer.descriptor.nodeId]?.[0]?.url).toBe('http://127.0.0.1:19655')

    // Validation error on invalid URL.
    await expect(
      executeMeshCommand(['endpoint', 'set', peer.descriptor.nodeId, 'not-a-url'], { homeDir }),
    ).rejects.toThrow(/Invalid endpoint URL/)

    // Clear via offline CLI reverts cleanly.
    const clearRes = await executeMeshCommand(['endpoint', 'clear', peer.descriptor.nodeId, '--json'], { homeDir })
    expect(JSON.parse(clearRes.output)).toEqual({
      ok: true,
      nodeId: peer.descriptor.nodeId,
      endpointOverrides: null,
    })
    const peersAfterClear = await executeMeshCommand(['peers'], { homeDir })
    expect(peersAfterClear.output).toContain('endpoint=http://192.168.31.42:19646')
    expect(peersAfterClear.output).not.toContain('[override]')

    // 2. Live daemon path via `POST /api/mesh/endpoint`.
    const liveService = new MeshNodeService({
      homeDir,
      autoInitIfPresent: true,
      heartbeatIntervalMs: 60_000,
      getEndpoints: () => [{ transport: 'lan-http', url: 'http://127.0.0.1:19646', priority: 10 }],
    })
    await liveService.start()
    const web: ManagerWebServer = await startManagerWeb(makeOwner(homeDir), { homeDir, meshService: liveService })
    closers.push({
      close: async () => {
        await web.close()
        await liveService.close()
      },
    })

    const daemonSet = await executeMeshCommand(
      ['endpoint', 'set', peer.descriptor.nodeId, 'http://127.0.0.1:19655'],
      { homeDir, managerOrigin: web.localOrigin },
    )
    expect(daemonSet.output).toContain('http://127.0.0.1:19655')
    expect(liveService.peerRegistry.getEndpointOverridesSync(peer.descriptor.nodeId)?.[0]?.url).toBe(
      'http://127.0.0.1:19655',
    )

    const daemonClear = await executeMeshCommand(
      ['endpoint', 'clear', peer.descriptor.nodeId],
      { homeDir, managerOrigin: web.localOrigin },
    )
    expect(daemonClear.output).toContain('Cleared endpoint overrides')
    expect(liveService.peerRegistry.getEndpointOverridesSync(peer.descriptor.nodeId)).toBeUndefined()
  })
})
