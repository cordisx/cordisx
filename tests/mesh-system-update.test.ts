import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  handleMeshSystemUpdateLocalManagerRoutes,
  handleMeshSystemUpdatePeerRoutes,
  isNewerSemver,
  MeshFleetUpdateCoordinator,
  type MeshSystemUpdateExecutor,
  MeshSystemUpdateManager,
  validateMeshSystemUpdateRequest,
} from '../packages/cli/src/mesh/index.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from '../packages/cli/src/mesh/node-service.js'
import { MeshPeerRegistry } from '../packages/cli/src/mesh/peer-registry.js'

const tempDirs: string[] = []

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-mesh-update-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function mockResponse() {
  let statusCode = 0
  let bodyText = ''
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(status: number) {
      statusCode = status
      res.headersSent = true
    },
    end(chunk?: string | Buffer) {
      if (chunk) bodyText += chunk.toString()
      res.writableEnded = true
    },
  } as unknown as ServerResponse
  return {
    res,
    get status() {
      return statusCode
    },
    json() {
      return bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
    },
  }
}

function makeFakeExecutor(overrides: Partial<MeshSystemUpdateExecutor> = {}): MeshSystemUpdateExecutor {
  return {
    resolveLatestHostVersion: vi.fn(async () => '1.3.7'),
    listPlugins: vi.fn(async () => [{ id: 'conversations', version: '1.2.5', enabled: true }]),
    updatePlugin: vi.fn(async () => ({ nextVersion: '1.2.6' })),
    installHostVersion: vi.fn(async (version: string) => ({ binPath: `/tmp/versions/${version}/cordisx` })),
    scheduleServiceRestart: vi.fn(async () => true),
    ...overrides,
  }
}

async function waitForJob(manager: MeshSystemUpdateManager, jobId: string) {
  for (let i = 0; i < 50; i += 1) {
    const job = manager.getJob(jobId)
    if (job && (job.phase === 'completed' || job.phase === 'failed')) return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return manager.getJob(jobId)
}

describe('mesh system update validation & semver', () => {
  it('validates update requests and rejects empty or unsafe inputs', () => {
    expect(validateMeshSystemUpdateRequest({})).toEqual({ ok: false, reason: 'empty-update-request' })
    expect(validateMeshSystemUpdateRequest({ updateHost: true, hostVersion: '1.3.7;rm -rf /' })).toEqual({
      ok: false,
      reason: 'invalid-host-version',
    })
    expect(validateMeshSystemUpdateRequest({ updatePlugins: ['../evil'] })).toEqual({
      ok: false,
      reason: 'invalid-plugin-id',
    })
    expect(validateMeshSystemUpdateRequest({
      updateHost: true,
      hostVersion: '1.3.7',
      updatePlugins: ['conversations', 'conversations'],
      restartService: true,
    })).toEqual({
      ok: true,
      request: {
        updateHost: true,
        hostVersion: '1.3.7',
        updatePlugins: ['conversations'],
        restartService: true,
      },
    })
  })

  it('compares semver versions accurately including prereleases', () => {
    expect(isNewerSemver('1.3.7', '1.3.6')).toBe(true)
    expect(isNewerSemver('1.3.6', '1.3.7')).toBe(false)
    expect(isNewerSemver('1.3.6', '1.3.6')).toBe(false)
    expect(isNewerSemver('1.3.7', '1.3.7-beta.1')).toBe(true)
    expect(isNewerSemver('1.3.7-beta.1', '1.3.7')).toBe(false)
  })
})

describe('MeshSystemUpdateManager', () => {
  it('runs host + plugin updates, schedules detached restart, and persists lastJob', async () => {
    const homeDir = await makeTempHome()
    const executor = makeFakeExecutor()
    const manager = new MeshSystemUpdateManager({
      homeDir,
      currentHostVersion: '1.3.6',
      getIdentity: () => ({
        nodeId: 'node_111111111111111111111111',
        displayName: 'local-mac',
        platform: 'darwin-arm64',
      }),
      executor,
    })
    const started = manager.startUpdate({ updateHost: true, updatePlugins: ['conversations'], restartService: true })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const conflict = manager.startUpdate({ updateHost: true })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.status).toBe(409)

    const done = await waitForJob(manager, started.job.jobId)
    expect(done?.phase).toBe('completed')
    expect(done?.hostStatus).toBe('updated')
    expect(done?.targetHostVersion).toBe('1.3.7')
    expect(done?.plugins).toEqual([
      { id: 'conversations', previousVersion: '1.2.5', nextVersion: '1.2.6', status: 'updated' },
    ])
    expect(done?.restartScheduled).toBe(true)
    expect(executor.installHostVersion).toHaveBeenCalledWith('1.3.7')
    expect(executor.scheduleServiceRestart).toHaveBeenCalledTimes(1)

    const status = await manager.getStatus()
    expect(status.activeJob).toBeNull()
    expect(status.lastJob?.jobId).toBe(started.job.jobId)
  })

  it('skips host install when already on latest version', async () => {
    const homeDir = await makeTempHome()
    const executor = makeFakeExecutor({
      resolveLatestHostVersion: vi.fn(async () => '1.3.6'),
    })
    const manager = new MeshSystemUpdateManager({
      homeDir,
      currentHostVersion: '1.3.6',
      getIdentity: () => ({
        nodeId: 'node_111111111111111111111111',
        displayName: 'local-mac',
        platform: 'darwin-arm64',
      }),
      executor,
    })
    const started = manager.startUpdate({ updateHost: true, restartService: true })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const done = await waitForJob(manager, started.job.jobId)
    expect(done?.phase).toBe('completed')
    expect(done?.hostStatus).toBe('up-to-date')
    expect(executor.installHostVersion).not.toHaveBeenCalled()
    expect(executor.scheduleServiceRestart).not.toHaveBeenCalled()
  })
})

