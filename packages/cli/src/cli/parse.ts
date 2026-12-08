import { parseRefreshShortcut, type RefreshShortcutInvocation } from './app-shortcut-parse.js'
import { type ModelExportInvocation, parseModelExport } from './model-export-parse.js'
import { type CordisXManagementInvocation, parseManagementCli } from './management-parse.js'
import { CordisXCliParseError } from './parse-error.js'
import { parseTerminalCli, type TerminalInvocation } from './terminal-parse.js'
import { normalizeStartMode } from './start-mode.js'

export { CordisXCliParseError, type CordisXCliParseErrorCode } from './parse-error.js'

export type CordisXCliAction =
  | 'help'
  | 'launch'
  | 'run'
  | 'start'
  | 'status'
  | 'logs'
  | 'stop'
  | 'restart'
  | 'app'
  | 'setup'
  | 'config'
  | 'doctor'
  | 'dev'
  | 'feedback'
  | 'management'
  | 'model-export'
  | 'terminal'
export type CordisXDataMode = 'shared' | 'host-isolated'

export interface CordisXLauncherOptions {
  readonly attach: boolean
  readonly system: boolean
  readonly isolated: boolean
  readonly profileDir?: string
  readonly executable?: string
  readonly debugPort?: number
  /** Declared `model-service` provider this launch should use. */
  readonly provider?: string
  readonly service?: string
  readonly model?: string
  /** Restrictive dev ledger admission precondition; never selects or overrides usage. */
  readonly workScopeGuard?: string
  readonly onlineDevtools: boolean
  readonly dryRun: boolean
  /** Explicit dev --config persistence opt-in. */
  readonly writeConfig?: boolean
  readonly json: boolean
}

export interface CordisXHelpInvocation {
  readonly action: 'help'
}

export interface CordisXLaunchInvocation {
  readonly action: 'launch'
  readonly app?: string
  readonly profile?: string
  readonly dataMode?: CordisXDataMode
  readonly options: CordisXLauncherOptions
  readonly hostArgs: readonly string[]
}

export interface CordisXRunInvocation extends Omit<CordisXLaunchInvocation, 'action'> {
  readonly action: 'run'
}

export interface CordisXManagedInvocation {
  readonly action: 'start' | 'status' | 'logs' | 'stop' | 'restart'
  readonly mode?: 'service'
  /** Restart the client without restarting an existing service owner. */
  readonly clientOnly?: true
  readonly app?: string
  readonly profile?: string
  readonly dataMode?: CordisXDataMode
  readonly options: CordisXLauncherOptions
  readonly hostArgs: readonly string[]
  readonly follow?: true
  readonly thread?: string
  readonly recoverStartup?: true
  readonly createShortcut?: true
  /** Explicit local-source development composition for a new Web service owner. */
  readonly webDevelopmentConfig?: string
}

export interface CordisXSetupInvocation {
  readonly action: 'setup'
}

export type CordisXAppInvocation =
  | { readonly action: 'app'; readonly subcommand?: 'check' | 'update' }
  | RefreshShortcutInvocation

export interface CordisXConfigInvocation {
  readonly action: 'config'
}

export interface CordisXDoctorInvocation {
  readonly action: 'doctor'
}

export interface CordisXDevInvocation {
  readonly action: 'dev'
  readonly pluginPath?: string
  readonly configPath?: string
  readonly dataMode?: CordisXDataMode
  readonly options: CordisXLauncherOptions
  readonly hostArgs: readonly string[]
}

export type FeedbackAction = 'collect' | 'inspect' | 'export' | 'help'

export interface CordisXFeedbackInvocation {
  readonly action: 'feedback'
  readonly feedbackAction: FeedbackAction
  readonly app?: string
  readonly profile?: string
  readonly since?: string
  readonly from?: string
  readonly until?: string
  readonly launch?: string
  readonly descriptionFile?: string
  readonly output?: string
  readonly maxBytes?: number
  readonly format?: 'zip'
  readonly recent?: true
  readonly json: boolean
  readonly input?: string
}

