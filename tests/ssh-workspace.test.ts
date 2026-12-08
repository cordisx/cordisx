import { execFile, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import {
  parseSshWorkspaces,
  readSshWorkspaces,
  sshWorkspacesPath,
  writeSshWorkspaces,
} from '../packages/cli/src/providers/ssh-workspace-config.js'
import {
  buildSshRemoteCommand,
  REMOTE_CODEX_UNAVAILABLE_MARKER,
  REMOTE_CWD_UNAVAILABLE_MARKER,
  scopeSshWorkspace,
  SshWorkspaceError,
  startSshWorkspace,
  verifySshWorkspace,
} from '../packages/cli/src/providers/ssh-workspace-rpc.js'
import { ServiceSshWorkspaces } from '../packages/cli/src/cli/service-ssh-workspaces.js'
import { serviceRuntimeModelCatalog } from '../packages/cli/src/cli/service-runtime-model-catalog.js'
import { runSshWorkspaceCommand } from '../packages/cli/src/cli/ssh-workspace-command.js'
import { ProviderFleet } from '../packages/cli/src/providers/fleet.js'
import type { CodexAppServerRpc } from '../packages/cli/src/providers/codex-app-server.js'

const execFileAsync = promisify(execFile)

function sshKey() {
  const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return 'ssh-ed25519 '
    + Buffer.concat([Buffer.from('0000000b', 'hex'), Buffer.from('ssh-ed25519'), Buffer.from('00000020', 'hex'), key])
      .toString('base64')
}
const pair = {
  label: 'Target',
  host: 'host.example',
  port: 22,
  user: 'work',
  modelProvider: 'openai',
  hostKey: sshKey(),
  clientPublicKey: sshKey(),
  cwd: '/work/my project',
}
const temp: string[] = []
const servers: net.Server[] = []
afterEach(async () => {
  for (const srv of servers.splice(0)) {
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
  for (const d of temp.splice(0)) await rm(d, { recursive: true, force: true })
})

async function createAgentSocket(dir: string): Promise<string> {
  const sockPath = path.join(dir, 'agent.sock')
  const srv = net.createServer()
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(sockPath, () => resolve())
  })
  servers.push(srv)
  return sockPath
}

async function createFakeSshBinary(
  dir: string,
  options: {
    readonly mode:
      | 'ok'
      | 'unreachable'
      | 'host-key-mismatch'
      | 'auth-failed'
      | 'missing-cwd'
      | 'missing-codex'
      | 'wrong-provider'
      | 'drop-after-list'
    readonly remoteProvider?: string
    readonly models?: readonly string[]
    readonly argsLogPath?: string
  },
): Promise<string> {
  const scriptPath = path.join(dir, `fake-ssh-${options.mode}.mjs`)
  const body = `#!${process.execPath}
import fs from 'node:fs'
import readline from 'node:readline'

const args = process.argv.slice(2)
const mode = ${JSON.stringify(options.mode)}
const remoteProvider = ${JSON.stringify(options.remoteProvider ?? 'openai')}
const models = ${JSON.stringify(options.models ?? ['gpt-5.4'])}
const argsLogPath = ${JSON.stringify(options.argsLogPath ?? '')}

if (argsLogPath) {
  const hostsFlag = args.find(a => a.startsWith('-oUserKnownHostsFile='))
  const hostsFile = hostsFlag ? hostsFlag.slice('-oUserKnownHostsFile='.length).replace(/^"|"$/g, '') : ''
  const idIndex = args.indexOf('-i')
  const idFile = idIndex >= 0 ? args[idIndex + 1] : ''
  fs.writeFileSync(argsLogPath, JSON.stringify({
    args,
    sshAuthSock: process.env.SSH_AUTH_SOCK ?? '',
    hostsExists: hostsFile ? fs.existsSync(hostsFile) : false,
    hostsContent: hostsFile && fs.existsSync(hostsFile) ? fs.readFileSync(hostsFile, 'utf8') : '',
    idExists: idFile ? fs.existsSync(idFile) : false,
    idContent: idFile && fs.existsSync(idFile) ? fs.readFileSync(idFile, 'utf8') : '',
  }))
}

if (mode === 'unreachable') {
  process.stderr.write('ssh: connect to host host.example port 22: Connection refused\\n')
  process.exit(255)
}
if (mode === 'host-key-mismatch') {
  process.stderr.write('Host key verification failed.\\n')
  process.exit(255)
}
if (mode === 'auth-failed') {
  process.stderr.write('work@host.example: Permission denied (publickey).\\n')
  process.exit(255)
}
if (mode === 'missing-cwd') {
  process.stderr.write(${JSON.stringify(`${REMOTE_CWD_UNAVAILABLE_MARKER}\n`)})
  process.exit(66)
}
if (mode === 'missing-codex') {
  process.stderr.write(${JSON.stringify(`${REMOTE_CODEX_UNAVAILABLE_MARKER}\n`)})
  process.exit(67)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
const threads = new Map()
let seq = 0

rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'cordisx/0.173.0' } })
    return
  }
  if (msg.method === 'config/read') {
    const provider = mode === 'wrong-provider' ? 'different-provider' : remoteProvider
    send({ jsonrpc: '2.0', id: msg.id, result: { config: { model_provider: provider } } })
    return
  }
  if (msg.method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { data: models.map(id => ({ id, displayName: id, isDefault: id === models[0] })), nextCursor: null },
    })
    if (mode === 'drop-after-list') {
      setTimeout(() => process.exit(255), 30)
    }
    return
  }
  if (msg.method === 'thread/start') {
    const id = 'remote-thread-' + (++seq)
    const thread = { id, cwd: msg.params.cwd, modelProvider: msg.params.modelProvider, status: { type: 'idle' } }
    threads.set(id, thread)
    send({ jsonrpc: '2.0', id: msg.id, result: { thread } })
    return
  }
  if (msg.method === 'thread/read') {
    const thread = threads.get(msg.params.threadId)
    send({ jsonrpc: '2.0', id: msg.id, result: { thread } })
    return
  }
  if (msg.method === 'thread/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [...threads.values()], nextCursor: null } })
    return
  }
  if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'remote-turn-' + (++seq) } } })
    return
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } })
})
`
  await writeFile(scriptPath, body, { mode: 0o755 })
  await chmod(scriptPath, 0o755)
  return scriptPath
}

