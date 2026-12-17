import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DiscoveredChromeEndpoint, PublicDiscoveredChromeEndpoint } from './types.js'
import { readChromeProfileAvatar } from './chrome-profile-avatar.js'

export interface CandidateBrowserDirectory {
  readonly browserName: string
  readonly userDataDir: string
}

export interface ParsedDevToolsActivePort {
  readonly port: number
  readonly wsPath: string
}

export interface DiscoverChromeOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly homeDir?: string | undefined
  readonly extraUserDataDirs?: readonly string[] | undefined
  readonly probePorts?: readonly number[] | undefined
  readonly probeHost?: string | undefined
  readonly timeoutMs?: number | undefined
  /**
   * When `false`, reads local `DevToolsActivePort` files strictly from disk without issuing
   * any HTTP or WebSocket probes to Chrome (safe for passive UI/launcher polling on Chrome 144+).
   */
  readonly probeNetwork?: boolean | undefined
  readonly readFileFn?: ((filePath: string, encoding: 'utf8') => Promise<string>) | undefined
  readonly fetchFn?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined
}

interface CdpVersionResponse {
  readonly Browser?: string | undefined
  readonly webSocketDebuggerUrl?: string | undefined
}

interface CdpListEntry {
  readonly id?: string | undefined
  readonly type?: string | undefined
}

/**
 * Parse a Chrome 136+ `DevToolsActivePort` file.
 * Format:
 *   Line 1: TCP port (e.g. `9222`)
 *   Line 2: WebSocket path (e.g. `/devtools/browser/<uuid>`)
 */
export function parseDevToolsActivePort(content: string): ParsedDevToolsActivePort | undefined {
  const lines = content
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length < 2) return undefined
  const port = Number(lines[0])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  const wsPath = lines[1]!
  if (!wsPath.startsWith('/devtools/')) return undefined
  return { port, wsPath }
}

/**
 * Standard Chromium-family user-data directories across macOS and Linux.
 */
export function getStandardChromeUserDataDirs(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): readonly CandidateBrowserDirectory[] {
  if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support')
    return [
      { browserName: 'Google Chrome', userDataDir: path.join(appSupport, 'Google', 'Chrome') },
      { browserName: 'Google Chrome Canary', userDataDir: path.join(appSupport, 'Google', 'Chrome Canary') },
      { browserName: 'Google Chrome Beta', userDataDir: path.join(appSupport, 'Google', 'Chrome Beta') },
      { browserName: 'Microsoft Edge', userDataDir: path.join(appSupport, 'Microsoft Edge') },
      { browserName: 'Brave Browser', userDataDir: path.join(appSupport, 'BraveSoftware', 'Brave-Browser') },
      { browserName: 'Arc', userDataDir: path.join(appSupport, 'Arc', 'User Data') },
      { browserName: 'Chromium', userDataDir: path.join(appSupport, 'Chromium') },
    ]
  }
  if (platform === 'linux') {
    const configDir = path.join(homeDir, '.config')
    return [
      { browserName: 'Google Chrome', userDataDir: path.join(configDir, 'google-chrome') },
      { browserName: 'Google Chrome Beta', userDataDir: path.join(configDir, 'google-chrome-beta') },
      { browserName: 'Chromium', userDataDir: path.join(configDir, 'chromium') },
      { browserName: 'Microsoft Edge', userDataDir: path.join(configDir, 'microsoft-edge') },
      { browserName: 'Brave Browser', userDataDir: path.join(configDir, 'BraveSoftware', 'Brave-Browser') },
    ]
  }
  return []
}

function stableEndpointId(host: string, port: number, wsPath: string): string {
  const hash = createHash('sha256').update(`${host}:${port}${wsPath}`).digest('hex').slice(0, 12)
  return `cdp-${hash}`
}

async function fetchJsonWithTimeout<T>(
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>,
  url: string,
  timeoutMs: number,
): Promise<T | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchFn(url, { signal: controller.signal })
    if (!response.ok) return undefined
    return (await response.json()) as T
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

async function verifyCdpPort(input: {
  readonly host: string
  readonly port: number
  readonly fallbackWsPath?: string | undefined
  readonly fallbackBrowserName: string
  readonly source: 'devtools-active-port' | 'port-probe'
  readonly userDataDir?: string | undefined
  readonly timeoutMs: number
  readonly fetchFn: (input: string, init?: RequestInit) => Promise<Response>
}): Promise<DiscoveredChromeEndpoint | undefined> {
  const { host, port, fallbackWsPath, fallbackBrowserName, source, userDataDir, timeoutMs, fetchFn } = input
  const baseUrl = `http://${host}:${port}`
  const version = await fetchJsonWithTimeout<CdpVersionResponse>(fetchFn, `${baseUrl}/json/version`, timeoutMs)
  if (!version && !fallbackWsPath) return undefined

  let wsUrl = version?.webSocketDebuggerUrl
  let wsPath = fallbackWsPath ?? '/devtools/browser'
  if (wsUrl) {
    try {
      const parsed = new URL(wsUrl)
      wsPath = parsed.pathname
      wsUrl = `ws://${host}:${port}${wsPath}`
    } catch {
      wsUrl = `ws://${host}:${port}${wsPath}`
    }
  } else if (fallbackWsPath) {
    wsUrl = `ws://${host}:${port}${fallbackWsPath}`
  } else {
    return undefined
  }

  const list = await fetchJsonWithTimeout<readonly CdpListEntry[]>(fetchFn, `${baseUrl}/json/list`, timeoutMs)
  const pageCount = Array.isArray(list)
    ? list.filter(entry => entry.type === 'page').length
    : 0

  // When probing an unverified port without DevToolsActivePort, require `/json/version` confirmation.
  if (source === 'port-probe' && !version) return undefined

  return {
    id: stableEndpointId(host, port, wsPath),
    browserName: fallbackBrowserName,
    browserVersion: version?.Browser,
    source,
    userDataDir,
    host,
    port,
    wsPath,
    wsUrl,
    targetCount: pageCount,
    discoveredAt: new Date().toISOString(),
  }
}

