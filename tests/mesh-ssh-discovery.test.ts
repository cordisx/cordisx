import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { executeMeshCommand } from '../packages/cli/src/cli/mesh-command.js'
import { handleMeshDiscoveryLocalManagerRoutes } from '../packages/cli/src/manager-web-mesh-discovery-routes.js'
import { generateMeshKeypair } from '../packages/cli/src/mesh/crypto.js'
import { MeshNodeService } from '../packages/cli/src/mesh/node-service.js'
import {
  buildRemoteSshInviteCommand,
  clearSshDiscoveryCache,
  deduplicateSshHostProbes,
  discoverSshMeshCandidates,
  enableSshDiscoveredMeshHost,
  isSafeSshHostAlias,
  parseSshConfigHosts,
  probeSshHostCordisx,
  REMOTE_CORDISX_PROBE_SCRIPT,
  REMOTE_MINT_INVITE_SCRIPT,
  SshDiscoveryError,
  type SshProbeRunner,
} from '../packages/cli/src/mesh/ssh-discovery.js'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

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

function makeReadyDelimitedOutput(input: {
  readonly version?: string
  readonly nodeId?: string
  readonly publicKey?: string
  readonly nodeName?: string
  readonly webOrigin?: string
  readonly modelApiUrl?: string
  readonly osName?: string
  readonly archName?: string
}): string {
  const svcJson = JSON.stringify({
    status: 'ready',
    mode: 'service',
    version: input.version ?? '1.2.0',
    webOrigin: input.webOrigin ?? 'http://127.0.0.1:19646',
    modelApiUrl: input.modelApiUrl ?? 'http://127.0.0.1:19647',
  })
  const meshJson = input.nodeId && input.publicKey
    ? JSON.stringify({
      ok: true,
      self: {
        nodeId: input.nodeId,
        displayName: input.nodeName ?? 'Remote Devbox',
        publicKey: input.publicKey,
        cordisxVersion: input.version ?? '1.2.0',
        capabilities: {
          os: input.osName === 'Darwin' ? 'darwin' : 'linux',
          arch: input.archName === 'arm64' ? 'arm64' : 'x64',
        },
      },
    })
    : ''
  return [
    `__CX_OS__=${input.osName ?? 'Linux'}`,
    `__CX_ARCH__=${input.archName ?? 'x86_64'}`,
    `__CX_HOST__=${input.nodeName ?? 'devbox-remote'}`,
    '__CX_BIN__=/home/alice/.local/bin/cordisx',
    '__CX_SVC_START__',
    svcJson,
    '__CX_SVC_END__',
    '__CX_APP_START__',
    svcJson,
    '__CX_APP_END__',
    '__CX_MESH_START__',
    meshJson,
    '__CX_MESH_END__',
  ].join('\n')
}

