import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { access, chmod, constants, lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { extractFile } from '@electron/asar'
import type { CordisXDataMode } from '../cli/parse.js'
import { processIdentityStatus } from '../cli/supervisor-state.js'
import { resolveClient } from '../cli/terminal-client-check.js'
import { agyGatewayBindingPath, type AgyGatewayBindingRecord } from './agy-gateway-server.js'
import { acquireKernelOperationLock, KernelOperationBusyError } from './kernel-operation-lock.js'
import { processIdentityEnvironment } from './process-start-identity.js'

const execFileAsync = promisify(execFile)

export interface AgyProfileLeaseRecord {
  readonly schemaVersion: 1
  readonly instanceToken: string
  readonly appId: 'agy'
  readonly profileId: string
  readonly dataMode: CordisXDataMode
  readonly phase: 'starting' | 'ready' | 'stopping' | 'failed'
  readonly supervisorPid: number
  readonly supervisorStartedAt: string
  readonly hostPid?: number
  readonly hostStartedAt?: string
  readonly executable: string
  readonly userDataDir?: string
  readonly geminiDir?: string
  readonly debugPort: number
  readonly cdpEndpoint: string
  readonly gatewayUrl?: string
  readonly gatewayPort?: number
  readonly embedHttpOrigin?: string
  readonly embedHttpsOrigin?: string
  readonly webOrigin: string | null
  readonly activeServiceId?: string
  readonly activeModelId?: string
  readonly activeServiceLabel?: string
  readonly activeModelLabel?: string
  readonly activeBrand?: string
  readonly version: string
  readonly createdAt: string
  readonly failure?: string
}

export function supportsAgyAppGatewayVersion(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/u.exec(value)
  if (!match) return false
  const major = Number(match[1]), minor = Number(match[2])
  return major > 2 || (major === 2 && minor >= 15)
}

/** Audited shell-capture contracts across Antigravity 2.15..2.38+. */
export function supportsAgyAppShellCaptureContract(digests: readonly string[]): boolean {
  const auditedSets: readonly (readonly [string, string, string])[] = [
    [
      'a6cd83287d7d1eaeab7af450e5af3eff960a2869e7eabd5ce1d8ce8459e87dcd',
      'bd08603ee9c210dd0eebb5e5eb2124522660f198b2e12f53a4fbd2c9763a6e44',
      '8d5c6ec4ff5c5f879a01b4275fc91c91fb5797ffa2f92af9c94ebda30c2da3f8',
    ],
    [
      'a2b074868d01f1203cacce1dd351e7f4c0d5f991dbcedab58f03b9c5fdfd95bb',
      'bd08603ee9c210dd0eebb5e5eb2124522660f198b2e12f53a4fbd2c9763a6e44',
      '8d5c6ec4ff5c5f879a01b4275fc91c91fb5797ffa2f92af9c94ebda30c2da3f8',
    ],
  ]
  return digests.length === 3 && auditedSets.some(audited => audited.every((val, idx) => digests[idx] === val))
}

export function agyProfileRoot(cordisxHomeDir: string, profileId: string): string {
  return path.join(cordisxHomeDir, 'apps', 'agy', 'profiles', profileId)
}

export function agyProfileLeasePath(cordisxHomeDir: string, profileId: string): string {
  return path.join(agyProfileRoot(cordisxHomeDir, profileId), 'lease.json')
}

export function agyProfileDataDir(cordisxHomeDir: string, profileId: string): string {
  return path.join(agyProfileRoot(cordisxHomeDir, profileId), 'user-data')
}

export function agyProfileGeminiDir(cordisxHomeDir: string, profileId: string): string {
  return path.join(agyProfileRoot(cordisxHomeDir, profileId), 'gemini')
}

export async function resolveAgyDesktopExecutable(
  explicit: string | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const candidates = explicit
    ? [explicit]
    : process.platform === 'darwin'
    ? [
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      path.join(env.HOME ?? os.homedir(), 'Applications/Antigravity.app/Contents/MacOS/Antigravity'),
      'antigravity',
    ]
    : ['antigravity']
  for (const candidate of candidates) {
    const resolved = await resolveClient(candidate, cwd, env)
    if (!resolved) continue
    try {
      await access(resolved, constants.X_OK)
      return await realpath(resolved)
    } catch { /* Try next candidate. */ }
  }
  throw new Error('Antigravity App was not found; install it or pass --executable with its executable path')
}

export async function assertAgyAppArchiveContract(executable: string, allowMockWithoutArchive = false): Promise<void> {
  const dir = path.dirname(executable)
  const archives = [path.resolve(dir, '../Resources/app.asar'), path.join(dir, 'resources/app.asar')]
  let info: { name?: unknown; version?: unknown } | undefined
  let selectedArchive: string | undefined
  for (const archive of archives) {
    try {
      await lstat(archive)
      info = JSON.parse(extractFile(archive, 'package.json').toString('utf8'))
      if (info?.name === 'antigravity') {
        selectedArchive = archive
        break
      }
      info = undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
    }
  }
  if (!info) {
    if (allowMockWithoutArchive) return
    throw new Error('Cannot verify the Antigravity App version needed for a gateway service')
  }
  if (!supportsAgyAppGatewayVersion(info.version)) {
    throw new Error('Antigravity App 2.15.0 or newer is required for a gateway service')
  }
  try {
    const digests = [
      'dist/languageServer.js',
      'dist/loginShellEnv.js',
      'dist/loginShellPolicy.js',
    ].map(file => createHash('sha256').update(extractFile(selectedArchive!, file)).digest('hex'))
    if (!supportsAgyAppShellCaptureContract(digests)) {
      throw new Error('Unsupported shell environment contract')
    }
  } catch {
    throw new Error(
      'Cannot verify how this Antigravity App imports its shell environment; selected service was not started',
    )
  }
}

export async function allocateFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      srv.close(err => (err ? reject(err) : resolve(port)))
    })
  })
}