it('binds grants to the exact pairing and rejects ambiguous or injectable connection settings', () => {
  const parse = (e: unknown) => parseSshWorkspaces({ version: 1, workspaces: [e] }, '/state')[0]!.id
  expect(parse(pair)).toBe(parse({ ...pair, label: 'Renamed' }))
  for (
    const entry of [
      { ...pair, host: 'another.example' },
      { ...pair, port: 222 },
      { ...pair, user: 'other' },
      { ...pair, cwd: '/other' },
      { ...pair, hostKey: sshKey() },
      { ...pair, clientPublicKey: sshKey() },
      { ...pair, modelProvider: 'other' },
    ]
  ) {
    expect(parse(entry)).not.toBe(parse(pair))
  }
  for (
    const entry of [
      { ...pair, cwd: 'relative' },
      { ...pair, cwd: '/target/../other' },
      { ...pair, host: '-oProxyCommand=other' },
      { ...pair, clientPublicKey: 'secret' },
      { ...pair, agentForwarding: true },
    ]
  ) expect(() => parse(entry)).toThrow()
})
it('admits only issued sessions in their remote cwd across reconnections and rechecks immediately before dispatch', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-pair-'))
  temp.push(dir)
  const conf = parseSshWorkspaces({ version: 1, workspaces: [pair] }, dir)[0]!
  let cwd = pair.cwd
  const thread = () => ({ id: 'one', cwd, modelProvider: 'openai' })
  const calls = vi.fn(async (method: string, params: unknown, _signal?: AbortSignal, guard?: () => boolean) => {
    if (guard && !guard()) throw Error('revoked')
    if (method === 'thread/list') return { data: [thread(), { ...thread(), id: 'other' }], nextCursor: null }
    if (method === 'turn/start') return { turn: { id: 'turn' } }
    if (method === 'thread/read' || method === 'thread/start') return { thread: thread() }
    throw Error('unexpected method')
  })
  const native = { generation: '1', request: calls, close: async () => {} } as unknown as CodexAppServerRpc
  const owner = scopeSshWorkspace(conf, native)
  await expect(owner.request('thread/start', { cwd: '/else', modelProvider: 'openai' })).rejects.toThrow()
  expect(calls).not.toHaveBeenCalled()
  await owner.request('thread/start', { cwd, modelProvider: 'openai' })
  const resumed = scopeSshWorkspace(conf, native)
  await expect(resumed.request('thread/list', {})).resolves.toEqual({ data: [thread()], nextCursor: null })
  await expect(resumed.request('thread/read', { threadId: 'other' })).rejects.toThrow()
  await expect(resumed.request('turn/start', { threadId: 'one' }, undefined, () => false)).rejects.toThrow('revoked')
  await resumed.request('turn/start', { threadId: 'one' })
  expect(calls.mock.calls.at(-1)?.[1]).toMatchObject({
    cwd,
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'readOnly' },
  })
  cwd = '/changed'
  await expect(resumed.request('turn/start', { threadId: 'one' })).rejects.toThrow()
  expect(calls.mock.calls.at(-1)?.[0]).toBe('thread/read')
  await expect(resumed.request('command/exec', {})).rejects.toThrow()
})

