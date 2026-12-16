import {
  createManagerApiClient,
  isValidPaneControlScope,
  type ManagerApiClientOptions,
  ManagerApiHttpError,
  PANE_CONTROL_COMMANDS_PATH,
  PANE_CONTROL_STATE_PATH,
  type PaneCommandDispatchResponse,
  type PaneControlCommandInput,
  type PaneControlScope,
  type PaneStateQueryResponse,
  resolveDefaultConversationId,
} from '../pane-control/index.js'
import type { CordisXCliRuntime } from './run-runtime.js'

export const PANE_COMMAND_HELP = `Usage:
  cordisx pane open --type <browser-cdp|desktop-cua|mobile-adb|side-conversation|...> [options]
  cordisx pane focus <paneId> [--conversation <id>] [--manager <url>] [--api-key <key>] [--json]
  cordisx pane update <paneId> [--conversation <id>] [--url <url>] [--title <title>] [--node <nodeId>] [--params <json>] [--pin] [--scope conversation|global] [--manager <url>] [--api-key <key>] [--json]
  cordisx pane close <paneId> [--conversation <id>] [--manager <url>] [--api-key <key>] [--json]
  cordisx pane list [--conversation <id>] [--all] [--manager <url>] [--api-key <key>] [--json]

Open Options:
  --type <paneType>          Required pane type (browser-cdp, desktop-cua, mobile-adb, side-conversation, or plugin type)
  --conversation <id>        Target conversation ID (defaults to CORDISX_CONVERSATION_ID or CORDISX_THREAD_ID)
  --node <nodeId>            Target Mesh node ID (e.g. local or remote Mac/server node)
  --url <url>                Initial URL (e.g. for browser-cdp)
  --profile <id>             Browser profile ID (for browser-cdp)
  --session <sessionId>      Active browser CDP session ID (for browser-cdp)
  --app <name>               Desktop application name (for desktop-cua)
  --window <title>           Desktop window title (for desktop-cua)
  --device <serial>          Mobile device serial / ID (for mobile-adb)
  --thread <id>              Target thread ID (for side-conversation)
  --title <title>            Custom sidebar tab title
  --params <json>            Additional JSON object merged into pane params
  --pin                      Pin tab across conversations (sets scope=global)
  --scope <conversation|global>
  --manager <url>            Override CordisX Manager base URL (or CORDISX_MANAGER_ORIGIN)
  --api-key <key>            Use a CordisX API key (or CORDISX_API_KEY)
  --json                     Print machine-readable JSON output`

export class CordisXPaneCommandError extends Error {
  readonly code: string
  readonly reported: boolean
  readonly exitCode: number

  constructor(
    message: string,
    options: { readonly code?: string; readonly reported?: boolean; readonly exitCode?: number } = {},
  ) {
    super(message)
    this.name = 'CordisXPaneCommandError'
    this.code = options.code ?? 'pane-command-failed'
    this.reported = options.reported ?? false
    this.exitCode = options.exitCode ?? 1
  }
}

export interface ExecutePaneCommandOptions extends ManagerApiClientOptions {}

function nextArgValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new CordisXPaneCommandError(`Missing value for ${flag}`, { code: 'invalid-request' })
  }
  return value
}

