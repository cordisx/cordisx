import { expect, it } from 'vitest'
import { ChannelAcpApprovals } from '../packages/cli/src/launcher/channel-acp-approvals.js'

it('requires an exact Channel approval and never promotes a one-time request to always', async () => {
  const approvals = new ChannelAcpApprovals()
  const events: Record<string, unknown>[] = []
  approvals.subscribe(event => events.push(event))
  const controller = new AbortController()
  const answer = approvals.request('channel-session', 'channel-turn', {
    sessionId: 'native-session',
    toolCall: { toolCallId: 'tool', title: 'Read project' },
    options: [
      { optionId: 'once', name: 'Once', kind: 'allow_once' },
      { optionId: 'always', name: 'Always', kind: 'allow_always' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  }, controller.signal)
  const reference = events[0]!.reference
  const exact = { reference, requestId: reference, threadId: 'channel-session', turnId: 'channel-turn', itemId: 'tool' }
  expect(approvals.answer({ ...exact, threadId: 'other', decision: 'accept' }).status).toBe('expired')
  expect(approvals.answer({ ...exact, decision: 'acceptForSession' }).status).toBe('unsupported')
  expect(approvals.answer({ ...exact, decision: 'accept' }).status).toBe('submitted')
  expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  expect(approvals.answer({ ...exact, decision: 'accept' }).status).toBe('expired')
  approvals.dispose()
})

it('cancels a pending native permission when the connection is interrupted', async () => {
  const approvals = new ChannelAcpApprovals()
  const events: Record<string, unknown>[] = []
  approvals.subscribe(event => events.push(event))
  const controller = new AbortController()
  const result = approvals.request('session', 'turn', {
    sessionId: 'native',
    toolCall: { toolCallId: 'tool' },
    options: [],
  }, controller.signal)
  controller.abort()
  expect(await result).toEqual({ outcome: { outcome: 'cancelled' } })
  expect(events.map(event => event.event)).toEqual(['requested', 'cancelled'])
  approvals.dispose()
})
