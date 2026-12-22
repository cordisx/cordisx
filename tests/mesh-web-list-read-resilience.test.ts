import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceCodexPlatform } from '../packages/cli/src/cli/service-codex-platform.js'
import { listTasksViaLocalHistory } from '../packages/cli/src/cli/service-local-history-router.js'
import {
  resolveMeshListProviderIds,
  wrapMeshAliasExactAdapter,
} from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import type {
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTasksListInput,
} from '../packages/cli/src/contracts.js'
import type { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'
import { handleMeshPeerHttpRoutes, type MeshLocalTaskBridge } from '../packages/cli/src/mesh/http-routes.js'
import type { MeshAuth } from '../packages/cli/src/mesh/auth.js'
import { MeshPeerHttpClient } from '../packages/cli/src/mesh/http-client.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import { formatMeshProviderId, type MeshNodeDescriptor } from '../packages/cli/src/mesh/protocol-v1.js'
import type { ProviderConnection } from '../packages/cli/src/providers/contracts.js'
import { FleetTaskPagination } from '../packages/cli/src/providers/fleet-pagination.js'
import { MeshPeerProviderConnection } from '../packages/cli/src/providers/mesh-peer-provider.js'
import { ProviderAdapterRegistry } from '../packages/cli/src/renderer/provider-registry.js'
import type { CordisXExactProviderAdapter } from '../packages/cli/src/renderer/platform/platform-service.js'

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

function makeSummary(providerId: string, remoteSessionId: string, updatedAt: string): CordisXSessionSummary {
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: { providerId, remoteSessionId },
    hostId: 'remote',
    model: { providerId, modelId: 'gpt-5-codex' },
    cwd: '/srv/app',
    state: 'active',
    title: `Session ${remoteSessionId}`,
    updatedAt,
  }
}

