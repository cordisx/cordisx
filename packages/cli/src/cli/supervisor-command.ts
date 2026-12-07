import { waitForStartupCaller } from './startup-caller-wait.js'
import { diagnostic, diagnosticError, diagnosticId, diagnosticRef, withDiagnostics } from '../diagnostics/context.js'
import { LocalJournal, readJournal } from '../diagnostics/journal.js'
import { outputThreadSendLogs } from './thread-send-logs.js'
import { type ExpectedService, selectServiceClient } from './client-supervisor-selection.js'
import { ensureClientServiceScope, prepareClientOnlyRestart, restartClientService } from './client-service-owner.js'
import { waitForClientReconnection } from './client-service-reconnection.js'
import { sameClientSelection, selectionFor, supervisorLaunchEnvironment } from './supervisor-selection.js'
import { randomBytes } from 'node:crypto'
import { open, readFile, realpath, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import type { CordisXCliInvocation } from './parse.js'
import type { CordisXCliRuntime } from './run-support.js'
import {
  acquireSupervisorStartLock,
  clientSupervisorPaths,
  LegacySupervisorLockError,
  processIdentityStatus,
  processStartIdentity,
  readSupervisorState,
  readSupervisorStateResult,
  removeSupervisorState,
  removeSupervisorStateIfCurrent,
  SupervisorOperationBusyError,
  supervisorPaths,
  updateSupervisorState,
  writeSupervisorState,
} from './supervisor-state.js'
import { requestManagerEntry, requestSupervisorStop } from './supervisor-control.js'
import { managerRendererGatewayPaths } from './manager-renderer-gateway.js'
import { validateManagerEntry } from './manager-entry.js'
import { assertServiceCleanupReceipt } from './service-cleanup-receipt.js'
import { supervisorEntryArgs } from './supervisor-entry.js'
import { resolveOwningPackageVersion } from '../launcher/package-version.js'
import { preflightShortcut } from '../shortcuts/create.js'
import { shortcutKey } from '../shortcuts/model.js'
import type { ShortcutOutputOptions } from '../shortcuts/model.js'
import { registryFor } from '../shortcuts/store.js'
import { scheduleShortcutPresentation } from './shortcut-presentation-worker.js'

const VERSION = await resolveOwningPackageVersion(import.meta.url, 'cordisx')
const RETRY_DELAY = 50
/** Product launch budget; deliberately independent from shutdown escalation. */
export const RENDERER_READINESS_TIMEOUT_MS = 180_000
const SUPERVISOR_STOP_TIMEOUT_MS = 30_000

type ManagedAction = 'start' | 'status' | 'logs' | 'stop' | 'restart'

function isManaged(invocation: CordisXCliInvocation): invocation is Extract<CordisXCliInvocation, {
  readonly action: ManagedAction
}> {
  return ['start', 'status', 'logs', 'stop', 'restart'].includes(invocation.action)
}

export function isSupervisorCommand(invocation: CordisXCliInvocation): boolean {
  return isManaged(invocation)
}

function output(runtime: CordisXCliRuntime, value: unknown, json: boolean): void {
  const stdout = runtime.stdout ?? console.log
  stdout(json ? JSON.stringify(value) : typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

function readinessTimeout(runtime: CordisXCliRuntime): number {
  return runtime.internalSupervisorReadinessTimeoutMs ?? RENDERER_READINESS_TIMEOUT_MS
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function markSupervisorFailed(
  paths: ReturnType<typeof supervisorPaths>,
  state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>,
  failure: string,
  knownDead = false,
): Promise<void> {
  await updateSupervisorState(paths, state, current => {
    if (current.phase !== 'starting' && !(knownDead && current.phase === 'ready')) return undefined
    const { cdpEndpoint: _cdpEndpoint, ...withoutEndpoint } = current
    return { ...withoutEndpoint, phase: 'failed', failure, failedAt: new Date().toISOString() }
  })
}

async function stopSupervisorProcessGroup(
  state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>,
): Promise<void> {
  const initial = await processIdentityStatus(state.pid, state.processStartedAt)
  if (initial === 'dead') return
  if (initial === 'unknown') throw new Error('unable to verify the CordisX supervisor process identity')
  try {
    process.kill(-state.pid, 'SIGTERM')
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
  }
  const deadline = Date.now() + SUPERVISOR_STOP_TIMEOUT_MS
  for (;;) {
    const status = await processIdentityStatus(state.pid, state.processStartedAt)
    if (status === 'dead') break
    if (Date.now() > deadline) {
      if (status === 'unknown') throw new Error('unable to verify the CordisX supervisor process identity')
      process.kill(-state.pid, 'SIGKILL')
      break
    }
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY))
  }
  const final = await processIdentityStatus(state.pid, state.processStartedAt)
  if (final === 'unknown') throw new Error('unable to verify the CordisX supervisor process identity')
  if (final === 'alive') throw new Error('timed out stopping the CordisX-owned process group')
}

async function hostStatus(
  state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>,
): Promise<'alive' | 'dead' | 'unknown'> {
  if (state.hostPid === undefined || state.hostProcessStartedAt === undefined) return 'dead'
  return await processIdentityStatus(state.hostPid, state.hostProcessStartedAt)
}

async function waitForOwnedShutdown(
  state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>,
): Promise<boolean> {
  const deadline = Date.now() + SUPERVISOR_STOP_TIMEOUT_MS
  for (;;) {
    const supervisor = await processIdentityStatus(state.pid, state.processStartedAt)
    const host = await hostStatus(state)
    if (supervisor === 'dead' && host === 'dead') return true
    if (Date.now() > deadline) {
      if (supervisor === 'unknown' || host === 'unknown') {
        throw new Error('unable to verify a CordisX-owned process identity during shutdown')
      }
      return false
    }
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY))
  }
}

