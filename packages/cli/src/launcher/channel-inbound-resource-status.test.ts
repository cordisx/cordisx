import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import { ChannelInboundResources } from './channel-inbound-resources.js'

const source: ChannelEventRef = {
  adapterId: 'feishu',
  accountId: 'app',
  tenantId: 'tenant',
  conversationId: 'oc_source',
  kind: 'group',
  threadId: 'oc_source',
  semantics: 'conversation',
  eventId: 'resource-caller',
  messageId: 'om_historical',
}
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2])

describe('owned inbound resource status', () => {
  it('streams ordinary files beyond the former per-file and shared-cache limits', async () => {
    const resources = new ChannelInboundResources()
    const chunk = Buffer.alloc(1_000_000, 42)
    const stream = () =>
      Readable.from((function*() {
        for (let i = 0; i < 51; i += 1) yield chunk
      })())
    try {
      const first = await resources.ingest(source, stream(), 'file', 'first.zip', 'first')
      const second = await resources.ingest(source, stream(), 'file', 'second.zip', 'second')
      expect(first).toMatchObject({ size: 51_000_000 })
      expect(second).toMatchObject({ size: 51_000_000 })
      expect(await resources.readRange(source, 'second', 50_999_984, 16)).toEqual(chunk.subarray(0, 16))
      if (first.type !== 'attachment') throw new Error('expected attachment')
      await expect(resources.grantOutbound(first.handle, source, source)).rejects.toThrow()
    } finally {
      await resources.dispose()
    }
  })
  it('discloses only matching owned source metadata and never a local path', async () => {
    const resources = new ChannelInboundResources()
    try {
      expect(resources.status(source, 'associated')).toEqual({ state: 'not-prepared' })
      const attachment = await resources.ingest(source, Readable.from([png]), 'image', 'image.png', 'associated')
      expect(resources.status(source, 'associated')).toMatchObject({ state: 'ready', attachment })
      expect(resources.status({ ...source, eventId: 'other-caller' }, 'associated')).toEqual({ state: 'not-prepared' })
      expect(resources.status(source, 'other-resource')).toEqual({ state: 'not-prepared' })
      expect(JSON.stringify(resources.status(source, 'associated'))).not.toContain('/tmp/')
    } finally {
      await resources.dispose()
    }
    expect(resources.status(source, 'associated')).toEqual({ state: 'unavailable' })
  })
  it('distinguishes retained expiry from active preparation without granting another owner access', async () => {
    vi.useFakeTimers()
    const resources = new ChannelInboundResources()
    try {
      await resources.ingest(source, Readable.from([png]), 'image', undefined, 'associated')
      vi.setSystemTime(Date.now() + 60 * 60 * 1000)
      expect(resources.status(source, 'associated')).toEqual({ state: 'expired' })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(resources.status(source, 'associated')).toEqual({ state: 'expired' })
      expect(resources.status({ ...source, tenantId: 'other' }, 'associated')).toEqual({ state: 'not-prepared' })
    } finally {
      await resources.dispose()
      vi.useRealTimers()
    }
  })
  it('throttles onProgress across multi-hundred-chunk streams while enforcing size caps immediately', async () => {
    const resources = new ChannelInboundResources()
    const chunk = Buffer.alloc(16 * 1024, 7)
    const onProgress = vi.fn()
    try {
      const attachment = await resources.ingest(
        source,
        Readable.from((function*() {
          for (let i = 0; i < 300; i += 1) yield chunk
        })()),
        'file',
        'archive.tar.gz',
        'large-file',
        onProgress,
      )
      expect(attachment).toMatchObject({ size: 300 * 16 * 1024 })
      // Start + ~4 MiB boundaries + EOF: strictly bounded, never O(300 chunks).
      expect(onProgress.mock.calls.length).toBeGreaterThanOrEqual(5)
      expect(onProgress.mock.calls.length).toBeLessThanOrEqual(10)

      // Size cap is still enforced immediately on the offending chunk, even between progress intervals.
      const overLimitChunk = Buffer.alloc(2 * 1024 * 1024, 1)
      let yielded = 0
      await expect(resources.ingest(
        source,
        Readable.from(
          (function*() {
            yield png
            for (let i = 0; i < 10; i += 1) {
              yielded += 1
              yield overLimitChunk
            }
          })(),
          { highWaterMark: 1 },
        ),
        'image',
        'huge.png',
        'huge-image',
        vi.fn(),
      )).rejects.toThrow('RESOURCE_TOO_LARGE')
      expect(yielded).toBeLessThanOrEqual(6)
    } finally {
      await resources.dispose()
    }
  })
  it('tracks scoped in-flight preparing state and cleans up on completion, failure, and revocation', async () => {
    const resources = new ChannelInboundResources()
    const chunk = Buffer.alloc(16 * 1024, 3)
    try {
      let pushChunk!: (value: Buffer | null) => void
      const stream = new Readable({ read() {} })
      pushChunk = value => {
        stream.push(value)
      }
      const pending = resources.ingest(source, stream, 'file', 'in-flight.bin', 'inflight-key')
      pushChunk(chunk)
      await vi.waitFor(() => {
        expect(resources.status(source, 'inflight-key')).toMatchObject({
          state: 'preparing',
          bytesReceived: chunk.length,
        })
      })
      const preparing = resources.status(source, 'inflight-key')
      expect(preparing).toMatchObject({ state: 'preparing', bytesReceived: chunk.length })
      if (preparing.state !== 'preparing') throw new Error('expected preparing state')
      expect(preparing.startedAt).toBeGreaterThan(0)
      expect(resources.status({ ...source, eventId: 'other-caller' }, 'inflight-key')).toEqual({
        state: 'not-prepared',
      })
      await expect(resources.readRange(source, 'inflight-key', 0, 16)).rejects.toThrow('RESOURCE_NOT_READY')

      pushChunk(chunk)
      await vi.waitFor(() => {
        expect(resources.status(source, 'inflight-key')).toMatchObject({
          state: 'preparing',
          bytesReceived: chunk.length * 2,
        })
      })
      pushChunk(null)
      const ready = await pending
      expect(resources.status(source, 'inflight-key')).toMatchObject({ state: 'ready', attachment: ready })

      // Failure cleans up preparing state cleanly.
      const failing = new Readable({ read() {} })
      const failed = resources.ingest(source, failing, 'file', 'fail.bin', 'fail-key')
      failing.push(chunk)
      await vi.waitFor(() => {
        expect(resources.status(source, 'fail-key')).toMatchObject({ state: 'preparing', bytesReceived: chunk.length })
      })
      failing.destroy(new Error('NETWORK_RESET'))
      await expect(failed).rejects.toThrow('NETWORK_RESET')
      expect(resources.status(source, 'fail-key')).toEqual({ state: 'not-prepared' })

      // Mid-stream revocation at EOF cleans up preparing state and never commits.
      let allowed = true
      const revoked = resources.ingest(
        source,
        Readable.from((async function*() {
          yield chunk
          allowed = false
          yield chunk
        })()),
        'file',
        'revoked.bin',
        'revoked-key',
        () => {
          if (!allowed) throw new Error('CHANNEL_POLICY_DENIED')
        },
      )
      await expect(revoked).rejects.toThrow('CHANNEL_POLICY_DENIED')
      expect(resources.status(source, 'revoked-key')).toEqual({ state: 'not-prepared' })
    } finally {
      await resources.dispose()
    }
  })
})
