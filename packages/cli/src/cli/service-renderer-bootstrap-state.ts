import type { CordisXConfig, CordisXConfigPlugin } from '../launcher/config.js'
import type { LocalChannelService } from '../launcher/channel-service.js'
import type { PluginGenerationGraphLease } from '../launcher/plugin-generation-artifact-server.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { CordisXPluginActivationItemV1 } from '../plugin-lifecycle-contracts.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { ManagerRendererCommandPeer } from './manager-renderer-peer.js'
import type { ReadonlyChannelRendererBridge } from './readonly-channel-renderer-bridge.js'
import type { ServiceRendererConfiguredChannel } from './service-renderer-configured-channel.js'
import type { ServiceRendererConfiguredPlugin } from './service-renderer-configured-plugin.js'
import type { ServiceRendererIdentityProjection } from './service-renderer-identity.js'
import type { ServiceRendererManagementPlans } from './service-renderer-management-plans.js'
import type { ServiceRendererDevelopmentPlugin } from './service-renderer-development-plugin.js'

export type ServiceRendererSnapshot = ReturnType<OwnerRendererLifecycle['snapshot']>
export type ServiceRendererConfiguredChannelInput = {
  readonly plugin: CordisXConfigPlugin
  readonly service: LocalChannelService
  readonly bridge: ReadonlyChannelRendererBridge
}
export type ServiceRendererPendingIdentity = {
  readonly transactionId: string
  readonly previous: CordisXPluginActivationRecordV1
  readonly candidate: CordisXPluginActivationRecordV1
  readonly projectedPrevious: CordisXPluginActivationRecordV1
  readonly projectedCandidate: CordisXPluginActivationRecordV1
  readonly graphLeases?: readonly PluginGenerationGraphLease[]
}
export type ServiceRendererBootstrapEntry = {
  readonly peer: ManagerRendererCommandPeer
  readonly leases: PluginGenerationGraphLease[]
  /** References to lifecycle-owned graphs; renderer cleanup must not retire these leases. */
  borrowedLeases?: Map<string, PluginGenerationGraphLease>
  readonly checks: Set<Promise<boolean>>
  readonly unsubscribe: () => void
  readonly startupAbort: AbortController
  stale: boolean
  bootstrapConfirmed: boolean
  guestReadOnly?: boolean
  snapshot?: ServiceRendererSnapshot
  config?: CordisXConfig
  plugins?: readonly CordisXConfigPlugin[]
  projectedConfigs?: ReadonlyMap<string, unknown>
  desktopPackageConfigPlugins?: readonly string[]
  desktopLifecycleConfigPlugins?: readonly string[]
  packageInputs?: Map<string, string>
  policies?: readonly CordisXPersistedPermissionPolicyRecord[]
  managedOwners?: ReadonlyMap<string, string>
  unavailableInstalledPlugins?: ReadonlySet<string>
  /** Unavailable placeholders with a verified, settings-only permission projection. */
  unavailablePolicyPlugins?: ReadonlySet<string>
  managedContext?: ManagerRendererChannelContext
  identity?: ServiceRendererIdentityProjection
  identityContext?: ManagerRendererChannelContext
  identityAliases?: ReadonlyMap<string, string>
  managementPlans?: ServiceRendererManagementPlans
  restrictedLifecycleIds?: ReadonlySet<string>
  pendingIdentity?: ServiceRendererPendingIdentity
  needsIdentityProjection?: boolean
  releasePermissionFence?: () => Promise<void>
  releasePluginConfigFence?: () => Promise<void>
  retirement?: Promise<boolean>
  cleanupFailed?: boolean
  configuredChannel?: ServiceRendererConfiguredChannel
  configuredPlugins?: ServiceRendererConfiguredPlugin[]
  developmentPlugin?: ServiceRendererDevelopmentPlugin
  developmentDataSource?: string
  developmentOriginal?: CordisXPluginActivationItemV1
  unavailableConfiguredPlugins?: CordisXConfigPlugin[]
  channelTransition?: { readonly isCurrent: () => boolean }
  lifecycleTransition?: { readonly isCurrent: () => boolean }
  preparing?: Promise<unknown>
  completing?: Promise<unknown>
  knownRuntimeDigest?: string
  permissionKey?: string
}

/** Keep asynchronous admission checks visible to a coordinated write. */
export async function trackServiceRendererCheck(
  entry: ServiceRendererBootstrapEntry,
  operation: () => Promise<boolean>,
): Promise<boolean> {
  const check = operation()
  entry.checks.add(check)
  try {
    return await check
  } finally {
    entry.checks.delete(check)
  }
}
