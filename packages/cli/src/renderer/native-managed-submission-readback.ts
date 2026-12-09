import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelectionProjection,
  NativeSubmissionScope,
  PendingNativeProviderSelection,
} from './native-provider-selection-contracts.js'
import type { NormalizedNativeSubmissionAction } from './native-provider-submission-policy.js'
import {
  sameNativePendingSelection as samePending,
  sameNativeSubmissionScope as sameScope,
} from './native-provider-read-admission.js'

export function nativeManagedSubmissionCurrent(
  scope: NativeSubmissionScope,
  lifetime: number,
  sequence: number,
  revision: number,
  pending: PendingNativeProviderSelection | undefined,
  action: NormalizedNativeSubmissionAction,
  ports: {
    authority(): MutableNativeSubmitAuthority
    scopeCurrent(scope: NativeSubmissionScope, lifetime: number): boolean
    admission: number | undefined
    projection: NativeProviderSelectionProjection
    intentUnacknowledged: boolean
  },
) {
  const live = ports.authority()
  return pending !== undefined && ports.scopeCurrent(scope, lifetime) && ports.admission === sequence
    && live.idle && live.scope.threadId === action.threadId && action.intent === 'ordinary-send'
    && ports.projection.available && !ports.intentUnacknowledged && ports.projection.pendingProviderIntent === undefined
    && ports.projection.revision === revision
    && samePending(ports.projection.pending, pending)
}

export function nativeSubmissionRejection(reason: string) {
  return reason === 'unsupported-submission-intent' || reason === 'provider-switch-unsupported'
      || reason === 'provider-switch-reconciliation-required'
    ? reason
    : 'submission-rejected'
}

export function nativeScopeCurrent(
  scope: NativeSubmissionScope,
  lifetime: number,
  disposed: boolean,
  currentLifetime: number,
  currentScope: NativeSubmissionScope,
) {
  return !disposed && lifetime === currentLifetime && sameScope(scope, currentScope)
}
export function nativeProjectionCurrent(
  scope: NativeSubmissionScope,
  generation: number,
  revision: number,
  disposed: boolean,
  currentGeneration: number,
  currentScope: NativeSubmissionScope,
  currentRevision: number,
) {
  return !disposed && generation === currentGeneration && sameScope(scope, currentScope)
    && Number.isSafeInteger(revision) && revision >= currentRevision
}

export function createNativeManagedReadback(
  authority: () => MutableNativeSubmitAuthority,
  scopeCurrent: (scope: NativeSubmissionScope, lifetime: number) => boolean,
  admission: () => number | undefined,
  projection: () => NativeProviderSelectionProjection,
  intentUnacknowledged: () => boolean,
) {
  return (
    scope: NativeSubmissionScope,
    lifetime: number,
    sequence: number,
    revision: number,
    pending: PendingNativeProviderSelection | undefined,
    action: NormalizedNativeSubmissionAction,
  ) =>
    nativeManagedSubmissionCurrent(scope, lifetime, sequence, revision, pending, action, {
      authority,
      scopeCurrent,
      admission: admission(),
      projection: projection(),
      intentUnacknowledged: intentUnacknowledged(),
    })
}

export function validNativeDraftStage(
  generation: number,
  draftGeneration: number,
  disposed: boolean,
  submitting: boolean,
  intentUnacknowledged: boolean,
  projection: NativeProviderSelectionProjection,
) {
  return !(
    disposed || generation !== draftGeneration || submitting || intentUnacknowledged
    || projection.pendingProviderIntent !== undefined || !projection.available
    || projection.pending?.blockedReason === 'provider-switch-reconciliation-required'
  )
}