function parseJsonObjectFlag(raw: string, flag: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${flag} must be a JSON object`)
    }
    return { ...(parsed as Record<string, unknown>) }
  } catch (error) {
    throw new CordisXPaneCommandError(
      `Invalid JSON for ${flag}: ${error instanceof Error ? error.message : String(error)}`,
      { code: 'invalid-request' },
    )
  }
}

function formatDispatchText(result: PaneCommandDispatchResponse): string {
  const cmd = result.command
  const target = cmd.action === 'open'
    ? `type=${cmd.type ?? 'unknown'}`
    : `paneId=${cmd.paneId ?? 'unknown'}`
  const conv = cmd.conversationId ? ` conversation=${cmd.conversationId}` : ''
  const node = cmd.targetNodeId ? ` node=${cmd.targetNodeId}` : ''
  return `[pane] ${cmd.action} ${target}${conv}${node} (commandId=${result.commandId}, delivered=${result.deliveredClients})`
}

function formatListText(state: PaneStateQueryResponse): string {
  const lines: string[] = []
  const headerConv = state.conversationId ? ` for conversation ${state.conversationId}` : ''
  lines.push(`Open panes${headerConv} (${state.panes.length} tabs, ${state.connectedClients} connected clients):`)
  if (state.panes.length === 0) {
    lines.push('  (no open panes synced)')
    return lines.join('\n')
  }
  for (const pane of state.panes) {
    const flags: string[] = []
    if (pane.active) flags.push('active')
    if (pane.pinned || pane.scope === 'global') flags.push('pinned')
    const badge = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
    const title = pane.title ? ` "${pane.title}"` : ''
    const node = pane.targetNodeId ? ` node=${pane.targetNodeId}` : ''
    const conv = pane.conversationId ? ` conv=${pane.conversationId}` : ''
    lines.push(`  - ${pane.paneId} (${pane.type})${title}${badge}${node}${conv}`)
  }
  return lines.join('\n')
}

export async function executePaneCommand(
  argv: readonly string[],
  options: ExecutePaneCommandOptions = {},
): Promise<{ readonly output: string }> {
  const env = options.env ?? process.env
  const subcommand = argv[0]

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { output: PANE_COMMAND_HELP }
  }

  const validSubcommands = new Set(['open', 'focus', 'update', 'close', 'list'])
  if (!validSubcommands.has(subcommand)) {
    throw new CordisXPaneCommandError(
      `Unknown pane subcommand: "${subcommand}" (expected open, focus, update, close, or list)`,
      { code: 'invalid-request' },
    )
  }

  let jsonOut = false
  let paneType: string | undefined
  let conversationFlag: string | undefined
  let nodeId: string | undefined
  let urlFlag: string | undefined
  let browserProfileId: string | undefined
  let sessionIdFlag: string | undefined
  let appName: string | undefined
  let windowTitle: string | undefined
  let deviceSerial: string | undefined
  let threadId: string | undefined
  let title: string | undefined
  let paramsJson: string | undefined
  let scopeRaw: string | undefined
  let pinFlag = false
  let allFlag = false
  let paneIdFlag: string | undefined
  let managerOrigin = options.managerOrigin
  let apiKey = options.apiKey
  let cordisxProfileId = options.profileId
  const positionals: string[] = []

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      return { output: PANE_COMMAND_HELP }
    }
    if (arg === '--json') {
      jsonOut = true
    } else if (arg === '--pin') {
      pinFlag = true
    } else if (arg === '--all') {
      allFlag = true
    } else if (arg === '--type') {
      paneType = nextArgValue(argv, i, '--type')
      i += 1
    } else if (arg === '--conversation' || arg === '--conv') {
      conversationFlag = nextArgValue(argv, i, arg)
      i += 1
    } else if (arg === '--pane' || arg === '--pane-id') {
      paneIdFlag = nextArgValue(argv, i, arg)
      i += 1
    } else if (arg === '--node') {
      nodeId = nextArgValue(argv, i, '--node')
      i += 1
    } else if (arg === '--url') {
      urlFlag = nextArgValue(argv, i, '--url')
      i += 1
    } else if (arg === '--profile') {
      browserProfileId = nextArgValue(argv, i, '--profile')
      i += 1
    } else if (arg === '--cordisx-profile') {
      cordisxProfileId = nextArgValue(argv, i, '--cordisx-profile')
      i += 1
    } else if (arg === '--session') {
      sessionIdFlag = nextArgValue(argv, i, '--session')
      i += 1
    } else if (arg === '--app') {
      appName = nextArgValue(argv, i, '--app')
      i += 1
    } else if (arg === '--window') {
      windowTitle = nextArgValue(argv, i, '--window')
      i += 1
    } else if (arg === '--device') {
      deviceSerial = nextArgValue(argv, i, '--device')
      i += 1
    } else if (arg === '--thread') {
      threadId = nextArgValue(argv, i, '--thread')
      i += 1
    } else if (arg === '--title') {
      title = nextArgValue(argv, i, '--title')
      i += 1
    } else if (arg === '--params') {
      paramsJson = nextArgValue(argv, i, '--params')
      i += 1
    } else if (arg === '--scope') {
      scopeRaw = nextArgValue(argv, i, '--scope')
      i += 1
    } else if (arg === '--manager' || arg === '--endpoint') {
      managerOrigin = nextArgValue(argv, i, arg)
      i += 1
    } else if (arg === '--api-key') {
      apiKey = nextArgValue(argv, i, '--api-key')
      i += 1
    } else if (arg.startsWith('--')) {
      throw new CordisXPaneCommandError(`Unknown option: ${arg}`, { code: 'invalid-request' })
    } else {
      positionals.push(arg)
    }
  }

  let scope: PaneControlScope | undefined
  if (scopeRaw !== undefined) {
    if (!isValidPaneControlScope(scopeRaw)) {
      throw new CordisXPaneCommandError(
        `Invalid --scope "${scopeRaw}" (expected "conversation" or "global")`,
        { code: 'invalid-request' },
      )
    }
    scope = scopeRaw
  } else if (pinFlag) {
    scope = 'global'
  }

  const conversationId = allFlag ? undefined : resolveDefaultConversationId(conversationFlag, env)
  const client = await createManagerApiClient({
    ...options,
    env,
    ...(cordisxProfileId !== undefined ? { profileId: cordisxProfileId } : {}),
    ...(managerOrigin !== undefined ? { managerOrigin } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  })

  try {
    if (subcommand === 'list') {
      const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''
      const state = await client.request<PaneStateQueryResponse>({
        method: 'GET',
        pathname: `${PANE_CONTROL_STATE_PATH}${qs}`,
      })
      return { output: jsonOut ? JSON.stringify(state, null, 2) : formatListText(state) }
    }

    let payload: PaneControlCommandInput
    if (subcommand === 'open') {
      const resolvedType = paneType ?? positionals[0]
      if (!resolvedType) {
        throw new CordisXPaneCommandError(
          'Missing --type for `cordisx pane open` (e.g. browser-cdp, desktop-cua, mobile-adb, side-conversation)',
          { code: 'invalid-request' },
        )
      }
      const params: Record<string, unknown> = paramsJson ? parseJsonObjectFlag(paramsJson, '--params') : {}
      if (urlFlag !== undefined) params.url = urlFlag
      if (browserProfileId !== undefined) params.profileId = browserProfileId
      if (sessionIdFlag !== undefined) params.sessionId = sessionIdFlag
      if (appName !== undefined) params.appName = appName
      if (windowTitle !== undefined) params.windowTitle = windowTitle
      if (deviceSerial !== undefined) params.deviceSerial = deviceSerial
      if (threadId !== undefined) params.threadId = threadId

      payload = {
        action: 'open',
        type: resolvedType,
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(paneIdFlag !== undefined ? { paneId: paneIdFlag } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(nodeId !== undefined ? { targetNodeId: nodeId } : {}),
        ...(Object.keys(params).length > 0 ? { params } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(pinFlag ? { pin: true } : {}),
      }
    } else {
      const paneId = paneIdFlag ?? positionals[0]
      if (!paneId) {
        throw new CordisXPaneCommandError(`\`cordisx pane ${subcommand} <paneId>\` requires a paneId`, {
          code: 'invalid-request',
        })
      }
      if (subcommand === 'focus' || subcommand === 'close') {
        payload = {
          action: subcommand,
          paneId,
          ...(conversationId !== undefined ? { conversationId } : {}),
        }
      } else {
        const params: Record<string, unknown> = paramsJson ? parseJsonObjectFlag(paramsJson, '--params') : {}
        if (urlFlag !== undefined) params.url = urlFlag
        if (browserProfileId !== undefined) params.profileId = browserProfileId
        if (sessionIdFlag !== undefined) params.sessionId = sessionIdFlag
        if (appName !== undefined) params.appName = appName
        if (windowTitle !== undefined) params.windowTitle = windowTitle
        if (deviceSerial !== undefined) params.deviceSerial = deviceSerial
        if (threadId !== undefined) params.threadId = threadId

        payload = {
          action: 'update',
          paneId,
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(nodeId !== undefined ? { targetNodeId: nodeId } : {}),
          ...(Object.keys(params).length > 0 ? { params } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(pinFlag ? { pin: true } : {}),
        }
      }
    }

    const result = await client.request<PaneCommandDispatchResponse>({
      method: 'POST',
      pathname: PANE_CONTROL_COMMANDS_PATH,
      body: payload as unknown as Record<string, unknown>,
    })
    return { output: jsonOut ? JSON.stringify(result, null, 2) : formatDispatchText(result) }
  } catch (error) {
    if (error instanceof CordisXPaneCommandError) throw error
    if (error instanceof ManagerApiHttpError) {
      throw new CordisXPaneCommandError(error.message, { code: error.code })
    }
    throw new CordisXPaneCommandError(error instanceof Error ? error.message : String(error))
  }
}

export async function runPaneCommand(
  argv: readonly string[],
  runtime: CordisXCliRuntime = {},
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  const jsonOut = argv.includes('--json')
  try {
    const result = await executePaneCommand(argv, {
      ...(runtime.env !== undefined ? { env: runtime.env } : {}),
      ...(runtime.homedir !== undefined ? { homedir: runtime.homedir } : {}),
    })
    stdout(result.output)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof CordisXPaneCommandError ? error.code : 'pane-command-failed'
    if (jsonOut) {
      stdout(JSON.stringify({ ok: false, error: { code, message } }))
    } else {
      console.error(`[cordisx pane] ${message}`)
    }
    throw new CordisXPaneCommandError(message, { code, reported: true })
  }
}
