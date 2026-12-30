import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeshAuth } from '../packages/cli/src/mesh/auth.js'
import { MeshHlcClock } from '../packages/cli/src/mesh/crypto.js'
import {
  dialEndpointsHappyEyeballs,
  isIdempotentMeshRequest,
  selectOrderedEndpointCandidates,
} from '../packages/cli/src/mesh/endpoint-prober.js'
import { MeshPeerHttpClient, type MeshSseFrame } from '../packages/cli/src/mesh/http-client.js'
import { buildMeshNodeDescriptor, MeshIdentityStore } from '../packages/cli/src/mesh/identity-store.js'
import {
  computeNetworkInterfaceFingerprint,
  MeshNetworkChangeMonitor,
  type NetworkInterfacesMap,
} from '../packages/cli/src/mesh/network-monitor.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import {
  MESH_SCHEMA_VERSION,
  type MeshHeartbeatResponse,
  type MeshNodeDescriptor,
  type MeshPrincipalAssertion,
} from '../packages/cli/src/mesh/protocol-v1.js'

const tempDirs: string[] = []
const closers: { close(): Promise<void> }[] = []

async function createTempHome(prefix = 'cx-mesh-he-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeAuth(): MeshAuth {
  return {
    signHttpRequest: () => ({ 'x-mesh-sig': 'test-sig' }),
  } as unknown as MeshAuth
}

function makePrincipalAssertion(): MeshPrincipalAssertion {
  return {
    schemaVersion: MESH_SCHEMA_VERSION,
    issuerNodeId: 'node_aaaaaaaaaaaaaaaaaaaaaaaa',
    principal: { kind: 'owner', accountId: 'owner-1', role: 'admin', displayName: 'Owner' },
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    nonce: 'nonce-1',
    signature: 'sig-1',
  } as unknown as MeshPrincipalAssertion
}

function makePeer(nodeId = 'node_bbbbbbbbbbbbbbbbbbbbbbbb') {
  return {
    nodeId,
    endpoints: [
      { transport: 'lan-http' as const, url: 'http://127.0.0.1:51265', priority: 20 },
      { transport: 'lan-http' as const, url: 'http://192.168.31.42:57870/', priority: 10 },
    ],
  }
}

function makeSseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function makeNeverResolvingAbortable(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('aborted')
      err.name = 'AbortError'
      reject(err)
      return
    }
    signal?.addEventListener(
      'abort',
      () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      },
      { once: true },
    )
  })
}

function makeIface(address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false): os.NetworkInterfaceInfo {
  if (family === 'IPv4') {
    return {
      address,
      netmask: '255.255.255.0',
      family: 'IPv4',
      mac: '00:11:22:33:44:55',
      internal,
      cidr: `${address}/24`,
    }
  }
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:11:22:33:44:55',
    internal,
    cidr: `${address}/64`,
    scopeid: 0,
  }
}

