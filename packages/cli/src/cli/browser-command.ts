import { pathToFileURL } from 'node:url'
import {
  createManagerApiClient,
  type ManagerApiClientOptions,
  ManagerApiHttpError,
  PANE_CONTROL_COMMANDS_PATH,
  type PaneCommandDispatchResponse,
  resolveDefaultConversationId,
} from '../pane-control/index.js'
import { discoverBrowserCdpPluginEntry } from './browser-cdp-runtime-loader.js'
import type { CordisXCliRuntime } from './run-runtime.js'

export const BROWSER_COMMAND_HELP = `Usage:
  cordisx browser discover [--probe-ports <csv>] [--manager <url>] [--api-key <key>] [--json]
  cordisx browser profiles [--manager <url>] [--api-key <key>] [--json]
  cordisx browser sessions [--manager <url>] [--api-key <key>] [--json]
  cordisx browser start [--profile <id>] [--mode auto-discover|manual-cdp|managed-launch] [--url <url>] [--node <nodeId>] [--discovered <endpointId>] [--open-pane] [--conversation <id>] [--title <title>] [--pin] [--manager <url>] [--api-key <key>] [--json]
  cordisx browser stop <sessionId> [--node <nodeId>] [--manager <url>] [--api-key <key>] [--json]

Manage CDP browser discovery, profiles, sessions, and live Conversations sidebar browser panes.
--conversation defaults to CORDISX_CONVERSATION_ID or CORDISX_THREAD_ID.`

export class CordisXBrowserCommandError extends Error {
  readonly code: string
  readonly reported: boolean
  readonly exitCode: number

  constructor(
    message: string,
    options: { readonly code?: string; readonly reported?: boolean; readonly exitCode?: number } = {},
  ) {
    super(message)
    this.name = 'CordisXBrowserCommandError'
    this.code = options.code ?? 'browser-command-failed'
    this.reported = options.reported ?? false
    this.exitCode = options.exitCode ?? 1
  }
}

export interface BrowserDiscoveredEndpointSummary {
  readonly id: string
  readonly browserName: string
  readonly browserVersion?: string
  readonly source: 'devtools-active-port' | 'port-probe'
  readonly label: string
  readonly targetCount: number
  readonly discoveredAt: string
}

export interface BrowserProfileSummary {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly mode: 'auto-discover' | 'manual-cdp' | 'managed-launch'
  readonly enabled: boolean
  readonly targetNodeId?: string
  readonly meshAccessLevel?: string
  readonly layer?: string
}

export interface BrowserSessionSummary {
  readonly sessionId: string
  readonly profileId?: string
  readonly profileName: string
  readonly mode: 'auto-discover' | 'manual-cdp' | 'managed-launch'
  readonly status: string
  readonly activeTargetId?: string
  readonly activeUrl?: string
  readonly activeTitle?: string
  readonly targetNodeId?: string
  readonly meshDeviceId?: string
  readonly browserVersion?: string
  readonly createdAt?: string
}

export interface ExecuteBrowserCommandOptions extends ManagerApiClientOptions {
  /** Optional local discovery fallback seam (primarily for tests when Manager is offline). */
  readonly localDiscover?: (options?: {
    readonly probePorts?: readonly number[]
  }) => Promise<readonly BrowserDiscoveredEndpointSummary[]>
}

const VALID_MODES = new Set(['auto-discover', 'manual-cdp', 'managed-launch'])

function nextArgValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new CordisXBrowserCommandError(`Missing value for ${flag}`, { code: 'invalid-request' })
  }
  return value
}

function parseProbePorts(csv: string): readonly number[] {
  const ports = csv
    .split(',')
    .map(part => Number.parseInt(part.trim(), 10))
    .filter(port => Number.isInteger(port) && port >= 1024 && port <= 65535)
  if (ports.length === 0) {
    throw new CordisXBrowserCommandError(
      `Invalid --probe-ports "${csv}" (expected comma-separated TCP ports between 1024 and 65535)`,
      { code: 'invalid-request' },
    )
  }
  return [...new Set(ports)]
}

