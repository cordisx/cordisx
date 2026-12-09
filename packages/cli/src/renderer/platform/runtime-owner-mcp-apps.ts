import type {
  CordisXMcpAppCallToolResult,
  CordisXMcpAppResolveResult,
  CordisXMcpAppToolSummary,
  CordisXPlatformMcpApps,
  CordisXPluginIdentity,
} from '../../contracts.js'
import { CORDISX_PLATFORM_MCP_APPS_CONTRACT } from '../../platform-mcp-apps.js'
import type { RuntimeClosureScope } from '../runtime-closure-scope.js'

function isResolveResult(value: unknown): value is CordisXMcpAppResolveResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (rec.supported === false) {
    return rec.reason === undefined || typeof rec.reason === 'string'
  }
  return rec.supported === true
    && typeof rec.serverName === 'string'
    && typeof rec.toolName === 'string'
    && typeof rec.resourceUri === 'string'
    && typeof rec.html === 'string'
    && rec.mimeType === 'text/html;profile=mcp-app'
    && typeof rec.cspHeader === 'string'
    && typeof rec.prefersBorder === 'boolean'
    && Array.isArray(rec.visibility)
}

function isCallToolResult(value: unknown): value is CordisXMcpAppCallToolResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (rec.ok === true) {
    return rec.result !== null && typeof rec.result === 'object' && !Array.isArray(rec.result)
  }
  return rec.ok === false && typeof rec.error === 'string'
}

/** Plugin-bound client for `ctx.platform.mcpApps` backed by the authenticated Host channel. */
export function runtimeOwnerMcpApps(
  scope: RuntimeClosureScope,
  identity: CordisXPluginIdentity,
  signal: AbortSignal,
): CordisXPlatformMcpApps | undefined {
  const broker = scope.ownerDocumentBroker()!
  const controller = scope.activeController()!(identity.id, identity.source)
  if (scope.metadata()!.hostKind !== 'standalone' || !broker.mcpAppsAvailable() || !controller?.principalLive) {
    return undefined
  }
  const generation = scope.moduleGenerationOf()!(controller)
  if (!generation) return undefined
  const current = () =>
    !scope.disposed && !signal.aborted && controller.principalLive
    && scope.activeController()!(identity.id, identity.source) === controller
    && scope.moduleGenerationOf()!(controller) === generation

  const api: CordisXPlatformMcpApps = {
    contract: CORDISX_PLATFORM_MCP_APPS_CONTRACT,
    schemaVersion: 1,
    resolveToolUi: async input => {
      if (!current()) return { supported: false, reason: 'mcp-apps-unavailable' }
      const raw = await broker.runMcpApps(identity, generation, 'resolve-tool-ui', input)
      if (!current() || !isResolveResult(raw)) return { supported: false, reason: 'mcp-apps-unavailable' }
      return raw
    },
    callTool: async input => {
      if (!current()) return { ok: false, error: 'MCP Apps host unavailable', code: 'unavailable' }
      const raw = await broker.runMcpApps(identity, generation, 'call-tool', input)
      if (!current() || !isCallToolResult(raw)) {
        return { ok: false, error: 'MCP Apps host unavailable', code: 'unavailable' }
      }
      return raw
    },
    listAppTools: async () => {
      if (!current()) return []
      const raw = await broker.runMcpApps(identity, generation, 'list-app-tools', {})
      if (!current() || !Array.isArray(raw)) return []
      return raw as readonly CordisXMcpAppToolSummary[]
    },
  }
  return Object.freeze(api)
}
