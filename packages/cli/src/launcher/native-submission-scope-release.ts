import type {
  NativeSubmissionControllerOptions,
  NativeSubmissionScope,
  NativeSubmissionSelectionSnapshot,
} from './native-submission-controller-contracts.js'
import { type Confirmation, type PreparedOperation, sameScope, scopeKey } from './native-submission-records.js'

export async function releaseNativeSubmissionScope(scope: NativeSubmissionScope, ports: {
  options: NativeSubmissionControllerOptions
  preparations: Map<AbortController, NativeSubmissionScope>
  confirmations: Map<string, Confirmation>
  operations: Map<string, PreparedOperation>
  releaseOperation(operation: PreparedOperation): Promise<void>
}): Promise<void> {
  const { options, preparations, confirmations, operations, releaseOperation } = ports
  options.logicalTurns?.releaseScope(scope)
  for (const [abort, owner] of preparations) if (sameScope(owner, scope)) abort.abort()
  const key = scopeKey(scope)
  for (const [id, confirmation] of confirmations) {
    if (confirmation.scopeKey === key) confirmations.delete(id)
  }
  await Promise.allSettled(
    [...operations.values()].filter(operation =>
      operation.scopeKey === key || (operation.boundScope !== undefined && sameScope(operation.boundScope, scope))
    ).map(releaseOperation),
  )
  let snapshot: NativeSubmissionSelectionSnapshot
  try {
    snapshot = options.selection.snapshot(scope)
  } catch {
    return
  }
  if (snapshot.pending !== undefined) {
    options.selection.clearPending({
      scope,
      expectedRevision: snapshot.revision,
      pendingGeneration: snapshot.pending.selectionGeneration,
    })
  }
}

export function clearNativeMismatchedPending(
  options: NativeSubmissionControllerOptions,
  scope: NativeSubmissionScope,
  snapshot: NativeSubmissionSelectionSnapshot,
): void {
  const pending = snapshot.pending
  if (pending === undefined || pending.threadId === scope.threadId) return
  options.selection.clearPending({
    scope,
    expectedRevision: snapshot.revision,
    pendingGeneration: pending.selectionGeneration,
  })
}
