import type { NativeSubmissionScope } from './native-submission-controller-contracts.js'
import type { NativeDraftModelPreferenceValue } from './native-draft-model-preference.js'
import type {
  NativeProviderSelection,
  PendingNativeProviderChange,
} from '../renderer/native-provider-submission-policy.js'

export const key = (scope: NativeSubmissionScope): string =>
  JSON.stringify([
    scope.targetId,
    scope.rendererGeneration,
    scope.navigationGeneration,
    scope.threadId ?? null,
    scope.composerId ?? null,
  ])
export interface State {
  scope: NativeSubmissionScope
  revision: number
  nextGeneration: number
  effective?: NativeProviderSelection
  pendingProviderIntent?: Readonly<{ providerId: string; generation: number }>
  pending?: PendingNativeProviderChange
  draftPreference?: NativeDraftModelPreferenceValue
  draftUserSelected?: true
}
export const projection = (state: State) => ({
  available: state.effective !== undefined,
  revision: state.revision,
  ...(state.effective ? { effective: state.effective } : {}),
  ...(state.pendingProviderIntent ? { pendingProviderIntent: state.pendingProviderIntent } : {}),
  ...(state.pending === undefined
    ? {}
    : {
      pending: {
        providerId: state.pending.providerId,
        model: state.pending.model,
        generation: state.pending.selectionGeneration,
        ...(state.pending.sendOnly ? { sendOnly: true } : {}),
        ...(state.pending.blockedReason ? { blockedReason: state.pending.blockedReason } : {}),
      },
    }),
  ...(state.draftPreference === undefined ? {} : { draftPreference: state.draftPreference }),
})

/** Transfer an unchanged, exact draft selection into the newly created native thread. */
export function adoptCreatedEffective(
  states: Map<string, State>,
  threadSelections: Map<string, NativeProviderSelection>,
  source: NativeSubmissionScope,
  target: NativeSubmissionScope,
  expectedRevision: number,
  selection: NativeProviderSelection,
): boolean {
  if (
    source.threadId !== undefined || !target.threadId || source.targetId !== target.targetId
    || source.rendererGeneration !== target.rendererGeneration || source.composerId !== target.composerId
    || source.navigationGeneration !== target.navigationGeneration
  ) return false
  const prior = states.get(key(source)), next = states.get(key(target))
  if (
    !prior || prior.revision !== expectedRevision || prior.pending || prior.pendingProviderIntent
    || prior.effective?.providerId !== selection.providerId || prior.effective.model !== selection.model
    || next && (next.pending || next.pendingProviderIntent || next.revision !== 1 || next.nextGeneration !== 1
        || next.effective?.providerId !== selection.providerId || next.effective.model !== selection.model)
  ) return false
  states.set(key(target), { ...prior, scope: target })
  states.delete(key(source))
  threadSelections.set(target.threadId, selection)
  return true
}
