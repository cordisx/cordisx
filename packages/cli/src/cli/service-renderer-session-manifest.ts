import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'

/** Declaring Agent capabilities does not create an Agent/Session transport. */
export const unavailableAgentCapabilities: ReadonlySet<string> = new Set([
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

/** These native-only visual services can be declared as optional in a Web graph. */
export const unavailableOptionalVisualCapabilities: ReadonlySet<string> = new Set([
  'ui.extension-points.interact',
  'usage.read',
])

/** Keep the plugin usable in Web even when an Agent driver is not connected. */
export function isServiceRendererSessionManifest(value: unknown, pluginId: string): boolean {
  try {
    if (
      !value || typeof value !== 'object' || Array.isArray(value)
      || ![5, 6, 7, 8, 9, 10, 11, 12, 13, 16, 17].includes(Number((value as { schemaVersion?: unknown }).schemaVersion))
    ) return false
    const manifest = normalizePluginManifest(value, pluginId)
    if (manifest.schemaVersion === 1 || manifest.services.length !== 0) return false
    return manifest.capabilities.some(capability => unavailableAgentCapabilities.has(capability.name))
      && manifest.capabilities.every(capability =>
        capability.name === 'ui.extension-points.render'
        || unavailableAgentCapabilities.has(capability.name)
        || capability.required === false && unavailableOptionalVisualCapabilities.has(capability.name)
      )
  } catch {
    return false
  }
}
