import { expect, it, vi } from 'vitest'
import { channelRuntimeSwitchHistory } from '../packages/cli/src/launcher/channel-runtime-switch-history.js'
import { identity } from '../packages/cli/src/launcher/channel-conversation-refs.js'

function fixture(kind: 'direct' | 'group' = 'direct') {
  const account = { adapterId: 'feishu', accountId: 'account', tenantId: 'tenant' }
  const channel = { ...account, conversationId: 'chat', threadId: 'chat', kind, semantics: 'conversation' as const }
  const event = (id: string, userId = 'alice') => ({ ...channel, eventId: id, actor: { ...account, userId } })
  const binding = {
    id: 'binding',
    channel,
    sessionId: 'target',
    profileId: 'profile',
    state: 'active',
    mode: 'deliver',
    fromSequence: 1,
  }
  const source = event('switch')
  const input = (id: string, sequence: number, userId = 'alice') => ({
    recordId: id,
    persisted: true,
    accepted: true,
    routed: true,
    sequence,
    input: {
      contract: 'cordisx.channel-user-input/v1',
      schemaVersion: 1,
      role: 'user',
      content: [{ type: 'text', text: `question ${id}` }],
      source: { kind: 'channel', event: event(id, userId) },
    },
  })
  const selection = { runtime: 'agy', providerId: 'provider', model: 'model', projectId: 'project' }
  const intent = {
    id: 'switch',
    recordId: 'switch',
    sourceBindingId: 'binding',
    sourceSessionId: 'source',
    sourceBindingFingerprint: identity({ ...binding, sessionId: 'source' }),
    sourceEventFingerprint: identity(source),
    sourceTaskSettingsFingerprint: identity(null),
    policyRevision: 0,
    taskConfigRevision: 0,
    selection,
    state: 'applied',
    bindingCommitted: true,
    targetSessionId: 'target',
  }
  const state: any = {
    policy: { enabled: true, rules: [], groups: [] },
    policyRevision: 0,
    taskConfigRevision: 0,
    taskConfig: {
      externalRuntimePermissions: 'runtime-managed',
      permissions: [{ effect: 'allow', fields: Object.keys(selection) }],
    },
    bindings: { binding },
    inputs: { switch: input('switch', 100) },
    jobs: {},
    taskSettings: {},
    runtimeSwitches: { switch: intent },
  }
  state.inputs.switch.input.source.event = source
  const replies = new Map<string, string>()
  const confirmedDeliveryTexts = vi.fn((requests: { id: string }[]) =>
    requests.map(request => {
      const text = replies.get(request.id)
      return text ? { text, truncated: false } : undefined
    })
  )
  const access = { runtime: { confirmedDeliveryTexts }, accounts: () => [{ ref: account, state: 'ready' }] }
  const add = (id: string, sequence: number, userId = 'alice', confirmed = true) => {
    const record = input(id, sequence, userId)
    const job = {
      id,
      recordId: id,
      bindingId: 'binding',
      sessionId: 'source',
      state: 'completed',
      turnId: `turn-${id}`,
      finalDeliveryEnabled: true,
      replyTarget: channel,
    }
    state.inputs[id] = record
    state.jobs[id] = job
    if (confirmed) replies.set(`delivery:${identity([id, record.input.source.event])}`, `answer ${id}`)
    return { record, job }
  }
  return { state, event, access, intent, add, confirmedDeliveryTexts }
}

it.each(['direct', 'group'] as const)('reads only the sender’s confirmed %s exchanges in bounded pages', kind => {
  const f = fixture(kind)
  f.add('first', 1)
  f.add('second', 2)
  f.add('other-user', 3, 'bob')
  f.add('unknown-delivery', 4, 'alice', false)
  f.add('last', 5)
  const page = channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', { limit: 1 })
  expect(page).toMatchObject({
    status: 'ok',
    sourceSessionId: 'source',
    historyComplete: false,
    entries: [{ sequence: 5, user: 'question last', assistant: 'answer last' }],
    nextBeforeSequence: 5,
  })
  const older = channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', {
    limit: 2,
    beforeSequence: page.nextBeforeSequence,
  })
  expect(older.entries.map(entry => entry.user)).toEqual(['question first', 'question second'])
  expect(JSON.stringify(older)).not.toContain('other-user')
  expect(JSON.stringify(older)).not.toContain('unknown-delivery')
})

it('excludes unconfirmed, mismatched, mixed-turn, attached-only and ambiguous records', () => {
  const f = fixture()
  const valid = f.add('valid', 1)
  f.add('not-delivered', 2, 'alice', false)
  const foreign = f.add('foreign', 3)
  foreign.job.replyTarget = { ...foreign.job.replyTarget, conversationId: 'other' }
  const mixed = f.add('mixed', 4)
  f.state.jobs.child = { id: 'child', steerParent: mixed.job.id }
  const attachment = f.add('attachment', 5)
  attachment.record.input.content = [{ type: 'attachment', handle: 'private-handle', mediaType: 'image/png', size: 1 }]
  f.add('duplicate-a', 6)
  f.add('duplicate-b', 6)
  const page = channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', {})
  expect(page.entries.map(entry => entry.user)).toEqual([valid.record.input.content[0]!.text])
  expect(JSON.stringify(page)).not.toContain('private-handle')
})

it('requires the same active destination, source principal and unchanged switch authorization', () => {
  const f = fixture('group')
  f.add('prior', 1)
  expect(() => channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current', 'bob'), 'target', {}))
    .toThrow('RUNTIME_SWITCH_HISTORY_UNAVAILABLE')
  expect(() => channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'other', {}))
    .toThrow('RUNTIME_SWITCH_HISTORY_UNAVAILABLE')
  expect(() =>
    channelRuntimeSwitchHistory(
      f.state,
      f.access as never,
      {
        ...f.event('current'),
        threadId: 'other-topic',
        semantics: 'topic',
      },
      'target',
      {},
    )
  ).toThrow('RUNTIME_SWITCH_HISTORY_UNAVAILABLE')
  expect(() => channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', { limit: 21 }))
    .toThrow('INVALID_CURSOR')
  expect(() =>
    channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', { beforeSequence: 101 })
  )
    .toThrow('INVALID_CURSOR')
  f.state.taskConfigRevision++
  expect(() => channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', {}))
    .toThrow('RUNTIME_SWITCH_HISTORY_UNAVAILABLE')
  expect(f.confirmedDeliveryTexts).not.toHaveBeenCalled()
})

it('reports clipping and advances past a full page of unconfirmed effects', () => {
  const f = fixture()
  const oldest = f.add('oldest', 1)
  oldest.record.input.content[0]!.text = 'x'.repeat(2050)
  for (let sequence = 2; sequence <= 70; sequence++) f.add(`missing-${sequence}`, sequence, 'alice', false)
  const page = channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', {})
  expect(page.entries).toEqual([])
  expect(page.nextBeforeSequence).toBe(7)
  const older = channelRuntimeSwitchHistory(f.state, f.access as never, f.event('current'), 'target', {
    beforeSequence: page.nextBeforeSequence,
  })
  expect(older.entries).toMatchObject([{ sequence: 1, truncated: true, attachmentsOmitted: false }])
})
