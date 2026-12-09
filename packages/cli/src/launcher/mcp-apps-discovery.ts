import { lstat, readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { parseHomeMcpConfig } from '../config/home-config-mcp.js'
import type { CordisXMcpAppServerSource } from '../platform-mcp-apps.js'

const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/u

export type DiscoveredMcpServerConfig =
  | {
    readonly name: string
    readonly source: CordisXMcpAppServerSource
    readonly transport: 'stdio'
    readonly command: string
    readonly args: readonly string[]
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string>>
  }
  | {
    readonly name: string
    readonly source: CordisXMcpAppServerSource
    readonly transport: 'http'
    readonly url: string
    readonly headers?: Readonly<Record<string, string>>
  }

export interface McpServerDiscoveryOptions {
  readonly homeDir?: string
  readonly profileId?: string
  readonly env?: NodeJS.ProcessEnv
  readonly codexHome?: string
  readonly claudeHome?: string
  readonly claudeConfigPath?: string
  readonly geminiRoot?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') ? value : undefined
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && !item.includes('\0'))
}

function asStringMap(value: unknown): Record<string, string> | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string' && !v.includes('\0')) out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function validHttpUrl(value: unknown): string | undefined {
  const raw = asNonEmptyString(value)
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

async function readBoundedTextFile(filePath: string): Promise<string | undefined> {
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.size > MAX_CONFIG_FILE_BYTES) return undefined
    return await readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
}

function parseGenericServerEntry(
  name: string,
  raw: unknown,
  source: CordisXMcpAppServerSource,
  env: NodeJS.ProcessEnv,
  expand?: (value: string) => string,
): DiscoveredMcpServerConfig | undefined {
  if (!SERVER_NAME_PATTERN.test(name)) return undefined
  const entry = asRecord(raw)
  if (!entry) return undefined
  if (entry.enabled === false || entry.disabled === true) return undefined

  const transform = expand ?? ((v: string) => v)
  const rawType = typeof entry.type === 'string' ? entry.type.toLowerCase() : undefined
  const rawUrl = entry.url ?? entry.serverUrl
  if (rawUrl !== undefined || rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp') {
    const url = validHttpUrl(typeof rawUrl === 'string' ? transform(rawUrl) : rawUrl)
    if (!url) return undefined
    const headers: Record<string, string> = {}
    const directHeaders = asStringMap(entry.headers) ?? asStringMap(entry.http_headers)
    if (directHeaders) {
      for (const [k, v] of Object.entries(directHeaders)) headers[k] = transform(v)
    }
    const envHeaders = asStringMap(entry.env_http_headers)
    if (envHeaders) {
      for (const [headerName, envKey] of Object.entries(envHeaders)) {
        const val = env[envKey]
        if (val) headers[headerName] = val
      }
    }
    const bearerEnv = asNonEmptyString(entry.bearer_token_env_var)
    if (bearerEnv && env[bearerEnv] && !headers.authorization && !headers.Authorization) {
      headers.Authorization = `Bearer ${env[bearerEnv]}`
    }
    return {
      name,
      source,
      transport: 'http',
      url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    }
  }

  const command = asNonEmptyString(typeof entry.command === 'string' ? transform(entry.command) : entry.command)
  if (!command) return undefined
  const args = asStringArray(entry.args).map(transform)
  const cwd = asNonEmptyString(typeof entry.cwd === 'string' ? transform(entry.cwd) : entry.cwd)
  const envMap: Record<string, string> = {}
  const directEnv = asStringMap(entry.env)
  if (directEnv) {
    for (const [k, v] of Object.entries(directEnv)) envMap[k] = transform(v)
  }
  for (const envVar of asStringArray(entry.env_vars)) {
    const val = env[envVar]
    if (val !== undefined && !(envVar in envMap)) envMap[envVar] = val
  }
  return {
    name,
    source,
    transport: 'stdio',
    command,
    args,
    ...(cwd ? { cwd } : {}),
    ...(Object.keys(envMap).length > 0 ? { env: envMap } : {}),
  }
}

function addIfMissing(target: Map<string, DiscoveredMcpServerConfig>, server: DiscoveredMcpServerConfig | undefined) {
  if (server && !target.has(server.name)) {
    target.set(server.name, server)
  }
}

async function discoverCordisXServers(
  target: Map<string, DiscoveredMcpServerConfig>,
  homeDir: string | undefined,
  profileId: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!homeDir) return
  const candidates = [
    ...(profileId ? [path.join(homeDir, 'profiles', profileId, 'config.json')] : []),
    path.join(homeDir, 'config.json'),
  ]
  for (const file of candidates) {
    const raw = await readBoundedTextFile(file)
    if (!raw) continue
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = asRecord(JSON.parse(raw))
    } catch {
      continue
    }
    if (!parsed) continue
    if (parsed.mcp !== undefined) {
      try {
        const homeMcp = parseHomeMcpConfig(parsed.mcp)
        if (homeMcp) {
          const merged = { ...homeMcp.servers }
          for (const appOverrides of Object.values(homeMcp.apps ?? {})) {
            if (!appOverrides) continue
            for (const [name, entry] of Object.entries(appOverrides)) {
              if (entry && !(name in merged)) merged[name] = entry
            }
          }
          for (const [name, server] of Object.entries(merged)) {
            if (server.type === 'stdio') {
              const resolvedEnv: Record<string, string> = {}
              let envOk = true
              for (const [k, v] of Object.entries(server.env ?? {})) {
                if (typeof v === 'string') resolvedEnv[k] = v
                else if (env[v.env]) resolvedEnv[k] = env[v.env]!
                else envOk = false
              }
              if (!envOk) continue
              addIfMissing(target, {
                name,
                source: 'cordisx',
                transport: 'stdio',
                command: server.command,
                args: server.args ?? [],
                ...(server.cwd ? { cwd: server.cwd } : {}),
                ...(Object.keys(resolvedEnv).length > 0 ? { env: resolvedEnv } : {}),
              })
            } else {
              const rawUrl = typeof server.url === 'string' ? server.url : env[server.url.env]
              const url = validHttpUrl(rawUrl)
              if (!url) continue
              const headers: Record<string, string> = {}
              let headersOk = true
              for (const [k, v] of Object.entries(server.headers ?? {})) {
                if (typeof v === 'string') headers[k] = v
                else if (env[v.env]) headers[k] = env[v.env]!
                else headersOk = false
              }
              if (!headersOk) continue
              addIfMissing(target, {
                name,
                source: 'cordisx',
                transport: 'http',
                url,
                ...(Object.keys(headers).length > 0 ? { headers } : {}),
              })
            }
          }
        }
      } catch {
        // Ignore malformed optional CordisX MCP section.
      }
    }
    const rawMcpServers = asRecord(parsed.mcpServers)
    if (rawMcpServers) {
      for (const [name, entry] of Object.entries(rawMcpServers)) {
        addIfMissing(target, parseGenericServerEntry(name, entry, 'cordisx', env))
      }
    }
  }
}

