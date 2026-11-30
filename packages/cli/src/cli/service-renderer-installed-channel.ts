import type { CordisXConfigPlugin } from '../launcher/config.js'
import type { LocalChannelService } from '../launcher/channel-service.js'
import type { CordisXPluginActivationItemV1 } from '../plugin-lifecycle-contracts.js'

export type InstalledChannelOwner = {
  readonly plugin: CordisXConfigPlugin
  readonly service: LocalChannelService
}

/** This proves a placeholder refers to the exact live, profile-owned Channel service. */
export function installedChannelOwnerMatches(
  item: CordisXPluginActivationItemV1,
  owner: InstalledChannelOwner | undefined,
  projected?: CordisXConfigPlugin,
): boolean {
  try {
    const plugin = owner?.plugin
    const service = owner?.service
    const identity = service?.managementOwner()
    return item.id === 'channel' && item.enabled && plugin?.id === item.id && plugin.enabled
      && plugin.package?.digest === item.digest && plugin.package.version === item.version
      && plugin.package.moduleGeneration === item.moduleGeneration
      && plugin.package.canonicalSource === item.canonicalSource
      && (projected === undefined || projected.source === plugin.source)
      && !!plugin.source && !!service?.generation() && identity?.source === plugin.source
      && identity.pluginId === 'channel' && identity.serviceId === 'runtime'
      && identity.serviceKind === 'channel-adapter'
  } catch {
    return false
  }
}
