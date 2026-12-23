import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import * as zlib from 'node:zlib'
import type {
  BackwardScanOptions,
  BackwardScanSummary,
  ForwardScanOptions,
  ForwardScanSummary,
  HeadScanOptions,
  JsonLineWithOffsets,
} from './jsonl-tail-scanner.js'

const LF = 0x0a
const CR = 0x0d
const DEFAULT_CHUNK_BYTES = 256 * 1024
const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_SCANNED_BYTES = 16 * 1024 * 1024 * 1024
const DEFAULT_ZSTD_BACKWARD_MEMORY_CAP_BYTES = 64 * 1024 * 1024
const MIN_ZSTD_BACKWARD_MEMORY_CAP_BYTES = 8 * 1024 * 1024
const MAX_ZSTD_BACKWARD_DECOMPRESS_BYTES = 512 * 1024 * 1024

function trimCr(buf: Buffer): Buffer {
  return buf.length > 0 && buf[buf.length - 1] === CR ? buf.subarray(0, buf.length - 1) : buf
}

function tryParseObject(buf: Buffer): Record<string, unknown> | undefined {
  const clean = trimCr(buf)
  if (clean.length < 2) return undefined
  let first = 0
  while (first < clean.length && clean[first]! <= 0x20) first += 1
  if (first >= clean.length || clean[first] !== 0x7b /* '{' */) return undefined
  try {
    const parsed: unknown = JSON.parse(clean.toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export interface ZstdForwardScanOptions extends ForwardScanOptions {
  /** Test hook to force `zstd -dc` subprocess stream instead of native `zlib.createZstdDecompress`. */
  readonly forceSubprocess?: boolean
}

async function consumeJsonLineStream(
  stream: Readable,
  cleanup: () => void,
  meta: { readonly fileSize: number; readonly mtimeMs: number; readonly ino: number },
  options: ForwardScanOptions,
): Promise<ForwardScanSummary> {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  const maxScannedBytes = options.maxScannedBytes ?? DEFAULT_MAX_SCANNED_BYTES

  let pos = 0
  let scannedBytes = 0
  let lastNewlineOffset = 0
  let carry: Buffer = Buffer.alloc(0)
  let carryStartOffset = 0
  let carryOversized = false
  let stopped = false
  let budgetReached = false

  const emitLine = (lineBuf: Buffer, startOffset: number, endOffset: number): boolean => {
    const clean = trimCr(lineBuf)
    if (clean.length < 2) return false
    if (options.shouldIncludeRawLine && options.shouldIncludeRawLine(clean) !== true) return false
    const record = tryParseObject(clean)
    if (!record) return false
    return options.onRecord({ record, startOffset, endOffset }) === 'stop'
  }

  try {
    for await (const rawChunk of stream) {
      if (stopped || budgetReached) break
      const fullChunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array)
      if (fullChunk.length === 0) continue

      const remainingBudget = maxScannedBytes - scannedBytes
      if (remainingBudget <= 0) {
        budgetReached = true
        break
      }
      const slice = fullChunk.length > remainingBudget ? fullChunk.subarray(0, remainingBudget) : fullChunk
      if (slice.length < fullChunk.length) {
        budgetReached = true
      }

      let cursor = 0
      while (cursor < slice.length && !stopped) {
        const nl = slice.indexOf(LF, cursor)
        if (nl === -1) {
          const tail = slice.subarray(cursor)
          if (!carryOversized) {
            if (carry.length === 0 && options.shouldSkipLinePrefix?.(tail) === true) {
              carryOversized = true
            } else if (carry.length + tail.length > maxLineBytes) {
              carry = Buffer.alloc(0)
              carryOversized = true
            } else {
              if (carry.length === 0) carryStartOffset = pos + cursor
              carry = carry.length === 0 ? Buffer.from(tail) : Buffer.concat([carry, tail])
            }
          }
          break
        }

        const part = slice.subarray(cursor, nl)
        const lineEndOffset = pos + nl + 1
        lastNewlineOffset = lineEndOffset
        if (carryOversized) {
          carryOversized = false
          carry = Buffer.alloc(0)
        } else {
          const lineStartOffset = carry.length > 0 ? carryStartOffset : pos + cursor
          const full = carry.length > 0 ? Buffer.concat([carry, part]) : part
          carry = Buffer.alloc(0)
          if (full.length <= maxLineBytes && emitLine(full, lineStartOffset, lineEndOffset)) {
            stopped = true
            break
          }
        }
        cursor = nl + 1
      }

      pos += slice.length
      scannedBytes += slice.length
      if (stopped || budgetReached) break
    }
  } finally {
    cleanup()
  }

  if (!stopped && !budgetReached && !carryOversized && carry.length > 0) {
    emitLine(carry, carryStartOffset, pos)
  }

  return {
    fileSize: meta.fileSize,
    mtimeMs: meta.mtimeMs,
    ino: meta.ino,
    scannedBytes,
    lastNewlineOffset,
    reachedEnd: !stopped && !budgetReached,
  }
}

function hasNativeZstdDecompress(): boolean {
  return typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === 'function'
}

interface OpenedZstdStream {
  readonly stream: Readable
  readonly cleanup: () => void
  readonly getSpawnError: () => NodeJS.ErrnoException | undefined
}

function openZstdStream(
  filePath: string,
  chunkSize: number,
  forceSubprocess?: boolean,
): OpenedZstdStream | undefined {
  if (!forceSubprocess && hasNativeZstdDecompress()) {
    const source = createReadStream(filePath, { highWaterMark: chunkSize })
    const decompressor = zlib.createZstdDecompress({ chunkSize })
    let cleanedUp = false
    source.on('error', err => {
      if (!cleanedUp) decompressor.destroy(err)
    })
    source.pipe(decompressor)

    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      decompressor.on('error', () => {
        // Ignore post-cleanup teardown errors after early stop or abort.
      })
      source.unpipe(decompressor)
      if (!source.destroyed) source.destroy()
      if (!decompressor.destroyed) decompressor.destroy()
    }

    return { stream: decompressor, cleanup, getSpawnError: () => undefined }
  }

  // Fallback for older Node runtimes without built-in zstd: stream via `zstd -dc`.
  let child
  try {
    child = spawn('zstd', ['-dc', '--quiet', filePath], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return undefined
  }

  const stdout = child.stdout
  let cleanedUp = false
  let spawnError: NodeJS.ErrnoException | undefined
  child.on('error', err => {
    spawnError = err as NodeJS.ErrnoException
    if (!cleanedUp) stdout.destroy(err)
  })

  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    stdout.on('error', () => {
      // Ignore post-cleanup teardown errors after early stop or abort.
    })
    if (!stdout.destroyed) stdout.destroy()
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill()
      } catch {
        // Ignore kill failures on already-exited subprocesses.
      }
    }
  }

  return { stream: stdout, cleanup, getSpawnError: () => spawnError }
}

