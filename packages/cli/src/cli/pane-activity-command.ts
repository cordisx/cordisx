import path from 'node:path'
import { resolveHomeConfigPath } from '../config/home-config.js'
import {
  type PaneActivityEvent,
  PaneObservabilityService,
  type PaneRecordingManifest,
} from '../pane-observability/index.js'

/** Single-line, zero-bloat discovery hint for agent runtime/skill guidance. */
export const PANE_ACTIVITY_AGENT_DISCOVERY_HINT =
  'On-demand sidebar UI telemetry: run `cordisx pane-activity summary` (or `tail` / `list` / `recordings`, auto-scoped to `CORDISX_CONVERSATION_ID`/`CORDISX_THREAD_ID`, or pass `--all` / `--since 15m`) whenever you need to see what the user clicked, viewed, or annotated in CordisX panes.'

export const PANE_ACTIVITY_HELP = `Usage:
  cordisx pane-activity list [--conversation <id> | --all] [--pane-type <type>] [--pane-id <id>] [--since <iso|5m|15m|1h>] [--limit <n>] [--json]
  cordisx pane-activity tail [--conversation <id> | --all] [--pane-type <type>] [--pane-id <id>] [--since <iso|5m|15m|1h>] [--limit <n>] [--json]
  cordisx pane-activity summary [--conversation <id> | --all] [--pane-type <type>] [--pane-id <id>] [--since <iso|5m|15m|1h>] [--limit <n>] [--json]
  cordisx pane-activity recordings [--conversation <id> | --all] [--pane-type <type>] [--pane-id <id>] [--limit <n>] [--json]
  cordisx pane-activity config [--account <id>] [--json]

Notes:
  - When --conversation is omitted and --all is not set, defaults to $CORDISX_CONVERSATION_ID or $CORDISX_THREAD_ID if present.
  - --since accepts ISO-8601 timestamps or relative durations such as 5m, 15m, 1h, 24h, 7d.`

export interface PaneActivityCommandResult {
  readonly output: string
}

interface ParsedPaneActivityFlags {
  readonly conversationId?: string | undefined
  readonly all: boolean
  readonly paneType?: string | undefined
  readonly paneId?: string | undefined
  readonly since?: string | undefined
  readonly limit?: number | undefined
  readonly accountId?: string | undefined
  readonly homeDir?: string | undefined
  readonly json: boolean
}

function parseFlags(args: readonly string[], env: NodeJS.ProcessEnv): ParsedPaneActivityFlags {
  let conversationId: string | undefined
  let all = false
  let paneType: string | undefined
  let paneId: string | undefined
  let since: string | undefined
  let limit: number | undefined
  let accountId: string | undefined
  let homeDir: string | undefined
  let json = false

  const takeValue = (index: number, flag: string): string => {
    const value = args[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return value
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--json') {
      json = true
    } else if (arg === '--all') {
      all = true
    } else if (arg === '--conversation' || arg === '-c') {
      conversationId = takeValue(i, arg)
      i += 1
    } else if (arg.startsWith('--conversation=')) {
      conversationId = arg.slice('--conversation='.length)
    } else if (arg === '--pane-type') {
      paneType = takeValue(i, arg)
      i += 1
    } else if (arg.startsWith('--pane-type=')) {
      paneType = arg.slice('--pane-type='.length)
    } else if (arg === '--pane-id') {
      paneId = takeValue(i, arg)
      i += 1
    } else if (arg.startsWith('--pane-id=')) {
      paneId = arg.slice('--pane-id='.length)
    } else if (arg === '--since') {
      since = takeValue(i, arg)
      i += 1
    } else if (arg.startsWith('--since=')) {
      since = arg.slice('--since='.length)
    } else if (arg === '--limit' || arg === '-n') {
      const raw = takeValue(i, arg)
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value: ${raw}`)
      }
      limit = parsed
      i += 1
    } else if (arg.startsWith('--limit=')) {
      const raw = arg.slice('--limit='.length)
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value: ${raw}`)
      }
      limit = parsed
    } else if (arg === '--account') {
      accountId = takeValue(i, arg)
      i += 1
    } else if (arg.startsWith('--account=')) {
      accountId = arg.slice('--account='.length)
    } else if (arg === '--home') {
      homeDir = takeValue(i, arg)
      i += 1
    } else if (arg.startsWith('--home=')) {
      homeDir = arg.slice('--home='.length)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  // Auto-default `--conversation` from ambient agent turn env vars unless `--all` is explicitly requested.
  const effectiveConversationId = all
    ? undefined
    : conversationId?.trim()
      || env.CORDISX_CONVERSATION_ID?.trim()
      || env.CORDISX_THREAD_ID?.trim()
      || undefined

  return {
    conversationId: effectiveConversationId,
    all,
    paneType: paneType?.trim() || undefined,
    paneId: paneId?.trim() || undefined,
    since: since?.trim() || undefined,
    limit,
    accountId: accountId?.trim() || undefined,
    homeDir: homeDir?.trim() || undefined,
    json,
  }
}

function formatEventLine(event: PaneActivityEvent): string {
  const scope = `${event.paneType}/${event.paneId}`
  const conv = event.conversationId ? ` [conv:${event.conversationId}]` : ''
  const target = event.targetLabel
    ? ` target="${event.targetLabel}"`
    : event.selector
    ? ` selector="${event.selector}"`
    : ''
  const url = event.url ? ` url=${event.url}` : ''
  const rec = event.recordingId ? ` rec=${event.recordingId}` : ''
  return `${event.ts} ${scope}${conv} ${event.action}: ${event.summary}${target}${url}${rec}`
}