it('validates remote cwd and codex presence in buildSshRemoteCommand safely without shell injection', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-ssh-cmd-'))
  temp.push(dir)
  const validDir = path.join(dir, "o'neil project")
  const missingDir = path.join(dir, 'does-not-exist')
  await mkdir(validDir)

  const missingCmd = buildSshRemoteCommand(missingDir)
  await expect(execFileAsync('/bin/sh', ['-c', missingCmd])).rejects.toMatchObject({
    code: 66,
    stderr: expect.stringContaining(REMOTE_CWD_UNAVAILABLE_MARKER),
  })

  const noCodexCmd = buildSshRemoteCommand(validDir)
  await expect(execFileAsync('/bin/sh', ['-c', noCodexCmd], { env: { PATH: '/nonexistent' } })).rejects.toMatchObject({
    code: 67,
    stderr: expect.stringContaining(REMOTE_CODEX_UNAVAILABLE_MARKER),
  })

  const fakeBin = path.join(dir, 'bin')
  await mkdir(fakeBin)
  const marker = path.join(dir, 'ran-cwd.txt')
  await writeFile(
    path.join(fakeBin, 'codex'),
    `#!/bin/sh\npwd > ${JSON.stringify(marker)}\nprintf 'args:%s\\n' "$*"\n`,
    { mode: 0o755 },
  )
  await chmod(path.join(fakeBin, 'codex'), 0o755)
  const { stdout } = await execFileAsync('/bin/sh', ['-c', noCodexCmd], { env: { PATH: `${fakeBin}:/usr/bin:/bin` } })
  expect(stdout.trim()).toBe('args:app-server --listen stdio://')
})

it('connects, executes, verifies, and honestly classifies failures over real spawned SSH transport', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-ssh-real-'))
  temp.push(dir)
  const sock = await createAgentSocket(dir)
  const argsLogPath = path.join(dir, 'ssh-args.json')
  const config = parseSshWorkspaces({ version: 1, workspaces: [{ ...pair, agentSocket: sock }] }, dir)[0]!

  // 1. Valid connection + hardened SSH args + remote thread/turn execution + temp key cleanup
  const okSsh = await createFakeSshBinary(dir, { mode: 'ok', argsLogPath, models: ['gpt-5.4', 'gpt-5.4-mini'] })
  const rpc = await startSshWorkspace(config, {}, { sshExecutable: okSsh })
  try {
    const started = await rpc.request<{ thread: { id: string; cwd: string } }>('thread/start', {
      cwd: pair.cwd,
      modelProvider: 'openai',
    })
    expect(started.thread.cwd).toBe(pair.cwd)
    const turn = await rpc.request<{ turn: { id: string } }>('turn/start', { threadId: started.thread.id })
    expect(turn.turn.id).toMatch(/^remote-turn-/u)
  } finally {
    await rpc.close()
  }
  const logged = JSON.parse(await readFile(argsLogPath, 'utf8'))
  expect(logged.sshAuthSock).toBe(sock)
  expect(logged.hostsExists).toBe(true)
  expect(logged.hostsContent).toContain(`cordisx-workspace ${pair.hostKey}`)
  expect(logged.idExists).toBe(true)
  expect(logged.idContent).toContain(pair.clientPublicKey)
  expect(logged.args).toEqual(expect.arrayContaining([
    '-F',
    '/dev/null',
    '-T',
    '-oBatchMode=yes',
    '-oIdentitiesOnly=yes',
    '-oForwardAgent=no',
    '-oClearAllForwardings=yes',
    '-oStrictHostKeyChecking=yes',
    '-oHostKeyAlgorithms=ssh-ed25519',
  ]))
  // Temp directory containing known_hosts/identity.pub must be cleaned up after startSshWorkspace returns.
  const idFlagIndex = logged.args.indexOf('-i')
  await expect(stat(logged.args[idFlagIndex + 1])).rejects.toThrow()

  const verified = await verifySshWorkspace(config, {}, { sshExecutable: okSsh })
  expect(verified).toMatchObject({ ok: true, id: config.id, cwd: pair.cwd, modelIds: ['gpt-5.4', 'gpt-5.4-mini'] })

  // 2. Honest failure classification for every unreachable/invalid failure mode
  const regularFile = path.join(dir, 'not-a-socket')
  await writeFile(regularFile, 'nope')
  const noSocketConfig = parseSshWorkspaces(
    { version: 1, workspaces: [{ ...pair, agentSocket: regularFile }] },
    dir,
  )[0]!
  await expect(startSshWorkspace(noSocketConfig, {}, { sshExecutable: okSsh })).rejects.toMatchObject({
    name: 'SshWorkspaceError',
    code: 'ssh-agent-unavailable',
  })

  for (
    const [mode, expectedCode] of [
      ['unreachable', 'ssh-unreachable'],
      ['host-key-mismatch', 'ssh-host-key-mismatch'],
      ['auth-failed', 'ssh-auth-failed'],
      ['missing-cwd', 'remote-cwd-unavailable'],
      ['missing-codex', 'remote-codex-unavailable'],
      ['wrong-provider', 'remote-provider-mismatch'],
    ] as const
  ) {
    const bin = await createFakeSshBinary(dir, { mode })
    const result = await verifySshWorkspace(config, {}, { sshExecutable: bin })
    expect(result).toMatchObject({ ok: false, code: expectedCode })
    await expect(startSshWorkspace(config, {}, { sshExecutable: bin })).rejects.toBeInstanceOf(SshWorkspaceError)
  }
})

