import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import {
  locateNativeModelSelectionControl,
  type NativeModelSelectionControl,
} from './adapter/native-model-provider-seat.js'
import { nativeSubmissionServiceTier, type SelectionSnapshot } from './native-model-provider-state.js'
import { nativeReadControlSignature } from './native-provider-read-admission.js'
import type { MutableNativeSubmitAuthority, NativeSubmissionScope } from './native-provider-selection-contracts.js'

/** Snapshot the current native control and Host selection without changing either. */
export function nativeProviderSelectionAuthority(input: {
  readonly scope: NativeSubmissionScope
  readonly state: SelectionSnapshot
  readonly turnBusy: boolean
  readonly control: NativeModelSelectionControl | undefined
  readonly visibleTrigger: HTMLElement | undefined
}): MutableNativeSubmitAuthority {
  const { scope, state, turnBusy, control, visibleTrigger } = input
  return {
    scope,
    idle: state.available && !turnBusy,
    serviceTier: nativeSubmissionServiceTier(state),
    nativeControlSignature: nativeReadControlSignature(control),
    ...(isModelReasoningEffort(state.reasoningEffort) ? { reasoningEffort: state.reasoningEffort } : {}),
    ...(state.modelProvider === undefined || state.model === undefined
      ? {}
      : {
        effective: {
          providerId: state.modelProvider,
          model: visibleTrigger?.isConnected
            ? locateNativeModelSelectionControl(visibleTrigger)?.model ?? state.model
            : state.model,
        },
      }),
  }
}