async function terminateOwnedGroups(
  state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>,
): Promise<void> {
  const currentHost = await hostStatus(state)
  if (currentHost === 'unknown') throw new Error('unable to verify the CordisX Host process identity')
  if (currentHost === 'alive' && state.hostPid !== undefined) {
    try {
      process.kill(-state.hostPid, 'SIGTERM')
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
    }
  }
  await stopSupervisorProcessGroup(state)
  if (!await waitForOwnedShutdown(state)) throw new Error('timed out stopping the CordisX-owned process groups')
}

export type StartupPhase = 'host-launched' | 'ready' | 'waiting-for-user' | 'retrying'

export async function waitForState(
  paths: ReturnType<typeof supervisorPaths>,
  timeoutMs: number,
  onHostLaunchedOrInstanceToken?:
    | string
    | ((
      state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>,
      phase: StartupPhase,
    ) => void | Promise<void>),
  expectedInstanceToken?: string,
  clock: { readonly now: () => number; readonly wait: () => Promise<void> } = {
    now: () => performance.now(),
    wait: async () => {
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY))
    },
  },
): Promise<Awaited<ReturnType<typeof readSupervisorState>>> {
  const onHostLaunched = typeof onHostLaunchedOrInstanceToken === 'function'
    ? onHostLaunchedOrInstanceToken
    : undefined
  const instanceToken = typeof onHostLaunchedOrInstanceToken === 'string'
    ? onHostLaunchedOrInstanceToken
    : expectedInstanceToken
  const started = clock.now()
  let deadline = clock.now() + timeoutMs
  diagnostic({ event: 'startup-wait-start', timeoutMs, deadline: Date.now() + Math.max(0, deadline - clock.now()) })
  let hostPublished = false
  let generationPublished = false
  let lastRecovery = 0
  let userWaitStarted: number | undefined
  while (true) {
    const state = await readMutableSupervisorState(paths)
    if (state && !generationPublished) {
      diagnostic({ event: 'supervisor-generation', supervisorGeneration: diagnosticRef(state.instanceToken) })
      generationPublished = true
    }
    if (instanceToken !== undefined) {
      if (state === undefined) throw new Error('CordisX background supervisor state was stopped or removed')
      if (state.instanceToken !== instanceToken) {
        throw new Error('CordisX background supervisor generation was replaced')
      }
    }
    if (state?.phase === 'stopping') throw new Error('CordisX background supervisor is stopping')
    if (!hostPublished && state?.hostPid !== undefined && state.hostProcessStartedAt !== undefined) {
      hostPublished = true
      diagnostic({
        event: 'startup-host-launched',
        hostPid: state.hostPid,
        elapsedMs: Math.round(clock.now() - started),
      })
      await onHostLaunched?.(state, 'host-launched')
    }
    if (state?.phase === 'ready' && userWaitStarted !== undefined) {
      deadline += clock.now() - userWaitStarted
      diagnostic({ event: 'startup-user-wait-end', elapsedMs: Math.round(clock.now() - userWaitStarted) })
      userWaitStarted = undefined
    }
    if (state?.phase === 'ready' && clock.now() >= deadline) {
      diagnostic({ event: 'startup-deadline', timeoutMs, deadline, elapsedMs: Math.round(clock.now() - started) })
      throw new Error('timed out waiting for CordisX renderer readiness')
    }
    if (state?.phase === 'ready') {
      diagnostic({
        event: 'startup-ready',
        elapsedMs: Math.round(clock.now() - started),
        deadline: Date.now() + Math.max(0, deadline - clock.now()),
      })
      return state
    }
    if (state?.phase === 'failed') {
      throw new Error(state.failure ?? 'CordisX background supervisor failed before readiness')
    }
    let waitingForUser = false
    let retried = false
    if (state !== undefined) {
      const identity = await processIdentityStatus(state.pid, state.processStartedAt)
      if (identity === 'unknown') throw new Error('unable to verify the CordisX supervisor process identity')
      if (identity === 'dead') {
        // The child may publish its failure and exit while the identity probe
        // is running. Read that final same-generation diagnosis before falling
        // back to a generic exit message.
        const latest = await readMutableSupervisorState(paths)
        if (latest?.instanceToken === state.instanceToken && latest.phase === 'failed') {
          throw new Error(latest.failure ?? 'CordisX background supervisor failed before readiness')
        }
        throw new Error('CordisX background supervisor exited before renderer readiness')
      }
      const recovery = state.startupRecovery
      if (recovery && Date.now() - recovery.updatedAt < 5000 && recovery.updatedAt > 0) {
        if (
          !state.hostPid || !state.hostProcessStartedAt
          || await processIdentityStatus(state.hostPid, state.hostProcessStartedAt) !== 'alive'
        ) {
          throw new Error('Owning startup recovery window process exited')
        }
        waitingForUser = recovery.waitingForUser
        if (waitingForUser && userWaitStarted === undefined) {
          userWaitStarted = clock.now()
          diagnostic({ event: 'startup-user-wait-start' })
        }
        if (recovery.updatedAt !== lastRecovery && !waitingForUser) {
          userWaitStarted = undefined
          retried = true
          deadline = clock.now() + timeoutMs
          diagnostic({
            event: 'startup-user-retry',
            timeoutMs,
            deadline: Date.now() + Math.max(0, deadline - clock.now()),
          })
        }
        if (recovery.updatedAt !== lastRecovery) {
          await onHostLaunched?.(state, recovery.waitingForUser ? 'waiting-for-user' : 'retrying')
          lastRecovery = recovery.updatedAt
        }
      }
    }
    if (!waitingForUser && userWaitStarted !== undefined) {
      deadline += clock.now() - userWaitStarted
      diagnostic({ event: 'startup-user-wait-end', elapsedMs: Math.round(clock.now() - userWaitStarted) })
      userWaitStarted = undefined
    }
    if (!waitingForUser && clock.now() >= deadline) {
      diagnostic({ event: 'startup-deadline', timeoutMs, deadline, elapsedMs: Math.round(clock.now() - started) })
      throw new Error('timed out waiting for CordisX renderer readiness')
    }
    if (!retried) await clock.wait()
  }
}