export type CordisXCliInvocation =
  | CordisXHelpInvocation
  | ModelExportInvocation
  | TerminalInvocation
  | CordisXLaunchInvocation
  | CordisXRunInvocation
  | CordisXManagedInvocation
  | CordisXAppInvocation
  | CordisXSetupInvocation
  | CordisXConfigInvocation
  | CordisXDoctorInvocation
  | CordisXDevInvocation
  | CordisXFeedbackInvocation
  | CordisXManagementInvocation

type BooleanOptionName =
  | 'attach'
  | 'system'
  | 'isolated'
  | 'onlineDevtools'
  | 'dryRun'
  | 'writeConfig'
  | 'json'
  | 'follow'
  | 'recoverStartup'
  | 'help'
  | 'createShortcut'
type ValueOptionName =
  | 'dataMode'
  | 'profileDir'
  | 'executable'
  | 'debugPort'
  | 'configPath'
  | 'workScopeGuard'
  | 'provider'
  | 'service'
  | 'model'
  | 'thread'
  | 'webDevelopmentConfig'
type ParsedOptionName = BooleanOptionName | ValueOptionName

interface ParsedOptions {
  attach: boolean
  system: boolean
  isolated: boolean
  onlineDevtools: boolean
  dryRun: boolean
  writeConfig: boolean
  json: boolean
  follow: boolean
  recoverStartup: boolean
  help: boolean
  createShortcut: boolean
  dataMode?: CordisXDataMode
  provider?: string
  service?: string
  model?: string
  thread?: string
  profileDir?: string
  executable?: string
  debugPort?: number
  configPath?: string
  workScopeGuard?: string
  webDevelopmentConfig?: string
}

const BOOLEAN_OPTIONS = new Map<string, BooleanOptionName>([
  ['--create-shortcut', 'createShortcut'],
  ['--attach', 'attach'],
  ['--system', 'system'],
  ['--isolated', 'isolated'],
  ['--online-devtools', 'onlineDevtools'],
  ['--dry-run', 'dryRun'],
  ['--write-config', 'writeConfig'],
  ['--json', 'json'],
  ['--follow', 'follow'],
  ['--recover-startup', 'recoverStartup'],
  ['--help', 'help'],
  ['-h', 'help'],
])

const VALUE_OPTIONS = new Map<string, ValueOptionName>([
  ['--web-dev-config', 'webDevelopmentConfig'],
  ['--data', 'dataMode'],
  ['--profile-dir', 'profileDir'],
  ['--executable', 'executable'],
  ['--debug-port', 'debugPort'],
  ['--provider', 'provider'],
  ['--service', 'service'],
  ['-s', 'service'],
  ['--model', 'model'],
  ['-m', 'model'],
  ['--thread', 'thread'],
  ['--config', 'configPath'],
  ['--work-scope-guard', 'workScopeGuard'],
  ['-c', 'configPath'],
])

const COMMANDS = new Set([
  'help',
  'setup',
  'config',
  'doctor',
  'dev',
  'run',
  'start',
  'status',
  'logs',
  'stop',
  'restart',
  'app',
])
const PROFILE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

function parseValue(option: string, name: ValueOptionName, raw: string): string | number {
  if (name === 'workScopeGuard' && !/^[a-f0-9]{64}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(raw)) {
    throw new CordisXCliParseError('invalid-option-value', '--work-scope-guard requires scope/epoch')
  }
  if (raw.length === 0) {
    throw new CordisXCliParseError('missing-option-value', `${option} requires a value`)
  }
  if (
    (name === 'service' || name === 'model' || name === 'thread')
    && (raw.length > 512 || /[\u0000-\u001f\u007f]/u.test(raw))
  ) {
    throw new CordisXCliParseError('invalid-option-value', `${option} requires a valid ID`)
  }
  if (name === 'dataMode') {
    if (raw !== 'shared' && raw !== 'host-isolated' && raw !== 'isolated') {
      throw new CordisXCliParseError(
        'invalid-option-value',
        `${option} must be either "shared" or "host-isolated"`,
      )
    }
    // v1 used `isolated` for a fully private Host root. Keep it as a
    // lossless compatibility alias without calling ordinary CordisX profile
    // isolation a separate login.
    return raw === 'isolated' ? 'host-isolated' : raw
  }
  if (name === 'debugPort') {
    const port = Number(raw)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new CordisXCliParseError(
        'invalid-option-value',
        '--debug-port must be an integer between 1024 and 65535',
      )
    }
    return port
  }
  return raw
}

