import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  createDefaultHomeConfig,
  ensureHomeConfig,
  type HomeConfigPathOptions,
  loadHomeConfig,
  resolveHomeConfigPath,
} from '../config/home-config.js'
import { journalDirectory } from '../diagnostics/journal.js'
import { launchFingerprint } from './launch-fingerprint.js'
import type { CordisXManagedInvocation } from './parse.js'
import { resolveProfileSelection } from './profiles.js'
import type { CordisXCliRuntime } from './run-support.js'

/** Launcher-only values cannot be inherited from an arbitrary parent process. */
export function supervisorLaunchEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const {
    CORDISX_DOCK_ENTRY: _dockEntry,
    CORDISX_DOCK_RECORD: _dockRecord,
    CORDISX_SUPERVISOR_CLIENT: _supervisorClient,
    CORDISX_WEB_DEVELOPMENT_CONFIG: _webDevelopmentConfig,
    ...safe
  } = environment
  return safe
}

export function sameClientSelection(
  left: Awaited<ReturnType<typeof selectionFor>>,
  right: Awaited<ReturnType<typeof selectionFor>>,
): boolean {
  return left.configPath === right.configPath && left.appId === right.appId
    && left.selection.profileId === right.selection.profileId && left.selection.dataMode === right.selection.dataMode
    && left.cwd === right.cwd
}

/** Resolve a launch and its owner under the same profile and configuration. */
export async function selectionFor(invocation: CordisXManagedInvocation, runtime: CordisXCliRuntime) {
  const environment = runtime.env ?? process.env
  const requestedCwd = runtime.cwd ?? process.cwd()
  const cwd = await realpath(requestedCwd).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return path.resolve(requestedCwd)
  })
  const options: HomeConfigPathOptions = {
    env: environment,
    ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
  }
  const configPath = resolveHomeConfigPath(options)
  const observation = invocation.action === 'status' || invocation.action === 'logs'
  const config = observation
    ? await loadHomeConfig(configPath).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return createDefaultHomeConfig()
      throw error
    })
    : await ensureHomeConfig(options)
  const appId = invocation.app ?? config.defaultApp
  if (
    invocation.mode === 'service' && ['start', 'restart'].includes(invocation.action) && appId !== config.defaultApp
  ) {
    throw new Error(
      'Service mode uses the default App namespace for plugin management; omit the App or use ' + config.defaultApp,
    )
  }
  const selection = await resolveProfileSelection({
    config,
    configPath,
    appId,
    persistMissing: !observation,
    ...(invocation.profile === undefined ? {} : { profileId: invocation.profile }),
    ...(invocation.dataMode === undefined ? {} : { dataMode: invocation.dataMode }),
  })
  return {
    environment,
    cwd,
    configPath,
    appId,
    selection,
    journalDirectory: journalDirectory(
      path.dirname(configPath),
      invocation.mode === 'service' ? 'service:' + appId : appId,
      selection.profileId,
    ),
    // A read-only query consumes owner paths only. A new launch fingerprints its exact bytes.
    fingerprint: observation ? '' : invocation.mode === 'service' ? 'service' : launchFingerprint({
      source: await readFile(configPath, 'utf8'),
      options: invocation.options,
      hostArgs: invocation.hostArgs,
      dataMode: selection.dataMode,
      cwd,
      ...(environment.CODEX_HOME ? { codexHome: path.resolve(cwd, environment.CODEX_HOME) } : {}),
    }),
  }
}