function makePeerDescriptor(nodeId: string, displayName: string): MeshNodeDescriptor {
  return {
    schemaVersion: 'mesh/v1',
    nodeId,
    displayName,
    publicKey: 'pk-test',
    endpoints: [{ transport: 'lan-http', url: 'http://127.0.0.1:9999', priority: 10 }],
    capabilities: [],
    health: 'online',
    lastSeenAt: new Date().toISOString(),
  } as unknown as MeshNodeDescriptor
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

describe('Mesh Web list/read resilience', () => {
  it('resolves mesh:<nodeId>:codex alias inside withExactProviderGeneration for readTask', async () => {
    const remoteHome = await makeTempDir('cx-exact-remote-')
    const localHome = await makeTempDir('cx-exact-local-')
    const localStateDir = await makeTempDir('cx-exact-platform-')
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
          title: 'Web Manager Mesh Session',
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
    await remoteMesh.init({ displayName: 'peer-gamma' })
    const remoteServer = await startMeshPeerHttpServer(remoteMesh)
    remoteOrigin = remoteServer.origin
    await remoteMesh.start()

    const stubLocalHistory = {
      ensureFresh: async () => {},
      knownProviderIdsSync: () => [],
      findSummary: () => undefined,
      shouldPreferRawRead: () => false,
      enrichSummary: (s: CordisXSessionSummary) => s,
      list: async () => ({
        ok: true as const,
        value: {
          contract: 'cordisx.platform-session-page/v1' as const,
          schemaVersion: 1 as const,
          query: {},
          sessions: [],
        },
      }),
      read: async () => undefined,
      close: () => {},
    } as unknown as LocalMultiRuntimeHistoryCatalog

    const localPlatform = createServiceCodexPlatform({
      backend: {
        models: async () => ({
          providers: [{ providerId: 'openai', models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] }],
        }),
        nativeRequest: async () => ({ data: [], nextCursor: null }),
      },
      stateDirectory: localStateDir,
      generation: 'local-gen',
      localHistory: stubLocalHistory,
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
    const meshCodexAlias = formatMeshProviderId(remoteSelf.nodeId, 'codex')
    await vi.waitFor(() => {
      expect(
        localPlatform.getFleet()?.providerStatuses().some(s => s.providerId === meshFmAiden && s.state === 'ready'),
      ).toBe(true)
    })

    const result = await localPlatform.withExactProviderGeneration(
      meshCodexAlias,
      async adapter =>
        await adapter.readTask({
          session: { providerId: meshCodexAlias, remoteSessionId: '01a22181-1a50-76c1-af23-c33414c4fb1a' },
        }),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.ref).toEqual({
        providerId: meshCodexAlias,
        remoteSessionId: '01a22181-1a50-76c1-af23-c33414c4fb1a',
      })
      expect(result.value.model.providerId).toBe(meshCodexAlias)
      expect(result.value.title).toBe('Web Manager Mesh Session')
    }
    expect(readCalls).toEqual([{ providerId: 'fm-aiden', remoteSessionId: '01a22181-1a50-76c1-af23-c33414c4fb1a' }])
  })

  it('wrapMeshAliasExactAdapter rewrites session.providerId on requests and responses for read/control/submit/controlTurn', async () => {
    const alias = 'mesh:node_111111111111111111111111:codex'
    const resolved = 'mesh:node_111111111111111111111111:fm-aiden'
    const seen: string[] = []
    const base: CordisXExactProviderAdapter = {
      listModels: async () => ({
        ok: true,
        value: { contract: 'cordisx.platform-model-page/v1', schemaVersion: 1, providerIds: [], models: [] },
      }),
      readTask: async req => {
        seen.push(`read:${req.session.providerId}`)
        return {
          ok: true,
          value: {
            contract: 'cordisx.platform-session-projection/v1',
            schemaVersion: 1,
            ref: { providerId: req.session.providerId, remoteSessionId: req.session.remoteSessionId },
            hostId: 'remote',
            model: { providerId: req.session.providerId, modelId: 'gpt-5-codex' },
            cwd: '/srv/app',
            state: 'active',
            turns: [],
          },
        }
      },
      createTask: async () => ({ ok: false, error: { code: 'adapter-unavailable', message: 'stub' } }),
      controlTask: async req => {
        seen.push(`control:${req.session.providerId}`)
        if (req.action === 'delete') {
          return {
            ok: true,
            value: {
              action: 'delete',
              session: { providerId: req.session.providerId, remoteSessionId: req.session.remoteSessionId },
              deleted: true,
            },
          }
        }
        return {
          ok: true,
          value: {
            action: req.action,
            session: makeSummary(req.session.providerId, req.session.remoteSessionId, '2026-12-20T09:00:00Z'),
          },
        }
      },
      submitTurn: async req => {
        seen.push(`submit:${req.session.providerId}`)
        return {
          ok: true,
          value: {
            session: { providerId: req.session.providerId, remoteSessionId: req.session.remoteSessionId },
            turnId: 'turn-1',
          },
        }
      },
      controlTurn: async req => {
        seen.push(`controlTurn:${req.session.providerId}`)
        return {
          ok: true,
          value: {
            action: req.action,
            session: { providerId: req.session.providerId, remoteSessionId: req.session.remoteSessionId },
            turnId: 'turn-1',
          },
        }
      },
    }
    const wrapped = wrapMeshAliasExactAdapter(base, alias, resolved)
    const session = { providerId: alias, remoteSessionId: 's1' }
    const readRes = await wrapped.readTask({ session })
    expect(readRes.ok && readRes.value.ref.providerId).toBe(alias)
    expect(readRes.ok && readRes.value.model.providerId).toBe(alias)

    const ctrlRes = await wrapped.controlTask({ session, action: 'continue' })
    expect(ctrlRes.ok && ctrlRes.value.action === 'continue' && ctrlRes.value.session.ref.providerId).toBe(alias)
    expect(ctrlRes.ok && ctrlRes.value.action === 'continue' && ctrlRes.value.session.model.providerId).toBe(alias)

    const delRes = await wrapped.controlTask({ session, action: 'delete' })
    expect(delRes.ok && delRes.value.session.providerId).toBe(alias)

    const submitRes = await wrapped.submitTurn({ session, message: 'hi' })
    expect(submitRes.ok && submitRes.value.session.providerId).toBe(alias)

    const ctrlTurnRes = await wrapped.controlTurn({ session, action: 'interrupt' })
    expect(ctrlTurnRes.ok && ctrlTurnRes.value.session.providerId).toBe(alias)

    const otherRes = await wrapped.readTask({ session: { providerId: 'other', remoteSessionId: 's2' } })
    expect(otherRes.ok && otherRes.value.ref.providerId).toBe('other')

    const directResolvedRes = await wrapped.readTask({ session: { providerId: resolved, remoteSessionId: 's3' } })
    expect(directResolvedRes.ok && directResolvedRes.value.ref.providerId).toBe(resolved)

    expect(seen).toEqual([
      `read:${resolved}`,
      `control:${resolved}`,
      `control:${resolved}`,
      `submit:${resolved}`,
      `controlTurn:${resolved}`,
      'read:other',
      `read:${resolved}`,
    ])
  })

  it('resolveMeshListProviderIds resolves and deduplicates mesh alias providerIds', () => {
    const statuses = [
      { providerId: 'openai', state: 'ready' },
      { providerId: 'mesh:node_111111111111111111111111:fm-aiden', state: 'ready' },
      { providerId: 'mesh:node_111111111111111111111111:agy-local', state: 'ready' },
    ]
    const resolved = resolveMeshListProviderIds(
      [
        'mesh:node_111111111111111111111111:codex',
        'mesh:node_111111111111111111111111:fm-aiden',
        'openai',
      ],
      statuses,
    )
    expect(resolved.providerIds).toEqual(['mesh:node_111111111111111111111111:fm-aiden', 'openai'])
    expect(resolved.aliases.get('mesh:node_111111111111111111111111:fm-aiden')).toBe(
      'mesh:node_111111111111111111111111:codex',
    )
  })

  it('FleetTaskPagination tolerates individual mesh provider failures and fails only when all fail', async () => {
    const pA = 'mesh:node_aaaaaaaaaaaaaaaaaaaaaaaa:openai'
    const pB = 'mesh:node_bbbbbbbbbbbbbbbbbbbbbbbb:openai'
    const registry = new ProviderAdapterRegistry<ProviderConnection>()
    registry.register({ providerId: pA, generation: 'gen-a', adapter: {} as ProviderConnection })
    registry.register({ providerId: pB, generation: 'gen-b', adapter: {} as ProviderConnection })

    const makePagination = (outcomes: Record<string, () => Promise<any>>) =>
      new FleetTaskPagination(
        () => 1_000,
        () => registry,
        requested => ({ ok: true, value: requested ?? [pA, pB] }),
        async (providerId, op) =>
          await op({
            listSessions: async () => await outcomes[providerId]!(),
          } as ProviderConnection),
      )

    // Partial failure: pA times out while pB succeeds.
    const partial = makePagination({
      [pA]: async () => ({
        ok: false,
        error: { code: 'adapter-unavailable', message: 'peer A timed out', retryable: true },
      }),
      [pB]: async () => ({
        ok: true,
        value: { sessions: [makeSummary(pB, 'sess-b1', '2026-12-20T10:00:00Z')] },
      }),
    })
    const partialRes = await partial.listTasks({ providerIds: [pA, pB] })
    expect(partialRes.ok).toBe(true)
    if (partialRes.ok) {
      expect(partialRes.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['sess-b1'])
    }

    // All fail: returns the error.
    const allFail = makePagination({
      [pA]: async () => ({
        ok: false,
        error: { code: 'adapter-unavailable', message: 'peer A down', retryable: true },
      }),
      [pB]: async () => ({
        ok: false,
        error: { code: 'adapter-unavailable', message: 'peer B down', retryable: true },
      }),
    })
    const allFailRes = await allFail.listTasks({ providerIds: [pA, pB] })
    expect(allFailRes.ok).toBe(false)

    // Single provider failing: still returns error directly.
    const singleFail = await allFail.listTasks({ providerIds: [pA] })
    expect(singleFail.ok).toBe(false)
  })

  it('listTasksViaLocalHistory isolates mesh peers via Promise.allSettled and deduplicates sessions', async () => {
    const pA1 = 'mesh:node_aaaaaaaaaaaaaaaaaaaaaaaa:openai'
    const pA2 = 'mesh:node_aaaaaaaaaaaaaaaaaaaaaaaa:fm-aiden'
    const pB = 'mesh:node_bbbbbbbbbbbbbbbbbbbbbbbb:openai'
    const requestedGroups: (readonly string[] | undefined)[] = []
    let capturedExternal: readonly CordisXSessionSummary[] = []

    const localHistory = {
      list: async (_q: CordisXTasksListInput, extra: readonly CordisXSessionSummary[]) => {
        capturedExternal = extra
        return {
          ok: true as const,
          value: {
            contract: 'cordisx.platform-session-page/v1' as const,
            schemaVersion: 1 as const,
            query: {},
            sessions: [...extra],
          },
        }
      },
      enrichSummary: (s: CordisXSessionSummary) => s,
    } as unknown as LocalMultiRuntimeHistoryCatalog

    const page = await listTasksViaLocalHistory({
      localHistory,
      query: {},
      externalSummaries: () => [],
      activeMeshProviderIds: () => [pA1, pA2, pB],
      warmFleetInBackground: () => {},
      fallbackList: async q => {
        requestedGroups.push(q.providerIds)
        if (q.providerIds?.includes(pB)) {
          throw new Error('peer B socket hang up')
        }
        return {
          ok: true,
          value: {
            contract: 'cordisx.platform-session-page/v1',
            schemaVersion: 1,
            query: q,
            sessions: [
              makeSummary(pA1, 'dup-1', '2026-12-20T12:00:00Z'),
              makeSummary(pA1, 'dup-1', '2026-12-20T12:00:00Z'),
              makeSummary(pA2, 'uniq-2', '2026-12-20T11:00:00Z'),
            ],
          },
        }
      },
    })

    expect(page.ok).toBe(true)
    expect(requestedGroups).toEqual([[pA1, pA2], [pB]])
    expect(capturedExternal.map(s => `${s.ref.providerId}:${s.ref.remoteSessionId}`)).toEqual([
      `${pA1}:dup-1`,
      `${pA2}:uniq-2`,
    ])
  })

  it('listTasksViaLocalHistory filters offline peers, resolves aliases, and returns empty page when all requested mesh peers are offline', async () => {
    const healthyPeer = 'mesh:node_111111111111111111111111:fm-aiden'
    const aliasPeer = 'mesh:node_111111111111111111111111:codex'
    const offlinePeer = 'mesh:node_222222222222222222222222:openai'
    const otherOnlinePeer = 'mesh:node_333333333333333333333333:openai'
    const localHistory = {
      list: async () => {
        throw new Error('should not be called for requestedMeshOnly')
      },
      enrichSummary: (s: CordisXSessionSummary) => s,
    } as unknown as LocalMultiRuntimeHistoryCatalog

    // 1) Multi-peer [healthyPeer, offlinePeer] queries only healthyPeer and preserves nextCursor.
    const multiCalls: CordisXTasksListInput[] = []
    const multiPage = await listTasksViaLocalHistory({
      localHistory,
      query: { providerIds: [healthyPeer, offlinePeer], limit: 25 },
      externalSummaries: () => [],
      activeMeshProviderIds: () => [healthyPeer, otherOnlinePeer],
      warmFleetInBackground: () => {},
      fallbackList: async q => {
        multiCalls.push(q)
        return {
          ok: true,
          value: {
            contract: 'cordisx.platform-session-page/v1',
            schemaVersion: 1,
            query: q,
            snapshotId: 'snap-multi',
            nextCursor: 'cursor-page-2',
            sessions: [makeSummary(healthyPeer, 'healthy-1', '2026-12-20T12:00:00Z')],
          },
        }
      },
    })
    expect(multiCalls).toEqual([{ providerIds: [healthyPeer], limit: 25 }])
    expect(multiPage.ok).toBe(true)
    if (multiPage.ok) {
      expect(multiPage.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['healthy-1'])
      expect(multiPage.value.nextCursor).toBe('cursor-page-2')
    }

    // 2) Alias mesh:nodeA:codex resolves to active mesh:nodeA:fm-aiden (and deduplicates with canonical id).
    const aliasCalls: CordisXTasksListInput[] = []
    const aliasPage = await listTasksViaLocalHistory({
      localHistory,
      query: { providerIds: [aliasPeer, healthyPeer] },
      externalSummaries: () => [],
      activeMeshProviderIds: () => [healthyPeer],
      warmFleetInBackground: () => {},
      fallbackList: async q => {
        aliasCalls.push(q)
        return {
          ok: true,
          value: {
            contract: 'cordisx.platform-session-page/v1',
            schemaVersion: 1,
            query: q,
            snapshotId: 'snap-alias',
            sessions: [makeSummary(healthyPeer, 'alias-1', '2026-12-20T12:30:00Z')],
          },
        }
      },
    })
    expect(aliasCalls).toEqual([{ providerIds: [healthyPeer] }])
    expect(aliasPage.ok).toBe(true)
    if (aliasPage.ok) {
      expect(aliasPage.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['alias-1'])
    }

    // 3) All requested peers offline while other mesh peers are active -> graceful empty page without calling fallbackList.
    const emptyCalls: CordisXTasksListInput[] = []
    const emptyPage = await listTasksViaLocalHistory({
      localHistory,
      query: { providerIds: [offlinePeer], cursor: 'stale-cursor', limit: 20 },
      externalSummaries: () => [],
      activeMeshProviderIds: () => [otherOnlinePeer],
      warmFleetInBackground: () => {},
      fallbackList: async q => {
        emptyCalls.push(q)
        return { ok: false, error: { code: 'adapter-unavailable', message: 'should not be called' } }
      },
    })
    expect(emptyCalls).toEqual([])
    expect(emptyPage.ok).toBe(true)
    if (emptyPage.ok) {
      expect(emptyPage.value.sessions).toEqual([])
      expect(emptyPage.value.nextCursor).toBeUndefined()
      expect(emptyPage.value.query).toEqual({ providerIds: [offlinePeer], limit: 20 })
      expect(emptyPage.value.totalCount).toBe(0)
    }

    // 4) No active mesh providers reported -> preserves existing fallbackList(query) behavior.
    const passthroughCalls: CordisXTasksListInput[] = []
    const passthrough = await listTasksViaLocalHistory({
      localHistory,
      query: { providerIds: [offlinePeer] },
      externalSummaries: () => [],
      activeMeshProviderIds: () => [],
      warmFleetInBackground: () => {},
      fallbackList: async q => {
        passthroughCalls.push(q)
        return { ok: false, error: { code: 'adapter-unavailable', message: 'offline' } }
      },
    })
    expect(passthroughCalls).toEqual([{ providerIds: [offlinePeer] }])
    expect(passthrough.ok).toBe(false)
  })

  it('MeshPeerProviderConnection uses 4s default listTimeoutMs and serves cache on transient errors but not 401/403', async () => {
    const auth = {
      zoneId: undefined,
      signPrincipalAssertion: () => ({
        schemaVersion: 'mesh/v1',
        principal: { kind: 'owner', id: 'owner' },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        signature: 'sig-test',
      }),
      authorizeAction: () => ({ ok: true }),
    } as unknown as MeshAuth
    const peer = makePeerDescriptor('node_cccccccccccccccccccccccc', 'miniapp-gear')
    const timeouts: number[] = []
    let nextResponse: { ok: boolean; status: number; data?: any; errorMessage?: string } = {
      ok: true,
      status: 200,
      data: {
        sessions: [makeSummary('mesh:node_cccccccccccccccccccccccc:openai', 'cached-s1', '2026-12-20T09:00:00Z')],
      },
    }
    const httpClient = {
      requestPeerJson: async (req: { timeoutMs?: number }) => {
        if (req.timeoutMs !== undefined) timeouts.push(req.timeoutMs)
        return nextResponse
      },
      openPeerSseStream: async () => {
        throw new Error('unused')
      },
    } as unknown as MeshPeerHttpClient

    const conn = new MeshPeerProviderConnection({
      peer,
      remoteProviderId: 'openai',
      getPeerDescriptor: () => peer,
      getAuth: () => auth,
      httpClient,
    })

    // First call succeeds and populates cache with 4s timeout.
    const first = await conn.listSessions({})
    expect(first.ok).toBe(true)
    expect(timeouts).toEqual([4_000])
    if (first.ok) {
      expect(first.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['cached-s1'])
    }

    // Transient 503 returns cached sessions instead of failing.
    nextResponse = { ok: false, status: 503, errorMessage: 'aborted' }
    const cached = await conn.listSessions({})
    expect(cached.ok).toBe(true)
    if (cached.ok) {
      expect(cached.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['cached-s1'])
    }

    // 401 and 403 MUST still return permission-denied error.
    for (const status of [401, 403]) {
      nextResponse = { ok: false, status, errorMessage: 'forbidden' }
      const denied = await conn.listSessions({})
      expect(denied.ok).toBe(false)
      if (!denied.ok) {
        expect(denied.error.code).toBe('permission-denied')
      }
    }
  })

  it('MeshPeerProviderConnection replaces cached sessions on unfiltered initial page so deleted items do not linger', async () => {
    const auth = {
      zoneId: undefined,
      signPrincipalAssertion: () => ({
        schemaVersion: 'mesh/v1',
        principal: { kind: 'owner', id: 'owner' },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        signature: 'sig-test',
      }),
      authorizeAction: () => ({ ok: true }),
    } as unknown as MeshAuth
    const peer = makePeerDescriptor('node_dddddddddddddddddddddddd', 'peer-cache')
    const pid = 'mesh:node_dddddddddddddddddddddddd:openai'
    let nextResponse: { ok: boolean; status: number; data?: any; errorMessage?: string } = {
      ok: true,
      status: 200,
      data: {
        sessions: [
          makeSummary(pid, 's1', '2026-12-20T09:00:00Z'),
          makeSummary(pid, 's2', '2026-12-20T10:00:00Z'),
        ],
      },
    }
    const httpClient = {
      requestPeerJson: async () => nextResponse,
      openPeerSseStream: async () => {
        throw new Error('unused')
      },
    } as unknown as MeshPeerHttpClient

    const conn = new MeshPeerProviderConnection({
      peer,
      remoteProviderId: 'openai',
      getPeerDescriptor: () => peer,
      getAuth: () => auth,
      httpClient,
    })

    // Initial unfiltered page caches s1 and s2.
    const first = await conn.listSessions({})
    expect(first.ok && first.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['s1', 's2'])

    // Subsequent unfiltered page drops s1 -> cache is replaced with [s2].
    nextResponse = {
      ok: true,
      status: 200,
      data: { sessions: [makeSummary(pid, 's2', '2026-12-20T10:00:00Z')] },
    }
    const second = await conn.listSessions({})
    expect(second.ok && second.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['s2'])

    // Transient failure falls back to refreshed cache [s2], not stale s1.
    nextResponse = { ok: false, status: 503, errorMessage: 'aborted' }
    const fallback = await conn.listSessions({})
    expect(fallback.ok && fallback.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['s2'])

    // Filtered/paginated page does not wipe cached unfiltered sessions.
    nextResponse = {
      ok: true,
      status: 200,
      data: { sessions: [makeSummary(pid, 's3', '2026-12-20T11:00:00Z')] },
    }
    await conn.listSessions({ searchTerm: 's3' })
    expect(conn.cachedSessionSummaries.map(s => s.ref.remoteSessionId)).toEqual(['s2', 's3'])

    // Empty unfiltered page clears cache so transient failure returns error instead of stale items.
    nextResponse = { ok: true, status: 200, data: { sessions: [] } }
    const empty = await conn.listSessions({})
    expect(empty.ok && empty.value.sessions).toEqual([])
    nextResponse = { ok: false, status: 503, errorMessage: 'aborted' }
    const afterEmpty = await conn.listSessions({})
    expect(afterEmpty.ok).toBe(false)
  })

  it('MeshPeerHttpClient enforces total timeoutMs deadline across multiple endpoints with fast failover', async () => {
    vi.useFakeTimers()
    try {
      const auth = {
        signHttpRequest: () => ({ 'x-mesh-sig': 'sig' }),
      } as unknown as MeshAuth
      const peer = {
        nodeId: 'node_eeeeeeeeeeeeeeeeeeeeeeee',
        endpoints: [
          { transport: 'lan-http' as const, url: 'http://10.37.51.228:9999', priority: 1 },
          { transport: 'lan-http' as const, url: 'http://127.0.0.1:9999', priority: 2 },
        ],
      }

      // 1) requestPeerJson: hanging endpoint 1 is capped so endpoint 2 is tried within the total 8s budget.
      const seenPeerUrls: string[] = []
      const hangingPeerClient = new MeshPeerHttpClient(() => auth, {
        fetch: async (url, init) => {
          seenPeerUrls.push(url)
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted'))
            })
          })
        },
      })
      const peerPromise = hangingPeerClient.requestPeerJson({
        peer,
        method: 'POST',
        pathAndQuery: '/mesh/v1/tasks/list',
        body: {},
        timeoutMs: 8_000,
      })
      await vi.advanceTimersByTimeAsync(8_000)
      const peerRes = await peerPromise
      expect(peerRes).toMatchObject({ ok: false, status: 503, errorCode: 'PEER_UNREACHABLE' })
      expect(seenPeerUrls).toEqual([
        'http://10.37.51.228:9999/mesh/v1/tasks/list',
        'http://127.0.0.1:9999/mesh/v1/tasks/list',
      ])
      hangingPeerClient.close()

      // 2) requestPeerJson: fast ECONNREFUSED on endpoint 1 fails over to endpoint 2 within budget.
      const failoverPeerUrls: string[] = []
      const failoverPeerClient = new MeshPeerHttpClient(() => auth, {
        fetch: async url => {
          failoverPeerUrls.push(url)
          if (url.startsWith('http://10.37.51.228')) {
            await new Promise(resolve => setTimeout(resolve, 5))
            throw new Error('ECONNREFUSED')
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        },
      })
      const failoverPeerPromise = failoverPeerClient.requestPeerJson<{ ok: boolean }>({
        peer,
        method: 'GET',
        pathAndQuery: '/mesh/v1/tasks/models',
        timeoutMs: 8_000,
      })
      await vi.advanceTimersByTimeAsync(5)
      const failoverPeerRes = await failoverPeerPromise
      expect(failoverPeerRes).toMatchObject({ ok: true, status: 200, data: { ok: true } })
      expect(failoverPeerUrls).toEqual([
        'http://10.37.51.228:9999/mesh/v1/tasks/models',
        'http://127.0.0.1:9999/mesh/v1/tasks/models',
      ])
      failoverPeerClient.close()

      // 3) requestUnsignedJson: hanging endpoint 1 consumes entire 8s budget; endpoint 2 is skipped.
      const seenUnsignedUrls: string[] = []
      const hangingUnsignedClient = new MeshPeerHttpClient(() => auth, {
        fetch: async (url, init) => {
          seenUnsignedUrls.push(url)
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted'))
            })
          })
        },
      })
      const unsignedPromise = hangingUnsignedClient.requestUnsignedJson({
        endpointUrls: ['http://10.37.51.228:9999', 'http://127.0.0.1:9999'],
        method: 'GET',
        pathAndQuery: '/mesh/v1/ping',
        timeoutMs: 8_000,
      })
      await vi.advanceTimersByTimeAsync(8_000)
      const unsignedRes = await unsignedPromise
      expect(unsignedRes).toMatchObject({ ok: false, status: 503, errorCode: 'PEER_UNREACHABLE' })
      expect(seenUnsignedUrls).toEqual(['http://10.37.51.228:9999/mesh/v1/ping'])
      hangingUnsignedClient.close()

      // 4) requestUnsignedJson: fast error on endpoint 1 fails over to endpoint 2 within budget.
      const failoverUnsignedUrls: string[] = []
      const failoverUnsignedClient = new MeshPeerHttpClient(() => auth, {
        fetch: async url => {
          failoverUnsignedUrls.push(url)
          if (url.startsWith('http://10.37.51.228')) {
            await new Promise(resolve => setTimeout(resolve, 5))
            throw new Error('ECONNREFUSED')
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        },
      })
      const failoverUnsignedPromise = failoverUnsignedClient.requestUnsignedJson<{ ok: boolean }>({
        endpointUrls: ['http://10.37.51.228:9999', 'http://127.0.0.1:9999'],
        method: 'GET',
        pathAndQuery: '/mesh/v1/ping',
        timeoutMs: 8_000,
      })
      await vi.advanceTimersByTimeAsync(5)
      const failoverUnsignedRes = await failoverUnsignedPromise
      expect(failoverUnsignedRes).toMatchObject({ ok: true, status: 200, data: { ok: true } })
      expect(failoverUnsignedUrls).toEqual([
        'http://10.37.51.228:9999/mesh/v1/ping',
        'http://127.0.0.1:9999/mesh/v1/ping',
      ])
      failoverUnsignedClient.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
