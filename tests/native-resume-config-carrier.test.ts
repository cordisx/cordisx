import { expect, it } from 'vitest'
import { persistedResumeEffort } from '../packages/cli/assets/launcher/native-managed-resume.mjs'

it('uses the actual Desktop resume config carrier instead of an unsupported top-level field', () => {
  expect(persistedResumeEffort({ config: { keep: true }, reasoningEffort: null }, { reasoningEffort: 'high' }))
    .toEqual({ config: { keep: true, model_reasoning_effort: 'high' } })
})
it('does not replace an explicitly selected resume effort', () => {
  expect(persistedResumeEffort({ reasoningEffort: 'low' }, { reasoningEffort: 'high' })).toEqual({})
})