afterEach(async () => {
  vi.useRealTimers()
  while (closers.length > 0) {
    await closers.pop()!.close().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Mesh Happy Eyeballs endpoint dialing & network-change re-probe', () => {
  it('normalizes/deduplicates endpoint candidates and classifies idempotent vs mutating requests', () => {
    const candidates = selectOrderedEndpointCandidates([
      { transport: 'lan-http', url: 'http://127.0.0.1:51265/', priority: 20 },
      { transport: 'lan-http', url: 'http://192.168.31.42:57870/', priority: 10 },
      { transport: 'lan-http', url: 'http://192.168.31.42:57870', priority: 5 },
      { transport: 'https', url: 'wss://ignored.example.com', priority: 1 },
    ])
    expect(candidates).toEqual([
      { url: 'http://192.168.31.42:57870', priority: 5 },
      { url: 'http://127.0.0.1:51265', priority: 20 },
    ])

    expect(isIdempotentMeshRequest('GET', '/mesh/v1/tasks/models')).toBe(true)
    expect(isIdempotentMeshRequest('HEAD', '/mesh/v1/status')).toBe(true)
    expect(isIdempotentMeshRequest('POST', '/mesh/v1/gossip/heartbeat')).toBe(true)
    expect(isIdempotentMeshRequest('POST', '/mesh/v1/tasks/list?zoneId=zone:work')).toBe(true)
    expect(isIdempotentMeshRequest('POST', '/mesh/v1/tasks/read')).toBe(true)
    expect(isIdempotentMeshRequest('POST', '/mesh/v1/tasks/create')).toBe(false)
    expect(isIdempotentMeshRequest('POST', '/mesh/v1/tasks/turn')).toBe(false)
    expect(isIdempotentMeshRequest('POST', '/mesh/v1/capabilities/invoke')).toBe(false)
    expect(isIdempotentMeshRequest('PUT', '/mesh/v1/anything')).toBe(false)
    expect(isIdempotentMeshRequest('PATCH', '/mesh/v1/anything')).toBe(false)
    expect(isIdempotentMeshRequest('DELETE', '/mesh/v1/anything')).toBe(false)
  })

  it('fast LAN (priority 10) wins before stagger fires and tunnel (priority 20) is never dialed', async () => {
    vi.useFakeTimers()
    const auth = makeFakeAuth()
    const peer = makePeer()
    const dialed: string[] = []
    const client = new MeshPeerHttpClient(() => auth, {
      staggerMs: 180,
      fetch: async url => {
        dialed.push(url)
        await new Promise(resolve => setTimeout(resolve, 25))
        return new Response(JSON.stringify({ ok: true, from: 'lan' }), { status: 200 })
      },
    })

    const promise = client.requestPeerJson<{ ok: boolean; from: string }>({
      peer,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      timeoutMs: 5_000,
    })
    await vi.advanceTimersByTimeAsync(25)
    const res = await promise

    expect(res).toEqual({ ok: true, status: 200, data: { ok: true, from: 'lan' } })
    expect(dialed).toEqual(['http://192.168.31.42:57870/mesh/v1/tasks/models'])
    const snapshot = client.getPreferredEndpointSnapshot(peer.nodeId)
    expect(snapshot).toMatchObject({
      url: 'http://192.168.31.42:57870',
      priority: 10,
      rttMs: 25,
    })
    expect(snapshot!.expiresAt).toBeGreaterThan(Date.now())

    // Confirm no lingering stagger timer dials the tunnel later.
    await vi.advanceTimersByTimeAsync(500)
    expect(dialed).toHaveLength(1)
    client.close()
  })

  it('blackholed LAN triggers stagger failover to tunnel in ~staggerMs and immediately aborts LAN signal', async () => {
    vi.useFakeTimers()
    const auth = makeFakeAuth()
    const peer = makePeer()
    const dialed: string[] = []
    let lanAborted = false
    const startedAt = Date.now()

    const client = new MeshPeerHttpClient(() => auth, {
      staggerMs: 180,
      fetch: async (url, init) => {
        dialed.push(url)
        if (url.startsWith('http://192.168.31.42:57870')) {
          init?.signal?.addEventListener('abort', () => {
            lanAborted = true
          }, { once: true })
          return await makeNeverResolvingAbortable(init?.signal)
        }
        await new Promise(resolve => setTimeout(resolve, 15))
        return new Response(JSON.stringify({ ok: true, from: 'tunnel' }), { status: 200 })
      },
    })

    const promise = client.requestPeerJson<{ ok: boolean; from: string }>({
      peer,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      timeoutMs: 5_000,
    })

    // Before stagger expires, tunnel has not been dialed yet.
    await vi.advanceTimersByTimeAsync(179)
    expect(dialed).toEqual(['http://192.168.31.42:57870/mesh/v1/tasks/models'])
    expect(lanAborted).toBe(false)

    // At 180ms stagger fires, tunnel responds in 15ms (total 195ms << 5000ms), LAN aborted immediately.
    await vi.advanceTimersByTimeAsync(16)
    const res = await promise
    const elapsedMs = Date.now() - startedAt

    expect(res).toEqual({ ok: true, status: 200, data: { ok: true, from: 'tunnel' } })
    expect(elapsedMs).toBeLessThan(300)
    expect(lanAborted).toBe(true)
    expect(dialed).toEqual([
      'http://192.168.31.42:57870/mesh/v1/tasks/models',
      'http://127.0.0.1:51265/mesh/v1/tasks/models',
    ])
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)).toMatchObject({
      url: 'http://127.0.0.1:51265',
      priority: 20,
      rttMs: 15,
    })
    client.close()
  })

  it('fast failure advances immediately without waiting out stagger, and HTTP 4xx/5xx settles as transport win', async () => {
    vi.useFakeTimers()
    const auth = makeFakeAuth()
    const peer = makePeer()
    const fastFailDialed: string[] = []
    const client = new MeshPeerHttpClient(() => auth, {
      staggerMs: 500,
      fetch: async url => {
        fastFailDialed.push(url)
        if (url.startsWith('http://192.168.31.42:57870')) {
          throw new Error('ECONNREFUSED')
        }
        return new Response(JSON.stringify({ error: 'FORBIDDEN', message: 'denied' }), { status: 403 })
      },
    })

    const startedAt = Date.now()
    const promise = client.requestPeerJson({
      peer,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      timeoutMs: 5_000,
    })
    const res = await promise
    expect(Date.now() - startedAt).toBeLessThan(50)
    expect(res).toEqual({ ok: false, status: 403, errorCode: 'FORBIDDEN', errorMessage: 'denied' })
    expect(fastFailDialed).toEqual([
      'http://192.168.31.42:57870/mesh/v1/tasks/models',
      'http://127.0.0.1:51265/mesh/v1/tasks/models',
    ])
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)?.url).toBe('http://127.0.0.1:51265')
    client.close()
  })

  it('mutating POST with cold cache pre-probes via Happy Eyeballs first and sends POST body exactly once', async () => {
    vi.useFakeTimers()
    const auth = makeFakeAuth()
    const peer = makePeer()
    const calls: { method: string; url: string; body?: string }[] = []
    let lanProbeAborted = false

    const client = new MeshPeerHttpClient(() => auth, {
      staggerMs: 180,
      priorityUpgradeIntervalMs: 60_000,
      fetch: async (url, init) => {
        const method = init?.method ?? 'GET'
        calls.push({
          method,
          url,
          ...(typeof init?.body === 'string' ? { body: init.body } : {}),
        })
        if (url === 'http://192.168.31.42:57870/mesh/v1/status') {
          init?.signal?.addEventListener('abort', () => {
            lanProbeAborted = true
          }, { once: true })
          return await makeNeverResolvingAbortable(init?.signal)
        }
        if (url === 'http://127.0.0.1:51265/mesh/v1/status') {
          // Simulate older peer returning 404 NOT_FOUND on /mesh/v1/status (still proves peer liveness).
          return new Response(JSON.stringify({ ok: false, error: 'NOT_FOUND' }), { status: 404 })
        }
        if (method === 'POST' && url.endsWith('/mesh/v1/tasks/create')) {
          return new Response(JSON.stringify({ ok: true, id: 'task-1' }), { status: 200 })
        }
        if (method === 'POST' && url.endsWith('/mesh/v1/tasks/turn')) {
          return new Response(JSON.stringify({ ok: true, turnId: 'turn-1' }), { status: 200 })
        }
        throw new Error(`Unexpected request: ${method} ${url}`)
      },
    })

    const createPromise = client.requestPeerJson({
      peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/create',
      body: { prompt: 'hello world' },
      timeoutMs: 5_000,
    })
    await vi.advanceTimersByTimeAsync(180)
    const createRes = await createPromise

    expect(createRes).toEqual({ ok: true, status: 200, data: { ok: true, id: 'task-1' } })
    expect(lanProbeAborted).toBe(true)
    const postCreateCalls = calls.filter(c => c.url.endsWith('/mesh/v1/tasks/create'))
    expect(postCreateCalls).toHaveLength(1)
    expect(postCreateCalls[0]).toEqual({
      method: 'POST',
      url: 'http://127.0.0.1:51265/mesh/v1/tasks/create',
      body: JSON.stringify({ prompt: 'hello world' }),
    })

    // Follow-up mutating POST uses cached preferred endpoint directly with zero extra status pre-probe.
    const callsBeforeTurn = calls.length
    const turnRes = await client.requestPeerJson({
      peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/turn',
      body: { text: 'next' },
      timeoutMs: 5_000,
    })
    expect(turnRes).toEqual({ ok: true, status: 200, data: { ok: true, turnId: 'turn-1' } })
    expect(calls.slice(callsBeforeTurn).map(c => `${c.method} ${c.url}`)).toEqual([
      'POST http://127.0.0.1:51265/mesh/v1/tasks/turn',
    ])
    client.close()
  })

  it('mutating POST with warm cache does not double-dispatch on transport failure and clears stale cache', async () => {
    const auth = makeFakeAuth()
    const peer = makePeer()
    let failTunnel = false
    const postCalls: string[] = []
    const client = new MeshPeerHttpClient(() => auth, {
      fetch: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/mesh/v1/tasks/turn')) {
          postCalls.push(url)
          if (failTunnel) throw new Error('ECONNRESET')
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        if (url === 'http://127.0.0.1:51265/mesh/v1/status') {
          return new Response('{}', { status: 200 })
        }
        throw new Error('LAN down')
      },
    })

    const first = await client.requestPeerJson({
      peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/turn',
      body: { seq: 1 },
    })
    expect(first.ok).toBe(true)
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)?.url).toBe('http://127.0.0.1:51265')

    failTunnel = true
    postCalls.length = 0
    const second = await client.requestPeerJson({
      peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/turn',
      body: { seq: 2 },
    })
    expect(second).toMatchObject({ ok: false, status: 503, errorCode: 'PEER_UNREACHABLE' })
    expect(postCalls).toEqual(['http://127.0.0.1:51265/mesh/v1/tasks/turn'])
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)).toBeUndefined()
    client.close()
  })

  it('background priority upgrade promotes recovered LAN (priority 10) over cached tunnel (priority 20) without blocking active calls', async () => {
    vi.useFakeTimers()
    const auth = makeFakeAuth()
    const peer = makePeer()
    let lanRecovered = false
    const upgradeProbes: string[] = []
    let releaseLanProbe: (() => void) | undefined

    const client = new MeshPeerHttpClient(() => auth, {
      staggerMs: 50,
      priorityUpgradeIntervalMs: 60_000,
      fetch: async (url, init) => {
        if (url.startsWith('http://192.168.31.42:57870/mesh/v1/status')) {
          upgradeProbes.push(url)
          if (!lanRecovered) throw new Error('ECONNREFUSED')
          return await new Promise<Response>(resolve => {
            releaseLanProbe = () => resolve(new Response('{}', { status: 200 }))
          })
        }
        if (url.startsWith('http://192.168.31.42:57870')) {
          return await makeNeverResolvingAbortable(init?.signal)
        }
        return new Response(JSON.stringify({ ok: true, via: 'tunnel' }), { status: 200 })
      },
    })

    // Seed fallback tunnel cache (priority 20) via Happy Eyeballs stagger.
    const seedPromise = client.requestPeerJson({
      peer,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
    })
    await vi.advanceTimersByTimeAsync(50)
    await seedPromise
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)?.priority).toBe(20)
    // Upgrade cooldown is seeded from the failover probe so no redundant status probe fires immediately.
    await Promise.resolve()
    await Promise.resolve()
    expect(upgradeProbes).toHaveLength(0)

    // Within throttle window, no upgrade probe fires.
    await vi.advanceTimersByTimeAsync(30_000)
    await client.requestPeerJson({ peer, method: 'GET', pathAndQuery: '/mesh/v1/tasks/models' })
    expect(upgradeProbes).toHaveLength(0)

    // After throttle window with LAN still down, background upgrade probe fails cleanly and preserves tunnel.
    await vi.advanceTimersByTimeAsync(30_000)
    await client.requestPeerJson({ peer, method: 'GET', pathAndQuery: '/mesh/v1/tasks/models' })
    await Promise.resolve()
    await Promise.resolve()
    expect(upgradeProbes).toHaveLength(1)
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)?.priority).toBe(20)

    // After next throttle window with LAN recovered, active request returns immediately while upgrade runs in background.
    lanRecovered = true
    await vi.advanceTimersByTimeAsync(60_000)
    const activeRes = await client.requestPeerJson<{ ok: boolean; via: string }>({
      peer,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
    })
    expect(activeRes).toEqual({ ok: true, status: 200, data: { ok: true, via: 'tunnel' } })
    expect(upgradeProbes).toHaveLength(2)
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)?.priority).toBe(20)

    // Once background probe resolves, preferred endpoint is promoted to LAN (priority 10).
    releaseLanProbe?.()
    await vi.waitFor(() => {
      expect(client.getPreferredEndpointSnapshot(peer.nodeId)).toMatchObject({
        url: 'http://192.168.31.42:57870',
        priority: 10,
      })
    })
    client.close()
  })

  it('MeshNetworkChangeMonitor ignores internal/link-local noise and MeshNodeService invalidates cache + re-probes on network change', async () => {
    const initial: NetworkInterfacesMap = {
      lo0: [makeIface('127.0.0.1', 'IPv4', true), makeIface('::1', 'IPv6', true)],
      awdl0: [makeIface('fe80::1234:5678', 'IPv6', false)],
      en0: [makeIface('10.0.0.5', 'IPv4', false)],
    }
    const noiseOnly: NetworkInterfacesMap = {
      ...initial,
      awdl0: [makeIface('fe80::abcd:ef01', 'IPv6', false)],
      utun9: [makeIface('169.254.12.34', 'IPv4', false)],
    }
    const switchedLan: NetworkInterfacesMap = {
      ...initial,
      en0: [makeIface('192.168.31.10', 'IPv4', false)],
    }
    expect(computeNetworkInterfaceFingerprint(initial)).toBe(computeNetworkInterfaceFingerprint(noiseOnly))
    expect(computeNetworkInterfaceFingerprint(switchedLan)).not.toBe(computeNetworkInterfaceFingerprint(initial))

    vi.useFakeTimers()
    let currentIfaces: NetworkInterfacesMap = initial
    const changes: [string, string][] = []
    const monitor = new MeshNetworkChangeMonitor({
      intervalMs: 4_000,
      getNetworkInterfaces: () => currentIfaces,
      onNetworkChanged: (prev, next) => changes.push([prev, next]),
    })
    monitor.start()
    monitor.start() // idempotent
    currentIfaces = noiseOnly
    await vi.advanceTimersByTimeAsync(4_000)
    expect(changes).toEqual([])
    currentIfaces = switchedLan
    await vi.advanceTimersByTimeAsync(4_000)
    expect(changes).toHaveLength(1)
    monitor.stop()
    monitor.stop() // idempotent
    currentIfaces = initial
    await vi.advanceTimersByTimeAsync(12_000)
    expect(changes).toHaveLength(1)
    vi.useRealTimers()

    // Full MeshNodeService integration with fake fetch & interface change.
    const selfHome = await createTempHome('cx-mesh-net-self-')
    const peerHome = await createTempHome('cx-mesh-net-peer-')
    const selfStore = new MeshIdentityStore(selfHome)
    const selfId = await selfStore.init({ displayName: 'mac' })
    const peerStore = new MeshIdentityStore(peerHome)
    const peerId = await peerStore.init({ meshId: selfId.meshId, displayName: 'dev' })
    const peerClock = new MeshHlcClock(peerId.nodeId)
    const peerDesc: MeshNodeDescriptor = buildMeshNodeDescriptor({
      identity: peerId,
      endpoints: [
        { transport: 'lan-http', url: 'http://192.168.31.42:57870', priority: 10 },
        { transport: 'lan-http', url: 'http://127.0.0.1:51265', priority: 20 },
      ],
      activeSessionCount: 0,
      health: 'healthy',
      hlcClock: peerClock,
    })

    let lanReachable = false
    const dialedUrls: string[] = []
    let serviceIfaces: NetworkInterfacesMap = initial

    const service = new MeshNodeService({
      homeDir: selfHome,
      autoInitIfPresent: true,
      heartbeatIntervalMs: 60_000,
      networkMonitorIntervalMs: 50,
      endpointStaggerMs: 25,
      getNetworkInterfaces: () => serviceIfaces,
      getEndpoints: () => [{ transport: 'lan-http', url: 'http://192.168.31.10:57870', priority: 10 }],
      fetch: async url => {
        dialedUrls.push(url)
        if (url.startsWith('http://192.168.31.42:57870') && !lanReachable) {
          throw new Error('ENETUNREACH')
        }
        const reply: MeshHeartbeatResponse = {
          schemaVersion: MESH_SCHEMA_VERSION,
          ok: true,
          responder: { ...peerDesc, lastSeenHlc: peerClock.now() },
          versionVector: {},
          stateMerkleRoot: peerDesc.observedStateHash,
          knownPeers: [peerDesc],
          revocations: [],
        }
        return new Response(JSON.stringify(reply), { status: 200 })
      },
    })
    closers.push(service)
    await service.start()
    await service.peerRegistry.upsertPeer(peerDesc, { resetHeartbeat: true })

    // Initial tick falls back to tunnel (priority 20).
    await service.triggerHeartbeatTick()
    expect(service.httpClient.getPreferredEndpointSnapshot(peerId.nodeId)).toMatchObject({
      url: 'http://127.0.0.1:51265',
      priority: 20,
    })

    // LAN recovers and OS interfaces switch: monitor invalidates cache and immediately re-probes LAN.
    lanReachable = true
    dialedUrls.length = 0
    serviceIfaces = switchedLan

    await vi.waitFor(() => {
      expect(service.httpClient.getPreferredEndpointSnapshot(peerId.nodeId)).toMatchObject({
        url: 'http://192.168.31.42:57870',
        priority: 10,
      })
    }, { timeout: 2_000 })
    expect(dialedUrls[0]).toBe('http://192.168.31.42:57870/mesh/v1/gossip/heartbeat')

    // Calling notifyNetworkChange() clears cache immediately.
    service.httpClient.invalidatePreferredEndpoints()
    expect(service.httpClient.getPreferredEndpointSnapshot(peerId.nodeId)).toBeUndefined()
  })

  it('requestPeerRaw and openPeerSseStream respect preferred endpoint, avoid mutation double-dispatch, and fail over cleanly', async () => {
    vi.useFakeTimers()
    const auth = makeFakeAuth()
    const peer = makePeer()
    const rawCalls: string[] = []
    let lanRawAborted = false
    let tunnelSseDown = false

    const client = new MeshPeerHttpClient(() => auth, {
      staggerMs: 100,
      priorityUpgradeIntervalMs: 60_000,
      fetch: async (url, init) => {
        rawCalls.push(`${init?.method ?? 'GET'} ${url}`)
        if (url === 'http://192.168.31.42:57870/mesh/v1/status') {
          init?.signal?.addEventListener('abort', () => {
            lanRawAborted = true
          }, { once: true })
          return await makeNeverResolvingAbortable(init?.signal)
        }
        if (url === 'http://127.0.0.1:51265/mesh/v1/status') {
          return new Response('{}', { status: 200 })
        }
        if (url === 'http://127.0.0.1:51265/v1/responses') {
          return new Response(Buffer.from('raw-ok'), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          })
        }
        if (url === 'http://127.0.0.1:51265/mesh/v1/tasks/events') {
          if (tunnelSseDown) throw new Error('ECONNRESET')
          return makeSseResponse(['event: ping\ndata: ok\n\n'])
        }
        if (url === 'http://192.168.31.42:57870/mesh/v1/tasks/events') {
          return makeSseResponse(['event: recovered\ndata: lan\n\n'])
        }
        throw new Error(`Unexpected call: ${url}`)
      },
    })

    // Cold-cache mutating requestPeerRaw probes first and sends POST body exactly once.
    const rawPromise = client.requestPeerRaw({
      peer,
      method: 'POST',
      pathAndQuery: '/v1/responses',
      rawBody: Buffer.from('{"input":"hi"}'),
      contentType: 'application/json',
      timeoutMs: 5_000,
    })
    await vi.advanceTimersByTimeAsync(100)
    const rawRes = await rawPromise
    expect(rawRes.ok).toBe(true)
    expect(Buffer.from(rawRes.body).toString('utf8')).toBe('raw-ok')
    expect(lanRawAborted).toBe(true)
    expect(rawCalls.filter(c => c.endsWith('/v1/responses'))).toEqual([
      'POST http://127.0.0.1:51265/v1/responses',
    ])

    // SSE stream uses cached preferred endpoint (tunnel) directly.
    const frames1: MeshSseFrame[] = []
    const sse1 = await client.openPeerSseStream({
      peer,
      pathAndQuery: '/mesh/v1/tasks/events',
      principalAssertion: makePrincipalAssertion(),
      onFrame: f => frames1.push(f),
    })
    expect(sse1.ok).toBe(true)
    if (sse1.ok) await sse1.subscription.closed
    expect(frames1).toEqual([{ event: 'ping', data: 'ok' }])

    // Preferred tunnel dies -> SSE clears cache and fails over to LAN seamlessly.
    tunnelSseDown = true
    const frames2: MeshSseFrame[] = []
    const sse2 = await client.openPeerSseStream({
      peer,
      pathAndQuery: '/mesh/v1/tasks/events',
      principalAssertion: makePrincipalAssertion(),
      onFrame: f => frames2.push(f),
    })
    expect(sse2.ok).toBe(true)
    if (sse2.ok) await sse2.subscription.closed
    expect(frames2).toEqual([{ event: 'recovered', data: 'lan' }])
    expect(client.getPreferredEndpointSnapshot(peer.nodeId)).toMatchObject({
      url: 'http://192.168.31.42:57870',
      priority: 10,
    })
    client.close()
  })

  it('dropPeerConnections and close abort all in-flight probes and clear all timers synchronously', async () => {
    vi.useFakeTimers()
    const auth = makeFakeAuth()
    const peerA = makePeer('node_111111111111111111111111')
    const peerB = makePeer('node_222222222222222222222222')
    const abortedUrls: string[] = []

    const client = new MeshPeerHttpClient(() => auth, {
      staggerMs: 180,
      fetch: async (url, init) => {
        init?.signal?.addEventListener('abort', () => {
          abortedUrls.push(url)
        }, { once: true })
        return await makeNeverResolvingAbortable(init?.signal)
      },
    })

    const reqA = client.requestPeerJson({
      peer: peerA,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      timeoutMs: 10_000,
    })
    const reqB = client.requestPeerJson({
      peer: peerB,
      method: 'GET',
      pathAndQuery: '/mesh/v1/tasks/models',
      timeoutMs: 10_000,
    })

    // Dropping peerA aborts its LAN probe immediately and cancels its stagger timer before 180ms.
    client.dropPeerConnections(peerA.nodeId)
    expect(abortedUrls).toEqual(['http://192.168.31.42:57870/mesh/v1/tasks/models'])
    expect(await reqA).toMatchObject({ ok: false, status: 503, errorCode: 'PEER_UNREACHABLE' })

    // Closing aborts peerB and leaves zero active timers.
    client.close()
    expect(await reqB).toMatchObject({ ok: false, status: 503, errorCode: 'PEER_UNREACHABLE' })
    expect(vi.getTimerCount()).toBe(0)

    // Also verify dialEndpointsHappyEyeballs skips 503 via caller and cancels late bodies.
    let discarded = false
    const racePromise = dialEndpointsHappyEyeballs<{ body: string }>({
      candidates: [
        { url: 'http://slow', priority: 10 },
        { url: 'http://fast', priority: 20 },
      ],
      staggerMs: 50,
      totalTimeoutMs: 1_000,
      onDiscardValue: () => {
        discarded = true
      },
      dial: async candidate => {
        if (candidate.url === 'http://slow') {
          await new Promise(resolve => setTimeout(resolve, 100))
          return { body: 'late' }
        }
        await new Promise(resolve => setTimeout(resolve, 10))
        return { body: 'fast' }
      },
    })
    await vi.advanceTimersByTimeAsync(60)
    const raceRes = await racePromise
    expect(raceRes.ok).toBe(true)
    if (raceRes.ok) {
      expect(raceRes.baseUrl).toBe('http://fast')
      raceRes.release()
    }
    await vi.advanceTimersByTimeAsync(100)
    expect(discarded).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})