describe('Mesh system update HTTP routes RBAC & edge control', () => {
  it('enforces inbound.manage on peer POST /mesh/v1/system/update', async () => {
    const homeDir = await makeTempHome()
    const registry = new MeshPeerRegistry(homeDir)
    vi.spyOn(registry, 'getLinkPolicySync').mockReturnValue({
      zoneId: 'zone:work',
      controlDirection: 'observe-only',
      exportScopes: ['zone:work'],
      relayMembership: true,
    })
    const manager = new MeshSystemUpdateManager({
      homeDir,
      currentHostVersion: '1.3.6',
      getIdentity: () => ({ nodeId: 'node_111111111111111111111111', displayName: 'self', platform: 'darwin-arm64' }),
      executor: makeFakeExecutor(),
    })
    const mockService = { systemUpdate: manager } as unknown as MeshNodeService
    const verified = {
      senderNodeId: 'node_222222222222222222222222',
      registry,
    } as unknown as VerifiedInboundMeshRequest

    const mockRes = mockResponse()
    const handled = await handleMeshSystemUpdatePeerRoutes({
      request: new EventEmitter() as IncomingMessage,
      response: mockRes.res,
      url: new URL('http://mesh.local/mesh/v1/system/update'),
      method: 'POST',
      parsedBody: { updateHost: true },
      verified,
      service: mockService,
    })
    expect(handled).toBe(true)
    expect(mockRes.status).toBe(403)
    expect(mockRes.json().error).toBe('FORBIDDEN')
  })

  it('denies guest & non-admin principals on local /api/mesh/updates/*', async () => {
    const mockService = {} as unknown as MeshNodeService
    const r1 = mockResponse()
    await handleMeshSystemUpdateLocalManagerRoutes({
      method: 'GET',
      pathname: '/api/mesh/updates/status',
      principal: { kind: 'guest', accountId: 'g1', role: 'guest', displayName: 'Guest' },
      response: r1.res,
      service: mockService,
    })
    expect(r1.status).toBe(403)

    const r2 = mockResponse()
    await handleMeshSystemUpdateLocalManagerRoutes({
      method: 'POST',
      pathname: '/api/mesh/updates/run',
      body: { nodeIds: ['node_111111111111111111111111'], updateHost: true },
      principal: { kind: 'member', accountId: 'u1', role: 'member', displayName: 'Member' },
      canManageMesh: false,
      response: r2.res,
      service: mockService,
    })
    expect(r2.status).toBe(403)
  })
})

