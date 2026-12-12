import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef, ChannelSentDelivery } from '@cordisx/channel-runtime'
import { ChannelProgressReminders } from '../packages/cli/src/launcher/channel-progress-reminders.js'
import { channelProgressNative } from '../packages/cli/src/launcher/channel-progress-native.js'
import { channelNativeContextOperations } from '../packages/cli/src/launcher/channel-native-context-operations.js'
import { outboundCallerScope } from '../packages/cli/src/launcher/channel-outbound-rpc.js'
import { parseChannelFeedbackSettings } from '../packages/cli/src/launcher/channel-feedback-settings.js'
import { ChannelFeedback } from '../packages/cli/src/launcher/channel-feedback.js'

const disposals: (() => void)[] = []
afterEach(() => {
  for (const fn of disposals.splice(0)) fn()
  vi.useRealTimers()
})
const event = (id = 'm1', conversationId = 'chat', accountId = 'fixture'): ChannelEventRef => ({
  adapterId: 'feishu',
  accountId,
  tenantId: 'fixture',
  conversationId,
  threadId: conversationId,
  kind: 'group',
  semantics: 'conversation',
  eventId: id,
  messageId: id,
  actor: { adapterId: 'feishu', accountId, tenantId: 'fixture', userId: 'user' },
})
function fixture(
  ackTimeoutSeconds = 60,
  waitOverride: Record<string, unknown> = { mode: 'agent', quietSeconds: 5, repeatSeconds: 10 },
) {
  vi.useFakeTimers()
  const state: any = {
    policy: { enabled: true, rules: [], wakePrefixes: [] },
    inputs: {},
    jobs: {},
    bindings: {},
    liveTakeovers: {},
    continuations: {},
    runtimeSwitches: {},
  }
  const listeners = new Set<(delivery: ChannelSentDelivery) => void>()
  const runtime = {
    observeSentDelivery: (fn: (delivery: ChannelSentDelivery) => void) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  }
  const access: any = { generation: 'g1', runtime }
  const remind = vi.fn(async () => 'accepted' as const), turn = vi.fn(async () => 'active')
  const report = vi.fn()
  const controller = new AbortController()
  const reminders = new ChannelProgressReminders({
    store: { snapshot: () => structuredClone(state) },
    access: () => access,
    settings: async () => parseChannelFeedbackSettings({ wait: { ...waitOverride, ackTimeoutSeconds } }),
    turnState: turn,
    remind,
    report,
    signal: controller.signal,
  })
  disposals.push(() => reminders.dispose())
  const add = async (
    id: string,
    ref = event(id),
    sessionId = 's',
    turnId = 't',
    jobExtra: Record<string, unknown> = {},
  ) => {
    state.inputs[id] = {
      recordId: id,
      sequence: Object.keys(state.inputs).length + 1,
      accepted: true,
      mentionedBot: true,
      input: { source: { event: ref }, content: [{ type: 'text', text: 'task' }] },
    }
    state.jobs[id] = { id, recordId: id, state: 'running', sessionId, turnId, ...jobExtra }
    reminders.inputReceived(id, ref)
    await reminders.accepted(id)
  }
  const sent = (
    ref: ChannelEventRef,
    createdAt = new Date().toISOString(),
    source = ref,
    session = 's',
    turnId = 't',
    deliveryId = 'delivery:test',
  ) => {
    for (const listener of listeners) {
      listener({
        target: ref,
        createdAt,
        sentAt: new Date().toISOString(),
        deliveryId,
        caller: {
          source: 'cordisx:native-channel',
          pluginId: 'host-channel-tools',
          generation: outboundCallerScope({ source, session, turnId }),
        },
      })
    }
  }
  return { state, remind, turn, reminders, add, sent, listeners, access, report, controller }
}
describe('active Channel progress reminders', () => {
  it('does not send a Codex steer request for an external ACP session', async () => {
    const source = event(), sessionId = 'cx-acp-11111111-1111-4111-8111-111111111111', turnId = 'turn'
    const request = vi.fn(async () => ({ turnId }))
    const operations = channelNativeContextOperations({
      sources: new Map([['operation', { source, token: 'token', threadId: sessionId, turnId }]]),
      cli: { home: '/test', node: '/node', entry: '/cli', profile: 'default' },
      request,
      sourceFor: () => source,
      observed: () => {},
    })
    expect(
      await operations.progress(
        { source, sessionId, turnId, token: 'token', finishSeconds: 10, reminder: 1 },
        () => true,
      ),
    )
      .toBe('rejected')
    expect(request).not.toHaveBeenCalled()
  })
  it('debounces six inputs to the last one, then repeats only while no confirmed message is sent', async () => {
    const f = fixture()
    for (let i = 1; i <= 6; i++) {
      await f.add('m' + i)
      await vi.advanceTimersByTimeAsync(1000)
    }
    await vi.advanceTimersByTimeAsync(3999)
    expect(f.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.remind).toHaveBeenCalledOnce()
    expect(f.remind.mock.calls[0]![0]).toMatchObject({ source: event('m6'), reminder: 1, sessionId: 's', turnId: 't' })
    await vi.advanceTimersByTimeAsync(10000)
    expect(f.remind).toHaveBeenCalledTimes(2)
    f.sent(event('m6'))
    await vi.advanceTimersByTimeAsync(30000)
    expect(f.remind).toHaveBeenCalledTimes(2)
  })
  it('reports missing cooperative input acknowledgment without claiming consumption or interrupting work', async () => {
    const f = fixture()
    await f.add('m1')
    expect(f.reminders.inputStatus(event(), 's', false)).toMatchObject({
      acknowledgment: 'awaiting-agent',
      consumption: 'unconfirmed',
      overdue: false,
    })
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.report).toHaveBeenCalledWith('CHANNEL_INPUT_ACK_OVERDUE')
    expect(f.reminders.inputStatus(event(), 's', false)).toMatchObject({ overdue: true, consumption: 'unconfirmed' })
    expect(f.reminders.inputStatus(event('old'), 's', true)).toMatchObject({ acknowledgment: 'not-monitored' })
    expect(f.reminders.inputStatus(event(), 's', true)).toMatchObject({
      acknowledgment: 'agent-acknowledged',
      consumption: 'acknowledged-by-caller',
      overdue: false,
    })
    await f.add('m2')
    expect(f.reminders.inputStatus(event('m2'), 's', false)).toMatchObject({
      acknowledgment: 'awaiting-agent',
      consumption: 'unconfirmed',
    })
    f.sent(event('m2'))
    expect(f.reminders.inputStatus(event('m2'), 's', false)).toMatchObject({ acknowledgment: 'not-monitored' })
  })
  it('allows disabling acknowledgment diagnostics and cancels obsolete/acknowledged timers', async () => {
    const disabled = fixture(0)
    await disabled.add('m1')
    await vi.advanceTimersByTimeAsync(60000)
    expect(disabled.report).not.toHaveBeenCalled()
    const f = fixture(10)
    await f.add('m1')
    await vi.advanceTimersByTimeAsync(9000)
    await f.add('m2')
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.report).not.toHaveBeenCalled()
    f.reminders.inputStatus(event('m2'), 's', true)
    await vi.advanceTimersByTimeAsync(20000)
    expect(f.report).not.toHaveBeenCalled()
    expect(() => parseChannelFeedbackSettings({ wait: { ackTimeoutSeconds: -1 } })).toThrow()
    expect(() => parseChannelFeedbackSettings({ wait: { ackTimeoutSeconds: 1.5 } })).toThrow()
  })
  it('invalidates a pending reminder immediately on a new input, even before the new input is routed', async () => {
    const f = fixture()
    await f.add('m1')
    await vi.advanceTimersByTimeAsync(5000)
    const token = f.remind.mock.calls[0]![0].token
    expect(() => f.reminders.assertCurrent(token, event(), 's')).not.toThrow()
    f.reminders.inputReceived('m2', event('m2'))
    expect(() => f.reminders.assertCurrent(token, event(), 's')).toThrow('STALE')
    await vi.advanceTimersByTimeAsync(20000)
    expect(f.remind).toHaveBeenCalledOnce()
    await f.add('m2')
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.remind).toHaveBeenCalledTimes(2)
  })
  it('does not reset timers for ambient group chatter, denied input or human reactions', async () => {
    const f = fixture()
    const spy = vi.spyOn(f.reminders, 'inputReceived')
    const feedback = new ChannelFeedback({
      store: { snapshot: () => structuredClone(f.state), mutate: async run => run(f.state) },
      access: () => f.access,
      settings: async () => parseChannelFeedbackSettings({}),
      turnState: f.turn,
      signal: new AbortController().signal,
      progress: f.reminders,
    })
    disposals.push(() => feedback.dispose())
    await f.add('m1')
    spy.mockClear()
    f.state.inputs.ambient = { ...f.state.inputs.m1, recordId: 'ambient', mentionedBot: false }
    feedback.inputReceived('ambient', event('ambient'))
    feedback.inputReceived('m1', { ...event(), eventId: 'reaction:synthetic' })
    expect(spy).not.toHaveBeenCalled()
    f.state.policy.rules = [{ action: 'dispatch', effect: 'deny' }]
    feedback.inputReceived('m1', event())
    expect(spy).not.toHaveBeenCalled()
  })
  it('does not cancel for old send requests, another task, account or topic', async () => {
    const f = fixture()
    await f.add('m1')
    f.sent(event(), new Date(Date.now() - 1).toISOString())
    f.sent(event(), new Date().toISOString(), event(), 'other-task')
    f.sent(event('m1', 'chat', 'other'))
    f.sent({ ...event(), semantics: 'topic', threadId: 'other-topic' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.remind).toHaveBeenCalledOnce()
    // Any actual send from the correlated shared turn after the latest input cancels it.
    f.sent(event())
    await vi.advanceTimersByTimeAsync(10000)
    expect(f.remind).toHaveBeenCalledOnce()
  })
  it.each(['completed', 'failed', 'unknown', 'generation', 'mixed-sender', 'migration'])(
    'fails closed for %s',
    async status => {
      const f = fixture()
      await f.add('m1')
      if (['completed', 'failed', 'unknown'].includes(status)) f.turn.mockResolvedValue(status)
      if (status === 'generation') f.access.generation = 'g2'
      if (status === 'mixed-sender') f.state.inputs.m1.input.source.event.actor.userId = 'other'
      if (status === 'migration') f.state.liveTakeovers.s = { state: 'unknown' }
      await vi.advanceTimersByTimeAsync(30000)
      expect(f.remind).not.toHaveBeenCalled()
    },
  )
  it('does not retry an uncertain native steer until new user input resets the request', async () => {
    const f = fixture()
    f.remind.mockResolvedValue('unknown' as never)
    await f.add('m1')
    await vi.advanceTimersByTimeAsync(35000)
    expect(f.remind).toHaveBeenCalledOnce()
    await f.add('m2')
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.remind).toHaveBeenCalledTimes(2)
  })
  it('isolates simultaneous conversations and preserves legacy config mode', async () => {
    const f = fixture()
    await f.add('m1')
    await f.add('other', event('other', 'other'), 's2', 't2')
    f.sent(event())
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.remind).toHaveBeenCalledOnce()
    expect(f.remind.mock.calls[0]![0].sessionId).toBe('s2')
    expect(parseChannelFeedbackSettings({}).wait).toMatchObject({
      mode: 'agent',
      quietSeconds: 30,
      coldStartGraceSeconds: 15,
      repeatSeconds: 60,
      finishSeconds: 15,
      maxReminders: 3,
    })
    expect(parseChannelFeedbackSettings({ wait: { text: 'legacy' } }).wait.mode).toBe('fixed')
    expect(parseChannelFeedbackSettings({ wait: { mode: 'agent', texts: ['legacy'] } }).wait.mode).toBe('agent')
    for (
      const wait of [
        { mode: 'invalid' },
        { quietSeconds: 0 },
        { repeatSeconds: -1 },
        { coldStartGraceSeconds: -1 },
        { coldStartGraceSeconds: 1.5 },
        { maxReminders: 0 },
        { maxReminders: 21 },
      ]
    ) {
      expect(() => parseChannelFeedbackSettings({ wait })).toThrow()
    }
  })

  it('anchors quietSeconds and ackTimeoutSeconds to when the turn actually enters running, not queue or cold-boot wait', async () => {
    const f = fixture(10, { mode: 'agent', quietSeconds: 5, repeatSeconds: 10, coldStartGraceSeconds: 0 })
    const ref = event('m1')
    f.state.inputs.m1 = {
      recordId: 'm1',
      sequence: 1,
      accepted: true,
      mentionedBot: true,
      input: { source: { event: ref }, content: [{ type: 'text', text: 'hello' }] },
    }
    f.state.jobs.m1 = { id: 'm1', recordId: 'm1', state: 'queued', autoCreate: true }
    f.reminders.inputReceived('m1', ref)
    await f.reminders.accepted('m1')
    await vi.advanceTimersByTimeAsync(20000)
    expect(f.remind).not.toHaveBeenCalled()
    expect(f.report).not.toHaveBeenCalled()
    f.state.jobs.m1 = { id: 'm1', recordId: 'm1', state: 'dispatching', autoCreate: true }
    f.reminders.jobUpdated('m1')
    await vi.advanceTimersByTimeAsync(10000)
    expect(f.remind).not.toHaveBeenCalled()
    expect(f.report).not.toHaveBeenCalled()
    f.state.jobs.m1 = { id: 'm1', recordId: 'm1', state: 'running', sessionId: 's', turnId: 't', autoCreate: true }
    f.reminders.jobUpdated('m1')
    await vi.advanceTimersByTimeAsync(4999)
    expect(f.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.remind).toHaveBeenCalledOnce()
    expect(f.report).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.report).toHaveBeenCalledWith('CHANNEL_INPUT_ACK_OVERDUE')
  })

  it('gives default turns 30s quiet delay plus 15s cold-start grace for autoCreate sessions', async () => {
    const cold = fixture(60, { mode: 'agent' })
    await cold.add('m1', event('m1'), 's', 't', { autoCreate: true })
    await vi.advanceTimersByTimeAsync(25800)
    expect(cold.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(19199)
    expect(cold.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(cold.remind).toHaveBeenCalledOnce()

    const warm = fixture(60, { mode: 'agent' })
    await warm.add('m1', event('m1'), 's', 't', { autoCreate: false })
    await vi.advanceTimersByTimeAsync(29999)
    expect(warm.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(warm.remind).toHaveBeenCalledOnce()
  })

  it('grants a short post-input-ack grace window so chained input-ack && send does not race a reminder', async () => {
    const f = fixture(60, { mode: 'agent', quietSeconds: 30, repeatSeconds: 60 })
    await f.add('m1')
    await vi.advanceTimersByTimeAsync(28000)
    f.reminders.inputStatus(event('m1'), 's', true)
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2999)
    expect(f.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.remind).toHaveBeenCalledOnce()
  })

  it('defers reminders while an outbound send/ask or terminalDelivery is in flight and cancels on confirmed send', async () => {
    const f = fixture()
    await f.add('m1')
    const endOutbound = f.reminders.beginOutbound(event('m1'), 's', 't')
    await vi.advanceTimersByTimeAsync(15000)
    expect(f.remind).not.toHaveBeenCalled()
    f.sent(event('m1'))
    endOutbound()
    await vi.advanceTimersByTimeAsync(20000)
    expect(f.remind).not.toHaveBeenCalled()

    const f2 = fixture()
    await f2.add('m2', event('m2'))
    const endFailed = f2.reminders.beginOutbound(event('m2'), 's', 't')
    await vi.advanceTimersByTimeAsync(6000)
    expect(f2.remind).not.toHaveBeenCalled()
    endFailed()
    await vi.advanceTimersByTimeAsync(5000)
    expect(f2.remind).toHaveBeenCalledOnce()

    const f3 = fixture()
    await f3.add('m3', event('m3'), 's', 't', {
      terminalDelivery: {
        inputOperationId: 'm3',
        sendOperationId: 'send-1',
        deliveryId: 'd1',
        callerGeneration: 'g',
        fingerprint: 'f',
        target: event('m3'),
      },
    })
    await vi.advanceTimersByTimeAsync(15000)
    expect(f3.remind).not.toHaveBeenCalled()
    f3.state.jobs.m3.terminalDelivery.outcome = { state: 'completed' }
    f3.reminders.jobUpdated('m3')
    await vi.advanceTimersByTimeAsync(15000)
    expect(f3.remind).not.toHaveBeenCalled()
  })

  it('cancels on a confirmed send during the dispatching race and ignores invalid sent timestamps', async () => {
    const f = fixture()
    const ref = event('m1')
    f.state.inputs.m1 = {
      recordId: 'm1',
      sequence: 1,
      accepted: true,
      mentionedBot: true,
      input: { source: { event: ref }, content: [{ type: 'text', text: 'hello' }] },
    }
    f.state.jobs.m1 = { id: 'm1', recordId: 'm1', state: 'dispatching' }
    f.reminders.inputReceived('m1', ref)
    await f.reminders.accepted('m1')
    f.reminders.trackDelivery('delivery:early', ref, 's', 't')
    f.sent(ref, 'not-a-timestamp', ref, 's', 't', 'delivery:early')
    f.sent(ref, new Date().toISOString(), ref, 's', 't', 'delivery:early')
    f.state.jobs.m1 = { id: 'm1', recordId: 'm1', state: 'running', sessionId: 's', turnId: 't' }
    f.reminders.jobUpdated('m1')
    await vi.advanceTimersByTimeAsync(20000)
    expect(f.remind).not.toHaveBeenCalled()
  })

  it.each([
    'reaction',
    'reply-none',
    'bind-command',
    'replying',
    'external-acp',
    'runtime-switch-owned',
    'runtime-switch-pending',
    'logical-destination-fenced',
    'newer-steer-queued',
    'abort-signal',
  ])('suppresses reminders for edge case %s', async scenario => {
    const f = fixture()
    if (scenario === 'reaction') {
      const ref = { ...event('m1'), eventId: 'reaction:abc' }
      await f.add('m1', ref)
    } else if (scenario === 'reply-none') {
      await f.add('m1', event('m1'), 's', 't', { replyMode: 'none' })
    } else if (scenario === 'bind-command') {
      await f.add('m1', event('m1'), 's', 't', { creationReason: 'bind-command' })
    } else if (scenario === 'replying') {
      await f.add('m1', event('m1'), 's', 't', { state: 'replying' })
    } else if (scenario === 'external-acp') {
      await f.add('m1', event('m1'), 'cx-acp-11111111-1111-4111-8111-111111111111', 't')
    } else if (scenario === 'runtime-switch-owned') {
      f.state.runtimeSwitches = { sw1: { recordId: 'm1', sourceBindingId: 'b1', state: 'queued' } }
      await f.add('m1')
    } else if (scenario === 'runtime-switch-pending') {
      f.state.bindings = { b1: { id: 'b1', state: 'active' } }
      f.state.runtimeSwitches = { sw1: { recordId: 'other', sourceBindingId: 'b1', state: 'dispatching' } }
      await f.add('m1', event('m1'), 's', 't', { bindingId: 'b1' })
    } else if (scenario === 'logical-destination-fenced') {
      f.state.logicalContinuations = {
        intents: {
          i1: { state: 'creating', request: { source: { sessionId: 'other' } }, destination: { sessionId: 's' } },
        },
      }
      await f.add('m1')
    } else if (scenario === 'newer-steer-queued') {
      await f.add('m1')
      f.state.inputs.m2 = {
        recordId: 'm2',
        sequence: 2,
        accepted: true,
        mentionedBot: true,
        input: { source: { event: event('m2') }, content: [{ type: 'text', text: 'follow-up' }] },
      }
      f.state.jobs.m2 = { id: 'm2', recordId: 'm2', state: 'queued', sessionId: 's' }
    } else if (scenario === 'abort-signal') {
      await f.add('m1')
      f.controller.abort()
    }
    await vi.advanceTimersByTimeAsync(30000)
    expect(f.remind).not.toHaveBeenCalled()
    if (scenario === 'external-acp') expect(f.turn).not.toHaveBeenCalled()
  })

  it('applies exponential backoff, enforces maxReminders cap while keeping progressToken valid, and prevents overlapping deadlines', async () => {
    const f = fixture(60, { mode: 'agent', quietSeconds: 5, repeatSeconds: 10, maxReminders: 3 })
    let releaseTurn!: (value: string) => void
    f.turn.mockImplementationOnce(() =>
      new Promise(resolve => {
        releaseTurn = resolve
      })
    )
    await f.add('m1')
    await vi.advanceTimersByTimeAsync(5000)
    // While turnState is still in flight, sync/jobUpdated must not schedule a duplicate reminder.
    f.reminders.sync()
    f.reminders.jobUpdated('m1')
    releaseTurn('active')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.remind).toHaveBeenCalledTimes(1)
    const token = f.remind.mock.calls[0]![0].token
    // Reminder 2 after 1x repeatSeconds (10s)
    await vi.advanceTimersByTimeAsync(9999)
    expect(f.remind).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.remind).toHaveBeenCalledTimes(2)
    // Reminder 3 after 2x repeatSeconds (20s)
    await vi.advanceTimersByTimeAsync(19999)
    expect(f.remind).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.remind).toHaveBeenCalledTimes(3)
    // Strictly capped at 3 even after long wait, while last progressToken stays valid until confirmed send.
    await vi.advanceTimersByTimeAsync(300000)
    expect(f.remind).toHaveBeenCalledTimes(3)
    expect(() => f.reminders.assertCurrent(token, event('m1'), 's')).not.toThrow()
    f.sent(event('m1'))
    expect(() => f.reminders.assertCurrent(token, event('m1'), 's')).toThrow('STALE')
  })

  it('resets the reminder schedule when a record moves to a new turn', async () => {
    const f = fixture(60, { mode: 'agent', quietSeconds: 5, repeatSeconds: 10, maxReminders: 3 })
    await f.add('m1', event('m1'), 's', 't1')
    await vi.advanceTimersByTimeAsync(4000)
    f.state.jobs.m1 = { id: 'm1', recordId: 'm1', state: 'running', sessionId: 's', turnId: 't2' }
    f.reminders.jobUpdated('m1')
    await vi.advanceTimersByTimeAsync(4999)
    expect(f.remind).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.remind).toHaveBeenCalledOnce()
    expect(f.remind.mock.calls[0]![0]).toMatchObject({ turnId: 't2', reminder: 1 })
  })
})
it('native reminder targets the existing expected turn and labels its input as a Host notice', async () => {
  const request = vi.fn(async () => ({ turnId: 't' }))
  const notice = { source: event(), sessionId: 's', turnId: 't', token: 'notice-token', finishSeconds: 10, reminder: 1 }
  const input = {
    notice,
    cli: { node: '/node', entry: '/cli.js', home: '/home', profile: 'default' },
    source: event(),
    context: 'real-context',
    current: () => true,
    request,
  }
  expect(await channelProgressNative(input)).toBe('accepted')
  expect(request.mock.calls[0]).toMatchObject(['turn/steer', { threadId: 's', expectedTurnId: 't' }])
  const prompt = (request.mock.calls[0]![1] as any).input[0].text
  expect(prompt).toContain('not a new user message')
  expect(prompt).toContain('progressToken:"notice-token"')
  expect(prompt).toContain('--context')
  expect(await channelProgressNative({ ...input, current: () => false })).toBe('rejected')
  expect(request).toHaveBeenCalledOnce()
})
