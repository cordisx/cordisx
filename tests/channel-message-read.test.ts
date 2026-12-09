import { describe, expect, it, vi } from 'vitest'
import { channelDirectReply, channelMessageRead } from '../packages/cli/src/launcher/channel-message-read.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'

const account = { adapterId: 'feishu', accountId: 'app', tenantId: 'tenant' }
const source = {
  ...account,
  conversationId: 'oc_chat',
  kind: 'group' as const,
  semantics: 'reply-chain' as const,
  threadId: 'om_root',
  eventId: 'om_current',
  messageId: 'om_current',
}
const rows = {
  om_current: { message_id: 'om_current', chat_id: 'oc_chat', parent_id: 'om_parent', root_id: 'om_root' },
  om_parent: {
    message_id: 'om_parent',
    chat_id: 'oc_chat',
    parent_id: 'om_root',
    msg_type: 'text',
    body: { content: '{"text":"https://example.test/mr"}' },
    sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user', sender_name: 'Alice' },
  },
  om_root: { message_id: 'om_root', chat_id: 'oc_chat', body: { content: '{"text":"older"}' } },
}
const sdk = (get: unknown) => ({ rawClient: { im: { v1: { message: { get } } } } }) as never

describe('referenced Channel messages', () => {
  it('reads the direct parent with sender and content, not the reply-chain root', async () => {
    const get = vi.fn(async ({ path }: { path: { message_id: keyof typeof rows } }) => ({
      code: 0,
      data: { items: [rows[path.message_id]] },
    }))
    const result = await channelDirectReply(source, sdk(get))
    expect(get.mock.calls.map(call => call[0].path.message_id)).toEqual(['om_current', 'om_parent'])
    expect(result).toMatchObject({
      status: 'ok',
      message: {
        messageId: 'om_parent',
        parentId: 'om_root',
        sender: { id: 'ou_alice', name: 'Alice' },
        content: '{"text":"https://example.test/mr"}',
      },
    })
  })
  it('does not expose other chats, deleted messages or platform error details', async () => {
    const get = async () => ({ code: 0, data: { items: [{ ...rows.om_parent, chat_id: 'oc_other' }] } })
    expect(await channelMessageRead(source, 'om_parent', sdk(get))).toEqual({
      status: 'unavailable',
      code: 'CHANNEL_MESSAGE_NOT_ACCESSIBLE',
    })
    expect(await channelMessageRead(source, 'om_parent', sdk(async () => ({ code: 230027, msg: 'private' }))))
      .toEqual({ status: 'unavailable', code: 'CHANNEL_MESSAGE_READ_FAILED' })
    expect(await channelDirectReply({ ...source, semantics: 'conversation' }, sdk(get))).toBeUndefined()
  })
  it('expands the quoted merged-forward tree without exposing unrelated messages', async () => {
    const get = vi.fn(async ({ path }: { path: { message_id: string } }) => ({
      code: 0,
      data: {
        items: path.message_id === 'om_current' ? [rows.om_current] : [
          { message_id: 'om_parent', chat_id: 'oc_chat', msg_type: 'merge_forward', body: { content: 'placeholder' } },
          {
            message_id: 'om_child',
            upper_message_id: 'om_nested',
            chat_id: 'oc_original',
            msg_type: 'text',
            body: { content: '{"text":"青色纸鹤"}' },
          },
          { message_id: 'om_nested', upper_message_id: 'om_parent', msg_type: 'merge_forward' },
          {
            message_id: 'om_other',
            upper_message_id: 'om_unrelated',
            chat_id: 'oc_other',
            msg_type: 'text',
            body: { content: '{"text":"private"}' },
          },
          {
            message_id: 'om_second',
            upper_message_id: 'om_parent',
            msg_type: 'text',
            body: { content: '{"text":"琥珀灯塔"}' },
          },
          {
            message_id: 'om_card',
            upper_message_id: 'om_parent',
            msg_type: 'interactive',
            body: { content: '{"channelGenericAction":true,"value":"private-action-token","text":"card"}' },
          },
        ],
      },
    }))
    const result = await channelDirectReply(source, sdk(get))
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') throw new Error('expected referenced message')
    expect(result.message.content).toContain('青色纸鹤')
    expect(result.message.content).toContain('琥珀灯塔')
    expect(result.message.content).toContain('quoted data')
    expect(result.message.content).not.toContain('private')
    expect(get).toHaveBeenCalledTimes(2)
  })
  it('reports unavailable forwarded contents instead of treating the root placeholder as text', async () => {
    const get = async () => ({
      code: 0,
      data: {
        items: [
          { message_id: 'om_parent', chat_id: 'oc_chat', msg_type: 'merge_forward', body: { content: 'placeholder' } },
        ],
      },
    })
    const result = await channelMessageRead(source, 'om_parent', sdk(get))
    expect(result).toMatchObject({ status: 'ok', message: { content: expect.stringContaining('unavailable') } })
    expect(JSON.stringify(result)).not.toContain('placeholder')
  })
  it('does not pretend a reply-chain root is the direct parent when parent metadata is missing', async () => {
    const get = vi.fn(async () => ({
      code: 0,
      data: { items: [{ message_id: 'om_current', chat_id: 'oc_chat', root_id: 'om_root' }] },
    }))
    expect(await channelDirectReply(source, sdk(get))).toEqual({
      status: 'unavailable',
      code: 'CHANNEL_PARENT_NOT_AVAILABLE',
    })
    expect(get).toHaveBeenCalledOnce()
  })
  it('reads non-reply-chain messages and other accessible conversations on the same account directly', async () => {
    const readMessage = vi.fn(async (_event, id: string) => ({
      status: 'ok' as const,
      message: { messageId: id },
    }))
    let generation = 'one'
    const access = {
      accounts: () => [{ ref: account, state: 'ready' }, { ref: { ...account, tenantId: 'other' }, state: 'ready' }],
      readMessage,
    }
    const consumer = {
      agentAccess: {
        caller: () => ({ source, threadId: 'chat' }),
        hasPreparation: () => false,
        preparation: () => false,
      },
      taskSettings: { isBound: () => true },
    }
    const tools = new ChannelConversationTools(() => ({ ...access, generation }) as never, consumer as never)
    const input = { account, conversationId: 'oc_chat', kind: 'group', messageId: 'om_root' }
    expect(await tools.call('message-get', input, {})).toMatchObject({
      status: 'ok',
      message: { messageId: 'om_root' },
    })
    expect(await tools.call('message-get', { ...input, messageId: 'om_unrelated' }, {})).toMatchObject({
      status: 'ok',
      message: { messageId: 'om_unrelated' },
    })
    expect(
      await tools.call('message-get', { ...input, conversationId: 'oc_other', kind: 'direct', messageId: 'om_dm' }, {}),
    ).toMatchObject({
      status: 'ok',
      message: { messageId: 'om_dm' },
    })
    expect(readMessage.mock.calls.map(call => [call[0].conversationId, call[0].kind, call[1]])).toEqual([
      ['oc_chat', 'group', 'om_root'],
      ['oc_chat', 'group', 'om_unrelated'],
      ['oc_other', 'direct', 'om_dm'],
    ])
    expect(await tools.call('message-get', { ...input, account: { ...account, tenantId: 'other' } }, {})).toMatchObject(
      {
        status: 'rejected',
        code: 'CHANNEL_SOURCE_SCOPE_MISMATCH',
      },
    )
    readMessage.mockImplementationOnce(async () => {
      generation = 'two'
      return { status: 'ok' as const, message: { messageId: 'om_root' } }
    })
    expect(await tools.call('message-get', input, {})).toMatchObject({
      status: 'rejected',
      code: 'CHANNEL_GENERATION_CHANGED',
    })
    tools.dispose()
  })
})
