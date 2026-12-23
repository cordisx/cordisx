import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  CordisXNativeGroupSummary,
  CordisXNativeProjectSummary,
  CordisXSessionSummary,
} from '../packages/cli/src/contracts.js'
import { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/multi-runtime-catalog.js'
import type { MeshAuth } from '../packages/cli/src/mesh/auth.js'
import type { MeshPeerHttpClient } from '../packages/cli/src/mesh/http-client.js'
import type { MeshNodeDescriptor } from '../packages/cli/src/mesh/protocol-v1.js'
import type { ProviderConnection } from '../packages/cli/src/providers/contracts.js'
import { FleetTaskPagination } from '../packages/cli/src/providers/fleet-pagination.js'
import { MeshPeerProviderConnection } from '../packages/cli/src/providers/mesh-peer-provider.js'
import { MeshPeerReadCache } from '../packages/cli/src/providers/mesh-peer-read-cache.js'
import { ProviderAdapterRegistry } from '../packages/cli/src/renderer/provider-registry.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makePeerDescriptor(nodeId = 'node_0123456789abcdef01234567'): MeshNodeDescriptor {
  return {
    schemaVersion: 'mesh/v1',
    meshId: 'mesh_test',
    nodeId,
    displayName: 'remote-mac',
    publicKey: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    groups: [],
    tags: {},
    capabilities: {
      os: 'darwin',
      arch: 'arm64',
      hasDesktopUi: true,
      installedRuntimes: [],
      supportedTransports: ['lan-http'],
    },
    endpoints: [{ transport: 'lan-http', url: 'http://192.168.1.20:19646', priority: 10 }],
    activeSessionCount: 0,
    health: 'healthy',
    observedStateHash: 'hash',
    lastSeenHlc: '1:0000:node_remote',
  }
}

function makeFakeAuth(nodeId = 'node_aaaaaaaaaaaaaaaaaaaaaaaa'): MeshAuth {
  return {
    nodeId,
    signPrincipalAssertion: () => ({
      originNodeId: nodeId,
      principalKind: 'owner',
      accountId: 'owner',
      role: 'admin',
      displayName: 'Owner',
      issuedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      signature: 'sig',
    }),
    authorizeAction: () => ({ ok: true }),
  } as unknown as MeshAuth
}

function makeSessionSummary(overrides: Partial<CordisXSessionSummary> = {}): CordisXSessionSummary {
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: { providerId: 'openai', remoteSessionId: 'sess-1' },
    hostId: 'node_remote',
    runtime: 'codex',
    runtimeId: 'codex',
    model: { providerId: 'openai', modelId: 'gpt-5' },
    cwd: '/repo',
    state: 'active',
    title: 'Sample',
    updatedAt: '2026-12-23T10:00:00.000Z',
    ...overrides,
  }
}