afterEach(async () => {
  clearSshDiscoveryCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('~/.ssh/config parser & SSH host alias safety', () => {
  it('parses Include globs, recursion cycles, multi-Host aliases, wildcard defaults, and directives', async () => {
    const homeDir = await makeTempDir('cx-ssh-home-')
    const sshDir = path.join(homeDir, '.ssh')
    const confD = path.join(sshDir, 'config.d')
    await mkdir(confD, { recursive: true })

    // Cycle back to main config must not infinite-loop!
    await writeFile(
      path.join(confD, '01-work.conf'),
      [
        'Include ../config',
        'Host gpu-worker-1 gpu-worker-2 *.internal !blocked-host',
        '  HostName 10.20.30.40',
        '  User=mlops',
        '  Port 2222',
        '  ProxyJump bastion.internal',
        '  IdentityFile ~/.ssh/id_ed25519_work # inline comment',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      path.join(sshDir, 'config'),
      [
        'Include config.d/*.conf',
        '',
        'Host mac-studio',
        '  HostName 192.168.1.88',
        '  User alice',
        '',
        'Host -oProxyCommand=evil bad;host',
        '  HostName 1.2.3.4',
        '',
        'Host *',
        '  User default-user',
        '  Port 2200',
        '  IdentityFile ~/.ssh/id_ed25519',
      ].join('\n'),
      'utf8',
    )

    const parsed = await parseSshConfigHosts({ homeDir })
    expect(parsed.configExists).toBe(true)
    expect(parsed.entries.map(e => e.hostAlias)).toEqual(['gpu-worker-1', 'gpu-worker-2', 'mac-studio'])

    const gpu1 = parsed.entries[0]!
    expect(gpu1.hostName).toBe('10.20.30.40')
    expect(gpu1.user).toBe('mlops')
    expect(gpu1.port).toBe(2222)
    expect(gpu1.proxyJump).toBe('bastion.internal')
    expect(gpu1.identityFile).toBe(path.join(homeDir, '.ssh', 'id_ed25519_work'))

    const mac = parsed.entries[2]!
    expect(mac.hostName).toBe('192.168.1.88')
    expect(mac.user).toBe('alice')
    expect(mac.port).toBe(2200) // Inherited from `Host *`
    expect(mac.identityFile).toBe(path.join(homeDir, '.ssh', 'id_ed25519'))
  })

  it('rejects option-injection and shell-metacharacter SSH aliases strictly', () => {
    expect(isSafeSshHostAlias('devbox-01')).toBe(true)
    expect(isSafeSshHostAlias('prod.eu_1:node')).toBe(true)
    expect(isSafeSshHostAlias('-oProxyCommand=id')).toBe(false)
    expect(isSafeSshHostAlias('host;rm -rf /')).toBe(false)
    expect(isSafeSshHostAlias('host$(whoami)')).toBe(false)
    expect(isSafeSshHostAlias('host with space')).toBe(false)
    expect(isSafeSshHostAlias('*.wild')).toBe(false)
    expect(isSafeSshHostAlias('')).toBe(false)
  })
})

describe('SSH remote CordisX service probing & fail-closed enablement', () => {
  it('probes verified, stopped, missing, and unreachable hosts with bounded concurrency and safe argv', async () => {
    const homeDir = await makeTempDir('cx-ssh-probe-')
    const sshDir = path.join(homeDir, '.ssh')
    await mkdir(sshDir, { recursive: true })
    await writeFile(
      path.join(sshDir, 'config'),
      [
        'Host prod-ready',
        '  HostName 10.0.1.10',
        '  User ops',
        '  Port 22',
        'Host staging-stopped',
        '  HostName 10.0.1.11',
        '  User ops',
        'Host plain-linux',
        '  HostName 10.0.1.12',
        '  User ubuntu',
        'Host offline-box',
        '  HostName 10.0.1.13',
        '  User ops',
        'Host auth-locked',
        '  HostName 10.0.1.14',
        '  User ops',
      ].join('\n'),
      'utf8',
    )

    const remoteKey = generateMeshKeypair()
    let activeProbes = 0
    let maxConcurrentProbes = 0
    const seenArgs: readonly string[][] = []

    const runner: SshProbeRunner = async ({ hostAlias, args }) => {
      ;(seenArgs as string[][]).push([...args])
      activeProbes += 1
      maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes)
      await new Promise(resolve => setTimeout(resolve, 15))
      activeProbes -= 1

      if (hostAlias === 'prod-ready') {
        return {
          exitCode: 0,
          stdout: makeReadyDelimitedOutput({
            version: '1.2.4',
            nodeId: remoteKey.nodeId,
            publicKey: remoteKey.publicKey,
            nodeName: 'Prod GPU Node',
            webOrigin: 'http://127.0.0.1:19646',
            modelApiUrl: 'http://127.0.0.1:19647',
            osName: 'Linux',
            archName: 'x86_64',
          }),
          stderr: '',
        }
      }
      if (hostAlias === 'staging-stopped') {
        return {
          exitCode: 0,
          stdout: [
            '__CX_OS__=Linux',
            '__CX_ARCH__=x86_64',
            '__CX_HOST__=staging-host',
            '__CX_BIN__=/usr/local/bin/cordisx',
            '__CX_SVC_START__',
            JSON.stringify({ status: 'stopped', version: '1.2.0' }),
            '__CX_SVC_END__',
            '__CX_APP_START__',
            JSON.stringify({ status: 'stopped', version: '1.2.0' }),
            '__CX_APP_END__',
            '__CX_MESH_START__',
            '__CX_MESH_END__',
          ].join('\n'),
          stderr: '',
        }
      }
      if (hostAlias === 'plain-linux') {
        return {
          exitCode: 0,
          stdout: '__CX_OS__=Linux\n__CX_ARCH__=x86_64\n__CX_HOST__=plain\n__CX_BIN__=\n',
          stderr: '',
        }
      }
      if (hostAlias === 'offline-box') {
        return { exitCode: null, stdout: '', stderr: '', timedOut: true }
      }
      return {
        exitCode: 255,
        stdout: '',
        stderr: 'Permission denied (publickey,keyboard-interactive).',
      }
    }

    const result = await discoverSshMeshCandidates({
      homeDir,
      maxConcurrency: 2,
      runSshProbe: runner,
    })

    expect(maxConcurrentProbes).toBeLessThanOrEqual(2)
    expect(seenArgs.length).toBe(5)
    for (const args of seenArgs) {
      expect(args.slice(0, 7)).toEqual([
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=4',
        '-o',
        'NumberOfPasswordPrompts=0',
        '--',
      ])
      expect(args[8]).toBe(REMOTE_CORDISX_PROBE_SCRIPT)
    }

    const ready = result.candidates.find(c => c.hostAlias === 'prod-ready')!
    expect(ready.enableable).toBe(true)
    expect(ready.probe.verified).toBe(true)
    expect(ready.probe.version).toBe('1.2.4')
    expect(ready.probe.nodeId).toBe(remoteKey.nodeId)
    expect(ready.probe.nodeName).toBe('Prod GPU Node')
    expect(ready.probe.webPort).toBe(19646)
    expect(ready.probe.apiPort).toBe(19647)
    expect(ready.probe.platform).toBe('linux')
    expect(ready.probe.arch).toBe('x64')

    const stopped = result.candidates.find(c => c.hostAlias === 'staging-stopped')!
    expect(stopped.enableable).toBe(false)
    expect(stopped.probe.verified).toBe(false)
    expect(stopped.probe.probeState).toBe('service-stopped')
    expect(stopped.probe.reasonCode).toBe('cordisx-stopped')

    const missing = result.candidates.find(c => c.hostAlias === 'plain-linux')!
    expect(missing.enableable).toBe(false)
    expect(missing.probe.probeState).toBe('not-installed')
    expect(missing.probe.reasonCode).toBe('cordisx-not-found')

    const timedOut = result.candidates.find(c => c.hostAlias === 'offline-box')!
    expect(timedOut.enableable).toBe(false)
    expect(timedOut.probe.probeState).toBe('ssh-unreachable')
    expect(timedOut.probe.reasonCode).toBe('ssh-timeout')

    const authDenied = result.candidates.find(c => c.hostAlias === 'auth-locked')!
    expect(authDenied.enableable).toBe(false)
    expect(authDenied.probe.reasonCode).toBe('ssh-auth-failed')

    // Host alias injection rejected even when probeSshHostCordisx is called directly
    const badProbe = await probeSshHostCordisx(
      { hostAlias: '-oProxyCommand=touch /tmp/pwn', hostName: 'evil', port: 22 },
      { runSshProbe: vi.fn() },
    )
    expect(badProbe.verified).toBe(false)
    expect(badProbe.reasonCode).toBe('invalid-host-alias')
  })

  it('enables verified SSH host into Mesh with carrier=ssh and rejects unverified/unsafe hosts fail-closed', async () => {
    const homeDir = await makeTempDir('cx-ssh-enable-')
    const cordisxHome = await makeTempDir('cx-mesh-home-')
    const sshDir = path.join(homeDir, '.ssh')
    await mkdir(sshDir, { recursive: true })
    await writeFile(
      path.join(sshDir, 'config'),
      [
        'Host ready-devbox',
        '  HostName 10.10.0.50',
        '  User dev',
        '  Port 2202',
        'Host stopped-devbox',
        '  HostName 10.10.0.51',
        '  User dev',
      ].join('\n'),
      'utf8',
    )

    const runner: SshProbeRunner = async ({ hostAlias }) => {
      if (hostAlias === 'ready-devbox') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'ready',
            version: '1.2.1',
            nodeName: 'Linux Devbox 50',
            webPort: 19646,
            apiPort: 19647,
            platform: 'linux',
            arch: 'x64',
          }),
          stderr: '',
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ status: 'stopped', version: '1.2.1' }),
        stderr: '',
      }
    }

    const service = new MeshNodeService({ homeDir: cordisxHome, autoInitIfPresent: false })
    await service.init({ displayName: 'Local Controller' })

    try {
      // Fail-closed: stopped host cannot be enabled!
      await expect(
        enableSshDiscoveredMeshHost({
          service,
          hostAlias: 'stopped-devbox',
          homeDir,
          runSshProbe: runner,
        }),
      ).rejects.toMatchObject({ code: 'CORDISX_SERVICE_NOT_VERIFIED', statusCode: 422 })

      // Fail-closed: unsafe host alias rejected!
      await expect(
        enableSshDiscoveredMeshHost({
          service,
          hostAlias: 'ready-devbox;echo pwned',
          homeDir,
          runSshProbe: runner,
        }),
      ).rejects.toBeInstanceOf(SshDiscoveryError)

      // Verified host succeeds and appears immediately in Mesh status & topology!
      const enabled = await enableSshDiscoveredMeshHost({
        service,
        hostAlias: 'ready-devbox',
        homeDir,
        runSshProbe: runner,
      })
      expect(enabled.ok).toBe(true)
      expect(enabled.carrier).toBe('ssh')
      expect(enabled.sshHostAlias).toBe('ready-devbox')
      expect(enabled.hostname).toBe('10.10.0.50')
      expect(enabled.port).toBe(2202)
      expect(enabled.user).toBe('dev')
      expect(enabled.node.displayName).toBe('Linux Devbox 50')
      expect(enabled.node.tags.carrier).toBe('ssh')
      expect(enabled.node.tags.sshHostAlias).toBe('ready-devbox')
      expect(enabled.node.endpoints[0]?.transport).toBe('ssh-tunnel')
      expect(enabled.node.endpoints[0]?.url).toBe('ssh://dev@10.10.0.50:2202')
      expect(enabled.topology.nodes.some(n => n.nodeId === enabled.node.nodeId)).toBe(true)
      expect(
        enabled.topology.edges.find(e => e.targetNodeId === enabled.node.nodeId)?.transportKind,
      ).toBe('ssh')

      // Subsequent discovery marks ready-devbox as alreadyConnected!
      const after = await discoverSshMeshCandidates({ service, homeDir, runSshProbe: runner })
      const candidate = after.candidates.find(c => c.hostAlias === 'ready-devbox')!
      expect(candidate.alreadyConnected).toBe(true)
      expect(candidate.enableable).toBe(false)
      expect(candidate.connectedNodeId).toBe(enabled.node.nodeId)
    } finally {
      await service.close()
    }
  })
})

