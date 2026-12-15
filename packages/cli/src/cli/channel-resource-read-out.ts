import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import path from 'node:path'

const MAX_CHUNK_LENGTH = 65536

interface ResourceReadChunk {
  readonly offset: number
  readonly base64: string
  readonly nextOffset: number
  readonly hasMore: boolean
}

interface ResourceReadOkResult {
  readonly status: 'ok'
  readonly messageId?: string
  readonly index?: number
  readonly type?: string
  readonly resource?: unknown
  readonly chunk: ResourceReadChunk
}

function isResourceReadOkResult(value: unknown): value is ResourceReadOkResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.status !== 'ok') return false
  const chunk = record.chunk
  if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return false
  const chunkRecord = chunk as Record<string, unknown>
  return typeof chunkRecord.offset === 'number'
    && typeof chunkRecord.base64 === 'string'
    && typeof chunkRecord.nextOffset === 'number'
    && typeof chunkRecord.hasMore === 'boolean'
}

export async function streamChannelResourceReadToFile(
  input: unknown,
  outPath: string,
  sendChunk: (chunkInput: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  if (!outPath.trim() || outPath.includes('\0')) throw new Error('INVALID_CHANNEL_OPTIONS')
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_CHANNEL_INPUT')
  const { maxBytes, offset: rawOffset, length: rawLength, ...baseInput } = input as Record<string, unknown>
  const startOffset = rawOffset === undefined ? 0 : rawOffset
  if (typeof startOffset !== 'number' || !Number.isSafeInteger(startOffset) || startOffset < 0) {
    throw new Error('INVALID_CHANNEL_INPUT')
  }
  const chunkLength = rawLength === undefined ? MAX_CHUNK_LENGTH : rawLength
  if (
    typeof chunkLength !== 'number' || !Number.isInteger(chunkLength)
    || chunkLength < 1 || chunkLength > MAX_CHUNK_LENGTH
  ) {
    throw new Error('INVALID_CHANNEL_INPUT')
  }
  if (maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new Error('INVALID_CHANNEL_INPUT')
  }

  const outputPath = path.resolve(outPath)
  const hash = createHash('sha256')
  let currentOffset = startOffset
  let bytesWritten = 0
  let lastHasMore = false
  let metadata: Pick<ResourceReadOkResult, 'messageId' | 'index' | 'type' | 'resource'> | undefined
  let tempPath: string | undefined
  let handle: Awaited<ReturnType<typeof open>> | undefined

  try {
    for (;;) {
      const remaining = maxBytes === undefined ? chunkLength : Math.min(chunkLength, maxBytes - bytesWritten)
      const response = await sendChunk({ ...baseInput, offset: currentOffset, length: remaining })
      if (!response || typeof response !== 'object' || (response as { status?: unknown }).status !== 'ok') {
        if (handle) {
          await handle.close().catch(() => undefined)
          handle = undefined
        }
        if (tempPath) {
          await rm(tempPath, { force: true }).catch(() => undefined)
          tempPath = undefined
        }
        return response
      }
      if (!isResourceReadOkResult(response)) {
        throw new Error('CHANNEL_RPC_RESULT_UNKNOWN')
      }
      const bytes = Buffer.from(response.chunk.base64, 'base64')
      if (
        response.chunk.offset !== currentOffset
        || bytes.length === 0
        || bytes.length > remaining
        || response.chunk.nextOffset !== currentOffset + bytes.length
      ) {
        throw new Error('CHANNEL_RPC_RESULT_UNKNOWN')
      }
      if (!handle) {
        await mkdir(path.dirname(outputPath), { recursive: true })
        tempPath = path.join(
          path.dirname(outputPath),
          `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`,
        )
        handle = await open(tempPath, 'wx', 0o600)
      }
      await handle.writeFile(bytes)
      hash.update(bytes)
      bytesWritten += bytes.length
      currentOffset = response.chunk.nextOffset
      lastHasMore = response.chunk.hasMore
      metadata = {
        ...(response.messageId === undefined ? {} : { messageId: response.messageId }),
        ...(response.index === undefined ? {} : { index: response.index }),
        ...(response.type === undefined ? {} : { type: response.type }),
        ...(response.resource === undefined ? {} : { resource: response.resource }),
      }
      if (!lastHasMore || (maxBytes !== undefined && bytesWritten >= maxBytes)) break
    }
    await handle!.close()
    handle = undefined
    await rename(tempPath!, outputPath)
    tempPath = undefined
    return {
      status: 'ok' as const,
      ...metadata,
      bytesWritten,
      outputPath,
      sha256: hash.digest('hex'),
      offset: startOffset,
      nextOffset: currentOffset,
      hasMore: lastHasMore,
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined)
      handle = undefined
    }
    if (tempPath) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      tempPath = undefined
    }
    throw error
  }
}