it('tracks honest connected, unreachable, disconnected, and invalid-config states in ServiceSshWorkspaces', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-ssh-svc-'))
  temp.push(dir)
  const sock = await createAgentSocket(dir)
  const goodPair = { ...pair, label: 'Good Remote', host: 'good.example', agentSocket: sock }
  const badPair = { ...pair, label: 'Bad Remote', host: 'bad.example', cwd: '/missing/dir', agentSocket: sock }
  await writeSshWorkspaces(dir, { version: 1, workspaces: [goodPair, badPair] })
  const fileStat = await stat(sshWorkspacesPath(dir))
  expect(fileStat.mode & 0o077).toBe(0)

  const okBin = await createFakeSshBinary(dir, { mode: 'ok', models: ['gpt-5.4'] })
  const missingCwdBin = await createFakeSshBinary(dir, { mode: 'missing-cwd' })
  const fleet = await ProviderFleet.create([])
  const diagnostics: string[] = []
  const service = new ServiceSshWorkspaces(dir, {}, {
    retryIntervalMs: 50,
    onDiagnostic: msg => diagnostics.push(msg),
    spawnProcess: ((_cmd: string, args: readonly string[], opts: unknown) => {
      const targetHost = args[args.indexOf('--') + 1]
      const realBin = targetHost === 'good.example' ? okBin : missingCwdBin
      return spawn(realBin, args as string[], opts as never)
    }) as never,
  })

  try {
    await service.sync(fleet, new Set())
    expect(service.available.map(c => c.displayName)).toEqual(['Good Remote'])
    const snapshot = service.statuses()
    expect(snapshot.configError).toBeUndefined()
    expect(snapshot.workspaces).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Good Remote', state: 'connected' }),
      expect.objectContaining({ label: 'Bad Remote', state: 'unreachable', errorCode: 'remote-cwd-unavailable' }),
    ]))
    expect(diagnostics.some(d => d.includes('remote-cwd-unavailable'))).toBe(true)

    const catalog = await serviceRuntimeModelCatalog(fleet, [], [], service.available)
    expect(catalog.ok).toBe(true)
    if (catalog.ok) {
      expect(catalog.value.targets).toHaveLength(1)
      expect(catalog.value.targets[0]).toMatchObject({
        runtimeId: 'codex',
        workspace: { kind: 'ssh', cwd: goodPair.cwd },
      })
    }

    // Corrupt config must report configError honestly and disconnect active pairs.
    await writeFile(sshWorkspacesPath(dir), '{invalid-json', { mode: 0o600 })
    await service.sync(fleet, new Set())
    expect(service.available).toHaveLength(0)
    expect(service.statuses().configError).toBeTruthy()
  } finally {
    await service.close()
    await fleet.close()
  }
})

