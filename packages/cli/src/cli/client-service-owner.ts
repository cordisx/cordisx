import type { CordisXManagedInvocation } from './parse.js'
import type { PreparedRunCommand } from './run-command-dispatch.js'
import type { CordisXCliRuntime } from './run-support.js'
import { sameClientSelection, selectionFor } from './supervisor-selection.js'

/** Start or reuse the profile service before admitting the native client. */
export async function ensureClientService(prepared: PreparedRunCommand, runtime: CordisXCliRuntime): Promise<void> {
  await ensureClientServiceScope(prepared, runtime)
}

/** Used by both a new client and an explicit start of a disconnected client. */
export async function ensureClientServiceScope(
  prepared: Pick<PreparedRunCommand, 'appId' | 'configPath' | 'selection'>,
  runtime: CordisXCliRuntime,
  action: 'start' | 'restart' = 'start',
): Promise<void> {
  const service: CordisXManagedInvocation = {
    action,
    mode: 'service',
    app: prepared.appId,
    profile: prepared.selection.profileId,
    dataMode: prepared.selection.dataMode,
    options: { attach: false, system: false, isolated: false, onlineDevtools: false, dryRun: false, json: true },
    hostArgs: [],
  }
  const { runSupervisorCommand } = await import('./supervisor-command.js')
  const ready = await runSupervisorCommand(service, { ...runtime, stdout: () => {} })
  if (
    !ready || ready.state.mode !== 'service' || ready.state.phase !== 'ready'
    || ready.target.configPath !== prepared.configPath || ready.target.appId !== prepared.appId
    || ready.target.selection.profileId !== prepared.selection.profileId
    || ready.target.selection.dataMode !== prepared.selection.dataMode
  ) throw new Error('CordisX service owner did not become ready for this client')
}

type ClientTarget = Awaited<ReturnType<typeof selectionFor>>

async function ensureAndRefreshClientService(
  invocation: CordisXManagedInvocation,
  target: ClientTarget,
  runtime: CordisXCliRuntime,
  action: 'start' | 'restart',
): Promise<ClientTarget> {
  await ensureClientServiceScope(target, runtime, action)
  const refreshed = await selectionFor(invocation, runtime)
  if (!sameClientSelection(refreshed, target)) {
    throw new Error(
      `CordisX client selection changed while the service was ${action === 'start' ? 'starting' : 'restarting'}`,
    )
  }
  return refreshed
}

/** Check a client-only restart before stopping the App or touching a legacy owner. */
export async function prepareClientOnlyRestart(
  invocation: CordisXManagedInvocation,
  target: ClientTarget,
  runtime: CordisXCliRuntime,
  state: { clientOfService: boolean; legacyOwnerPresent: boolean },
): Promise<ClientTarget> {
  if (target.appId !== 'codex') return target
  if (!state.clientOfService && state.legacyOwnerPresent) {
    throw new Error('This Codex App owns its service; use `cordisx restart` to restart them together')
  }
  return state.clientOfService ? await ensureAndRefreshClientService(invocation, target, runtime, 'start') : target
}

export async function restartClientService(
  invocation: CordisXManagedInvocation,
  target: ClientTarget,
  runtime: CordisXCliRuntime,
): Promise<ClientTarget> {
  return await ensureAndRefreshClientService(invocation, target, runtime, 'restart')
}