/**
 * Streams a `.jsonl.zst` file in bounded O(1) memory using Node's built-in
 * `zlib.createZstdDecompress()`, falling back to `zstd -dc` subprocess streaming
 * on older Node runtimes, and safely skipping if neither is available.
 */
export async function scanZstdJsonLinesForward(
  filePath: string,
  options: ZstdForwardScanOptions,
): Promise<ForwardScanSummary> {
  const fileStat = await stat(filePath)
  const fileSize = fileStat.size
  const mtimeMs = fileStat.mtimeMs
  const ino = fileStat.ino
  if (fileSize <= 0) {
    return { fileSize: 0, mtimeMs, ino, scannedBytes: 0, lastNewlineOffset: 0, reachedEnd: true }
  }

  const chunkSize = options.chunkBytes ?? DEFAULT_CHUNK_BYTES
  const opened = openZstdStream(filePath, chunkSize, options.forceSubprocess)
  if (!opened) {
    return { fileSize, mtimeMs, ino, scannedBytes: 0, lastNewlineOffset: 0, reachedEnd: false }
  }

  try {
    return await consumeJsonLineStream(opened.stream, opened.cleanup, { fileSize, mtimeMs, ino }, options)
  } catch (err) {
    if (opened.getSpawnError()?.code === 'ENOENT') {
      // Neither native zstd nor `zstd` CLI is available — safely skip.
      return { fileSize, mtimeMs, ino, scannedBytes: 0, lastNewlineOffset: 0, reachedEnd: false }
    }
    throw err
  }
}

