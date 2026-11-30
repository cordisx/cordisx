import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import type { createManagerManagedServiceUIBridge } from './manager-managed-service-ui.js'
import type { ManagedServiceUICapabilityMutation, PluginRuntimeMutation } from '../launcher/plugin-lifecycle-model.js'

/** Native adapters without a UI session receive no service UI capabilities. */
export async function projectOwnerManagedServiceUI(
  bridge: Pick<ReturnType<typeof createManagerManagedServiceUIBridge>, 'hasRendererSession' | 'projectTransition'>,
  mutation: PluginRuntimeMutation,
  rendererId: string,
  owners: ReadonlyMap<string, string>,
  isNativeAdapter: boolean,
): Promise<readonly ManagedServiceUICapabilityMutation[]> {
  if (isNativeAdapter && !bridge.hasRendererSession(rendererId)) return []
  return await bridge.projectTransition(mutation, rendererId, owners)
}

/** Expose only session-local, read-only service UI aliases to one native adapter. */
export function createOwnerAdapterManagedServiceUI(input: {
  readonly profileId: string
  readonly generation: string
  readonly snapshot: () => { readonly active: CordisXPluginActivationRecordV1 }
  readonly capabilities: () => readonly ManagedServiceUICapabilityMutation[]
  readonly bridge: ReturnType<typeof createManagerManagedServiceUIBridge>
}) {
  return async (operation: Record<string, unknown>, context: OwnerAdapterManagementContext): Promise<unknown> => {
    if (!context.current(false) || context.signal.aborted) throw new Error('adapter-managed-ui-unavailable')
    const session = {
      profileId: input.profileId,
      ownerGeneration: input.generation,
      rendererId: context.rendererId,
      signal: context.signal,
      admitted: context.live(),
    }
    if (operation.kind === 'managed-ui-bootstrap') {
      if (Object.keys(operation).length !== 1) throw new Error('adapter-managed-ui-unavailable')
      const active = input.snapshot().active
      if (active.profileId !== input.profileId || active.runtimeGeneration !== input.generation) {
        throw new Error('adapter-managed-ui-unavailable')
      }
      const owners = new Map(
        active.plugins.filter(plugin => plugin.enabled).map(plugin => [plugin.id, plugin.moduleGeneration]),
      )
      const selected = input.capabilities().filter(capability =>
        owners.get(capability.pluginId) === capability.pluginGeneration
      )
      const result = input.bridge.projectInitial(
        session,
        new Map(selected.map(capability => [capability.pluginId, capability.pluginGeneration])),
      )
      if (!context.current(false) || context.signal.aborted) throw new Error('adapter-managed-ui-unavailable')
      return result
    }
    if (operation.kind === 'managed-ui-read') {
      if (Object.keys(operation).length !== 2 || typeof operation.payload !== 'string') {
        throw new Error('adapter-managed-ui-unavailable')
      }
      const request = input.bridge.channel.prepare(operation.payload, session)
      if (request.mode !== 'read' || request.managedServiceAuthentication || request.managedServiceAccountToggle) {
        throw new Error('adapter-managed-ui-unavailable')
      }
      const result = await request.dispatch()
      if (!context.current(false) || context.signal.aborted) throw new Error('adapter-managed-ui-unavailable')
      return result
    }
    throw new Error('adapter-managed-ui-unavailable')
  }
}