function parseCordisXOptions(args: readonly string[]): {
  readonly options: ParsedOptions
  readonly positionals: readonly string[]
} {
  const options: ParsedOptions = {
    attach: false,
    system: false,
    isolated: false,
    onlineDevtools: false,
    dryRun: false,
    writeConfig: false,
    json: false,
    follow: false,
    recoverStartup: false,
    help: false,
    createShortcut: false,
  }
  const seen = new Set<ParsedOptionName>()
  const positionals: string[] = []

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === undefined) continue
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token)
      continue
    }

    const separator = token.startsWith('--') ? token.indexOf('=') : -1
    const option = separator === -1 ? token : token.slice(0, separator)
    const inlineValue = separator === -1 ? undefined : token.slice(separator + 1)
    const booleanName = BOOLEAN_OPTIONS.get(option)
    if (booleanName !== undefined) {
      if (inlineValue !== undefined) {
        throw new CordisXCliParseError('invalid-option-value', `${option} does not accept a value`)
      }
      if (seen.has(booleanName)) {
        throw new CordisXCliParseError('duplicate-option', `${option} may only be specified once`)
      }
      seen.add(booleanName)
      options[booleanName] = true
      continue
    }

    const valueName = VALUE_OPTIONS.get(option)
    if (valueName === undefined) {
      throw new CordisXCliParseError('unknown-option', `unknown CordisX option: ${option}`)
    }
    if (seen.has(valueName)) {
      throw new CordisXCliParseError('duplicate-option', `${option} may only be specified once`)
    }
    seen.add(valueName)

    const raw = inlineValue ?? args[index + 1]
    if (raw === undefined || (inlineValue === undefined && raw.startsWith('-'))) {
      throw new CordisXCliParseError('missing-option-value', `${option} requires a value`)
    }
    if (inlineValue === undefined) index += 1
    const value = parseValue(option, valueName, raw)
    if (valueName === 'dataMode') options.dataMode = value as CordisXDataMode
    else if (valueName === 'debugPort') options.debugPort = value as number
    else options[valueName] = value as string
  }

  return { options, positionals }
}

function launcherOptions(options: ParsedOptions): CordisXLauncherOptions {
  return {
    attach: options.attach,
    system: options.system,
    isolated: options.isolated,
    onlineDevtools: options.onlineDevtools,
    dryRun: options.dryRun,
    ...(options.writeConfig ? { writeConfig: true } : {}),
    json: options.json,
    ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
    ...(options.executable === undefined ? {} : { executable: options.executable }),
    ...(options.debugPort === undefined ? {} : { debugPort: options.debugPort }),
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.service === undefined ? {} : { service: options.service }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.workScopeGuard === undefined ? {} : { workScopeGuard: options.workScopeGuard }),
  }
}

function assertLauncherOptionCompatibility(options: ParsedOptions): void {
  if (options.system && options.isolated) {
    throw new CordisXCliParseError(
      'conflicting-options',
      '--system and --isolated cannot be used together',
    )
  }
  if (options.attach && (options.isolated || options.profileDir !== undefined)) {
    throw new CordisXCliParseError(
      'conflicting-options',
      '--attach cannot be combined with --isolated or --profile-dir',
    )
  }
  if (options.attach && options.system) {
    throw new CordisXCliParseError(
      'conflicting-options',
      '--attach and --system cannot be used together',
    )
  }
  if (options.attach && options.dataMode !== undefined) {
    throw new CordisXCliParseError(
      'conflicting-options',
      '--attach cannot override a host-data profile',
    )
  }
  if (options.attach && options.executable !== undefined) {
    throw new CordisXCliParseError(
      'unsupported-option',
      '--executable is not valid with --attach because no host is launched',
    )
  }
  if (options.attach && options.onlineDevtools) {
    throw new CordisXCliParseError(
      'unsupported-option',
      '--online-devtools is not valid with --attach because the endpoint already exists',
    )
  }
  if (options.system && options.profileDir !== undefined) {
    throw new CordisXCliParseError(
      'conflicting-options',
      '--system and --profile-dir cannot be used together',
    )
  }
  if (options.system && options.onlineDevtools) {
    throw new CordisXCliParseError(
      'conflicting-options',
      '--online-devtools is only valid with an independent Chromium profile',
    )
  }
}

