import type { ManagerModel } from './manager.js'
import type { RuntimeClosureScope } from './runtime-closure-scope.js'

/** Only the Host settings view may seed owner-projected Session IDs. */
export function runtimeOwnerAgentSessions(
  runtime: RuntimeClosureScope,
): Pick<ManagerModel, 'observeOwnerAgentPolicySessions'> {
  if (runtime.metadata()?.hostKind !== 'standalone' || runtime.metadata()?.standaloneInstalledPolicyReview !== true) {
    return {}
  }
  return {
    observeOwnerAgentPolicySessions(entries) {
      if (runtime.disposed || !Array.isArray(entries) || entries.length > 256) return
      for (const item of entries) {
        if (!item || typeof item.pluginId !== 'string' || typeof item.moduleGeneration !== 'string') continue
        const controller = runtime.activeController()?.(item.pluginId)
        if (
          !controller || !controller.principalLive || !controller.item.enabled || !controller.item.package
          || controller.item.package.moduleGeneration !== item.moduleGeneration
          || runtime.moduleGenerationOf()?.(controller) !== item.moduleGeneration
          || controller.status !== 'active'
            && !(controller.status === 'failed' && controller.item.standaloneUnavailable)
        ) continue
        try {
          runtime.broker()?.observeOwnerAgentSessions(controller.identity, item.sessionIds)
        } catch { /* A stale projection never grants or displays a new policy. */ }
      }
    },
  }
}
