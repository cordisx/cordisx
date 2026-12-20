import { constants } from 'node:fs'
import { access, chmod, mkdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import {
  liveProcessStartedAt,
  PROCESS_TABLE_MAX_BUFFER_BYTES,
  type ProcessIdentity,
  type ProcessIdentitySnapshot,
  processTable,
  type RecordedProcessStatus,
  unobservedProcessStatus,
} from './process-identity.js'
import { waitForMainInspectorUrl } from './main-inspector.js'

export {
  acquireCodexProfileLaunchLease,
  type CodexProfileLaunchLease,
  type CodexProfileLaunchLeaseOptions,
} from './profile-launch-lease.js'

export interface IsolatedCodexProfile {
  readonly userDataDir: string
  /** True only for a directory CordisX allocated and can safely sweep on exit. */
  readonly cleanupOwned: boolean
}

export interface IsolatedCodexProfileOptions {
  /** Selected CordisX home; project-scoped Chromium state must remain inside it. */
  readonly cordisxHomeDir: string
  /** Explicit user override, which always wins and is never broadly swept. */
  readonly explicitProfileDir?: string
}

export const ONLINE_DEVTOOLS_ORIGIN = 'https://chrome-devtools-frontend.appspot.com'

function launchEnvironment(environment?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const result = { ...process.env }
  for (const [name, value] of Object.entries(environment ?? {})) {
    if (value === undefined) delete result[name]
    else result[name] = value
  }
  return result
}

const launchedProcessOwnership = new WeakMap<ChildProcess, ProcessOwnershipTracker>()
const pendingHiddenOwnership = new WeakMap<ChildProcess, ProcessOwnershipTracker>()

class ProcessOwnershipTracker {
  private readonly identities = new Map<number, string>()
  private readonly rootStartedAt: string | undefined
  private rootState: RecordedProcessStatus
  private readonly timer: NodeJS.Timeout
  private usedDarwinSnapshot = false

  constructor(private readonly rootPid: number) {
    try {
      this.rootStartedAt = liveProcessStartedAt(rootPid)
    } catch {
      this.rootStartedAt = undefined
    }
    this.rootState = this.rootStartedAt === undefined ? 'unknown' : 'alive'
    if (this.rootStartedAt !== undefined) this.identities.set(rootPid, this.rootStartedAt)
    this.capture()
    this.timer = setInterval(() => this.capture(), 250)
    this.timer.unref()
  }

  get pid(): number {
    return this.rootPid
  }

  rootStatus(): RecordedProcessStatus {
    return this.rootState
  }

  rootAlive(): boolean {
    if (this.rootStartedAt === undefined) return false
    try {
      return liveProcessStartedAt(this.rootPid) === this.rootStartedAt
    } catch {
      return false
    }
  }

  usesDarwinSnapshot(): boolean {
    return this.usedDarwinSnapshot
  }

  stop(): readonly ProcessIdentity[] {
    clearInterval(this.timer)
    const snapshot = processTable()
    this.captureSnapshot(snapshot)
    if (snapshot.source === 'darwin-same-uid') {
      if (this.rootStartedAt === undefined) throw new Error('Could not verify launched Host process identity')
      const observed = new Set(snapshot.processes.map(item => item.pid))
      for (const pid of this.identities.keys()) {
        if (!observed.has(pid) && unobservedProcessStatus(snapshot.source, pid) === 'unknown') {
          throw new Error(`Could not verify whether launched Host process ${pid} stopped`)
        }
      }
    }
    return snapshot.processes.filter(item => this.identities.get(item.pid) === item.startedAt)
  }

  captureNow(): void {
    this.capture()
  }

  private capture(): void {
    try {
      this.captureSnapshot(processTable())
    } catch {
      this.rootState = 'unknown'
    }
  }

  private captureSnapshot({ source, processes }: ProcessIdentitySnapshot): void {
    if (source === 'darwin-same-uid') this.usedDarwinSnapshot = true
    const live = new Map(processes.map(item => [item.pid, item]))
    const root = live.get(this.rootPid)
    this.rootState = this.rootStartedAt === undefined
      ? 'unknown'
      : root === undefined
      ? unobservedProcessStatus(source, this.rootPid)
      : root.startedAt === this.rootStartedAt
      ? 'alive'
      : 'dead'
    const owned = new Set<number>()
    for (const [pid, startedAt] of this.identities) {
      if (live.get(pid)?.startedAt === startedAt) owned.add(pid)
    }
    if (this.rootStartedAt !== undefined && live.get(this.rootPid)?.startedAt === this.rootStartedAt) {
      owned.add(this.rootPid)
    }
    let changed = true
    while (changed) {
      changed = false
      for (const item of processes) {
        if (owned.has(item.pid) || !owned.has(item.parentPid)) continue
        owned.add(item.pid)
        changed = true
      }
    }
    for (const item of processes) {
      if (owned.has(item.pid) && !this.identities.has(item.pid)) this.identities.set(item.pid, item.startedAt)
    }
  }
}

async function executableFile(candidate: string): Promise<string> {
  const metadata = await stat(candidate)
  if (!metadata.isFile()) throw new Error(`host executable is not a regular file: ${candidate}`)
  await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
  return candidate
}

async function firstExecutable(paths: readonly string[]): Promise<string | undefined> {
  for (const candidate of paths) {
    if (await executableFile(candidate).then(() => true).catch(() => false)) return candidate
  }
}

function appBundleRoot(executable: string): string | undefined {
  const normalized = path.resolve(executable)
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`
  const markerIndex = normalized.lastIndexOf(marker)
  if (markerIndex === -1) return undefined
  const root = normalized.slice(0, markerIndex)
  return root.endsWith('.app') ? root : undefined
}

/** Version of the selected macOS App, read from its bundle before renderer injection. */
export async function readCodexAppVersion(executable: string | undefined): Promise<string | undefined> {
  if (process.platform !== 'darwin' || executable === undefined) return undefined
  const bundleRoot = appBundleRoot(executable)
  if (bundleRoot === undefined) return undefined
  return await new Promise(resolve => {
    execFile(
      '/usr/bin/plutil',
      ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(bundleRoot, 'Contents', 'Info.plist')],
      { encoding: 'utf8' },
      (error, stdout) => {
        const version = stdout.trim()
        resolve(error === null && /^\d+\.\d+\.\d+$/u.test(version) ? version : undefined)
      },
    )
  })
}

function numericVersion(value: string): readonly bigint[] | undefined {
  const trimmed = value.trim()
  if (!/^\d+(?:\.\d+)*$/u.test(trimmed)) return undefined
  return trimmed.split('.').map(part => BigInt(part))
}

function compareNumericVersions(left: readonly bigint[], right: readonly bigint[]): number {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index] ?? 0n
    const rightPart = right[index] ?? 0n
    if (leftPart > rightPart) return 1
    if (leftPart < rightPart) return -1
  }
  return 0
}

async function macOSAppBuildVersion(executable: string): Promise<readonly bigint[] | undefined> {
  const bundleRoot = appBundleRoot(executable)
  if (bundleRoot === undefined) return undefined
  return await new Promise(resolve => {
    execFile(
      '/usr/bin/plutil',
      ['-extract', 'CFBundleVersion', 'raw', '-o', '-', path.join(bundleRoot, 'Contents', 'Info.plist')],
      { encoding: 'utf8' },
      (error, stdout) => resolve(error === null ? numericVersion(stdout) : undefined),
    )
  })
}

async function newestExecutable(
  paths: readonly string[],
  versionFor: (executable: string) => Promise<readonly bigint[] | undefined>,
): Promise<string | undefined> {
  const available = await Promise.all(paths.map(async (candidate, index) => ({
    candidate,
    index,
    valid: await executableFile(candidate).then(() => true).catch(() => false),
  })))
  const versioned = await Promise.all(
    available.filter(item => item.valid).map(async item => ({
      ...item,
      version: await versionFor(item.candidate),
    })),
  )
  versioned.sort((left, right) => {
    if (left.version === undefined && right.version === undefined) return left.index - right.index
    if (left.version === undefined) return 1
    if (right.version === undefined) return -1
    return compareNumericVersions(right.version, left.version) || left.index - right.index
  })
  return versioned[0]?.candidate
}

/** Return trusted platform candidates without deriving paths from the cwd. */
export function codexExecutableCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir = os.homedir(),
): readonly string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Codex.app/Contents/MacOS/ChatGPT',
      '/Applications/Codex.app/Contents/MacOS/Codex',
      path.join(homedir, 'Applications/Codex.app/Contents/MacOS/ChatGPT'),
      path.join(homedir, 'Applications/Codex.app/Contents/MacOS/Codex'),
      '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
      path.join(homedir, 'Applications/ChatGPT.app/Contents/MacOS/ChatGPT'),
    ]
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData === undefined || localAppData === '' || !path.win32.isAbsolute(localAppData)) return []
    return [
      path.win32.join(localAppData, 'Programs', 'Codex', 'Codex.exe'),
      path.win32.join(localAppData, 'Programs', 'ChatGPT', 'ChatGPT.exe'),
    ]
  }
  return []
}

/** Resolve the native Codex executable without reading or changing its profile. */
export async function resolveCodexExecutable(
  explicit?: string,
  candidates: readonly string[] = codexExecutableCandidates(),
  versionFor: (executable: string) => Promise<readonly bigint[] | undefined> = macOSAppBuildVersion,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (explicit !== undefined) {
    const resolved = path.resolve(explicit)
    return await executableFile(resolved)
  }
  const found = platform === 'darwin'
    ? await newestExecutable(candidates, versionFor)
    : await firstExecutable(candidates)
  if (found === undefined) {
    throw new Error('Codex/ChatGPT executable not found; pass --executable <path> or use --attach')
  }
  return found
}

/** Find an ephemeral loopback port for an isolated launch. */
export async function findFreeLoopbackPort(): Promise<number> {
  const server = createServer()
  server.unref()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('failed to allocate a loopback CDP port')
  }
  await new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
  })
  return address.port
}

/** Fail before launch when an explicit loopback port is already owned. */
export async function assertLoopbackPortAvailable(port: number): Promise<void> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  }).catch((error) => {
    throw new Error(`loopback CDP port is unavailable: ${port}`, { cause: error })
  })
  await new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
  })
}

/** Derive a readable collision-resistant key for one project checkout. */
export function projectProfileKey(projectRoot: string): string {
  const resolved = path.resolve(projectRoot)
  const readable = path.basename(resolved).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project'
  const digest = createHash('sha256').update(resolved).digest('hex').slice(0, 12)
  return `${readable}-${digest}`
}

/** Resolve the stable, selected-home-scoped Chromium profile used by one project. */
export function defaultIsolatedProfileDir(projectRoot: string, cordisxHomeDir: string): string {
  return path.join(
    path.resolve(cordisxHomeDir),
    'projects',
    projectProfileKey(projectRoot),
    'cache',
    'codex-app-profile',
  )
}

/** Prepare only isolated Chromium state; HOME and CODEX_HOME remain shared. */
export async function prepareIsolatedCodexProfile(
  projectRoot: string,
  options: IsolatedCodexProfileOptions,
): Promise<IsolatedCodexProfile> {
  const userDataDir = path.resolve(
    options.explicitProfileDir ?? defaultIsolatedProfileDir(projectRoot, options.cordisxHomeDir),
  )
  const created = await mkdir(userDataDir, { recursive: true, mode: 0o700 })
  if (created !== undefined && process.platform !== 'win32') await chmod(userDataDir, 0o700)
  return { userDataDir, cleanupOwned: options.explicitProfileDir === undefined }
}

export function codexLaunchArgs(
  debugPort: number,
  extraArgs: readonly string[],
  profile?: IsolatedCodexProfile,
  allowOnlineDevTools = false,
): string[] {
  const origins = [
    `http://127.0.0.1:${debugPort}`,
    ...(allowOnlineDevTools ? [ONLINE_DEVTOOLS_ORIGIN] : []),
  ]
  return [
    ...extraArgs,
    ...(profile === undefined ? [] : [`--user-data-dir=${profile.userDataDir}`]),
    `--remote-debugging-address=127.0.0.1`,
    `--remote-debugging-port=${debugPort}`,
    `--remote-allow-origins=${origins.join(',')}`,
  ]
}