export async function writeAgyLeaseAtomic(
  cordisxHomeDir: string,
  profileId: string,
  lease: AgyProfileLeaseRecord,
): Promise<void> {
  const root = agyProfileRoot(cordisxHomeDir, profileId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(root, 0o700)
  const target = agyProfileLeasePath(cordisxHomeDir, profileId)
  const temp = path.join(root, `.lease-${randomBytes(8).toString('hex')}.tmp`)
  await writeFile(temp, `${JSON.stringify(lease, null, 2)}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(temp, 0o600)
  await rename(temp, target)
}

export async function readAgyProfileLease(
  cordisxHomeDir: string,
  profileId: string,
): Promise<AgyProfileLeaseRecord | undefined> {
  try {
    const raw = JSON.parse(await readFile(agyProfileLeasePath(cordisxHomeDir, profileId), 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const doc = raw as Record<string, unknown>
    if (
      doc.schemaVersion !== 1 || doc.appId !== 'agy' || typeof doc.profileId !== 'string'
      || typeof doc.supervisorPid !== 'number' || typeof doc.supervisorStartedAt !== 'string'
      || typeof doc.instanceToken !== 'string'
    ) return undefined
    return doc as unknown as AgyProfileLeaseRecord
  } catch {
    return undefined
  }
}

export async function acquireAgyProfileLock(cordisxHomeDir: string, profileId: string, timeoutMs = 15_000) {
  const root = agyProfileRoot(cordisxHomeDir, profileId)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const lockPath = path.join(root, 'lifecycle.mutex')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await acquireKernelOperationLock(lockPath)
    } catch (error) {
      if (!(error instanceof KernelOperationBusyError) || Date.now() >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 40))
    }
  }
}

function isOfficialAgyBundleExecutable(executable: string): boolean {
  return executable.endsWith('/Antigravity.app/Contents/MacOS/Antigravity')
    || path.basename(executable).toLowerCase() === 'antigravity'
    || path.basename(executable).toLowerCase() === 'antigravity.exe'
}

async function commandMatchesAgyExecutable(
  commandLine: string,
  realExecutable: string,
  targetBasename: string,
): Promise<boolean> {
  const trimmed = commandLine.trim()
  if (!trimmed) return false
  if (trimmed.includes('agy-supervisor') || /\bcordisx\b/u.test(trimmed.split(/\s+/u)[0] ?? '')) return false
  if (
    trimmed.startsWith(realExecutable)
    && (trimmed.length === realExecutable.length || /\s/u.test(trimmed[realExecutable.length]!))
  ) {
    return true
  }
  const tokens = trimmed.split(/\s+/u)
  const firstToken = tokens[0] ?? ''
  const firstBase = path.basename(firstToken).toLowerCase()
  if (firstBase === targetBasename) {
    const resolvedFirst = await realpath(firstToken).catch(() => firstToken)
    if (resolvedFirst === realExecutable) return true
  }
  if (['sh', 'bash', 'zsh', 'node'].includes(firstBase)) {
    for (const token of tokens.slice(1)) {
      if (token.startsWith('-')) continue
      if (path.basename(token).toLowerCase() === targetBasename) {
        const resolvedScript = await realpath(token).catch(() => token)
        if (resolvedScript === realExecutable) return true
      }
      break
    }
  }
  if (isOfficialAgyBundleExecutable(realExecutable)) {
    if (
      firstToken.endsWith('/Antigravity.app/Contents/MacOS/Antigravity')
      || (process.platform === 'linux' && firstBase === 'antigravity')
    ) {
      return true
    }
  }
  return false
}

/**
 * Lists running PIDs matching `executable` that are NOT owned by `ownedHostPid`.
 * Uses `ps` without touching or signaling any process.
 */
export async function findUnmanagedAgyPids(
  executable: string,
  ownedHostPid: number | undefined,
): Promise<readonly number[]> {
  if (process.platform === 'win32') return []
  const realExecutable = await realpath(executable).catch(() => executable)
  const targetBasename = path.basename(realExecutable).toLowerCase()
  const result = await execFileAsync('/bin/ps', ['-ww', '-ax', '-o', 'pid=,command='], {
    maxBuffer: 8 * 1024 * 1024,
    env: processIdentityEnvironment(),
  })
  const unmanaged: number[] = []
  for (const rawLine of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/u.exec(rawLine)
    if (!match) continue
    const pid = Number.parseInt(match[1]!, 10)
    const cmd = match[2]!
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue
    if (ownedHostPid !== undefined && pid === ownedHostPid) continue
    if (await commandMatchesAgyExecutable(cmd, realExecutable, targetBasename)) {
      unmanaged.push(pid)
    }
  }
  return unmanaged
}

export async function verifyOwnedLeaseHostAlive(lease: AgyProfileLeaseRecord): Promise<boolean> {
  if (lease.hostPid === undefined || lease.hostStartedAt === undefined) return false
  const status = await processIdentityStatus(lease.hostPid, lease.hostStartedAt)
  if (status !== 'alive') return false
  if (process.platform !== 'win32') {
    try {
      const { stdout } = await execFileAsync(
        '/bin/ps',
        ['-ww', '-p', String(lease.hostPid), '-o', 'command='],
        { env: processIdentityEnvironment() },
      )
      if (!stdout.includes(`--remote-debugging-port=${lease.debugPort}`)) return false
    } catch {
      return false
    }
  }
  return true
}

export async function verifyOwnedLeaseSupervisorAlive(lease: AgyProfileLeaseRecord): Promise<boolean> {
  return (await processIdentityStatus(lease.supervisorPid, lease.supervisorStartedAt)) === 'alive'
}

export async function terminateVerifiedProcess(
  pid: number,
  startedAt: string,
  timeoutMs = 10_000,
): Promise<void> {
  const initial = await processIdentityStatus(pid, startedAt)
  if (initial === 'dead') return
  if (initial === 'unknown') {
    throw new Error(`Unable to verify process identity for pid ${pid}; refusing to signal`)
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
    throw error
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const current = await processIdentityStatus(pid, startedAt)
    if (current === 'dead') return
    await new Promise(resolve => setTimeout(resolve, 80))
  }
  const beforeKill = await processIdentityStatus(pid, startedAt)
  if (beforeKill === 'alive') {
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
  }
}

export async function readLiveAgyGatewayBinding(
  cordisxHomeDir: string,
  profileId: string,
): Promise<
  {
    readonly binding: AgyGatewayBindingRecord
    readonly controlToken: string
    readonly caCertPem: string
  } | undefined
> {
  const profileRoot = agyProfileRoot(cordisxHomeDir, profileId)
  try {
    const binding = JSON.parse(await readFile(agyGatewayBindingPath(profileRoot), 'utf8')) as AgyGatewayBindingRecord
    if (binding?.schemaVersion !== 1 || typeof binding.gatewayUrl !== 'string') return undefined
    const [controlToken, caCertPem] = await Promise.all([
      readFile(binding.controlTokenFile, 'utf8').then(t => t.trim()),
      readFile(binding.caCertPath, 'utf8'),
    ])
    if (!controlToken || !caCertPem) return undefined
    return { binding, controlToken, caCertPem }
  } catch {
    return undefined
  }
}
