import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V16 } from '../channel-exact-request-permissions.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V14,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V15,
} from '../launcher/latest-runtime-manifest.js'

const optional = new Set([
  'models.read',
  'tasks.catalog.read',
  'tasks.content.read',
  'tasks.create',
  'tasks.control',
  'turns.submit',
  'turns.control',
])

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
  return manifest.services.some(service => service?.kind === 'managed-backend')
    && manifest.services.every(service =>
      service && typeof service === 'object' && !Array.isArray(service)
      && (service.kind === 'managed-backend' || service.kind === 'platform-provider') && service.owner === 'host'
    )
    && manifest.capabilities.every(capability =>
      capability && typeof capability === 'object'
      && !Array.isArray(capability) && (capability.name === 'ui.extension-points.render'
        || capability.required === false && optional.has(capability.name))
    )
}