export interface ZstdHeadScanOptions extends HeadScanOptions {
  /** Test hook to force `zstd -dc` subprocess stream instead of native `zlib.createZstdDecompress`. */
  readonly forceSubprocess?: boolean
}

export interface ZstdBackwardScanOptions extends BackwardScanOptions {
  /** Test hook to force `zstd -dc` subprocess stream instead of native `zlib.createZstdDecompress`. */
  readonly forceSubprocess?: boolean
}

export async function readZstdHeadJsonLines(
  filePath: string,
  options: ZstdHeadScanOptions = {},
): Promise<{ readonly fileSize: number; readonly records: readonly JsonLineWithOffsets[] }> {
  const maxLines = options.maxLines ?? 48
  const maxBytes = options.maxBytes ?? 512 * 1024
  const maxLineBytes = options.maxLineBytes ?? 4 * 1024 * 1024
  const records: JsonLineWithOffsets[] = []
  const summary = await scanZstdJsonLinesForward(filePath, {
    maxLineBytes,
    maxScannedBytes: maxBytes,
    ...(options.forceSubprocess ? { forceSubprocess: true } : {}),
    onRecord(item) {
      records.push(item)
      return records.length >= maxLines ? 'stop' : 'continue'
    },
  })
  return { fileSize: summary.fileSize, records }
}

function startsWithJsonObject(buf: Buffer): boolean {
  let first = 0
  while (first < buf.length && buf[first]! <= 0x20) first += 1
  return first < buf.length && buf[first] === 0x7b /* '{' */
}

interface RetainedRawLine {
  readonly buf: Buffer
  readonly startOffset: number
  readonly endOffset: number
}

/**
 * Scans a `.jsonl.zst` file backwards by streaming decompressed bytes forward up to `beforeOffset`
 * (using decompressed byte offsets so cursors match `scanZstdJsonLinesForward` and timeline indices),
 * retaining only candidate lines inside a bounded memory / `maxScannedBytes` tail window, then
 * emitting them newest-to-oldest.
 */
