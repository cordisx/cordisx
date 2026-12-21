import { describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { ChannelConversationDirectory } from '../packages/cli/src/launcher/channel-conversation-directory.js'
import type { FeishuSdkChannel } from '../packages/cli/src/launcher/feishu-adapter.js'
import { ChannelConversationDisplayStore } from '../packages/cli/src/launcher/channel-conversation-display-store.js'

const ref = {
  adapterId: 'feishu',
  accountId: 'cli_own',
  tenantId: 'tenant',
  conversationId: 'group',
  kind: 'group' as const,
}
describe('conversation identity decoration', () => {
  it('returns a durable hint while a slow request refreshes a renamed group, and retains it on failure', async () => {
    vi.useFakeTimers()
    const store = new ChannelConversationDisplayStore()
    store.put(ref, { name: 'Saved group' })
    let resolve!: (value: { code: number; data: { name: string } }) => void
    const get = vi.fn(() =>
      new Promise<{ code: number; data: { name: string } }>(done => {
        resolve = done
      })
    )
    const channel = { rawClient: { im: { v1: { chat: { get } } } } } as unknown as FeishuSdkChannel
    const directory = new ChannelConversationDirectory(store)
    try {
      await expect(directory.identity(ref, channel)).resolves.toEqual({ name: 'Saved group' })
      await expect(directory.identity(ref, channel)).resolves.toEqual({ name: 'Saved group' })
      expect(get).toHaveBeenCalledTimes(1)
      resolve({ code: 0, data: { name: 'Renamed group' } })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.get(ref)?.name).toBe('Renamed group')
      await vi.advanceTimersByTimeAsync(60_001)
      get.mockRejectedValueOnce(new Error('transient failure'))
      await expect(directory.identity(ref, channel)).resolves.toEqual({ name: 'Renamed group' })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.get(ref)?.name).toBe('Renamed group')
    } finally {
      directory.dispose()
      vi.useRealTimers()
    }
  })

  it('does not persist a renamed result that arrives after account replacement or disposal', async () => {
    const store = new ChannelConversationDisplayStore()
    store.put(ref, { name: 'Saved group' })
    let resolve!: (value: { code: number; data: { name: string } }) => void
    const get = vi.fn(() =>
      new Promise<{ code: number; data: { name: string } }>(done => {
        resolve = done
      })
    )
    const channel = { rawClient: { im: { v1: { chat: { get } } } } } as unknown as FeishuSdkChannel
    const directory = new ChannelConversationDirectory(store)
    await directory.identity(ref, channel)
    directory.invalidate(ref)
    resolve({ code: 0, data: { name: 'Stale group' } })
    await new Promise(done => setTimeout(done, 0))
    expect(store.get(ref)?.name).toBe('Saved group')
    await directory.identity(ref, channel)
    directory.dispose()
    resolve({ code: 0, data: { name: 'Disposed group' } })
    await new Promise(done => setTimeout(done, 0))
    expect(store.get(ref)?.name).toBe('Saved group')
  })

  it('fetches a group using its connected account and preserves the name when artwork is absent', async () => {
    const get = vi.fn(async () => ({ code: 0, data: { name: 'Real group' } }))
    const directory = new ChannelConversationDirectory()
    const channel = { rawClient: { im: { v1: { chat: { get } } } } } as unknown as FeishuSdkChannel
    try {
      await expect(directory.identity(ref, channel)).resolves.toEqual({ name: 'Real group' })
      await directory.identity(ref, channel)
      expect(get).toHaveBeenCalledTimes(1)
      expect(get).toHaveBeenCalledWith({ path: { chat_id: 'group' } })
    } finally {
      directory.dispose()
    }
  })
  it('never publishes an old account result after replacement and falls back on directory failure', async () => {
    let resolve!: (value: { code: number; data: { name: string } }) => void
    const get = vi.fn(() =>
      new Promise<{ code: number; data: { name: string } }>(done => {
        resolve = done
      })
    )
    const directory = new ChannelConversationDirectory()
    const channel = { rawClient: { im: { v1: { chat: { get } } } } } as unknown as FeishuSdkChannel
    try {
      const pending = directory.identity(ref, channel, 'Known group')
      directory.invalidate(ref)
      resolve({ code: 0, data: { name: 'Stale group' } })
      await expect(pending).resolves.toEqual({ name: 'Known group' })
      get.mockRejectedValueOnce(new Error('private upstream body'))
      await expect(directory.identity(ref, channel, 'Known group')).resolves.toEqual({ name: 'Known group' })
    } finally {
      directory.dispose()
    }
  })

  it('extracts avatar_72 and avatar_url for direct chats and backfills missing avatar when name is cached', async () => {
    vi.useFakeTimers()
    const pngBytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).png()
      .toBuffer()
    const fetcher = vi.fn<typeof fetch>(async () => new Response(pngBytes))
    vi.stubGlobal('fetch', fetcher)
    const directRef = {
      adapterId: 'feishu',
      accountId: 'cli_own',
      tenantId: 'tenant',
      conversationId: 'oc_dm_alice',
      kind: 'direct' as const,
    }
    const directEvent: ChannelEventRef = {
      ...directRef,
      threadId: 'oc_dm_alice',
      semantics: 'conversation',
      eventId: 'evt_1',
      actor: { adapterId: 'feishu', accountId: 'cli_own', tenantId: 'tenant', userId: 'ou_alice' },
    }
    const store = new ChannelConversationDisplayStore()
    store.put(directRef, { name: 'Alice' })
    const userGet = vi.fn()
      .mockResolvedValueOnce({
        code: 0,
        data: { user: { name: 'Alice', avatar: { avatar_72: 'https://p1-bot.byteimg.com/alice-72.png' } } },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { user: { name: 'Alice', avatar_url: 'https://p1-bot.byteimg.com/alice-url.png' } },
      })
    const channel = { rawClient: { contact: { v3: { user: { get: userGet } } } } } as unknown as FeishuSdkChannel
    const directory = new ChannelConversationDirectory(store)
    try {
      // Without actor.userId, does not poison cache or call OpenAPI.
      await expect(directory.identity(directRef, channel)).resolves.toEqual({ name: 'Alice' })
      expect(userGet).toHaveBeenCalledTimes(0)

      // With actor.userId, returns cached name immediately and kicks off backfill using avatar_72.
      await expect(directory.identity(directRef, channel, undefined, directEvent)).resolves.toEqual({ name: 'Alice' })
      await vi.waitFor(() => {
        expect(store.get(directRef)?.avatar).toMatchObject({ width: 128, height: 128, mediaType: 'image/png' })
      })
      expect(userGet).toHaveBeenCalledTimes(1)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://p1-bot.byteimg.com/alice-72.png')

      // Reset cache + store to verify avatar_url fallback and shorter retry TTL when download fails.
      const store2 = new ChannelConversationDisplayStore()
      store2.put(directRef, { name: 'Alice' })
      const directory2 = new ChannelConversationDirectory(store2)
      const failUserGet = vi.fn()
        .mockResolvedValueOnce({
          code: 0,
          data: { user: { name: 'Alice', avatar_url: 'https://p1-bot.byteimg.com/alice-url.png' } },
        })
        .mockResolvedValueOnce({
          code: 0,
          data: { user: { name: 'Alice', avatar_url: 'https://p1-bot.byteimg.com/alice-url.png' } },
        })
      const channel2 = {
        rawClient: { contact: { v3: { user: { get: failUserGet } } } },
      } as unknown as FeishuSdkChannel
      fetcher.mockRejectedValueOnce(new Error('network blip'))
      try {
        await directory2.identity(directRef, channel2, undefined, directEvent)
        await vi.advanceTimersByTimeAsync(0)
        expect(failUserGet).toHaveBeenCalledTimes(1)
        expect(store2.get(directRef)?.avatar).toBeUndefined()

        // Retry happens after 10s (not 60s).
        await vi.advanceTimersByTimeAsync(10_001)
        await directory2.identity(directRef, channel2, undefined, directEvent)
        await vi.waitFor(() => {
          expect(store2.get(directRef)?.avatar).toMatchObject({ width: 128, height: 128, mediaType: 'image/png' })
        })
        expect(failUserGet).toHaveBeenCalledTimes(2)
      } finally {
        directory2.dispose()
      }
    } finally {
      directory.dispose()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
