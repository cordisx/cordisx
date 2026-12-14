import type { NativeProviderSelection } from '../renderer/native-provider-submission-policy.js'
import type {
  NativeSubmissionControllerOptions,
  NativeSubmissionRuntimeAuthority,
  NativeSubmissionScope,
} from './native-submission-controller-contracts.js'
import type { PreparedOperation, SubmissionLease } from './native-submission-records.js'

export async function validNativeSubmissionSelection(
  options: Pick<NativeSubmissionControllerOptions, 'startup' | 'validateSelection'>,
  selection: NativeProviderSelection,
): Promise<boolean> {
  try {
    const available = () => options.startup?.availability(selection.providerId, selection.model)?.available !== false
    return available() && (await options.validateSelection?.(selection) ?? true) && available()
  } catch {
    return false
  }
}

export async function validNativeSubmissionLease(lease: SubmissionLease): Promise<boolean> {
  try {
    return await lease.validate?.() ?? true
  } catch {
    return false
  }
}

export async function revalidateNativeOperationRuntime(
  runtime: NativeSubmissionRuntimeAuthority,
  operation: PreparedOperation,
  scope: NativeSubmissionScope,
  requireIdle: boolean,
): Promise<boolean> {
  if (operation.editBranch) {
    if (!operation.continuationThreadId || !operation.action.editTurnId || !runtime.readEditableTurn) return false
    try {
      return await runtime.revalidate(operation.scope, true)
        && await runtime.readEditableTurn(operation.scope, operation.action.editTurnId) === operation.action.editTurnId
        && (await runtime.revalidateContinuation?.(operation.scope, operation.continuationThreadId, requireIdle)
          ?? false)
        && await runtime.revalidate(operation.scope, true)
    } catch {
      return false
    }
  }
  if (requireIdle && operation.action.intent === 'resume-interrupted') {
    if (
      operation.continuationThreadId !== undefined || operation.boundScope !== undefined || !scope.threadId
      || operation.action.resumeTurnId === undefined || !runtime.readInterruptedTurn
    ) return false
    try {
      return await runtime.revalidate(scope, true)
        && await runtime.readInterruptedTurn(scope) === operation.action.resumeTurnId
        && await runtime.revalidate(scope, true)
    } catch {
      return false
    }
  }
  return operation.continuationThreadId !== undefined
    ? await runtime.revalidateContinuation?.(operation.scope, operation.continuationThreadId, requireIdle) ?? false
    : operation.draftDocumentTimeOrigin !== undefined && runtime.revalidateDraftDocument !== undefined
    ? await runtime.revalidateDraftDocument(scope, operation.draftDocumentTimeOrigin, requireIdle)
    : await runtime.revalidate(scope, requireIdle, operation.boundScope ? operation.scope : undefined)
}
