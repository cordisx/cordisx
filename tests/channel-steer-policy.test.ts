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
import {
  claimChannelDispatch,
  hasEarlierQueuedChannelDispatch,
} from '../packages/cli/src/launcher/channel-conversation-dispatch.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import {
  type ChannelConversationState,
  ChannelConversationStore,
} from '../packages/cli/src/launcher/channel-conversation-store.js'
import { sameChannelPrincipal } from '../packages/cli/src/launcher/channel-source-principal.js'
import { channelTerminalOwner } from '../packages/cli/src/launcher/channel-terminal-delivery.js'
import {
  a as sessionA,
  account as fixtureAccount,
  channel as fixtureChannel,
  fixture as consumerFixture,
  message as fixtureMessage,
  settle,
} from './helpers/channel-conversation-fixture.js'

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

function multiSenderFixture(
  entries: ReadonlyArray<{ id: string; userId?: string; state?: string; sequence?: number }>,
) {
  const baseEvent = {
    adapterId: 'feishu',
    accountId: 'bot',
    tenantId: 'tenant',
    conversationId: 'group',
    kind: 'group',
    threadId: 'topic',
    semantics: 'topic',
  }
  const inputs = Object.fromEntries(
    entries.map((entry, index) => [entry.id, {
      accepted: true,
      routed: true,
      sequence: entry.sequence ?? index + 1,
      input: {
        source: {
          event: {
            ...baseEvent,
            eventId: entry.id,
            messageId: entry.id,
            ...(entry.userId === undefined ? {} : { actor: { userId: entry.userId } }),
          },
        },
      },
    }]),
  )
  const jobs = Object.fromEntries(
    entries.map((entry, index) => [entry.id, {
      id: entry.id,
      recordId: entry.id,
      bindingId: 'binding',
      sessionId: 'session',
      state: entry.state ?? (index === 0 ? 'running' : 'queued'),
      ...(index === 0 && (entry.state ?? 'running') === 'running' ? { turnId: 'turn-1' } : {}),
    }]),
  )
  return {
    policy: parseChannelConversationPolicy({ enabled: true }),
    continuations: {},
    liveTakeovers: {},
    inputs,
    jobs,
    bindings: { binding: { state: 'active', mode: 'deliver', sessionId: 'session' } },
  } as unknown as ChannelConversationState
}

it('allows same-sender steering past another sender queued message while preserving cross-sender isolation', () => {
  const state = multiSenderFixture([
    { id: 'a1', userId: 'alice', state: 'running' },
    { id: 'b1', userId: 'bob', state: 'queued' },
    { id: 'a2', userId: 'alice', state: 'queued' },
  ])
  expect(channelSteerParent(state, 'b1')).toBeUndefined()
  expect(channelSteerParent(state, 'a2')?.id).toBe('a1')
  expect(claimChannelSteer(state, 'a2')?.turnId).toBe('turn-1')
  expect(state.jobs.a2).toMatchObject({ state: 'dispatching', steeredInto: 'turn-1', steerParent: 'a1' })
  expect(state.jobs.b1).toMatchObject({ state: 'queued' })
})

it('preserves same-sender ordering behind an earlier same-sender queued job and rejects cross-sender steer', () => {
  const state = multiSenderFixture([
    { id: 'a1', userId: 'alice', state: 'running' },
    { id: 'a2', userId: 'alice', state: 'queued' },
    { id: 'b1', userId: 'bob', state: 'queued' },
    { id: 'a3', userId: 'alice', state: 'queued' },
  ])
  state.jobs.a2!.steerRejectedTurn = 'turn-1'
  expect(channelSteerParent(state, 'a2')).toBeUndefined()
  expect(channelSteerParent(state, 'b1')).toBeUndefined()
  // a3 must not jump ahead of Alice's own earlier queued a2.
  expect(channelSteerParent(state, 'a3')).toBeUndefined()

  delete state.jobs.a2!.steerRejectedTurn
  expect(channelSteerParent(state, 'a3')).toBeUndefined()
  expect(claimChannelSteer(state, 'a2')?.id).toBe('a1')
  state.jobs.a2!.state = 'running'
  // Now a3 can steer past Bob's queued b1.
  expect(claimChannelSteer(state, 'a3')?.id).toBe('a1')
  expect(state.jobs.b1?.state).toBe('queued')
})