describe('HTTP discovery routes RBAC gating & `cordisx mesh discover-ssh` CLI', () => {
  it('enforces RBAC on GET /api/mesh/discovery/ssh and POST /api/mesh/discovery/ssh/enable', async () => {
    const homeDir = await makeTempDir('cx-ssh-route-')
    const cordisxHome = await makeTempDir('cx-mesh-route-')
    const sshDir = path.join(homeDir, '.ssh')
    await mkdir(sshDir, { recursive: true })
    await writeFile(
      path.join(sshDir, 'config'),
      'Host box-ok\n  HostName 10.2.0.5\n  User ops\nHost box-no\n  HostName 10.2.0.6\n',
      'utf8',
    )

    const runner: SshProbeRunner = async ({ hostAlias }) =>
      hostAlias === 'box-ok'
        ? { exitCode: 0, stdout: JSON.stringify({ status: 'ready', version: '1.2.2', nodeName: 'Box OK' }), stderr: '' }
        : { exitCode: 0, stdout: JSON.stringify({ installed: false }), stderr: '' }

    const service = new MeshNodeService({ homeDir: cordisxHome, autoInitIfPresent: false })
    await service.init({ displayName: 'Local Mac' })

    const guestPrincipal = { mode: 'guest-readonly', shareId: 'share_1', role: 'viewer' } as unknown as ManagerPrincipal
    const memberPrincipal = { mode: 'account', accountId: 'acct_1', role: 'member' } as unknown as ManagerPrincipal
    const adminPrincipal = { mode: 'owner', accountId: 'local-owner', role: 'admin' } as unknown as ManagerPrincipal

    try {
      // Guest -> 403
      const guestRes = createMockResponse()
      await handleMeshDiscoveryLocalManagerRoutes({
        method: 'GET',
        pathname: '/api/mesh/discovery/ssh',
        principal: guestPrincipal,
        response: guestRes.response,
        service,
        discoveryDeps: { homeDir, runSshProbe: runner },
      })
      expect(guestRes.getStatus()).toBe(403)

      // Member without host.mesh.manage or host.settings.platform -> 403
      const memberRes = createMockResponse()
      await handleMeshDiscoveryLocalManagerRoutes({
        method: 'GET',
        pathname: '/api/mesh/discovery/ssh',
        principal: memberPrincipal,
        canManageMesh: false,
        response: memberRes.response,
        service,
        discoveryDeps: { homeDir, runSshProbe: runner },
      })
      expect(memberRes.getStatus()).toBe(403)

      // Delegated user with host.mesh.manage / host.settings.platform -> 200
      const delegatedRes = createMockResponse()
      await handleMeshDiscoveryLocalManagerRoutes({
        method: 'GET',
        pathname: '/api/mesh/discovery/ssh',
        principal: memberPrincipal,
        canManageMesh: true,
        response: delegatedRes.response,
        service,
        discoveryDeps: { homeDir, runSshProbe: runner },
      })
      expect(delegatedRes.getStatus()).toBe(200)
      const listBody = delegatedRes.getJson() as { ok: boolean; candidates: readonly { hostAlias: string }[] }
      expect(listBody.ok).toBe(true)
      expect(listBody.candidates.map(c => c.hostAlias)).toEqual(['box-ok', 'box-no'])

      // Fail-closed POST enable on host without CordisX -> 422
      const failEnable = createMockResponse()
      await handleMeshDiscoveryLocalManagerRoutes({
        method: 'POST',
        pathname: '/api/mesh/discovery/ssh/enable',
        body: { hostAlias: 'box-no' },
        principal: adminPrincipal,
        canManageMesh: true,
        response: failEnable.response,
        service,
        discoveryDeps: { homeDir, runSshProbe: runner },
      })
      expect(failEnable.getStatus()).toBe(422)
      expect(failEnable.getJson().error).toBe('CORDISX_SERVICE_NOT_VERIFIED')

      // POST enable on verified host -> 200
      const okEnable = createMockResponse()
      await handleMeshDiscoveryLocalManagerRoutes({
        method: 'POST',
        pathname: '/api/mesh/discovery/ssh/enable',
        body: { hostAlias: 'box-ok' },
        principal: adminPrincipal,
        canManageMesh: true,
        response: okEnable.response,
        service,
        discoveryDeps: { homeDir, runSshProbe: runner },
      })
      expect(okEnable.getStatus()).toBe(200)
      expect(okEnable.getJson().carrier).toBe('ssh')
      expect(okEnable.getJson().sshHostAlias).toBe('box-ok')

      // CLI `cordisx mesh discover-ssh --json` and text output reuse the same module
      const cliJson = await executeMeshCommand(['discover-ssh', '--json'], {
        homeDir: cordisxHome,
        homedir: homeDir,
        sshConfigPath: path.join(sshDir, 'config'),
        runSshProbe: runner,
      })
      const parsedCli = JSON.parse(cliJson.output) as {
        ok: boolean
        candidates: readonly { hostAlias: string; alreadyConnected: boolean }[]
      }
      expect(parsedCli.ok).toBe(true)
      expect(parsedCli.candidates.find(c => c.hostAlias === 'box-ok')?.alreadyConnected).toBe(true)

      const cliText = await executeMeshCommand(['discover-ssh'], {
        homeDir: cordisxHome,
        homedir: homeDir,
        sshConfigPath: path.join(sshDir, 'config'),
        runSshProbe: runner,
      })
      expect(cliText.output).toContain('box-ok')
      expect(cliText.output).toContain('CONNECTED')
      expect(cliText.output).toContain('NO-CORDISX')
    } finally {
      await service.close()
    }
  })
})

