import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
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
import {
  buildUpdatedPath,
  createDefaultMeshSystemUpdateExecutor,
  DEFAULT_NPMJS_REGISTRY,
  isRegistrySyncTargetError,
  syncManagedCordisxSymlinks,
} from '../packages/cli/src/mesh/system-update-executor.js'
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

  it('retries update-status once on transient 503 and does not retry 404', async () => {
    const homeDir = await makeTempHome()
    const selfId = 'node_111111111111111111111111'
    const peerRetryId = 'node_222222222222222222222222'
    const peerOldId = 'node_333333333333333333333333'
    const counts = new Map<string, number>()

    const manager = new MeshSystemUpdateManager({
      homeDir,
      currentHostVersion: '1.3.11',
      getIdentity: () => ({ nodeId: selfId, displayName: 'self-mac', platform: 'darwin-arm64' }),
      executor: makeFakeExecutor(),
    })
    const coordinator = new MeshFleetUpdateCoordinator()
    const mockHttp = {
      requestPeerJson: vi.fn(async ({ peer }: { peer: { nodeId: string } }) => {
        const next = (counts.get(peer.nodeId) ?? 0) + 1
        counts.set(peer.nodeId, next)
        if (peer.nodeId === peerOldId) return { ok: false, status: 404, errorCode: 'NOT_FOUND' }
        if (peer.nodeId === peerRetryId && next === 1) {
          return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE' }
        }
        return {
          ok: true,
          status: 200,
          data: {
            nodeId: peer.nodeId,
            displayName: 'peer-retry',
            isSelf: false,
            health: 'healthy',
            cordisxVersion: '1.3.11',
            platform: 'linux-x64',
            updateSupported: true,
            plugins: [],
          },
        }
      }),
    }
    const fakeService = {
      systemUpdate: manager,
      httpClient: mockHttp,
      getStatus: vi.fn(async () => ({
        self: {
          nodeId: selfId,
          displayName: 'self-mac',
          cordisxVersion: '1.3.11',
          health: 'healthy',
          capabilities: { os: 'darwin', arch: 'arm64' },
        },
        peers: [
          {
            nodeId: peerRetryId,
            displayName: 'peer-retry',
            cordisxVersion: '1.3.11',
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
        ],
      })),
    } as unknown as MeshNodeService

    const fleetStatus = await coordinator.getFleetStatus(fakeService)
    expect(fleetStatus.nodes.find(n => n.nodeId === peerRetryId)?.updateSupported).toBe(true)
    expect(fleetStatus.nodes.find(n => n.nodeId === peerOldId)?.unsupportedReason).toBe('peer-upgrade-required')
    expect(counts.get(peerRetryId)).toBe(2)
    expect(counts.get(peerOldId)).toBe(1)
  })
})

describe('MeshSystemUpdateManager plugins cache & single-flight', () => {
  it('coalesces concurrent getStatus calls, caches within TTL, and invalidates after update', async () => {
    const homeDir = await makeTempHome()
    let nowMs = 1_000
    let resolveList: ((plugins: readonly { id: string; version: string; enabled: boolean }[]) => void) | undefined
    const listPlugins = vi.fn(
      () =>
        new Promise<readonly { id: string; version: string; enabled: boolean }[]>(resolve => {
          resolveList = resolve
        }),
    )
    const manager = new MeshSystemUpdateManager({
      homeDir,
      currentHostVersion: '1.3.11',
      getIdentity: () => ({ nodeId: 'node_111111111111111111111111', displayName: 'self', platform: 'darwin-arm64' }),
      now: () => nowMs,
      executor: makeFakeExecutor({ listPlugins }),
    })

    const p1 = manager.getStatus()
    const p2 = manager.getStatus()
    expect(listPlugins).toHaveBeenCalledTimes(1)
    resolveList?.([{ id: 'conversations', version: '1.2.8', enabled: true }])
    const [s1, s2] = await Promise.all([p1, p2])
    expect(s1.plugins).toEqual([{ id: 'conversations', version: '1.2.8', enabled: true }])
    expect(s2.plugins).toEqual([{ id: 'conversations', version: '1.2.8', enabled: true }])

    // Within 30s TTL: cache hit, no extra listPlugins call.
    nowMs += 10_000
    await manager.getStatus()
    expect(listPlugins).toHaveBeenCalledTimes(1)

    // After update completes: cache is invalidated.
    const started = manager.startUpdate({ updateHost: true, restartService: false })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await waitForJob(manager, started.job.jobId)

    listPlugins.mockImplementationOnce(async () => [{ id: 'conversations', version: '1.2.9', enabled: true }])
    const afterUpdate = await manager.getStatus()
    expect(listPlugins).toHaveBeenCalledTimes(2)
    expect(afterUpdate.plugins).toEqual([{ id: 'conversations', version: '1.2.9', enabled: true }])
  })
})