function assertNoOptions(options: ParsedOptions, action: 'app' | 'setup' | 'config' | 'doctor'): void {
  const supplied = [
    options.attach && '--attach',
    options.system && '--system',
    options.isolated && '--isolated',
    options.onlineDevtools && '--online-devtools',
    options.dryRun && '--dry-run',
    options.writeConfig && '--write-config',
    options.json && '--json',
    options.follow && '--follow',
    options.recoverStartup && '--recover-startup',
    options.createShortcut && '--create-shortcut',
    options.dataMode !== undefined && '--data',
    options.profileDir !== undefined && '--profile-dir',
    options.executable !== undefined && '--executable',
    options.debugPort !== undefined && '--debug-port',
    options.configPath !== undefined && '--config',
    options.workScopeGuard !== undefined && '--work-scope-guard',
    options.thread !== undefined && '--thread',
    options.webDevelopmentConfig !== undefined && '--web-dev-config',
  ].find((value): value is string => typeof value === 'string')
  if (supplied !== undefined) {
    if (supplied === '--config') {
      throw new CordisXCliParseError('unsupported-option', '--config is only valid with cordisx dev')
    }
    throw new CordisXCliParseError('unsupported-option', `${supplied} is not valid with cordisx ${action}`)
  }
}

function feedbackNumber(option: string, value: string): number {
  if (!/^[0-9]+$/u.test(value)) throw new CordisXCliParseError('invalid-option-value', `${option} requires an integer`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CordisXCliParseError('invalid-option-value', `${option} requires a positive integer`)
  }
  return parsed
}

function feedbackId(label: string, value: string): string {
  if (!PROFILE_ID.test(value)) {
    throw new CordisXCliParseError('invalid-option-value', `${label} must match [a-z0-9][a-z0-9._-]{0,63}`)
  }
  return value
}

