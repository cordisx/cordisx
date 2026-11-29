import type { BrowserChannelActionsBridge } from './channel-actions-binding.js'
import type { ManagerModel } from './manager.js'

export function runtimeApprovalManagerModel(
  bridge: () => BrowserChannelActionsBridge | undefined,
): Pick<ManagerModel, 'runtimeApprovals' | 'channelTaskDefaults'> {
  return {
    ...(bridge()?.approvalReviewAvailable
      ? {
        runtimeApprovals: (operation, handle, event) => bridge()!.runReviewedRuntimeApproval(operation, handle, event),
      }
      : {}),
    ...(bridge()?.channelTaskReviewAvailable
      ? {
        channelTaskDefaults: (operation, handle, event) =>
          bridge()!.runReviewedChannelTaskDefaults(operation, handle, event),
      }
      : {}),
  }
}
