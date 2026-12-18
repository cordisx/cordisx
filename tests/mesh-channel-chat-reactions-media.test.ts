import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChannelTenantRef, ChannelTransportActivity } from '@cordisx/channel-runtime'
import { LOCAL_OWNER_PRINCIPAL, type ManagerPrincipal } from '../packages/cli/src/cli/manager-auth-principal.js'
import { channelChatOperations, resolveFeishuFileType } from '../packages/cli/src/launcher/channel-chat-operations.js'
import type { FeishuSdkChannel } from '../packages/cli/src/launcher/feishu-adapter.js'
import {
  handleMeshLocalManagerHttpRequest,
  MAX_CHANNEL_ATTACHMENT_BYTES,
  type MeshChannelMessageReactionResponse,
  type MeshChannelMessagesResponse,
  type MeshChannelSendMessageResponse,
  parseMeshChannelReactionBody,
  parseMeshChannelSendMessageBody,
  sanitizeMeshChannelAttachmentName,
} from '../packages/cli/src/mesh/index.js'
import { callMeshChatApi, makeMockResponse, pairNodes, startChatNode } from './helpers/mesh-channel-chat-harness.js'

const cleanupQueue: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const fn = cleanupQueue.pop()!
    await fn().catch(() => undefined)
  }
})

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const HELLO_PDF_BASE64 = Buffer.from('%PDF-1.4\nhello world\n', 'utf8').toString('base64')

interface FakeFeishuRecorder {
  readonly channel: FeishuSdkChannel
  readonly reactionCreates: Array<{ messageId: string; emojiType: string }>
  readonly reactionDeletes: Array<{ messageId: string; reactionId: string }>
  readonly reactionListCalls: string[]
  readonly imageUploads: Array<{ imageType: string; size: number }>
  readonly fileUploads: Array<{ fileType: string; fileName: string; size: number }>
  readonly messageCreates: Array<{ receiveId: string; receiveIdType: string; msgType: string; content: string }>
  readonly messageReplies: Array<{ messageId: string; msgType: string; content: string; replyInThread?: boolean }>
  setRemoteReactions(
    messageId: string,
    items: Array<{
      reaction_id: string
      reaction_type: { emoji_type: string }
      operator: { operator_id: string; operator_type: 'app' | 'user' }
    }>,
  ): void
}

