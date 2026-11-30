import { useEffect } from 'react'
import type { ManagerModel } from '../../manager.js'
import type { PluginManagementBinding } from '../../management-binding.js'

/** Refresh only owner-projected policy targets, without executing plugin operations. */
export function useOwnerAgentPolicyRefresh(
  model: ManagerModel,
  binding: PluginManagementBinding | undefined,
  enabled: boolean,
): void {
  useEffect(() => {
    if (!enabled || !binding || !model.observeOwnerAgentPolicySessions) return undefined
    let live = true, pending = false
    const refresh = async () => {
      if (!live || pending) return
      pending = true
      try {
        const snapshot = await binding.query()
        if (live && snapshot.ownerAgentPolicySessions) {
          model.observeOwnerAgentPolicySessions?.(snapshot.ownerAgentPolicySessions)
        }
      } catch {
        /* Keep the existing view during a temporary interruption. */
      } finally {
        pending = false
      }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 5_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [enabled, binding, model])
}
