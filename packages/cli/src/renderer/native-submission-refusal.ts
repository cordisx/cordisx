import type { NativeSubmissionOrchestratorDescriptor } from './adapter/native-submission-action-normalizer.js'
import type { NativeSubmitHookResult } from './native-provider-selection-contracts.js'
import { type NativeSendFailureCode, nativeSendFailureCode } from './native-send-failure.js'
import { traceNativeSendRefusal } from './native-send-diagnostics.js'

export function createNativeSubmissionRefusal(
  disposed: () => boolean,
  rejected: (reason: NativeSendFailureCode) => void,
) {
  const notice = (reason: string): void => {
    if (!disposed()) rejected(nativeSendFailureCode(reason))
  }
  return {
    notice,
    deny(descriptor: NativeSubmissionOrchestratorDescriptor, reason: string, visible = true): NativeSubmitHookResult {
      traceNativeSendRefusal(descriptor, nativeSendFailureCode(reason))
      if (visible) notice(reason)
      return { allow: false }
    },
  }
}