function createFakeFeishuChannel(options?: {
  readonly botOpenId?: string
  readonly failReactionList?: boolean
  readonly failReactionCreate?: boolean
}): FakeFeishuRecorder {
  const reactionCreates: FakeFeishuRecorder['reactionCreates'] = []
  const reactionDeletes: FakeFeishuRecorder['reactionDeletes'] = []
  const reactionListCalls: string[] = []
  const imageUploads: FakeFeishuRecorder['imageUploads'] = []
  const fileUploads: FakeFeishuRecorder['fileUploads'] = []
  const messageCreates: FakeFeishuRecorder['messageCreates'] = []
  const messageReplies: FakeFeishuRecorder['messageReplies'] = []
  const remoteReactions = new Map<
    string,
    Array<{
      reaction_id: string
      reaction_type: { emoji_type: string }
      operator: { operator_id: string; operator_type: 'app' | 'user' }
    }>
  >()
  let seq = 0

  const rawClient = {
    im: {
      v1: {
        messageReaction: {
          create: async (
            payload: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } },
          ) => {
            reactionCreates.push({
              messageId: payload.path.message_id,
              emojiType: payload.data.reaction_type.emoji_type,
            })
            if (options?.failReactionCreate) {
              return { code: 230001, msg: 'reaction rejected' }
            }
            seq += 1
            return { code: 0, data: { reaction_id: `rxn_${seq}` } }
          },
          delete: async (payload: { path: { message_id: string; reaction_id: string } }) => {
            reactionDeletes.push({
              messageId: payload.path.message_id,
              reactionId: payload.path.reaction_id,
            })
            return { code: 0, data: { reaction_id: payload.path.reaction_id } }
          },
          list: async (payload: { path: { message_id: string } }) => {
            reactionListCalls.push(payload.path.message_id)
            if (options?.failReactionList) {
              return { code: 99991672, msg: 'missing scope im:message.reactions:read' }
            }
            return {
              code: 0,
              data: {
                items: remoteReactions.get(payload.path.message_id) ?? [],
                has_more: false,
              },
            }
          },
        },
        image: {
          create: async (payload: { data: { image_type: string; image: Buffer } }) => {
            imageUploads.push({ imageType: payload.data.image_type, size: payload.data.image.byteLength })
            seq += 1
            return { image_key: `img_v3_${seq}` }
          },
        },
        file: {
          create: async (payload: { data: { file_type: string; file_name: string; file: Buffer } }) => {
            fileUploads.push({
              fileType: payload.data.file_type,
              fileName: payload.data.file_name,
              size: payload.data.file.byteLength,
            })
            seq += 1
            return { file_key: `file_v3_${seq}` }
          },
        },
        message: {
          create: async (payload: {
            params: { receive_id_type: string }
            data: { receive_id: string; msg_type: string; content: string }
          }) => {
            messageCreates.push({
              receiveId: payload.data.receive_id,
              receiveIdType: payload.params.receive_id_type,
              msgType: payload.data.msg_type,
              content: payload.data.content,
            })
            seq += 1
            return { code: 0, data: { message_id: `om_media_${seq}` } }
          },
          reply: async (payload: {
            path: { message_id: string }
            data: { msg_type: string; content: string; reply_in_thread?: boolean }
          }) => {
            messageReplies.push({
              messageId: payload.path.message_id,
              msgType: payload.data.msg_type,
              content: payload.data.content,
              replyInThread: payload.data.reply_in_thread,
            })
            seq += 1
            return { code: 0, data: { message_id: `om_reply_media_${seq}` } }
          },
        },
      },
    },
  }

  const channel = {
    connect: async () => {},
    disconnect: async () => {},
    on: () => () => {},
    send: async () => ({ messageId: 'om_fallback' }),
    rawClient,
    ...(options?.botOpenId ? { botIdentity: { openId: options.botOpenId } } : {}),
  } as unknown as FeishuSdkChannel

  return {
    channel,
    reactionCreates,
    reactionDeletes,
    reactionListCalls,
    imageUploads,
    fileUploads,
    messageCreates,
    messageReplies,
    setRemoteReactions(messageId, items) {
      remoteReactions.set(messageId, items)
    },
  }
}

