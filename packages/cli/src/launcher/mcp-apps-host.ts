import {
  CORDISX_PLATFORM_MCP_APPS_CONTRACT,
  type CordisXMcpAppCallToolInput,
  type CordisXMcpAppCallToolResult,
  type CordisXMcpAppResolveInput,
  type CordisXMcpAppResolveResult,
  type CordisXMcpAppToolCallResult,
  type CordisXMcpAppToolSummary,
  type CordisXMcpAppVisibility,
  type CordisXPlatformMcpApps,
  isMcpToolVisibleToApp,
  isValidMcpAppMimeType,
  isValidMcpAppResourceUri,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
  normalizeMcpAppVisibility,
} from '../platform-mcp-apps.js'
import { McpAppsClientPool, type McpAppsClientPoolOptions } from './mcp-apps-client.js'
import { buildMcpAppCsp } from './mcp-apps-csp.js'
import {
  discoverConfiguredMcpServers,
  type DiscoveredMcpServerConfig,
  type McpServerDiscoveryOptions,
} from './mcp-apps-discovery.js'

const DEFAULT_TOOL_CACHE_TTL_MS = 30_000
const DEFAULT_MAX_IN_FLIGHT_PER_SERVER = 24
const DISCOVERY_TOOL_TIMEOUT_MS = 5_000

interface ParsedMcpTool {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly rawResourceUri?: unknown
  readonly resourceUri?: string
  readonly visibility: readonly CordisXMcpAppVisibility[]
  readonly uiMeta?: Record<string, unknown>
}

interface CachedServerTools {
  readonly fetchedAt: number
  readonly tools: readonly ParsedMcpTool[]
}

export interface McpAppsHostOptions extends McpServerDiscoveryOptions {
  readonly servers?: readonly DiscoveredMcpServerConfig[]
  readonly discover?: () => Promise<readonly DiscoveredMcpServerConfig[]>
  readonly poolOptions?: McpAppsClientPoolOptions
  readonly toolCacheTtlMs?: number
  readonly maxInFlightPerServer?: number
}

export interface McpAppsHost extends CordisXPlatformMcpApps {
  listAppTools(): Promise<readonly CordisXMcpAppToolSummary[]>
  dispose(): Promise<void>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseMcpTool(raw: unknown): ParsedMcpTool | undefined {
  const rec = asRecord(raw)
  const name = asString(rec?.name)
  if (!rec || !name) return undefined
  const meta = asRecord(rec._meta)
  const uiMeta = asRecord(meta?.ui)
  const rawResourceUri = uiMeta?.resourceUri !== undefined ? uiMeta.resourceUri : meta?.['ui/resourceUri']
  const resourceUri = isValidMcpAppResourceUri(rawResourceUri) ? rawResourceUri : undefined
  const visibility = normalizeMcpAppVisibility(uiMeta?.visibility)
  const title = asString(rec.title)
  const description = asString(rec.description)
  return {
    name,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(rawResourceUri !== undefined ? { rawResourceUri } : {}),
    ...(resourceUri ? { resourceUri } : {}),
    visibility,
    ...(uiMeta ? { uiMeta } : {}),
  }
}

function sanitizeToolCallResult(raw: unknown): CordisXMcpAppToolCallResult {
  const rec = asRecord(raw)
  if (!rec) return { content: [] }
  const content = Array.isArray(rec.content)
    ? rec.content.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined)
    : undefined
  const structuredContent = asRecord(rec.structuredContent)
  const isError = typeof rec.isError === 'boolean' ? rec.isError : undefined
  const meta = asRecord(rec._meta)
  return {
    ...(content !== undefined ? { content } : {}),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isError !== undefined ? { isError } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  }
}

/**
 * Create the CordisX SEP-1865 MCP Apps Host backend:
 * - Read-only discovery of configured MCP servers across runtimes
 * - Pooled stdio and Streamable HTTP MCP client
 * - Strict `ui://`, `text/html;profile=mcp-app`, `<= 10 MiB`, CSP, and `visibility` enforcement
 */
