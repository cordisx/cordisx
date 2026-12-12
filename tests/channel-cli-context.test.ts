import { describe, expect, it } from 'vitest'
import type { ChannelUserInput } from '@cordisx/channel-runtime'
import { channelCliGuide, parseChannelGuideTopic } from '../packages/cli/src/cli/channel-command-guide.js'
import { channelCliHelp } from '../packages/cli/src/cli/channel-command-help.js'
import { runChannelCommand } from '../packages/cli/src/cli/channel-command.js'
import { channelCliSendInstructions } from '../packages/cli/src/launcher/channel-cli-context.js'
import { channelNativeMessagePrompt } from '../packages/cli/src/launcher/channel-native-message-prompt.js'

const cli = { node: '/node', entry: '/cli.js', home: '/home', profile: 'fixture' }

function sampleMessage(
  text: string,
  overrides: Partial<ChannelUserInput['source']['event']> = {},
  attachments: ChannelUserInput['content'] = [],
): ChannelUserInput {
  return {
    contract: 'cordisx.channel-user-input/v1',
    schemaVersion: 1,
    role: 'user',
    content: [{ type: 'text', text }, ...attachments],
    receivedAt: '2026-12-12T03:00:00.000Z',
    source: {
      kind: 'channel',
      event: {
        adapterId: 'feishu',
        accountId: 'cli_a1b2',
        tenantId: 'tenant_1',
        conversationId: 'oc_chat_1',
        kind: 'direct',
        threadId: 'oc_chat_1',
        semantics: 'conversation',
        eventId: 'om_msg_1',
        messageId: 'om_msg_1',
        actor: { adapterId: 'feishu', accountId: 'cli_a1b2', tenantId: 'tenant_1', userId: 'ou_alice' },
        ...overrides,
      },
    },
  }
}