/** Launch a tracked Codex process with a loopback-only DevTools endpoint. */
export function launchCodex(
  executable: string,
  debugPort: number,
  extraArgs: readonly string[],
  profile?: IsolatedCodexProfile,
  allowOnlineDevTools = false,
  environment?: Readonly<Record<string, string | undefined>>,
  mainInspector = false,
): ChildProcess {
  const args = [
    ...codexLaunchArgs(debugPort, extraArgs, profile, allowOnlineDevTools),
    ...(mainInspector ? ['--inspect=127.0.0.1:0'] : []),
  ]
  const child = spawn(executable, args, {
    stdio: mainInspector ? ['ignore', 'ignore', 'pipe'] : profile === undefined ? 'inherit' : 'ignore',
    env: launchEnvironment(environment),
    // A launcher owns exactly one process group, so cleanup can stop the Host
    // tree (including Chromium helpers) without touching an ordinary Host.
    detached: process.platform !== 'win32',
  })
  if (child.pid !== undefined && process.platform !== 'win32') {
    launchedProcessOwnership.set(child, new ProcessOwnershipTracker(child.pid))
  }
  return child
}

export interface HiddenCodexLaunch {
  readonly child: ChildProcess
  readonly hostPid: number
  readonly inspectorUrl?: Promise<string>
}

