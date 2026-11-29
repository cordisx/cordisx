import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { serviceRendererReviewedReadCapabilities } from '../service-renderer-read-capabilities.js'

const unavailableOptional = new Set([
  'tasks.content.read',
  'tasks.create',
  'tasks.control',
  'turns.submit',
  'turns.control',
  'sessions.get',
  'sessions.read',
  'sessions.subscribe',
])

/** Only read operations with an owner-backed staging path may be required by a Web graph. */
export function isServiceRendererModelManifest(value: unknown, pluginId: string): boolean {
  try {
    if (
      !value || typeof value !== 'object' || Array.isArray(value)
      || ![4, 5, 10, 11, 12, 13, 16].includes(Number((value as { schemaVersion?: unknown }).schemaVersion))
    ) return false
    const manifest = normalizePluginManifest(value, pluginId)
    if (manifest.schemaVersion === 1 || manifest.services.length !== 0) return false
    return manifest.capabilities.some(capability => serviceRendererReviewedReadCapabilities.has(capability.name))
      && manifest.capabilities.every(capability =>
        capability.name === 'models.read'
          ? Object.keys(capability.scope).every(key => key === 'providers')
          : capability.name === 'tasks.catalog.read'
          ? Object.keys(capability.scope).every(key => ['providers', 'cwdRoots', 'sessions'].includes(key))
          : capability.name === 'ui.extension-points.render'
            || capability.required === false && unavailableOptional.has(capability.name)
      )
  } catch {
    return false
  }
}