describe('Channel Chat capabilities, reactions, and media attachment upload', () => {
  it('validates reaction bodies, attachment payloads, filename sanitization, and Feishu file types', () => {
    expect(resolveFeishuFileType('report.pdf', 'application/pdf')).toBe('pdf')
    expect(resolveFeishuFileType('notes.docx', 'application/octet-stream')).toBe('doc')
    expect(resolveFeishuFileType('sheet.xlsx', 'application/octet-stream')).toBe('xls')
    expect(resolveFeishuFileType('slides.pptx', 'application/octet-stream')).toBe('ppt')
    expect(resolveFeishuFileType('demo.mp4', 'video/mp4')).toBe('mp4')
    expect(resolveFeishuFileType('voice.opus', 'audio/opus')).toBe('opus')
    expect(resolveFeishuFileType('archive.tar.gz', 'application/gzip')).toBe('stream')

    expect(sanitizeMeshChannelAttachmentName('../../etc/passwd')).toBe('passwd')
    expect(sanitizeMeshChannelAttachmentName('C:\\Users\\demo\\photo.png')).toBe('photo.png')
    expect(sanitizeMeshChannelAttachmentName('..')).toBeUndefined()
    expect(sanitizeMeshChannelAttachmentName('\u0000')).toBeUndefined()

    expect(parseMeshChannelReactionBody({ action: 'add', emojiType: 'THUMBSUP' })).toEqual({
      ok: true,
      data: { action: 'add', emojiType: 'THUMBSUP' },
    })
    expect(parseMeshChannelReactionBody({ action: 'remove', reactionId: 'rxn_1' })).toEqual({
      ok: true,
      data: { action: 'remove', reactionId: 'rxn_1' },
    })
    expect(parseMeshChannelReactionBody({ action: 'add', emojiType: 'bad emoji!' }).ok).toBe(false)
    expect(parseMeshChannelReactionBody({ action: 'remove', reactionId: '' }).ok).toBe(false)
    expect(parseMeshChannelReactionBody({ action: 'toggle', emojiType: 'OK' }).ok).toBe(false)

    // Attachments without text allowed
    const attOnly = parseMeshChannelSendMessageBody({
      kind: 'group',
      attachments: [{ name: '../dir/pic.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 }],
    })
    expect(attOnly.ok).toBe(true)
    if (attOnly.ok) {
      expect(attOnly.data.text).toBe('')
      expect(attOnly.data.attachments).toHaveLength(1)
      expect(attOnly.data.attachments![0]!.name).toBe('pic.png')
      expect(attOnly.data.attachments![0]!.kind).toBe('image')
    }

    // Empty text + no attachments rejected 400
    const emptyRes = parseMeshChannelSendMessageBody({ kind: 'group', text: '   ' })
    expect(emptyRes.ok).toBe(false)
    if (!emptyRes.ok) expect(emptyRes.status).toBe(400)

    // > 5 attachments rejected 400
    const tooMany = parseMeshChannelSendMessageBody({
      kind: 'group',
      attachments: Array.from({ length: 6 }, (_, i) => ({
        name: `f${i}.png`,
        mimeType: 'image/png',
        dataBase64: TINY_PNG_BASE64,
      })),
    })
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) {
      expect(tooMany.status).toBe(400)
      expect(tooMany.code).toBe('TOO_MANY_ATTACHMENTS')
    }

    // > 15MB single attachment rejected 413
    const oversizedBase64 = 'A'.repeat(Math.ceil(((MAX_CHANNEL_ATTACHMENT_BYTES + 3) * 4) / 3 / 4) * 4)
    const tooBig = parseMeshChannelSendMessageBody({
      kind: 'group',
      attachments: [{ name: 'huge.bin', mimeType: 'application/octet-stream', dataBase64: oversizedBase64 }],
    })
    expect(tooBig.ok).toBe(false)
    if (!tooBig.ok) {
      expect(tooBig.status).toBe(413)
      expect(tooBig.code).toBe('ATTACHMENT_TOO_LARGE')
    }
  })

  it('reports capabilities accurately via channelChatOperations for feishu vs simulator', () => {
    const feishuRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_a', tenantId: 't_a' }
    const simRef: ChannelTenantRef = { adapterId: 'simulator', accountId: 'sim_1', tenantId: 'local' }
    const fake = createFakeFeishuChannel()

    const ops = channelChatOperations(ref => (ref.adapterId === 'feishu' ? fake.channel : undefined), () => true)
    expect(ops.chatCapabilities(feishuRef)).toEqual({ reactions: true, mediaUpload: true, reply: true })
    expect(ops.chatCapabilities(simRef)).toEqual({ reactions: false, mediaUpload: false, reply: true })

    const inactiveOps = channelChatOperations(() => fake.channel, () => false)
    expect(inactiveOps.chatCapabilities(feishuRef)).toEqual({ reactions: false, mediaUpload: false, reply: true })
  })

  it('serves capabilities and reaction readback + add/remove locally AND across Mesh peer proxy', async () => {
    const localRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_local_rxn', tenantId: 't_local' }
    const remoteRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_remote_rxn', tenantId: 't_remote' }
    const localFeishu = createFakeFeishuChannel({ botOpenId: 'ou_bot_local' })
    const remoteFeishu = createFakeFeishuChannel({ botOpenId: 'ou_bot_remote', failReactionList: true })

    localFeishu.setRemoteReactions('om_msg_1', [
      {
        reaction_id: 'rxn_user_1',
        reaction_type: { emoji_type: 'HEART' },
        operator: { operator_id: 'ou_alice', operator_type: 'user' },
      },
      {
        reaction_id: 'rxn_bot_existing',
        reaction_type: { emoji_type: 'HEART' },
        operator: { operator_id: 'ou_bot_local', operator_type: 'app' },
      },
    ])

    const makeEntry = (ref: ChannelTenantRef): ChannelTransportActivity => ({
      conversation: { ...ref, conversationId: 'oc_group_alpha', kind: 'group' },
      id: 'inbox:rxn-1',
      direction: 'incoming',
      state: 'received',
      occurredAt: '2026-12-18T10:00:00.000Z',
      text: '请给这条消息点个赞',
      actorId: 'ou_alice',
      eventId: 'om_msg_1',
      externalMessageId: 'om_msg_1',
    })

    const nodeA = await startChatNode(cleanupQueue, {
      displayName: 'Node A Local',
      ref: localRef,
      entries: [makeEntry(localRef)],
      feishuChannel: localFeishu.channel,
    })
    const nodeB = await startChatNode(cleanupQueue, {
      displayName: 'Node B Remote',
      ref: remoteRef,
      entries: [makeEntry(remoteRef)],
      feishuChannel: remoteFeishu.channel,
    })
    await pairNodes(nodeA, nodeB)

    // 1. Local GET .../messages returns capabilities + remote reaction-list readback
    const localMsgsRes = await callMeshChatApi({
      service: nodeA.service,
      method: 'GET',
      pathname:
        `/api/mesh/nodes/${nodeA.nodeId}/channels/connections/${nodeA.connectionToken}/conversations/oc_group_alpha/messages`,
      query: { kind: 'group' },
    })
    expect(localMsgsRes.status).toBe(200)
    const localMsgs = localMsgsRes.body as unknown as MeshChannelMessagesResponse
    expect(localMsgs.capabilities).toEqual({ reactions: true, mediaUpload: true, reply: true })
    expect(localMsgs.items[0]!.reactions).toEqual([
      { emojiType: 'HEART', count: 2, reactionId: 'rxn_bot_existing', bySelf: true },
    ])

    // 2. Local & Remote POST .../reactions add + readback + remove
    for (
      const target of [
        { label: 'local', nodeId: nodeA.nodeId, token: nodeA.connectionToken, recorder: localFeishu },
        { label: 'remote', nodeId: nodeB.nodeId, token: nodeB.connectionToken, recorder: remoteFeishu },
      ]
    ) {
      const addRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages/om_msg_1/reactions`,
        body: { action: 'add', emojiType: 'THUMBSUP' },
      })
      expect(addRes.status, target.label).toBe(200)
      const added = addRes.body as unknown as MeshChannelMessageReactionResponse
      expect(added).toMatchObject({ ok: true, action: 'add', emojiType: 'THUMBSUP' })
      expect(added.reactionId).toBeTruthy()
      expect(target.recorder.reactionCreates).toEqual([{ messageId: 'om_msg_1', emojiType: 'THUMBSUP' }])

      // Immediately visible in GET .../messages even when remote reaction-list fails (nodeB)
      const afterAddRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        query: { kind: 'group' },
      })
      expect(afterAddRes.status, target.label).toBe(200)
      const afterAdd = afterAddRes.body as unknown as MeshChannelMessagesResponse
      expect(afterAdd.capabilities).toEqual({ reactions: true, mediaUpload: true, reply: true })
      const thumbs = afterAdd.items[0]!.reactions?.find(r => r.emojiType === 'THUMBSUP')
      expect(thumbs).toEqual({
        emojiType: 'THUMBSUP',
        count: 1,
        reactionId: added.reactionId,
        bySelf: true,
      })

      const removeRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages/om_msg_1/reactions`,
        body: { action: 'remove', reactionId: added.reactionId },
      })
      expect(removeRes.status, target.label).toBe(200)
      expect(removeRes.body).toEqual({ ok: true, action: 'remove', reactionId: added.reactionId })
      expect(target.recorder.reactionDeletes).toEqual([{ messageId: 'om_msg_1', reactionId: added.reactionId }])

      const afterRemoveRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'GET',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        query: { kind: 'group' },
      })
      const afterRemove = afterRemoveRes.body as unknown as MeshChannelMessagesResponse
      expect(afterRemove.items[0]!.reactions?.find(r => r.emojiType === 'THUMBSUP')).toBeUndefined()
    }
  })

  it('uploads image and file attachments with and without text locally AND across Mesh peer proxy', async () => {
    const localRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_local_media', tenantId: 't_m1' }
    const remoteRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_remote_media', tenantId: 't_m2' }
    const localFeishu = createFakeFeishuChannel()
    const remoteFeishu = createFakeFeishuChannel()

    const nodeA = await startChatNode(cleanupQueue, {
      displayName: 'Media Local',
      ref: localRef,
      feishuChannel: localFeishu.channel,
    })
    const nodeB = await startChatNode(cleanupQueue, {
      displayName: 'Media Remote',
      ref: remoteRef,
      feishuChannel: remoteFeishu.channel,
    })
    await pairNodes(nodeA, nodeB)

    for (
      const target of [
        { label: 'local', nodeId: nodeA.nodeId, token: nodeA.connectionToken, recorder: localFeishu, harness: nodeA },
        { label: 'remote', nodeId: nodeB.nodeId, token: nodeB.connectionToken, recorder: remoteFeishu, harness: nodeB },
      ]
    ) {
      // 1. Image + File WITH text AND replyToMessageId
      const mixedRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        body: {
          kind: 'group',
          text: '请查收附件',
          replyToMessageId: 'om_origin_9',
          attachments: [
            { name: '../nested/screenshot.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
            { name: 'report.pdf', mimeType: 'application/pdf', dataBase64: HELLO_PDF_BASE64 },
          ],
        },
      })
      expect(mixedRes.status, target.label).toBe(200)
      const mixedBody = mixedRes.body as unknown as MeshChannelSendMessageResponse
      expect(mixedBody.ok).toBe(true)
      expect(mixedBody.text).toBe('请查收附件')
      expect(mixedBody.replyToMessageId).toBe('om_origin_9')
      expect(mixedBody.sentAttachments).toEqual([
        { name: 'screenshot.png', kind: 'image', messageId: 'om_reply_media_2' },
        { name: 'report.pdf', kind: 'file', messageId: 'om_reply_media_4' },
      ])
      expect(target.recorder.imageUploads).toHaveLength(1)
      expect(target.recorder.fileUploads).toEqual([
        { fileType: 'pdf', fileName: 'report.pdf', size: Buffer.from(HELLO_PDF_BASE64, 'base64').byteLength },
      ])
      expect(target.recorder.messageReplies).toHaveLength(2)
      expect(target.recorder.messageReplies[0]!.messageId).toBe('om_origin_9')
      expect(target.recorder.messageReplies[0]!.msgType).toBe('image')
      expect(target.recorder.messageReplies[1]!.msgType).toBe('file')
      expect(target.harness.sent).toHaveLength(1)

      // 2. Attachments-only (no text)
      const attOnlyRes = await callMeshChatApi({
        service: nodeA.service,
        method: 'POST',
        pathname:
          `/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        body: {
          kind: 'group',
          attachments: [
            { name: 'only.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64, kind: 'image' },
          ],
        },
      })
      expect(attOnlyRes.status, target.label).toBe(200)
      const attOnlyBody = attOnlyRes.body as unknown as MeshChannelSendMessageResponse
      expect(attOnlyBody.ok).toBe(true)
      expect(attOnlyBody.messageId).toBeTruthy()
      expect(attOnlyBody.sentAttachments).toHaveLength(1)
      expect(attOnlyBody.sentAttachments![0]!.name).toBe('only.png')
      expect(attOnlyBody.sentAttachments![0]!.kind).toBe('image')
      expect(target.recorder.messageCreates).toHaveLength(1)
      expect(target.recorder.messageCreates[0]!.msgType).toBe('image')
      // Did not send an empty text message
      expect(target.harness.sent).toHaveLength(1)
    }
  })

  it('enforces RBAC 403, validation 400/413, simulator 501, and >2MB HTTP attachment payloads', async () => {
    const feishuRef: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_rbac_rxn', tenantId: 't_rbac' }
    const simRef: ChannelTenantRef = { adapterId: 'simulator', accountId: 'sim_local', tenantId: 'local' }
    const feishu = createFakeFeishuChannel()

    const nodeFeishu = await startChatNode(cleanupQueue, {
      displayName: 'Feishu RBAC',
      ref: feishuRef,
      feishuChannel: feishu.channel,
    })
    const nodeSim = await startChatNode(cleanupQueue, {
      displayName: 'Simulator Peer',
      ref: simRef,
    })
    await pairNodes(nodeFeishu, nodeSim)

    const guest: ManagerPrincipal = {
      kind: 'guest',
      shareId: 'share-x',
      role: 'viewer',
      scope: { kind: 'session', providerId: 'codex', remoteSessionId: 's1', allowLiveStream: false },
    }
    const viewer: ManagerPrincipal = {
      kind: 'member',
      accountId: 'member-1',
      role: 'viewer',
    }

    // Guest 403 on reactions
    const guestRxn = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${nodeFeishu.nodeId}/channels/connections/${nodeFeishu.connectionToken}/conversations/oc_group_alpha/messages/om_1/reactions`,
      body: { action: 'add', emojiType: 'OK' },
      principal: guest,
    })
    expect(guestRxn.status).toBe(403)

    // Viewer without host.channels.manage -> 403
    const viewerRxn = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${nodeFeishu.nodeId}/channels/connections/${nodeFeishu.connectionToken}/conversations/oc_group_alpha/messages/om_1/reactions`,
      body: { action: 'add', emojiType: 'OK' },
      principal: viewer,
      canManageChannels: false,
    })
    expect(viewerRxn.status).toBe(403)
    expect(viewerRxn.body.requiredScope).toBe('host.channels.manage')

    // Validation 400 on reactions
    const badRxn = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${nodeFeishu.nodeId}/channels/connections/${nodeFeishu.connectionToken}/conversations/oc_group_alpha/messages/om_1/reactions`,
      body: { action: 'add', emojiType: 'bad emoji' },
    })
    expect(badRxn.status).toBe(400)

    // Method not allowed 405
    const getRxn = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'GET',
      pathname:
        `/api/mesh/nodes/${nodeFeishu.nodeId}/channels/connections/${nodeFeishu.connectionToken}/conversations/oc_group_alpha/messages/om_1/reactions`,
    })
    expect(getRxn.status).toBe(405)

    // Oversized attachment -> 413
    const oversizedBase64 = 'A'.repeat(Math.ceil(((MAX_CHANNEL_ATTACHMENT_BYTES + 3) * 4) / 3 / 4) * 4)
    const bigAtt = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${nodeFeishu.nodeId}/channels/connections/${nodeFeishu.connectionToken}/conversations/oc_group_alpha/messages`,
      body: {
        kind: 'group',
        attachments: [{ name: 'big.bin', mimeType: 'application/octet-stream', dataBase64: oversizedBase64 }],
      },
    })
    expect(bigAtt.status).toBe(413)
    expect(bigAtt.body.code).toBe('ATTACHMENT_TOO_LARGE')

    // Simulator returns capabilities { reactions: false, mediaUpload: false, reply: true }
    const simMsgs = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'GET',
      pathname:
        `/api/mesh/nodes/${nodeSim.nodeId}/channels/connections/${nodeSim.connectionToken}/conversations/oc_group_alpha/messages`,
      query: { kind: 'group' },
    })
    expect(simMsgs.status).toBe(200)
    expect((simMsgs.body as unknown as MeshChannelMessagesResponse).capabilities).toEqual({
      reactions: false,
      mediaUpload: false,
      reply: true,
    })

    // Simulator returns 501 on reactions & attachment upload (via remote Mesh proxy!)
    const simRxn = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${nodeSim.nodeId}/channels/connections/${nodeSim.connectionToken}/conversations/oc_group_alpha/messages/om_1/reactions`,
      body: { action: 'add', emojiType: 'THUMBSUP' },
    })
    expect(simRxn.status).toBe(501)
    expect(simRxn.body.code).toBe('CHANNEL_UNSUPPORTED')

    const simMedia = await callMeshChatApi({
      service: nodeFeishu.service,
      method: 'POST',
      pathname:
        `/api/mesh/nodes/${nodeSim.nodeId}/channels/connections/${nodeSim.connectionToken}/conversations/oc_group_alpha/messages`,
      body: {
        kind: 'group',
        text: 'should not send when attachment unsupported',
        attachments: [{ name: 'a.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 }],
      },
    })
    expect(simMedia.status).toBe(501)
    expect(simMedia.body.code).toBe('CHANNEL_UNSUPPORTED')
    expect(nodeSim.sent).toHaveLength(0)

    // 3MB attachment crosses both Local Manager HTTP body parser AND Peer Mesh HTTP body parser (>1MB & >2MB!)
    const remoteFeishuLarge = createFakeFeishuChannel()
    const nodeRemoteLarge = await startChatNode(cleanupQueue, {
      displayName: 'Feishu Remote Large',
      ref: { adapterId: 'feishu', accountId: 'cli_remote_large', tenantId: 't_large' },
      feishuChannel: remoteFeishuLarge.channel,
    })
    await pairNodes(nodeFeishu, nodeRemoteLarge)

    const threeMbBase64 = Buffer.alloc(3 * 1024 * 1024, 0x42).toString('base64')
    const payloadStr = JSON.stringify({
      kind: 'group',
      attachments: [{ name: 'three-mb.bin', mimeType: 'application/octet-stream', dataBase64: threeMbBase64 }],
    })
    for (
      const target of [
        { label: 'local-http', nodeId: nodeFeishu.nodeId, token: nodeFeishu.connectionToken, recorder: feishu },
        {
          label: 'remote-peer-http',
          nodeId: nodeRemoteLarge.nodeId,
          token: nodeRemoteLarge.connectionToken,
          recorder: remoteFeishuLarge,
        },
      ]
    ) {
      const fakeReq = Object.assign(Readable.from([Buffer.from(payloadStr, 'utf8')]), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }) as unknown as IncomingMessage
      const mockRes = makeMockResponse()
      const handled = await handleMeshLocalManagerHttpRequest({
        request: fakeReq,
        response: mockRes.response,
        url: new URL(
          `http://127.0.0.1/api/mesh/nodes/${target.nodeId}/channels/connections/${target.token}/conversations/oc_group_alpha/messages`,
        ),
        principal: LOCAL_OWNER_PRINCIPAL,
        service: nodeFeishu.service,
      })
      expect(handled, target.label).toBe(true)
      expect(mockRes.status(), target.label).toBe(200)
      const threeMbBody = mockRes.body() as unknown as MeshChannelSendMessageResponse
      expect(threeMbBody.ok, target.label).toBe(true)
      expect(threeMbBody.sentAttachments, target.label).toHaveLength(1)
      expect(target.recorder.fileUploads.at(-1)?.size, target.label).toBe(3 * 1024 * 1024)
    }
  })
})
