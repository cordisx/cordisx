import { runModelExportCommand } from './model-export-command.js'
import { runTerminalCommand } from './terminal-command.js'
import { resolveHostAdapter } from '../adapters/registry.js'
import {
  ensureHomeConfig,
  type HomeConfigPathOptions,
  redactedHomeConfig,
  resolveHomeConfigPath,
} from '../config/home-config.js'
import { type CordisXCliInvocation, parseCordisXCli } from './parse.js'
import { runFeedbackCommand } from './feedback-command.js'
import { runManagementCommand } from './management-command.js'
import { isSupervisorCommand, runSupervisorCommand, runSupervisorCommandWithStartupGate } from './supervisor-command.js'
import { type ResolvedProfileSelection, resolveProfileSelection } from './profiles.js'
import { type CordisXCliRuntime, HELP, ownValue, printPlan, rootFromConfigPath, runDevelopment } from './run-support.js'
import { runAppCheckCommand, runAppCommand, runAppUpdateCommand } from './app-command.js'
import { activateOwnedHost } from './activate-owned-host.js'

export interface PreparedRunCommand {
  readonly invocation: Extract<CordisXCliInvocation, { readonly action: 'launch' }>
  readonly stdout: (line: string) => void
  readonly environment: NodeJS.ProcessEnv
  readonly configPath: string
  readonly selection: ResolvedProfileSelection
  readonly adapter: ReturnType<typeof resolveHostAdapter>
  readonly appId: string
}

/** Select the service-attached adapter before constructing a local profile owner. */
export async function executePreparedLaunch(
  prepared: PreparedRunCommand,
  runtime: CordisXCliRuntime,
  local: (prepared: PreparedRunCommand, runtime: CordisXCliRuntime) => Promise<void>,
): Promise<void> {
  if (prepared.environment.CORDISX_SUPERVISOR_CLIENT === '1') {
    const { runServiceAttachedClient } = await import('./run-service-attached-client.js')
    return await runServiceAttachedClient(prepared, runtime)
  }
  await local(prepared, runtime)
}

export async function prepareRunCommand(
  invocation: CordisXCliInvocation,
  runtime: CordisXCliRuntime,
): Promise<PreparedRunCommand | undefined> {
  const stdout = runtime.stdout ?? console.log
  const cwd = runtime.cwd ?? process.cwd()
  const environment = runtime.env ?? process.env
  const homeConfigOptions: HomeConfigPathOptions = {
    env: environment,
    ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
  }
  const configPath = resolveHomeConfigPath(homeConfigOptions)
  if (invocation.action === 'help') {
    stdout(HELP)
    return
  }
  if (invocation.action === 'setup' || invocation.action === 'config') {
    const config = await ensureHomeConfig(homeConfigOptions)
    stdout(`[cordisx] configuration${invocation.action === 'setup' ? ' ready' : ''}: ${configPath}`)
    stdout(JSON.stringify(redactedHomeConfig(config), null, 2))
    return
  }
  if (invocation.action === 'dev') {
    await runDevelopment(invocation, cwd, stdout, environment, configPath, homeConfigOptions, runtime)
    return
  }

  const config = await ensureHomeConfig(homeConfigOptions)
  const appId = invocation.action === 'launch' ? invocation.app ?? config.defaultApp : config.defaultApp
  if (invocation.action === 'launch' && invocation.options.service && appId !== 'codex') {
    throw new Error('--service/--model App launch currently supports Codex; name codex explicitly')
  }
  const adapter = resolveHostAdapter(appId)
  if (
    invocation.action === 'launch' && invocation.options.attach && (
      invocation.profile !== undefined || invocation.dataMode !== undefined
    )
  ) throw new Error('--attach cannot select or override a named profile')
  if (invocation.action === 'launch' && invocation.options.system) {
    const app = ownValue(config.apps, appId)
    if (app === undefined) throw new Error(`host app is not configured: ${appId}`)
    const profileId = invocation.profile ?? app.defaultProfile
    const mode = invocation.dataMode ?? ownValue(app.profiles, profileId)?.dataMode ?? 'shared'
    if (mode === 'host-isolated') throw new Error('--system cannot enforce a host-isolated profile')
  }
  const selection = await resolveProfileSelection({
    config,
    configPath,
    appId,
    ...(invocation.action === 'launch' && invocation.profile !== undefined ? { profileId: invocation.profile } : {}),
    ...(invocation.action === 'launch' && invocation.dataMode !== undefined ? { dataMode: invocation.dataMode } : {}),
  })
  if (invocation.action === 'doctor') {
    try {
      printPlan(
        await adapter.resolveLaunchPlan({
          cordisxHomeDir: rootFromConfigPath(configPath),
          profileId: selection.profileId,
          dataMode: selection.dataMode,
        }),
        stdout,
      )
    } catch (error) {
      stdout(JSON.stringify(
        {
          status: 'unavailable',
          appId,
          profileId: selection.profileId,
          dataMode: selection.dataMode,
          diagnostic: error instanceof Error ? error.message : String(error),
        },
        null,
        2,
      ))
    }
    return
  }
  if (invocation.action !== 'launch') throw new Error(`unsupported CordisX action: ${invocation.action}`)
  return { invocation, stdout, environment, configPath, selection, adapter, appId }
}

