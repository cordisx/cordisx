import type { NativeModelSelectionControl } from './adapter/native-model-provider-seat.js'
import type {
  NativeProviderSelectionClient,
  NativeProviderSelectionCommandChannel,
  NativeProviderSelectionProjection,
} from './native-provider-selection-client.js'
import { isModelReasoningEffort } from '../model-reasoning-capabilities.js'
import { type CatalogReasoningLookup, resolveTargetReasoning } from './native-model-reasoning.js'

type SelectionTarget = { readonly providerId: string; readonly model: string }

function supportsEffort(
  target: SelectionTarget,
  effort: string,
  control: NativeModelSelectionControl,
  reasoning: CatalogReasoningLookup,
  current?: SelectionTarget,
): boolean {
  const efforts = resolveTargetReasoning(target, effort, control.models, reasoning).efforts
  return efforts.includes(effort)
    || efforts.length === 0 && current?.providerId === target.providerId && current.model === target.model
      && control.model === target.model && control.reasoningEfforts.includes(effort)
}

/** Safe metadata validation only. No selection, credentials, or native mutation. */
export async function validateNextSendSelection(
  selection: NonNullable<NativeProviderSelectionProjection['nextSend']>,
  control: NativeModelSelectionControl | undefined,
  channel: NativeProviderSelectionCommandChannel,
  reasoning: CatalogReasoningLookup,
  current?: SelectionTarget,
): Promise<boolean> {
  if (!control) return false
  if (selection.providerId === 'openai') {
    if (!control.models.some(model => model.id === selection.model && !model.disabled)) return false
  } else {
    if (!channel.catalogRead) return false
    try {
      const catalog = await channel.catalogRead()
      if (
        !catalog.some(provider =>
          provider.providerId === selection.providerId
          && provider.models.some(model => model.id === selection.model)
        )
      ) return false
    } catch {
      return false
    }
  }
  return selection.reasoningEffort === undefined
    || supportsEffort(selection, selection.reasoningEffort, control, reasoning, current)
}

export async function stageModelNextSend(
  target: { providerId: string; model: string },
  control: NativeModelSelectionControl,
  channel: NativeProviderSelectionCommandChannel,
  reasoning: CatalogReasoningLookup,
  client: NativeProviderSelectionClient,
  current: () => boolean,
  preferredEffort?: string,
): Promise<'accepted' | 'busy' | 'unavailable'> {
  const generation = client.reserveDraftEdit()
  if (
    preferredEffort !== undefined && (
      !isModelReasoningEffort(preferredEffort)
      || !resolveTargetReasoning(target, preferredEffort, control.models, reasoning).efforts.includes(preferredEffort)
    )
  ) return 'unavailable'
  const effort = resolveTargetReasoning(
    target,
    preferredEffort ?? client.snapshot().nextSend?.reasoningEffort ?? control.reasoningEffort,
    control.models,
    reasoning,
  ).effort
  const draft = {
    ...target,
    ...(isModelReasoningEffort(effort) ? { reasoningEffort: effort } : {}),
  }
  if (!await validateNextSendSelection(draft, control, channel, reasoning) || !current()) return 'unavailable'
  return client.stageNextSend(draft, generation) ? 'accepted' : 'busy'
}

export function stageEffortNextSend(
  target: { providerId: string; model: string },
  effort: string,
  control: NativeModelSelectionControl | undefined,
  reasoning: CatalogReasoningLookup,
  client: NativeProviderSelectionClient,
  current?: SelectionTarget,
): 'accepted' | 'busy' | 'unavailable' {
  if (
    !control || !isModelReasoningEffort(effort)
    || !supportsEffort(target, effort, control, reasoning, current)
  ) {
    return 'unavailable'
  }
  return client.stageNextSend({
      ...target,
      reasoningEffort: effort,
    })
    ? 'accepted'
    : 'busy'
}
