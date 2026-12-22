import { describe, expect, it, vi } from 'vitest'
import {
  listTasksViaLocalHistory,
  readTaskWithLocalHistoryFallback,
} from '../packages/cli/src/cli/service-local-history-router.js'
import { listServiceFallbackTasks } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import type { ProviderFleet } from '../packages/cli/src/providers/fleet.js'
import type {
  CordisXModelDescriptor,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTasksListInput,
} from '../packages/cli/src/contracts.js'
import type { LocalMultiRuntimeHistoryCatalog } from '../packages/cli/src/local-history/index.js'
import type { MeshAuth } from '../packages/cli/src/mesh/auth.js'
import { MeshPeerHttpClient } from '../packages/cli/src/mesh/http-client.js'
import { runWithMeshPrincipal } from '../packages/cli/src/mesh/principal-context.js'
import type { MeshNodeDescriptor } from '../packages/cli/src/mesh/protocol-v1.js'
import { MeshPeerProviderConnection } from '../packages/cli/src/providers/mesh-peer-provider.js'
import { MeshPeerReadCache } from '../packages/cli/src/providers/mesh-peer-read-cache.js'

const REMOTE_NODE_ID = 'node_aaaaaaaaaaaaaaaaaaaaaaaa'
const MULTI_NODE_ID = 'node_bbbbbbbbbbbbbbbbbbbbbbbb'
const SELF_NODE_ID = 'node_cccccccccccccccccccccccc'

function makePeerDescriptor(nodeId: string, endpoints?: MeshNodeDescriptor['endpoints']): MeshNodeDescriptor {
  return {
    schemaVersion: 'mesh/v1',
    nodeId,
    displayName: 'Remote',
    publicKey: 'pk-remote',
    endpoints: endpoints ?? [{ transport: 'lan-http', url: 'http://10.0.0.1:9001', priority: 10 }],
    capabilities: { installedRuntimes: [], supportsStreaming: true, supportsModelProxy: false },
    health: 'healthy',
    observedStateHash: 'hash-1',
    lastSeenAt: new Date().toISOString(),
  }
}

function makeFakeAuth(nodeId = SELF_NODE_ID): MeshAuth {
  return {
    nodeId,
    zoneId: 'zone:default',
    signPrincipalAssertion: (principal, opts) => ({
      schemaVersion: 'mesh/v1',
      issuerNodeId: nodeId,
      principal,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ...(opts?.zoneId ? { zoneId: opts.zoneId } : {}),
      signature: 'sig',
    }),
    signHttpRequest: () => ({}),
    authorizeAction: () => ({ ok: true as const }),
  } as unknown as MeshAuth
}

function makeSummary(
  providerId: string,
  remoteSessionId: string,
  updatedAt = '2026-12-23T00:00:00Z',
): CordisXSessionSummary {
  return {
    contract: 'cordisx.platform-session/v1',
    schemaVersion: 1,
    ref: { providerId, remoteSessionId },
    hostId: 'node_remote',
    model: { providerId, modelId: 'gpt-5' },
    cwd: '/repo',
    state: 'active',
    title: `Session ${remoteSessionId}`,
    updatedAt,
  }
}

function makeModel(providerId: string, modelId: string): CordisXModelDescriptor {
  return {
    contract: 'cordisx.platform-model/v1',
    schemaVersion: 1,
    ref: { providerId, modelId },
    hostId: 'node_remote',
    displayName: modelId,
  }
}

