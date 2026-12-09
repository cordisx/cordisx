import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import {
  locateNativeModelSelectionControl,
  locateNativeQuestionModelTrigger,
  type NativeModelSelectionControl,
} from './adapter/native-model-provider-seat.js'
import { nativeModelProviderInteractionAllowed } from './adapter/native-model-provider-interaction.js'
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
  readonly composer?: HTMLElement | undefined
  readonly allowSubmitInertComposer?: boolean | undefined
  readonly allowQuestionControl?: boolean | undefined
}): MutableNativeSubmitAuthority {
  const { scope, state, turnBusy, control, visibleTrigger, composer } = input
  // Reading the native selection is safe while Codex temporarily marks only
  // this composer's layout inert during an already-initiated Send. Never use
  // this fallback for selection mutations or across modal isolation.
  const questionTrigger = input.allowQuestionControl && composer?.isConnected
    ? locateNativeQuestionModelTrigger(composer.ownerDocument, composer)
    : undefined
  const readControl = control
    ?? (questionTrigger === undefined ? undefined : locateNativeModelSelectionControl(questionTrigger))
    ?? (input.allowSubmitInertComposer && composer?.isConnected
        && visibleTrigger?.isConnected && composer.contains(visibleTrigger)
        && nativeModelProviderInteractionAllowed(visibleTrigger, { allowSubmitInertComposer: true })
      ? locateNativeModelSelectionControl(visibleTrigger)
      : undefined)
  return {
    scope,
    idle: state.available && !turnBusy,
    serviceTier: nativeSubmissionServiceTier(state),
    nativeControlSignature: nativeReadControlSignature(readControl),
    ...(state.unavailableReason === undefined ? {} : { unavailableReason: state.unavailableReason }),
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
