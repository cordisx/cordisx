import { createServer, type Server, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { handleMeshDiscoveryLocalManagerRoutes } from '../packages/cli/src/manager-web-mesh-discovery-routes.js'
import { generateMeshKeypair } from '../packages/cli/src/mesh/crypto.js'
import { handleMeshPeerHttpRoutes } from '../packages/cli/src/mesh/http-routes.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import { MESH_DEFAULT_ZONE_ID } from '../packages/cli/src/mesh/protocol-v1.js'
import {
  clearSshDiscoveryCache,
  discoverSshMeshCandidates,
  enableSshDiscoveredMeshHost,
  matchesIgnoredSshHost,
  MeshSshDiscoverySettingsStore,
  parseRemoteCordisxProbeInstances,
  parseSshIgnoredHostsInput,
  parseSshProbePortsInput,
  parseSshProbeTimeoutMsInput,
  probeHttpMeshPort,
  REMOTE_CORDISX_BASE_PROBE_SCRIPT,
  REMOTE_CORDISX_PROBE_SCRIPT,
  type RemoteSshInviteRunner,
  SshDiscoveryError,
  type SshProbeRunner,
} from '../packages/cli/src/mesh/ssh-discovery.js'

const tempDirs: string[] = []
const activeServers: Server[] = []
const activeServices: MeshNodeService[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMockResponse() {
  let statusCode = 200
  let body = ''
  const headers: Record<string, string> = {}
  const response = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      if (hdrs) Object.assign(headers, hdrs)
      return response
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += chunk.toString()
    },
  } as unknown as ServerResponse
  return {
    response,
    getStatus: () => statusCode,
    getJson: () => JSON.parse(body) as Record<string, unknown>,
  }
}

async function startMeshHttpServer(
  service: MeshNodeService,
): Promise<{ readonly server: Server; readonly port: number }> {
  const server = createServer((req, res) => {
    void handleMeshPeerHttpRoutes({ request: req, response: res, service }).then(handled => {
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
      }
    })
  })
  activeServers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  return { server, port: addr.port }
}

function makeInstanceBlock(input: {
  readonly home: string
  readonly label: string
  readonly nodePath: string
  readonly cliPath: string
  readonly webPort: number
  readonly version?: string
  readonly meshId?: string
  readonly nodeId?: string
  readonly publicKey?: string
  readonly displayName?: string
}): string {
  const svcJson = JSON.stringify({
    status: 'ready',
    mode: 'service',
    version: input.version ?? '1.3.2',
    webOrigin: `http://127.0.0.1:${input.webPort}`,
  })
  const meshJson = input.nodeId && input.publicKey
    ? JSON.stringify({
      ok: true,
      ...(input.meshId ? { meshId: input.meshId } : {}),
      self: {
        nodeId: input.nodeId,
        ...(input.meshId ? { meshId: input.meshId } : {}),
        displayName: input.displayName ?? input.label,
        publicKey: input.publicKey,
        cordisxVersion: input.version ?? '1.3.2',
        capabilities: { os: 'linux', arch: 'x64' },
      },
    })
    : ''
  return [
    '__CX_INST_START__',
    `__CX_INST_HOME__=${input.home}`,
    `__CX_INST_LABEL__=${input.label}`,
    `__CX_INST_NODE__=${input.nodePath}`,
    `__CX_INST_CLI__=${input.cliPath}`,
    '__CX_INST_SVC_START__',
    svcJson,
    '__CX_INST_SVC_END__',
    '__CX_INST_MESH_START__',
    meshJson,
    '__CX_INST_MESH_END__',
    '__CX_INST_END__',
  ].join('\n')
}