describe('Mesh pinned metadata propagation', () => {
  it('MeshPeerProviderConnection.listSessions preserves pin/org fields and forwards nativeGroups/nativeProjects', async () => {
    const peer = makePeerDescriptor()
    const nativeGroups: CordisXNativeGroupSummary[] = [{ id: 'grp-1', name: 'Work', runtime: 'codex' }]
    const nativeProjects: CordisXNativeProjectSummary[] = [
      { id: 'proj-1', name: 'CordisXMono', rootPath: '/repo', pinned: true },
    ]
    const httpClient = {
      requestPeerJson: vi.fn(async () => ({
        ok: true as const,
        status: 200,
        data: {
          schemaVersion: 'mesh/v1' as const,
          ok: true as const,
          nodeId: peer.nodeId,
          sessions: [],
          fullSessions: [
            makeSessionSummary({
              ref: { providerId: 'openai', remoteSessionId: 'sess-pin' },
              pinned: true,
              pinnedOrder: 2,
              archived: true,
              projectId: 'proj-1',
              projectName: 'CordisXMono',
              groupId: 'grp-1',
              groupName: 'Work',
              groupOrder: 5,
            }),
          ],
          nativeGroups,
          nativeProjects,
        },
      })),
    } as unknown as MeshPeerHttpClient

    const conn = new MeshPeerProviderConnection({
      peer,
      remoteProviderId: 'openai',
      runtimeId: 'codex',
      getPeerDescriptor: () => peer,
      getAuth: () => makeFakeAuth(),
      httpClient,
      peerCache: new MeshPeerReadCache(),
    })

    const res = await conn.listSessions({ limit: 30 })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.sessions).toHaveLength(1)
    expect(res.value.sessions[0]).toMatchObject({
      pinned: true,
      pinnedOrder: 2,
      archived: true,
      projectId: 'proj-1',
      projectName: 'CordisXMono',
      groupId: 'grp-1',
      groupName: 'Work',
      groupOrder: 5,
    })
    expect(res.value.nativeGroups).toEqual(nativeGroups)
    expect(res.value.nativeProjects).toEqual(nativeProjects)
  })

  it('MeshPeerReadCache notifies onSessionsUpdated when a session pinned flag changes', async () => {
    let nowMs = 1_000
    const onSessionsUpdated = vi.fn()
    const cache = new MeshPeerReadCache({
      now: () => nowMs,
      sessionsFreshTtlMs: 100,
      sessionsStaleTtlMs: 10_000,
      onSessionsUpdated,
    })

    await cache.listPeerSessions('k', async () => ({
      ok: true,
      status: 200,
      data: {
        schemaVersion: 'mesh/v1',
        ok: true,
        nodeId: 'n1',
        sessions: [],
        fullSessions: [makeSessionSummary({ pinned: false })],
      },
    }))
    nowMs = 1_500
    await cache.listPeerSessions('k', async () => ({
      ok: true,
      status: 200,
      data: {
        schemaVersion: 'mesh/v1',
        ok: true,
        nodeId: 'n1',
        sessions: [],
        fullSessions: [makeSessionSummary({ pinned: true, pinnedOrder: 0 })],
      },
    }))
    await vi.waitFor(() => {
      expect(onSessionsUpdated).toHaveBeenCalledTimes(1)
    }, { timeout: 1000 })
  })

  it('FleetTaskPagination sorts pinned sessions ahead of newer unpinned ones and merges pinned nativeProjects', async () => {
    const registry = new ProviderAdapterRegistry<ProviderConnection>()
    const providerA = 'mesh:node_a:openai'
    const providerB = 'mesh:node_b:openai'
    const adapterA = {
      providerId: providerA,
      generation: 'g1',
      listSessions: vi.fn(async () => ({
        ok: true as const,
        value: {
          sessions: [
            makeSessionSummary({
              ref: { providerId: providerA, remoteSessionId: 'old-pinned' },
              updatedAt: '2026-01-01T00:00:00.000Z',
              pinned: true,
              pinnedOrder: 1,
            }),
          ],
          nativeProjects: [{ id: 'p-a', name: 'SharedRepo', pinned: false }],
        },
      })),
    } as unknown as ProviderConnection
    const adapterB = {
      providerId: providerB,
      generation: 'g1',
      listSessions: vi.fn(async () => ({
        ok: true as const,
        value: {
          sessions: [
            makeSessionSummary({
              ref: { providerId: providerB, remoteSessionId: 'new-unpinned' },
              updatedAt: '2026-12-23T23:00:00.000Z',
              pinned: false,
            }),
          ],
          nativeProjects: [{ id: 'p-b', name: 'sharedrepo', pinned: true }],
        },
      })),
    } as unknown as ProviderConnection
    registry.register({ providerId: providerA, generation: 'g1', value: adapterA })
    registry.register({ providerId: providerB, generation: 'g1', value: adapterB })

    const pagination = new FleetTaskPagination(
      () => Date.now(),
      () => registry,
      () => ({ ok: true, value: [providerA, providerB] }),
      async (providerId, op) => await op(providerId === providerA ? adapterA : adapterB),
    )

    const page = await pagination.listTasks({ limit: 1 })
    expect(page.ok).toBe(true)
    if (!page.ok) return
    expect(page.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['old-pinned'])
    expect(page.value.nativeProjects).toEqual([{ id: 'p-a', name: 'SharedRepo', pinned: true }])
  })

  it('LocalMultiRuntimeHistoryCatalog keeps remote pinned summaries above limit and merges pinned nativeProjects', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cx-mesh-pin-'))
    tempDirs.push(tmp)
    const catalog = new LocalMultiRuntimeHistoryCatalog({
      codexHome: path.join(tmp, 'codex'),
      homeDir: path.join(tmp, 'home'),
      cacheDirectory: path.join(tmp, 'cache'),
    })

    const extraLive: CordisXSessionSummary[] = [
      makeSessionSummary({
        ref: { providerId: 'mesh:node_a:openai', remoteSessionId: 'regular-1' },
        updatedAt: '2026-12-23T23:00:00.000Z',
        pinned: false,
      }),
      makeSessionSummary({
        ref: { providerId: 'mesh:node_a:openai', remoteSessionId: 'remote-pin-2' },
        updatedAt: '2026-01-01T00:00:00.000Z',
        pinned: true,
        pinnedOrder: 2,
      }),
      makeSessionSummary({
        ref: { providerId: 'mesh:node_a:openai', remoteSessionId: 'remote-pin-1' },
        updatedAt: '2025-12-01T00:00:00.000Z',
        pinned: true,
        pinnedOrder: 1,
      }),
    ]
    const page = await catalog.list({ limit: 1 }, extraLive, undefined, {
      nativeProjects: [{ id: 'proj-remote', name: 'RemotePinnedProj', rootPath: '/remote', pinned: true }],
    })
    expect(page.ok).toBe(true)
    if (!page.ok) return
    expect(page.value.sessions.map(s => s.ref.remoteSessionId)).toEqual([
      'remote-pin-1',
      'remote-pin-2',
      'regular-1',
    ])
    expect(page.value.nativeProjects?.some(p => p.name === 'RemotePinnedProj' && p.pinned === true)).toBe(true)
  })
})
