import { expect, it } from 'vitest'
import { adoptCreatedEffective, key, type State } from '../packages/cli/src/launcher/native-submission-cdp-state.js'

it('moves only the exact unchanged draft selection into its created thread', () => {
  const source = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, composerId: 'composer' }
  const target = { ...source, threadId: 'thread' }
  const selection = { providerId: 'provider', model: 'model' }
  const original: State = { scope: source, revision: 4, nextGeneration: 3, effective: selection }
  const states = new Map([[key(source), original]])
  const threads = new Map<string, typeof selection>()
  expect(adoptCreatedEffective(states, threads, source, target, 3, selection)).toBe(false)
  expect(adoptCreatedEffective(states, threads, source, { ...target, targetId: 'other' }, 4, selection)).toBe(false)
  expect(adoptCreatedEffective(states, threads, source, { ...target, rendererGeneration: 'other' }, 4, selection))
    .toBe(false)
  expect(adoptCreatedEffective(states, threads, source, { ...target, navigationGeneration: 2 }, 4, selection))
    .toBe(false)
  expect(adoptCreatedEffective(states, threads, source, target, 4, { ...selection, model: 'different' })).toBe(false)
  expect(states.get(key(source))).toBe(original)
  expect(adoptCreatedEffective(states, threads, source, target, 4, selection)).toBe(true)
  expect(states.has(key(source))).toBe(false)
  expect(states.get(key(target))).toMatchObject({ scope: target, revision: 4, effective: selection })
  expect(threads.get('thread')).toEqual(selection)
})