async function fallbackLocalDiscover(
  options: {
    readonly homeDir?: string
    readonly profileId?: string
    readonly env?: NodeJS.ProcessEnv
    readonly probePorts?: readonly number[]
  },
): Promise<readonly BrowserDiscoveredEndpointSummary[]> {
  try {
    const discovered = await discoverBrowserCdpPluginEntry({
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.profileId ? { profileId: options.profileId } : {}),
      ...(options.env ? { env: options.env } : {}),
    })
    if (!discovered) return []
    const moduleHref = pathToFileURL(discovered.entryPath).href
    const mod = (await import(moduleHref)) as {
      discoverRunningChromeEndpoints?: (opts?: { readonly probePorts?: readonly number[] }) => Promise<
        readonly {
          readonly id: string
          readonly browserName: string
          readonly browserVersion?: string
          readonly source: 'devtools-active-port' | 'port-probe'
          readonly targetCount: number
          readonly discoveredAt: string
        }[]
      >
      toPublicDiscoveredEndpoint?: (endpoint: unknown) => BrowserDiscoveredEndpointSummary
    }
    if (typeof mod.discoverRunningChromeEndpoints !== 'function') return []
    const found = await mod.discoverRunningChromeEndpoints(
      options.probePorts ? { probePorts: options.probePorts } : undefined,
    )
    return found.map(ep =>
      typeof mod.toPublicDiscoveredEndpoint === 'function'
        ? mod.toPublicDiscoveredEndpoint(ep)
        : {
          id: ep.id,
          browserName: ep.browserName,
          ...(ep.browserVersion ? { browserVersion: ep.browserVersion } : {}),
          source: ep.source,
          label: ep.browserName,
          targetCount: ep.targetCount,
          discoveredAt: ep.discoveredAt,
        }
    )
  } catch {
    return []
  }
}

function formatDiscoverText(endpoints: readonly BrowserDiscoveredEndpointSummary[]): string {
  const lines = [`Discovered browsers (${endpoints.length}):`]
  if (endpoints.length === 0) {
    lines.push('  (none found; enable chrome://inspect/#remote-debugging or pass --probe-ports)')
    return lines.join('\n')
  }
  for (const ep of endpoints) {
    const ver = ep.browserVersion ? ` ${ep.browserVersion}` : ''
    lines.push(`  - ${ep.id} | ${ep.browserName}${ver} | source=${ep.source} | tabs=${ep.targetCount}`)
  }
  return lines.join('\n')
}

function formatProfilesText(profiles: readonly BrowserProfileSummary[]): string {
  const lines = [`Browser profiles (${profiles.length}):`]
  if (profiles.length === 0) {
    lines.push('  (no profiles configured)')
    return lines.join('\n')
  }
  for (const profile of profiles) {
    const state = profile.enabled ? 'enabled' : 'disabled'
    const access = profile.meshAccessLevel ? ` mesh=${profile.meshAccessLevel}` : ''
    lines.push(`  - ${profile.id} | ${profile.name} | mode=${profile.mode} | ${state}${access}`)
  }
  return lines.join('\n')
}

function formatSessionsText(sessions: readonly BrowserSessionSummary[]): string {
  const lines = [`Active browser sessions (${sessions.length}):`]
  if (sessions.length === 0) {
    lines.push('  (no active sessions)')
    return lines.join('\n')
  }
  for (const sess of sessions) {
    const url = sess.activeUrl ? ` url=${sess.activeUrl}` : ''
    const mesh = sess.meshDeviceId ? ` meshDevice=${sess.meshDeviceId}` : ''
    lines.push(`  - ${sess.sessionId} | ${sess.profileName} | mode=${sess.mode} | ${sess.status}${url}${mesh}`)
  }
  return lines.join('\n')
}

