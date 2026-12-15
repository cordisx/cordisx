import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { streamChannelResourceReadToFile } from './channel-resource-read-out.js'

const baseInput = {
  account: { adapterId: 'feishu', accountId: 'app', tenantId: 'tenant' },
  conversationId: 'oc_chat',
  kind: 'group',
  messageId: 'om_file',
  index: 0,
}

describe('streamChannelResourceReadToFile', () => {
  it('streams multi-chunk base64 responses into one local file with exact bytes and sha256', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'resource-read-out-unit-'))
    const outFile = path.join(dir, 'nested', 'payload.bin')
    const full = Buffer.alloc(200_000, 0)
    for (let i = 0; i < full.length; i += 1) full[i] = (i * 31) & 0xff
    const expectedSha = createHash('sha256').update(full).digest('hex')
    const sendChunk = vi.fn(async (chunkInput: Record<string, unknown>) => {
      const offset = Number(chunkInput.offset)
      const length = Number(chunkInput.length)
      const slice = full.subarray(offset, offset + length)
      return {
        status: 'ok',
        messageId: 'om_file',
        index: 0,
        type: 'file',
        resource: {
          state: 'ready',
          expiresAt: 1,
          attachment: { type: 'attachment', handle: 'h', mediaType: 'application/octet-stream', size: full.length },
        },
        chunk: {
          offset,
          base64: slice.toString('base64'),
          nextOffset: offset + slice.length,
          hasMore: offset + slice.length < full.length,
        },
      }
    })
    try {
      const result = await streamChannelResourceReadToFile(baseInput, outFile, sendChunk)
      expect(sendChunk).toHaveBeenCalledTimes(4)
      expect(result).toMatchObject({
        status: 'ok',
        messageId: 'om_file',
        index: 0,
        type: 'file',
        bytesWritten: full.length,
        outputPath: path.resolve(outFile),
        sha256: expectedSha,
        offset: 0,
        nextOffset: full.length,
        hasMore: false,
      })
      expect(await readFile(outFile)).toEqual(full)

      // Supports custom offset + maxBytes without leaking maxBytes into RPC payload.
      const sliceFile = path.join(dir, 'slice.bin')
      const sliceResult = await streamChannelResourceReadToFile(
        { ...baseInput, offset: 1000, maxBytes: 70_000 },
        sliceFile,
        sendChunk,
      )
      const expectedSlice = full.subarray(1000, 71_000)
      expect(sliceResult).toMatchObject({
        status: 'ok',
        bytesWritten: 70_000,
        outputPath: path.resolve(sliceFile),
        sha256: createHash('sha256').update(expectedSlice).digest('hex'),
        offset: 1000,
        nextOffset: 71_000,
        hasMore: true,
      })
      expect(await readFile(sliceFile)).toEqual(expectedSlice)
      expect(sendChunk.mock.calls.every(([arg]) => !('maxBytes' in arg))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('cleans up temporary files and never creates outputPath on mid-stream rejection or invalid inputs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'resource-read-out-err-'))
    const outFile = path.join(dir, 'aborted.bin')
    const chunk = Buffer.alloc(65536, 7)
    let call = 0
    const sendChunk = vi.fn(async () => {
      call += 1
      if (call === 1) {
        return {
          status: 'ok',
          chunk: { offset: 0, base64: chunk.toString('base64'), nextOffset: chunk.length, hasMore: true },
        }
      }
      return { status: 'rejected', code: 'CHANNEL_POLICY_DENIED' }
    })
    try {
      const result = await streamChannelResourceReadToFile(baseInput, outFile, sendChunk)
      expect(result).toEqual({ status: 'rejected', code: 'CHANNEL_POLICY_DENIED' })
      await expect(stat(outFile)).rejects.toThrow()
      expect(await readdir(dir)).toEqual([])

      await expect(streamChannelResourceReadToFile(baseInput, '   ', sendChunk)).rejects.toThrow(
        'INVALID_CHANNEL_OPTIONS',
      )
      await expect(streamChannelResourceReadToFile({ ...baseInput, maxBytes: 0 }, outFile, sendChunk)).rejects.toThrow(
        'INVALID_CHANNEL_INPUT',
      )
      await expect(streamChannelResourceReadToFile({ ...baseInput, offset: -1 }, outFile, sendChunk)).rejects.toThrow(
        'INVALID_CHANNEL_INPUT',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
