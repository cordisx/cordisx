import type { PluginRuntimePreflight } from '../launcher/plugin-lifecycle-model.js'
import { lifecycleAffectedPlugins, type ServiceOwnerLifecycleFence } from './service-owner-lifecycle-fence.js'
import { inspectServiceRendererInitialPackage, loadServiceRendererPackage } from './service-renderer-projection.js'
import type { createManagerManagedServiceUIBridge } from './manager-managed-service-ui.js'

/** A native mutation may retire Web graphs that cannot safely run the candidate. */
export async function requiresManagerLifecycleQuiescence(
  homeDir: string,
  mutation: PluginRuntimePreflight,
  allowOwnedChannelToggle?: (mutation: PluginRuntimePreflight) => boolean,
) {
  const ids = lifecycleAffectedPlugins(mutation)
  let unavailable = false
  for (const id of ids) {
    for (
      const item of [
        mutation.previous.plugins.find(plugin => plugin.id === id),
        mutation.candidate.plugins.find(plugin => plugin.id === id),
      ]
    ) {
      if (!item) continue
      try {
        await loadServiceRendererPackage(homeDir, item)
      } catch {
        const inspected = await inspectServiceRendererInitialPackage(homeDir, item)
        // Preserve the normal rejection for service-backed or unverifiable graphs.
        const ownedChannel = id === 'channel' && mutation.targetId === id
          && allowOwnedChannelToggle?.(mutation) === true
        if ((!inspected.safeToOmit && !ownedChannel) || !inspected.staged.browserArtifact) return false
        unavailable = true
      }
    }
  }
  return unavailable
}

/** Hold Web admission closed while the native lifecycle publishes a new snapshot. */
export async function reserveQuiescedManagerLifecycle(input: {
  readonly quiesce: () => Promise<{ isCurrent(): boolean; release(): boolean; fence(): void }>
  readonly managedUI: ReturnType<typeof createManagerManagedServiceUIBridge>
  readonly mutation?: PluginRuntimePreflight
}): Promise<ServiceOwnerLifecycleFence> {
  const managers = await input.quiesce()
  let managed: Awaited<ReturnType<typeof input.managedUI.reserveTransition>>
  try {
    managed = await input.managedUI.reserveTransition(
      undefined,
      input.mutation
        ? {
          transactionId: input.mutation.transactionId,
          affectedPluginIds: lifecycleAffectedPlugins(input.mutation),
        }
        : undefined,
    )
  } catch (error) {
    try {
      if (!managers.release()) managers.fence()
    } catch {
      try {
        managers.fence()
      } catch { /* Preserve the acquisition failure. */ }
    }
    throw error
  }
  let ended = false
  const current = () => !ended && managers.isCurrent() && managed.isCurrent()
  const fence = () => {
    if (ended) return
    ended = true
    try {
      managed.fence()
    } finally {
      managers.fence()
    }
  }
  const settle = (changed: boolean, rolledBack = false) => {
    try {
      if (
        current() && (changed ? managed.resume(rolledBack ? 'rollback' : 'commit') : managed.cancel())
        && managers.release()
      ) {
        ended = true
        return true
      }
    } catch { /* An unconfirmed release must stay fenced. */ }
    fence()
    return false
  }
  return {
    isCurrent: current,
    cancel: () => settle(false),
    abort: () => settle(true, true),
    beforeRollback: async () => current() && await managed.prepareRollback(),
    finish: async rolledBack => settle(true, rolledBack),
    fence,
  }
}