export class HiddenHostIdentityUnconfirmedError extends Error {
  readonly retainProfileLease = true

  constructor() {
    super('Hidden Host identity was not confirmed; the profile launch lease must be retained')
    this.name = 'HiddenHostIdentityUnconfirmedError'
  }
}

export function retainProfileLeaseAfterHiddenHostFailure(error: unknown): boolean {
  return error instanceof HiddenHostIdentityUnconfirmedError && error.retainProfileLease
}

export type HostLaunchIdentityObserver = (
  pid: number,
  inspectorUrl?: Promise<string>,
) => boolean | void | Promise<boolean | void>

function applicationBundleForExecutable(executable: string): string {
  const macos = path.dirname(executable)
  const contents = path.dirname(macos)
  const bundle = path.dirname(contents)
  if (path.basename(macos) !== 'MacOS' || path.basename(contents) !== 'Contents' || path.extname(bundle) !== '.app') {
    throw new Error('Hidden Host launch requires a macOS app-bundle executable')
  }
  return bundle
}

export function hiddenHostPidFromProcessList(
  processList: string,
  executable: string,
  debugPort: number,
  mainInspectorPort?: number,
): number | undefined {
  const requiredArguments = [
    `--remote-debugging-port=${debugPort}`,
    ...(mainInspectorPort === undefined ? [] : [`--inspect-brk=127.0.0.1:${mainInspectorPort}`]),
  ]
  return processList
    .split('\n')
    .flatMap(line => {
      const match = /^\s*(\d+)\s+(.+)$/u.exec(line)
      if (match === null || !match[1] || !match[2]) return []
      const command = match[2]
      const argv = command.split(/\s+/u)
      return command.startsWith(`${executable} `) && requiredArguments.every(argument => argv.includes(argument))
        ? [Number.parseInt(match[1], 10)]
        : []
    })[0]
}

