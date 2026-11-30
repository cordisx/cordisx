import type { CordisXConfigPlugin } from '../launcher/config.js'
import { nativeSessionOwnerSessionIds } from '../launcher/native-agent-session-rpc.js'
import { ownerHasAgentSessionPolicy } from './owner-agent-runtime-policy.js'
import type { ServiceRendererBootstrapEntry } from './service-renderer-bootstrap-state.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { PluginManagementRpcOperation } from '../launcher/management-rpc.js'
import { projectManagementRequest } from './service-renderer-management-projection.js'

/** Give settings only plugin-owned Session IDs; no native thread data or execution authority crosses. */
export async function projectAgentSessions(
  input: {
    readonly homeDir: string
    readonly profileId: string
    readonly experimentalInstalledPermissionPolicy?: boolean
    readonly permissionProof?: unknown
  },
  entry: ServiceRendererBootstrapEntry,
  context: ManagerRendererChannelContext,
  projected: readonly CordisXConfigPlugin[],
): Promise<CordisXConfigPlugin[]> {
  if (!input.experimentalInstalledPermissionPolicy || input.permissionProof === undefined) return [...projected]
  return await Promise.all(projected.map(async plugin => {
    const original = entry.plugins?.find(item => item.id === plugin.id)
    if (
      !plugin.enabled || !plugin.package || !original?.source
      || !ownerHasAgentSessionPolicy(original.manifest, plugin.id)
      || plugin.standaloneUnavailable && !entry.unavailablePolicyPlugins?.has(plugin.id)
    ) return plugin
    const sessions = await nativeSessionOwnerSessionIds({
      homeDir: input.homeDir,
      profileId: input.profileId,
      identity: { pluginId: plugin.id, source: original.source },
    })
    if (entry.peer.closed || context.signal.aborted) throw new Error('renderer-bootstrap-stale')
    return sessions.length === 0 ? plugin : { ...plugin, standalonePolicySessions: sessions }
  }))
}

/** Refresh settings-only targets for a bootstrap-confirmed, authenticated Web session. */
export async function appendOwnerAgentPolicySessions(
  input: Parameters<typeof projectAgentSessions>[0],
  entry: ServiceRendererBootstrapEntry | undefined,
  context: ManagerRendererChannelContext,
  operation: PluginManagementRpcOperation,
  result: unknown,
  current: () => boolean,
): Promise<unknown> {
  if (
    operation.kind !== 'query' || !input.experimentalInstalledPermissionPolicy
    || input.permissionProof === undefined || !entry?.plugins || !entry.snapshot
  ) return result
  if (!current() || !result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('renderer-bootstrap-stale')
  }
  const projected = entry.plugins.map(plugin =>
    entry.unavailableInstalledPlugins?.has(plugin.id)
      ? { ...plugin, standaloneUnavailable: true as const }
      : plugin
  )
  const resolved = await projectAgentSessions(input, entry, context, projected)
  if (!current() || context.signal.aborted) throw new Error('renderer-bootstrap-stale')
  const ownerAgentPolicySessions = resolved.flatMap(plugin => {
    if (
      !plugin.enabled || !plugin.package || !ownerHasAgentSessionPolicy(plugin.manifest, plugin.id)
      || plugin.standaloneUnavailable && !entry.unavailablePolicyPlugins?.has(plugin.id)
    ) return []
    const active = entry.snapshot!.active.plugins.find(item => item.id === plugin.id)
    if (!active?.enabled || active.moduleGeneration !== plugin.package.moduleGeneration) {
      throw new Error('renderer-bootstrap-stale')
    }
    return [{
      pluginId: plugin.id,
      moduleGeneration: active.moduleGeneration,
      sessionIds: plugin.standalonePolicySessions ?? [],
    }]
  })
  return { ...result, ownerAgentPolicySessions }
}

export async function projectManagementWithSessions(
  input: Parameters<typeof projectManagementRequest>[0] & {
    readonly owner: Parameters<typeof projectAgentSessions>[0]
    readonly bootstrapEntry: ServiceRendererBootstrapEntry | undefined
  },
): Promise<unknown> {
  const { owner, bootstrapEntry, ...projection } = input
  const result = await projectManagementRequest(projection)
  return await appendOwnerAgentPolicySessions(
    owner,
    bootstrapEntry,
    projection.context,
    projection.operation,
    result,
    () => projection.entry()?.current() === true,
  )
}
