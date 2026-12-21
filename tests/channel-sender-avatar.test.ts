import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef, ChannelTenantRef } from '@cordisx/channel-runtime'
import type { RasterImageSnapshotV1 } from '@cordisx/protocol/raster-image/v1'
import { ChannelConversationDisplayStore } from '../packages/cli/src/launcher/channel-conversation-display-store.js'
import { ChannelLiveDirectory } from '../packages/cli/src/launcher/channel-live-directory.js'
import {
  ChannelSenderDirectory,
  extractFeishuUserAvatarUrl,
} from '../packages/cli/src/launcher/channel-sender-directory.js'
import { channelSenderAvatarLocal } from '../packages/cli/src/launcher/channel-sender-avatar-local.js'
import type { FeishuSdkChannel } from '../packages/cli/src/launcher/feishu-adapter.js'
import { formatMessageEnvelope, parseMessageEnvelope } from '../packages/cli/src/launcher/message-envelope.js'
import {
  CHANNEL_SENDER_AVATAR_ENDPOINT,
  handleManagerWebChannelAvatarHttp,
} from '../packages/cli/src/cli/manager-web-channel-avatars.js'
import { installIndependentAttachmentBindings } from '../packages/cli/src/independent-manager/host-bindings-attachments.js'

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SAMPLE_AVATAR: RasterImageSnapshotV1 = {
  $schema:
    'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/raster-image-snapshot.v1.schema.json',
  contract: 'cordisx.raster-image-snapshot/v1',
  schemaVersion: 1,
  mediaType: 'image/png',
  encoding: 'base64',
  data: SAMPLE_PNG_BASE64,
  width: 1,
  height: 1,
}

const TENANT: ChannelTenantRef = { adapterId: 'feishu', accountId: 'cli_dev', tenantId: 'tenant_1' }
const EVENT: ChannelEventRef = {
  ...TENANT,
  conversationId: 'oc_dm_1',
  kind: 'direct',
  threadId: 'oc_dm_1',
  semantics: 'conversation',
  eventId: 'evt_1',
  messageId: 'om_1',
  actor: { ...TENANT, userId: 'ou_3373c0522d4f36ea364ed898cdd5c2c0' },
}

function fakeChannel(overrides: {
  messageGet?: () => Promise<unknown>
  userGet?: () => Promise<unknown>
}): FeishuSdkChannel {
  return {
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    on: vi.fn(() => () => {}),
    send: vi.fn(async () => ({ messageId: 'om_out' })),
    rawClient: {
      im: { v1: { message: { get: overrides.messageGet ?? vi.fn(async () => ({ code: 1 })) } } },
      contact: { v3: { user: { get: overrides.userGet ?? vi.fn(async () => ({ code: 1 })) } } },
    } as unknown as FeishuSdkChannel['rawClient'],
  }
}