async function acquireSupervisorOperation(
  paths: ReturnType<typeof supervisorPaths>,
  timeoutMs: number,
  recoverLegacy: boolean,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await acquireSupervisorStartLock(paths, { recoverLegacy })
    } catch (error) {
      if (!(error instanceof SupervisorOperationBusyError)) throw error
      if (Date.now() >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY))
    }
  }
}

async function readMutableSupervisorState(
  paths: ReturnType<typeof supervisorPaths>,
): Promise<Awaited<ReturnType<typeof readSupervisorState>>> {
  const result = await readSupervisorStateResult(paths)
  if (result.status === 'valid') return result.state
  if (result.status === 'missing') return undefined
  if (result.status === 'invalid') throw new Error('CordisX supervisor state is invalid; refusing automatic recovery')
  throw new Error(
    `CordisX supervisor state is unreadable; refusing automatic recovery: ${failureMessage(result.error)}`,
  )
}

function childArgs(invocation: Extract<CordisXCliInvocation, { readonly action: ManagedAction }>): string[] {
  if (invocation.mode === 'service') return ['service-owner']
  const args = ['run']
  if (invocation.app !== undefined) args.push(invocation.app)
  if (invocation.profile !== undefined) args.push(invocation.profile)
  if (invocation.dataMode !== undefined) args.push('--data', invocation.dataMode)
  if (invocation.options.system) args.push('--system')
  if (invocation.options.profileDir !== undefined) args.push('--profile-dir', invocation.options.profileDir)
  if (invocation.options.executable !== undefined) args.push('--executable', invocation.options.executable)
  if (invocation.options.debugPort !== undefined) args.push('--debug-port', String(invocation.options.debugPort))
  if (invocation.options.onlineDevtools) args.push('--online-devtools')
  if (invocation.options.provider) args.push('--provider', invocation.options.provider)
  if (invocation.options.service) {
    args.push('--service', invocation.options.service, '--model', invocation.options.model!)
  }
  if (invocation.hostArgs.length > 0) args.push('--', ...invocation.hostArgs)
  return args
}

function display(state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>) {
  return {
    app: state.appId,
    profile: state.profileId,
    status: state.phase === 'failed'
      ? 'failed'
      : state.clientConnection === 'disconnected'
      ? 'disconnected'
      : state.phase,
    pid: state.phase === 'failed' ? null : state.pid,
    uptime: Math.max(0, Date.now() - Date.parse(state.createdAt)),
    version: state.version,
    cdpEndpoint: state.cdpEndpoint ?? null,
    ...(state.clientOfService
      ? { connection: state.phase === 'failed' ? 'disconnected' : state.clientConnection ?? 'connecting' }
      : {}),
    ...(state.mode === 'service'
      ? {
        mode: state.mode,
        modelApiUrl: state.modelApiUrl ?? null,
        desktop: 'unavailable',
        ...(state.webStatus === undefined ? {} : { webStatus: state.webStatus }),
        ...(state.managerPublicOrigin === undefined ? {} : { webOrigin: state.managerPublicOrigin }),
      }
      : {}),
    ...(state.startupSurface === undefined ? {} : { startupSurface: state.startupSurface }),
    ...(state.failure === undefined ? {} : { failure: state.failure }),
  }
}