export function createMcpAppsHost(options: McpAppsHostOptions = {}): McpAppsHost {
  const pool = new McpAppsClientPool({
    ...options.poolOptions,
    ...(options.env ? { env: options.env } : {}),
  })
  const toolCache = new Map<string, CachedServerTools>()
  const inFlightByServer = new Map<string, number>()
  const toolCacheTtlMs = options.toolCacheTtlMs ?? DEFAULT_TOOL_CACHE_TTL_MS
  const maxInFlightPerServer = Math.max(1, options.maxInFlightPerServer ?? DEFAULT_MAX_IN_FLIGHT_PER_SERVER)

  const getServers = async (): Promise<readonly DiscoveredMcpServerConfig[]> => {
    if (options.servers !== undefined) return options.servers
    if (options.discover) return await options.discover()
    return await discoverConfiguredMcpServers(options)
  }

  const getToolsForServer = async (
    server: DiscoveredMcpServerConfig,
    timeoutMs?: number,
  ): Promise<readonly ParsedMcpTool[]> => {
    const cached = toolCache.get(server.name)
    if (cached && Date.now() - cached.fetchedAt < toolCacheTtlMs) {
      return cached.tools
    }
    const rawResult = await pool.request(server, 'tools/list', {}, timeoutMs)
    const rec = asRecord(rawResult)
    const rawTools = Array.isArray(rec?.tools) ? rec.tools : []
    const tools = rawTools.map(parseMcpTool).filter((item): item is ParsedMcpTool => item !== undefined)
    toolCache.set(server.name, { fetchedAt: Date.now(), tools })
    return tools
  }

  const resolveForServer = async (
    server: DiscoveredMcpServerConfig,
    tool: ParsedMcpTool,
    requestedUri: string | undefined,
  ): Promise<CordisXMcpAppResolveResult> => {
    if (tool.rawResourceUri !== undefined && !tool.resourceUri) {
      return { supported: false, reason: 'invalid-resource-uri' }
    }
    if (!tool.resourceUri) {
      return { supported: false, reason: 'no-ui-resource' }
    }
    if (requestedUri !== undefined && requestedUri !== tool.resourceUri) {
      return { supported: false, reason: 'resource-uri-mismatch' }
    }

    const resourceUri = tool.resourceUri
    let rawResource: unknown
    try {
      rawResource = await pool.request(server, 'resources/read', { uri: resourceUri })
    } catch (error) {
      return {
        supported: false,
        reason: error instanceof Error ? `resource-read-failed: ${error.message}` : 'resource-read-failed',
      }
    }

    const resultRec = asRecord(rawResource)
    const contents = Array.isArray(resultRec?.contents) ? resultRec.contents : []
    const entry = contents.map(asRecord).find(item => item !== undefined && (item.uri === resourceUri || !item.uri))
      ?? asRecord(contents[0])
    if (!entry) {
      return { supported: false, reason: 'empty-resource-contents' }
    }

    if (!isValidMcpAppMimeType(entry.mimeType)) {
      return { supported: false, reason: 'invalid-mime-type' }
    }

    if (typeof entry.text !== 'string' || entry.text.length === 0) {
      return { supported: false, reason: 'empty-html' }
    }

    const htmlBytes = Buffer.byteLength(entry.text, 'utf8')
    if (htmlBytes > MCP_APP_MAX_HTML_BYTES) {
      return { supported: false, reason: 'html-too-large' }
    }

    const entryUiMeta = asRecord(asRecord(entry._meta)?.ui)
    const resultUiMeta = asRecord(asRecord(resultRec?._meta)?.ui)
    const rawCsp = entryUiMeta?.csp ?? resultUiMeta?.csp ?? tool.uiMeta?.csp
    const { csp, cspHeader } = buildMcpAppCsp(rawCsp)
    const rawPrefersBorder = entryUiMeta?.prefersBorder ?? resultUiMeta?.prefersBorder ?? tool.uiMeta?.prefersBorder
    const prefersBorder = rawPrefersBorder === false ? false : true

    return {
      supported: true,
      serverName: server.name,
      toolName: tool.name,
      resourceUri,
      html: entry.text,
      mimeType: MCP_APP_MIME_TYPE,
      csp,
      cspHeader,
      prefersBorder,
      visibility: tool.visibility,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
    }
  }

  return {
    contract: CORDISX_PLATFORM_MCP_APPS_CONTRACT,
    schemaVersion: 1,

    async resolveToolUi(input: CordisXMcpAppResolveInput): Promise<CordisXMcpAppResolveResult> {
      if (!input || typeof input.toolName !== 'string' || input.toolName.trim().length === 0) {
        return { supported: false, reason: 'invalid-tool-name' }
      }
      if (input.resourceUri !== undefined && !isValidMcpAppResourceUri(input.resourceUri)) {
        return { supported: false, reason: 'invalid-resource-uri' }
      }
      const toolName = input.toolName.trim()
      const serverName = typeof input.serverName === 'string' && input.serverName.trim().length > 0
        ? input.serverName.trim()
        : undefined
      const servers = await getServers()

      if (serverName) {
        const server = servers.find(item => item.name === serverName)
        if (!server) return { supported: false, reason: 'server-not-found' }
        let tools: readonly ParsedMcpTool[]
        try {
          tools = await getToolsForServer(server)
        } catch (error) {
          return {
            supported: false,
            reason: error instanceof Error ? `tools-list-failed: ${error.message}` : 'tools-list-failed',
          }
        }
        const tool = tools.find(item => item.name === toolName)
        if (!tool) return { supported: false, reason: 'tool-not-found' }
        return await resolveForServer(server, tool, input.resourceUri)
      }

      for (const server of servers) {
        let tools: readonly ParsedMcpTool[]
        try {
          tools = await getToolsForServer(server, DISCOVERY_TOOL_TIMEOUT_MS)
        } catch {
          continue
        }
        const tool = tools.find(item => item.name === toolName)
        if (!tool) continue
        if (tool.rawResourceUri === undefined) continue
        return await resolveForServer(server, tool, input.resourceUri)
      }
      return { supported: false, reason: 'tool-not-found' }
    },

    async callTool(input: CordisXMcpAppCallToolInput): Promise<CordisXMcpAppCallToolResult> {
      if (!input || typeof input.serverName !== 'string' || input.serverName.trim().length === 0) {
        return { ok: false, error: 'serverName is required', code: 'invalid-request' }
      }
      if (typeof input.toolName !== 'string' || input.toolName.trim().length === 0) {
        return { ok: false, error: 'toolName is required', code: 'invalid-request' }
      }
      if (
        input.arguments !== undefined
        && (input.arguments === null || typeof input.arguments !== 'object' || Array.isArray(input.arguments))
      ) {
        return { ok: false, error: 'arguments must be a plain object', code: 'invalid-request' }
      }

      const serverName = input.serverName.trim()
      const toolName = input.toolName.trim()
      const servers = await getServers()
      const server = servers.find(item => item.name === serverName)
      if (!server) {
        return { ok: false, error: `Unknown MCP server: ${serverName}`, code: 'server-not-found' }
      }

      let tools: readonly ParsedMcpTool[]
      try {
        tools = await getToolsForServer(server)
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Failed to list tools from MCP server',
          code: 'server-unavailable',
        }
      }

      const tool = tools.find(item => item.name === toolName)
      if (!tool) {
        return {
          ok: false,
          error: `Tool "${toolName}" does not exist on MCP server "${serverName}"`,
          code: 'tool-not-found',
        }
      }

      if (!isMcpToolVisibleToApp(tool.visibility)) {
        return {
          ok: false,
          error: `Tool "${toolName}" on server "${serverName}" is not visible to MCP Apps`,
          code: 'visibility-denied',
        }
      }

      const currentInFlight = inFlightByServer.get(server.name) ?? 0
      if (currentInFlight >= maxInFlightPerServer) {
        return {
          ok: false,
          error: `Too many in-flight MCP tool calls for server "${serverName}"`,
          code: 'too-many-requests',
        }
      }

      inFlightByServer.set(server.name, currentInFlight + 1)
      try {
        const raw = await pool.request(server, 'tools/call', {
          name: toolName,
          arguments: input.arguments ?? {},
        })
        return { ok: true, result: sanitizeToolCallResult(raw) }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'MCP tools/call failed',
          code: 'tool-call-failed',
        }
      } finally {
        const next = (inFlightByServer.get(server.name) ?? 1) - 1
        if (next <= 0) inFlightByServer.delete(server.name)
        else inFlightByServer.set(server.name, next)
      }
    },

    async listAppTools(): Promise<readonly CordisXMcpAppToolSummary[]> {
      const servers = await getServers()
      const summaries: CordisXMcpAppToolSummary[] = []
      const settled = await Promise.allSettled(
        servers.map(async server => {
          const tools = await getToolsForServer(server, DISCOVERY_TOOL_TIMEOUT_MS)
          return { server, tools }
        }),
      )
      for (const item of settled) {
        if (item.status !== 'fulfilled') continue
        const { server, tools } = item.value
        for (const tool of tools) {
          if (!tool.resourceUri) continue
          summaries.push({
            serverName: server.name,
            toolName: tool.name,
            ...(tool.title ? { title: tool.title } : {}),
            ...(tool.description ? { description: tool.description } : {}),
            resourceUri: tool.resourceUri,
            visibility: tool.visibility,
            source: server.source,
          })
        }
      }
      return summaries
    },

    async dispose(): Promise<void> {
      toolCache.clear()
      await pool.dispose()
    },
  }
}
