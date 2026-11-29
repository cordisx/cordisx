import type { CordisXConfigPlugin } from '../launcher/config.js'
import { nativeSessionOwnerSessionIds } from '../launcher/native-agent-session-rpc.js'
import { ownerHasRouteAgentPolicy } from './owner-agent-runtime-policy.js'
import type { ServiceRendererBootstrapEntry } from './service-renderer-bootstrap-state.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'

/** Give settings only plugin-owned Session IDs; no native thread data or execution authority crosses. */
export async function projectOwnerAgentPolicySessions(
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
      || !ownerHasRouteAgentPolicy(original.manifest, plugin.id)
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