async function followLog(
  paths: ReturnType<typeof supervisorPaths>,
  runtime: CordisXCliRuntime,
  directory: string,
  includeLegacy = true,
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  let offset = 0
  const seen = new Map<string, number>()
  let from = Date.now() - 72 * 60 * 60 * 1000
  while (!runtime.internalSignal?.aborted) {
    const journal = await readJournal(directory, { from, until: Date.now(), maxBytes: 512 * 1024 })
    if (journal.text) {
      for (const line of journal.text.trimEnd().split('\n')) {
        if (seen.has(line)) continue
        const at = (JSON.parse(line) as { at?: number }).at ?? from
        seen.set(line, at)
        stdout(line)
      }
      const latest = Math.max(from, ...seen.values())
      from = Math.max(from, latest - 1000)
      for (const [line, at] of seen) if (at < from) seen.delete(line)
      if (journal.truncated) stdout('[cordisx] diagnostic-evidence-gap: log view reached its export bound')
    } else if (includeLegacy) {
      try {
        const contents = await readFile(paths.log, 'utf8')
        if (contents.length < offset) offset = 0
        if (contents.length > offset) {
          const appended = contents.slice(offset)
          offset = contents.length
          for (const line of appended.split(/\r?\n/u)) if (line !== '') stdout(line)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    await new Promise(resolve => setTimeout(resolve, journal.text ? 1000 : 100))
  }
}

export interface ReadyLaunchResult {
  readonly state: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>
  readonly target: Awaited<ReturnType<typeof selectionFor>>
}

function presentationOutput(
  invocation: Extract<CordisXCliInvocation, { readonly action: ManagedAction }>,
  runtime: CordisXCliRuntime,
  home: string,
): ShortcutOutputOptions | undefined {
  if (runtime.internalShortcutOutput) return runtime.internalShortcutOutput
  if (invocation.createShortcut || runtime.internalShortcutDockRecordPath) return undefined
  // Ordinary CLI launches need a live Dock identity too. Keep the supporting
  // icon bundle private instead of creating an unsolicited Finder shortcut.
  return {
    directory: path.join(home, 'presentation', 'profiles'),
    registry: path.join(home, 'presentation', 'records'),
  }
}

async function finishReady(
  invocation: Extract<CordisXCliInvocation, { readonly action: ManagedAction }>,
  runtime: CordisXCliRuntime,
  ready: ReadyLaunchResult,
): Promise<ReadyLaunchResult> {
  if (invocation.mode === 'service') {
    const paths = managerRendererGatewayPaths(path.dirname(ready.target.configPath), ready.target.selection.profileId)
    const gateway = await readSupervisorState(paths)
    let webEntry: string | undefined
    let entryExpires = false
    if (
      gateway?.managerOwnedByService && gateway.phase === 'ready' && gateway.pid === ready.state.pid
      && gateway.processStartedAt === ready.state.processStartedAt
      && gateway.managerPublicOrigin === ready.state.managerPublicOrigin
    ) {
      if (gateway.managerDirectOpen && gateway.managerPublicOrigin) {
        webEntry = `${gateway.managerPublicOrigin}/`
      } else {
        const entry = await requestManagerEntry(paths.socket, gateway.instanceToken)
        if (entry && await validateManagerEntry(entry, path.join(paths.directory, 'entries'))) {
          webEntry = pathToFileURL(entry).href
          entryExpires = true
        }
      }
    }
    output(runtime, {
      ...display(ready.state),
      ...(webEntry === undefined ? {} : { webEntry, ...(entryExpires ? { webEntryExpiresInSeconds: 60 } : {}) }),
    }, invocation.options.json)
    return ready
  }
  if (
    invocation.createShortcut || runtime.internalShortcutDockRecordPath
    || (process.platform === 'darwin' && ready.target.appId === 'codex')
  ) {
    const paths = (ready.state.clientOfService ? clientSupervisorPaths : supervisorPaths)(
      path.dirname(ready.target.configPath),
      ready.target.appId,
      ready.target.selection.profileId,
    )
    const launchIdentity = ready.state.hostPid && ready.state.hostProcessStartedAt
      ? {
        supervisorPid: ready.state.pid,
        supervisorStartedAt: ready.state.processStartedAt,
        hostPid: ready.state.hostPid,
        hostStartedAt: ready.state.hostProcessStartedAt,
      }
      : undefined
    try {
      if (!launchIdentity) throw new Error('ready Host identity is unavailable')
      const home = await realpath(path.dirname(ready.target.configPath))
      const presentation = presentationOutput(invocation, runtime, home)
      const id = shortcutKey(
        home,
        ready.target.appId,
        ready.target.selection.profileId,
        ready.target.selection.dataMode,
      )
      const recordPath = runtime.internalShortcutDockRecordPath
        ?? path.join(presentation?.registry ?? registryFor(os.homedir()), `${id}.json`)
      await (runtime.internalScheduleShortcutPresentation ?? scheduleShortcutPresentation)({
        schemaVersion: 1,
        invocation,
        appId: ready.target.appId,
        profileId: ready.target.selection.profileId,
        dataMode: ready.target.selection.dataMode,
        home,
        cwd: ready.target.cwd,
        ...(ready.target.environment.CODEX_HOME ? { codexHome: ready.target.environment.CODEX_HOME } : {}),
        ...(presentation ? { output: presentation } : {}),
        launchIdentity,
        paths,
        instanceToken: ready.state.instanceToken,
        recordPath,
        updateShortcut: invocation.createShortcut === true || !runtime.internalShortcutDockRecordPath,
        reuseExistingAvatar: invocation.createShortcut === true && runtime.internalReuseShortcut === true,
      })
    } catch (error) {
      const stderr = runtime.stderr ?? process.stderr
      stderr.write(
        `[cordisx] Host is ready; shortcut presentation will retry on the next launch: ${failureMessage(error)}\n`,
      )
    }
  }
  await waitForStartupCaller({
    ...(runtime.internalSignal === undefined ? {} : { signal: runtime.internalSignal }),
    configPath: ready.target.configPath,
    appId: ready.target.appId,
    profileId: ready.target.selection.profileId,
    state: ready.state,
    ...(invocation.options.service || invocation.options.provider
      ? { providerId: invocation.options.service ?? invocation.options.provider! }
      : {}),
    ...(invocation.options.model === undefined ? {} : { model: invocation.options.model }),
  })
  output(runtime, display(ready.state), invocation.options.json)
  return ready
}

export async function runSupervisorCommand(
  invocation: CordisXCliInvocation,
  runtime: CordisXCliRuntime,
  onState?: (ready: ReadyLaunchResult, phase: StartupPhase) => void | Promise<void>,
): Promise<ReadyLaunchResult | undefined> {
  if (!isManaged(invocation)) throw new Error('not a supervisor command')
  if (invocation.createShortcut) await preflightShortcut(invocation, runtime.cwd ?? process.cwd())
  const target = await selectionFor(invocation, runtime)
  if (['status', 'logs'].includes(invocation.action)) {
    return await runSelectedSupervisorCommand(invocation, runtime, target, onState)
  }
  const launchId = diagnosticId()
  const journal = new LocalJournal({
    directory: target.journalDirectory,
    version: VERSION,
    launchId,
  })
  try {
    return await withDiagnostics(
      journal,
      () => runSelectedSupervisorCommand(invocation, runtime, target, onState, launchId),
    )
  } finally {
    await journal.close()
  }
}

async function runSelectedSupervisorCommand(
  invocation: Extract<CordisXCliInvocation, { readonly action: ManagedAction }>,
  runtime: CordisXCliRuntime,
  target: Awaited<ReturnType<typeof selectionFor>>,
  onState?: (ready: ReadyLaunchResult, phase: StartupPhase) => void | Promise<void>,
  launchId?: string,
  expectedService?: ExpectedService,
): Promise<ReadyLaunchResult | undefined> {
  const homeDir = path.dirname(target.configPath)
  const ownerPaths = supervisorPaths(homeDir, target.appId, target.selection.profileId)
  const clientPaths = clientSupervisorPaths(homeDir, target.appId, target.selection.profileId)
  const selectedClient = await selectServiceClient({
    enabled: invocation.mode !== 'service' && target.appId === 'codex'
      && runtime.internalSupervisorLegacyAppOwner !== true,
    action: invocation.action,
    ownerPaths,
    clientPaths,
    ...(expectedService === undefined ? {} : { expectedService }),
    waitForOwner: async token => await waitForState(ownerPaths, readinessTimeout(runtime), token),
  })
  const clientOfService = selectedClient.client
  if (selectedClient.waited) {
    // The service can materialize configuration while it starts. Use its
    // finished configuration when recording the new client's launch intent.
    const refreshed = await selectionFor(invocation, runtime)
    if (!sameClientSelection(refreshed, target)) {
      throw new Error('CordisX client selection changed while the service was starting')
    }
    target = refreshed
  }
  const paths = clientOfService ? clientPaths : ownerPaths
  const json = invocation.options.json
  const initialState = await readSupervisorStateResult(paths)
  if (initialState.status === 'invalid') throw new Error('CordisX supervisor state is invalid')
  if (initialState.status === 'unreadable') {
    throw new Error(`CordisX supervisor state is unreadable: ${failureMessage(initialState.error)}`)
  }
  let state = initialState.status === 'valid' ? initialState.state : undefined
  if (
    invocation.action === 'status'
    && state !== undefined
    && state.phase !== 'failed'
    && await processIdentityStatus(state.pid, state.processStartedAt) === 'dead'
  ) {
    state = {
      ...state,
      phase: 'failed',
      failure: state.mode === 'service'
        ? 'CordisX service owner exited'
        : 'CordisX background supervisor exited before renderer readiness',
      failedAt: new Date().toISOString(),
    }
  }
  if (invocation.action === 'status') {
    output(
      runtime,
      state === undefined || (invocation.mode === 'service' && state.mode !== 'service')
        ? {
          app: target.appId,
          profile: target.selection.profileId,
          status: 'stopped',
          ...(invocation.mode === 'service'
            ? { mode: 'service', ...(state === undefined ? {} : { occupiedBy: 'app' }) }
            : {}),
          pid: null,
          uptime: 0,
          version: VERSION,
          cdpEndpoint: null,
        }
        : display(state),
      json,
    )
    return
  }
  if (invocation.action === 'logs') {
    if (invocation.thread !== undefined) {
      return await outputThreadSendLogs(target.journalDirectory, invocation.thread, runtime, json).then(() => undefined)
    }
    if (invocation.follow === true) {
      if (json) throw new Error('--json and --follow cannot be combined')
      await followLog(
        paths,
        runtime,
        target.journalDirectory,
        invocation.mode !== 'service',
      )
      return
    }
    try {
      const journal = await readJournal(
        target.journalDirectory,
        { from: Date.now() - 72 * 60 * 60 * 1000, until: Date.now(), maxBytes: 512 * 1024 },
      )
      output(runtime, journal.text || (invocation.mode === 'service' ? '' : await readFile(paths.log, 'utf8')), json)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') output(runtime, '', json)
      else throw error
    }
    return
  }
  const release = await acquireSupervisorOperation(
    paths,
    readinessTimeout(runtime),
    invocation.recoverStartup === true,
  ).catch(error => {
    if (error instanceof LegacySupervisorLockError) throw error
    if (error instanceof SupervisorOperationBusyError) {
      throw new Error('timed out waiting for another CordisX startup operation')
    }
    throw error
  })
  let operationHeld = true
  const releaseOperation = async (): Promise<void> => {
    if (!operationHeld) return
    operationHeld = false
    await release()
  }
  try {
    state = await readMutableSupervisorState(paths)
    if (state !== undefined && state.phase !== 'failed') {
      const identity = await processIdentityStatus(state.pid, state.processStartedAt)
      if (identity === 'unknown') throw new Error('unable to verify the CordisX supervisor process identity')
      if (identity === 'dead') {
        if (
          state.phase === 'ready' && state.mode === 'service' && invocation.action === 'start'
          && invocation.mode === 'service'
        ) {
          throw new Error(
            'The prior CordisX service owner exited. Confirm its child processes have stopped, then run `cordisx stop --mode service` before starting again',
          )
        }
        await markSupervisorFailed(paths, state, 'CordisX background supervisor exited', true)
        state = await readMutableSupervisorState(paths)
      }
    }
    if (
      !clientOfService && invocation.mode !== 'service' && target.appId === 'codex'
      && runtime.internalSupervisorLegacyAppOwner !== true
      && state?.mode === 'service' && state.phase !== 'failed'
    ) {
      // The service may have acquired the owner lock before publishing its
      // state. Re-select the client path after releasing that lock, bound to
      // the exact service generation observed here.
      await releaseOperation()
      const refreshed = await selectionFor(invocation, runtime)
      if (!sameClientSelection(refreshed, target)) {
        throw new Error('CordisX client selection changed while the service was starting')
      }
      return await runSelectedSupervisorCommand(invocation, runtime, refreshed, onState, launchId, {
        pid: state.pid,
        processStartedAt: state.processStartedAt,
        instanceToken: state.instanceToken,
      })
    }
    if (state !== undefined && state.mode !== invocation.mode) {
      if (
        state.phase === 'failed' && await processIdentityStatus(state.pid, state.processStartedAt) === 'dead'
        && await hostStatus(state) === 'dead'
      ) {
        await removeSupervisorState(paths)
        state = undefined
      } else {
        throw new Error(
          state.mode === 'service'
            ? 'This profile is owned by service mode; use cordisx stop --mode service first'
            : 'This profile is owned by App mode; stop the App instance first',
        )
      }
    }
    if (invocation.action === 'restart' && invocation.clientOnly) {
      target = await prepareClientOnlyRestart(invocation, target, runtime, {
        clientOfService,
        legacyOwnerPresent: state !== undefined && state.mode === undefined,
      })
    }
    if (invocation.action === 'stop' || invocation.action === 'restart') {
      let stateRemoved = false
      if (state !== undefined) {
        // Ask a ready supervisor to close normally, then fence any remaining
        // launcher-owned helpers through the detached group.
        const requested = await requestSupervisorStop(paths.socket, state.instanceToken)
        if (requested ? !(await waitForOwnedShutdown(state)) : true) await terminateOwnedGroups(state)
        if (state.mode === 'service') {
          const latest = await readMutableSupervisorState(paths)
          assertServiceCleanupReceipt(state, latest)
          if (latest !== undefined) {
            if (!await removeSupervisorStateIfCurrent(paths, latest)) {
              throw new Error('CordisX service cleanup could not be confirmed because the owner changed')
            }
            stateRemoved = true
          }
        }
      }
      if (!stateRemoved) await removeSupervisorState(paths)
      state = undefined
      if (invocation.action === 'stop') {
        output(runtime, { app: target.appId, profile: target.selection.profileId, status: 'stopped' }, json)
        return
      }
      if (clientOfService && !invocation.clientOnly) {
        target = await restartClientService(invocation, target, runtime)
      }
    }
    if (state?.phase === 'failed') {
      const identity = await processIdentityStatus(state.pid, state.processStartedAt)
      if (identity === 'unknown') throw new Error('unable to verify the failed CordisX supervisor process identity')
      const failedHost = await hostStatus(state)
      if (failedHost === 'unknown') throw new Error('unable to verify the failed CordisX Host process identity')
      if (identity === 'alive' || failedHost === 'alive') await terminateOwnedGroups(state)
      await removeSupervisorState(paths)
      state = undefined
    }
    if (state !== undefined) {
      if (invocation.webDevelopmentConfig !== undefined) {
        throw new Error('Web source development requires a new service owner; the existing owner was not changed')
      }
      if (state.clientOfService && state.clientConnection === 'disconnected') {
        if (invocation.action !== 'start' || state.version !== VERSION) {
          throw new Error('The Codex client lost its CordisX service connection; its App remains open')
        }
        const disconnected = state
        await releaseOperation()
        await ensureClientServiceScope(target, runtime)
        const ready = await waitForClientReconnection(paths, disconnected, readinessTimeout(runtime))
        const currentTarget = await selectionFor(invocation, runtime)
        if (
          currentTarget.configPath !== target.configPath || currentTarget.appId !== target.appId
          || currentTarget.selection.profileId !== target.selection.profileId
          || currentTarget.selection.dataMode !== target.selection.dataMode || currentTarget.cwd !== target.cwd
          || ready.version !== VERSION || ready.effectiveConfig !== currentTarget.fingerprint
        ) {
          throw new Error(
            'CordisX instance version or effective configuration differs; run `cordisx restart` explicitly',
          )
        }
        const result = { state: ready, target: currentTarget }
        await onState?.(result, 'ready')
        return await finishReady(invocation, runtime, result)
      }
      diagnostic({ event: 'supervisor-reused', supervisorGeneration: diagnosticRef(state.instanceToken) })
      const pendingClient = state.clientOfService === true && state.phase === 'starting'
      if (state.version !== VERSION || !pendingClient && state.effectiveConfig !== target.fingerprint) {
        throw new Error('CordisX instance version or effective configuration differs; run `cordisx restart` explicitly')
      }
      await releaseOperation()
      const ready = state.phase === 'ready'
        ? state
        : await waitForState(
          paths,
          readinessTimeout(runtime),
          (current, phase) => onState?.({ state: current, target }, phase),
          state.instanceToken,
        )
      if (ready === undefined) throw new Error('background supervisor exited before readiness')
      const currentTarget = pendingClient ? await selectionFor(invocation, runtime) : target
      if (
        currentTarget.configPath !== target.configPath || currentTarget.appId !== target.appId
        || currentTarget.selection.profileId !== target.selection.profileId
        || currentTarget.selection.dataMode !== target.selection.dataMode || currentTarget.cwd !== target.cwd
        || ready.version !== VERSION || ready.effectiveConfig !== currentTarget.fingerprint
      ) throw new Error('CordisX instance version or effective configuration differs; run `cordisx restart` explicitly')
      const result = { state: ready, target: currentTarget }
      await onState?.(result, 'ready')
      return await finishReady(invocation, runtime, result)
    }
    if (
      !clientOfService && invocation.mode !== 'service' && target.appId === 'codex'
      && runtime.internalSupervisorLegacyAppOwner !== true
    ) {
      // A stale legacy owner can disappear after the initial selection. Publish
      // the client startup before it starts a service, so stop can cancel it.
      await releaseOperation()
      const refreshed = await selectionFor(invocation, runtime)
      if (
        refreshed.configPath !== target.configPath || refreshed.appId !== target.appId
        || refreshed.selection.profileId !== target.selection.profileId
        || refreshed.selection.dataMode !== target.selection.dataMode || refreshed.cwd !== target.cwd
      ) throw new Error('CordisX client selection changed while the legacy owner was retiring')
      return await runSelectedSupervisorCommand(invocation, runtime, refreshed, onState, launchId)
    }
    // Persist only the structured allowlisted journal. Legacy raw logs remain readable, never appended.
    const log = await open(os.devNull, 'a')
    const instanceToken = randomBytes(32).toString('hex')
    await writeFile(paths.bootstrapToken, instanceToken, { mode: 0o600 })
    const args = [...supervisorEntryArgs(), ...childArgs(invocation)]
    const childEnvironment = {
      ...supervisorLaunchEnvironment(target.environment),
      CORDISX_DIAGNOSTIC_LAUNCH_ID: launchId,
      CORDISX_SUPERVISOR_HOME: path.dirname(target.configPath),
      CORDISX_SUPERVISOR_APP: target.appId,
      CORDISX_SUPERVISOR_PROFILE: target.selection.profileId,
      CORDISX_SUPERVISOR_DATA_MODE: target.selection.dataMode,
      CORDISX_SUPERVISOR_FINGERPRINT: target.fingerprint,
      // The path is not authority. The random token stays in a mode-0600
      // bootstrap file rather than appearing in the child environment.
      CORDISX_SUPERVISOR_TOKEN_FILE: paths.bootstrapToken,
      ...(invocation.webDevelopmentConfig === undefined ? {} : {
        CORDISX_WEB_DEVELOPMENT_CONFIG: path.resolve(target.cwd, invocation.webDevelopmentConfig),
      }),
      ...(clientOfService ? { CORDISX_SUPERVISOR_CLIENT: '1' } : {}),
    }
    if (
      invocation.mode !== 'service' && (invocation.createShortcut || runtime.internalShortcutDockRecordPath
        || (process.platform === 'darwin' && target.appId === 'codex'))
    ) {
      const home = await realpath(path.dirname(target.configPath))
      const presentation = presentationOutput(invocation, runtime, home)
      const id = shortcutKey(home, target.appId, target.selection.profileId, target.selection.dataMode)
      const recordPath = runtime.internalShortcutDockRecordPath
        ?? path.join(presentation?.registry ?? registryFor(os.homedir()), `${id}.json`)
      if (path.basename(recordPath) !== `${id}.json`) throw new Error('Dock record does not match launch profile')
      Object.assign(childEnvironment, { CORDISX_DOCK_ENTRY: id, CORDISX_DOCK_RECORD: recordPath })
    }
    const child = runtime.internalSpawnSupervisor === undefined
      ? spawn(process.execPath, args, {
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
        env: childEnvironment,
        cwd: runtime.internalShortcutSpawnCwd ?? target.cwd,
      })
      : runtime.internalSpawnSupervisor({ args, env: childEnvironment, logFd: log.fd })
    log.close()
    const startedAt = await processStartIdentity(child.pid!)
    if (startedAt === undefined) throw new Error('background supervisor exited before identity capture')
    await writeSupervisorState(paths, {
      schemaVersion: 1,
      appId: target.appId,
      profileId: target.selection.profileId,
      phase: 'starting',
      ...(invocation.mode === 'service' ? { mode: 'service' as const } : {}),
      ...(clientOfService ? { clientOfService: true as const } : {}),
      pid: child.pid!,
      processStartedAt: startedAt,
      instanceToken,
      createdAt: new Date().toISOString(),
      version: VERSION,
      effectiveConfig: target.fingerprint,
    })
    child.unref()
    await releaseOperation()
    let ready: NonNullable<Awaited<ReturnType<typeof readSupervisorState>>>
    try {
      const observedReady = await waitForState(
        paths,
        readinessTimeout(runtime),
        (current, phase) => onState?.({ state: current, target }, phase),
        instanceToken,
      )
      if (observedReady === undefined) throw new Error('background supervisor exited before readiness')
      ready = observedReady
    } catch (error) {
      diagnostic({ event: 'startup-cancel-cleanup-start', reason: 'readiness-wait-failed', ...diagnosticError(error) })
      const observed = await readSupervisorState(paths)
      if (observed !== undefined && observed.instanceToken === instanceToken && observed.phase !== 'failed') {
        const requested = await requestSupervisorStop(paths.socket, observed.instanceToken)
        if (requested ? !(await waitForOwnedShutdown(observed)) : true) await terminateOwnedGroups(observed)
      }
      const releaseFailureOperation = await acquireSupervisorOperation(paths, readinessTimeout(runtime), false)
      try {
        const current = await readSupervisorState(paths)
        if (current !== undefined && current.phase !== 'failed' && current.instanceToken === instanceToken) {
          try {
            await stopSupervisorProcessGroup(current)
          } finally {
            await markSupervisorFailed(paths, current, failureMessage(error))
          }
        }
      } finally {
        await releaseFailureOperation()
      }
      diagnostic({ event: 'startup-cancel-cleanup-complete', reason: 'readiness-wait-failed' })
      throw error
    }
    const result = { state: ready, target }
    await onState?.(result, 'ready')
    return await finishReady(invocation, runtime, result)
  } finally {
    await releaseOperation()
  }
}

/** Keep the native Host hidden behind one truthful startup surface until the full launch contract is ready. */
export async function runSupervisorCommandWithStartupGate(
  invocation: CordisXCliInvocation,
  runtime: CordisXCliRuntime,
  onState?: (ready: ReadyLaunchResult, phase: StartupPhase) => void | Promise<void>,
): Promise<ReadyLaunchResult | undefined> {
  if (!isManaged(invocation) || (invocation.action !== 'start' && invocation.action !== 'restart')) {
    return await runSupervisorCommand(invocation, runtime, onState)
  }
  // The real Host owns startup presentation. Retain the injected gate seam for
  // existing callers/tests, but never launch the superseded second window.
  const openGate = runtime.internalOpenStartupGate || undefined
  if (openGate === undefined) return await runSupervisorCommand(invocation, runtime, onState)
  const startedAt = performance.now()
  const gate = await openGate()
  const stderr = runtime.stderr ?? process.stderr
  stderr.write(`[cordisx] startup gate visible: ${Math.round(performance.now() - startedAt)} ms\n`)
  let hostLaunchedAt: number | undefined
  let revealed = false
  const revealReady = async (ready: ReadyLaunchResult): Promise<void> => {
    if (revealed) return
    if (!ready.state.hostPid || !ready.state.hostProcessStartedAt) {
      throw new Error('CordisX startup completed without a verified Host identity')
    }
    await gate.ready(ready.state.hostPid, ready.state.hostProcessStartedAt)
    revealed = true
    const readyAt = performance.now()
    if (hostLaunchedAt !== undefined) {
      stderr.write(`[cordisx] renderer ready after Host creation: ${Math.round(readyAt - hostLaunchedAt)} ms\n`)
    }
    stderr.write(`[cordisx] full application ready: ${Math.round(readyAt - startedAt)} ms\n`)
  }
  let current = invocation
  try {
    for (;;) {
      await gate.stage('正在检查运行配置')
      try {
        const ready = await runSupervisorCommand(current, runtime, async (state, phase) => {
          if (phase === 'host-launched') {
            if (!state.state.hostPid || !state.state.hostProcessStartedAt) {
              throw new Error('CordisX Host identity is unavailable before renderer readiness')
            }
            await gate.hostLaunched(state.state.hostPid, state.state.hostProcessStartedAt)
            hostLaunchedAt ??= performance.now()
            stderr.write(`[cordisx] Host created hidden: ${Math.round(hostLaunchedAt - startedAt)} ms\n`)
            await gate.stage('正在准备模型与界面')
          } else {
            await gate.stage('正在完成启动')
            // Renderer readiness is the foreground contract. Shortcut/avatar
            // presentation is detached by finishReady and cannot hold the gate.
            await revealReady(state)
          }
          await onState?.(state, phase)
        })
        if (ready === undefined) throw new Error('CordisX startup completed without a ready Host')
        await revealReady(ready)
        return ready
      } catch (error) {
        const message = failureMessage(error)
        const action = await gate.failed(message)
        if (action === 'dismiss') throw error
        current = { ...current, recoverStartup: true }
      }
    }
  } finally {
    await gate.close()
  }
}
