import { expect, it, vi } from 'vitest'
import { NativeSelectionMutationGate } from '../packages/cli/src/renderer/native-selection-mutation-gate.js'

const action = {
  target: 'local',
  thread: 'thread-1',
  response: false,
  followUp: 'local',
  followUpThread: 'thread-1',
  defaultAction: 'steer',
  promptOverride: false,
}

function setup() {
  let scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread-1' }
  let navigation = 1
  let finish!: (value: 'accepted' | 'unavailable') => void
  const gate = new NativeSelectionMutationGate({
    disposed: () => false,
    scope: () => scope,
    navigationGeneration: () => navigation,
    turnGeneration: () => 1,
    turnBusy: () => false,
    publish: () => {},
    refuse: () => {},
  })
  const change = gate.track(scope, () =>
    new Promise<'accepted' | 'unavailable'>(resolve => {
      finish = resolve
    }))
  const dispatch = vi.fn(async () => ({ allow: true as const, operationToken: 'synthetic' }))
  return {
    gate,
    change,
    dispatch,
    finish: (value: 'accepted' | 'unavailable') => finish(value),
    navigate: () => {
      navigation++
      scope = { ...scope, navigationGeneration: navigation, threadId: 'thread-2' }
    },
  }
}

it('permits only the first send when clicked repeatedly while a choice is settling', async () => {
  const h = setup()
  const first = h.gate.submit(action, h.dispatch)
  await expect(h.gate.submit(action, h.dispatch)).resolves.toEqual({ allow: false })
  h.finish('accepted')
  await h.change
  await expect(first).resolves.toEqual({ allow: true, operationToken: 'synthetic' })
  expect(h.dispatch).toHaveBeenCalledTimes(1)
})

it.each(['failure', 'cancel', 'navigation'] as const)(
  'does not prepare or dispatch an old send after %s during selection',
  async reason => {
    const h = setup()
    const first = h.gate.submit(action, h.dispatch)
    if (reason === 'cancel') h.gate.cancelWaiting()
    if (reason === 'navigation') h.navigate()
    h.finish(reason === 'failure' ? 'unavailable' : 'accepted')
    await h.change
    await expect(first).resolves.toEqual({ allow: false })
    expect(h.dispatch).not.toHaveBeenCalled()
  },
)

it('keeps a newer user choice while cancelling the older waiting send', async () => {
  const h = setup()
  const first = h.gate.submit(action, h.dispatch)
  const newer = h.gate.track(
    { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread-1' },
    async () => 'accepted',
  )
  h.finish('accepted')
  await h.change
  await expect(newer).resolves.toBe('accepted')
  await expect(first).resolves.toEqual({ allow: false })
  expect(h.dispatch).not.toHaveBeenCalled()
})

it('does not replay an operation whose dispatch result is unknown', async () => {
  const h = setup()
  h.dispatch.mockRejectedValueOnce(new Error('synthetic result unknown'))
  const first = h.gate.submit(action, h.dispatch)
  h.finish('accepted')
  await h.change
  await expect(first).rejects.toThrow('synthetic result unknown')
  expect(h.dispatch).toHaveBeenCalledTimes(1)
})