it('immediately withdraws disconnected SSH workspaces from available targets and ProviderFleet', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-ssh-drop-'))
  temp.push(dir)
  const sock = await createAgentSocket(dir)
  await writeSshWorkspaces(dir, { version: 1, workspaces: [{ ...pair, label: 'Drop Box', agentSocket: sock }] })
  const dropBin = await createFakeSshBinary(dir, { mode: 'drop-after-list', models: ['gpt-5.4'] })
  const fleet = await ProviderFleet.create([])
  const service = new ServiceSshWorkspaces(dir, {}, { sshExecutable: dropBin, retryIntervalMs: 60_000 })
  try {
    await service.sync(fleet, new Set())
    expect(service.available).toHaveLength(1)
    const catalogBefore = await serviceRuntimeModelCatalog(fleet, [], [], service.available)
    expect(catalogBefore.ok && catalogBefore.value.targets).toHaveLength(1)
    // Wait for remote process exit after model/list to propagate disconnect immediately.
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(service.available).toHaveLength(0)
    expect(service.statuses().workspaces[0]).toMatchObject({
      label: 'Drop Box',
      state: 'disconnected',
      errorCode: 'ssh-unreachable',
    })
    const catalogAfter = await serviceRuntimeModelCatalog(fleet, [], [], service.available)
    expect(catalogAfter.ok && catalogAfter.value.targets).toHaveLength(0)
  } finally {
    await service.close()
    await fleet.close()
  }
})

it('manages paired SSH workspaces via CLI add/list/verify/remove with honest failure rejection', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-ssh-cli-'))
  temp.push(dir)
  const homeDir = path.join(dir, 'cordisx-home')
  const sock = await createAgentSocket(dir)
  const okBin = await createFakeSshBinary(dir, { mode: 'ok', models: ['gpt-5.4'] })
  const unreachableBin = await createFakeSshBinary(dir, { mode: 'unreachable' })
  const lines: string[] = []
  const runtime = {
    env: { ...process.env, CORDISX_HOME: homeDir },
    stdout: (line: string) => {
      lines.push(line)
    },
  }

  // Unreachable add must reject and not persist fake config.
  await expect(runSshWorkspaceCommand(
    [
      'add',
      '--label',
      'Prod Box',
      '--host',
      pair.host,
      '--user',
      pair.user,
      '--cwd',
      pair.cwd,
      '--host-key',
      pair.hostKey,
      '--client-public-key',
      pair.clientPublicKey,
      '--agent-socket',
      sock,
      '--json',
    ],
    runtime,
    { sshExecutable: unreachableBin },
  )).rejects.toThrow(/ssh-unreachable/u)
  const stateDir = path.join(homeDir, 'apps', 'codex', 'profiles', 'default', 'platform-runtime')
  expect(await readSshWorkspaces(stateDir)).toEqual([])

  // Reachable add verifies and persists cleanly.
  lines.length = 0
  await runSshWorkspaceCommand(
    [
      'add',
      '--label',
      'Prod Box',
      '--host',
      pair.host,
      '--user',
      pair.user,
      '--cwd',
      pair.cwd,
      '--host-key',
      pair.hostKey,
      '--client-public-key',
      pair.clientPublicKey,
      '--agent-socket',
      sock,
      '--json',
    ],
    runtime,
    { sshExecutable: okBin },
  )
  const added = JSON.parse(lines.join('\n'))
  expect(added).toMatchObject({
    ok: true,
    saved: true,
    workspace: { label: 'Prod Box', cwd: pair.cwd },
    verification: { ok: true, modelIds: ['gpt-5.4'] },
  })

  // list --verify --json reports live connected state
  lines.length = 0
  await runSshWorkspaceCommand(['list', '--verify', '--json'], runtime, { sshExecutable: okBin })
  const listed = JSON.parse(lines.join('\n'))
  expect(listed.workspaces).toHaveLength(1)
  expect(listed.workspaces[0].verification).toMatchObject({ ok: true, modelIds: ['gpt-5.4'] })

  // verify fails honestly when remote becomes unreachable
  lines.length = 0
  await expect(runSshWorkspaceCommand(['verify', '--json'], runtime, { sshExecutable: unreachableBin }))
    .rejects.toThrow(/ssh-unreachable/u)

  // remove deletes cleanly
  lines.length = 0
  await runSshWorkspaceCommand(['remove', '--label', 'Prod Box', '--json'], runtime)
  expect(JSON.parse(lines.join('\n'))).toMatchObject({ ok: true, removed: 1, remaining: 0 })
  expect(await readSshWorkspaces(stateDir)).toEqual([])
})