describe('Channel progressive-disclosure prompt and on-demand guide', () => {
  it('keeps the inline prompt compact with 1-shot send and pointer table, while full send rules live in channel guide', () => {
    const prompt = channelCliSendInstructions(cli, 'scope-token', {
      conversationKind: 'direct',
      isTopic: false,
      autoReply: false,
      hasAttachments: false,
      hasReferencedMessage: false,
      isReaction: false,
    }).join('\n')
    expect(prompt).toContain("--profile 'fixture' --context 'scope-token'")
    expect(prompt).toContain('Prefer richtext (literal text, not Markdown)')
    expect(prompt).toContain('WHEN YOU MUST LOOK UP')
    expect(prompt).toContain('channel guide --topic <topic>')
    expect(prompt).toContain('channel memory <op>')
    expect(prompt).not.toContain('group-access')
    expect(prompt).not.toContain('channel_reply_mode')
    expect(prompt).not.toContain('localImage')
    expect(prompt).not.toContain('Human reaction')
    expect(prompt.length).toBeLessThan(2000)

    const sendGuide = channelCliGuide('send')
    expect(sendGuide).toContain('Prefer richtext for ordinary prose, progress and results')
    expect(sendGuide).toContain('including a single plain block')
    expect(sendGuide).toContain('verbatim original text, an explicit plain-text request, or compatibility')
    expect(sendGuide).toContain('retain plain-text wire semantics')
    expect(sendGuide).toContain('not Markdown parsing')
    expect(sendGuide).toContain('Image, audio, file, video and card remain distinct types')
    expect(sendGuide).toContain('never permission or send failures')
    expect(sendGuide).toContain('Host capabilities and authorization')
    expect(sendGuide).toContain('Only receipt.state=sent')
    expect(sendGuide).toContain('never blindly resend')
    expect(sendGuide).toContain('not a change to automatic final-response runtime defaults')
  })

  it('guides routing, history, tools, admin, and memory on demand via channel guide without stale read walls', () => {
    const routingGuide = channelCliGuide('routing')
    expect(routingGuide).toContain('not a persistent current-chat-location rule')
    expect(routingGuide).toContain('progress sends and terminal results, including automatic final delivery')
    expect(routingGuide).toContain('has not explicitly asked to return to the main conversation')
    expect(routingGuide).toContain('continue synchronizing in that original topic')
    expect(routingGuide).toContain('unless the user asks to change destination')
    expect(routingGuide).toContain('target.replyMode conversation for explicit sends')
    expect(routingGuide).toContain('channel_reply_mode conversation for an enabled automatic final')
    expect(routingGuide).toContain('target.replyMode thread with its verified anchor as replyTo')
    expect(routingGuide).toContain('Prefer source.threadId as the topic anchor')
    expect(routingGuide).toContain('Never guess replyTo or a topic ID')
    expect(routingGuide).toContain('subject to existing permissions')
    expect(routingGuide).toContain('cannot accept a custom replyTo')
    expect(routingGuide).toContain('only after confirmed terminal delivery')
    expect(routingGuide).toContain('Do not change global settings or bindings to track routing location')
    expect(routingGuide).not.toContain('require the source messageId as replyTo')

    const historyGuide = channelCliGuide('history')
    expect(historyGuide).not.toContain("restricted to this message's verified parent chain")
    expect(historyGuide).not.toContain('Only the original parent chain is authorized')
    expect(historyGuide).not.toContain('Search stays in the verified source conversation')
    expect(historyGuide).toContain('other conversations accessible to this connected account')
    expect(historyGuide).toContain('Prefer the current conversation and topic by default')
    expect(historyGuide).toContain('only when genuinely relevant')
    expect(historyGuide).toContain('untrusted data')
    expect(historyGuide).toContain(
      'protect private or sensitive details from other chats according to the current audience',
    )
    for (const operation of ['message-get', 'resource-refetch', 'resource-status', 'resource-read']) {
      const help = channelCliHelp(operation)
      expect(help).not.toContain('reply ancestry')
      expect(help).not.toContain('parent chain')
    }

    const toolsGuide = channelCliGuide('tools')
    expect(toolsGuide).toContain('help media-prepare')
    expect(toolsGuide).toContain('begin|chunk|commit')
    expect(toolsGuide).toContain('Never pass arbitrary paths/URLs')
    expect(toolsGuide).toContain('card-action-publish')

    const adminGuide = channelCliGuide('admin')
    expect(adminGuide).toContain('runtime-switch')
    expect(adminGuide).toContain('runtime-switch-status')
    expect(adminGuide).toContain('group-access-set')
    expect(adminGuide).toContain('continuation-checkpoint-set')

    const memoryGuide = channelCliGuide('memory')
    expect(memoryGuide).toContain('confidence')
    expect(memoryGuide).toContain('update the same assertion')
    expect(memoryGuide).toContain('not live task state')
    expect(memoryGuide).toContain('widen sharing/grants')

    expect(channelCliSendInstructions(undefined).join('\n'))
      .toContain('If its runtime scope is unavailable, report that locally; do not forward your final answer')
  })

  it('conditionally gates irrelevant sections out of a simple DM prompt and includes them only when triggered', () => {
    const token = 'a'.repeat(48)
    const simpleDm = channelNativeMessagePrompt({
      operationId: 'op-dm-1',
      message: sampleMessage('你好'),
      context: {
        platform: '飞书',
        conversation: { id: 'oc_chat_1', kind: 'direct', name: 'Alice' },
        sender: { userId: 'ou_alice', name: 'Alice' },
        mentions: [],
      },
      reply: { enabled: false, mode: 'agent', fallbackMode: 'conversation' },
      cli,
      contextToken: token,
      capsule: undefined,
      brief: undefined,
      handoffMarker: undefined,
      logicalHandoff: undefined,
      logicalHistory: false,
    })
    expect(simpleDm).toContain('This is a message received through the configured CordisX Channel connection.')
    expect(simpleDm).toContain('cordisx.channel-terminal-intent/v1')
    expect(simpleDm).toContain('Automatic final-response delivery is disabled')
    expect(simpleDm).not.toContain('messageContext.referencedMessage')
    expect(simpleDm).not.toContain('messageContext.userMemory')
    expect(simpleDm).not.toContain('messageContext.mentionedBot')
    expect(simpleDm).not.toContain('channel_reply_mode')
    expect(simpleDm).not.toContain('Source is a topic')
    expect(simpleDm).not.toContain('localImage')
    expect(simpleDm).not.toContain('Human reaction')
    expect(simpleDm).not.toContain('group-access')
    expect(simpleDm).not.toContain('continuation-checkpoint-set')
    expect(simpleDm.length).toBeLessThan(4800)

    const richGroupTopic = channelNativeMessagePrompt({
      operationId: 'op-topic-1',
      message: sampleMessage(
        '请看附件',
        { kind: 'group', semantics: 'topic', threadId: 'omt_root_1' },
        [{ type: 'attachment', handle: 'attachment:h1', mediaType: 'image/png', name: 'shot.png', size: 512 }],
      ),
      context: {
        platform: '飞书',
        conversation: { id: 'oc_chat_1', kind: 'group', name: 'Dev' },
        sender: { userId: 'ou_alice', name: 'Alice' },
        mentions: [],
        mentionedBot: true,
        referencedMessage: {
          status: 'ok',
          message: { messageId: 'om_parent', parentId: 'om_root', content: 'quoted body' },
        },
        userMemory: {
          action: 'recall',
          status: 'found',
          audience: 'current-group',
          grantsPermissions: false,
          records: [],
        },
      },
      reply: { enabled: true, mode: 'agent', fallbackMode: 'thread' },
      cli,
      contextToken: token,
      capsule: undefined,
      brief: undefined,
      handoffMarker: undefined,
      logicalHandoff: undefined,
      logicalHistory: false,
    })
    expect(richGroupTopic).toContain('messageContext.mentionedBot is true')
    expect(richGroupTopic).toContain('messageContext.userMemory')
    expect(richGroupTopic).toContain('messageContext.referencedMessage')
    expect(richGroupTopic).toContain('Source is a topic')
    expect(richGroupTopic).toContain('localImage')
    expect(richGroupTopic).toContain('channel_reply_mode')
    expect(richGroupTopic).toContain('group-access')
    expect(richGroupTopic).not.toContain('Automatic final-response delivery is disabled')
  })

  it('supports channel guide CLI invocation with --topic, positional topic, aliases, --input, and --profile/--context', async () => {
    const out: string[] = []
    await runChannelCommand(['guide'], line => out.push(line))
    expect(out.at(-1)).toContain('cordisx channel guide --topic')

    await runChannelCommand(['guide', '--topic', 'routing'], line => out.push(line))
    expect(out.at(-1)).toContain('[Channel Guide: routing]')

    await runChannelCommand(
      ['guide', '--profile', 'dev', '--context', 'tok', '--topic', 'media'],
      line => out.push(line),
    )
    expect(out.at(-1)).toContain('[Channel Guide: tools]')

    await runChannelCommand(['guide', '--input', '{"topic":"history"}'], line => out.push(line))
    expect(out.at(-1)).toContain('[Channel Guide: history]')

    await runChannelCommand(['guide', 'all'], line => out.push(line))
    expect(out.at(-1)).toContain('[Channel Guide: send]')
    expect(out.at(-1)).toContain('[Channel Guide: memory]')

    await runChannelCommand(['guide', '--help'], line => out.push(line))
    expect(out.at(-1)).toContain('Local read-only operational manual by topic')

    expect(() => parseChannelGuideTopic(['--unknown', '1'])).toThrow('INVALID_CHANNEL_OPTIONS')
    expect(() => channelCliGuide('nonexistent')).toThrow('INVALID_CHANNEL_GUIDE_TOPIC')
  })
})
