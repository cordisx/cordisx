import { expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  channelGoalSource,
  channelSteerParent,
  claimChannelGoalSteer,
  claimChannelSteer,
  reconcileChannelJob,
} from '../packages/cli/src/launcher/channel-conversation-steer.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import {
  type ChannelConversationState,
  ChannelConversationStore,
} from '../packages/cli/src/launcher/channel-conversation-store.js'
import { sameChannelPrincipal } from '../packages/cli/src/launcher/channel-source-principal.js'
import { channelTerminalOwner } from '../packages/cli/src/launcher/channel-terminal-delivery.js'

function fixture() {
  const event = {
    adapterId: 'feishu',
    accountId: 'bot',
    tenantId: 'tenant',
    conversationId: 'group',
    kind: 'group',
    threadId: 'topic',
    semantics: 'topic',
    actor: { userId: 'alice' },
  }
  const state = {
    policy: parseChannelConversationPolicy({ enabled: true }),
    continuations: {},
    liveTakeovers: {},
    inputs: Object.fromEntries(
      ['parent', 'first', 'second'].map((
        id,
        i,
      ) => [id, {
        accepted: true,
        routed: true,
        sequence: i + 1,
        input: { source: { event: structuredClone(event) } },
      }]),
    ),
    jobs: {
      parent: {
        id: 'parent',
        recordId: 'parent',
        bindingId: 'binding',
        sessionId: 'session',
        state: 'running',
        turnId: 'turn',
      },
      first: { id: 'first', recordId: 'first', bindingId: 'binding', sessionId: 'session', state: 'queued' },
      second: { id: 'second', recordId: 'second', bindingId: 'binding', sessionId: 'session', state: 'queued' },
    },
    bindings: { binding: { state: 'active', mode: 'deliver', sessionId: 'session' } },
  } as unknown as ChannelConversationState
  return { state, event }
}
it('claims an automatic goal turn using the preceding Channel sender, then steers later inputs in order', () => {
  const { state } = fixture()
  state.jobs.parent!.state = 'completed'
  expect(channelGoalSource(state, 'first')?.id).toBe('parent')
  expect(claimChannelGoalSteer(state, 'second', 'goal-turn')).toBeUndefined()
  expect(claimChannelGoalSteer(state, 'first', 'goal-turn', 'parent')?.id).toBe('goal-turn:goal-turn')
  expect(state.jobs.first).toMatchObject({ state: 'dispatching', steeredInto: 'goal-turn' })
  expect(claimChannelGoalSteer(state, 'first', 'goal-turn')).toBeUndefined()
  state.jobs.first!.state = 'running'
  expect(claimChannelSteer(state, 'second')?.turnId).toBe('goal-turn')
})
it('does not adopt a goal from a different principal or past an unresolved sibling', () => {
  const first = fixture().state
  first.jobs.parent!.state = 'completed'
  first.inputs.first!.input.source.event.actor = { userId: 'bob' } as never
  expect(channelGoalSource(first, 'first')).toBeUndefined()
  const second = fixture().state
  second.jobs.parent!.state = 'reconciliation-required'
  expect(channelGoalSource(second, 'first')).toBeUndefined()
  const third = fixture().state
  third.jobs.parent!.state = 'completed'
  expect(claimChannelGoalSteer(third, 'first', 'goal-turn', 'other')).toBeUndefined()
})
it('claims multiple same-sender supplements in order and never resubmits a claimed job', () => {
  const { state } = fixture()
  expect(claimChannelSteer(state, 'second')).toBeUndefined()
  expect(claimChannelSteer(state, 'first')?.id).toBe('parent')
  expect(claimChannelSteer(state, 'first')).toBeUndefined()
  expect(claimChannelSteer(state, 'second')).toBeUndefined()
  state.jobs.first!.state = 'running'
  expect(claimChannelSteer(state, 'second')?.id).toBe('parent')
  expect(state.jobs.second).toMatchObject({ steeredInto: 'turn', steerParent: 'parent', finalDeliveryEnabled: false })
})
it('keeps a crashed steer reservation uncertain after reopening instead of submitting it again', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-steer-recovery-'))
  try {
    const file = path.join(root, 'store.json'), store = await ChannelConversationStore.open(file)
    await store.mutate(state => {
      state.jobs.pending = {
        id: 'pending',
        recordId: 'record',
        autoCreate: false,
        state: 'dispatching',
        sessionId: 'session',
        turnId: 'turn',
        steeredInto: 'turn',
        steerParent: 'parent',
        finalDeliveryEnabled: false,
      }
    })
    const recovered = await ChannelConversationStore.open(file)
    const steerObserved = vi.fn(async () => false), steer = vi.fn(), reconcile = vi.fn()
    const job = recovered.snapshot().jobs.pending!
    expect(job.state).toBe('reconciliation-required')
    await reconcileChannelJob(recovered, { steerObserved, steer, reconcile } as never, job, {} as never, 'test')
    await reconcileChannelJob(recovered, { steerObserved, steer, reconcile } as never, job, {} as never, 'test')
    expect(steerObserved).toHaveBeenCalledTimes(1)
    expect(steer).not.toHaveBeenCalled()
    expect(reconcile).not.toHaveBeenCalled()
    expect(recovered.snapshot().jobs.pending?.state).toBe('reconciliation-required')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
it('retains wake/dispatch, sender, conversation, binding, and takeover boundaries', () => {
  for (
    const field of ['adapterId', 'accountId', 'tenantId', 'conversationId'] as const
  ) {
    const { state, event } = fixture()
    Object.assign(state.inputs.first!.input.source.event, { [field]: 'other' })
    expect(sameChannelPrincipal(event as never, state.inputs.first!.input.source.event)).toBe(false)
    expect(channelSteerParent(state, 'first')).toBeUndefined()
  }
  for (
    const change of [
      (s: ChannelConversationState) => {
        s.inputs.first!.accepted = false
      },
      (s: ChannelConversationState) => {
        s.inputs.first!.routed = false
      },
      (s: ChannelConversationState) => {
        s.policy.enabled = false
      },
      (s: ChannelConversationState) => {
        s.inputs.first!.input.source.event.actor = { userId: 'bob' } as never
      },
      (s: ChannelConversationState) => {
        s.liveTakeovers.session = { state: 'preparing' } as never
      },
      (s: ChannelConversationState) => {
        s.jobs.parent!.state = 'reconciliation-required'
      },
      (s: ChannelConversationState) => {
        s.jobs.first!.steerRejectedTurn = 'turn'
      },
      (s: ChannelConversationState) => {
        s.bindings.binding!.state = 'archived'
      },
      (s: ChannelConversationState) => {
        s.jobs.parent!.bindingId = 'another-binding'
      },
    ]
  ) {
    const { state } = fixture()
    change(state)
    expect(channelSteerParent(state, 'first')).toBeUndefined()
  }
})
it('steers group replies and topics into their bound active or automatic goal turn', () => {
  for (const semantics of ['conversation', 'reply-chain', 'topic'] as const) {
    const { state } = fixture()
    Object.assign(state.inputs.first!.input.source.event, { threadId: 'other-thread', semantics })
    expect(channelSteerParent(state, 'first')?.id).toBe('parent')
    expect(claimChannelSteer(state, 'first')?.turnId).toBe('turn')
    expect(channelTerminalOwner(state, 'first')?.id).toBe('parent')
    const goal = fixture().state
    goal.jobs.parent!.state = 'completed'
    Object.assign(goal.inputs.first!.input.source.event, { threadId: 'other-thread', semantics })
    expect(channelGoalSource(goal, 'first')?.id).toBe('parent')
    expect(claimChannelGoalSteer(goal, 'first', 'goal-turn', 'parent')?.turnId).toBe('goal-turn')
  }
})
it('treats ordinary and quoted direct messages as one chat without weakening group topic boundaries', () => {
  const { event } = fixture()
  const direct = { ...event, kind: 'direct', semantics: 'conversation' }
  const quote = { ...direct, threadId: 'quoted-message', semantics: 'reply-chain' }
  expect(sameChannelPrincipal(direct as never, quote as never)).toBe(true)
  expect(sameChannelPrincipal(quote as never, { ...quote, threadId: 'next-quote' } as never)).toBe(true)
  expect(sameChannelPrincipal(event as never, { ...event, threadId: 'another-topic' } as never)).toBe(false)
  expect(sameChannelPrincipal(direct as never, { ...quote, conversationId: 'another-chat' } as never)).toBe(false)
})