describe('MeshFleetUpdateCoordinator', () => {
  it('dispatches remotes concurrently before self, flags 404 older peers, and tolerates restarting drop', async () => {
    const homeDir = await makeTempHome()
    const order: string[] = []
    const selfId = 'node_111111111111111111111111'
    const peerOkId = 'node_222222222222222222222222'
    const peerOldId = 'node_333333333333333333333333'
    const peerOfflineId = 'node_444444444444444444444444'

    const manager = new MeshSystemUpdateManager({
      homeDir,
      currentHostVersion: '1.3.6',
      getIdentity: () => ({ nodeId: selfId, displayName: 'self-mac', platform: 'darwin-arm64' }),
      executor: makeFakeExecutor({
        installHostVersion: vi.fn(async (version: string) => {
          order.push('self-install')
          return { binPath: `/tmp/${version}` }
        }),
      }),
    })
    const coordinator = new MeshFleetUpdateCoordinator()

    const mockHttp = {
      requestPeerJson: vi.fn(async ({ peer, method, pathAndQuery }: {
        peer: { nodeId: string }
        method: string
        pathAndQuery: string
      }) => {
        if (method === 'GET' && pathAndQuery === '/mesh/v1/system/update-status') {
          if (peer.nodeId === peerOldId) return { ok: false, status: 404, errorCode: 'NOT_FOUND' }
          return {
            ok: true,
            status: 200,
            data: {
              nodeId: peer.nodeId,
              displayName: 'peer-ok',
              isSelf: false,
              health: 'healthy',
              cordisxVersion: '1.3.6',
              platform: 'linux-x64',
              updateSupported: true,
              plugins: [],
            },
          }
        }
        if (method === 'POST' && pathAndQuery === '/mesh/v1/system/update') {
          order.push(`remote-post:${peer.nodeId}`)
          if (peer.nodeId === peerOldId) return { ok: false, status: 404, errorCode: 'NOT_FOUND' }
          return {
            ok: true,
            status: 202,
            data: {
              ok: true,
              job: {
                jobId: 'upd_remote001',
                nodeId: peer.nodeId,
                displayName: 'peer-ok',
                phase: 'restarting',
                startedAtMs: Date.now(),
                updatedAtMs: Date.now(),
                currentHostVersion: '1.3.6',
                targetHostVersion: '1.3.7',
                plugins: [],
                restartScheduled: true,
              },
            },
          }
        }
        throw new Error('ECONNRESET')
      }),
    }

    const fakeService = {
      systemUpdate: manager,
      httpClient: mockHttp,
      getStatus: vi.fn(async () => ({
        self: {
          nodeId: selfId,
          displayName: 'self-mac',
          cordisxVersion: '1.3.6',
          health: 'healthy',
          capabilities: { os: 'darwin', arch: 'arm64' },
        },
        peers: [
          {
            nodeId: peerOkId,
            displayName: 'peer-ok',
            cordisxVersion: '1.3.6',
            health: 'healthy',
            capabilities: { os: 'linux', arch: 'x64' },
          },
          {
            nodeId: peerOldId,
            displayName: 'peer-old',
            cordisxVersion: '1.3.5',
            health: 'healthy',
            capabilities: { os: 'darwin', arch: 'arm64' },
          },
          {
            nodeId: peerOfflineId,
            displayName: 'peer-off',
            cordisxVersion: '1.3.5',
            health: 'offline',
            capabilities: { os: 'win32', arch: 'x64' },
          },
        ],
      })),
    } as unknown as MeshNodeService

    const fleetStatus = await coordinator.getFleetStatus(fakeService)
    expect(fleetStatus.nodes.find(n => n.nodeId === peerOldId)?.unsupportedReason).toBe('peer-upgrade-required')
    expect(fleetStatus.nodes.find(n => n.nodeId === peerOfflineId)?.unsupportedReason).toBe('peer-offline')
    expect(fleetStatus.nodes.find(n => n.nodeId === peerOkId)?.updateSupported).toBe(true)

    const started = await coordinator.startBatch(fakeService, {
      nodeIds: [selfId, peerOkId, peerOldId, peerOfflineId],
      request: { updateHost: true, restartService: true },
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect(order[0]).toBe(`remote-post:${peerOkId}`)
    expect(order[1]).toBe(`remote-post:${peerOldId}`)
    expect(started.batch.nodes.find(n => n.nodeId === peerOldId)?.error).toBe('peer-upgrade-required')
    expect(started.batch.nodes.find(n => n.nodeId === peerOfflineId)?.error).toBe('peer-offline')

    const polled = await coordinator.getBatch(fakeService, started.batch.batchId)
    expect(polled?.nodes.find(n => n.nodeId === peerOkId)?.phase).toBe('restarting')
  })
})