afterEach(async () => {
  clearSshDiscoveryCache()
  while (activeServices.length > 0) {
    await activeServices.pop()!.close()
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Multi-port custom probe configuration & persistence', () => {
  it('parses, validates, deduplicates, and persists probePorts across store reloads and HTTP routes', async () => {
    expect(parseSshProbePortsInput('19646, 25978 36568; 33210、25978')).toEqual({
      ok: true,
      ports: [19646, 25978, 36568, 33210],
    })
    expect(parseSshProbePortsInput([19646, '25978', 19646])).toEqual({
      ok: true,
      ports: [19646, 25978],
    })
    expect(parseSshProbePortsInput('')).toEqual({ ok: true, ports: [] })
    expect(parseSshProbePortsInput('0').ok).toBe(false)
    expect(parseSshProbePortsInput('65536').ok).toBe(false)
    expect(parseSshProbePortsInput('19646, abc').ok).toBe(false)
    expect(parseSshProbePortsInput(Array.from({ length: 33 }, (_, i) => 10_000 + i)).ok).toBe(false)

    const cordisxHome = await makeTempDir('cx-probe-ports-store-')
    const store = new MeshSshDiscoverySettingsStore(cordisxHome)
    expect((await store.load()).probePorts).toEqual([])
    await store.save([19646, 25978, 36568, 33210, 19646])
    const reloaded = await new MeshSshDiscoverySettingsStore(cordisxHome).load()
    expect(reloaded.probePorts).toEqual([19646, 25978, 36568, 33210])

    // Verify GET/PUT /api/mesh/discovery/ssh/settings & GET /api/mesh/discovery/ssh integration
    const homeDir = await makeTempDir('cx-settings-route-home-')
    const sshDir = path.join(homeDir, '.ssh')
    await mkdir(sshDir, { recursive: true })
    await writeFile(path.join(sshDir, 'config'), 'Host dev\n  HostName 10.37.51.228\n  User alice\n', 'utf8')

    const service = new MeshNodeService({ homeDir: cordisxHome, autoInitIfPresent: false })
    activeServices.push(service)
    await service.init({ displayName: 'Local Mac' })
    const adminPrincipal = { mode: 'owner', accountId: 'local-owner', role: 'admin' } as unknown as ManagerPrincipal

    const badPut = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'PUT',
      pathname: '/api/mesh/discovery/ssh/settings',
      body: { probePorts: [19646, 99999] },
      principal: adminPrincipal,
      canManageMesh: true,
      response: badPut.response,
      service,
    })
    expect(badPut.getStatus()).toBe(400)
    expect(badPut.getJson().error).toBe('INVALID_PROBE_PORTS')

    const okPut = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'PUT',
      pathname: '/api/mesh/discovery/ssh/settings',
      body: { probePorts: [19646, 25978, 33210] },
      principal: adminPrincipal,
      canManageMesh: true,
      response: okPut.response,
      service,
    })
    expect(okPut.getStatus()).toBe(200)
    expect(okPut.getJson().probePorts).toEqual([19646, 25978, 33210])

    const okGet = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'GET',
      pathname: '/api/mesh/discovery/ssh/settings',
      principal: adminPrincipal,
      canManageMesh: true,
      response: okGet.response,
      service,
    })
    expect(okGet.getStatus()).toBe(200)
    expect(okGet.getJson().probePorts).toEqual([19646, 25978, 33210])

    const probedHttpPorts: number[] = []
    const discoveryGet = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'GET',
      pathname: '/api/mesh/discovery/ssh',
      principal: adminPrincipal,
      canManageMesh: true,
      response: discoveryGet.response,
      service,
      discoveryDeps: {
        homeDir,
        runSshProbe: async () => ({
          exitCode: 0,
          stdout: '__CX_OS__=Linux\n__CX_ARCH__=x86_64\n__CX_HOST__=dev\n__CX_BIN__=\n',
          stderr: '',
        }),
        probeHttpPort: async ({ hostName, port }) => {
          probedHttpPorts.push(port)
          return {
            hostName,
            port,
            endpointUrl: `http://${hostName}:${port}`,
            reachable: port === 33210,
            verified: port === 33210,
            probeDurationMs: 12,
          }
        },
      },
    })
    expect(discoveryGet.getStatus()).toBe(200)
    const body = discoveryGet.getJson() as {
      probePorts: readonly number[]
      candidates: readonly { candidateId: string; servicePort?: number; pairingMode: string }[]
    }
    expect(body.probePorts).toEqual([19646, 25978, 33210])
    expect(probedHttpPorts.sort((a, b) => a - b)).toEqual([19646, 25978, 33210])
    expect(body.candidates).toHaveLength(1)
    expect(body.candidates[0]).toMatchObject({
      candidateId: 'dev:33210',
      servicePort: 33210,
      pairingMode: 'invite-required',
    })
  })
})

