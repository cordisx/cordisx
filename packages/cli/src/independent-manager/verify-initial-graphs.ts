import type { CordisXRuntimeHandle } from '../renderer/runtime-shared.js'
import type { ManagerRendererGraph } from './graph-stage-loader.js'
import type { createManagerRendererLifecycleClient } from './lifecycle-client.js'

type Runtime = Parameters<typeof createManagerRendererLifecycleClient>[0]['runtime']

/** Verify that the initial plugin generation graphs match the admitted runtime scope. */
export function verifyInitialGraphs(
  initialGraphs: readonly ManagerRendererGraph[],
  runtime: Runtime & Pick<CordisXRuntimeHandle, 'configuredPluginGraphGenerations'>,
  scope: { readonly profileId: string; readonly generation: string },
  isGuestReadOnly = false,
): void {
  if (isGuestReadOnly) return
  const active = runtime.activePluginGeneration()
  const epoch = runtime.pluginRegistryEpoch()
  if (
    !active || active.recordKind !== 'active' || active.profileId !== scope.profileId
    || active.runtimeGeneration !== scope.generation || !Array.isArray(active.plugins)
    || !Number.isSafeInteger(epoch) || epoch < 0
  ) throw new Error('manager-runtime-stale')
  const plugins = new Map(active.plugins.map(plugin => [plugin.id, plugin]))
  if (plugins.size !== active.plugins.length) throw new Error('manager-runtime-stale')
  const configured = runtime.configuredPluginGraphGenerations?.() ?? []
  if (!Array.isArray(configured) || configured.length > 256) throw new Error('manager-runtime-stale')
  const configuredById = new Map(configured.map(plugin => [plugin.pluginId, plugin]))
  if (
    configuredById.size !== configured.length
    || configured.some(plugin =>
      !plugin || typeof plugin.pluginId !== 'string'
      || typeof plugin.moduleGeneration !== 'string' || plugins.has(plugin.pluginId)
    )
    || configured.some(plugin =>
      !initialGraphs.some(graph =>
        graph.pluginId === plugin.pluginId && graph.moduleGeneration === plugin.moduleGeneration
      )
    )
  ) throw new Error('manager-runtime-stale')
  for (const graph of initialGraphs) {
    const plugin = plugins.get(graph.pluginId)
    const configuredPlugin = configuredById.get(graph.pluginId)
    if (plugin === undefined) {
      if (configuredPlugin?.moduleGeneration !== graph.moduleGeneration) throw new Error('manager-runtime-stale')
    } else if (!plugin.enabled || plugin.moduleGeneration !== graph.moduleGeneration) {
      throw new Error('manager-runtime-stale')
    }
  }
}