it('falls back conservatively when sender identity is missing or blank', () => {
  for (const blank of [undefined, '', '   ']) {
    const earlierUnknown = multiSenderFixture([
      { id: 'a1', userId: 'alice', state: 'running' },
      { id: 'anon', userId: blank, state: 'queued' },
      { id: 'a2', userId: 'alice', state: 'queued' },
    ])
    expect(channelSteerParent(earlierUnknown, 'anon')).toBeUndefined()
    // Unknown earlier sender conservatively blocks later same-sender steering.
    expect(channelSteerParent(earlierUnknown, 'a2')).toBeUndefined()

    const candidateUnknown = multiSenderFixture([
      { id: 'a1', userId: 'alice', state: 'running' },
      { id: 'anon', userId: blank, state: 'queued' },
    ])
    expect(channelSteerParent(candidateUnknown, 'anon')).toBeUndefined()

    const parentUnknown = multiSenderFixture([
      { id: 'anon', userId: blank, state: 'running' },
      { id: 'a2', userId: 'alice', state: 'queued' },
    ])
    expect(channelSteerParent(parentUnknown, 'a2')).toBeUndefined()
  }
})

it('enforces strict FIFO sequence order in claimChannelDispatch without deadlocking on inactive or denied jobs', () => {
  const state = multiSenderFixture([
    { id: 'a1', userId: 'alice', state: 'completed' },
    { id: 'b1', userId: 'bob', state: 'queued' },
    { id: 'c1', userId: 'carol', state: 'queued' },
  ])
  const bobEvent = state.inputs.b1!.input.source.event
  const carolEvent = state.inputs.c1!.input.source.event
  expect(hasEarlierQueuedChannelDispatch(state, state.jobs.c1!)).toBe(true)
  expect(hasEarlierQueuedChannelDispatch(state, state.jobs.b1!)).toBe(false)
  state.continuations.session = {
    intent: { operationId: 'op-1', checkpointRevision: 1, state: 'dispatching' },
  }
  expect(
    claimChannelDispatch(state, state.jobs.c1!, carolEvent, {
      operationId: 'op-1',
      source: 'session',
      checkpointRevision: 1,
      configuration: {} as never,
    } as never),
  ).toBe(false)
  expect(state.continuations.session?.intent).toBeUndefined()
  expect(state.jobs.c1!.state).toBe('queued')
  expect(claimChannelDispatch(state, state.jobs.b1!, bobEvent, undefined)).toBe(true)
  expect(state.jobs.b1!.state).toBe('dispatching')

  // A policy-denied earlier queued sibling must not permanently deadlock later allowed senders.
  const deniedState = multiSenderFixture([
    { id: 'a1', userId: 'alice', state: 'completed' },
    { id: 'b1', userId: 'bob', state: 'queued' },
    { id: 'c1', userId: 'carol', state: 'queued' },
  ])
  deniedState.policy = parseChannelConversationPolicy({
    enabled: true,
    rules: [{ id: 'deny-bob', action: 'dispatch', effect: 'deny', userIds: ['bob'] }],
  })
  expect(hasEarlierQueuedChannelDispatch(deniedState, deniedState.jobs.c1!)).toBe(false)
  expect(claimChannelDispatch(deniedState, deniedState.jobs.c1!, deniedState.inputs.c1!.input.source.event, undefined))
    .toBe(true)
})

function groupMessage(id: string, userId: string, text: string) {
  const source = fixtureChannel('oc_group', 'group')
  const base = fixtureMessage(id, text, source)
  return {
    ...base,
    source: {
      ...base.source,
      event: {
        ...base.source.event,
        actor: { ...fixtureAccount, userId },
      },
    },
  }
}