describe('Multi-instance SSH discovery & HTTP port probe deduplication', () => {
  it('discovers 3 systemd/process instances + 1 cross-user HTTP-only instance on a single SSH host without PATH cordisx', async () => {
    const key1 = generateMeshKeypair()
    const key2 = generateMeshKeypair()
    const key3 = generateMeshKeypair()

    const stdout = [
      '__CX_OS__=Linux',
      '__CX_ARCH__=x86_64',
      '__CX_HOST__=dev-box',
      '__CX_BIN__=',
      makeInstanceBlock({
        home: '/home/feng/.cordisx-miniapp-dev',
        label: 'cordisx-miniapp-dev',
        nodePath: '/home/feng/runtime/1.3.2/bin/node',
        cliPath: '/home/feng/runtime/1.3.2/cli.js',
        webPort: 19646,
        nodeId: key1.nodeId,
        publicKey: key1.publicKey,
        displayName: 'gear-dev',
      }),
      makeInstanceBlock({
        home: '/home/feng/.cordisx-work',
        label: 'cordisx-work',
        nodePath: '/home/feng/runtime/1.3.2/bin/node',
        cliPath: '/home/feng/runtime/1.3.2/cli.js',
        webPort: 25978,
        nodeId: key2.nodeId,
        publicKey: key2.publicKey,
        displayName: 'work-agent',
      }),
      makeInstanceBlock({
        home: '/home/feng/.cordisx-sanjie',
        label: 'cordisx-sanjie',
        nodePath: '/home/feng/runtime/1.3.2/bin/node',
        cliPath: '/home/feng/runtime/1.3.2/cli.js',
        webPort: 36568,
        nodeId: key3.nodeId,
        publicKey: key3.publicKey,
        displayName: 'sanjie',
      }),
    ].join('\n')

    const parsed = parseRemoteCordisxProbeInstances('dev', { exitCode: 0, stdout, stderr: '' }, 85, '10.37.51.228')
    expect(parsed).toHaveLength(3)
    expect(parsed.map(p => p.webPort)).toEqual([19646, 25978, 36568])
    expect(parsed.map(p => p.instanceLabel)).toEqual(['cordisx-miniapp-dev', 'cordisx-work', 'cordisx-sanjie'])
    expect(parsed.every(p => p.verified && p.discoverySource === 'ssh-process')).toBe(true)

    const homeDir = await makeTempDir('cx-multi-inst-home-')
    const sshDir = path.join(homeDir, '.ssh')
    await mkdir(sshDir, { recursive: true })
    await writeFile(path.join(sshDir, 'config'), 'Host dev\n  HostName 10.37.51.228\n  User feng\n', 'utf8')

    const result = await discoverSshMeshCandidates({
      homeDir,
      probePorts: [19646, 25978, 36568, 33210],
      runSshProbe: async () => ({ exitCode: 0, stdout, stderr: '' }),
      probeHttpPort: async ({ hostName, port }) => ({
        hostName,
        port,
        endpointUrl: `http://${hostName}:${port}`,
        reachable: true,
        verified: true,
        probeDurationMs: 10,
      }),
    })

    // 3 SSH-process instances (deduped against HTTP probes on 19646/25978/36568) + 1 cross-user HTTP-only on 33210!
    expect(result.candidates).toHaveLength(4)
    const sshAuto = result.candidates.filter(c => c.pairingMode === 'ssh-auto')
    const inviteOnly = result.candidates.filter(c => c.pairingMode === 'invite-required')
    expect(sshAuto.map(c => c.servicePort)).toEqual([19646, 25978, 36568])
    expect(sshAuto.every(c => c.enableable && c.probe.httpReachable === true)).toBe(true)
    expect(inviteOnly).toHaveLength(1)
    expect(inviteOnly[0]).toMatchObject({
      candidateId: 'dev:33210',
      hostAlias: 'dev',
      servicePort: 33210,
      endpointUrl: 'http://10.37.51.228:33210',
      discoverySource: 'http-probe',
      pairingMode: 'invite-required',
      enableable: false,
      alreadyConnected: false,
    })
  })

  it('probeHttpMeshPort recognizes a real CordisX Mesh HTTP server via 401 invalid-join-schema and rejects non-CordisX servers', async () => {
    const remoteHome = await makeTempDir('cx-http-probe-mesh-')
    const remoteService = new MeshNodeService({ homeDir: remoteHome, autoInitIfPresent: false })
    activeServices.push(remoteService)
    await remoteService.init({ displayName: 'Live Mesh Node' })
    const { port: meshPort } = await startMeshHttpServer(remoteService)

    const hit = await probeHttpMeshPort({ hostName: '127.0.0.1', port: meshPort, timeoutMs: 1_500 })
    expect(hit.reachable).toBe(true)
    expect(hit.verified).toBe(true)
    expect(hit.reason).toBe('invalid-join-schema')

    // Non-CordisX HTTP server must NOT be falsely verified
    const plainServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ hello: 'world' }))
    })
    activeServers.push(plainServer)
    await new Promise<void>(resolve => plainServer.listen(0, '127.0.0.1', () => resolve()))
    const plainPort = (plainServer.address() as AddressInfo).port

    const miss = await probeHttpMeshPort({ hostName: '127.0.0.1', port: plainPort, timeoutMs: 1_500 })
    expect(miss.reachable).toBe(true)
    expect(miss.verified).toBe(false)
  })
})

