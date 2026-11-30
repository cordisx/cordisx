import { CordisXCliParseError } from './parse-error.js'
import { CORDISX_RUNTIMES, type CordisXRuntime, isCordisXRuntime } from '../config/default-runtime.js'

export const TERMINAL_CLIENTS = CORDISX_RUNTIMES
export type TerminalClient = CordisXRuntime

export function isTerminalClient(value: unknown): value is TerminalClient {
  return isCordisXRuntime(value)
}

export interface TerminalInvocation {
  readonly action: 'terminal'
  readonly client?: TerminalClient
  readonly help: boolean
  readonly list: boolean
  readonly showDefaultRuntime?: true
  readonly setDefaultRuntime?: TerminalClient
  readonly profile?: string
  readonly ownerApp?: string
  readonly service?: string
  readonly model?: string
  readonly instructionsFile?: string
  readonly executable?: string
  readonly codexArgs: readonly string[]
}
export const TERMINAL_HELP = `Usage:
  cordisx start --mode cli [codex|claude-code|agy|dsh] [-s SERVICE -m MODEL] [-- client-arguments...]
  cordisx cli --set-default-runtime <codex|claude-code|agy|dsh>
  cordisx cli --show-default-runtime
  cordisx cli [codex|claude-code|agy|dsh] --list [--profile ID]
  cordisx cli --service PROVIDER --model MODEL [options] [-- client-arguments...]
  cordisx cli [--instructions-file PATH] [-- client-arguments...]

Options:
  -M, --mode cli           start: run the original terminal client
  --set-default-runtime ID Set the default runtime for this CordisX home
  --show-default-runtime   Show the default runtime
  --profile ID             Existing CordisX Codex profile
  --owner-app ID           Require this configured App namespace to own the selected profile
  -s, --service PROVIDER   Shared model service or live plugin provider ID
  -m, --model MODEL       Exact model ID for the selected service
  --instructions-file PATH Replace supported client instructions for this invocation
  --codex-executable PATH  Codex CLI executable (default: codex on PATH)
  --executable PATH        Selected CLI executable
  --list                   Print the live services/models as JSON; starts no CLI/App
  -h, --help               Show this help

The selected native CLI runs with inherited stdio. An explicit runtime overrides
the saved default for this launch; without a saved default it is Codex. New
Channel bindings inherit it unless the Channel selects a runtime. Existing
bindings retain their runtime. Arguments after -- belong
to the selected CLI. --profile above selects CordisX; a native --profile goes after --.
For DeepSeek Harness service selection use the headless or acp profile after --.
Antigravity ACP service selection requires the Gemini protocol.
Plugin and Manager-managed services reuse the existing Host and login; no App
is started, stopped or restarted. Shared model-service declarations work without
a running Host. Protocol and model compatibility are checked before startup.
Declared MCP servers are synchronized for Codex and Claude Code. Instructions
apply only to supported invocations; behavior on an existing thread depends on
the selected client and version.`

export function parseTerminalCli(argv: readonly string[]): TerminalInvocation {
  const boundary = argv.indexOf('--')
  const options = boundary < 0 ? argv.slice(1) : argv.slice(1, boundary)
  const codexArgs = boundary < 0 ? [] : argv.slice(boundary + 1)
  const flags = new Set(['--list', '--help', '-h', '--show-default-runtime'])
  const values = new Set([
    '--profile',
    '--owner-app',
    '--service',
    '--model',
    '--instructions-file',
    '--codex-executable',
    '--set-default-runtime',
  ])
  const aliases = new Map([['-s', '--service'], ['-m', '--model'], ['--executable', '--codex-executable']])
  const positionals: string[] = []
  const seen = new Map<string, string>()
  for (let i = 0; i < options.length; i++) {
    const token = options[i]!
    const equal = token.indexOf('=')
    if (!token.startsWith('-')) {
      positionals.push(token)
      continue
    }
    const rawKey = equal < 0 ? token : token.slice(0, equal)
    const key = aliases.get(rawKey) ?? rawKey
    if (!flags.has(key) && !values.has(key)) {
      throw new CordisXCliParseError('unknown-option', `Unknown CLI option ${key}; pass client arguments after --`)
    }
    if (seen.has(key)) throw new CordisXCliParseError('duplicate-option', `${key} may only be specified once`)
    if (flags.has(key)) {
      if (equal >= 0) throw new CordisXCliParseError('invalid-option-value', `${key} accepts no value`)
      seen.set(key, '')
      continue
    }
    const value = equal < 0 ? options[++i] : token.slice(equal + 1)
    if (!value || value.startsWith('-') || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new CordisXCliParseError('invalid-option-value', `${key} requires a valid value`)
    }
    seen.set(key, value)
  }
  const profile = seen.get('--profile'), service = seen.get('--service'), model = seen.get('--model')
  const ownerApp = seen.get('--owner-app')
  const instructionsFile = seen.get('--instructions-file'), executable = seen.get('--codex-executable')
  const help = seen.has('--help') || seen.has('-h'), list = seen.has('--list')
  const client = positionals[0]
  if (client !== undefined && !isTerminalClient(client) || positionals.length > 1) {
    throw new CordisXCliParseError(
      'unexpected-positional',
      'CLI client must be codex, claude-code, agy, or dsh; use --profile for CordisX profile',
    )
  }
  const setDefaultRuntime = seen.get('--set-default-runtime')
  const showDefaultRuntime = seen.has('--show-default-runtime')
  if (setDefaultRuntime !== undefined && !isTerminalClient(setDefaultRuntime)) {
    throw new CordisXCliParseError(
      'invalid-option-value',
      'CLI default runtime must be codex, claude-code, agy, or dsh',
    )
  }
  if ((setDefaultRuntime !== undefined || showDefaultRuntime) && (seen.size !== 1 || client || codexArgs.length)) {
    throw new CordisXCliParseError('conflicting-options', 'CLI default runtime management accepts no other arguments')
  }
  if (profile !== undefined && !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(profile)) {
    throw new CordisXCliParseError('invalid-option-value', 'Invalid CordisX profile ID')
  }
  if (ownerApp !== undefined && !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(ownerApp)) {
    throw new CordisXCliParseError('invalid-option-value', 'Invalid CordisX owner app ID')
  }
  if (!help && (service === undefined) !== (model === undefined)) {
    throw new CordisXCliParseError('conflicting-options', '--service and --model must be selected together')
  }
  if (!help && ownerApp !== undefined && !list && service === undefined) {
    throw new CordisXCliParseError('conflicting-options', '--owner-app requires --list or --service')
  }
  if (list && (service || model || instructionsFile || executable || codexArgs.length)) {
    throw new CordisXCliParseError('conflicting-options', '--list accepts only --profile and --owner-app')
  }
  return {
    action: 'terminal',
    help,
    list,
    codexArgs,
    ...(client === undefined ? {} : { client: client as TerminalClient }),
    ...(setDefaultRuntime === undefined ? {} : { setDefaultRuntime: setDefaultRuntime as TerminalClient }),
    ...(showDefaultRuntime ? { showDefaultRuntime: true as const } : {}),
    ...(profile === undefined ? {} : { profile }),
    ...(ownerApp === undefined ? {} : { ownerApp }),
    ...(service === undefined ? {} : { service }),
    ...(model === undefined ? {} : { model }),
    ...(instructionsFile === undefined ? {} : { instructionsFile }),
    ...(executable === undefined ? {} : { executable }),
  }
}
