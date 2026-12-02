import { createHash, randomBytes } from 'node:crypto'
import { isManagerBrowserOrigin } from '../independent-manager/manager-browser-origin.js'
import { chmod, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { acquireKernelOperationLock, KernelOperationBusyError } from '../launcher/kernel-operation-lock.js'
import path from 'node:path'
import { processIdentityAfterPsDenied } from '../launcher/process-identity.js'
import { compareProcessStartTimes, processIdentityEnvironment } from '../launcher/process-start-identity.js'

export type SupervisorPhase = 'starting' | 'ready' | 'stopping' | 'failed'

/** Durable, deliberately non-secret projection of one transient Host owner. */
export interface SupervisorState {
  readonly schemaVersion: 1
  readonly mode?: 'service'
  /** Native adapter supervised separately while its profile service owns shared state. */
  readonly clientOfService?: true
  readonly clientConnection?: 'connected' | 'disconnected'
  readonly modelApiUrl?: string
  /** Availability of the service-owned Web gateway. */
  readonly webStatus?: 'ready' | 'unavailable' | 'disabled'
  /** Service-owner cleanup receipt for this supervisor generation. */
  readonly serviceCleanup?: 'pending' | 'completed' | 'failed'
  readonly appId: string
  readonly profileId: string
  readonly phase: SupervisorPhase
  readonly pid: number
  readonly processStartedAt: string
  readonly instanceToken: string
  readonly createdAt: string
  readonly version: string
  readonly effectiveConfig: string
  /** Manager owner identity, independent of an optional deployment choice. */
  readonly managerOwnerFingerprint?: string
  /** Browser-facing Manager origin, separate from its local owner listener. */
  readonly managerPublicOrigin?: string
  /** The local gateway accepts a browser directly without a separate entry. */
  readonly managerDirectOpen?: true
  /** The Manager gateway shares the service owner's process and lifetime. */
  readonly managerOwnedByService?: boolean
  /** Separate detached group launched by the supervisor, when Host startup reached spawn. */
  readonly hostPid?: number
  readonly hostProcessStartedAt?: string
  readonly cdpEndpoint?: string
  /** Presentation proof only: workspace-ready does not assert account authentication. */
  readonly startupSurface?: 'workspace-ready' | 'authenticated-ready' | 'auth-required'
  /** Live heartbeat only while the owning window presents Retry/Close. */
  readonly startupRecovery?: { readonly waitingForUser: boolean; readonly attempt: number; readonly updatedAt: number }
  /** Sanitized launch diagnosis; detailed output remains in host.log. */
  readonly failure?: string
  readonly failedAt?: string
}

export interface SupervisorPaths {
  readonly directory: string
  readonly state: string
  readonly lock: string
  readonly mutex: string
  readonly socket: string
  readonly log: string
  readonly bootstrapToken: string
}

function supervisorPathsIn(directory: string): SupervisorPaths {
  return {
    directory,
    state: path.join(directory, 'state.json'),
    lock: path.join(directory, 'start.lock'),
    mutex: path.join(directory, 'startup.mutex'),
    socket: path.join(directory, 'control.sock'),
    log: path.join(directory, 'host.log'),
    bootstrapToken: path.join(directory, 'bootstrap.token'),
  }
}

export function supervisorPaths(homeDir: string, appId: string, profileId: string): SupervisorPaths {
  return supervisorPathsIn(path.join(homeDir, 'run', appId, profileId))
}

/** A native client and its service owner must never publish into each other's state files. */
export function clientSupervisorPaths(homeDir: string, appId: string, profileId: string): SupervisorPaths {
  const scope = createHash('sha256').update(`${appId}\0${profileId}`).digest('hex').slice(0, 20)
  return supervisorPathsIn(path.join(homeDir, 'run', 'clients', scope))
}

export function effectiveConfigFingerprint(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

export async function ensureSupervisorDirectory(paths: SupervisorPaths): Promise<void> {
  await mkdir(paths.directory, { recursive: true, mode: 0o700 })
  await chmodPrivate(paths.directory)
}

async function chmodPrivate(target: string): Promise<void> {
  // The umask is not a security boundary. Deliberately tighten every authority
  // file after creation, including when an older release created the directory.
  await chmod(target, 0o700)
}

async function writeState(paths: SupervisorPaths, state: SupervisorState): Promise<void> {
  await ensureSupervisorDirectory(paths)
  const temporary = path.join(paths.directory, `.state-${randomBytes(12).toString('hex')}.tmp`)
  await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, paths.state)
}

/** Short cross-process transactions, distinct from the long-lived startup lock. */
async function stateTransaction<T>(paths: SupervisorPaths, action: () => Promise<T>): Promise<T> {
  await ensureSupervisorDirectory(paths)
  const deadline = Date.now() + 5_000
  let release: (() => Promise<void>) | undefined
  while (release === undefined) {
    try {
      release = await acquireKernelOperationLock(path.join(paths.directory, 'state.mutex'))
    } catch (error) {
      if (!(error instanceof KernelOperationBusyError) || Date.now() >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  try {
    return await action()
  } finally {
    await release()
  }
}

export async function writeSupervisorState(paths: SupervisorPaths, state: SupervisorState): Promise<void> {
  await stateTransaction(paths, () => writeState(paths, state))
}

/** Re-read inside the transaction; never spread a snapshot captured before an await. */
export async function updateSupervisorState(
  paths: SupervisorPaths,
  owner: Pick<SupervisorState, 'instanceToken' | 'pid' | 'processStartedAt'>,
  update: (current: SupervisorState) => SupervisorState | undefined,
): Promise<boolean> {
  return await stateTransaction(paths, async () => {
    const current = await readSupervisorState(paths)
    if (
      !current || current.instanceToken !== owner.instanceToken || current.pid !== owner.pid
      || current.processStartedAt !== owner.processStartedAt
    ) return false
    const next = update(current)
    if (next === undefined) return false
    if (
      next.instanceToken !== current.instanceToken || next.pid !== current.pid
      || next.processStartedAt !== current.processStartedAt
    ) throw new Error('Supervisor update changed owner')
    await writeState(paths, next)
    return true
  })
}

function validState(value: unknown): value is SupervisorState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return item.schemaVersion === 1
    && (item.mode === undefined || item.mode === 'service')
    && (item.clientOfService === undefined || item.clientOfService === true && item.mode === undefined)
    && (item.clientConnection === undefined || item.clientOfService === true
        && (item.clientConnection === 'connected' || item.clientConnection === 'disconnected'))
    && (item.modelApiUrl === undefined || typeof item.modelApiUrl === 'string')
    && (item.webStatus === undefined || item.mode === 'service'
        && (item.webStatus === 'ready' || item.webStatus === 'unavailable' || item.webStatus === 'disabled'))
    && (item.serviceCleanup === undefined || item.mode === 'service'
        && (item.serviceCleanup === 'pending' || item.serviceCleanup === 'completed'
          || item.serviceCleanup === 'failed'))
    && typeof item.appId === 'string'
    && typeof item.profileId === 'string'
    && (item.phase === 'starting' || item.phase === 'ready' || item.phase === 'stopping' || item.phase === 'failed')
    && Number.isSafeInteger(item.pid) && (item.pid as number) > 0
    && typeof item.processStartedAt === 'string'
    && typeof item.instanceToken === 'string' && /^[a-f0-9]{32,}$/u.test(item.instanceToken)
    && typeof item.createdAt === 'string'
    && typeof item.version === 'string'
    && typeof item.effectiveConfig === 'string'
    && (item.managerOwnerFingerprint === undefined
      || typeof item.managerOwnerFingerprint === 'string' && /^[a-f0-9]{64}$/u.test(item.managerOwnerFingerprint))
    && (item.managerPublicOrigin === undefined
      || typeof item.managerPublicOrigin === 'string' && isManagerBrowserOrigin(item.managerPublicOrigin))
    && (item.managerDirectOpen === undefined || item.managerDirectOpen === true
        && typeof item.managerPublicOrigin === 'string'
        && /^http:\/\/127\.0\.0\.1:\d+$/u.test(item.managerPublicOrigin))
    && (item.managerOwnedByService === undefined || item.managerOwnedByService === true)
    && (item.hostPid === undefined || (Number.isSafeInteger(item.hostPid) && (item.hostPid as number) > 0))
    && (item.hostProcessStartedAt === undefined || typeof item.hostProcessStartedAt === 'string')
    && (item.cdpEndpoint === undefined || typeof item.cdpEndpoint === 'string')
    && (item.startupSurface === undefined || item.startupSurface === 'authenticated-ready'
      || item.startupSurface === 'auth-required' || item.startupSurface === 'workspace-ready')
    && (item.startupRecovery === undefined || validStartupRecovery(item.startupRecovery))
    && (item.failure === undefined || typeof item.failure === 'string')
    && (item.failedAt === undefined || typeof item.failedAt === 'string')
}

export type SupervisorStateReadResult =
  | { readonly status: 'valid'; readonly state: SupervisorState }
  | { readonly status: 'missing' }
  | { readonly status: 'invalid' }
  | { readonly status: 'unreadable'; readonly error: unknown }

function validStartupRecovery(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const state = value as Record<string, unknown>
  return typeof state.waitingForUser === 'boolean' && Number.isSafeInteger(state.attempt)
    && Number(state.attempt) >= 0 && typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt)
}

export async function readSupervisorStateResult(paths: SupervisorPaths): Promise<SupervisorStateReadResult> {
  try {
    const document = JSON.parse(await readFile(paths.state, 'utf8')) as unknown
    return validState(document) ? { status: 'valid', state: document } : { status: 'invalid' }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' }
    if (error instanceof SyntaxError) return { status: 'invalid' }
    return { status: 'unreadable', error }
  }
}

export async function readSupervisorState(paths: SupervisorPaths): Promise<SupervisorState | undefined> {
  const result = await readSupervisorStateResult(paths)
  return result.status === 'valid' ? result.state : undefined
}

async function removeSupervisorFiles(paths: SupervisorPaths): Promise<void> {
  await Promise.all([
    rm(paths.state, { force: true }),
    rm(paths.socket, { force: true }),
    rm(paths.bootstrapToken, { force: true }),
  ])
}

export async function removeSupervisorState(paths: SupervisorPaths): Promise<void> {
  await stateTransaction(paths, async () => await removeSupervisorFiles(paths))
}

/** Do not erase a replacement owner or a cleanup result changed after inspection. */
export async function removeSupervisorStateIfCurrent(
  paths: SupervisorPaths,
  inspected: SupervisorState,
): Promise<boolean> {
  return await stateTransaction(paths, async () => {
    const current = await readSupervisorState(paths)
    if (
      !current || current.instanceToken !== inspected.instanceToken || current.pid !== inspected.pid
      || current.processStartedAt !== inspected.processStartedAt
      || current.effectiveConfig !== inspected.effectiveConfig
      || current.appId !== inspected.appId || current.profileId !== inspected.profileId
      || current.mode !== inspected.mode
      || current.phase !== inspected.phase || current.serviceCleanup !== inspected.serviceCleanup
    ) return false
    await removeSupervisorFiles(paths)
    return true
  })
}

export type ProcessIdentityStatus = 'alive' | 'dead' | 'unknown'

export class SupervisorOperationBusyError extends Error {
  readonly code = 'SUPERVISOR_OPERATION_BUSY'

  constructor() {
    super('another CordisX startup operation is already in progress')
  }
}

export class LegacySupervisorLockError extends Error {
  readonly code = 'LEGACY_SUPERVISOR_LOCK'

  constructor() {
    super(
      'legacy CordisX start lock is present; retry with --recover-startup only after all older CordisX starts have exited',
    )
  }
}

async function ensureLegacyFence(paths: SupervisorPaths, recoverLegacy: boolean): Promise<void> {
  try {
    const metadata = await lstat(paths.lock)
    if (metadata.isDirectory()) {
      await chmod(paths.lock, 0o700)
      return
    }
    if (!metadata.isFile() || !recoverLegacy) throw new LegacySupervisorLockError()
    await rm(paths.lock)
    await mkdir(paths.lock, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    try {
      await mkdir(paths.lock, { mode: 0o700 })
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError
      const metadata = await lstat(paths.lock)
      if (!metadata.isDirectory()) throw new LegacySupervisorLockError()
    }
  }
  await chmod(paths.lock, 0o700)
}

export async function acquireSupervisorStartLock(
  paths: SupervisorPaths,
  options: { readonly recoverLegacy?: boolean } = {},
): Promise<() => Promise<void>> {
  await ensureSupervisorDirectory(paths)
  let release: () => Promise<void>
  try {
    release = await acquireKernelOperationLock(paths.mutex)
  } catch (error) {
    if (error instanceof KernelOperationBusyError) throw new SupervisorOperationBusyError()
    throw error
  }
  try {
    await ensureLegacyFence(paths, options.recoverLegacy === true)
  } catch (error) {
    await release().catch(() => undefined)
    throw error
  }
  return release
}

/**
 * PID reuse is rejected by pairing the PID with the operating-system start
 * timestamp captured by the owning supervisor. Darwin/Linux expose this via
 * `ps`; unsupported platforms intentionally report an unknown identity.
 */
export async function processStartIdentity(pid: number): Promise<string | undefined> {
  try {
    const { execFile } = await import('node:child_process')
    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        'ps',
        ['-o', 'lstart=', '-p', String(pid)],
        { env: processIdentityEnvironment() },
        (error, stdout) => error === null ? resolve(stdout.trim()) : reject(error),
      )
    })
    return output === '' ? undefined : output
  } catch (error) {
    try {
      return processIdentityAfterPsDenied(error, pid)?.startedAt
    } catch {
      return undefined
    }
  }
}

export async function hasMatchingProcess(state: SupervisorState): Promise<boolean> {
  return (await processIdentityStatus(state.pid, state.processStartedAt)) === 'alive'
}

export async function hasMatchingProcessIdentity(pid: number, startedAt: string): Promise<boolean> {
  return (await processIdentityStatus(pid, startedAt)) === 'alive'
}

export async function processIdentityStatus(pid: number, startedAt: string): Promise<ProcessIdentityStatus> {
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return 'dead'
    // Sandboxed callers may read the process start time while signal probes
    // are denied. Continue to the independent identity check, never treat
    // permission denial itself as proof that the recorded owner is alive.
    if (code !== 'EPERM' && code !== 'EACCES') return 'unknown'
  }
  const current = await processStartIdentity(pid)
  if (current === undefined) {
    // The process may have exited between the first probe and the ps read.
    // Only an explicit ESRCH proves absence; all other outcomes remain unknown.
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'dead'
    }
    return 'unknown'
  }
  return compareProcessStartTimes(current, startedAt)
}

export async function stateFileIsPrivate(paths: SupervisorPaths): Promise<boolean> {
  try {
    return ((await stat(paths.state)).mode & 0o077) === 0
  } catch {
    return false
  }
}
