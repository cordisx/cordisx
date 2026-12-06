import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { loadHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import { refreshShortcutRuntime } from '../shortcuts/runtime-registration.js'
import type { CordisXAppInvocation } from './parse.js'
import { resolveProfileSelection } from './profiles.js'
import type { CordisXCliRuntime } from './run-runtime.js'

export async function runRefreshShortcut(
  invocation: Extract<CordisXAppInvocation, { subcommand: 'refresh-shortcut' }>,
  runtime: CordisXCliRuntime,
): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('System shortcuts currently support macOS only')
  const configPath = resolveHomeConfigPath({
    env: runtime.env ?? process.env,
    ...(runtime.homedir ? { homedir: runtime.homedir } : {}),
  })
  const config = await loadHomeConfig(configPath)
  const selection = await resolveProfileSelection({
    config,
    configPath,
    persistMissing: false,
    ...(invocation.app ? { appId: invocation.app } : {}),
    ...(invocation.profile ? { profileId: invocation.profile } : {}),
  })
  if (selection.created) throw new Error('The selected profile is not configured')
  const { appId, profileId, dataMode } = selection
  const home = await realpath(path.dirname(configPath))
  const status = await refreshShortcutRuntime({
    home,
    appId,
    profileId,
    dataMode,
    registry: path.join(home, 'presentation', 'records'),
    ...(invocation.restorePrevious ? { restorePrevious: true } : {}),
  })
  if (status === 'missing') throw new Error('No registered shortcut for this profile and data mode')
  const stdout = runtime.stdout ?? console.log
  stdout(
    invocation.json
      ? JSON.stringify({ app: appId, profile: profileId, dataMode, status })
      : `Shortcut ${status}: ${appId}/${profileId} (${dataMode})`,
  )
}
