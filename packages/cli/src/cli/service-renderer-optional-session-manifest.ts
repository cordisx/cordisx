import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'

/** Optional runtime declarations do not create a standalone Agent/Session transport. */
export const unavailableOptionalAgentCapabilities: ReadonlySet<string> = new Set([
  'agents.create',
  'agents.resume',
  'agents.get',
  'agents.message.submit',
  'agents.message.cancel',
  'agents.cancel',
  'agents.live.subscribe',
  'sessions.get',
  'sessions.read',
  'sessions.subscribe',
  'approvals.request',
  'approvals.answer',
])

/** These native-only services can be declared as optional in a Web graph. */
export const unavailableOptionalVisualCapabilities: ReadonlySet<string> = new Set([
  'ui.extension-points.interact',
  'usage.read',
])

export function isServiceRendererOptionalSessionManifest(value: unknown, pluginId: string): boolean {
  try {
    if (
      !value || typeof value !== 'object' || Array.isArray(value)
      || ![5, 10, 11, 12, 13, 16].includes(Number((value as { schemaVersion?: unknown }).schemaVersion))
    ) return false
    const manifest = normalizePluginManifest(value, pluginId)
    if (manifest.schemaVersion === 1 || manifest.services.length !== 0) return false
    return manifest.capabilities.some(capability => unavailableOptionalAgentCapabilities.has(capability.name))
      && manifest.capabilities.every(capability =>
        capability.name === 'ui.extension-points.render'
        || capability.required === false && (unavailableOptionalAgentCapabilities.has(capability.name)
            || unavailableOptionalVisualCapabilities.has(capability.name))
      )
  } catch {
    return false
  }
}