export function hiddenHostPid(
  executable: string,
  debugPort: number,
  mainInspectorPort?: number,
  readProcessList: () => string = () =>
    execFileSync('ps', ['-axo', 'pid=,command='], {
      encoding: 'utf8',
      maxBuffer: PROCESS_TABLE_MAX_BUFFER_BYTES,
    }),
): number | undefined {
  try {
    return hiddenHostPidFromProcessList(readProcessList(), executable, debugPort, mainInspectorPort)
  } catch {
    // Enumeration failure leaves identity unresolved so launch cleanup stays fail-closed.
    return undefined
  }
}

/** Launch a macOS Host hidden through Launch Services without retaining a stale recent Dock tile. */
export async function launchCodexHidden(
  executable: string,
  debugPort: number,
  extraArgs: readonly string[],
  profile?: IsolatedCodexProfile,
  allowOnlineDevTools = false,
  environment?: Readonly<Record<string, string | undefined>>,
  mainInspectorPort?: number,
): Promise<HiddenCodexLaunch> {
  if (process.platform !== 'darwin') throw new Error('Hidden Host launch requires macOS')
  const args = [
    ...codexLaunchArgs(debugPort, extraArgs, profile, allowOnlineDevTools),
    ...(mainInspectorPort === undefined ? [] : [`--inspect-brk=127.0.0.1:${mainInspectorPort}`]),
  ]
  const child = spawn(
    fileURLToPath(new URL('../../native/CordisXHostOpen', import.meta.url)),
    [applicationBundleForExecutable(executable), ...args],
    {
      stdio: 'ignore',
      env: {
        ...launchEnvironment(environment),
        CODEX_ELECTRON_START_IN_BACKGROUND: '1',
      },
      detached: true,
    },
  )
  const deadline = Date.now() + 8_000
  let hostPid: number | undefined
  while (Date.now() < deadline && hostPid === undefined) {
    if (child.exitCode !== null || child.signalCode !== null) break
    hostPid = hiddenHostPid(executable, debugPort, mainInspectorPort)
    if (hostPid === undefined) await new Promise(resolve => setTimeout(resolve, 20))
  }
  if (hostPid === undefined) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch { /* Identity remains unresolved, so the profile lease still fails closed. */ }
    }
    throw new HiddenHostIdentityUnconfirmedError()
  }
  // The process list proves the executable plus both fresh loopback ports.
  // Keep this provisional identity only for exact cleanup if inspector
  // confirmation fails; it is not an adopted Host until confirmation below.
  const ownership = new ProcessOwnershipTracker(hostPid)
  pendingHiddenOwnership.set(child, ownership)
  return {
    child,
    hostPid,
    ...(mainInspectorPort === undefined
      ? {}
      : {
        inspectorUrl: waitForMainInspectorUrl({
          port: mainInspectorPort,
          hostPid,
          hostStatus: () => ownership.rootStatus(),
          helperExited: () => child.exitCode !== null || child.signalCode !== null,
        }),
      }),
  }
}

