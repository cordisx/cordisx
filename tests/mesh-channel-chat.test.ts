import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelRuntime, type ChannelTenantRef, type ChannelTransportActivity } from '@cordisx/channel-runtime'
import type { ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { listLocalMeshChannelConversations } from '../packages/cli/src/cli/local-mesh-channel-chat.js'
import type { LocalChannelService } from '../packages/cli/src/launcher/channel-service.js'
import { ChannelConversationTools } from '../packages/cli/src/launcher/channel-conversation-tools.js'
import {
  type MeshChannelBindingsResponse,
  type MeshChannelConversationsResponse,
  type MeshChannelMessagesResponse,
  type MeshChannelOverviewResponse,
  type MeshChannelSendMessageResponse,
  sanitizeMeshChannelAccount,
} from '../packages/cli/src/mesh/index.js'
import { callMeshChatApi, makeValidAvatar, pairNodes, startChatNode } from './helpers/mesh-channel-chat-harness.js'

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

describe('Mesh Channel accountAvatar + Unified Channel Chat & Bot-Identity Send', () => {
  it('preserves valid accountAvatar end-to-end across local and remote Mesh snapshots and strips invalid avatars', async () => {
    const validAvatar = makeValidAvatar()
    const sanitizedValid = sanitizeMeshChannelAccount({
      connectionToken: 'chm_valid',
      adapterKind: 'feishu',
      accountAvatar: validAvatar,
    })
    expect(sanitizedValid?.accountAvatar).toEqual(validAvatar)

    const sanitizedInvalid = sanitizeMeshChannelAccount({
      connectionToken: 'chm_invalid',
      adapterKind: 'feishu',
      accountAvatar: { contract: 'bogus', mediaType: 'image/svg+xml', data: '<svg/>' },
    })
    expect(sanitizedInvalid).not.toBeNull()
    expect(sanitizedInvalid?.accountAvatar).toBeUndefined()

    const localNode = await startChatNode(cleanupQueue, {
      displayName: 'Mac Local',
      ref: { adapterId: 'feishu', accountId: 'cli_local_bot', tenantId: 'tenant_a' },
      accountAvatar: validAvatar,
    })
    const remoteGood = await startChatNode(cleanupQueue, {
      displayName: 'Remote Erjie',
      ref: { adapterId: 'feishu', accountId: 'cli_erjie_bot', tenantId: 'tenant_b' },
      accountAvatar: validAvatar,
    })
    const remoteBadAvatar = await startChatNode(cleanupQueue, {
      displayName: 'Remote BadAvatar',
      ref: { adapterId: 'feishu', accountId: 'cli_bad_bot', tenantId: 'tenant_c' },
      injectInvalidAvatar: true,
    })
    await pairNodes(localNode, remoteGood)
    await pairNodes(localNode, remoteBadAvatar)

    const overviewRes = await callMeshChatApi({
      service: localNode.service,
      method: 'GET',
      pathname: '/api/mesh/channels/overview',
    })
    expect(overviewRes.handled).toBe(true)
    expect(overviewRes.status).toBe(200)
    const overview = overviewRes.body as unknown as MeshChannelOverviewResponse
    const selfAccount = overview.nodes.find(n => n.nodeId === localNode.nodeId)?.accounts[0]
    const erjieAccount = overview.nodes.find(n => n.nodeId === remoteGood.nodeId)?.accounts[0]
    const badAccount = overview.nodes.find(n => n.nodeId === remoteBadAvatar.nodeId)?.accounts[0]

    expect(selfAccount?.accountAvatar).toEqual(validAvatar)
    expect(erjieAccount?.accountAvatar).toEqual(validAvatar)
    expect(badAccount).toBeDefined()
    expect(badAccount?.accountAvatar).toBeUndefined()
  })

  it('serves conversations, merged remoteHistory + activity messages with sourceSession, bindings, and bot send locally AND across remote peers', async () => {
    const ref: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_chat_bot', tenantId: 'tenant_chat' }
    const entries: ChannelTransportActivity[] = [
      {
        conversation: { ...ref, conversationId: 'oc_group_alpha', kind: 'group' },
        id: 'inbox:1',
        direction: 'incoming',
        state: 'received',
        occurredAt: '2026-12-18T08:01:00.000Z',
        text: '你好，帮我看下发布状态',
        actorId: 'ou_zhangsan',
        eventId: 'om_in_1',
        externalMessageId: 'om_in_1',
      },
      {
        conversation: { ...ref, conversationId: 'oc_group_alpha', kind: 'group' },
        id: 'delivery:binding-reply-1',
        direction: 'outgoing',
        state: 'sent',
        occurredAt: '2026-12-18T08:02:00.000Z',
        text: '已检查完毕，一切正常',
        externalMessageId: 'om_out_binding_1',
        replyToMessageId: 'om_in_1',
      },
      {
        conversation: { ...ref, conversationId: 'oc_group_alpha', kind: 'group' },
        id: 'delivery:cli-send-1',
        direction: 'outgoing',
        state: 'sent',
        occurredAt: '2026-12-18T08:03:00.000Z',
        text: 'CLI 主动播报：构建已通过',
        externalMessageId: 'om_out_cli_1',
        sourceSession: {
          sessionId: 'claude-native-session-99',
          providerId: 'claude-code',
          turnId: 'turn-cli-42',
          messageId: 'msg-cli-7',
          origin: 'cli',
        },
      },
    ]

    const remoteHistory = async (_ref: ChannelTenantRef, req: { pageToken?: string }) => {
      if (req.pageToken === 'page-older-1') {
        return {
          status: 'ok',
          source: 'remote',
          account: ref,
          conversation: { id: 'oc_group_alpha', kind: 'group' },
          startTime: '0',
          endTime: '9999999999',
          order: 'desc',
          hasMore: false,
          messages: [
            {
              messageId: 'om_hist_0',
              type: 'text',
              createTime: String(Date.parse('2026-12-18T07:50:00.000Z')),
              content: JSON.stringify({ text: '更早的一条历史消息' }),
              sender: { id: 'ou_lisi', type: 'user', name: '李四' },
            },
          ],
        }
      }
      return {
        status: 'ok',
        source: 'remote',
        account: ref,
        conversation: { id: 'oc_group_alpha', kind: 'group' },
        startTime: '0',
        endTime: '9999999999',
        order: 'desc',
        hasMore: true,
        pageToken: 'page-older-1',
        messages: [
          {
            messageId: 'om_out_cli_1',
            type: 'text',
            createTime: String(Date.parse('2026-12-18T08:03:00.000Z')),
            content: JSON.stringify({ text: 'CLI 主动播报：构建已通过' }),
            sender: { id: 'cli_chat_bot', type: 'app' },
          },
          {
            messageId: 'om_in_1',
            type: 'text',
            createTime: String(Date.parse('2026-12-18T08:01:00.000Z')),
            content: JSON.stringify({ text: '@_user_1 你好，帮我看下发布状态' }),
            mentions: [{ key: '@_user_1', name: '二介机器人' }],
            sender: { id: 'ou_zhangsan', type: 'user', name: '张三' },
          },
        ],
      }
    }

    const nodeA = await startChatNode(cleanupQueue, {
      displayName: 'MacBook Local',
      ref,
      entries,
      remoteHistory,
    })
    const nodeB = await startChatNode(cleanupQueue, {
      displayName: 'Remote Dev',
      ref: { adapterId: 'feishu', accountId: 'cli_remote_bot', tenantId: 'tenant_remote' },
      entries: entries.map(e => ({
        ...e,
        conversation: {
          ...e.conversation,
          accountId: 'cli_remote_bot',
          tenantId: 'tenant_remote',
        },
      })),
      remoteHistory,
    })
    await pairNodes(nodeA, nodeB)

    for (
      const target of [
        { label: 'local', nodeId: nodeA.nodeId, token: nodeA.connectionToken, harness: nodeA },
        { label: 'remote', nodeId: nodeB.nodeId, token: nodeB.connectionToken, harness: nodeB },
      ]
    ) {
      const convsPage1 = await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname: `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations`,
        query: { limit: '2' },
      })
      expect(convsPage1.status, target.label).toBe(200)
      const c1 = convsPage1.body as unknown as MeshChannelConversationsResponse
      expect(c1.ok).toBe(true)
      expect(c1.items).toHaveLength(2)
      expect(c1.items[0]!.conversationId).toBe('oc_group_alpha')
      expect(c1.items[0]!.title).toBe('联调测试群')
      expect(c1.items[0]!.avatar).toEqual(makeValidAvatar())
      expect(c1.items[0]!.bindingCount).toBe(2)
      expect(c1.items[0]!.receivedCount).toBe(1)
      expect(c1.items[0]!.sentCount).toBe(2)
      expect(c1.items[0]!.lastMessagePreview).toContain('CLI 主动播报')
      expect(c1.nextCursor).toBeTruthy()

      const convsPage2 = await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname: `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations`,
        query: { limit: '2', cursor: c1.nextCursor! },
      })
      expect(convsPage2.status).toBe(200)
      expect((convsPage2.body as unknown as MeshChannelConversationsResponse).items).toHaveLength(1)

      const msgsRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        query: { kind: 'group', limit: '40', source: 'auto' },
      })
      expect(msgsRes.status, target.label).toBe(200)
      const msgs = msgsRes.body as unknown as MeshChannelMessagesResponse
      expect(msgs.ok).toBe(true)
      expect(msgs.source).toBe('merged')
      expect(msgs.items.map(m => m.messageId)).toEqual(['om_in_1', 'om_out_binding_1', 'om_out_cli_1'])
      expect(msgs.items[0]!.text).toBe('@二介机器人 你好，帮我看下发布状态')
      expect(msgs.items[0]!.direction).toBe('inbound')
      expect(msgs.items[0]!.isBot).toBe(false)
      expect(msgs.items[1]!.sourceSession).toMatchObject({
        sessionId: '11111111-2222-3333-4444-555555555555',
        providerId: 'codex',
        nodeId: target.nodeId,
        title: '排查发布问题',
        turnId: 'turn-binding-1',
        bindingToken: 'binding:alpha-codex',
        origin: 'binding',
      })
      expect(msgs.items[2]!.sourceSession).toMatchObject({
        sessionId: 'claude-native-session-99',
        providerId: 'claude-code',
        nodeId: target.nodeId,
        turnId: 'turn-cli-42',
        messageId: 'msg-cli-7',
        origin: 'cli',
      })
      expect(msgs.nextCursor).toBeTruthy()

      const olderRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        query: { kind: 'group', cursor: msgs.nextCursor! },
      })
      expect(olderRes.status).toBe(200)
      const older = olderRes.body as unknown as MeshChannelMessagesResponse
      expect(older.items).toHaveLength(1)
      expect(older.items[0]!.messageId).toBe('om_hist_0')
      expect(older.items[0]!.text).toBe('更早的一条历史消息')
      expect(older.nextCursor).toBeUndefined()

      const bindingsRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/bindings`,
        query: { kind: 'group' },
      })
      expect(bindingsRes.status).toBe(200)
      const bindings = bindingsRes.body as unknown as MeshChannelBindingsResponse
      expect(bindings.ok).toBe(true)
      expect(bindings.items).toHaveLength(2)
      expect(bindings.items[0]).toMatchObject({
        bindingToken: 'binding:alpha-codex',
        sessionId: '11111111-2222-3333-4444-555555555555',
        providerId: 'codex',
        nodeId: target.nodeId,
        title: '排查发布问题',
        state: 'active',
      })
      expect(bindings.items[1]).toMatchObject({
        bindingToken: 'binding:alpha-claude',
        sessionId: 'claude-native-session-99',
        providerId: 'claude-code',
        nodeId: target.nodeId,
        title: 'Claude 代码审查',
      })

      const sendRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        body: { kind: 'group', text: `Hello from ${target.label} bot`, replyToMessageId: 'om_in_1' },
      })
      expect(sendRes.status, target.label).toBe(200)
      const sentBody = sendRes.body as unknown as MeshChannelSendMessageResponse
      expect(sentBody.ok).toBe(true)
      expect(sentBody.messageId).toBe('om_sent_1')
      expect(sentBody.text).toBe(`Hello from ${target.label} bot`)
      expect(sentBody.replyToMessageId).toBe('om_in_1')
      expect(target.harness.sent).toHaveLength(1)
      expect(target.harness.sent[0]!.target.semantics).toBe('reply-chain')
      expect(target.harness.sent[0]!.target.threadId).toBe('om_in_1')
    }
  })

  it('enforces guest 403, host.channels.manage RBAC, input validation, disabled connection 503, and legacy peer 501', async () => {
    const ref: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_rbac_bot', tenantId: 'tenant_rbac' }
    const nodeA = await startChatNode(cleanupQueue, { displayName: 'Local RBAC', ref })
    const disabledNode = await startChatNode(cleanupQueue, {
      displayName: 'Disabled Bot Node',
      ref: { adapterId: 'feishu', accountId: 'cli_disabled_bot', tenantId: 'tenant_dis' },
      enabled: false,
      accountState: 'disabled',
    })
    const legacyPeer = await startChatNode(cleanupQueue, {
      displayName: 'Legacy Peer',
      ref: { adapterId: 'feishu', accountId: 'cli_legacy_bot', tenantId: 'tenant_leg' },
      legacy404: true,
    })
    await pairNodes(nodeA, disabledNode)
    await pairNodes(nodeA, legacyPeer)

    const guestPrincipal: ManagerPrincipal = {
      kind: 'guest',
      shareId: 'share-1',
      role: 'viewer',
      scope: { kind: 'session', providerId: 'codex', remoteSessionId: 's1', allowLiveStream: false },
    }
    const memberViewer: ManagerPrincipal = {
      kind: 'member',
      accountId: 'member-viewer',
      role: 'viewer',
      displayName: 'Viewer',
    }

    expect(
      (await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname: `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations`,
        principal: guestPrincipal,
      })).status,
    ).toBe(403)

    expect(
      (await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations/oc_group_alpha/messages`,
        body: { kind: 'group', text: 'guest attempt' },
        principal: guestPrincipal,
      })).status,
    ).toBe(403)

    expect(
      (await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname: `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations`,
        principal: memberViewer,
        canManageChannels: false,
      })).status,
    ).toBe(200)

    const memberSend = await callMeshChatApi({
      service: nodeA.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations/oc_group_alpha/messages`,
      body: { kind: 'group', text: 'unauthorized send' },
      principal: memberViewer,
      canManageChannels: false,
    })
    expect(memberSend.status).toBe(403)
    expect(memberSend.body.requiredScope).toBe('host.channels.manage')

    expect(
      (await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations/oc_group_alpha/messages`,
        body: { kind: 'group', text: '   ' },
      })).status,
    ).toBe(400)

    expect(
      (await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations/oc_group_alpha/messages`,
        body: { kind: 'group', text: 'a'.repeat(16_001) },
      })).status,
    ).toBe(400)

    expect(
      (await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations/oc_group_alpha/messages`,
        body: { kind: 'invalid', text: 'hello' },
      })).status,
    ).toBe(400)

    const disabledSend = await callMeshChatApi({
      service: nodeA.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${disabledNode.nodeId}/channels/connections/${disabledNode.connectionToken}/conversations/oc_group_alpha/messages`,
      body: { kind: 'group', text: 'hello disabled' },
    })
    expect(disabledSend.status).toBe(503)
    expect(disabledSend.body.code).toBe('CONNECTION_NOT_READY')

    const legacyConvs = await callMeshChatApi({
      service: nodeA.service,
      method: 'GET',
      pathname: `/api/mesh/nodes/${legacyPeer.nodeId}/channels/connections/${legacyPeer.connectionToken}/conversations`,
    })
    expect(legacyConvs.status).toBe(501)
    expect(legacyConvs.body.code).toBe('CHANNEL_UNSUPPORTED')

    const legacySend = await callMeshChatApi({
      service: nodeA.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${legacyPeer.nodeId}/channels/connections/${legacyPeer.connectionToken}/conversations/oc_group_alpha/messages`,
      body: { kind: 'group', text: 'hello legacy' },
    })
    expect(legacySend.status).toBe(501)
    expect(legacySend.body.code).toBe('CHANNEL_UNSUPPORTED')
  })

  it('persists CLI send sourceSession metadata into real ChannelRuntime outbox and surfaces it in readback', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cli-send-source-'))
    cleanupQueue.push(async () => {
      await rm(tmpDir, { recursive: true, force: true })
    })
    const ref: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_source_test', tenantId: 'tenant_src' }
    const runtime = await ChannelRuntime.open({
      storePath: path.join(tmpDir, 'transport.json'),
      permissions: { authorize: async () => 'allow' },
    })
    cleanupQueue.push(async () => {
      await runtime.dispose()
    })

    await runtime.activate({
      descriptor: {
        ref,
        kind: 'feishu',
        implementationStatus: 'implemented',
        configurationRevision: 1,
        secretState: 'ready',
      },
      start: async () => ({
        send: async () => ({ externalMessageId: 'om_real_cli_msg_1' }),
        stop: async () => {},
      }),
    }, { source: 'test', pluginId: 'channel', generation: 'g1' })

    const tools = new ChannelConversationTools(() => ({
      generation: 'g1',
      runtime,
      accounts: () => [{ ref, name: 'Test Bot', state: 'ready' }],
      conversations: async () => ({ conversations: [], complete: true }),
      drain: async r => {
        await runtime.drainOutbound(r, 20)
      },
    }))
    cleanupQueue.push(async () => {
      tools.dispose()
    })

    const sendRes = await tools.call('send', {
      account: ref,
      target: { id: 'oc_cli_group', kind: 'group' },
      text: 'Status update from agent CLI',
      operationId: 'op-cli-source-1',
    }, {
      'openai/threadId': '0195f111-2222-3333-4444-555555555555',
      'openai/turnId': 'turn-987',
      'cordisx/providerId': 'codex',
      'cordisx/messageId': 'msg-555',
    }) as { status: string; deliveryState: string }

    expect(sendRes.status).toBe('ok')
    expect(sendRes.deliveryState).toBe('sent')

    const readback = runtime.accountConversationReadback(ref)
    expect(readback.entries).toHaveLength(1)
    expect(readback.entries[0]).toMatchObject({
      direction: 'outgoing',
      state: 'sent',
      text: 'Status update from agent CLI',
      externalMessageId: 'om_real_cli_msg_1',
      sessionId: '0195f111-2222-3333-4444-555555555555',
      sourceSession: {
        sessionId: '0195f111-2222-3333-4444-555555555555',
        providerId: 'codex',
        turnId: 'turn-987',
        messageId: 'msg-555',
        origin: 'cli',
      },
    })
  })

  it('resolves DM user avatars in listLocalMeshChannelConversations via transport actorId and senderAvatar fallback', async () => {
    const ref: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_dm_bot', tenantId: 'tenant_dm' }
    const validAvatar = makeValidAvatar()
    const cachedAvatar = makeValidAvatar()
    const conversations = Array.from({ length: 10 }, (_, idx) => ({
      id: `oc_dm_${idx}`,
      name: `User ${idx}`,
      kind: 'direct' as const,
    }))
    const entries: ChannelTransportActivity[] = conversations.flatMap((conv, idx) => [
      {
        conversation: { ...ref, conversationId: conv.id, kind: 'direct' as const },
        id: `in_old_${idx}`,
        direction: 'incoming' as const,
        state: 'received' as const,
        occurredAt: `2026-12-20T0${idx}:00:00.000Z`,
        text: 'older',
        actorId: `ou_old_${idx}`,
      },
      {
        conversation: { ...ref, conversationId: conv.id, kind: 'direct' as const },
        id: `in_new_${idx}`,
        direction: 'incoming' as const,
        state: 'received' as const,
        occurredAt: `2026-12-20T0${idx}:05:00.000Z`,
        text: 'newer',
        actorId: `ou_new_${idx}`,
      },
    ])
    const conversationIdentity = vi.fn(async () => ({ name: 'DM Name' }))
    const senderAvatar = vi.fn(async (query: { userId: string }) =>
      query.userId === 'ou_new_9' ? validAvatar : undefined
    )
    const cachedSenderAvatar = vi.fn((query: { userId: string }) =>
      query.userId === 'ou_new_0' ? cachedAvatar : undefined
    )
    const service = {
      conversationAccess: () => ({
        generation: 'g1',
        runtime: {
          accountConversationReadback: () => ({ revision: entries.length, entries }),
          localConversationRefs: () => [],
        },
        accounts: () => [{ ref, state: 'ready' }],
        conversations: async () => ({ conversations, complete: true }),
        displayConversations: async () => ({ conversations, complete: true }),
        conversationDisplay: () => ({}),
        conversationIdentity,
        senderAvatar,
        cachedSenderAvatar,
        drain: async () => {},
      }),
    } as unknown as LocalChannelService

    const res = await listLocalMeshChannelConversations({ service, ref }, { limit: 20 })
    expect(res.ok).toBe(true)
    // Sorted newest-first: index 0 is oc_dm_9, index 9 is oc_dm_0.
    expect(res.items[0]).toMatchObject({ conversationId: 'oc_dm_9', avatar: validAvatar })
    expect(res.items[9]).toMatchObject({ conversationId: 'oc_dm_0', avatar: cachedAvatar })
    expect(conversationIdentity).toHaveBeenCalledTimes(8)
    expect(conversationIdentity.mock.calls[0]?.[0]).toMatchObject({
      conversationId: 'oc_dm_9',
      actor: { ...ref, userId: 'ou_new_9' },
    })
    expect(senderAvatar).toHaveBeenCalledTimes(8)
    expect(cachedSenderAvatar).toHaveBeenCalledWith({ ...ref, userId: 'ou_new_0' })
  })
})
