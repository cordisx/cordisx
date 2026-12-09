/** SEP-1865 (`io.modelcontextprotocol/ui`) MCP Apps platform contract and shared constants. */

export const CORDISX_PLATFORM_MCP_APPS_CONTRACT = 'cordisx.platform-mcp-apps/v1' as const
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app' as const
export const MCP_APP_MAX_HTML_BYTES = 10 * 1024 * 1024
export const MCP_APP_URI_PREFIX = 'ui://' as const

export type CordisXMcpAppVisibility = 'model' | 'app'

export interface CordisXMcpAppCsp {
  readonly connectDomains: readonly string[]
  readonly resourceDomains: readonly string[]
  readonly frameDomains: readonly string[]
  readonly baseUriDomains: readonly string[]
}

export interface CordisXMcpAppToolCallResult {
  readonly content?: readonly Record<string, unknown>[]
  readonly structuredContent?: Record<string, unknown>
  readonly isError?: boolean
  readonly _meta?: Record<string, unknown>
}

export interface CordisXMcpAppResolveInput {
  readonly serverName?: string
  readonly toolName: string
  readonly resourceUri?: string
}

export type CordisXMcpAppResolveResult =
  | {
    readonly supported: true
    readonly serverName: string
    readonly toolName: string
    readonly resourceUri: string
    readonly html: string
    readonly mimeType: typeof MCP_APP_MIME_TYPE
    readonly csp: CordisXMcpAppCsp
    /** Pre-built strict default-deny CSP policy string safe for <meta http-equiv="Content-Security-Policy">. */
    readonly cspHeader: string
    readonly prefersBorder: boolean
    readonly visibility: readonly CordisXMcpAppVisibility[]
    readonly title?: string
    readonly description?: string
  }
  | {
    readonly supported: false
    readonly reason?: string
  }

export interface CordisXMcpAppCallToolInput {
  readonly serverName: string
  readonly toolName: string
  readonly arguments?: Record<string, unknown>
}

export type CordisXMcpAppCallToolResult =
  | { readonly ok: true; readonly result: CordisXMcpAppToolCallResult }
  | { readonly ok: false; readonly error: string; readonly code?: string }

export type CordisXMcpAppServerSource = 'codex' | 'claude' | 'cordisx' | 'antigravity'

export interface CordisXMcpAppToolSummary {
  readonly serverName: string
  readonly toolName: string
  readonly title?: string
  readonly description?: string
  readonly resourceUri: string
  readonly visibility: readonly CordisXMcpAppVisibility[]
  readonly source: CordisXMcpAppServerSource
}

export interface CordisXMcpAppToolHint {
  readonly serverName?: string
  readonly toolName: string
  readonly resourceUri?: string
  readonly arguments?: Record<string, unknown>
  readonly result?: CordisXMcpAppToolCallResult
}

export interface CordisXPlatformMcpApps {
  readonly contract: typeof CORDISX_PLATFORM_MCP_APPS_CONTRACT
  readonly schemaVersion: 1
  resolveToolUi(input: CordisXMcpAppResolveInput): Promise<CordisXMcpAppResolveResult>
  callTool(input: CordisXMcpAppCallToolInput): Promise<CordisXMcpAppCallToolResult>
  listAppTools?(): Promise<readonly CordisXMcpAppToolSummary[]>
}

export function isValidMcpAppResourceUri(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!value.startsWith(MCP_APP_URI_PREFIX)) return false
  if (value.length <= MCP_APP_URI_PREFIX.length || value.length > 2048) return false
  // Disallow whitespace and ASCII control characters.
  if (/[\u0000-\u0020\u007f]/u.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'ui:' && parsed.hostname.length > 0
  } catch {
    return false
  }
}

