import { describe, expect, it } from 'vitest'
import {
  refreshedNativeComposerSelection,
  settledBackgroundComposerSelection,
} from '../packages/cli/src/renderer/native-composer-refresh.js'
import type { NativeModelSelectionControl } from '../packages/cli/src/renderer/adapter/native-model-provider-seat.js'

describe('native thread reasoning readback', () => {
  const control = {
    model: 'model',
    reasoningEffort: 'low',
    reasoningEfforts: ['low', 'high'],
    serviceTierKnown: true,
    serviceTier: null,
  } as NativeModelSelectionControl
  const projection = { available: true, revision: 1, effective: { providerId: 'provider', model: 'model' } }
  const baseline = (reasoningEffort: unknown, provider = 'provider', model = 'model') => ({
    config: { model_reasoning_effort: 'low' },
    thread: { id: 'thread', modelProvider: provider, model, reasoningEffort },
  })

  it('reads persisted high on a cold composer rather than the transient low control', () => {
    expect(refreshedNativeComposerSelection('thread', baseline('high'), control, projection, false).reasoningEffort)
      .toBe('high')
  })

  it('keeps persisted effort when the independent background read settles', () => {
    expect(
      settledBackgroundComposerSelection('thread', baseline('high'), control, projection, false, undefined)
        .reasoningEffort,
    ).toBe('high')
  })

  it('does not restore a prior confirmed high over persisted intentional low', () => {
    const confirmed = {
      available: true,
      busy: false,
      modelProvider: 'provider',
      model: 'model',
      reasoningEffort: 'high',
    }
    expect(
      refreshedNativeComposerSelection('thread', baseline('low'), control, projection, false, confirmed)
        .reasoningEffort,
    ).toBe('low')
  })

  it('does not adopt settings from a different thread with the same model and provider', () => {
    const data = baseline('high')
    data.thread.id = 'another-thread'
    expect(refreshedNativeComposerSelection('thread', data, control, projection, false).reasoningEffort).toBe('low')
  })

  it.each([
    baseline('high', 'other-provider'),
    baseline('high', 'provider', 'other-model'),
    baseline('unsupported'),
  ])('does not borrow unconfirmed or mismatched persisted effort: %j', data => {
    expect(refreshedNativeComposerSelection('thread', data, control, projection, false).reasoningEffort).toBe('low')
  })
})
