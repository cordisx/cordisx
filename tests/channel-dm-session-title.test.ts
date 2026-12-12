import { describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef, ChannelUserInput } from '@cordisx/channel-runtime'
import {
  ChannelChatOrganization,
  channelChatTitle,
  channelEventInitialTitleName,
  isGenericDirectChannelTitle,
} from '../packages/cli/src/launcher/channel-chat-organization.js'
import {
  ChannelConversationDisplayStore,
  conversationDisplayName,
} from '../packages/cli/src/launcher/channel-conversation-display-store.js'
import { ChannelLiveDirectory } from '../packages/cli/src/launcher/channel-live-directory.js'
import { reconcileDirectBindingTitles } from '../packages/cli/src/launcher/channel-direct-title-reconcile.js'
import type { ChannelConversationState } from '../packages/cli/src/launcher/channel-conversation-store.js'

const dmEvent: ChannelEventRef = {
  adapterId: 'feishu',
  accountId: 'acc-1',
  tenantId: 'tenant-1',
  conversationId: 'oc_dm_peer_1',
  kind: 'direct',
  threadId: 'oc_dm_peer_1',
  semantics: 'conversation',
  eventId: 'ev-1',
  messageId: 'om_msg_1',
  actor: { adapterId: 'feishu', accountId: 'acc-1', tenantId: 'tenant-1', userId: 'ou_peer_1' },
}

const dmInput: ChannelUserInput = {
  source: { event: dmEvent, receivedAt: '2026-12-12T00:00:00.000Z' },
  text: '你好',
}