describe('Real HTTP invite/join SSH pairing & multi-mesh resetForMesh safety', () => {
  it('pairs two independent remote CordisX instances over real HTTP /mesh/v1/pair/join without wiping existing peers', async () => {
    const localHome = await makeTempDir('cx-local-mac-')
    const remoteHome1 = await makeTempDir('cx-remote-inst1-')
    const remoteHome2 = await makeTempDir('cx-remote-inst2-')
    const sshHome = await makeTempDir('cx-ssh-home-real-')

    // Note: intentionally give remotes NO public endpoints so we also test inviter endpoint merging!
    const remote1 = new MeshNodeService({ homeDir: remoteHome1, autoInitIfPresent: false })
    const remote2 = new MeshNodeService({ homeDir: remoteHome2, autoInitIfPresent: false })
    const localMac = new MeshNodeService({ homeDir: localHome, autoInitIfPresent: false })
    activeServices.push(remote1, remote2, localMac)

    const id1 = await remote1.init({ displayName: 'gear-dev' })
    const id2 = await remote2.init({ displayName: 'work-agent' })
    await localMac.init({ displayName: 'Local Mac' })
    expect(id1.meshId).not.toBe(id2.meshId)

    const { port: port1 } = await startMeshHttpServer(remote1)
    const { port: port2 } = await startMeshHttpServer(remote2)

    const sshDir = path.join(sshHome, '.ssh')
    await mkdir(sshDir, { recursive: true })
    await writeFile(path.join(sshDir, 'config'), 'Host dev\n  HostName 127.0.0.1\n  User feng\n', 'utf8')

    const multiInstStdout = [
      '__CX_OS__=Linux',
      '__CX_ARCH__=x86_64',
      '__CX_HOST__=dev',
      '__CX_BIN__=',
      makeInstanceBlock({
        home: remoteHome1,
        label: 'cordisx-miniapp-dev',
        nodePath: '/opt/cordisx/bin/node',
        cliPath: '/opt/cordisx/cli.js',
        webPort: port1,
        meshId: id1.meshId,
        nodeId: id1.nodeId,
        publicKey: id1.publicKey,
        displayName: 'gear-dev',
      }),
      makeInstanceBlock({
        home: remoteHome2,
        label: 'cordisx-work',
        nodePath: '/opt/cordisx/bin/node',
        cliPath: '/opt/cordisx/cli.js',
        webPort: port2,
        meshId: id2.meshId,
        nodeId: id2.nodeId,
        publicKey: id2.publicKey,
        displayName: 'work-agent',
      }),
    ].join('\n')

    const runSshProbe: SshProbeRunner = async () => ({ exitCode: 0, stdout: multiInstStdout, stderr: '' })
    const runSshInvite: RemoteSshInviteRunner = async ({ probe, endpointUrl, zoneId }) => {
      const targetRemote = probe.cordisxHome === remoteHome1 ? remote1 : remote2
      const minted = await targetRemote.createInvite({
        endpointOverride: endpointUrl,
        ...(zoneId && zoneId !== MESH_DEFAULT_ZONE_ID ? { zoneId } : {}),
      })
      return { ok: true, token: minted.token }
    }

    // 1. Enable instance 1 -> real HTTP invite/join in zone:default
    const enabled1 = await enableSshDiscoveredMeshHost({
      service: localMac,
      hostAlias: 'dev',
      servicePort: port1,
      homeDir: sshHome,
      runSshProbe,
      runSshInvite,
    })
    expect(enabled1.ok).toBe(true)
    expect(enabled1.pairingMethod).toBe('http-invite')
    expect(enabled1.zoneId).toBe(MESH_DEFAULT_ZONE_ID)
    expect(enabled1.node.nodeId).toBe(id1.nodeId)
    expect(enabled1.node.endpoints[0]?.url).toBe(`http://127.0.0.1:${port1}`)
    // Mutual Ed25519 trust verified on BOTH sides!
    expect((await remote1.getStatus()).peers.some(p => p.nodeId === localMac.getSelfNodeIdSync())).toBe(true)

    // 2. Enable instance 2 (independent meshId_2!) -> MUST NOT wipe remote1; isolates cleanly!
    const enabled2 = await enableSshDiscoveredMeshHost({
      service: localMac,
      hostAlias: 'dev',
      servicePort: port2,
      homeDir: sshHome,
      runSshProbe,
      runSshInvite,
    })
    expect(enabled2.ok).toBe(true)
    expect(enabled2.pairingMethod).toBe('http-invite')
    expect(enabled2.node.nodeId).toBe(id2.nodeId)
    expect(enabled2.zoneId).not.toBe(MESH_DEFAULT_ZONE_ID)
    expect(enabled2.node.endpoints[0]?.url).toBe(`http://127.0.0.1:${port2}`)

    // BOTH remote1 and remote2 are simultaneously paired & present in localMac!
    const allPeers = (await localMac.getStatus()).peers
    expect(allPeers.map(p => p.nodeId).sort()).toEqual([id1.nodeId, id2.nodeId].sort())

    // 3. Direct joinWithInviteToken into occupied zone:default with a DIFFERENT meshId MUST throw instead of wiping!
    const remote3Home = await makeTempDir('cx-remote-inst3-')
    const remote3 = new MeshNodeService({ homeDir: remote3Home, autoInitIfPresent: false })
    activeServices.push(remote3)
    await remote3.init({ displayName: 'third-cluster' })
    const { port: port3 } = await startMeshHttpServer(remote3)
    const invite3 = await remote3.createInvite({ endpointOverride: `http://127.0.0.1:${port3}` })

    await expect(localMac.joinWithInviteToken({ token: invite3.token })).rejects.toThrow(
      /already has 1 paired peer\(s\)/u,
    )
    // Verify existing peer remote1 was NOT wiped!
    expect((await localMac.getStatus(MESH_DEFAULT_ZONE_ID)).peers.map(p => p.nodeId)).toEqual([id1.nodeId])

    // 4. Attempting to auto-enable an HTTP-only candidate fails closed with INVITE_TOKEN_REQUIRED
    await expect(
      enableSshDiscoveredMeshHost({
        service: localMac,
        hostAlias: 'dev',
        servicePort: port3,
        probePorts: [port3],
        homeDir: sshHome,
        runSshProbe: async () => ({
          exitCode: 0,
          stdout: '__CX_OS__=Linux\n__CX_ARCH__=x86_64\n__CX_HOST__=dev\n__CX_BIN__=\n',
          stderr: '',
        }),
      }),
    ).rejects.toMatchObject({ code: 'INVITE_TOKEN_REQUIRED', statusCode: 422 })
    expect(new SshDiscoveryError('test', 'INVITE_TOKEN_REQUIRED', 422)).toBeInstanceOf(SshDiscoveryError)
  })

  it('deduplicates PATH + process SSH discovery candidates by nodeId, normalized cordisxHome, webPort, and portless legacy fallback', async () => {
    const { nodeId: nodeId1, publicKey: pk1 } = generateMeshKeypair()

    // Case 1: PATH + process discovery both report the same nodeId without webPort -> strictly 1 candidate with merged richer metadata.
    const sameNodeIdStdout = [
      '__CX_OS__=Darwin',
      '__CX_ARCH__=arm64',
      '__CX_HOST__=home-mac-mini',
      '__CX_BIN__=/opt/homebrew/bin/cordisx',
      '__CX_SVC_START__',
      JSON.stringify({ status: 'ready', version: '1.3.2' }),
      '__CX_SVC_END__',
      '__CX_APP_START__',
      '__CX_APP_END__',
      '__CX_MESH_START__',
      JSON.stringify({
        ok: true,
        self: { nodeId: nodeId1, displayName: 'Home Mini', publicKey: pk1, cordisxVersion: '1.3.2' },
      }),
      '__CX_MESH_END__',
      '__CX_INST_START__',
      '__CX_INST_HOME__=/Users/yijie/.local/share/cordisx-home/',
      '__CX_INST_LABEL__=cordisx-home',
      '__CX_INST_NODE__=/opt/homebrew/bin/node',
      '__CX_INST_CLI__=/opt/homebrew/lib/node_modules/cordisx/dist/src/cli.js',
      '__CX_INST_SVC_START__',
      JSON.stringify({ status: 'ready', version: '1.3.2', webPort: 57870 }),
      '__CX_INST_SVC_END__',
      '__CX_INST_MESH_START__',
      JSON.stringify({
        ok: true,
        self: { nodeId: nodeId1, publicKey: pk1, cordisxVersion: '1.3.2' },
      }),
      '__CX_INST_MESH_END__',
      '__CX_INST_END__',
    ].join('\n')

    const byNodeId = parseRemoteCordisxProbeInstances(
      'home-mac-mini',
      {
        exitCode: 0,
        stdout: sameNodeIdStdout,
        stderr: '',
      },
      15,
      'YiJiedeMac-mini.local',
    )
    expect(byNodeId).toHaveLength(1)
    expect(byNodeId[0]).toMatchObject({
      nodeId: nodeId1,
      nodeName: 'Home Mini',
      cordisxHome: '/Users/yijie/.local/share/cordisx-home',
      instanceLabel: 'cordisx-home',
      webPort: 57870,
      discoverySource: 'ssh-process',
    })

    // Case 2: Legacy macOS host (e.g. CordisX v0.1.0-beta.74) with NO nodeId and NO webPort:
    // process discovery reports cordisxHome and PATH discovery reports same home (or omits __CX_HOME__) -> strictly 1 candidate!
    const legacyNoPortStdoutWithHome = [
      '__CX_OS__=Darwin',
      '__CX_ARCH__=arm64',
      '__CX_HOST__=home',
      '__CX_BIN__=/opt/homebrew/bin/cordisx',
      '__CX_HOME__=/Users/yijie/.local/share/cordisx/',
      '__CX_SVC_START__',
      JSON.stringify({ status: 'ready', version: '0.1.0-beta.74' }),
      '__CX_SVC_END__',
      '__CX_APP_START__',
      '__CX_APP_END__',
      '__CX_MESH_START__',
      '__CX_MESH_END__',
      '__CX_INST_START__',
      '__CX_INST_HOME__=/Users/yijie/.local/share/cordisx',
      '__CX_INST_LABEL__=',
      '__CX_INST_NODE__=/opt/homebrew/bin/node',
      '__CX_INST_CLI__=/opt/homebrew/lib/node_modules/cordisx/dist/src/cli.js',
      '__CX_INST_SVC_START__',
      JSON.stringify({ status: 'ready', version: '0.1.0-beta.74' }),
      '__CX_INST_SVC_END__',
      '__CX_INST_MESH_START__',
      '__CX_INST_MESH_END__',
      '__CX_INST_END__',
    ].join('\n')

    const legacyWithHome = parseRemoteCordisxProbeInstances(
      'home-mac-mini',
      {
        exitCode: 0,
        stdout: legacyNoPortStdoutWithHome,
        stderr: '',
      },
      10,
      'YiJiedeMac-mini.local',
    )
    expect(legacyWithHome).toHaveLength(1)
    expect(legacyWithHome[0]).toMatchObject({
      version: '0.1.0-beta.74',
      cordisxHome: '/Users/yijie/.local/share/cordisx',
      discoverySource: 'ssh-process',
    })

    // Even when __CX_HOME__ is absent in PATH output (e.g. older probe output), portless PATH + process still dedupe to 1!
    const legacyWithoutCxHome = legacyNoPortStdoutWithHome.replace(
      '__CX_HOME__=/Users/yijie/.local/share/cordisx/\n',
      '',
    )
    const homeDir = await makeTempDir('cx-ssh-dedupe-home-')
    await mkdir(path.join(homeDir, '.ssh'), { recursive: true })
    await writeFile(
      path.join(homeDir, '.ssh', 'config'),
      'Host home-mac-mini\n  HostName YiJiedeMac-mini.local\n  User yijie\n',
      'utf8',
    )
    const discovered = await discoverSshMeshCandidates({
      homeDir,
      probePorts: [],
      runSshProbe: async () => ({ exitCode: 0, stdout: legacyWithoutCxHome, stderr: '' }),
    })
    expect(discovered.candidates).toHaveLength(1)
    expect(discovered.candidates[0]).toMatchObject({
      hostAlias: 'home-mac-mini',
      pairingMode: 'ssh-auto',
      enableable: true,
    })
    expect(discovered.candidates[0]?.probe.version).toBe('0.1.0-beta.74')
    expect(discovered.candidates[0]?.probe.cordisxHome).toBe('/Users/yijie/.local/share/cordisx')
  })
})

