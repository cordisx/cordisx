import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { feishuInboundContent } from './feishu-inbound-media.js'
import { feishuForwardedContent } from './feishu-forwarded-content.js'
import type { ChannelInboundResources } from './channel-inbound-resources.js'

const message = {
  messageId: 'om_test',
  rawContentType: 'file',
  content: '',
  resources: [{ type: 'file', fileKey: 'file_key', fileName: 'test.zip' }],
} as Parameters<typeof feishuInboundContent>[0]
const event = {} as Parameters<typeof feishuInboundContent>[1]

describe('Feishu inbound resource acquisition', () => {
  it('accepts a forwarded-message lookup after the former deadline', async () => {
    vi.useFakeTimers()
    const source = {
      adapterId: 'feishu',
      accountId: 'app',
      tenantId: 'tenant',
      conversationId: 'oc_chat',
      kind: 'group',
      threadId: 'oc_chat',
      semantics: 'conversation',
      eventId: 'event',
      messageId: 'om_test',
    } as Parameters<typeof feishuForwardedContent>[1]
    const lookup = {
      get: async () => {
        await new Promise(resolve => setTimeout(resolve, 3_000))
        return {
          code: 0,
          data: {
            items: [
              { message_id: 'om_test', chat_id: 'oc_chat', msg_type: 'merge_forward' },
              {
                message_id: 'om_child',
                upper_message_id: 'om_test',
                msg_type: 'text',
                body: { content: '{"text":"hello"}' },
              },
            ],
          },
        }
      },
    } as Parameters<typeof feishuForwardedContent>[3]
    try {
      const pending = feishuForwardedContent(
        { messageId: 'om_test', chatId: 'oc_chat', chatType: 'group' },
        source,
        undefined,
        lookup,
      )
      await vi.advanceTimersByTimeAsync(3_001)
      expect((await pending)[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Forwarded messages:') })
    } finally {
      vi.useRealTimers()
    }
  })
  it('accepts a resource response after the former 2.5 second deadline', async () => {
    vi.useFakeTimers()
    const ingest = vi.fn(async () => ({
      type: 'attachment' as const,
      handle: 'test',
      mediaType: 'application/octet-stream',
      size: 1,
    }))
    const resources = { ingest } as unknown as ChannelInboundResources
    const client = {
      get: async () => {
        await new Promise(resolve => setTimeout(resolve, 3_000))
        return { getReadableStream: () => Readable.from([Buffer.from('x')]) }
      },
    }
    try {
      const pending = feishuInboundContent(message, event, resources, client)
      await vi.advanceTimersByTimeAsync(3_001)
      expect(await pending).toEqual([expect.objectContaining({ type: 'attachment', size: 1 })])
      expect(ingest).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
  it('destroys a response stream that arrives after the acquisition times out', async () => {
    vi.useFakeTimers()
    const stream = Readable.from([Buffer.from('x')])
    let finish!: (value: { getReadableStream: () => Readable }) => void
    const client = {
      get: () =>
        new Promise<{ getReadableStream: () => Readable }>(resolve => {
          finish = resolve
        }),
    }
    try {
      const pending = feishuInboundContent(message, event, {} as ChannelInboundResources, client)
      await vi.advanceTimersByTimeAsync(60_001)
      expect((await pending)[0]).toMatchObject({ type: 'text' })
      finish({ getReadableStream: () => stream })
      await vi.advanceTimersByTimeAsync(1)
      expect(stream.destroyed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