export async function prepareCliCommand(
  argv: readonly string[],
  runtime: CordisXCliRuntime,
): Promise<PreparedRunCommand | undefined> {
  if (argv[0] === 'skills') {
    const { runSkillsCommand } = await import('./skills-command.js')
    await runSkillsCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'ssh-workspace') {
    const { runSshWorkspaceCommand } = await import('./ssh-workspace-command.js')
    await runSshWorkspaceCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'conversations') {
    const { runConversationsCommand } = await import('./conversations-command.js')
    await runConversationsCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'task') {
    const { runTaskCommand } = await import('./task-command.js')
    await runTaskCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'mesh') {
    const { runMeshCommand } = await import('./mesh-command.js')
    await runMeshCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'pane') {
    const { runPaneCommand } = await import('./pane-command.js')
    await runPaneCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'browser') {
    const { runBrowserCommand } = await import('./browser-command.js')
    await runBrowserCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'device') {
    const { runDeviceCommand } = await import('./device-command.js')
    await runDeviceCommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'service-owner') {
    const { runServiceOwner } = await import('./service-owner.js')
    await runServiceOwner(runtime)
    return
  }
  if (
    argv[0] === 'agy'
    && (
      argv[1] === 'provider'
      || argv[1] === 'mcp-serve'
      || argv[1] === 'help'
      || argv[1] === '--help'
      || argv[1] === '-h'
    )
  ) {
    const { runAgySubcommand } = await import('./agy-provider-command.js')
    await runAgySubcommand(argv.slice(1), runtime)
    return
  }
  if (argv[0] === 'agy-supervisor') {
    const { runAgySupervisorDaemon } = await import('../launcher/agy-profile-lifecycle.js')
    await runAgySupervisorDaemon(runtime)
    return
  }
  if (argv[0] === 'adapter') {
    const { runAdapterCommand } = await import('./adapter-command.js')
    await runAdapterCommand(argv.slice(1), {
      env: runtime.env ?? process.env,
      ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
    }, runtime.stdout ?? console.log)
    return
  }
  if (argv[0] === 'source-trust') {
    const { runSourceTrust } = await import('./source-trust.js')
    await runSourceTrust(
      argv,
      rootFromConfigPath(
        resolveHomeConfigPath({
          env: runtime.env ?? process.env,
          ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
        }),
      ),
      runtime.stdout ?? console.log,
    )
    return
  }
  const parsedInvocation = parseCordisXCli(argv)
  if (parsedInvocation.action === 'terminal') {
    await runTerminalCommand(parsedInvocation, runtime)
    return
  }
  if (parsedInvocation.action === 'model-export') {
    await runModelExportCommand(parsedInvocation, runtime)
    return
  }
  if (parsedInvocation.action === 'feedback') {
    await runFeedbackCommand(parsedInvocation, runtime)
    return
  }
  if (parsedInvocation.action === 'management') {
    await runManagementCommand(parsedInvocation, runtime)
    return
  }
  if (parsedInvocation.action === 'app') {
    if (parsedInvocation.subcommand === 'refresh-shortcut') {
      const { runRefreshShortcut } = await import('./refresh-shortcut.js')
      await runRefreshShortcut(parsedInvocation, runtime)
    } else if (parsedInvocation.subcommand === 'check') await runAppCheckCommand(runtime)
    else if (parsedInvocation.subcommand === 'update') await runAppUpdateCommand(runtime)
    else await runAppCommand(runtime)
    return
  }
  if ('mode' in parsedInvocation && parsedInvocation.mode === 'service') {
    await runSupervisorCommand(parsedInvocation, runtime)
    return
  }
  if (
    'app' in parsedInvocation && parsedInvocation.app === 'claude'
    && ['start', 'run', 'restart', 'stop', 'status'].includes(parsedInvocation.action)
  ) {
    const { runClaudeDesktopCommand } = await import('./claude-desktop-command.js')
    await runClaudeDesktopCommand(parsedInvocation as Parameters<typeof runClaudeDesktopCommand>[0], runtime)
    return
  }
  if ('app' in parsedInvocation && parsedInvocation.app === 'agy') {
    const { runAgyDesktopCommand } = await import('./agy-desktop-command.js')
    await runAgyDesktopCommand(parsedInvocation as Parameters<typeof runAgyDesktopCommand>[0], runtime)
    return
  }
  if ('app' in parsedInvocation && parsedInvocation.app === 'dsh') {
    const { runDshDesktopCommand } = await import('./dsh-desktop-command.js')
    await runDshDesktopCommand(parsedInvocation as Parameters<typeof runDshDesktopCommand>[0], runtime)
    return
  }
  const internalForeground = [
    runtime.internalRunInjectedHost,
    runtime.internalAgentHistoryHost,
    runtime.internalBuiltinSkillSourceDir,
    runtime.internalBuiltinSkillsSourceRootDir,
    runtime.internalSharedHomeDir,
    runtime.internalBuildRendererBundle,
    runtime.internalObserveOwnerDocuments,
  ].some(value => value !== undefined)
  const foregroundStart = parsedInvocation.action === 'start'
    && (parsedInvocation.options.dryRun || parsedInvocation.options.attach || internalForeground)
  if (isSupervisorCommand(parsedInvocation) && !foregroundStart) {
    const ready = await runSupervisorCommandWithStartupGate(parsedInvocation, runtime)
    if (ready !== undefined && (parsedInvocation.action === 'start' || parsedInvocation.action === 'restart')) {
      const activated = await activateOwnedHost(ready)
      if (activated.warning !== undefined) (runtime.stdout ?? console.log)(`[cordisx] ${activated.warning}`)
    }
    return
  }
  const foregroundInvocation = (parsedInvocation.action === 'run' || foregroundStart
    ? { ...parsedInvocation, action: 'launch' as const }
    : parsedInvocation) as Exclude<
      typeof parsedInvocation,
      { readonly action: 'run' | 'start' | 'status' | 'logs' | 'stop' | 'restart' }
    >
  return prepareRunCommand(foregroundInvocation, runtime)
}