export async function scanZstdJsonLinesBackward(
  filePath: string,
  options: ZstdBackwardScanOptions,
): Promise<BackwardScanSummary> {
  const fileStat = await stat(filePath)
  if (fileStat.size <= 0) {
    return {
      fileSize: 0,
      scannedFromOffset: 0,
      stoppedAtOffset: 0,
      reachedBeginning: true,
    }
  }
  const hasExplicitLimit = options.beforeOffset !== undefined
  const requestedLimit = hasExplicitLimit ? Math.max(0, Math.floor(options.beforeOffset!)) : undefined
  if (requestedLimit !== undefined && requestedLimit <= 0) {
    return {
      fileSize: 0,
      scannedFromOffset: 0,
      stoppedAtOffset: 0,
      reachedBeginning: true,
    }
  }

  const chunkSize = options.chunkBytes ?? DEFAULT_CHUNK_BYTES
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  const maxScannedBytes = options.maxScannedBytes
  const memoryCapBytes = Math.max(
    Math.min(maxScannedBytes ?? DEFAULT_ZSTD_BACKWARD_MEMORY_CAP_BYTES, DEFAULT_ZSTD_BACKWARD_MEMORY_CAP_BYTES),
    MIN_ZSTD_BACKWARD_MEMORY_CAP_BYTES,
  )
  const limitOffset = requestedLimit !== undefined
    ? Math.min(requestedLimit, MAX_ZSTD_BACKWARD_DECOMPRESS_BYTES)
    : MAX_ZSTD_BACKWARD_DECOMPRESS_BYTES

  const opened = openZstdStream(filePath, chunkSize, options.forceSubprocess)
  if (!opened) {
    return {
      fileSize: 0,
      scannedFromOffset: 0,
      stoppedAtOffset: 0,
      reachedBeginning: false,
    }
  }

  let retained: RetainedRawLine[] = []
  let headIdx = 0
  let retainedBytes = 0
  let evictedHead = false
  let pos = 0
  let carry: Buffer = Buffer.alloc(0)
  let carryStartOffset = 0
  let carryOversized = false
  let reachedLimit = false
  let safetyCapReached = false

  const evictFront = (currentPos: number): void => {
    while (retained.length - headIdx > 1 && retainedBytes > memoryCapBytes) {
      retainedBytes -= retained[headIdx]!.buf.length
      headIdx += 1
      evictedHead = true
    }
    if (maxScannedBytes !== undefined) {
      while (retained.length - headIdx > 1 && currentPos - retained[headIdx]!.endOffset > maxScannedBytes) {
        retainedBytes -= retained[headIdx]!.buf.length
        headIdx += 1
        evictedHead = true
      }
    }
    if (headIdx > 1024 && headIdx * 2 >= retained.length) {
      retained = retained.slice(headIdx)
      headIdx = 0
    }
  }

  const pushCandidate = (lineBuf: Buffer, startOffset: number, endOffset: number): void => {
    const clean = trimCr(lineBuf)
    if (clean.length < 2 || clean.length > maxLineBytes) return
    if (!startsWithJsonObject(clean)) return
    if (options.shouldSkipRawLine?.(clean) === true) return
    retained.push({ buf: Buffer.from(clean), startOffset, endOffset })
    retainedBytes += clean.length
  }

  try {
    for await (const rawChunk of opened.stream) {
      const fullChunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array)
      if (fullChunk.length === 0) continue

      const remaining = limitOffset - pos
      if (remaining <= 0) {
        if (requestedLimit !== undefined && requestedLimit <= MAX_ZSTD_BACKWARD_DECOMPRESS_BYTES) {
          reachedLimit = true
        } else {
          safetyCapReached = true
        }
        break
      }

      const slice = fullChunk.length > remaining ? fullChunk.subarray(0, remaining) : fullChunk
      if (slice.length < fullChunk.length) {
        if (requestedLimit !== undefined && requestedLimit <= MAX_ZSTD_BACKWARD_DECOMPRESS_BYTES) {
          reachedLimit = true
        } else {
          safetyCapReached = true
        }
      }

      let cursor = 0
      while (cursor < slice.length) {
        const nl = slice.indexOf(LF, cursor)
        if (nl === -1) {
          const tail = slice.subarray(cursor)
          if (!carryOversized) {
            if (carry.length + tail.length > maxLineBytes) {
              carry = Buffer.alloc(0)
              carryOversized = true
            } else {
              if (carry.length === 0) carryStartOffset = pos + cursor
              carry = carry.length === 0 ? Buffer.from(tail) : Buffer.concat([carry, tail])
            }
          }
          break
        }

        const part = slice.subarray(cursor, nl)
        const lineEndOffset = pos + nl + 1
        if (carryOversized) {
          carryOversized = false
          carry = Buffer.alloc(0)
        } else {
          const lineStartOffset = carry.length > 0 ? carryStartOffset : pos + cursor
          const full = carry.length > 0 ? Buffer.concat([carry, part]) : part
          carry = Buffer.alloc(0)
          pushCandidate(full, lineStartOffset, lineEndOffset)
        }
        cursor = nl + 1
      }

      pos += slice.length
      evictFront(pos)
      if (reachedLimit || safetyCapReached) break
    }
  } catch (err) {
    if (opened.getSpawnError()?.code === 'ENOENT') {
      return {
        fileSize: 0,
        scannedFromOffset: 0,
        stoppedAtOffset: 0,
        reachedBeginning: false,
      }
    }
    throw err
  } finally {
    opened.cleanup()
  }

  // Only flush a trailing line without LF if we genuinely reached EOF (not cut mid-line by beforeOffset or safety cap).
  if (!reachedLimit && !safetyCapReached && !carryOversized && carry.length > 0) {
    pushCandidate(carry, carryStartOffset, pos)
  }

  const scannedFromOffset = pos
  let stopped = false
  let windowExceeded = false
  let lastProcessedStartOffset = scannedFromOffset

  for (let i = retained.length - 1; i >= headIdx; i -= 1) {
    const entry = retained[i]!
    if (maxScannedBytes !== undefined && scannedFromOffset - entry.startOffset > maxScannedBytes) {
      windowExceeded = true
      break
    }
    const record = tryParseObject(entry.buf)
    if (!record) continue
    lastProcessedStartOffset = entry.startOffset
    if (options.onRecord({ record, startOffset: entry.startOffset, endOffset: entry.endOffset }) === 'stop') {
      stopped = true
      break
    }
  }

  const reachedBeginning = !evictedHead && !windowExceeded && !stopped && !safetyCapReached
  const stoppedAtOffset = reachedBeginning
    ? 0
    : stopped
    ? lastProcessedStartOffset
    : (retained[headIdx]?.startOffset ?? scannedFromOffset)

  return {
    fileSize: pos,
    scannedFromOffset,
    stoppedAtOffset,
    reachedBeginning,
  }
}

