import { expect, it } from 'vitest'
import { platformObservation } from '../packages/cli/src/platform-observation.js'

it('recognizes only the existing read operations, including legacy catalog reads', () => {
  expect(platformObservation('platform-models', undefined)).toBe(true)
  for (const operation of [undefined, 'list', 'read', 'models', 'runtime-targets']) {
    expect(platformObservation('platform-tasks', operation)).toBe(true)
  }
  for (const operation of ['create', 'submit', 'control-task', 'control-turn', 'unknown', null, {}]) {
    expect(platformObservation('platform-tasks', operation)).toBe(false)
  }
})