describe('SSH discovery settings rules persistence & runtime enforcement', () => {
  it('loads legacy probePorts-only JSON files with backwards-compatible defaults and persists all rules via store and HTTP routes', async () => {
    const cordisxHome = await makeTempDir('cx-discovery-rules-')
    const store = new MeshSshDiscoverySettingsStore(cordisxHome)

    // Backwards compatibility with legacy { version: 1, probePorts } file
    await mkdir(path.dirname(store.filePath), { recursive: true })
    await writeFile(
      store.filePath,
      JSON.stringify({ version: 1, probePorts: [19646], updatedAt: '2026-12-17T00:00:00.000Z' }),
      'utf8',
    )
    const legacy = await store.load()
    expect(legacy).toEqual({
      probePorts: [19646],
      enableCustomPortProbe: true,
      enableProcessDiscovery: true,
      ignoredHosts: [],
      probeTimeoutMs: 12_000,
      updatedAt: '2026-12-17T00:00:00.000Z',
    })

    // Input parsers validate & dedupe cleanly
    expect(parseSshIgnoredHostsInput('github.com, code.byted.org; GITHUB.COM *.internal')).toEqual({
      ok: true,
      hosts: ['github.com', 'code.byted.org', '*.internal'],
    })
    expect(parseSshIgnoredHostsInput('bad host$name').ok).toBe(false)
    expect(parseSshProbeTimeoutMsInput(5000)).toEqual({ ok: true, timeoutMs: 5000 })
    expect(parseSshProbeTimeoutMsInput(500).ok).toBe(false)
    expect(parseSshProbeTimeoutMsInput(20_000).ok).toBe(false)
    expect(matchesIgnoredSshHost({ hostAlias: 'git-box', hostName: 'code.byted.org' }, ['code.byted.org'])).toBe(true)
    expect(matchesIgnoredSshHost({ hostAlias: 'nas-01', hostName: '192.168.1.5' }, ['nas-*'])).toBe(true)
    expect(matchesIgnoredSshHost({ hostAlias: 'dev', hostName: '10.0.0.2' }, ['github.com'])).toBe(false)

    // HTTP routes persist partial & full updates while preserving untouched fields
    const service = new MeshNodeService({ homeDir: cordisxHome })
    activeServices.push(service)
    await service.init({ displayName: 'rules-test-node' })
    const admin: ManagerPrincipal = { mode: 'owner', role: 'admin', accountId: 'owner' }

    const putRes = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'PUT',
      pathname: '/api/mesh/discovery/ssh/settings',
      body: {
        probePorts: [19646, 25978],
        enableCustomPortProbe: false,
        enableProcessDiscovery: false,
        ignoredHosts: ['github.com', 'xiaomi-nas'],
        probeTimeoutMs: 3500,
      },
      principal: admin,
      canManageMesh: true,
      response: putRes.response,
      service,
    })
    expect(putRes.getStatus()).toBe(200)
    expect(putRes.getJson()).toMatchObject({
      ok: true,
      probePorts: [19646, 25978],
      enableCustomPortProbe: false,
      enableProcessDiscovery: false,
      ignoredHosts: ['github.com', 'xiaomi-nas'],
      probeTimeoutMs: 3500,
    })

    // Partial PUT preserves previously saved fields
    const partialRes = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'PUT',
      pathname: '/api/mesh/discovery/ssh/settings',
      body: { probeTimeoutMs: 4500 },
      principal: admin,
      canManageMesh: true,
      response: partialRes.response,
      service,
    })
    expect(partialRes.getStatus()).toBe(200)
    expect(partialRes.getJson()).toMatchObject({
      ok: true,
      probePorts: [19646, 25978],
      enableCustomPortProbe: false,
      enableProcessDiscovery: false,
      ignoredHosts: ['github.com', 'xiaomi-nas'],
      probeTimeoutMs: 4500,
    })

    // GET returns persisted values
    const getRes = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'GET',
      pathname: '/api/mesh/discovery/ssh/settings',
      principal: admin,
      canManageMesh: true,
      response: getRes.response,
      service,
    })
    expect(getRes.getStatus()).toBe(200)
    expect(getRes.getJson()).toMatchObject({
      ok: true,
      probePorts: [19646, 25978],
      enableCustomPortProbe: false,
      enableProcessDiscovery: false,
      ignoredHosts: ['github.com', 'xiaomi-nas'],
      probeTimeoutMs: 4500,
    })

    // Invalid timeout rejected with 400
    const badTimeoutRes = createMockResponse()
    await handleMeshDiscoveryLocalManagerRoutes({
      method: 'PUT',
      pathname: '/api/mesh/discovery/ssh/settings',
      body: { probeTimeoutMs: 99_999 },
      principal: admin,
      canManageMesh: true,
      response: badTimeoutRes.response,
      service,
    })
    expect(badTimeoutRes.getStatus()).toBe(400)
  })

  it('enforces ignoredHosts, enableCustomPortProbe, enableProcessDiscovery, and probeTimeoutMs in discoverSshMeshCandidates', async () => {
    const homeDir = await makeTempDir('cx-rules-ssh-home-')
    const cordisxHome = await makeTempDir('cx-rules-cx-home-')
    await mkdir(path.join(homeDir, '.ssh'), { recursive: true })
    await writeFile(
      path.join(homeDir, '.ssh', 'config'),
      [
        'Host github.com',
        '  HostName github.com',
        '  User git',
        'Host xiaomi-nas',
        '  HostName 192.168.1.88',
        '  User root',
        'Host dev-box',
        '  HostName 10.20.0.5',
        '  User alice',
      ].join('\n'),
      'utf8',
    )

    const store = new MeshSshDiscoverySettingsStore(cordisxHome)
    await store.save({
      probePorts: [19646, 25978],
      enableCustomPortProbe: false,
      enableProcessDiscovery: false,
      ignoredHosts: ['github.com', 'xiaomi-*'],
      probeTimeoutMs: 2500,
    })

    const probedAliases: string[] = []
    const observedScripts: string[] = []
    const observedTimeouts: number[] = []
    const httpProbedPorts: number[] = []

    const result = await discoverSshMeshCandidates({
      homeDir,
      cordisxHomeDir: cordisxHome,
      runSshProbe: async input => {
        probedAliases.push(input.hostAlias)
        observedScripts.push(input.script)
        observedTimeouts.push(input.timeoutMs)
        return {
          exitCode: 0,
          stdout: [
            '__CX_OS__=Linux',
            '__CX_ARCH__=x64',
            '__CX_HOST__=dev-box',
            '__CX_BIN__=/usr/local/bin/cordisx',
            '__CX_HOME__=/home/alice/.local/share/cordisx',
            '__CX_SVC_START__',
            JSON.stringify({ status: 'ready', version: '1.3.2', webPort: 19646 }),
            '__CX_SVC_END__',
            '__CX_APP_START__',
            '__CX_APP_END__',
            '__CX_MESH_START__',
            '__CX_MESH_END__',
          ].join('\n'),
          stderr: '',
        }
      },
      probeHttpPort: async input => {
        httpProbedPorts.push(input.port)
        return {
          hostName: input.hostName,
          port: input.port,
          endpointUrl: `http://${input.hostName}:${input.port}`,
          reachable: true,
          verified: true,
          probeDurationMs: 5,
        }
      },
    })

    // Ignored hosts were never probed and never returned
    expect(probedAliases).toEqual(['dev-box'])
    expect(result.candidates.map(c => c.hostAlias)).toEqual(['dev-box'])
    // Custom port HTTP probe was skipped because enableCustomPortProbe === false
    expect(httpProbedPorts).toEqual([])
    // Process discovery script was omitted because enableProcessDiscovery === false
    expect(observedScripts).toEqual([REMOTE_CORDISX_BASE_PROBE_SCRIPT])
    expect(observedScripts[0]).not.toBe(REMOTE_CORDISX_PROBE_SCRIPT)
    // Configured probeTimeoutMs was enforced
    expect(observedTimeouts).toEqual([2500])

    // Re-enabling custom port probe & process discovery activates both
    await store.save({
      enableCustomPortProbe: true,
      enableProcessDiscovery: true,
    })
    const probedScripts2: string[] = []
    const httpPorts2: number[] = []
    await discoverSshMeshCandidates({
      homeDir,
      cordisxHomeDir: cordisxHome,
      runSshProbe: async input => {
        probedScripts2.push(input.script)
        return { exitCode: 1, stdout: '', stderr: 'Connection refused' }
      },
      probeHttpPort: async input => {
        httpPorts2.push(input.port)
        return {
          hostName: input.hostName,
          port: input.port,
          endpointUrl: `http://${input.hostName}:${input.port}`,
          reachable: false,
          verified: false,
          probeDurationMs: 5,
        }
      },
    })
    expect(probedScripts2).toEqual([REMOTE_CORDISX_PROBE_SCRIPT])
    expect(httpPorts2).toEqual([19646, 25978])
  })
})
