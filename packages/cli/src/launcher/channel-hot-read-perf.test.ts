import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { ChannelConversationStore } from './channel-conversation-store.js'
import { ChannelConversationConsumer } from './channel-conversation-consumer.js'
import { CHANNEL_CONVERSATION_POLICY_INITIAL } from './channel-conversation-policy.js'

const event: ChannelEventRef = {
  adapterId: 'feishu',
  accountId: 'app',
  tenantId: 'tenant',
  conversationId: 'oc_chat',
  kind: 'group',
  threadId: 'oc_chat',
  semantics: 'conversation',
  eventId: 'evt-1',
  messageId: 'om_1',
  actor: { adapterId: 'feishu', accountId: 'app', tenantId: 'tenant', userId: 'ou_user' },
}

describe('channel conversation store hot-read policy snapshot', () => {
  it('serves commandAllowed and policy readbacks without full-store snapshot clones', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'channel-policy-hot-read-'))
    const file = path.join(dir, 'channel-conversations.json')
    const store = await ChannelConversationStore.open(file)
    try {
      await store.mutate(state => {
        state.policy = {
          ...CHANNEL_CONVERSATION_POLICY_INITIAL,
          enabled: true,
          rules: [
            {
              id: 'allow-commands',
              action: 'command',
              effect: 'allow',
              userIds: ['ou_user'],
            },
            {
              id: 'allow-resource',
              action: 'command',
              effect: 'allow',
              commands: ['resource-read'],
              userIds: ['ou_user'],
            },
            {
              id: 'allow-send',
              action: 'send',
              effect: 'allow',
              userIds: ['ou_user'],
            },
          ],
        }
        state.policyRevision = 3
        for (let i = 0; i < 200; i += 1) {
          state.bindings[`b-${i}`] = {
            id: `b-${i}`,
            channel: {
              adapterId: 'feishu',
              accountId: 'app',
              tenantId: 'tenant',
              conversationId: `oc_${i}`,
              kind: 'group',
              threadId: `oc_${i}`,
              semantics: 'conversation',
            },
            sessionId: `session-${i}`,
            hostId: 'local',
            profileId: 'default',
            createdAt: '2026-12-15T00:00:00.000Z',
            fromSequence: 1,
            mode: 'deliver',
            autoReply: true,
            state: 'active',
          }
        }
      })

      const snapshotSpy = vi.spyOn(store, 'snapshot')
      const policySpy = vi.spyOn(store, 'policySnapshot')
      const policySnap = store.policySnapshot()
      expect(policySnap.revision).toBe(3)
      expect(policySnap.policy.enabled).toBe(true) // Returned policy is isolated from internal store state.
      ;(policySnap.policy as { enabled: boolean }).enabled = false
      expect(store.policySnapshot().policy.enabled).toBe(true)
      expect(snapshotSpy).not.toHaveBeenCalled()
      expect(policySpy).toHaveBeenCalledTimes(2)
    } finally {
      await store.close()
      expect(() => store.policySnapshot()).toThrow('CONVERSATION_STORE_CLOSED')
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('uses policySnapshot in ChannelConversationConsumer.commandAllowed and policy()', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'channel-consumer-hot-read-'))
    const file = path.join(dir, 'channel-conversations.json')
    const consumer = await ChannelConversationConsumer.open({
      file,
      profileId: 'default',
      access: () => undefined,
      native: () => undefined,
    })
    try {
      await consumer.policySet(
        {
          ...CHANNEL_CONVERSATION_POLICY_INITIAL,
          enabled: true,
          rules: [
            {
              id: 'allow-commands',
              action: 'command',
              effect: 'allow',
              userIds: ['ou_user'],
            },
            {
              id: 'allow-resource',
              action: 'command',
              effect: 'allow',
              commands: ['resource-read'],
              userIds: ['ou_user'],
            },
            {
              id: 'allow-send',
              action: 'send',
              effect: 'allow',
              userIds: ['ou_user'],
            },
          ],
        },
        0,
      )
      const fullSnapshotSpy = vi.spyOn(ChannelConversationStore.prototype, 'snapshot')
      const policySnapshotSpy = vi.spyOn(ChannelConversationStore.prototype, 'policySnapshot')
      expect(consumer.commandAllowed(event, 'history')).toBe(true)
      expect(consumer.sendAllowed(event)).toBe(true)
      expect(consumer.policy()).toMatchObject({ revision: 1, policy: { enabled: true } })
      expect(fullSnapshotSpy).not.toHaveBeenCalled()
      expect(policySnapshotSpy).toHaveBeenCalledTimes(3)
      fullSnapshotSpy.mockRestore()
      policySnapshotSpy.mockRestore()
    } finally {
      await consumer.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
