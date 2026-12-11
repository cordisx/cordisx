import type { CordisXCreationSettings, HostMcpReviewEntry } from '../platform-creation-settings.js'
import { nativeModelHasFast } from './native-account-speed.js'
import type { CodexAppServerRpc } from './codex-app-server.js'

/** Retain only names and the disabled bit inside Host. Never return configuration or endpoints to clients. */
export async function configuredServers(rpc: CodexAppServerRpc, threadId?: string): Promise<HostMcpReviewEntry[]> {
  const seen = new Set<string>(), cursors = new Set<string>(), servers: HostMcpReviewEntry[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await rpc.request<
      {
        data?: {
          name?: unknown
          runtimeStatus?: unknown
          tools?: unknown
          httpOrigin?: unknown
          toolsError?: unknown
        }[]
        nextCursor?: unknown
      }
    >(
      'mcpServerStatus/list',
      { limit: 100, detail: 'full', ...(threadId ? { threadId } : {}), ...(cursor ? { cursor } : {}) },
    )
    if (!Array.isArray(page.data)) throw Error('Invalid MCP catalog')
    for (const s of page.data) {
      if (
        typeof s?.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(s.name) || seen.has(s.name)
        || servers.length >= 256
      ) throw Error('Unsupported MCP catalog')
      seen.add(s.name)
      if (!s.tools || typeof s.tools !== 'object' || Array.isArray(s.tools)) throw Error('Invalid tool catalog')
      const tools = Object.keys(s.tools)
      if (tools.length > 256 || !tools.every(t => /^[a-zA-Z0-9_.-]{1,128}$/u.test(t))) {
        throw Error('Unsupported tool catalog')
      }
      servers.push({
        name: s.name,
        disabled: s.runtimeStatus === 'disabled',
        connected: s.runtimeStatus === 'connected',
        catalogComplete: s.toolsError == null,
        tools,
        transport: typeof s.httpOrigin === 'string' ? 'http' : s.httpOrigin === null ? 'stdio' : 'unknown',
      })
    }
    if (page.nextCursor == null) return servers
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor) || cursors.size >= 16) {
      throw Error('Invalid MCP cursor')
    }
    cursor = page.nextCursor
    cursors.add(cursor)
  }
}

const EFFORT_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u

export function modelEfforts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return [
    ...new Set(
      raw.flatMap(v =>
        typeof v?.reasoningEffort === 'string' && EFFORT_PATTERN.test(v.reasoningEffort)
          ? [String(v.reasoningEffort)]
          : []
      ),
    ),
  ].slice(0, 32)
}

export function modelDefaultEffort(raw: unknown, efforts: readonly string[]): string | undefined {
  return typeof raw === 'string' && EFFORT_PATTERN.test(raw) && efforts.includes(raw)
    ? raw
    : undefined
}

export async function prepareCreationSettings(
  rpc: CodexAppServerRpc,
  settings: CordisXCreationSettings,
  sourceModel: string,
  cwd: string,
) {
  const fast = settings.schemaVersion === 2
  const nativeFast = fast && !rpc.providerBoundModelCatalog && await rpc.nativeFastModels?.()
  if (
    fast
    && (!rpc.subscribeNotifications || !rpc.providerBoundModelCatalog && (!nativeFast || !nativeFast.has(sourceModel)))
  ) return undefined
  if (settings.reasoningEffort || fast) {
    // Revalidate the selected native model at dispatch, independently of the renderer's catalog.
    let cursor: string | undefined, supported = false
    for (let i = 0; i < 20; i++) {
      const page = await rpc.request<
        {
          data: {
            model?: string
            id?: string
            hidden?: boolean
            supportedReasoningEfforts?: unknown
            serviceTiers?: unknown
            additionalSpeedTiers?: unknown
          }[]
          nextCursor?: string
        }
      >('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) })
      supported = page.data.some(m =>
        !m.hidden && (m.model ?? m.id) === sourceModel
        && (!fast
          || (rpc.providerBoundModelCatalog ? nativeModelHasFast(m) : !!nativeFast && nativeFast.has(sourceModel)))
        && (!settings.reasoningEffort || modelEfforts(m.supportedReasoningEfforts).includes(settings.reasoningEffort))
      )
      if (supported || !page.nextCursor) break
      cursor = page.nextCursor
    }
    if (!supported) return undefined
  }
  if (settings.reviewMcp) return undefined
  const catalog = settings.disableMcp || settings.disableTools ? await configuredServers(rpc) : []
  const disabled = settings.disableMcp === 'configured' ? catalog.map(s => s.name) : settings.disableMcp ?? []
  if (disabled.some(name => !catalog.some(s => s.name === name))) return undefined
  const config: Record<string, string | boolean | string[]> = {}
  if (settings.disableTools) {
    // Read the effective policy for this exact directory. Do not replace or clear inherited denials.
    const response = await rpc.request<{ config?: { mcp_servers?: Record<string, { disabled_tools?: unknown }> } }>(
      'config/read',
      { cwd, includeLayers: false },
    )
    const policies = response.config?.mcp_servers
    for (const { server, tools } of settings.disableTools) {
      const row = catalog.find(s => s.name === server && !s.disabled && s.catalogComplete)
      if (!row || !tools.every(t => row.tools.includes(t)) || !policies || !Object.hasOwn(policies, server)) {
        return undefined
      }
      const prior = policies[server]?.disabled_tools ?? []
      if (!Array.isArray(prior) || prior.some(item => typeof item !== 'string') || prior.length > 1024) return undefined
      config['mcp_servers.' + server + '.disabled_tools'] = [...new Set([...prior, ...tools])]
    }
  }
  if (settings.reasoningEffort) config.model_reasoning_effort = settings.reasoningEffort
  for (const name of disabled) config['mcp_servers.' + name + '.enabled'] = false
  return { config, disabled, catalog }
}

/** Only a connected, complete per-thread catalog with a retained positive witness can confirm a tool restriction. */
export function confirmedToolRestrictions(
  requested: CordisXCreationSettings,
  baseline: readonly HostMcpReviewEntry[],
  observed: readonly HostMcpReviewEntry[],
) {
  return (requested.disableTools ?? []).every(rule => {
    const before = baseline.find(s => s.name === rule.server)
    const after = observed.find(s => s.name === rule.server)
    if (
      !before?.catalogComplete || !after?.connected || before.transport !== after.transport || !after.catalogComplete
      || after.disabled
    ) return false
    const retained = before.tools.filter(name => !rule.tools.includes(name))
    return retained.length > 0 && retained.length === after.tools.length
      && retained.every(name => after.tools.includes(name))
  })
}
