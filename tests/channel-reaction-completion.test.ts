import { expect, it, vi } from 'vitest'
import { channelReactionInput } from '../packages/cli/src/launcher/channel-reaction-input.js'
import { isIndependentChannelReaction } from '../packages/cli/src/launcher/channel-reaction-completion.js'
import {
  legacyChannelCompletion,
  readChannelCompletion,
} from '../packages/cli/src/launcher/channel-legacy-completion.js'
import { finishChannelJob } from '../packages/cli/src/launcher/channel-conversation-completion.js'
import { CHANNEL_CONVERSATION_POLICY_INITIAL } from '../packages/cli/src/launcher/channel-conversation-policy.js'
import { channel } from './helpers/channel-conversation-fixture.js'

const user = { type: 'userMessage', content: [{ type: 'text', text: 'reaction' }] }
const response = (items: unknown[], cursor: unknown = null) =>
  vi.fn(async () => ({ data: items.map(item => ({ turnId: 'turn', item })), nextCursor: cursor }))

it.each(
  [
    ['one user', [user], true],
    ['user and tool', [user, { type: 'commandExecution' }], true],
    ['ordinary final', [user, { type: 'agentMessage', phase: 'final_answer', text: 'answer' }], false],
    ['commentary', [user, { type: 'agentMessage', phase: 'commentary', text: 'thinking' }], false],
    ['two users', [user, user], false],
    ['no user', [{ type: 'commandExecution' }], false],
    ['malformed user', [{ type: 'userMessage' }], false],
    ['invalid item', [user, {}], false],
    ['unknown item', [user, { type: 'unknown-item' }], false],
  ] as const,
)('recognizes only a complete independent reaction turn: %s', async (_name, items, silent) => {
  const result = await readChannelCompletion(response([...items].reverse()), 'chat', 'turn', true)
  expect(result.silentReaction === true).toBe(silent)
})

it('keeps incomplete, unsupported and non-reaction reads from becoming silent successes', async () => {
  expect(await readChannelCompletion(response([user], 'repeated'), 'chat', 'turn', true))
    .toMatchObject({ state: 'failed' })
  expect(await readChannelCompletion(response([user]), 'chat', 'turn'))
    .toMatchObject({ state: 'failed', code: 'NATIVE_FINAL_MESSAGE_UNAVAILABLE' })
  const legacy = vi.fn(async (_method: string, params: Readonly<Record<string, unknown>>) => ({
    data: [{
      id: 'turn',
      status: 'completed',
      ...(params.itemsView === 'full' ? { items: [user], itemsView: 'full' } : {}),
    }],
  }))
  expect(await legacyChannelCompletion(legacy, 'chat', 'turn', true)).toEqual({
    state: 'completed',
    silentReaction: true,
  })
})

it('requires an attributed, accepted reaction and no steered input in either direction', () => {
  const input = channelReactionInput(
    {
      messageId: 'bot-message',
      operator: { openId: 'human' },
      emojiType: 'OK',
      action: 'added',
      actionTime: 1000,
    },
    { target: channel(), text: 'bot answer' },
    'bot',
  )!
  const job = { id: 'job', recordId: 'record', sessionId: 'session', turnId: 'turn', state: 'running' }
  const state = { inputs: { record: { persisted: true, accepted: true, routed: true, input } }, jobs: { job } }
  const source = input.source.event
  expect(isIndependentChannelReaction(state as never, job as never, source)).toBe(true)
  const changed = structuredClone(state)
  Object.assign(changed.inputs.record.input.source.event.actor!, { tenantId: 'different' })
  expect(isIndependentChannelReaction(changed as never, job as never, source)).toBe(false)
  expect(
    isIndependentChannelReaction(
      { ...state, jobs: { job, child: { steerParent: 'job', steeredInto: 'turn' } } } as never,
      job as never,
      source,
    ),
  ).toBe(false)
  expect(isIndependentChannelReaction(state as never, { ...job, steeredInto: 'turn' } as never, source)).toBe(false)
  expect(
    isIndependentChannelReaction(
      { ...state, inputs: { record: { ...state.inputs.record, persisted: false } } } as never,
      job as never,
      source,
    ),
  ).toBe(false)
  expect(isIndependentChannelReaction(state as never, job as never, { ...source, eventId: 'other' })).toBe(false)
  for (const field of [{ role: 'assistant' }, { contract: 'other' }, { schemaVersion: 2 }]) {
    expect(
      isIndependentChannelReaction(
        { ...state, inputs: { record: { ...state.inputs.record, input: { ...input, ...field } } } } as never,
        job as never,
        source,
      ),
    ).toBe(false)
  }
  const otherAdapter = structuredClone(state)
  Object.assign(otherAdapter.inputs.record.input.source.event, { adapterId: 'other' })
  expect(
    isIndependentChannelReaction(otherAdapter as never, job as never, otherAdapter.inputs.record.input.source.event),
  ).toBe(false)
})

it('does not commit a silent result if a follow-up is steered during readback', async () => {
  const input = channelReactionInput(
    {
      messageId: 'bot-message',
      operator: { openId: 'human' },
      emojiType: 'OK',
      action: 'added',
      actionTime: 1000,
    },
    { target: channel(), text: 'bot answer' },
    'bot',
  )!
  const job = {
    id: 'job',
    recordId: 'record',
    sessionId: 'session',
    turnId: 'turn',
    state: 'running',
    bindingId: 'binding',
    finalDeliveryEnabled: true,
  }
  const state: any = {
    policy: { ...CHANNEL_CONVERSATION_POLICY_INITIAL, enabled: true, autoReply: true },
    inputs: { record: { persisted: true, accepted: true, routed: true, input } },
    jobs: { job },
    bindings: { binding: { state: 'active', autoReply: true } },
    liveTakeovers: {},
  }
  let finish!: (value: unknown) => void
  const readback = new Promise(resolve => {
    finish = resolve
  })
  const completion = vi.fn(() => readback)
  const reply = vi.fn()
  const pending = finishChannelJob(
    {
      store: {
        snapshot: () => structuredClone(state),
        mutate: async (fn: (value: unknown) => unknown) => fn(state),
      } as never,
      native: { completion } as never,
      signal: new AbortController().signal,
      access: () => undefined,
      reply,
    },
    structuredClone(job) as never,
    input.source.event,
  )
  await vi.waitFor(() => expect(completion).toHaveBeenCalledWith('session', 'turn', true, true))
  state.jobs.child = { id: 'child', steerParent: 'job', steeredInto: 'turn', state: 'running' }
  finish({ state: 'completed', silentReaction: true })
  await pending
  expect(state.jobs.job.state).toBe('running')
  expect(reply).not.toHaveBeenCalled()
})
