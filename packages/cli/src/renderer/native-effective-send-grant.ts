import type { NormalizedNativeSubmissionAction } from './native-provider-submission-policy.js'
import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelectionCommandChannel,
  NativeProviderSelectionProjection,
} from './native-provider-selection-contracts.js'
import { validNativeOperationToken } from './native-provider-read-admission.js'
import type { NativeSendFailureCode } from './native-send-failure.js'

type OrdinaryPreparation = Extract<Awaited<ReturnType<NativeProviderSelectionCommandChannel['submissionPrepare']>>, {
  status: 'allow-original' | 'pass-through'
}>

/** Check one prepared ordinary send. A remote binding also requires its own current operation token. */
export function effectiveSendFailure(input: {
  action: NormalizedNativeSubmissionAction
  before: MutableNativeSubmitAuthority
  live: MutableNativeSubmitAuthority
  prepared: OrdinaryPreparation
  projection: NativeProviderSelectionProjection
  revision: number
  ownsAdmission: boolean
  scopeCurrent: boolean
  generationCurrent: boolean
  selectionActive: boolean
  intentUnacknowledged: boolean
  unsynchronized: boolean
}): NativeSendFailureCode | undefined {
  const { action, before, live, prepared, projection } = input
  if (action.intent !== 'ordinary-send') return 'CX-SEND-INTENT'
  if (
    !input.scopeCurrent || before.scope.threadId === undefined || action.threadId !== before.scope.threadId
    || action.threadId !== live.scope.threadId
  ) return 'CX-SEND-SCOPE'
  if (
    before.nativeControlSignature !== live.nativeControlSignature
    || (before.scope.composerId !== undefined && before.nativeControlSignature === undefined)
  ) return 'CX-SEND-CONTROLS'
  if (!before.idle || !live.idle || input.selectionActive) return 'CX-SEND-BUSY'
  if (
    !input.ownsAdmission || prepared.status === 'allow-original'
      && (!validNativeOperationToken(prepared.operationToken) || prepared.projection !== undefined
        || prepared.continuation !== undefined)
  ) return 'CX-SEND-ADMISSION'
  if (
    !projection.available || !input.generationCurrent || projection.revision !== input.revision
    || projection.pending !== undefined || projection.pendingProviderIntent !== undefined
    || input.intentUnacknowledged || projection.effective === undefined
  ) return 'CX-SEND-PROJECTION'
  if (input.unsynchronized) return 'CX-SEND-SYNC'
  const effective = projection.effective
  if (
    before.effective?.providerId !== effective.providerId || before.effective.model !== effective.model
    || live.effective?.providerId !== effective.providerId || live.effective.model !== effective.model
    || live.reasoningEffort !== before.reasoningEffort || live.serviceTier !== before.serviceTier
  ) return 'CX-SEND-MODEL'
  return undefined
}