/** Bind cleanup only after the main inspector has reported this exact PID. */
export function confirmHiddenCodexOwnership(launch: HiddenCodexLaunch): void {
  const pending = pendingHiddenOwnership.get(launch.child)
  const ownership = pending ?? new ProcessOwnershipTracker(launch.hostPid)
  if (ownership.pid !== launch.hostPid || !ownership.rootAlive()) {
    ownership.stop()
    throw new Error('Hidden Host launch identity changed before confirmation')
  }
  launchedProcessOwnership.set(launch.child, ownership)
  pendingHiddenOwnership.delete(launch.child)
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

async function waitForExit(child: ChildProcess, milliseconds: number, whileWaiting?: () => void): Promise<boolean> {
  if (exited(child)) return true
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      clearInterval(poll)
      child.removeListener('exit', onExit)
      resolve(false)
    }, milliseconds)
    const poll = setInterval(() => whileWaiting?.(), 50)
    poll.unref()
    const onExit = (): void => {
      clearTimeout(timer)
      clearInterval(poll)
      resolve(true)
    }
    child.once('exit', onExit)
  })
}

async function waitForHostStop(
  child: ChildProcess,
  milliseconds: number,
  ownership?: ProcessOwnershipTracker,
): Promise<boolean> {
  if (ownership === undefined || ownership.pid === child.pid) {
    return await waitForExit(child, milliseconds, () => ownership?.captureNow())
  }
  const hasStopped = (): boolean => {
    ownership.captureNow()
    return exited(child) && !ownership.rootAlive()
  }
  if (hasStopped()) return true
  return await new Promise<boolean>((resolve) => {
    const finish = (stopped: boolean): void => {
      clearTimeout(timer)
      clearInterval(poll)
      child.removeListener('exit', onExit)
      resolve(stopped)
    }
    const timer = setTimeout(() => finish(false), milliseconds)
    const poll = setInterval(() => {
      if (hasStopped()) finish(true)
    }, 50)
    poll.unref()
    const onExit = (): void => {
      if (hasStopped()) finish(true)
    }
    child.once('exit', onExit)
  })
}

