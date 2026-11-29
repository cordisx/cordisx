import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'

/** Optional Session declarations do not create a standalone Session transport. */
export function isServiceRendererOptionalSessionManifest(value: unknown, pluginId: string): boolean {
  try {
    if (
      !value || typeof value !== 'object' || Array.isArray(value)
      || ![5, 10, 11, 12, 13, 16].includes(Number((value as { schemaVersion?: unknown }).schemaVersion))
    ) return false
    const manifest = normalizePluginManifest(value, pluginId)
    if (manifest.schemaVersion === 1 || manifest.services.length !== 0) return false
    const sessionNames = ['sessions.get', 'sessions.read', 'sessions.subscribe']
    return manifest.capabilities.some(capability => sessionNames.includes(capability.name))
      && manifest.capabilities.every(capability =>
        capability.name === 'ui.extension-points.render'
        || capability.required === false && sessionNames.includes(capability.name)
      )
  } catch {
    return false
  }
}