describe('channel sender avatar resolution and security', () => {
  it('extracts avatar_240 with fallback to avatar_72 and avatar_origin', () => {
    expect(
      extractFeishuUserAvatarUrl({
        avatar: {
          avatar_240: 'https://s1-imfile.feishucdn.com/240.png',
          avatar_72: 'https://s1-imfile.feishucdn.com/72.png',
        },
      }),
    )
      .toBe('https://s1-imfile.feishucdn.com/240.png')
    expect(extractFeishuUserAvatarUrl({ avatar: { avatar_72: 'https://s1-imfile.feishucdn.com/72.png' } }))
      .toBe('https://s1-imfile.feishucdn.com/72.png')
    expect(extractFeishuUserAvatarUrl({ avatar: { avatar_origin: 'https://s1-imfile.feishucdn.com/orig.png' } }))
      .toBe('https://s1-imfile.feishucdn.com/orig.png')
    expect(extractFeishuUserAvatarUrl({ avatar: { avatar_240: 'x'.repeat(4097) } })).toBeUndefined()
  })

  it('fetches, normalizes, and caches sender avatars in senderDisplay', async () => {
    const store = new ChannelConversationDisplayStore()
    const loadAvatar = vi.fn(async () => SAMPLE_AVATAR)
    const userGet = vi.fn(async () => ({
      code: 0,
      data: {
        user: {
          name: '奉自利',
          avatar: { avatar_240: 'https://s1-imfile.feishucdn.com/static-resource/v1/test.png' },
        },
      },
    }))
    const directory = new ChannelSenderDirectory(store, loadAvatar)
    const channel = fakeChannel({ userGet })

    const first = await directory.avatar(EVENT, channel)
    expect(first?.data).toBe(SAMPLE_PNG_BASE64)
    expect(userGet).toHaveBeenCalledTimes(1)
    expect(loadAvatar).toHaveBeenCalledTimes(1)
    expect(directory.cachedName(EVENT)).toBe('奉自利')

    // Second call hits cache without calling Feishu OpenAPI again.
    const second = await directory.avatar(EVENT, channel)
    expect(second?.data).toBe(SAMPLE_PNG_BASE64)
    expect(userGet).toHaveBeenCalledTimes(1)
    expect(loadAvatar).toHaveBeenCalledTimes(1)
    directory.clear()
  })

  it('piggybacks sender avatar when name() falls back to contact.v3.user.get without extra RPCs', async () => {
    const store = new ChannelConversationDisplayStore()
    const loadAvatar = vi.fn(async () => SAMPLE_AVATAR)
    const messageGet = vi.fn(async () => ({ code: 1 }))
    const userGet = vi.fn(async () => ({
      code: 0,
      data: { user: { name: '奉自利', avatar: { avatar_72: 'https://s1-imfile.feishucdn.com/72.png' } } },
    }))
    const directory = new ChannelSenderDirectory(store, loadAvatar)
    const channel = fakeChannel({ messageGet, userGet })

    const name = await directory.name(EVENT, channel)
    expect(name).toBe('奉自利')
    await vi.waitFor(() => {
      expect(directory.cachedAvatar(EVENT)?.data).toBe(SAMPLE_PNG_BASE64)
    })
    expect(userGet).toHaveBeenCalledTimes(1)
    directory.clear()
  })

  it('negative-caches missing or denied contact lookups to avoid spamming Feishu OpenAPI', async () => {
    const store = new ChannelConversationDisplayStore()
    const userGet = vi.fn(async () => ({ code: 99991672, msg: 'no permission' }))
    const directory = new ChannelSenderDirectory(store, vi.fn(async () => SAMPLE_AVATAR))
    const channel = fakeChannel({ userGet })

    expect(await directory.avatar(EVENT, channel)).toBeUndefined()
    expect(await directory.avatar(EVENT, channel)).toBeUndefined()
    expect(userGet).toHaveBeenCalledTimes(1)
    directory.clear()
  })

  it('ChannelLiveDirectory.senderAvatar enforces account scoping and fails closed on ambiguity', async () => {
    const senderStore = new ChannelConversationDisplayStore()
    senderStore.put({ ...TENANT, conversationId: EVENT.actor!.userId, kind: 'direct' }, {
      name: '奉自利',
      avatar: SAMPLE_AVATAR,
    })
    const live = new ChannelLiveDirectory(new ChannelConversationDisplayStore(), senderStore)
    live.connected(TENANT, fakeChannel({}))

    const exact = await live.senderAvatar({ ...TENANT, userId: EVENT.actor!.userId })
    expect(exact?.data).toBe(SAMPLE_PNG_BASE64)

    // Single connected feishu account resolves when accountId is omitted.
    const single = await live.senderAvatar({ adapterId: 'feishu', userId: EVENT.actor!.userId })
    expect(single?.data).toBe(SAMPLE_PNG_BASE64)

    // Adding a second feishu account makes omitted accountId ambiguous -> fail closed.
    live.connected({ adapterId: 'feishu', accountId: 'cli_other', tenantId: 'tenant_2' }, fakeChannel({}))
    expect(await live.senderAvatar({ adapterId: 'feishu', userId: EVENT.actor!.userId })).toBeUndefined()
    // Explicit accountId still resolves cleanly.
    const explicit = await live.senderAvatar({ adapterId: 'feishu', accountId: 'cli_dev', userId: EVENT.actor!.userId })
    expect(explicit?.data).toBe(SAMPLE_PNG_BASE64)
    expect(live.cachedSenderAvatar({ ...TENANT, userId: EVENT.actor!.userId })?.data).toBe(SAMPLE_PNG_BASE64)
    expect(live.cachedSenderAvatar({ adapterId: 'feishu', userId: EVENT.actor!.userId })).toBeUndefined()

    // conversationDisplay and conversationIdentity fall back to senderDisplay cached avatar for direct chats.
    live.observe({ source: { event: EVENT }, content: [{ type: 'text', text: 'hi' }] } as never)
    expect(live.conversationDisplay(EVENT).avatar?.data).toBe(SAMPLE_PNG_BASE64)
    const identity = await live.conversationIdentity({ ...EVENT, actor: undefined })
    expect(identity.avatar?.data).toBe(SAMPLE_PNG_BASE64)
    live.clear()
  })

  it('channelSenderAvatarLocal rejects agent metadata and returns only normalized data URLs', async () => {
    const access = {
      senderAvatar: vi.fn(async () => SAMPLE_AVATAR),
    } as unknown as Parameters<typeof channelSenderAvatarLocal>[0]

    expect(
      await channelSenderAvatarLocal(access, { adapterId: 'feishu', userId: 'ou_1' }, {
        'cordisx/channelContext': 'abc',
      }),
    )
      .toEqual({ status: 'rejected', code: 'LOCAL_USER_REQUIRED' })
    expect(await channelSenderAvatarLocal(access, { adapterId: 'feishu', userId: 'ou_1', extra: 1 }, undefined))
      .toEqual({ status: 'rejected', code: 'CHANNEL_AVATAR_INVALID_REQUEST' })
    expect(await channelSenderAvatarLocal(access, { adapterId: 'feishu', userId: 'ou_1' }, undefined))
      .toEqual({ status: 'ok', dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}` })
  })

  it('handleManagerWebChannelAvatarHttp authenticates and strips non-PNG/external URLs', async () => {
    const makeRequest = (bodyText: string, method = 'POST') => {
      const req = new EventEmitter() as unknown as import('node:http').IncomingMessage
      req.method = method
      ;(req as unknown as { [Symbol.asyncIterator]: () => AsyncGenerator<Buffer> })[Symbol.asyncIterator] =
        async function*() {
          yield Buffer.from(bodyText, 'utf8')
        }
      return req
    }
    const makeResponse = () => {
      let status = 0
      let payload = ''
      const res = {
        writeHead: (code: number) => {
          status = code
        },
        end: (data?: string) => {
          payload = data ?? ''
        },
      } as unknown as import('node:http').ServerResponse
      return { res, read: () => ({ status, body: JSON.parse(payload) }) }
    }
    const owner = { isCurrent: vi.fn(async () => true) } as unknown as Parameters<
      typeof handleManagerWebChannelAvatarHttp
    >[0]['owner']

    const okRes = makeResponse()
    const handled = await handleManagerWebChannelAvatarHttp({
      request: makeRequest(JSON.stringify({ adapterId: 'feishu', userId: 'ou_1' })),
      response: okRes.res,
      url: new URL(`http://127.0.0.1:19645${CHANNEL_SENDER_AVATAR_ENDPOINT}`),
      owner,
      session: { rendererOpen: Promise.resolve({} as never) },
      activeSession: () => true,
      revoked: vi.fn(),
      scopedRequest: vi.fn(async () => ({ status: 'ok', dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}` })),
    })
    expect(handled).toBe(true)
    expect(okRes.read()).toEqual({
      status: 200,
      body: { ok: true, dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}` },
    })

    // External URL returned unexpectedly is stripped to null (respecting img-src 'self' data: CSP).
    const externalRes = makeResponse()
    await handleManagerWebChannelAvatarHttp({
      request: makeRequest(JSON.stringify({ adapterId: 'feishu', userId: 'ou_1' })),
      response: externalRes.res,
      url: new URL(`http://127.0.0.1:19645${CHANNEL_SENDER_AVATAR_ENDPOINT}`),
      owner,
      session: { rendererOpen: Promise.resolve({} as never) },
      activeSession: () => true,
      revoked: vi.fn(),
      scopedRequest: vi.fn(async () => ({ status: 'ok', dataUrl: 'https://s1-imfile.feishucdn.com/evil.png' })),
    })
    expect(externalRes.read()).toEqual({ status: 200, body: { ok: true, dataUrl: null } })
  })

  it('installIndependentAttachmentBindings exposes Host-private __cordisxPlatformChannelSenderAvatarV1', async () => {
    const fetchMock = vi.fn(async () => ({
      status: 200,
      json: async () => ({ ok: true, dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}` }),
    }))
    const fakeWindow = { fetch: fetchMock } as unknown as Window & Record<string, unknown>
    const dispose = installIndependentAttachmentBindings({
      window: fakeWindow,
      sessionToken: 'secret-session-token',
      isClosed: () => false,
      onUnauthorized: vi.fn(),
    })

    const resolver = fakeWindow.__cordisxPlatformChannelSenderAvatarV1 as (input: unknown) => Promise<unknown>
    expect(typeof resolver).toBe('function')
    const result = await resolver({ adapterId: 'feishu', userId: 'ou_1', accountId: 'cli_dev' })
    expect(result).toEqual({ ok: true, dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}` })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/renderer/channel/sender-avatar',
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: expect.objectContaining({ authorization: 'Bearer secret-session-token' }),
      }),
    )

    dispose()
    expect(fakeWindow.__cordisxPlatformChannelSenderAvatarV1).toBeUndefined()
  })

  it('message-envelope round-trips optional source.sender.avatarUrl', () => {
    const wire = formatMessageEnvelope({
      header: {
        kind: 'channel-incoming',
        source: {
          channel: { adapterId: 'feishu', platform: '飞书' },
          sender: { id: 'ou_1', name: '奉自利', avatarUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}` },
        },
      },
      body: '你好',
    })
    const parsed = parseMessageEnvelope(wire)
    expect(parsed.version).toBe(2)
    if (parsed.version === 2) {
      expect(parsed.header.source?.sender?.avatarUrl).toBe(`data:image/png;base64,${SAMPLE_PNG_BASE64}`)
    }
  })
})
