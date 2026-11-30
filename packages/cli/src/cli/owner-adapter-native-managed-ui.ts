import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { ManagedServiceUICapabilityMutation } from '../launcher/plugin-lifecycle-model.js'
import { MAX_MANAGED_SERVICE_UI_REQUEST_BYTES } from '../launcher/managed-service-ui-rpc.js'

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

/** Return a bounded failure to the requesting document when the owner rejects a read. */
export function createNativeManagedServiceUIBinding(owner: {
  managedServiceUI(
    operation: { readonly kind: 'managed-ui-read'; readonly payload: string },
    signal?: AbortSignal,
  ): Promise<unknown>
}) {
  return {
    async handleBindingValue(payload: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
      let requestId = 'invalid'
      try {
        if (Buffer.byteLength(payload) > MAX_MANAGED_SERVICE_UI_REQUEST_BYTES) throw new Error('unavailable')
        const value: unknown = JSON.parse(payload)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unavailable')
        const candidate = (value as Record<string, unknown>).requestId
        if (typeof candidate !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(candidate)) {
          throw new Error('unavailable')
        }
        requestId = candidate
        const response = await owner.managedServiceUI({ kind: 'managed-ui-read', payload }, signal)
        if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('unavailable')
        const result = response as Record<string, unknown>
        if (result.requestId !== requestId || typeof result.ok !== 'boolean') throw new Error('unavailable')
        return result
      } catch {
        return { requestId, ok: false, code: 'owner-unavailable' }
      }
    },
  }
}
