import type {
  MutableNativeSubmitAuthority,
  NativeProviderSelectionProjection,
} from './native-provider-selection-contracts.js'
import { validNativeOperationToken as validToken } from './native-provider-read-admission.js'

/** Client readback complements the Host edit token and stopped-turn fence. */
export function validNativeEditReadback(input: {
  token: string
  destination: string
  effectiveSend: boolean
  admission: number | undefined
  sequence: number
  before: MutableNativeSubmitAuthority
  live: MutableNativeSubmitAuthority
  actionThread: string | undefined
  scopeCurrent: boolean
  verifiedGeneration: number
  projectionGeneration: number
  projection: NativeProviderSelectionProjection
  revision: number
  intentUnacknowledged: boolean
  selectionActive: boolean
  unsynchronized: boolean
}) {
  const {
    token,
    destination,
    effectiveSend,
    admission,
    sequence,
    before,
    live,
    actionThread,
    scopeCurrent,
    verifiedGeneration,
    projectionGeneration,
    projection,
    revision,
    intentUnacknowledged,
    selectionActive,
    unsynchronized,
  } = input
  const effective = projection.effective
  return !(
    !validToken(token) || !effectiveSend || admission !== sequence || !live.idle
    || typeof destination !== 'string' || !destination || destination.length > 512
    || /[\0\r\n]/u.test(destination) || destination === before.scope.threadId
    || !scopeCurrent || actionThread !== live.scope.threadId
    || verifiedGeneration !== projectionGeneration || !projection.available
    || projection.revision !== revision || projection.pending || projection.pendingProviderIntent
    || intentUnacknowledged || selectionActive || unsynchronized
    || !effective || before.effective?.providerId !== effective.providerId
    || before.effective.model !== effective.model
    || live.effective?.providerId !== effective.providerId || live.effective.model !== effective.model
    || live.reasoningEffort !== before.reasoningEffort || live.serviceTier !== before.serviceTier
    || live.nativeControlSignature !== before.nativeControlSignature
    || before.scope.composerId !== undefined && before.nativeControlSignature === undefined
  )
}
