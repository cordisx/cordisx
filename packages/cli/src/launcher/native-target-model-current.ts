import { pluginPreferenceBindingRef } from '../model-catalog/plugin-preference-authority.js'
import type { ManagementPreferenceData } from '../model-catalog/management-overlay.js'
import type { NativeManagedGatewayConnectionSession } from './managed-service-native-connection.js'
import type { ManagedServiceStartupAuthority } from './managed-service-startup-authority.js'
import type { ManagedCatalogComposition } from './model-catalog/managed-catalog-composition.js'

/** Check only the selected provider's live connection, local overlay and startup admission. */
export function nativeTargetModelCurrent(input: {
  managed(): ManagedCatalogComposition | undefined
  pluginPreferencesEnabled(): boolean
  preferences(): ManagementPreferenceData | undefined
  startup?: ManagedServiceStartupAuthority | undefined
}) {
  return (providerId: string, model: string, session: NativeManagedGatewayConnectionSession): boolean => {
    const managed = input.managed()
    if (managed?.owns(providerId)) return managed.isCurrentNativeConnection(providerId, model, session.value)
    if (!session.value.models.aliases.some(entry => entry.gatewayModelId === model)) return false
    if (input.pluginPreferencesEnabled()) {
      const preferences = input.preferences()
      if (!preferences) return false
      const ref = pluginPreferenceBindingRef({ pluginId: session.value.service.pluginId, providerId })
      const binding = preferences.bindings.find(entry => entry.bindingRef === ref)
      if (binding?.entries.some(entry => entry.id === model && entry.blocked)) return false
    }
    if (input.startup?.hasProvider(providerId)) {
      const target = input.startup.providerReference(providerId)
      if (!target || target.pluginId !== session.value.service.pluginId) return false
      const admission = input.startup.nativeCatalogAdmission(target)
      if (!admission.available || !admission.modelIds.has(model)) return false
    }
    return true
  }
}