export async function executeBrowserCommand(
  argv: readonly string[],
  options: ExecuteBrowserCommandOptions = {},
): Promise<{ readonly output: string }> {
  const env = options.env ?? process.env
  const subcommand = argv[0]

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { output: BROWSER_COMMAND_HELP }
  }

  const validSubcommands = new Set(['discover', 'profiles', 'sessions', 'start', 'stop'])
  if (!validSubcommands.has(subcommand)) {
    throw new CordisXBrowserCommandError(
      `Unknown browser subcommand: "${subcommand}" (expected discover, profiles, sessions, start, or stop)`,
      { code: 'invalid-request' },
    )
  }

  let jsonOut = false
  let profileFlag: string | undefined
  let modeFlag: string | undefined
  let urlFlag: string | undefined
  let nodeFlag: string | undefined
  let discoveredId: string | undefined
  let openPane = false
  let conversationFlag: string | undefined
  let titleFlag: string | undefined
  let pinFlag = false
  let probePortsCsv: string | undefined
  let managerOrigin = options.managerOrigin
  let apiKey = options.apiKey
  let cordisxProfileId = options.profileId
  const positionals: string[] = []

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      return { output: BROWSER_COMMAND_HELP }
    }
    if (arg === '--json') {
      jsonOut = true
    } else if (arg === '--open-pane') {
      openPane = true
    } else if (arg === '--pin') {
      pinFlag = true
    } else if (arg === '--profile') {
      profileFlag = nextArgValue(argv, i, '--profile')
      i += 1
    } else if (arg === '--cordisx-profile') {
      cordisxProfileId = nextArgValue(argv, i, '--cordisx-profile')
      i += 1
    } else if (arg === '--mode') {
      modeFlag = nextArgValue(argv, i, '--mode')
      i += 1
    } else if (arg === '--url') {
      urlFlag = nextArgValue(argv, i, '--url')
      i += 1
    } else if (arg === '--node') {
      nodeFlag = nextArgValue(argv, i, '--node')
      i += 1
    } else if (arg === '--discovered') {
      discoveredId = nextArgValue(argv, i, '--discovered')
      i += 1
    } else if (arg === '--conversation' || arg === '--conv') {
      conversationFlag = nextArgValue(argv, i, arg)
      i += 1
    } else if (arg === '--title') {
      titleFlag = nextArgValue(argv, i, '--title')
      i += 1
    } else if (arg === '--probe-ports') {
      probePortsCsv = nextArgValue(argv, i, '--probe-ports')
      i += 1
    } else if (arg === '--manager' || arg === '--endpoint') {
      managerOrigin = nextArgValue(argv, i, arg)
      i += 1
    } else if (arg === '--api-key') {
      apiKey = nextArgValue(argv, i, '--api-key')
      i += 1
    } else if (arg.startsWith('--')) {
      throw new CordisXBrowserCommandError(`Unknown option: ${arg}`, { code: 'invalid-request' })
    } else {
      positionals.push(arg)
    }
  }

  if (modeFlag !== undefined && !VALID_MODES.has(modeFlag)) {
    throw new CordisXBrowserCommandError(
      `Invalid --mode "${modeFlag}" (expected auto-discover, manual-cdp, or managed-launch)`,
      { code: 'invalid-request' },
    )
  }

  const probePorts = probePortsCsv ? parseProbePorts(probePortsCsv) : undefined
  const client = await createManagerApiClient({
    ...options,
    env,
    ...(cordisxProfileId !== undefined ? { profileId: cordisxProfileId } : {}),
    ...(managerOrigin !== undefined ? { managerOrigin } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  })

  try {
    if (subcommand === 'discover') {
      try {
        const res = await client.request<{ readonly endpoints: readonly BrowserDiscoveredEndpointSummary[] }>({
          method: 'POST',
          pathname: '/api/browser-cdp/discover',
          body: probePorts ? { probePorts } : {},
        })
        const payload = { ok: true, source: 'manager', endpoints: res.endpoints }
        return { output: jsonOut ? JSON.stringify(payload, null, 2) : formatDiscoverText(res.endpoints) }
      } catch (error) {
        if (error instanceof ManagerApiHttpError && error.code === 'MANAGER_UNREACHABLE') {
          const endpoints = options.localDiscover
            ? await options.localDiscover(probePorts ? { probePorts } : undefined)
            : await fallbackLocalDiscover({
              ...(options.homeDir ? { homeDir: options.homeDir } : {}),
              ...(cordisxProfileId ? { profileId: cordisxProfileId } : {}),
              env,
              ...(probePorts ? { probePorts } : {}),
            })
          const payload = { ok: true, source: 'local-fallback', endpoints }
          return { output: jsonOut ? JSON.stringify(payload, null, 2) : formatDiscoverText(endpoints) }
        }
        throw error
      }
    }

    if (subcommand === 'profiles') {
      const res = await client.request<{
        readonly profiles: readonly BrowserProfileSummary[]
        readonly lockedIds?: readonly string[]
        readonly localNodeId?: string
      }>({
        method: 'GET',
        pathname: '/api/browser-cdp/profiles',
      })
      return { output: jsonOut ? JSON.stringify(res, null, 2) : formatProfilesText(res.profiles) }
    }

    if (subcommand === 'sessions') {
      const res = await client.request<{
        readonly sessions: readonly BrowserSessionSummary[]
        readonly meshEndpoints?: readonly unknown[]
      }>({
        method: 'GET',
        pathname: '/api/browser-cdp/sessions',
      })
      return { output: jsonOut ? JSON.stringify(res, null, 2) : formatSessionsText(res.sessions) }
    }

    if (subcommand === 'stop') {
      const sessionId = positionals[0]
      if (!sessionId) {
        throw new CordisXBrowserCommandError('`cordisx browser stop <sessionId>` requires a sessionId', {
          code: 'invalid-request',
        })
      }
      if (nodeFlag && nodeFlag !== 'self' && nodeFlag !== 'local') {
        const invoked = await client.request<Record<string, unknown>>({
          method: 'POST',
          pathname: `/api/mesh/nodes/${encodeURIComponent(nodeFlag)}/capabilities/browser-cdp/invoke`,
          body: { action: 'stop-session', params: { sessionId } },
        })
        return {
          output: jsonOut
            ? JSON.stringify(invoked, null, 2)
            : `[browser] stopped remote session ${sessionId} on node ${nodeFlag}`,
        }
      }
      const res = await client.request<{ readonly stopped: boolean; readonly sessionId: string }>({
        method: 'DELETE',
        pathname: `/api/browser-cdp/sessions/${encodeURIComponent(sessionId)}`,
      })
      return {
        output: jsonOut
          ? JSON.stringify(res, null, 2)
          : `[browser] ${res.stopped ? 'stopped' : 'not found'} session ${res.sessionId}`,
      }
    }

    // subcommand === 'start'
    let resolvedProfileId = profileFlag
    const isRemoteNode = Boolean(nodeFlag && nodeFlag !== 'self' && nodeFlag !== 'local')

    if (!isRemoteNode && !resolvedProfileId && !discoveredId) {
      if (modeFlag) {
        const profileResp = await client.request<{ readonly profiles: readonly BrowserProfileSummary[] }>({
          method: 'GET',
          pathname: '/api/browser-cdp/profiles',
        }).catch(() => undefined)
        const matching = profileResp?.profiles.find(p => p.mode === modeFlag && p.enabled)
        if (matching) {
          resolvedProfileId = matching.id
        } else if (modeFlag === 'auto-discover') {
          resolvedProfileId = 'local-chrome-discover'
        } else if (modeFlag === 'managed-launch') {
          resolvedProfileId = 'managed-isolated-chrome'
        } else {
          throw new CordisXBrowserCommandError(
            'No enabled manual-cdp browser profile found; pass --profile <id>',
            { code: 'profile-not-found' },
          )
        }
      } else {
        resolvedProfileId = 'local-chrome-discover'
      }
    }

    let session: BrowserSessionSummary
    let navigated = false
    if (isRemoteNode) {
      const invoked = await client.request<{
        readonly ok: boolean
        readonly result?: {
          readonly data?: { readonly session?: BrowserSessionSummary } & Partial<BrowserSessionSummary>
        }
      }>({
        method: 'POST',
        pathname: `/api/mesh/nodes/${encodeURIComponent(nodeFlag!)}/capabilities/browser-cdp/invoke`,
        body: {
          action: 'launch-session',
          params: {
            ...(resolvedProfileId ? { profileId: resolvedProfileId } : {}),
            ...(modeFlag ? { mode: modeFlag } : {}),
            ...(urlFlag ? { url: urlFlag } : {}),
          },
        },
      })
      const rawData = invoked.result?.data
      const remoteSession = rawData?.session ?? (rawData as BrowserSessionSummary | undefined)
      const remoteProfileId = remoteSession?.profileId ?? resolvedProfileId
      session = {
        sessionId: remoteSession?.sessionId ?? 'remote',
        ...(remoteProfileId ? { profileId: remoteProfileId } : {}),
        profileName: remoteSession?.profileName ?? resolvedProfileId ?? 'Remote Chrome CDP',
        mode: (remoteSession?.mode ?? modeFlag ?? 'auto-discover') as BrowserSessionSummary['mode'],
        status: remoteSession?.status ?? 'connected',
        ...(nodeFlag ? { targetNodeId: nodeFlag } : {}),
        ...(remoteSession?.activeUrl ? { activeUrl: remoteSession.activeUrl } : urlFlag ? { activeUrl: urlFlag } : {}),
        ...(remoteSession?.meshDeviceId ? { meshDeviceId: remoteSession.meshDeviceId } : {}),
      }
    } else {
      const started = await client.request<{ readonly session: BrowserSessionSummary }>({
        method: 'POST',
        pathname: '/api/browser-cdp/sessions',
        body: {
          ...(resolvedProfileId ? { profileId: resolvedProfileId } : {}),
          ...(discoveredId ? { discoveredEndpointId: discoveredId } : {}),
        },
      })
      session = started.session
      if (urlFlag) {
        await client.request<Record<string, unknown>>({
          method: 'POST',
          pathname: `/api/browser-cdp/sessions/${encodeURIComponent(session.sessionId)}/navigate`,
          body: { action: 'goto', url: urlFlag },
        })
        navigated = true
        session = { ...session, activeUrl: urlFlag }
      }
    }

    let paneCommand: PaneCommandDispatchResponse | undefined
    if (openPane) {
      const conversationId = resolveDefaultConversationId(conversationFlag, env)
      const paneParams: Record<string, unknown> = {
        sessionId: session.sessionId,
        ...(session.profileId ? { profileId: session.profileId } : {}),
        ...(urlFlag ?? session.activeUrl ? { url: urlFlag ?? session.activeUrl } : {}),
      }
      paneCommand = await client.request<PaneCommandDispatchResponse>({
        method: 'POST',
        pathname: PANE_CONTROL_COMMANDS_PATH,
        body: {
          action: 'open',
          type: 'browser-cdp',
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(nodeFlag !== undefined ? { targetNodeId: nodeFlag } : {}),
          title: titleFlag ?? session.profileName,
          ...(pinFlag ? { pin: true, scope: 'global' } : {}),
          params: paneParams,
        },
      })
    }

    const combined = {
      ok: true,
      session,
      ...(navigated ? { navigated: true } : {}),
      ...(paneCommand ? { paneCommand } : {}),
    }
    if (jsonOut) {
      return { output: JSON.stringify(combined, null, 2) }
    }
    const parts = [
      `[browser] started session ${session.sessionId} (${session.profileName}, mode=${session.mode})`,
    ]
    if (session.activeUrl) parts.push(`url=${session.activeUrl}`)
    if (paneCommand) {
      parts.push(
        `opened browser-cdp pane (commandId=${paneCommand.commandId}, delivered=${paneCommand.deliveredClients})`,
      )
    }
    return { output: parts.join(' | ') }
  } catch (error) {
    if (error instanceof CordisXBrowserCommandError) throw error
    if (error instanceof ManagerApiHttpError) {
      throw new CordisXBrowserCommandError(error.message, { code: error.code })
    }
    throw new CordisXBrowserCommandError(error instanceof Error ? error.message : String(error))
  }
}

export async function runBrowserCommand(
  argv: readonly string[],
  runtime: CordisXCliRuntime = {},
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  const jsonOut = argv.includes('--json')
  try {
    const result = await executeBrowserCommand(argv, {
      ...(runtime.env !== undefined ? { env: runtime.env } : {}),
      ...(runtime.homedir !== undefined ? { homedir: runtime.homedir } : {}),
    })
    stdout(result.output)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof CordisXBrowserCommandError ? error.code : 'browser-command-failed'
    if (jsonOut) {
      stdout(JSON.stringify({ ok: false, error: { code, message } }))
    } else {
      console.error(`[cordisx browser] ${message}`)
    }
    throw new CordisXBrowserCommandError(message, { code, reported: true })
  }
}
