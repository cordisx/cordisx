import type { NativeModelSelectionControl } from './adapter/native-model-provider-seat.js'
import { locateNativeModelSelectionControl } from './adapter/native-model-provider-seat.js'
import { nativeModelProviderInteractionAllowed } from './adapter/native-model-provider-interaction.js'
import type { NativeProviderSelection, NativeProviderSelectionProjection } from './native-provider-selection-client.js'
import type {
  NativeProviderSelectionClient,
  NativeProviderSelectionCommandChannel,
} from './native-provider-selection-client.js'
import type { CatalogReasoningLookup } from './native-model-reasoning.js'
import { stageModelNextSend, validateNextSendSelection } from './native-next-send-selection.js'

/** First-turn routing uses the Host's validated draft, not an existing native thread update. */
export function assertNativeHomeDraftSynchronization(
  owner: { composer: HTMLElement | undefined; trigger: HTMLElement | undefined },
  threadId: string | undefined,
  selection: NativeProviderSelection,
  client: NativeProviderSelectionClient,
): void {
  const home = owner.composer ?? owner.trigger?.closest<HTMLElement>('[data-codex-composer-root]')
  const draft = client.snapshot().nextSend
  if (
    home?.isConnected === true && home.getAttribute('data-composer-placement') === 'home'
    && threadId === undefined && draft?.providerId === selection.providerId && draft.model === selection.model
  ) return
  throw new Error('Native existing thread unavailable')
}

/** Bind a native list read to its catalog source, not a different thread's effective provider. */
export const nativeProviderModelList = (
  providerId: string,
  request: (params: Record<string, unknown>) => Promise<unknown>,
) =>
(params: Record<string, unknown>): Promise<unknown> => request({ ...params, modelProvider: providerId })

/** Native Send may make only its own layout inert before checking a staged draft. */
export function validateOwnedNextSend(
  selection: NonNullable<NativeProviderSelectionProjection['nextSend']>,
  control: NativeModelSelectionControl | undefined,
  trigger: HTMLElement | undefined,
  composer: HTMLElement | undefined,
  channel: NativeProviderSelectionCommandChannel,
  reasoning: CatalogReasoningLookup,
  effective?: NativeProviderSelection,
): Promise<boolean> {
  const owner = composer ?? trigger?.closest<HTMLElement>('[data-codex-composer-root]')
  const readControl = control ?? (owner?.isConnected && trigger?.isConnected && owner.contains(trigger)
      && nativeModelProviderInteractionAllowed(trigger, { allowSubmitInertComposer: true })
    ? locateNativeModelSelectionControl(trigger)
    : undefined)
  return validateNextSendSelection(selection, readControl, channel, reasoning, effective)
}

/** An absent native option is not permission to invent or rename a service model. */
export function nativeHomeModelStage(
  threadId: string | undefined,
  providerId: string | undefined,
  target: NativeProviderSelection,
  control: NativeModelSelectionControl,
  projection: NativeProviderSelectionProjection,
  options: Readonly<{ source: 'preference'; expectedRevision: number }> | undefined,
): { readonly guardedPreference: boolean } | false | undefined {
  if (
    threadId !== undefined || target.providerId === 'openai'
  ) return undefined
  if (
    options === undefined
    && (target.providerId !== providerId || control.models.some(model => model.id === target.model))
  ) {
    return undefined
  }
  if (
    options !== undefined && projection.draftPreference?.reasoningEffort === undefined
    && (target.providerId !== providerId || control.models.some(model => model.id === target.model))
  ) return undefined
  if (options === undefined) return { guardedPreference: false }
  const preference = projection.draftPreference
  return options.expectedRevision === projection.revision && preference?.providerId === target.providerId
      && (preference.model === undefined || preference.model === target.model)
    ? { guardedPreference: true }
    : false
}

/** Stage busy and first-turn choices through the same validated next-send path. */
export function nativeModelDraftSelection(
  state: { threadId?: string; modelProvider?: string },
  target: NativeProviderSelection,
  control: NativeModelSelectionControl,
  client: NativeProviderSelectionClient,
  channel: NativeProviderSelectionCommandChannel,
  reasoning: CatalogReasoningLookup,
  options: Readonly<{ source: 'preference'; expectedRevision: number }> | undefined,
  busy: boolean,
  current: () => boolean,
): Promise<'accepted' | 'busy' | 'unavailable'> | undefined {
  const projection = client.snapshot()
  // An explicit return to the effective model cancels the Host's pending choice.
  // Do not turn that cancellation into another draft while retaining its staged effort.
  if (
    options === undefined && !busy && projection.pending !== undefined
    && target.providerId === state.modelProvider && target.providerId === projection.effective?.providerId
    && target.model === projection.effective.model
  ) return undefined
  const home = nativeHomeModelStage(state.threadId, state.modelProvider, target, control, projection, options)
  if (home === false) return Promise.resolve('unavailable')
  if (!home && (options !== undefined || !busy && projection.nextSend === undefined)) return undefined
  return stageModelNextSend(
    target,
    control,
    channel,
    reasoning,
    client,
    () => current() && (!home?.guardedPreference || client.snapshot().revision === options!.expectedRevision),
    home?.guardedPreference ? projection.draftPreference?.reasoningEffort : undefined,
  )
}