function parseFeedbackCli(argv: readonly string[]): CordisXFeedbackInvocation {
  const args = argv.slice(1)
  const action = args[0]
  if (action === undefined || action === '--help' || action === '-h' || action === 'help') {
    return { action: 'feedback', feedbackAction: 'help', json: false }
  }
  if (action !== 'collect' && action !== 'inspect' && action !== 'export') {
    throw new CordisXCliParseError('invalid-option-value', 'cordisx feedback requires collect, inspect, or export')
  }
  let json = false
  let recent = false
  let since: string | undefined
  let from: string | undefined
  let until: string | undefined
  let launch: string | undefined
  let descriptionFile: string | undefined
  let output: string | undefined
  let maxBytes: number | undefined
  let format: 'zip' | undefined
  const positionals: string[] = []
  const seen = new Set<string>()
  const valueOptions = new Set([
    '--since',
    '--from',
    '--until',
    '--launch',
    '--description-file',
    '--output',
    '--max-bytes',
    '--format',
  ])
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index]
    if (token === undefined) continue
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token)
      continue
    }
    if (token === '--json' || token === '--recent') {
      if (seen.has(token)) throw new CordisXCliParseError('duplicate-option', `${token} may only be specified once`)
      seen.add(token)
      if (token === '--json') json = true
      else recent = true
      continue
    }
    const separator = token.indexOf('=')
    const option = separator === -1 ? token : token.slice(0, separator)
    if (!valueOptions.has(option)) {
      throw new CordisXCliParseError('unknown-option', `unknown feedback option: ${option}`)
    }
    if (seen.has(option)) throw new CordisXCliParseError('duplicate-option', `${option} may only be specified once`)
    seen.add(option)
    const value = separator === -1 ? args[index + 1] : token.slice(separator + 1)
    if (value === undefined || value === '' || (separator === -1 && value.startsWith('-'))) {
      throw new CordisXCliParseError('missing-option-value', `${option} requires a value`)
    }
    if (separator === -1) index += 1
    if (option === '--since') since = value
    else if (option === '--from') from = value
    else if (option === '--until') until = value
    else if (option === '--launch') launch = value
    else if (option === '--description-file') descriptionFile = value
    else if (option === '--output') output = value
    else if (option === '--max-bytes') maxBytes = feedbackNumber(option, value)
    else if (value !== 'zip') throw new CordisXCliParseError('invalid-option-value', '--format must be zip')
    else format = 'zip'
  }
  if (action === 'collect') {
    if (positionals.length > 2) {
      throw new CordisXCliParseError('unexpected-positional', 'feedback collect accepts [app] [profile]')
    }
    if (from !== undefined && since !== undefined) {
      throw new CordisXCliParseError('conflicting-options', '--from and --since cannot be combined')
    }
    if (until !== undefined && from === undefined && since === undefined) {
      throw new CordisXCliParseError('conflicting-options', '--until requires --from or --since')
    }
    if (format !== undefined) {
      throw new CordisXCliParseError('unsupported-option', '--format is only valid with feedback export')
    }
    return {
      action: 'feedback',
      feedbackAction: action,
      json,
      ...(positionals[0] === undefined ? {} : { app: feedbackId('app', positionals[0]) }),
      ...(positionals[1] === undefined ? {} : { profile: feedbackId('profile', positionals[1]) }),
      ...(since === undefined ? {} : { since }),
      ...(from === undefined ? {} : { from }),
      ...(until === undefined ? {} : { until }),
      ...(launch === undefined ? {} : { launch }),
      ...(descriptionFile === undefined ? {} : { descriptionFile }),
      ...(output === undefined ? {} : { output }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(recent ? { recent: true as const } : {}),
    }
  }
  if (positionals.length !== 1) {
    throw new CordisXCliParseError('unexpected-positional', `feedback ${action} requires exactly one path`)
  }
  if (
    recent || since !== undefined || from !== undefined || until !== undefined || launch !== undefined
    || descriptionFile !== undefined || maxBytes !== undefined
  ) {
    throw new CordisXCliParseError('unsupported-option', `selection options are only valid with feedback collect`)
  }
  if (action === 'inspect' && (output !== undefined || format !== undefined)) {
    throw new CordisXCliParseError('unsupported-option', '--output and --format are only valid with feedback export')
  }
  const input = positionals[0]!
  return {
    action: 'feedback',
    feedbackAction: action,
    json,
    input,
    ...(output === undefined ? {} : { output }),
    ...(format === undefined ? {} : { format }),
  }
}

/**
 * Parse arguments following the `cordisx` executable name.
 *
 * The first `--` is a hard boundary. Every later token is returned unchanged
 * in `hostArgs` and is never interpreted as a CordisX option.
 */