function formatRecordingLine(rec: PaneRecordingManifest): string {
  const conv = rec.conversationId ? ` conv=${rec.conversationId}` : ''
  const kb = (rec.totalBytes / 1024).toFixed(1)
  const target = rec.videoPath ?? rec.framesDir
  return `${rec.startedAt} ${rec.id} [${rec.status}] ${rec.paneType}/${rec.paneId}${conv} frames=${rec.frameCount} format=${rec.format} size=${kb}KiB path=${target}`
}

/**
 * Execute `cordisx pane-activity list|tail|summary|recordings|config` against local CordisX storage.
 * Designed for direct one-call invocation by AI agents as well as human operators.
 */
export async function executePaneActivityCommand(
  argv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly homeDir?: string | undefined
  } = {},
): Promise<PaneActivityCommandResult> {
  const env = options.env ?? process.env
  const subcommand = argv[0]

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { output: PANE_ACTIVITY_HELP }
  }

  const flags = parseFlags(argv.slice(1), env)
  const homeDir = flags.homeDir
    ?? options.homeDir
    ?? path.dirname(resolveHomeConfigPath({ env }))
  const service = new PaneObservabilityService({ homeDir })

  if (subcommand === 'list' || subcommand === 'tail') {
    const defaultLimit = subcommand === 'tail' ? 20 : 50
    const result = await service.listEvents(
      {
        conversationId: flags.conversationId,
        paneType: flags.paneType,
        paneId: flags.paneId,
        since: flags.since,
        limit: flags.limit ?? defaultLimit,
      },
      flags.accountId,
    )
    if (flags.json) {
      return {
        output: JSON.stringify(
          {
            status: 'ok',
            conversationId: flags.conversationId ?? null,
            total: result.total,
            ...(result.sinceIso ? { sinceIso: result.sinceIso } : {}),
            events: result.events,
          },
          null,
          2,
        ),
      }
    }
    if (result.events.length === 0) {
      return {
        output: flags.conversationId
          ? `No pane activity events found for conversation "${flags.conversationId}".`
          : 'No pane activity events found.',
      }
    }
    return { output: result.events.map(formatEventLine).join('\n') }
  }

  if (subcommand === 'summary') {
    const summary = await service.summarizeEvents(
      {
        conversationId: flags.conversationId,
        paneType: flags.paneType,
        paneId: flags.paneId,
        since: flags.since,
        limit: flags.limit ?? 200,
      },
      flags.accountId,
    )
    if (flags.json) {
      return {
        output: JSON.stringify({ status: 'ok', summary }, null, 2),
      }
    }
    return { output: summary.markdown.trimEnd() }
  }

  if (subcommand === 'recordings') {
    const recordings = await service.listRecordings(
      {
        conversationId: flags.conversationId,
        paneType: flags.paneType,
        paneId: flags.paneId,
        limit: flags.limit ?? 50,
      },
      flags.accountId,
    )
    if (flags.json) {
      return {
        output: JSON.stringify(
          {
            status: 'ok',
            conversationId: flags.conversationId ?? null,
            recordings,
          },
          null,
          2,
        ),
      }
    }
    if (recordings.length === 0) {
      return { output: 'No pane recordings found.' }
    }
    return { output: recordings.map(formatRecordingLine).join('\n') }
  }

  if (subcommand === 'config') {
    const [snapshot, storageStats] = await Promise.all([
      service.resolveConfig(flags.accountId),
      service.getStorageStats(flags.accountId),
    ])
    if (flags.json) {
      return {
        output: JSON.stringify(
          {
            status: 'ok',
            ...snapshot,
            storageStats,
          },
          null,
          2,
        ),
      }
    }
    const lines = [
      `Namespace: ${snapshot.namespace}`,
      `Activity log: ${
        snapshot.config.activityLog.enabled ? 'enabled' : 'disabled'
      } (retention=${snapshot.config.activityLog.retentionDays}d, max=${snapshot.config.activityLog.maxStorageMb}MB, redact=${snapshot.config.activityLog.redactSensitiveInputs})`,
      `Recording: ${
        snapshot.config.recording.enabled ? 'enabled' : 'disabled'
      } (mode=${snapshot.config.recording.mode}, fps=${snapshot.config.recording.fps}, quality=${snapshot.config.recording.quality}, maxSegment=${snapshot.config.recording.maxSegmentMinutes}m, retention=${snapshot.config.recording.retentionDays}d)`,
      `Storage baseDir: ${snapshot.resolvedStorage.baseDir}`,
      `  Logs dir:       ${snapshot.resolvedStorage.logsDir} (${storageStats.logFileCount} files, ${
        (storageStats.logBytes / 1024).toFixed(1)
      } KiB)`,
      `  Recordings dir: ${snapshot.resolvedStorage.recordingsDir} (${storageStats.recordingCount} recordings, ${
        (storageStats.recordingBytes / 1024).toFixed(1)
      } KiB)`,
    ]
    return { output: lines.join('\n') }
  }

  throw new Error(`Unknown pane-activity subcommand "${subcommand}". Run "cordisx pane-activity help" for usage.`)
}

export async function runPaneActivityCommand(argv: readonly string[]): Promise<void> {
  const result = await executePaneActivityCommand(argv)
  console.log(result.output)
}