/**
 * Mode 1a: Discover already-running Chrome/Edge/Brave/Arc/Chromium instances
 * without restarting them, via `DevToolsActivePort` and optional local port probes.
 */
export async function discoverRunningChromeEndpoints(
  options: DiscoverChromeOptions = {},
): Promise<readonly DiscoveredChromeEndpoint[]> {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const host = options.probeHost ?? '127.0.0.1'
  const timeoutMs = options.timeoutMs ?? 1200
  const probeNetwork = options.probeNetwork !== false
  const readFileFn = options.readFileFn ?? ((p: string, enc: 'utf8') => readFile(p, enc))
  const fetchFn = options.fetchFn ?? ((input: string, init?: RequestInit) => fetch(input, init))

  const candidates: CandidateBrowserDirectory[] = [
    ...getStandardChromeUserDataDirs(platform, homeDir),
    ...(options.extraUserDataDirs ?? []).map(dir => ({
      browserName: path.basename(dir) || 'Custom Chrome',
      userDataDir: dir,
    })),
  ]

  const discovered = new Map<string, DiscoveredChromeEndpoint>()
  const seenPorts = new Set<number>()

  await Promise.all(
    candidates.map(async candidate => {
      const activePortFile = path.join(candidate.userDataDir, 'DevToolsActivePort')
      let content: string
      try {
        content = await readFileFn(activePortFile, 'utf8')
      } catch {
        return
      }
      const parsed = parseDevToolsActivePort(content)
      if (!parsed) return
      const avatarInfo = await readChromeProfileAvatar(candidate.userDataDir)
      if (!probeNetwork) {
        const wsUrl = `ws://${host}:${parsed.port}${parsed.wsPath}`
        const endpoint: DiscoveredChromeEndpoint = {
          id: stableEndpointId(host, parsed.port, parsed.wsPath),
          browserName: candidate.browserName,
          source: 'devtools-active-port',
          userDataDir: candidate.userDataDir,
          host,
          port: parsed.port,
          wsPath: parsed.wsPath,
          wsUrl,
          targetCount: 0,
          ...(avatarInfo.accountLabel ? { accountLabel: avatarInfo.accountLabel } : {}),
          ...(avatarInfo.accountAvatarUrl ? { accountAvatarUrl: avatarInfo.accountAvatarUrl } : {}),
          discoveredAt: new Date().toISOString(),
        }
        seenPorts.add(endpoint.port)
        discovered.set(endpoint.id, endpoint)
        return
      }
      const endpoint = await verifyCdpPort({
        host,
        port: parsed.port,
        fallbackWsPath: parsed.wsPath,
        fallbackBrowserName: candidate.browserName,
        source: 'devtools-active-port',
        userDataDir: candidate.userDataDir,
        timeoutMs,
        fetchFn,
      })
      if (endpoint) {
        const enriched: DiscoveredChromeEndpoint = {
          ...endpoint,
          ...(avatarInfo.accountLabel ? { accountLabel: avatarInfo.accountLabel } : {}),
          ...(avatarInfo.accountAvatarUrl ? { accountAvatarUrl: avatarInfo.accountAvatarUrl } : {}),
        }
        seenPorts.add(enriched.port)
        discovered.set(enriched.id, enriched)
      }
    }),
  )

  if (!probeNetwork) {
    return [...discovered.values()]
  }

  const probePorts = options.probePorts ?? [9222]
  await Promise.all(
    probePorts.map(async port => {
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || seenPorts.has(port)) return
      const endpoint = await verifyCdpPort({
        host,
        port,
        fallbackBrowserName: `Local CDP`,
        source: 'port-probe',
        timeoutMs,
        fetchFn,
      })
      if (endpoint && !discovered.has(endpoint.id)) {
        discovered.set(endpoint.id, endpoint)
      }
    }),
  )

  return [...discovered.values()]
}

/**
 * Strip internal raw WebSocket URL and TCP port before returning discovered browsers to the frontend.
 */
export function toPublicDiscoveredEndpoint(endpoint: DiscoveredChromeEndpoint): PublicDiscoveredChromeEndpoint {
  const versionSuffix = endpoint.browserVersion ? ` · ${endpoint.browserVersion}` : ''
  return {
    id: endpoint.id,
    browserName: endpoint.browserName,
    browserVersion: endpoint.browserVersion,
    source: endpoint.source,
    label: `${endpoint.browserName}${versionSuffix}`,
    targetCount: endpoint.targetCount,
    ...(endpoint.accountLabel ? { accountLabel: endpoint.accountLabel } : {}),
    ...(endpoint.accountAvatarUrl ? { accountAvatarUrl: endpoint.accountAvatarUrl } : {}),
    discoveredAt: endpoint.discoveredAt,
  }
}