describe('system-update-executor helpers & hardening', () => {
  it('prepends execPath directory and extraDirs without duplicating PATH entries', () => {
    const execPath = path.join(path.sep, 'opt', 'node', 'bin', 'node')
    const extraDir = path.join(path.sep, 'home', 'u', '.local', 'bin')
    const current = [extraDir, path.join(path.sep, 'usr', 'bin'), path.join(path.sep, 'opt', 'node', 'bin')].join(
      path.delimiter,
    )
    expect(buildUpdatedPath(current, execPath, [extraDir])).toBe(
      [path.join(path.sep, 'opt', 'node', 'bin'), extraDir, path.join(path.sep, 'usr', 'bin')].join(path.delimiter),
    )
  })

  it('detects registry lag / ETARGET errors accurately', () => {
    expect(isRegistrySyncTargetError(new Error('npm error code ETARGET'))).toBe(true)
    expect(isRegistrySyncTargetError({ stderr: 'No matching version found for @cordisx/protocol@^1.1.0' })).toBe(true)
    expect(isRegistrySyncTargetError({ message: '404 Not Found - GET https://bnpm.byted.org/foo' })).toBe(true)
    expect(isRegistrySyncTargetError(new Error('ECONNRESET'))).toBe(false)
  })

  it('syncs managed primary and secondary symlinks without creating absent or clobbering unmanaged links', async () => {
    const root = await makeTempHome()
    const newBin = path.join(root, 'cordisx-versions', '1.3.11', 'node_modules', '.bin', 'cordisx')
    const oldBin = path.join(root, 'cordisx-versions', '1.3.10', 'node_modules', '.bin', 'cordisx')
    await mkdir(path.dirname(newBin), { recursive: true })
    await mkdir(path.dirname(oldBin), { recursive: true })
    await writeFile(newBin, '#!/bin/sh\n', 'utf8')
    await writeFile(oldBin, '#!/bin/sh\n', 'utf8')

    const primaryMissing = path.join(root, 'local-bin', 'cordisx')
    const secondaryManaged = path.join(root, 'homebrew-bin', 'cordisx')
    const secondaryAbsent = path.join(root, 'absent-bin', 'cordisx')
    const secondaryUnmanaged = path.join(root, 'unmanaged-bin', 'cordisx')
    await mkdir(path.dirname(secondaryManaged), { recursive: true })
    await mkdir(path.dirname(secondaryUnmanaged), { recursive: true })
    await symlink(oldBin, secondaryManaged)
    await symlink(path.join(root, 'custom', 'cordisx'), secondaryUnmanaged)

    const res = await syncManagedCordisxSymlinks(newBin, {
      primaryLink: primaryMissing,
      secondaryLinks: [secondaryManaged, secondaryAbsent, secondaryUnmanaged],
    })
    expect(res.updated).toEqual([primaryMissing, secondaryManaged])
    expect(res.skipped).toEqual([secondaryAbsent, secondaryUnmanaged])
    expect(await readlink(primaryMissing)).toBe(newBin)
    expect(await readlink(secondaryManaged)).toBe(newBin)
    expect(await readlink(secondaryUnmanaged)).toBe(path.join(root, 'custom', 'cordisx'))
    await expect(readlink(secondaryAbsent)).rejects.toThrow()
  })

  it('retries npm install with npmjs registry on ETARGET and verifies installed version', async () => {
    const root = await makeTempHome()
    const versionsRoot = path.join(root, 'cordisx-versions')
    const primaryLink = path.join(root, '.local', 'bin', 'cordisx')
    const calls: string[][] = []

    const execFileImpl = vi.fn(async (_file: string, args: readonly string[]) => {
      calls.push([...args])
      if (calls.length === 1) {
        const err = Object.assign(new Error('npm error code ETARGET'), {
          stderr: 'No matching version found for @cordisx/protocol@^1.1.0.',
        })
        throw err
      }
      const targetDir = path.join(versionsRoot, '1.3.12')
      const binPath = path.join(targetDir, 'node_modules', '.bin', 'cordisx')
      const pkgPath = path.join(targetDir, 'node_modules', 'cordisx', 'package.json')
      await mkdir(path.dirname(binPath), { recursive: true })
      await mkdir(path.dirname(pkgPath), { recursive: true })
      await writeFile(binPath, '#!/bin/sh\n', 'utf8')
      await writeFile(pkgPath, JSON.stringify({ version: '1.3.12' }), 'utf8')
      return { stdout: 'added 1 package' }
    })

    const executor = createDefaultMeshSystemUpdateExecutor(root, {
      versionsRoot,
      primaryLink,
      secondaryLinks: [],
      execFileImpl,
    })
    const installed = await executor.installHostVersion('1.3.12')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain(`--registry=${DEFAULT_NPMJS_REGISTRY}`)
    expect(installed.binPath).toBe(path.join(versionsRoot, '1.3.12', 'node_modules', '.bin', 'cordisx'))
    expect(await readlink(primaryLink)).toBe(installed.binPath)
  })

  it('writes last-restart.log on success and invokes fallback start when primary restart fails', async () => {
    const root = await makeTempHome()
    const logPath = path.join(root, 'mesh', 'last-restart.log')
    const markerOk = path.join(root, 'ok-marker.txt')
    const markerFallback = path.join(root, 'fallback-marker.txt')

    // Case 1: primary succeeds.
    const okBin = path.join(root, 'v-ok', 'node_modules', '.bin', 'cordisx')
    const okCli = path.join(root, 'v-ok', 'node_modules', 'cordisx', 'dist', 'src', 'cli.js')
    await mkdir(path.dirname(okBin), { recursive: true })
    await mkdir(path.dirname(okCli), { recursive: true })
    await writeFile(okBin, '', 'utf8')
    await writeFile(
      okCli,
      `require("node:fs").writeFileSync(${JSON.stringify(markerOk)}, process.argv.slice(2).join(" "));\n`,
      'utf8',
    )
    const okExecutor = createDefaultMeshSystemUpdateExecutor(root, {
      delayMs: 20,
      currentCliEntry: okCli,
    })
    expect(await okExecutor.scheduleServiceRestart(okBin)).toBe(true)
    for (let i = 0; i < 40; i += 1) {
      try {
        const log = await readFile(logPath, 'utf8')
        if (log.includes('status=0')) break
      } catch {
        // Wait for detached script.
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(await readFile(markerOk, 'utf8')).toBe('restart --mode service')
    expect(await readFile(logPath, 'utf8')).toContain('primary:')
    expect(await readFile(logPath, 'utf8')).toContain('status=0')

    // Case 2: primary exits non-zero, fallback starts previous CLI.
    const failBin = path.join(root, 'v-fail', 'node_modules', '.bin', 'cordisx')
    const failCli = path.join(root, 'v-fail', 'node_modules', 'cordisx', 'dist', 'src', 'cli.js')
    const prevCli = path.join(root, 'v-prev', 'node_modules', 'cordisx', 'dist', 'src', 'cli.js')
    await mkdir(path.dirname(failBin), { recursive: true })
    await mkdir(path.dirname(failCli), { recursive: true })
    await mkdir(path.dirname(prevCli), { recursive: true })
    await writeFile(failBin, '', 'utf8')
    await writeFile(failCli, 'console.error("boom"); process.exit(2);\n', 'utf8')
    await writeFile(
      prevCli,
      `require("node:fs").writeFileSync(${JSON.stringify(markerFallback)}, process.argv.slice(2).join(" "));\n`,
      'utf8',
    )
    const fbExecutor = createDefaultMeshSystemUpdateExecutor(root, {
      delayMs: 20,
      currentCliEntry: prevCli,
    })
    expect(await fbExecutor.scheduleServiceRestart(failBin)).toBe(true)
    for (let i = 0; i < 40; i += 1) {
      try {
        const log = await readFile(logPath, 'utf8')
        if (log.includes('fallback:')) break
      } catch {
        // Wait for detached script.
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(await readFile(markerFallback, 'utf8')).toBe('start --mode service')
    const fbLog = await readFile(logPath, 'utf8')
    expect(fbLog).toContain('status=2')
    expect(fbLog).toContain('stderr: boom')
    expect(fbLog).toContain('fallback:')
  })
})
