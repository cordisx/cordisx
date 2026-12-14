import type {
  NativeSubmissionControllerOptions,
  NativeSubmissionPreparation,
  NativeSubmissionScope,
  NativeSubmissionSelectionSnapshot,
} from './native-submission-controller-contracts.js'
import type {
  NativeProviderSelection,
  NormalizedNativeSubmissionAction,
} from '../renderer/native-provider-submission-policy.js'
import {
  type PreparedOperation,
  remoteConfig,
  scopeKey,
  type SubmissionLease,
  validText,
} from './native-submission-records.js'

/** A source-preserving edit has its own exact stopped-turn admission. */
export async function prepareNativeEditBranch(input: {
  options: NativeSubmissionControllerOptions
  scope: NativeSubmissionScope
  action: NormalizedNativeSubmissionAction
  snapshot: NativeSubmissionSelectionSnapshot
  operations: Map<string, PreparedOperation>
  prepareRemote(selection: NativeProviderSelection, scope: NativeSubmissionScope): Promise<SubmissionLease>
  validSelection(selection: NativeProviderSelection): Promise<boolean>
  validateLease(lease: SubmissionLease): Promise<boolean>
  revalidateOperationSelection(operation: PreparedOperation, scope: NativeSubmissionScope): boolean
  releaseOperation(operation: PreparedOperation): Promise<void>
  createId(): string
  now(): number
  operationTtlMs: number
  disposed(): boolean
}): Promise<NativeSubmissionPreparation> {
  const {
    options,
    scope,
    action,
    snapshot,
    operations,
    prepareRemote,
    validSelection,
    validateLease,
    revalidateOperationSelection,
    releaseOperation,
    createId,
    now,
    operationTtlMs,
  } = input
  const key = scopeKey(scope)
  const sourceCurrent = async (): Promise<boolean> => {
    try {
      return !input.disposed() && await options.runtime.revalidate(scope, true)
        && await options.runtime.readEditableTurn?.(scope, action.editTurnId) === action.editTurnId
        && await options.runtime.revalidate(scope, true)
    } catch {
      return false
    }
  }
  if (
    action.editTurnId === undefined || action.intent !== 'edit-retry' || !scope.threadId || snapshot.pending
    || snapshot.pendingProviderIntent
    || options.providerSource?.(snapshot.effective.providerId) !== 'remote'
    || !options.existingThread.continue || !options.runtime.readEditableTurn
    || !await sourceCurrent()
    || !await validSelection(snapshot.effective)
  ) return { kind: 'reject', reason: 'stale-operation' }
  let credential: SubmissionLease
  try {
    credential = await prepareRemote(snapshot.effective, scope)
  } catch {
    return { kind: 'reject', reason: 'provider-preparation-failed' }
  }
  const token = createId()
  if (!validText(token, 256) || token.length < 16 || operations.has(token)) {
    await credential.dispose()
    return { kind: 'reject', reason: 'stale-operation' }
  }
  const operation: PreparedOperation = {
    scope,
    scopeKey: key,
    action,
    pending: { ...snapshot.effective, selectionGeneration: snapshot.revision },
    selectionRevision: snapshot.revision,
    token,
    configOverrides: {
      ...remoteConfig(snapshot.effective, credential),
      ...(action.reasoningEffort ? { model_reasoning_effort: action.reasoningEffort } : {}),
    },
    credential,
    serviceGeneration: credential.serviceGeneration,
    expiresAt: now() + operationTtlMs,
    selectionState: 'effective',
    state: 'available',
    editBranch: true,
  }
  operations.set(token, operation)
  const current = (): boolean =>
    !input.disposed() && operations.get(token) === operation && operation.state === 'available'
    && operation.expiresAt > now() && revalidateOperationSelection(operation, scope)
  const validOperation = async (): Promise<boolean> =>
    current() && await validateLease(credential) && await validSelection(operation.pending)
    && await sourceCurrent() && current() && await validateLease(credential) && current()
  let orphanDestination: string | undefined
  try {
    if (!await validOperation()) throw new Error('Edit source changed')
    const fork = await options.existingThread.continue({
      scope,
      threadId: scope.threadId,
      providerId: snapshot.effective.providerId,
      model: snapshot.effective.model,
      configOverrides: operation.configOverrides,
      operationToken: token,
      beforeTurnId: action.editTurnId,
    })
    if (!validText(fork.threadId, 512) || fork.threadId === scope.threadId) throw new Error('Invalid edit destination')
    if (operations.get(token) !== operation) {
      orphanDestination = fork.threadId
      throw new Error('Edit operation released')
    }
    operation.continuationThreadId = fork.threadId
    if (!await validOperation()) throw new Error('Edit source changed')
    return {
      kind: 'allow-original',
      operationToken: token,
      continuation: { sourceThreadId: scope.threadId, threadId: fork.threadId },
    }
  } catch {
    if (operations.get(token) === operation) await releaseOperation(operation)
    else if (orphanDestination && operation.state !== 'consumed') {
      // Cancellation/expiry may have released the lease before the fork returned.
      // The normal release could not retire a destination it did not yet know.
      await options.existingThread.discardContinuation?.({
        threadId: orphanDestination,
        operationToken: token,
      })
    }
    return { kind: 'reject', reason: 'provider-preparation-failed' }
  }
}