async function discoverCodexServers(
  target: Map<string, DiscoveredMcpServerConfig>,
  codexHome: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const raw = await readBoundedTextFile(path.join(codexHome, 'config.toml'))
  if (!raw) return
  let parsed: Record<string, unknown> | undefined
  try {
    parsed = asRecord(parseToml(raw))
  } catch {
    return
  }
  const servers = asRecord(parsed?.mcp_servers)
  if (!servers) return
  for (const [name, entry] of Object.entries(servers)) {
    addIfMissing(target, parseGenericServerEntry(name, entry, 'codex', env))
  }
}

async function discoverClaudeServers(
  target: Map<string, DiscoveredMcpServerConfig>,
  claudeHome: string,
  claudeConfigPath: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const files = [
    path.join(claudeHome, 'settings.json'),
    claudeConfigPath,
  ]
  for (const file of files) {
    const raw = await readBoundedTextFile(file)
    if (!raw) continue
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = asRecord(JSON.parse(raw))
    } catch {
      continue
    }
    if (!parsed) continue
    const topServers = asRecord(parsed.mcpServers)
    if (topServers) {
      for (const [name, entry] of Object.entries(topServers)) {
        addIfMissing(target, parseGenericServerEntry(name, entry, 'claude', env))
      }
    }
    const projects = asRecord(parsed.projects)
    if (projects) {
      for (const project of Object.values(projects)) {
        const projectServers = asRecord(asRecord(project)?.mcpServers)
        if (!projectServers) continue
        for (const [name, entry] of Object.entries(projectServers)) {
          addIfMissing(target, parseGenericServerEntry(name, entry, 'claude', env))
        }
      }
    }
  }
}

async function discoverAntigravityPluginServers(
  target: Map<string, DiscoveredMcpServerConfig>,
  geminiRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const pluginsDir = path.join(geminiRoot, 'config', 'plugins')
  let entries: string[]
  try {
    entries = await readdir(pluginsDir)
  } catch {
    return
  }
  for (const pluginName of entries) {
    if (!SERVER_NAME_PATTERN.test(pluginName)) continue
    const pluginDir = path.join(pluginsDir, pluginName)
    const raw = await readBoundedTextFile(path.join(pluginDir, 'mcp_config.json'))
    if (!raw) continue
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = asRecord(JSON.parse(raw))
    } catch {
      continue
    }
    const servers = asRecord(parsed?.mcpServers)
    if (!servers) continue
    const pluginDataDir = path.join(geminiRoot, 'plugin_data', pluginName)
    const expand = (val: string) =>
      val.replaceAll('${PLUGIN_ROOT}', pluginDir).replaceAll('${PLUGIN_DATA}', pluginDataDir)
    for (const [serverKey, entry] of Object.entries(servers)) {
      const namespaced = `${pluginName}_${serverKey}`
      addIfMissing(target, parseGenericServerEntry(namespaced, entry, 'antigravity', env, expand))
      if (!target.has(serverKey)) {
        addIfMissing(target, parseGenericServerEntry(serverKey, entry, 'antigravity', env, expand))
      }
    }
  }
}

/**
 * Read-only discovery of configured MCP servers across CordisX, Codex, Claude Code,
 * and Antigravity local runtimes. Never creates, locks, or mutates any user config file.
 */
export async function discoverConfiguredMcpServers(
  options: McpServerDiscoveryOptions = {},
): Promise<readonly DiscoveredMcpServerConfig[]> {
  const env = options.env ?? process.env
  const userHome = env.HOME || os.homedir()
  const codexHome = options.codexHome ?? env.CODEX_HOME ?? path.join(userHome, '.codex')
  const claudeHome = options.claudeHome ?? env.CLAUDE_CONFIG_DIR ?? path.join(userHome, '.claude')
  const claudeConfigPath = options.claudeConfigPath
    ?? (env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(userHome, '.claude.json'))
  const geminiRoot = options.geminiRoot ?? path.join(userHome, '.gemini')

  const discovered = new Map<string, DiscoveredMcpServerConfig>()
  await discoverCordisXServers(discovered, options.homeDir, options.profileId, env)
  await discoverCodexServers(discovered, codexHome, env)
  await discoverClaudeServers(discovered, claudeHome, claudeConfigPath, env)
  await discoverAntigravityPluginServers(discovered, geminiRoot, env)
  return [...discovered.values()]
}
