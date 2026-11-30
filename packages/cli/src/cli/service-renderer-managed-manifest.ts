import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V16 } from '../channel-exact-request-permissions.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V14,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V15,
} from '../launcher/latest-runtime-manifest.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { isServiceRendererPlatformDeclaration } from './service-renderer-model-manifest.js'
import {
  unavailableOptionalAgentCapabilities,
  unavailableOptionalVisualCapabilities,
} from './service-renderer-optional-session-manifest.js'

/** Synchronous declaration check; package integrity and service modules are verified separately by the owner. */
export function isServiceRendererManagedManifest(value: unknown, pluginId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const manifest = value as Record<string, unknown>
  const supportedVersion = manifest.schemaVersion === 14 && manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V14
    || manifest.schemaVersion === 15 && manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V15
    || manifest.schemaVersion === 16 && manifest.$schema === CORDISX_PLUGIN_MANIFEST_SCHEMA_V16
  if (
    !supportedVersion || manifest.id !== pluginId || !Array.isArray(manifest.services)
    || !Array.isArray(manifest.capabilities)
  ) return false
  const servicesSupported = manifest.services.some(service => service?.kind === 'managed-backend')
    && manifest.services.every(service =>
      service && typeof service === 'object' && !Array.isArray(service)
      && (service.kind === 'managed-backend' || service.kind === 'platform-provider') && service.owner === 'host'
    )
  if (!servicesSupported) return false
  try {
    const normalized = normalizePluginManifest(value, pluginId)
    return normalized.schemaVersion !== 1
      && normalized.capabilities.every(capability =>
        capability.name === 'ui.extension-points.render' || isServiceRendererPlatformDeclaration(capability)
        || capability.required === false && (unavailableOptionalAgentCapabilities.has(capability.name)
            || unavailableOptionalVisualCapabilities.has(capability.name))
      )
  } catch {
    return false
  }
}
