import type {
  NativeSubmissionScope,
  NativeSubmissionSelectionSnapshot,
} from './native-submission-controller-contracts.js'
import type { PreparedBase, PreparedOperation } from './native-submission-records.js'

export function revalidateNativeOperationSelection(
  operation: PreparedOperation,
  currentScope: NativeSubmissionScope,
  ports: {
    snapshot(scope: NativeSubmissionScope): NativeSubmissionSelectionSnapshot
    revalidatePending(prepared: PreparedBase): boolean
  },
) {
  try {
    if (operation.editBranch) {
      const snapshot = ports.snapshot(operation.scope)
      return snapshot.revision === operation.selectionRevision && !snapshot.pending && !snapshot.pendingProviderIntent
        && snapshot.effective.providerId === operation.pending.providerId
        && snapshot.effective.model === operation.pending.model
    }
    if (operation.selectionState === 'pending') return ports.revalidatePending(operation)
    const snapshot = ports.snapshot(currentScope)
    return snapshot.pendingProviderIntent === undefined
      && snapshot.revision === operation.selectionRevision && snapshot.pending === undefined
      && snapshot.effective.providerId === operation.pending.providerId
      && snapshot.effective.model === operation.pending.model
  } catch {
    return false
  }
}
