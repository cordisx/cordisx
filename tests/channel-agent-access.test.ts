import { describe, expect, it } from 'vitest'
import { ChannelAgentAccess } from '../packages/cli/src/launcher/channel-agent-access.js'
import { configuredChannelApprovalOperation } from '../packages/cli/src/launcher/channel-cli-approval.js'
import { parseChannelConversationPolicy } from '../packages/cli/src/launcher/channel-conversation-policy.js'

const context = { node: '/fixed/node', entry: '/fixed/cli.js', home: "/tmp/user's home", profile: 'preview' }
const source = {
  adapterId: 'feishu',
  accountId: 'account',
  tenantId: 'tenant',
  conversationId: 'oc_group',
  kind: 'group' as const,
  threadId: 'oc_group',
  semantics: 'conversation' as const,
  eventId: 'om_event',
  actor: { adapterId: 'feishu', accountId: 'account', tenantId: 'tenant', userId: 'ou_alice' },
}
const argv = (op: string, input: unknown = {}, token?: string) => [
  'env',
  `CORDISX_HOME=${context.home}`,
  context.node,
  context.entry,
  'channel',
  op,
  '--profile',
  context.profile,
  '--input',
  JSON.stringify(input),
  ...(token ? ['--context', token] : []),
]
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

describe('configured Channel CLI routine approval', () => {
  it('does not let an earlier input keep request-local memory administrator scope after new input', () => {
    const first = { ...source, messageId: 'one' }, second = { ...source, messageId: 'two' }
    const policy = parseChannelConversationPolicy({
      enabled: true,
      rules: [{
        id: 'admin',
        action: 'command',
        effect: 'allow',
        userIds: ['ou_alice'],
        commands: ['allow-user', 'deny-user', 'reset-user'],
      }],
    })
    const state: any = { policy, inputs: { first: { sequence: 1, input: { source: { event: first } } } } }
    const access = new ChannelAgentAccess(() => state, () =>
      ({
        contextFor: (token: string) => ({ threadId: 'chat', turnId: 'turn', source: token === 'one' ? first : second }),
        sourceFor: () => first,
      }) as never)
    expect(access.memoryAdministrator({ 'cordisx/channelContext': 'one' })).toBe(true)
    state.inputs.second = { sequence: 2, input: { source: { event: second } } }
    expect(access.memoryAdministrator({ 'cordisx/channelContext': 'one' })).toBe(false)
    expect(access.memoryAdministrator({ 'cordisx/channelContext': 'two' })).toBe(true)
  })
  it('classifies chunked media preparation as a send effect, never a read', () => {
    for (const action of ['begin', 'chunk', 'commit']) {
      const command = argv('media-prepare', { action }, 'current')
      expect(configuredChannelApprovalOperation(command, context)?.kind).toBe('send')
      const subcommand = argv('media-prepare', {}, 'current')
      subcommand.splice(6, 0, action)
      expect(configuredChannelApprovalOperation(subcommand, context)?.input.action).toBe(action)
      expect(configuredChannelApprovalOperation(argv('media-prepare', { action }), context)).toBeUndefined()
    }
    expect(configuredChannelApprovalOperation(argv('media-prepare', { action: 'open-path' }, 'current'), context))
      .toBeUndefined()
  })
  it('recognizes exact literal argv and nested shell quoting, but never expansions or a different runtime', () => {
    const command = argv('connections')
    expect(configuredChannelApprovalOperation(command, context)?.kind).toBe('read')
    expect(configuredChannelApprovalOperation(['/bin/zsh', '-lc', command.map(quote).join(' ')], context)?.kind).toBe(
      'read',
    )
    for (
      const text of [
        command.map(quote).join(' ') + '; echo injected',
        '$(echo injected)',
        command.map(quote).join(' ') + ' > /tmp/file',
        'env CORDISX_HOME="$HOME" node cli channel connections',
      ]
    ) {
      expect(configuredChannelApprovalOperation(['/bin/zsh', '-lc', text], context)).toBeUndefined()
    }
    expect(configuredChannelApprovalOperation(command.map(value => value === context.node ? 'node' : value), context))
      .toBeUndefined()
    expect(
      configuredChannelApprovalOperation(command.map(value => value === context.profile ? 'default' : value), context),
    ).toBeUndefined()
    expect(configuredChannelApprovalOperation(argv('task-settings-set'), context)?.kind).toBe('write')
    for (const operation of ['user-access', 'group-block']) {
      expect(configuredChannelApprovalOperation(argv(operation), context)?.kind).toBe('read')
    }
    for (const operation of ['user-access-set', 'group-block-set']) {
      expect(configuredChannelApprovalOperation(argv(operation), context)?.kind).toBe('write')
    }
    expect(configuredChannelApprovalOperation(argv('task-approve'), context)).toBeUndefined()
    expect(
      configuredChannelApprovalOperation(
        ['env', `CORDISX_HOME=${context.home}`, context.node, context.entry, 'channel', 'guide', '--topic', 'routing'],
        context,
      ),
    ).toEqual({ operation: 'guide', kind: 'read', input: { topic: 'routing' } })
    expect(
      configuredChannelApprovalOperation(
        [
          'env',
          `CORDISX_HOME=${context.home}`,
          context.node,
          context.entry,
          'channel',
          'guide',
          '--profile',
          context.profile,
          '--context',
          'current',
          '--topic',
          'media',
        ],
        context,
      ),
    ).toEqual({ operation: 'guide', kind: 'read', input: { topic: 'tools' }, context: 'current' })
    expect(
      configuredChannelApprovalOperation(
        ['env', `CORDISX_HOME=${context.home}`, context.node, context.entry, 'channel', 'guide', '--topic', 'unknown'],
        context,
      ),
    ).toBeUndefined()
    expect(
      configuredChannelApprovalOperation(
        [
          'env',
          `CORDISX_HOME=${context.home}`,
          context.node,
          context.entry,
          'channel',
          'guide',
          '--profile',
          'other',
          '--topic',
          'send',
        ],
        context,
      ),
    ).toBeUndefined()
  })

  it('allows reads and policy-approved source replies, preserves explicit send denials and fences old context', () => {
    let policy = parseChannelConversationPolicy({ enabled: true })
    const native = {
      hasPreparation: () => false,
      isPreparing: () => false,
      sourceFor: (thread: string, turn?: string) =>
        thread === 'chat' && (!turn || turn === 'turn') ? source : undefined,
      contextFor: (token: string) =>
        token === 'current'
          ? { source, threadId: 'chat', turnId: 'turn' }
          : token === 'old'
          ? { source, threadId: 'chat', turnId: 'older' }
          : undefined,
      cliApprovalOperation: (command: unknown) => configuredChannelApprovalOperation(command, context),
    }
    const access = new ChannelAgentAccess(
      () => ({ policy, bindings: {}, jobs: {}, inputs: {} }) as never,
      () => native as never,
    )
    const help = (topic: string, token: string) => [
      'env',
      `CORDISX_HOME=${context.home}`,
      context.node,
      context.entry,
      'channel',
      'help',
      topic,
      '--profile',
      context.profile,
      '--context',
      token,
    ]
    expect(access.routine(help('send', 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(help('receipt', 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(help('receipt', 'old'), 'chat', 'turn')).toBe(false)
    expect(access.routine(help('unknown', 'current'), 'chat', 'turn')).toBe(false)
    expect(
      access.routine(
        help('send', 'current').map(value => value === context.node ? '/other/node' : value),
        'chat',
        'turn',
      ),
    ).toBe(false)
    expect(access.routine(argv('history', { sessionId: 'chat' }), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('user-access', { user: 'ou_member' }, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('user-access', { user: 'ou_member' }, 'old'), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('user-access-set', {}, 'current'), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('group-block-set', {}, 'current'), 'chat', 'turn')).toBe(false)
    for (const operation of ['input-ack', 'input-status']) {
      expect(access.routine(argv(operation, {}, 'current'), 'chat', 'turn')).toBe(true)
      expect(access.routine(argv(operation, {}, 'old'), 'chat', 'turn')).toBe(false)
    }
    expect(access.routine(argv('history', { sessionId: 'other' }), 'chat', 'turn')).toBe(false)
    const handoff = { settings: { runtime: 'agy', model: 'Gemini Neon' }, summary: 'Continue the task.' }
    expect(access.routine(argv('runtime-switch', handoff, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('runtime-switch', handoff, 'old'), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('runtime-switch', handoff), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('runtime-switch', { ...handoff, sessionId: 'other' }, 'current'), 'chat', 'turn'))
      .toBe(false)
    expect(access.routine(argv('runtime-switch-status', {}, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('runtime-switch-history', { limit: 8 }, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('runtime-switch-history', { limit: 8 }, 'old'), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('runtime-switch-history', { sessionId: 'other' }, 'current'), 'chat', 'turn'))
      .toBe(false)
    expect(access.routine(argv('runtime-switch-history', {}, undefined), 'chat', 'turn')).toBe(false)
    const memory = (action: string, token?: string) => {
      const command = argv('memory', {}, token)
      command.splice(6, 0, action)
      return command
    }
    for (const action of ['guide', 'navigate', 'search-page', 'search', 'get', 'batch', 'grant-list']) {
      expect(access.routine(memory(action, 'current'), 'chat', 'turn')).toBe(true)
      expect(access.routine(memory(action, 'old'), 'chat', 'turn')).toBe(false)
      expect(access.routine(memory(action), 'chat', 'turn')).toBe(false)
      expect(access.routine(argv('memory', { action }, 'current'), 'chat', 'turn')).toBe(true)
    }
    for (const action of ['remember', 'update', 'forget', 'index', 'grant', 'revoke', 'identity-confirm']) {
      expect(access.routine(memory(action, 'current'), 'chat', 'turn')).toBe(false)
    }
    expect(access.routine(memory('unknown', 'current'), 'chat', 'turn')).toBe(false)
    expect(access.routine(help('memory', 'current'), 'chat', 'turn')).toBe(true)
    const conflicting = memory('search', 'current')
    conflicting[conflicting.indexOf('--input') + 1] = JSON.stringify({ action: 'remember' })
    expect(access.routine(conflicting, 'chat', 'turn')).toBe(false)
    const send = {
      account: { adapterId: 'feishu', accountId: 'account', tenantId: 'tenant' },
      target: { id: 'oc_group', kind: 'group' },
      text: 'hello',
      operationId: 'one',
    }
    expect(access.routine(argv('send', send, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('ask', send, 'current'), 'chat', 'turn')).toBe(true)
    expect(
      access.routine(argv('ask', { ...send, target: { id: 'oc_other', kind: 'group' } }, 'current'), 'chat', 'turn'),
    ).toBe(false)
    expect(
      access.routine(argv('question-cancel', { account: send.account, operationId: 'one' }, 'current'), 'chat', 'turn'),
    ).toBe(false)
    expect(access.routine(argv('send', send, 'old'), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('send', { ...send, target: { id: 'oc_other', kind: 'group' } }), 'chat', 'turn')).toBe(
      false,
    )
    expect(access.routine(argv('task-settings-set', {}), 'chat', 'turn')).toBe(false)
    const checkpoint = {
      goal: 'task',
      constraints: 'keep history',
      completed: 'one',
      remaining: 'two',
      history: 'source',
      continueAtIdle: true,
    }
    const save = { expectedRevision: 0, checkpoint }
    expect(access.routine(argv('continuation-checkpoint', {}, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('continuation-history', { limit: 2 }, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('continuation-checkpoint-set', save, 'current'), 'chat', 'turn')).toBe(true)
    expect(access.routine(argv('continuation-checkpoint', {}), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('continuation-history', { sourceId: 'other' }, 'current'), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('continuation-checkpoint-set', save, 'old'), 'chat', 'turn')).toBe(false)
    expect(
      access.routine(argv('continuation-checkpoint-set', { ...save, sessionId: 'other' }, 'current'), 'chat', 'turn'),
    ).toBe(false)
    expect(
      access.routine(
        argv(
          'continuation-checkpoint-set',
          { ...save, checkpoint: { ...checkpoint, continueAtIdle: 'yes' } },
          'current',
        ),
        'chat',
        'turn',
      ),
    ).toBe(false)
    expect(access.routine(argv('continuation-policy-set', {}, 'current'), 'chat', 'turn')).toBe(false)
    expect(access.routine(argv('continuation-start', {}, 'current'), 'chat', 'turn')).toBe(false)
    expect(
      access.caller({
        'cordisx/channelContext': 'current',
        'x-codex-turn-metadata': { thread_id: 'other', turn_id: 'turn' },
      }),
    ).toBeUndefined()
    policy = parseChannelConversationPolicy({
      enabled: true,
      rules: [{ id: 'deny', action: 'send', effect: 'deny', userIds: ['ou_alice'] }],
    })
    expect(access.routine(argv('send', send), 'chat', 'turn')).toBe(false)
  })
})