/**
 * Reads a single line starting at decompressed byte offset `lineOffset` from a `.jsonl.zst` file,
 * stopping immediately once `\n` is reached or `maxLineBytes` is exceeded.
 */
export async function readZstdLineAtOffset(
  filePath: string,
  lineOffset: number,
  maxLineBytes: number,
  options: { readonly forceSubprocess?: boolean } = {},
): Promise<string | undefined> {
  if (!Number.isFinite(lineOffset) || lineOffset < 0 || maxLineBytes <= 0) return undefined
  const targetOffset = Math.floor(lineOffset)
  const fileStat = await stat(filePath).catch(() => undefined)
  if (!fileStat || !fileStat.isFile() || fileStat.size <= 0) return undefined

  const opened = openZstdStream(filePath, DEFAULT_CHUNK_BYTES, options.forceSubprocess)
  if (!opened) return undefined

  let pos = 0
  const chunks: Buffer[] = []
  let total = 0
  let started = false

  try {
    for await (const rawChunk of opened.stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array)
      if (chunk.length === 0) continue

      const chunkEnd = pos + chunk.length
      if (!started) {
        if (chunkEnd <= targetOffset) {
          pos = chunkEnd
          continue
        }
        started = true
      }

      const sliceStart = pos < targetOffset ? targetOffset - pos : 0
      const slice = sliceStart > 0 ? chunk.subarray(sliceStart) : chunk
      const nl = slice.indexOf(LF)
      if (nl >= 0) {
        if (total + nl > maxLineBytes) return undefined
        if (nl > 0) {
          chunks.push(slice.subarray(0, nl))
          total += nl
        }
        return total === 0 ? '' : trimCr(Buffer.concat(chunks, total)).toString('utf8')
      }

      if (total + slice.length > maxLineBytes) return undefined
      chunks.push(Buffer.from(slice))
      total += slice.length
      pos = chunkEnd
    }

    if (!started || total === 0) return undefined
    return trimCr(Buffer.concat(chunks, total)).toString('utf8')
  } catch (err) {
    if (opened.getSpawnError()?.code === 'ENOENT') return undefined
    throw err
  } finally {
    opened.cleanup()
  }
}
