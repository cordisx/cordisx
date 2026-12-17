import {
  type NativeProviderSelection,
  revalidatePreparedNativeProviderChange,
} from '../renderer/native-provider-submission-policy.js'
import type {
  NativeSubmissionControllerOptions,
  NativeSubmissionRuntimeAuthority,
  NativeSubmissionScope,
} from './native-submission-controller-contracts.js'
import {
  type PreparedBase,
  type PreparedOperation,
  type SubmissionLease,
  validText,
} from './native-submission-records.js'

export function validNativePendingSelection(
  selection: NativeSubmissionControllerOptions['selection'],
  prepared: PreparedBase,
): boolean {
  const snapshot = selection.snapshot(prepared.scope)
  return snapshot.pendingProviderIntent?.generation === prepared.intentGeneration
    && snapshot.revision === prepared.selectionRevision
    && revalidatePreparedNativeProviderChange(
        { pending: prepared.pending, action: prepared.action },
        { action: prepared.action, ...(snapshot.pending === undefined ? {} : { pending: snapshot.pending }) },
      ).kind === 'dispatch'
}

/** Recheck the selected provider and model at the current native document scope. */
export function validNativeOperationSelection(
  selection: NativeSubmissionControllerOptions['selection'],
  operation: PreparedOperation,
  scope: NativeSubmissionScope,
  revalidatePending: (operation: PreparedOperation) => boolean,
): boolean {
  try {
    if (operation.selectionState === 'pending') return revalidatePending(operation)
    const snapshot = selection.snapshot(scope)
    return snapshot.pendingProviderIntent === undefined
      && snapshot.revision === operation.selectionRevision && snapshot.pending === undefined
      && snapshot.effective.providerId === operation.pending.providerId
      && snapshot.effective.model === operation.pending.model
  } catch {
    return false
  }
}

/** Validate image capability without treating an unknown declaration as a refusal. */
export async function validReservedNativeImage(input: {
  hasImage: boolean | undefined
  selection: NativeProviderSelection
  validate: ((selection: NativeProviderSelection) => Promise<boolean>) | undefined
  stillCurrent(): Promise<boolean>
}): Promise<true | false | 'image-unavailable'> {
  if (!input.hasImage) return true
  if (!(await input.validate?.(input.selection).catch(() => false) ?? false)) return 'image-unavailable'
  return await input.stillCurrent()
}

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

export type ResolvedThreadResumeSelection =
  | Readonly<{
    kind: 'ok'
    source: 'managed' | 'config' | 'remote' | undefined
    selection: NativeProviderSelection
    usedFallback: boolean
  }>
  | Readonly<{
    kind: 'reject'
    reason: 'unknown-provider' | 'provider-preparation-failed'
    startupReason?: import('@cordisx/protocol/startup/v1').StartupActionReasonV1
  }>

export async function resolveNativeThreadResumeSelection(
  options: Pick<
    NativeSubmissionControllerOptions,
    'startup' | 'providerSource' | 'resolveResumeFallbackModel' | 'validateSelection'
  >,
  input: Readonly<{ threadId: string; providerId: string; model?: string; managedOnly?: boolean }>,
  disposed: boolean,
): Promise<ResolvedThreadResumeSelection> {
  if (
    disposed || input.providerId === 'openai' || !validText(input.providerId, 128)
    || !validText(input.threadId, 512)
    || (input.model !== undefined && input.model !== '' && !validText(input.model, 512))
  ) return { kind: 'reject', reason: 'unknown-provider' }
  const requestedModel = typeof input.model === 'string' && input.model.length > 0 ? input.model : undefined
  const initialStartup = options.startup?.availability(input.providerId, requestedModel ?? '')
  if (initialStartup !== undefined && !initialStartup.available && initialStartup.reason !== 'model-unavailable') {
    return { kind: 'reject', reason: 'provider-preparation-failed', startupReason: initialStartup.reason }
  }
  const source = options.providerSource?.(input.providerId)
  if (input.managedOnly && source !== 'managed' && source !== 'remote') {
    return { kind: 'reject', reason: 'unknown-provider' }
  }
  if (options.providerSource !== undefined && source === undefined) {
    return { kind: 'reject', reason: 'unknown-provider' }
  }
  if (
    requestedModel !== undefined && initialStartup?.available !== false
    && await validNativeSubmissionSelection(options, { providerId: input.providerId, model: requestedModel })
  ) {
    return {
      kind: 'ok',
      source,
      selection: { providerId: input.providerId, model: requestedModel },
      usedFallback: false,
    }
  }
  const allowFallback = source === 'managed' || source === 'remote'
    || (options.providerSource === undefined && options.resolveResumeFallbackModel !== undefined)
  const fallback = allowFallback
    ? await options.resolveResumeFallbackModel?.(input.providerId).catch(() => undefined)
    : undefined
  if (fallback === undefined || !validText(fallback, 512)) {
    return initialStartup !== undefined && !initialStartup.available
      ? { kind: 'reject', reason: 'provider-preparation-failed', startupReason: initialStartup.reason }
      : { kind: 'reject', reason: 'unknown-provider' }
  }
  const fallbackStartup = options.startup?.availability(input.providerId, fallback)
  if (fallbackStartup !== undefined && !fallbackStartup.available) {
    return { kind: 'reject', reason: 'provider-preparation-failed', startupReason: fallbackStartup.reason }
  }
  if (!await validNativeSubmissionSelection(options, { providerId: input.providerId, model: fallback })) {
    return { kind: 'reject', reason: 'unknown-provider' }
  }
  return { kind: 'ok', source, selection: { providerId: input.providerId, model: fallback }, usedFallback: true }
}

export async function revalidateNativeOperationRuntime(
  runtime: NativeSubmissionRuntimeAuthority,
  operation: PreparedOperation,
  scope: NativeSubmissionScope,
  requireIdle: boolean,
): Promise<boolean> {
  if (operation.editBranch) {
    if (!operation.continuationThreadId || !operation.action.editTurnId || !runtime.readInterruptedTurn) return false
    return await runtime.revalidate(operation.scope, true)
      && await runtime.readInterruptedTurn(operation.scope) === operation.action.editTurnId
      && (await runtime.revalidateContinuation?.(operation.scope, operation.continuationThreadId, requireIdle) ?? false)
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

/** Resolve a created thread using its original document ownership when available. */
export async function createdNativeOperationScope(
  runtime: NativeSubmissionRuntimeAuthority,
  operation: PreparedOperation,
  threadId: string,
): Promise<NativeSubmissionScope | undefined> {
  return !validText(threadId, 512) ? undefined : operation.draftDocumentTimeOrigin !== undefined
    ? { ...operation.scope, threadId }
    : await runtime.resolveCreatedScope(operation.scope, threadId)
}