/** Stop only the exact process returned by launchCodex. */
export async function terminateIsolatedCodex(child: ChildProcess, profile?: IsolatedCodexProfile): Promise<void> {
  const ownership = launchedProcessOwnership.get(child) ?? pendingHiddenOwnership.get(child)
  if (child.pid === undefined) {
    ownership?.stop()
    launchedProcessOwnership.delete(child)
    pendingHiddenOwnership.delete(child)
    return
  }
  if (ownership?.rootAlive() === true || !exited(child)) {
    ownership?.captureNow()
    signalLaunchedHost(child, 'SIGTERM', ownership)
    if (!await waitForHostStop(child, 5_000, ownership)) {
      signalLaunchedHost(child, 'SIGKILL', ownership)
    }
  }
  if (!exited(child) && !await waitForExit(child, 2_000, () => ownership?.captureNow())) {
    throw new Error(`failed to stop launched host process${child.pid === undefined ? '' : ` ${child.pid}`}`)
  }
  const ownedProcesses = ownership?.stop() ?? []
  if (
    profile?.cleanupOwned === true || ownership?.usesDarwinSnapshot() === true
    || (ownership !== undefined && ownership.pid !== child.pid)
  ) {
    await terminateOwnedProcesses(ownedProcesses, child.pid)
  }
  launchedProcessOwnership.delete(child)
  pendingHiddenOwnership.delete(child)
}

/** Stop the verified Host group, or its exact PID when Launch Services chose another group. */
function signalLaunchedHost(child: ChildProcess, signal: NodeJS.Signals, ownership?: ProcessOwnershipTracker): void {
  const ownedRootPid = ownership?.rootAlive() === true ? ownership.pid : undefined
  const pid = ownedRootPid ?? child.pid
  if (pid === undefined) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch (error) {
      // Launch Services can place the owned Host outside its own process group.
      // The fallback below still requires the tracked PID and start identity.
      if (!(error instanceof Error) || !('code' in error) || (error.code !== 'ESRCH' && error.code !== 'EPERM')) {
        throw error
      }
    }
  }
  if (ownedRootPid !== undefined && ownership?.rootAlive() === true) {
    try {
      process.kill(ownedRootPid, signal)
      return
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
    }
  }
  child.kill(signal)
}

/** Stop only identities observed as descendants of the exact launched process. */
async function terminateOwnedProcesses(owned: readonly ProcessIdentity[], rootPid: number): Promise<void> {
  const remaining = (): readonly ProcessIdentity[] => {
    const { source, processes } = processTable()
    const live = new Map(processes.map(item => [item.pid, item.startedAt]))
    return owned.filter(item => {
      if (item.pid === rootPid) return false
      const current = live.get(item.pid)
      if (current === undefined && unobservedProcessStatus(source, item.pid) === 'unknown') {
        throw new Error(`Could not verify whether launched Host child process ${item.pid} stopped`)
      }
      return current === item.startedAt
    })
  }
  const stop = (signal: NodeJS.Signals): void => {
    for (const { pid } of remaining()) {
      try {
        process.kill(pid, signal)
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
      }
    }
  }
  if (remaining().length === 0) return
  stop('SIGTERM')
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (remaining().length === 0) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (remaining().length === 0) return
  stop('SIGKILL')
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (remaining().length === 0) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const survivors = remaining()
  if (survivors.length > 0) {
    throw new Error(`failed to stop launched Host child processes: ${survivors.map(item => item.pid).join(', ')}`)
  }
}
