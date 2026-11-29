import type { BrowserChannelActionsBridge } from './channel-actions-binding.js'
import type { ManagerModel } from './manager.js'

export function runtimeApprovalManagerModel(
  bridge: () => BrowserChannelActionsBridge | undefined,
): Pick<ManagerModel, 'runtimeApprovals'> {
  return bridge()?.approvalReviewAvailable
    ? {
      runtimeApprovals: (operation, handle, event) => bridge()!.runReviewedRuntimeApproval(operation, handle, event),
    }
    : {}
}
