import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import { serviceRendererReviewedInstallCapabilities } from '../service-renderer-capabilities.js'
import { isRuntimeExactRequestDeclaration } from '../runtime-exact-request-permissions.js'
import {
  unavailableOptionalAgentCapabilities,
  unavailableOptionalVisualCapabilities,
} from './service-renderer-optional-session-manifest.js'

/** Require only operations with an owner-backed Web path; writes remain unavailable during staging. */
export function isServiceRendererModelManifest(value: unknown, pluginId: string): boolean {
  try {
    if (
      !value || typeof value !== 'object' || Array.isArray(value)
      || ![4, 5, 10, 11, 12, 13, 16].includes(Number((value as { schemaVersion?: unknown }).schemaVersion))
    ) return false
    const manifest = normalizePluginManifest(value, pluginId)
    if (manifest.schemaVersion === 1 || manifest.services.length !== 0) return false
    return manifest.capabilities.some(capability => serviceRendererReviewedInstallCapabilities.has(capability.name))
      && manifest.capabilities.every(capability =>
        isRuntimeExactRequestDeclaration(capability)
          ? serviceRendererReviewedInstallCapabilities.has(capability.name)
          : capability.name === 'models.read'
          ? Object.keys(capability.scope).every(key => key === 'providers')
          : capability.name === 'tasks.catalog.read'
          ? Object.keys(capability.scope).every(key => ['providers', 'cwdRoots', 'sessions'].includes(key))
          : capability.name === 'tasks.create'
          ? Object.keys(capability.scope).every(key => ['providers', 'cwdRoots'].includes(key))
          : serviceRendererReviewedInstallCapabilities.has(capability.name)
          ? Object.keys(capability.scope).every(key => ['providers', 'cwdRoots', 'sessions'].includes(key))
          : capability.name === 'ui.extension-points.render'
            || capability.required === false && (unavailableOptionalAgentCapabilities.has(capability.name)
                || unavailableOptionalVisualCapabilities.has(capability.name))
      )
  } catch {
    return false
  }
}