export function isValidMcpAppMimeType(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const parts = value.split(';').map(part => part.trim()).filter(Boolean)
  if (parts.length < 2) return false
  if (parts[0]!.toLowerCase() !== 'text/html') return false
  for (let index = 1; index < parts.length; index += 1) {
    const eq = parts[index]!.indexOf('=')
    if (eq <= 0) continue
    const key = parts[index]!.slice(0, eq).trim().toLowerCase()
    const rawVal = parts[index]!.slice(eq + 1).trim()
    const val = (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2
      ? rawVal.slice(1, -1)
      : rawVal).toLowerCase()
    if (key === 'profile' && val === 'mcp-app') return true
  }
  return false
}

export function normalizeMcpAppVisibility(raw: unknown): readonly CordisXMcpAppVisibility[] {
  if (!Array.isArray(raw) || raw.length === 0) return ['model', 'app']
  const out: CordisXMcpAppVisibility[] = []
  for (const item of raw) {
    if ((item === 'model' || item === 'app') && !out.includes(item)) {
      out.push(item)
    }
  }
  return out
}

export function isMcpToolVisibleToApp(visibility: readonly CordisXMcpAppVisibility[]): boolean {
  return visibility.includes('app')
}

const MAX_HINT_JSON_BYTES = 64 * 1024
const MCP_NAME_PART = /^[A-Za-z0-9_.:-]{1,128}$/u

function boundedRecord(value: unknown, maxBytes = MAX_HINT_JSON_BYTES): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  try {
    const serialized = JSON.stringify(value)
    if (!serialized || Buffer.byteLength(serialized, 'utf8') > maxBytes) return undefined
    return JSON.parse(serialized) as Record<string, unknown>
  } catch {
    return undefined
  }
}

/**
 * Extract a bounded `CordisXMcpAppToolHint` from live/historical tool call metadata when
 * MCP server/tool identity is known. Returns `undefined` for ordinary non-MCP tools.
 */
export function extractMcpAppToolHint(input: {
  readonly serverName?: unknown
  readonly toolName?: unknown
  readonly rawName?: unknown
  readonly resourceUri?: unknown
  readonly arguments?: unknown
  readonly result?: unknown
}): CordisXMcpAppToolHint | undefined {
  let serverName = typeof input.serverName === 'string' && MCP_NAME_PART.test(input.serverName)
    ? input.serverName
    : undefined
  let toolName = typeof input.toolName === 'string' && MCP_NAME_PART.test(input.toolName)
    ? input.toolName
    : undefined

  if ((!serverName || !toolName) && typeof input.rawName === 'string') {
    const doubleUnder = /^mcp__([A-Za-z0-9_.:-]{1,128})__([A-Za-z0-9_.:-]{1,128})$/u.exec(input.rawName)
    if (doubleUnder) {
      serverName = serverName ?? doubleUnder[1]
      toolName = toolName ?? doubleUnder[2]
    } else {
      const colon = /^mcp:([A-Za-z0-9_.-]{1,128}):([A-Za-z0-9_.:-]{1,128})$/u.exec(input.rawName)
      if (colon) {
        serverName = serverName ?? colon[1]
        toolName = toolName ?? colon[2]
      }
    }
  }

  if (!toolName) return undefined
  const resourceUri = isValidMcpAppResourceUri(input.resourceUri) ? input.resourceUri : undefined
  if (!serverName && !resourceUri) return undefined

  let parsedArgs: unknown = input.arguments
  if (typeof parsedArgs === 'string' && parsedArgs.length <= MAX_HINT_JSON_BYTES) {
    try {
      parsedArgs = JSON.parse(parsedArgs)
    } catch {
      parsedArgs = undefined
    }
  }
  const args = boundedRecord(parsedArgs)
  const result = boundedRecord(input.result) as CordisXMcpAppToolCallResult | undefined
  return {
    ...(serverName ? { serverName } : {}),
    toolName,
    ...(resourceUri ? { resourceUri } : {}),
    ...(args ? { arguments: args } : {}),
    ...(result ? { result } : {}),
  }
}