export function parseCordisXCli(argv: readonly string[]): CordisXCliInvocation {
  const mode = normalizeStartMode(argv)
  argv = mode.argv
  if (argv[0] === 'app' && argv[1] === 'refresh-shortcut') return parseRefreshShortcut(argv.slice(2), PROFILE_ID)
  if (argv[0] === 'cli') return parseTerminalCli(argv)
  if (argv[0] === 'model') return parseModelExport(argv)
  if (argv[0] === 'feedback') return parseFeedbackCli(argv)
  if (argv[0] === 'plugin' || argv[0] === 'source') return parseManagementCli(argv)
  const boundary = argv.indexOf('--')
  const cordisArgs = boundary === -1 ? argv : argv.slice(0, boundary)
  const hostArgs = boundary === -1 ? [] : argv.slice(boundary + 1)
  const { options, positionals } = parseCordisXOptions(cordisArgs)

  if (options.help || positionals[0] === 'help') return { action: 'help' }

  if (
    mode.service && (boundary !== -1 || options.attach || options.system || options.isolated
      || options.profileDir !== undefined || options.executable !== undefined || options.debugPort !== undefined
      || options.provider !== undefined || options.service !== undefined || options.model !== undefined
      || options.onlineDevtools || options.dryRun || options.createShortcut || options.dataMode !== undefined)
  ) {
    throw new CordisXCliParseError('unsupported-option', 'Service mode does not accept App or Agent launch options')
  }
  const first = positionals[0]
  const hasCommandPrefix = first !== undefined && COMMANDS.has(first)
  // The bare command (including its optional app/profile) is intentionally the
  // idempotent background default. `run` is the foreground escape hatch.
  const action: CordisXCliAction = hasCommandPrefix ? first as CordisXCliAction : 'start'
  if (options.webDevelopmentConfig !== undefined && (action !== 'start' || !mode.service)) {
    throw new CordisXCliParseError('unsupported-option', '--web-dev-config requires start --mode service')
  }
  if (options.dryRun && (action === 'restart' || action === 'stop')) {
    throw new CordisXCliParseError('unsupported-option', '--dry-run does not support restart or stop')
  }
  if (options.thread !== undefined && (action !== 'logs' || options.follow || hostArgs.length > 0)) {
    throw new CordisXCliParseError(
      'unsupported-option',
      '--thread supports cordisx logs without --follow or Host arguments',
    )
  }
  const selectedApp = positionals[hasCommandPrefix ? 1 : 0]
  if (options.service !== undefined || options.model !== undefined) {
    if (!['start', 'run', 'restart'].includes(action)) {
      throw new CordisXCliParseError('unsupported-option', '--service/--model require start or run')
    }
    if (options.provider !== undefined) {
      throw new CordisXCliParseError('conflicting-options', '--provider and --service cannot be combined')
    }
    if (selectedApp === 'dsh') {
      throw new CordisXCliParseError(
        'unsupported-option',
        'DeepSeek Harness Desktop manages its model services in the App',
      )
    }
    if (selectedApp === 'agy' && options.model !== undefined && options.service === undefined) {
      throw new CordisXCliParseError('conflicting-options', '--model requires --service when launching Antigravity')
    }
    if (selectedApp !== 'agy' && (options.service === undefined) !== (options.model === undefined)) {
      throw new CordisXCliParseError('conflicting-options', '--service and --model must be selected together')
    }
  }
  if (
    options.createShortcut
    && (action !== 'start' || options.attach || options.system || options.dryRun || options.debugPort !== undefined
      || options.onlineDevtools)
  ) {
    throw new CordisXCliParseError(
      'unsupported-option',
      '--create-shortcut supports ordinary start only, without attach/system/dry-run/debug options',
    )
  }
  if (action === 'app' || action === 'setup' || action === 'config' || action === 'doctor') {
    const subcommand = action === 'app' ? positionals[1] : undefined
    if (
      positionals.length > (action === 'app' ? 2 : 1)
      || (subcommand !== undefined && subcommand !== 'check' && subcommand !== 'update')
    ) {
      throw new CordisXCliParseError(
        'unexpected-positional',
        action === 'app'
          ? 'cordisx app accepts only check, update, or refresh-shortcut'
          : `cordisx ${action} does not accept positional arguments`,
      )
    }
    if (hostArgs.length > 0) {
      throw new CordisXCliParseError(
        'unexpected-host-arguments',
        `cordisx ${action} does not accept host arguments after --`,
      )
    }
    assertNoOptions(options, action)
    return action === 'app'
      ? { action, ...(subcommand ? { subcommand: subcommand as 'check' | 'update' } : {}) }
      : { action }
  }

  if (action === 'dev') {
    if (positionals.length > 2) {
      throw new CordisXCliParseError(
        'unexpected-positional',
        'cordisx dev accepts at most one plugin path',
      )
    }
    assertLauncherOptionCompatibility(options)
    if (options.attach && hostArgs.length > 0) {
      throw new CordisXCliParseError(
        'unexpected-host-arguments',
        '--attach does not launch a host and cannot accept host arguments',
      )
    }
    if (options.dataMode !== undefined) {
      throw new CordisXCliParseError('unsupported-option', '--data is not valid with cordisx dev')
    }
    if (positionals[1] !== undefined && options.configPath !== undefined) {
      throw new CordisXCliParseError(
        'conflicting-options',
        'cordisx dev accepts either a plugin path or --config, not both',
      )
    }
    if (options.writeConfig && options.configPath === undefined) {
      throw new CordisXCliParseError('unsupported-option', '--write-config requires cordisx dev --config <path>')
    }
    return {
      action: 'dev',
      ...(positionals[1] === undefined ? {} : { pluginPath: positionals[1] }),
      ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
      options: launcherOptions(options),
      hostArgs,
    }
  }
  if (options.workScopeGuard !== undefined) {
    throw new CordisXCliParseError('unsupported-option', '--work-scope-guard is only valid with cordisx dev')
  }

  assertLauncherOptionCompatibility(options)
  if (options.writeConfig) {
    throw new CordisXCliParseError(
      'unsupported-option',
      '--write-config is only valid with cordisx dev --config <path>',
    )
  }
  if (options.configPath !== undefined) {
    throw new CordisXCliParseError('unsupported-option', '--config is only valid with cordisx dev')
  }
  if (options.isolated) {
    throw new CordisXCliParseError(
      'unsupported-option',
      '--isolated is only valid with cordisx dev; use --data host-isolated for a separate Host root',
    )
  }
  if (options.recoverStartup && action !== 'start' && action !== 'stop' && action !== 'restart') {
    throw new CordisXCliParseError(
      'unsupported-option',
      `--recover-startup is not valid with cordisx ${action}`,
    )
  }
  if (positionals.length > (hasCommandPrefix ? 3 : 2)) {
    throw new CordisXCliParseError(
      'unexpected-positional',
      `cordisx ${action} accepts at most two positional arguments: [app] [profile]`,
    )
  }
  const commandOffset = hasCommandPrefix ? 1 : 0
  const profile = positionals[commandOffset + 1]
  const app = positionals[commandOffset]
  if (options.service && app !== undefined && app !== 'codex' && app !== 'agy') {
    throw new CordisXCliParseError(
      'unsupported-option',
      '--service App launch supports codex and agy',
    )
  }
  if (app !== undefined && !PROFILE_ID.test(app)) {
    throw new CordisXCliParseError(
      'invalid-option-value',
      'app must match [a-z0-9][a-z0-9._-]{0,63}',
    )
  }
  if (profile !== undefined && !PROFILE_ID.test(profile)) {
    throw new CordisXCliParseError(
      'invalid-option-value',
      'profile must match [a-z0-9][a-z0-9._-]{0,63}',
    )
  }
  if (options.attach && profile !== undefined) {
    throw new CordisXCliParseError(
      'conflicting-options',
      '--attach cannot select a named profile',
    )
  }
  if (options.attach && hostArgs.length > 0) {
    throw new CordisXCliParseError(
      'unexpected-host-arguments',
      '--attach does not launch a host and cannot accept host arguments',
    )
  }
  return {
    action: action as 'launch' | 'run' | 'start' | 'status' | 'logs' | 'stop' | 'restart',
    ...(mode.service ? { mode: 'service' as const } : {}),
    ...(mode.clientOnly ? { clientOnly: true as const } : {}),
    ...(app === undefined ? {} : { app }),
    ...(profile === undefined ? {} : { profile }),
    ...(options.dataMode === undefined ? {} : { dataMode: options.dataMode }),
    options: launcherOptions(options),
    hostArgs,
    ...(options.follow ? { follow: true as const } : {}),
    ...(options.thread === undefined ? {} : { thread: options.thread }),
    ...(options.recoverStartup ? { recoverStartup: true as const } : {}),
    ...(options.createShortcut ? { createShortcut: true as const } : {}),
    ...(options.webDevelopmentConfig === undefined ? {} : { webDevelopmentConfig: options.webDevelopmentConfig }),
  }
}