it('steers A->B->A immediately while keeping B queued, then dispatches B and C in FIFO order despite rotated jobOffset', async () => {
  const f = await consumerFixture(undefined, false)
  const source = fixtureChannel('oc_group', 'group')
  await f.consumer.policySet({ enabled: true, groupReception: 'all', autoReply: true }, 0)
  await f.consumer.bind({ channel: source, mode: 'deliver', autoReply: true }, sessionA)

  let turnSeq = 0
  const startedOrder: string[] = []
  const steeredOrder: Array<{ text: string; turnId: string }> = []
  const completedTurns = new Set<string>()
  f.native.start.mockImplementation(async (_id, input, session) => {
    turnSeq += 1
    const text = input.content[0]?.type === 'text' ? input.content[0].text : ''
    startedOrder.push(text)
    return { state: 'running' as const, sessionId: session ?? sessionA, turnId: `turn-${turnSeq}` }
  })
  f.native.completion.mockImplementation(async (_session: string, turnId: string) =>
    completedTurns.has(turnId)
      ? { state: 'completed' as const, text: `done:${turnId}` }
      : { state: 'running' as const } as never
  )
  const steer = vi.fn(
    async (_jobId: string, input: ReturnType<typeof groupMessage>, _session: string, turnId: string) => {
      const text = input.content[0]?.type === 'text' ? input.content[0].text : ''
      steeredOrder.push({ text, turnId })
      return { state: 'accepted' as const }
    },
  )
  Object.assign(f.native, { steer })

  // 1. Alice starts active turn-1.
  await f.consumer.receive('rec-a1', groupMessage('om_a1', 'alice', 'A1'), true)
  await settle(f.consumer)
  expect(startedOrder).toEqual(['A1'])

  // 2. Bob and Carol queue behind Alice's active turn (no cross-sender steer).
  await f.consumer.receive('rec-b1', groupMessage('om_b1', 'bob', 'B1'), true)
  await f.consumer.receive('rec-c1', groupMessage('om_c1', 'carol', 'C1'), true)
  await settle(f.consumer)
  expect(steer).not.toHaveBeenCalled()
  expect(startedOrder).toEqual(['A1'])

  // 3. Alice sends A2 while B1 and C1 are queued -> A2 steers into turn-1 on a single pump.
  await f.consumer.receive('rec-a2', groupMessage('om_a2', 'alice', 'A2'), true)
  await f.consumer.pump()
  expect(steeredOrder).toEqual([{ text: 'A2', turnId: 'turn-1' }])
  const store = (f.consumer as unknown as { store: ChannelConversationStore }).store
  const jobByRecord = (recordId: string) => Object.values(store.snapshot().jobs).find(job => job.recordId === recordId)
  expect(jobByRecord('rec-a2')).toMatchObject({ state: 'running', steeredInto: 'turn-1' })
  expect(jobByRecord('rec-b1')).toMatchObject({ state: 'queued' })
  expect(jobByRecord('rec-c1')).toMatchObject({ state: 'queued' })

  // 4. Alice's turn-1 finishes (steered child settles first, then parent completes on the next pump).
  completedTurns.add('turn-1')
  await settle(f.consumer)
  expect(jobByRecord('rec-a1')?.state).toBe('completed')
  expect(jobByRecord('rec-a2')?.state).toBe('completed')
  expect(jobByRecord('rec-b1')?.state).toBe('queued')
  expect(jobByRecord('rec-c1')?.state).toBe('queued') // 5. Force jobOffset = 1 so pump() selects [C1, B1]; Bob MUST still dispatch before Carol (FIFO).
  ;(f.consumer as unknown as { jobOffset: number }).jobOffset = 1
  await f.consumer.pump()
  expect(startedOrder).toEqual(['A1', 'B1'])
  expect(jobByRecord('rec-b1')).toMatchObject({ state: 'running', turnId: 'turn-2' })
  expect(jobByRecord('rec-c1')).toMatchObject({ state: 'queued' })

  // 6. Bob's turn-2 finishes -> Carol dispatches next in FIFO order.
  completedTurns.add('turn-2')
  await f.consumer.pump()
  expect(jobByRecord('rec-b1')?.state).toBe('completed')
  await f.consumer.pump()
  expect(startedOrder).toEqual(['A1', 'B1', 'C1'])
  expect(jobByRecord('rec-c1')).toMatchObject({ state: 'running', turnId: 'turn-3' })
})

it('preserves queued B safely across crash recovery of A steered follow-up', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-steer-crash-fifo-'))
  try {
    const file = path.join(root, 'store.json')
    const store = await ChannelConversationStore.open(file)
    await store.mutate(state => {
      Object.assign(
        state,
        multiSenderFixture([
          { id: 'a1', userId: 'alice', state: 'running' },
          { id: 'b1', userId: 'bob', state: 'queued' },
          { id: 'a2', userId: 'alice', state: 'queued' },
          { id: 'a3', userId: 'alice', state: 'queued' },
        ]),
      )
      expect(claimChannelSteer(state, 'a2')?.turnId).toBe('turn-1')
    })
    await store.close()

    const recovered = await ChannelConversationStore.open(file)
    const snap = recovered.snapshot()
    // Crashed steer becomes reconciliation-required, blocking a3 until resolved; b1 stays queued.
    expect(snap.jobs.a2?.state).toBe('reconciliation-required')
    expect(snap.jobs.b1?.state).toBe('queued')
    expect(channelSteerParent(snap, 'a3')).toBeUndefined()

    const steerObserved = vi.fn(async () => true)
    await reconcileChannelJob(recovered, { steerObserved } as never, snap.jobs.a2!, {} as never, 'test')
    const afterReconcile = recovered.snapshot()
    expect(afterReconcile.jobs.a2?.state).toBe('running')
    // Once a2 is observed running, a3 can steer past queued b1.
    expect(channelSteerParent(afterReconcile, 'a3')?.id).toBe('a1')
    expect(afterReconcile.jobs.b1?.state).toBe('queued')
    await recovered.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
