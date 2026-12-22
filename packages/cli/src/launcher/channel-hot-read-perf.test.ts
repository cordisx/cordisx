import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ChannelRuntime } from '@cordisx/channel-runtime'
import type { ChannelEventRef, ChannelPermissionBroker } from '@cordisx/channel-runtime'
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

  it('performs zero full-store snapshots or no-op mutations during idle pump()', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'channel-idle-pump-perf-'))
    const storeFile = path.join(dir, 'channel-conversations.json')
    const transportFile = path.join(dir, 'transport.json')
    const account = { adapterId: 'feishu', accountId: 'app', tenantId: 'tenant' }
    const accountKey = JSON.stringify([account.adapterId, account.accountId, account.tenantId])
    const caller = {
      source: 'cordisx:channel-consumer',
      pluginId: 'host-channel-consumer',
      generation: 'profile',
    }
    const permissions: ChannelPermissionBroker = { authorize: async () => 'allow' }
    const adapters = {
      [accountKey]: {
        kind: 'feishu',
        ref: { ...account },
        implementationStatus: 'implemented',
        configurationRevision: 1,
        secretState: 'ready',
        owner: caller,
        generation: 1,
        lastGoodRevision: 1,
        connectionState: 'ready',
      },
    }
    const inbox: Record<string, unknown> = {}
    const outbox: Record<string, unknown> = {}
    for (let i = 0; i < 200; i += 1) {
      const recordId = `inbox:${i}`
      inbox[recordId] = {
        recordId,
        fingerprint: `fp:${i}`,
        accountKey,
        operationId: `op:${i}`,
        caller,
        generation: 1,
        receivedAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        status: 'applied',
        attempts: 1,
        envelope: {
          input: {
            contract: 'cordisx.channel-user-input/v1',
            schemaVersion: 1,
            role: 'user',
            content: [{ type: 'text', text: `history ${i}` }],
            source: {
              kind: 'channel',
              event: {
                ...account,
                conversationId: `oc_${i}`,
                kind: 'group',
                threadId: `oc_${i}`,
                semantics: 'conversation',
                eventId: `evt_${i}`,
                messageId: `om_${i}`,
                actor: { ...account, userId: 'ou_user' },
              },
            },
            receivedAt: '2026-12-22T00:00:00.000Z',
          },
        },
      }
      outbox[`delivery:${i}`] = {
        deliveryId: `delivery:${i}`,
        accountKey,
        generation: 1,
        caller,
        target: {
          ...account,
          conversationId: `oc_${i}`,
          kind: 'group',
          threadId: `oc_${i}`,
          semantics: 'conversation',
        },
        kind: 'reply',
        text: `reply ${i}`,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        status: 'sent',
        attempts: 1,
        externalMessageId: `om_out_${i}`,
      }
    }
    await writeFile(
      transportFile,
      JSON.stringify({
        contract: 'cordisx.channel-store/v1',
        schemaVersion: 1,
        revision: 1,
        adapters,
        inbox,
        outbox,
        audit: [],
      }),
      'utf8',
    )
    const runtime = await ChannelRuntime.open({ storePath: transportFile, permissions })
    const initialCursor = runtime.latestInputCursor()
    const seedStore = await ChannelConversationStore.open(storeFile)
    await seedStore.mutate(state => {
      state.policy = {
        ...CHANNEL_CONVERSATION_POLICY_INITIAL,
        enabled: true,
        rules: [{ id: 'allow-send', action: 'send', effect: 'allow', userIds: ['ou_user'] }],
      }
      state.policyRevision = 1
      state.inputCursor = initialCursor
      for (let i = 0; i < 200; i += 1) {
        const recordId = `inbox:${i}`
        const isFailed = i < 12
        state.inputs[recordId] = {
          recordId,
          sequence: i + 1,
          mentionedBot: true,
          persisted: true,
          accepted: true,
          routed: true,
          feedback: {
            since: 0,
            reactionAttempted: true,
            waitAttempted: false,
            replyObserved: true,
            reaction: { reactionId: `rx:${i}`, emojiType: 'Typing' },
            completionAttempted: !isFailed,
          },
          input: {
            contract: 'cordisx.channel-user-input/v1',
            schemaVersion: 1,
            role: 'user',
            content: [{ type: 'text', text: `history ${i}` }],
            source: {
              kind: 'channel',
              event: {
                ...account,
                conversationId: `oc_${i}`,
                kind: 'group',
                threadId: `oc_${i}`,
                semantics: 'conversation',
                eventId: `evt_${i}`,
                messageId: `om_${i}`,
                actor: { ...account, userId: 'ou_user' },
              },
            },
            receivedAt: '2026-12-22T00:00:00.000Z',
          },
        }
        state.jobs[`job:${i}`] = {
          id: `job:${i}`,
          recordId,
          autoCreate: false,
          state: isFailed ? 'failed' : 'completed',
          finalDeliveryEnabled: false,
          replyDefaults: { mode: 'agent', fallbackMode: 'conversation' },
        }
      }
    })
    await seedStore.close()
    const consumer = await ChannelConversationConsumer.open({
      file: storeFile,
      profileId: 'default',
      access: () =>
        ({
          runtime,
          generation: 'gen-1',
          accounts: () => [{ ref: { ...account }, generation: 1 }],
        }) as unknown as import('./channel-conversation-tools.js').ChannelConversationAccess,
      native: () => undefined,
    })
    try {
      const convSnapshotSpy = vi.spyOn(ChannelConversationStore.prototype, 'snapshot')
      const convMutateSpy = vi.spyOn(ChannelConversationStore.prototype, 'mutate')
      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')

      await consumer.pump()

      expect(convSnapshotSpy).not.toHaveBeenCalled()
      expect(convMutateSpy).not.toHaveBeenCalled()
      expect(cloneSpy).not.toHaveBeenCalled()

      convSnapshotSpy.mockRestore()
      convMutateSpy.mockRestore()
      cloneSpy.mockRestore()
    } finally {
      await consumer.dispose()
      await runtime.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
