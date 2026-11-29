import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { ManagedServiceUICapabilityMutation } from '../launcher/plugin-lifecycle-model.js'

/** Reject any service UI capability that is not bound to this owner's active package. */
export function parseNativeManagedServiceCapabilities(
  value: unknown,
  active: CordisXPluginActivationRecordV1,
): readonly ManagedServiceUICapabilityMutation[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('adapter-managed-ui-unavailable')
  const ids = new Set<string>(), tokens = new Set<string>()
  return value.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('adapter-managed-ui-unavailable')
    const item = raw as Record<string, unknown>
    const plugin = active.plugins.find(candidate => candidate.id === item.pluginId && candidate.enabled)
    if (
      Object.keys(item).some(key => !['pluginId', 'pluginGeneration', 'token', 'startup'].includes(key))
      || !plugin || typeof item.pluginId !== 'string' || typeof item.pluginGeneration !== 'string'
      || item.pluginGeneration !== plugin.moduleGeneration || typeof item.token !== 'string'
      || !/^[a-f0-9]{64}$/u.test(item.token) || item.startup !== undefined && item.startup !== true
      || ids.has(item.pluginId) || tokens.has(item.token)
    ) throw new Error('adapter-managed-ui-unavailable')
    ids.add(item.pluginId)
    tokens.add(item.token)
    return {
      pluginId: item.pluginId,
      pluginGeneration: item.pluginGeneration,
      token: item.token,
      ...(item.startup === true ? { startup: true as const } : {}),
    }
  })
}
