import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { serviceRendererReviewedInstallCapabilities } from '../service-renderer-capabilities.js'
import { isRuntimeExactRequestDeclaration } from '../runtime-exact-request-permissions.js'
import {
  unavailableAgentCapabilities,
  unavailableOptionalVisualCapabilities,
} from './service-renderer-session-manifest.js'

/** Only capabilities backed by the service's scoped Platform bridge can run in Web. */
export function isServiceRendererPlatformDeclaration(
  capability: { readonly name: string; readonly scope: object },
): boolean {
  return isRuntimeExactRequestDeclaration(capability)
    ? serviceRendererReviewedInstallCapabilities.has(capability.name)
    : capability.name === 'models.read'
    ? Object.keys(capability.scope).every(key => key === 'providers')
    : capability.name === 'tasks.catalog.read'
    ? Object.keys(capability.scope).every(key => ['providers', 'cwdRoots', 'sessions'].includes(key))
    : capability.name === 'tasks.create'
    ? Object.keys(capability.scope).every(key => ['providers', 'cwdRoots'].includes(key))
    : serviceRendererReviewedInstallCapabilities.has(capability.name)
      && Object.keys(capability.scope).every(key => ['providers', 'cwdRoots', 'sessions'].includes(key))
}

/** Allow bridged operations and unavailable Agent declarations; writes remain unavailable during staging. */
export function isServiceRendererModelManifest(value: unknown, pluginId: string): boolean {
  try {
    if (
      !value || typeof value !== 'object' || Array.isArray(value)
      || ![4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 16, 17].includes(
        Number((value as { schemaVersion?: unknown }).schemaVersion),
      )
    ) return false
    const manifest = normalizePluginManifest(value, pluginId)
    if (manifest.schemaVersion === 1 || manifest.services.length !== 0) return false
    return manifest.capabilities.some(capability => serviceRendererReviewedInstallCapabilities.has(capability.name))
      && manifest.capabilities.every(capability =>
        isServiceRendererPlatformDeclaration(capability)
        || capability.name === 'ui.extension-points.render'
        || unavailableAgentCapabilities.has(capability.name)
        || capability.required === false && unavailableOptionalVisualCapabilities.has(capability.name)
      )
  } catch {
    return false
  }
}