describe('MeshPeerReadCache & MeshPeerProviderConnection', () => {
  it('coalesces concurrent listModels and listSessions across providers of the same peer into 1 HTTP call each', async () => {
    let now = 1_000
    const updatedSpy = vi.fn()
    const peerCache = new MeshPeerReadCache({ now: () => now, onSessionsUpdated: updatedSpy })
    const peer = makePeerDescriptor(REMOTE_NODE_ID)
    const auth = makeFakeAuth()

    let modelCalls = 0
    let listCalls = 0
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/mesh/v1/tasks/models')) {
        modelCalls += 1
        expect(url).not.toContain('providerId=')
        await new Promise(r => setTimeout(r, 15))
        return new Response(
          JSON.stringify({
            schemaVersion: 'mesh/v1',
            ok: true,
            nodeId: REMOTE_NODE_ID,
            models: [makeModel('openai', 'gpt-5'), makeModel('agy-local', 'gemini-pro')],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/mesh/v1/tasks/list')) {
        listCalls += 1
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(parsed.providerId).toBeUndefined()
        await new Promise(r => setTimeout(r, 15))
        return new Response(
          JSON.stringify({
            schemaVersion: 'mesh/v1',
            ok: true,
            nodeId: REMOTE_NODE_ID,
            sessions: [],
            fullSessions: [
              makeSummary('openai', 's-openai-1', `2026-12-23T00:00:0${listCalls}Z`),
              makeSummary('agy-local', 's-agy-1', '2026-12-23T00:00:01Z'),
            ],
            nextCursor: 'unfiltered-peer-cursor',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    const httpClient = new MeshPeerHttpClient(() => auth, { fetch: fetchMock as unknown as typeof fetch })
    const makeConn = (remoteProviderId: string) =>
      new MeshPeerProviderConnection({
        peer,
        remoteProviderId,
        peerCache,
        getPeerDescriptor: () => peer,
        getAuth: () => auth,
        httpClient,
      })

    const connA = makeConn('openai')
    const connB = makeConn('agy-local')
    const connC = makeConn('claude-code-local')

    const [modelsA, modelsB] = await Promise.all([connA.listModels(), connB.listModels()])
    expect(modelCalls).toBe(1)
    expect(modelsA.ok && modelsA.value.map(m => m.ref.modelId)).toEqual(['gpt-5'])
    expect(modelsB.ok && modelsB.value.map(m => m.ref.modelId)).toEqual(['gemini-pro'])

    const [listA, listB, listC] = await Promise.all([
      connA.listSessions({ limit: 30 }),
      connB.listSessions({ limit: 30 }),
      connC.listSessions({ limit: 30 }),
    ])
    expect(listCalls).toBe(1)
    expect(listA.ok && listA.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['s-openai-1'])
    expect(listB.ok && listB.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['s-agy-1'])
    expect(listC.ok && listC.value.sessions).toEqual([])
    expect(listA.ok && listA.value.nextCursor).toBeUndefined()
    expect(listC.ok && listC.value.nextCursor).toBeUndefined()

    // Fresh cache hit: zero extra HTTP calls
    await connA.listModels()
    await connA.listSessions({ limit: 30 })
    expect(modelCalls).toBe(1)
    expect(listCalls).toBe(1)

    // Stale SWR hit: returns immediately and triggers 1 background refresh that notifies catalog update
    now += 20_000
    const stale = await connA.listSessions({ limit: 30 })
    expect(stale.ok && stale.value.sessions.length).toBe(1)
    await new Promise(r => setTimeout(r, 40))
    expect(listCalls).toBe(2)
    expect(updatedSpy).toHaveBeenCalledTimes(1)

    // Write invalidation clears session cache
    peerCache.invalidateSessions()
    await connA.listSessions({ limit: 30 })
    expect(listCalls).toBe(3)
  })

  it('bypasses peer cache for guest principals and does not cache 401/403 errors', async () => {
    let now = 1_000
    const peerCache = new MeshPeerReadCache({ now: () => now })
    const peer = makePeerDescriptor(REMOTE_NODE_ID)
    const auth = makeFakeAuth()
    let calls = 0
    const fetchMock = vi.fn(async (url: string) => {
      calls += 1
      if (url.includes('/mesh/v1/tasks/models')) {
        return new Response(JSON.stringify({ ok: false, error: 'FORBIDDEN' }), { status: 403 })
      }
      return new Response(JSON.stringify({ ok: false, error: 'UNAVAILABLE' }), { status: 503 })
    })
    const httpClient = new MeshPeerHttpClient(() => auth, { fetch: fetchMock as unknown as typeof fetch })
    const conn = new MeshPeerProviderConnection({
      peer,
      remoteProviderId: 'openai',
      peerCache,
      getPeerDescriptor: () => peer,
      getAuth: () => auth,
      httpClient,
    })

    // 403 auth failures must NOT be cached
    await conn.listModels()
    await conn.listModels()
    expect(calls).toBe(2)

    // 503 transient errors enter failure cooldown
    await conn.listSessions({ limit: 30 })
    await conn.listSessions({ limit: 30 })
    expect(calls).toBe(3)
    now += 35_000
    await conn.listSessions({ limit: 30 })
    expect(calls).toBe(4)

    // Guest principal bypasses peer cache
    await runWithMeshPrincipal(
      {
        kind: 'guest',
        shareId: 'sh-1',
        role: 'viewer',
        scope: {
          kind: 'session',
          providerId: `mesh:${REMOTE_NODE_ID}:openai`,
          remoteSessionId: 's-1',
          allowLiveStream: false,
        },
      },
      async () => {
        await conn.listModels()
        expect(fetchMock).toHaveBeenLastCalledWith(expect.stringContaining('providerId=openai'), expect.anything())
      },
    )
  })

  it('forwards limit and beforeCursor on readSession', async () => {
    const peer = makePeerDescriptor(REMOTE_NODE_ID)
    const auth = makeFakeAuth()
    let sentBody: Record<string, unknown> | undefined
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          schemaVersion: 'mesh/v1',
          ok: true,
          nodeId: REMOTE_NODE_ID,
          session: { ...makeSummary('openai', 's-1'), turns: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const httpClient = new MeshPeerHttpClient(() => auth, { fetch: fetchMock as unknown as typeof fetch })
    const conn = new MeshPeerProviderConnection({
      peer,
      remoteProviderId: 'openai',
      getPeerDescriptor: () => peer,
      getAuth: () => auth,
      httpClient,
    })

    const res = await conn.readSession({ providerId: `mesh:${REMOTE_NODE_ID}:openai`, remoteSessionId: 's-1' }, {
      limit: 15,
      beforeCursor: 'v1:1234',
    })
    expect(res.ok).toBe(true)
    expect(sentBody?.limit).toBe(15)
    expect(sentBody?.beforeCursor).toBe('v1:1234')
  })

  it('MeshPeerHttpClient remembers preferred working endpoint and caps non-final timeout', async () => {
    const auth = makeFakeAuth()
    const peer = makePeerDescriptor(MULTI_NODE_ID, [
      { transport: 'lan-http', url: 'http://10.0.0.1:9001', priority: 10 },
      { transport: 'lan-http', url: 'http://127.0.0.1:9002', priority: 20 },
    ])
    const attempted: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      attempted.push(url)
      if (url.startsWith('http://10.0.0.1:9001')) {
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const client = new MeshPeerHttpClient(() => auth, { fetch: fetchMock as unknown as typeof fetch })
    const first = await client.requestPeerJson({ peer, method: 'GET', pathAndQuery: '/ping', timeoutMs: 3_000 })
    expect(first.ok).toBe(true)
    expect(attempted).toEqual(['http://10.0.0.1:9001/ping', 'http://127.0.0.1:9002/ping'])

    attempted.length = 0
    const second = await client.requestPeerJson({ peer, method: 'GET', pathAndQuery: '/ping', timeoutMs: 3_000 })
    expect(second.ok).toBe(true)
    expect(attempted).toEqual(['http://127.0.0.1:9002/ping'])
  })
})

describe('service-local-history-router performance paths', () => {
  it('bounds first-paint wait when a Mesh peer hangs during listTasksViaLocalHistory', async () => {
    const fastSession = makeSummary('mesh:node_fast:openai', 'fast-1')
    const localHistory = {
      list: async (_q: CordisXTasksListInput, extras: readonly CordisXSessionSummary[]) => ({
        ok: true as const,
        value: {
          contract: 'cordisx.platform-session-page/v1' as const,
          schemaVersion: 1 as const,
          query: {},
          snapshotId: 'snap-1',
          sessions: [...extras],
          totalCount: extras.length,
        },
      }),
    } as unknown as LocalMultiRuntimeHistoryCatalog

    const t0 = Date.now()
    const page = await listTasksViaLocalHistory({
      localHistory,
      query: { limit: 30 },
      externalSummaries: () => [],
      activeMeshProviderIds: () => ['mesh:node_fast:openai', 'mesh:node_slow:openai'],
      warmFleetInBackground: () => {},
      fallbackList: async q => {
        if (q.providerIds?.[0]?.includes('node_slow')) {
          await new Promise(r => setTimeout(r, 5_000))
        }
        return {
          ok: true,
          value: {
            contract: 'cordisx.platform-session-page/v1',
            schemaVersion: 1,
            query: q,
            snapshotId: 'snap',
            sessions: [fastSession],
          },
        }
      },
    })
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(2_500)
    expect(page.ok).toBe(true)
    if (page.ok) expect(page.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['fast-1'])
  })

  it('skips ensureFresh for indexed sessions and skips liveConnectionState on beforeCursor pagination', async () => {
    const ensureFresh = vi.fn(async () => {})
    const liveConnectionState = vi.fn(async () => 'ready' as const)
    const summary = makeSummary('openai', 'codex-1')
    const projection: CordisXSessionProjection = { ...summary, turns: [], hasOlderTurns: false, totalTurnCount: 0 }
    const readSpy = vi.fn(async () => ({ ok: true as const, value: projection }))

    const localHistory = {
      ensureFresh,
      findSummary: () => summary,
      read: readSpy,
      shouldPreferRawRead: () => true,
      enrichSummary: (s: CordisXSessionSummary) => s,
    } as unknown as LocalMultiRuntimeHistoryCatalog

    const res = await readTaskWithLocalHistoryFallback({
      localHistory,
      request: { session: summary.ref, limit: 15, beforeCursor: 'v1:100' },
      fleetWarm: true,
      liveConnectionState,
    })

    expect(res.ok).toBe(true)
    expect(ensureFresh).not.toHaveBeenCalled()
    expect(readSpy).toHaveBeenCalledWith(
      { session: summary.ref, limit: 15, beforeCursor: 'v1:100' },
      { skipEnsureFresh: true },
    )
    expect(liveConnectionState).not.toHaveBeenCalled()
  })

  it('listServiceFallbackTasks skips ensureFleet and external.list for warm mesh-only queries', async () => {
    const meshPid = `mesh:${REMOTE_NODE_ID}:openai`
    const fleetList = vi.fn(async (q: CordisXTasksListInput) => ({
      ok: true as const,
      value: {
        contract: 'cordisx.platform-session-page/v1' as const,
        schemaVersion: 1 as const,
        query: q,
        snapshotId: 'snap-mesh',
        sessions: [makeSummary(meshPid, 'm-1')],
      },
    }))
    const warmFleet = {
      providerStatuses: () => [{ providerId: meshPid, state: 'ready' }],
      listTasks: fleetList,
    } as unknown as ProviderFleet
    const ensureFleet = vi.fn(async () => warmFleet)
    const externalList = vi.fn(async (q: CordisXTasksListInput) => ({
      ok: true as const,
      value: {
        contract: 'cordisx.platform-session-page/v1' as const,
        schemaVersion: 1 as const,
        query: q,
        snapshotId: 'snap-ext',
        sessions: [],
      },
    }))

    const meshRes = await listServiceFallbackTasks({
      getWarmFleet: () => warmFleet,
      ensureFleet,
      external: { list: externalList },
      query: { limit: 30, providerIds: [meshPid] },
    })
    expect(meshRes.ok && meshRes.value.sessions.map(s => s.ref.remoteSessionId)).toEqual(['m-1'])
    expect(ensureFleet).not.toHaveBeenCalled()
    expect(externalList).not.toHaveBeenCalled()
    expect(fleetList).toHaveBeenCalledTimes(1)

    await listServiceFallbackTasks({
      getWarmFleet: () => warmFleet,
      ensureFleet,
      external: { list: externalList },
      query: { limit: 30, providerIds: ['openai'] },
    })
    expect(ensureFleet).toHaveBeenCalledTimes(1)
    expect(externalList).toHaveBeenCalledTimes(1)
  })
})
