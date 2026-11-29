import { expect, it, vi } from 'vitest'
import { ChannelNativeSessions } from '../packages/cli/src/launcher/channel-native-sessions.js'
import { channelReactionInput } from '../packages/cli/src/launcher/channel-reaction-input.js'
import { a, channel, fixture, message, settle } from './helpers/channel-conversation-fixture.js'

it.each(
  [
    [
      'reaction without assistant',
      true,
      [{ type: 'userMessage', content: [] }, { type: 'commandExecution' }],
      'completed',
    ],
    ['reaction with commentary', true, [{ type: 'userMessage', content: [] }, {
      type: 'agentMessage',
      phase: 'commentary',
      text: 'thinking',
    }], 'failed'],
    ['ordinary emoji message', false, [{ type: 'userMessage', content: [] }], 'failed'],
  ] as const,
)('handles the production completion path for %s', async (_name, reaction, items, expected) => {
  const f = await fixture(undefined, false)
  const nativeRequest = vi.fn(async (method: string) => {
    if (method === 'thread/read') return { thread: { id: a, status: { type: 'idle' } } }
    if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'completed' }], nextCursor: null }
    if (method === 'thread/items/list') {
      return { data: [...items].reverse().map(item => ({ turnId: 'turn', item })), nextCursor: null }
    }
    return {}
  })
  const native = new ChannelNativeSessions({
    cwd: '/tmp',
    nativeRequest: nativeRequest as never,
    bridge: () => ({ call: async () => ({ status: 'sent', sessionId: a, turnId: 'turn' }) }) as never,
  })
  ;(f.consumer as unknown as { input: { native: () => unknown } }).input.native = () => native
  f.consumer.setNativeExtras(() => native)
  try {
    await f.consumer.policySet({ enabled: true, autoReply: true }, 0)
    await f.consumer.bind({ channel: channel(), mode: 'deliver', autoReply: true }, a)
    const incoming = reaction
      ? channelReactionInput(
        {
          messageId: 'bot-message',
          operator: { openId: 'human' },
          emojiType: 'OK',
          action: 'added',
          actionTime: 1000,
        },
        { target: channel(), text: 'previous answer' },
        'bot',
      )!
      : message('ordinary', '🙂')
    await f.consumer.receive('reaction-test', incoming)
    await vi.waitFor(async () => {
      await settle(f.consumer)
      expect(f.consumer.status().jobs[0]).toMatchObject({ state: expected })
    })
    expect(nativeRequest).toHaveBeenCalledWith('thread/items/list', expect.anything())
    if (expected === 'completed') expect(f.runtime.notifyOnce).not.toHaveBeenCalled()
  } finally {
    await native.close()
  }
})