describe('buildRemoteSshInviteCommand & POSIX remote invite/probe scripts', () => {
  const entry = {
    hostAlias: 'yijie-mac',
    hostName: 'YiJie-MBP-Max.local',
    port: 22,
    user: 'yijie',
  }

  it('quotes the multiline REMOTE_MINT_INVITE_SCRIPT without throwing', () => {
    const cmd = buildRemoteSshInviteCommand({
      entry,
      endpointUrl: 'http://YiJie-MBP-Max.local:19646',
      probe: {
        hostAlias: 'yijie-mac',
        reachable: true,
        verified: true,
        probeState: 'ready',
        reasonCode: 'ok',
        reason: 'ok',
        cordisxHome: '/Users/yijie/.cordisx',
        runtimeNodePath: '/Users/yijie/.local/bin/cordisx',
        runtimeCliPath: '/Users/yijie/.local/share/cordisx-versions/1.3.3/node_modules/cordisx/dist/src/cli.js',
        probeDurationMs: 10,
      },
    })
    expect(cmd.startsWith("sh -c '")).toBe(true)
    expect(cmd).toContain("'http://YiJie-MBP-Max.local:19646'")
    expect(cmd).toContain("'/Users/yijie/.cordisx'")
  })

  it('still rejects control characters in untrusted positional arguments', () => {
    const baseProbe = {
      hostAlias: 'yijie-mac',
      reachable: true,
      verified: true,
      probeState: 'ready' as const,
      reasonCode: 'ok' as const,
      reason: 'ok',
      probeDurationMs: 10,
    }
    expect(() =>
      buildRemoteSshInviteCommand({
        entry,
        endpointUrl: 'http://192.168.1.2:19646\nmalicious',
        probe: baseProbe,
      })
    ).toThrow('Unsafe control character in remote SSH argument')
    expect(() =>
      buildRemoteSshInviteCommand({
        entry,
        endpointUrl: 'http://192.168.1.2:19646',
        probe: { ...baseProbe, cordisxHome: '/tmp/foo\rbar' },
      })
    ).toThrow('Unsafe control character in remote SSH argument')
    expect(() =>
      buildRemoteSshInviteCommand({
        entry,
        endpointUrl: 'http://192.168.1.2:19646',
        probe: { ...baseProbe, runtimeNodePath: '/tmp/node\0bad' },
      })
    ).toThrow('Unsafe control character in remote SSH argument')
  })

  it('executes wrapper runtimeNodePath directly instead of passing runtimeCliPath as arg 1', async () => {
    const dir = await makeTempDir('cx-ssh-invite-script-')
    const wrapperPath = path.join(dir, 'cordisx')
    const fakeCliPath = path.join(dir, 'cli.js')
    await writeFile(fakeCliPath, '// stub cli\n', 'utf8')
    await writeFile(
      wrapperPath,
      ['#!/bin/sh', 'printf "%s|%s\\n" "$CORDISX_HOME" "$*"'].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    )
    const { stdout } = await execFileAsync('sh', [
      '-c',
      REMOTE_MINT_INVITE_SCRIPT,
      '_',
      '/Users/test/.cordisx',
      wrapperPath,
      fakeCliPath,
      'http://192.168.31.55:19646',
      '',
      '',
      '',
      '',
    ])
    expect(stdout.trim()).toBe('/Users/test/.cordisx|mesh invite --endpoint http://192.168.31.55:19646 --json')
  })

  it('executes node runtimeNodePath with runtimeCliPath when basename is a JS runtime', async () => {
    const dir = await makeTempDir('cx-ssh-invite-node-')
    const fakeNodePath = path.join(dir, 'node')
    const fakeCliPath = path.join(dir, 'cli.js')
    await writeFile(fakeCliPath, '// stub cli\n', 'utf8')
    await writeFile(
      fakeNodePath,
      ['#!/bin/sh', 'printf "%s|%s\\n" "$CORDISX_HOME" "$*"'].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    )
    const { stdout } = await execFileAsync('sh', [
      '-c',
      REMOTE_MINT_INVITE_SCRIPT,
      '_',
      '/Users/test/.cordisx',
      fakeNodePath,
      fakeCliPath,
      'http://192.168.31.55:19646',
      '',
      '',
      '',
      '',
    ])
    expect(stdout.trim()).toBe(
      `/Users/test/.cordisx|${fakeCliPath} mesh invite --endpoint http://192.168.31.55:19646 --json`,
    )
  })

  it('prefers $HOME/.cordisx on non-/proc (macOS) fallback and keeps runtimeNodePath paired with runtimeCliPath', () => {
    expect(REMOTE_CORDISX_PROBE_SCRIPT).toContain('if [ -d "$HOME/.cordisx" ]; then _p_home="$HOME/.cordisx";')

    const merged = deduplicateSshHostProbes([
      {
        hostAlias: 'yijie-mac',
        reachable: true,
        verified: true,
        probeState: 'ready',
        reasonCode: 'ok',
        reason: 'ok',
        nodeId: 'node_1234',
        runtimeNodePath: '/opt/homebrew/bin/cordisx',
        probeDurationMs: 10,
      },
      {
        hostAlias: 'yijie-mac',
        reachable: true,
        verified: true,
        probeState: 'ready',
        reasonCode: 'ok',
        reason: 'ok',
        nodeId: 'node_1234',
        runtimeNodePath: '/opt/homebrew/bin/node',
        runtimeCliPath: '/opt/pkg/cli.js',
        probeDurationMs: 12,
      },
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.runtimeNodePath).toBe('/opt/homebrew/bin/node')
    expect(merged[0]?.runtimeCliPath).toBe('/opt/pkg/cli.js')
  })
})
