import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ChannelRuntime } from './runtime.js'
import { JsonChannelStore } from './store.js'
import type { ChannelPermissionBroker, ChannelPluginIdentity } from './types.js'

const account = { adapterId: 'feishu', accountId: 'cli_test', tenantId: 'tenant_1' }
const caller: ChannelPluginIdentity = {
  source: 'cordisx:channel-consumer',
  pluginId: 'host-channel-consumer',
  generation: 'profile',
}
const permissions: ChannelPermissionBroker = {
  authorize: async () => 'allow',
}

describe('JsonChannelStore hot-read isolation', () => {
  it('serves inputsSince and snapshot without full-store snapshot clones and isolates returned copies', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'channel-runtime-hot-read-'))
    const file = path.join(dir, 'transport.json')
    const store = await JsonChannelStore.open(file)
    try {
      await store.transaction(state => {
        state.adapters[JSON.stringify([account.adapterId, account.accountId, account.tenantId])] = {
          kind: 'feishu',
          ref: { ...account },
          implementationStatus: 'implemented',
          configurationRevision: 1,
          secretState: 'ready',
          owner: caller,
          generation: 1,
          lastGoodRevision: 1,
          connectionState: 'ready',
        }
        for (let i = 0; i < 200; i += 1) {
          const id = `inbox:${i}`
          state.inbox[id] = {
            recordId: id,
            fingerprint: `fp:${i}`,
            accountKey: JSON.stringify([account.adapterId, account.accountId, account.tenantId]),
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
                content: [{ type: 'text', text: `msg ${i}` }],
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
          state.outbox[`delivery:${i}`] = {
            deliveryId: `delivery:${i}`,
            accountKey: JSON.stringify([account.adapterId, account.accountId, account.tenantId]),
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
      })

      const runtime = await ChannelRuntime.open({ storePath: file, permissions })
      const snapshotSpy = vi.spyOn(JsonChannelStore.prototype, 'snapshot')

      const runtimeSnap = runtime.snapshot()
      expect(runtimeSnap.accounts).toHaveLength(1)
      ;(runtimeSnap.accounts[0]!.ref as { tenantId: string }).tenantId = 'mutated'
      expect(runtime.snapshot().accounts[0]!.ref.tenantId).toBe(account.tenantId)

      const initialCursor = runtime.latestInputCursor()
      const readback = await runtime.inputsSince(caller, [{ account }], 'channel-input:199:inbox:198', 10)
      expect(readback.messages).toHaveLength(1)
      expect(readback.cursor).toBe(initialCursor)
      ;(readback.messages[0]!.input.content[0] as { text: string }).text = 'mutated'
      const readbackAgain = await runtime.inputsSince(caller, [{ account }], 'channel-input:199:inbox:198', 10)
      expect((readbackAgain.messages[0]!.input.content[0] as { text: string }).text).toBe('msg 199')

      expect(snapshotSpy).not.toHaveBeenCalled()
      snapshotSpy.mockRestore()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
