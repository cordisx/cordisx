import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelectionProjection,
  NativeSubmitHookResult,
} from './native-provider-selection-contracts.js'
import type { NativeSubmissionIntent } from './native-provider-submission-policy.js'

export function nativeSpecialPrecheckFailure(input: {
  nextSend: NativeProviderSelectionProjection['nextSend']
  pending: NativeProviderSelectionProjection['pending']
  idle: boolean
}): string | undefined {
  if (input.nextSend === undefined && input.pending === undefined && input.idle) return undefined
  return input.pending?.blockedReason
    ?? (input.nextSend !== undefined || input.pending !== undefined
      ? 'unsupported-submission-intent'
      : 'CX-SEND-BUSY')
}

export function nativePassThroughReadback(input: {
  special: boolean
  idleSend: boolean
  ownsAdmission?: boolean
  unsynchronized: boolean
  scopeCurrent: boolean
  needsQueueProof: boolean
  before: MutableNativeSubmitAuthority
  live: MutableNativeSubmitAuthority
  projection: NativeProviderSelectionProjection
  revision: number
  intentUnacknowledged: boolean
  mutationActive: boolean
  intent: NativeSubmissionIntent
}, deny: (reason: string, visible?: boolean) => NativeSubmitHookResult): NativeSubmitHookResult {
  const { before, live, projection } = input
  if (input.idleSend && before.scope.threadId !== undefined && input.unsynchronized) return deny('CX-SEND-SYNC')
  if (!input.scopeCurrent) return deny('CX-SEND-SCOPE', false)
  if (input.special) {
    if (before.scope.threadId === undefined || live.scope.threadId !== before.scope.threadId) {
      return deny('CX-SEND-SCOPE', false)
    }
    if (input.ownsAdmission === false || !live.idle) return deny('CX-SEND-BUSY')
    if (
      live.nativeControlSignature !== before.nativeControlSignature
      || before.scope.composerId !== undefined && before.nativeControlSignature === undefined
    ) return deny('CX-SEND-MODEL')
    if (projection.effective === undefined || live.effective === undefined) return deny('CX-SEND-SYNC')
  }
  if (input.idleSend) {
    if (
      live.effective?.providerId !== before.effective?.providerId || live.effective?.model !== before.effective?.model
      || live.reasoningEffort !== before.reasoningEffort || live.serviceTier !== before.serviceTier
    ) return deny('CX-SEND-MODEL')
    if (
      projection.effective !== undefined && live.effective !== undefined
      && (live.effective.providerId !== projection.effective.providerId
        || live.effective.model !== projection.effective.model)
    ) return deny('CX-SEND-SYNC')
  }
  return !input.needsQueueProof && projection.available && projection.revision === input.revision
      && !input.intentUnacknowledged
      && projection.pendingProviderIntent === undefined && !input.mutationActive
      && (projection.pending === undefined
        || !input.special && projection.pending.sendOnly && input.intent !== 'ordinary-send')
    ? { allow: true }
    : deny('CX-SEND-PROJECTION')
}
