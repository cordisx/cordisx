import { expect, it, vi } from 'vitest'
import { ChannelRuntimeSwitchFeedback } from '../packages/cli/src/launcher/channel-runtime-switch-feedback.js'

function fixture() {
  const event = {
    adapterId: 'feishu',
    accountId: 'account',
    tenantId: 'tenant',
    conversationId: 'chat',
    threadId: 'chat',
    semantics: 'conversation',
    kind: 'direct',
    eventId: 'event',
    messageId: 'message',
  }
  const state: any = {
    policy: { enabled: true, rules: [{ action: 'dispatch', effect: 'allow' }, { action: 'send', effect: 'allow' }] },
    inputs: { record: { input: { source: { event } } } },
    runtimeSwitches: { op: { id: 'op', recordId: 'record', state: 'queued' } },
  }
  const calls: string[] = []
  const access: any = {
    generation: 'generation',
    feedbackReact: vi.fn(async (_event, type) => {
      calls.push(`add:${type}`)
      return { reactionId: type, emojiType: type }
    }),
    feedbackRemove: vi.fn(async (_event, id) => {
      calls.push(`remove:${id}`)
      return { reactionId: id, removed: true }
    }),
  }
  const feedback = new ChannelRuntimeSwitchFeedback({
    store: { snapshot: () => structuredClone(state), mutate: async run => run(state) } as never,
    access: () => access,
    signal: new AbortController().signal,
  })
  return { state, event, access, calls, feedback }
}

it('reports switch progress and success only after the binding is applied', async () => {
  const f = fixture()
  await f.feedback.update('op')
  f.state.runtimeSwitches.op.state = 'dispatching'
  await f.feedback.update('op')
  expect(f.calls).toEqual(['add:Get', 'add:OnIt', 'remove:Get'])
  f.state.runtimeSwitches.op.state = 'applied'
  await f.feedback.update('op')
  await f.feedback.update('op')
  expect(f.calls).toEqual(['add:Get', 'add:OnIt', 'remove:Get', 'add:DONE', 'remove:OnIt'])
})

it.each([['failed', 'CrossMark'], ['unknown', 'OneSecond']] as const)(
  'does not report success when the result is %s',
  async (state, expected) => {
    const f = fixture()
    f.state.runtimeSwitches.op.state = state
    await f.feedback.update('op')
    expect(f.calls).toEqual([`add:${expected}`])
  },
)

it('does not replay an uncertain reaction or remove an unconfirmed receipt', async () => {
  const f = fixture()
  f.access.feedbackReact.mockRejectedValueOnce(new Error('lost receipt'))
  await f.feedback.update('op')
  await f.feedback.update('op')
  expect(f.access.feedbackReact).toHaveBeenCalledTimes(1)
  f.state.runtimeSwitches.op.state = 'failed'
  await f.feedback.update('op')
  expect(f.calls).toEqual(['add:CrossMark'])
  expect(f.access.feedbackRemove).not.toHaveBeenCalled()
})

it('does not send feedback after the original Channel policy is revoked', async () => {
  const f = fixture()
  f.state.policy.enabled = false
  await f.feedback.update('op')
  expect(f.calls).toEqual([])
})

it('reuses an owned reaction and retires it only when the switch advances', async () => {
  const f = fixture()
  f.state.inputs.record.feedback = { receivedReaction: { reactionId: 'existing', emojiType: 'Get' } }
  f.access.feedbackOwns = (_event: unknown, id: string) => id === 'existing'
  await f.feedback.update('op')
  expect(f.access.feedbackReact).not.toHaveBeenCalled()
  f.state.runtimeSwitches.op.state = 'dispatching'
  await f.feedback.update('op')
  expect(f.calls).toEqual(['add:OnIt', 'remove:existing'])
})

it('applies a newer state after an in-flight reaction settles', async () => {
  const f = fixture()
  let resolve!: (value: { reactionId: string; emojiType: string }) => void
  const slow = new Promise<{ reactionId: string; emojiType: string }>(done => {
    resolve = done
  })
  f.access.feedbackReact.mockImplementationOnce(async (_event, type) => {
    f.calls.push(`add:${type}`)
    return slow
  })
  const first = f.feedback.update('op')
  await vi.waitFor(() => expect(f.calls).toEqual(['add:Get']))
  f.state.runtimeSwitches.op.state = 'dispatching'
  const second = f.feedback.update('op')
  resolve({ reactionId: 'Get', emojiType: 'Get' })
  await Promise.all([first, second])
  expect(f.calls).toEqual(['add:Get', 'add:OnIt', 'remove:Get'])
})

it('does not react to a replaced event after reserving an attempt', async () => {
  const f = fixture()
  const mutate = vi.fn(async run => {
    const result = run(f.state)
    f.state.inputs.record.input.source.event = { ...f.event, messageId: 'different' }
    return result
  })
  const feedback = new ChannelRuntimeSwitchFeedback({
    store: { snapshot: () => structuredClone(f.state), mutate } as never,
    access: () => f.access,
    signal: new AbortController().signal,
  })
  await feedback.update('op')
  expect(f.calls).toEqual([])
})