describe('channel DM session titles', () => {
  it('derives new DM title immediately from peer display name and rejects generic/raw fallbacks', () => {
    expect(
      channelChatTitle(dmEvent, channelEventInitialTitleName(dmEvent, { sender: { name: '奉自利' } })),
    ).toBe('飞书 · 奉自利')
    expect(
      channelChatTitle(
        dmEvent,
        channelEventInitialTitleName(dmEvent, {
          conversation: { name: '私聊' },
          sender: { name: '奉自利' },
        }),
      ),
    ).toBe('飞书 · 奉自利')
    expect(
      channelChatTitle(
        dmEvent,
        channelEventInitialTitleName(dmEvent, {
          conversation: { name: 'Direct message' },
          sender: { name: 'ou_123456' },
        }),
      ),
    ).toBe('飞书 · 私聊')
    expect(channelChatTitle(dmEvent, undefined)).toBe('飞书 · 私聊')
    expect(channelChatTitle(dmEvent, 'ou_123456')).toBe('飞书 · 私聊')
    expect(conversationDisplayName('私聊', dmEvent)).toBeUndefined()
    expect(conversationDisplayName('Direct message', dmEvent)).toBeUndefined()
    expect(conversationDisplayName('奉自利', dmEvent)).toBe('奉自利')
    expect(isGenericDirectChannelTitle('飞书 · 私聊', dmEvent)).toBe(true)
    expect(isGenericDirectChannelTitle('飞书 · Direct message', dmEvent)).toBe(true)
    expect(isGenericDirectChannelTitle('飞书 · 奉自利', dmEvent)).toBe(false)
    expect(isGenericDirectChannelTitle('飞书 · 群聊', { ...dmEvent, kind: 'group' })).toBe(false)
  })

  it('resolves DM peer name from ChannelSenderDirectory (sender-display and im.v1.message.get) when contact API is unavailable', async () => {
    const conversationDisplay = new ChannelConversationDisplayStore()
    const senderDisplay = new ChannelConversationDisplayStore()
    senderDisplay.put(
      {
        adapterId: 'feishu',
        accountId: 'acc-1',
        tenantId: 'tenant-1',
        conversationId: 'ou_peer_1',
        kind: 'direct',
      },
      { name: '奉自利' },
    )
    const directory = new ChannelLiveDirectory(conversationDisplay, senderDisplay)
    directory.observe(dmInput)
    expect(directory.conversationDisplay(dmEvent).name).toBe('奉自利')
    expect(await directory.name({ ...dmEvent, actor: undefined })).toBe('奉自利')
    expect(conversationDisplay.get(dmEvent)?.name).toBe('奉自利')
    directory.clear()

    const freshConv = new ChannelConversationDisplayStore()
    const freshSender = new ChannelConversationDisplayStore()
    const live = new ChannelLiveDirectory(freshConv, freshSender)
    live.connected(dmEvent, {
      rawClient: {
        im: {
          v1: {
            message: {
              get: vi.fn(async () => ({
                code: 0,
                data: {
                  items: [{
                    message_id: 'om_msg_1',
                    chat_id: 'oc_dm_peer_1',
                    sender: { id_type: 'open_id', id: 'ou_peer_1', sender_name: '奉自利' },
                  }],
                },
              })),
            },
          },
        },
        contact: {
          v3: {
            user: {
              get: vi.fn(async () => ({ code: 99991672 })),
            },
          },
        },
      },
    } as never)
    expect(await live.name(dmEvent)).toBe('奉自利')
    expect(freshConv.get(dmEvent)?.name).toBe('奉自利')
    live.clear()
  })

  it('upgrades existing DM session from generic title to peer name while preserving manual renames and group chats', async () => {
    const existingSessionId = '01a26824-f27a-7ca3-b992-51b25721b45e'
    const manualSessionId = '01a26824-f27a-7ca3-b992-51b25721b45f'
    const groupSessionId = '01a26824-f27a-7ca3-b992-51b25721b460'
    const threads: Record<string, { id: string; name: string }> = {
      [existingSessionId]: { id: existingSessionId, name: '飞书 · 私聊' },
      [manualSessionId]: { id: manualSessionId, name: '我的手动命名对话' },
      [groupSessionId]: { id: groupSessionId, name: '飞书 · CordisX dev 附件' },
    }
    const nativeRequest = vi.fn(async (method: string, params: Readonly<Record<string, unknown>>) => {
      const threadId = String(params.threadId)
      if (method === 'thread/read') return { thread: { ...threads[threadId] } }
      if (method === 'thread/name/set') {
        threads[threadId]!.name = String(params.name)
        return { ok: true }
      }
      throw new Error(`unexpected method ${method}`)
    })
    const organization = new ChannelChatOrganization({ nativeRequest })
    const native = {
      refineDirectSessionTitle: (sessionId: string, event: ChannelEventRef, name?: string) =>
        organization.refineGenericDirectTitle(sessionId, event, channelChatTitle(event, name)),
    }
    const state = {
      bindings: {
        b1: {
          id: 'b1',
          channel: {
            adapterId: 'feishu',
            accountId: 'acc-1',
            tenantId: 'tenant-1',
            conversationId: 'oc_dm_peer_1',
            kind: 'direct',
            threadId: 'oc_dm_peer_1',
            semantics: 'conversation',
          },
          sessionId: existingSessionId,
          hostId: 'local',
          profileId: 'default',
          createdAt: '2026-12-12T00:00:00.000Z',
          fromSequence: 0,
          mode: 'deliver',
          autoReply: true,
          state: 'active',
        },
        b2: {
          id: 'b2',
          channel: {
            adapterId: 'feishu',
            accountId: 'acc-1',
            tenantId: 'tenant-1',
            conversationId: 'oc_dm_peer_1',
            kind: 'direct',
            threadId: 'oc_dm_peer_1',
            semantics: 'conversation',
          },
          sessionId: manualSessionId,
          hostId: 'local',
          profileId: 'default',
          createdAt: '2026-12-12T00:00:00.000Z',
          fromSequence: 0,
          mode: 'deliver',
          autoReply: true,
          state: 'active',
        },
        b3: {
          id: 'b3',
          channel: {
            adapterId: 'feishu',
            accountId: 'acc-1',
            tenantId: 'tenant-1',
            conversationId: 'oc_group_1',
            kind: 'group',
            threadId: 'oc_group_1',
            semantics: 'conversation',
          },
          sessionId: groupSessionId,
          hostId: 'local',
          profileId: 'default',
          createdAt: '2026-12-12T00:00:00.000Z',
          fromSequence: 0,
          mode: 'deliver',
          autoReply: true,
          state: 'active',
        },
      },
      inputs: {
        r1: {
          recordId: 'r1',
          input: dmInput,
          mentionedBot: false,
          sequence: 1,
          persisted: true,
          addressing: { mentions: [], senderName: '奉自利' },
          accepted: true,
          routed: true,
        },
      },
    } as unknown as ChannelConversationState

    const reconciled = new Set<string>()
    await reconcileDirectBindingTitles(state, undefined, native, reconciled)
    expect(threads[existingSessionId]!.name).toBe('飞书 · 奉自利')
    expect(threads[manualSessionId]!.name).toBe('我的手动命名对话')
    expect(threads[groupSessionId]!.name).toBe('飞书 · CordisX dev 附件')
    expect(reconciled.has(existingSessionId)).toBe(true)
    expect(reconciled.has(manualSessionId)).toBe(true)
    expect(reconciled.has(groupSessionId)).toBe(false)
  })
})
