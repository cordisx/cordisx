import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../permission-persistence.js'
import type { ManagerRendererChannelContext } from './manager-renderer-sessions.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import type { ServiceRendererBootstrapEntry } from './service-renderer-bootstrap-state.js'
import type { ManagerPolicyTarget } from './service-renderer-installed-permission.js'

/** A policy projection is not a grant: the source graph remains owned by the Launcher. */
export function developmentManagerPermissionTarget(input: {
  readonly entry: ServiceRendererBootstrapEntry
  readonly context: ManagerRendererChannelContext
  readonly lifecycle: OwnerRendererLifecycle
  readonly current: () => boolean
  readonly initialRead?: true
}): ManagerPolicyTarget {
  const invalid = (): never => {
    throw new Error('renderer-development-permission-unavailable')
  }
  const { entry, context } = input
  const plugin = entry.developmentPlugin
  const snapshot = entry.snapshot
  const initialRead = input.initialRead === true && context.admitted !== true
  if (
    !plugin || !snapshot || !entry.bootstrapConfirmed || context.signal.aborted
    || context.admitted !== true && !initialRead || !input.current()
    || initialRead && (!entry.releasePermissionFence || entry.lifecycleTransition || entry.channelTransition
        || entry.pendingIdentity)
    || entry.peer.identity.rendererId !== context.rendererId || !attachmentEqual(input.lifecycle.snapshot(), snapshot)
  ) return invalid()
  const bindingContext = initialRead ? { ...context, admitted: true } : context
  const binding = plugin.binding(bindingContext)
  if (!entry.leases.includes(binding.lease)) return invalid()
  const identity = Object.freeze({ id: plugin.pluginId, source: binding.alias })
  const ownerIdentity = Object.freeze({ id: plugin.pluginId, source: binding.original.source })
  const artifact = Object.freeze({
    version: binding.candidate.build.version,
    integrity: binding.candidate.build.digest,
  })
  const current = () => {
    try {
      const next = plugin.binding(bindingContext)
      return input.current() && entry.bootstrapConfirmed && entry.developmentPlugin === plugin
        && entry.snapshot === snapshot && entry.leases.includes(binding.lease)
        && attachmentEqual(input.lifecycle.snapshot(), snapshot) && next.identity === binding.identity
        && next.alias === binding.alias && next.lease === binding.lease
        && attachmentEqual(next.original, binding.original)
        && (!initialRead || !!entry.releasePermissionFence && !entry.lifecycleTransition && !entry.channelTransition
            && !entry.pendingIdentity)
    } catch {
      return false
    }
  }
  if (!current()) return invalid()
  return Object.freeze({
    kind: 'configured-plugin' as const,
    identity,
    ownerIdentity,
    moduleGeneration: binding.lease.moduleGeneration,
    digest: binding.candidate.build.digest,
    artifact,
    isCurrent: current,
    project(records: readonly CordisXPersistedPermissionPolicyRecord[]) {
      if (!current()) return invalid()
      const policies = binding.identity.projectManagerPolicies(bindingContext, binding.alias, plugin.pluginId, records)
      if (!current()) return invalid()
      return { identity, moduleGeneration: binding.lease.moduleGeneration, policies }
    },
    resolve(records: readonly CordisXPersistedPermissionPolicyRecord[]) {
      if (!current()) return invalid()
      const policies = binding.identity.resolveManagerPolicies(bindingContext, binding.alias, plugin.pluginId, records)
      if (!current()) return invalid()
      return policies
    },
  })
}
