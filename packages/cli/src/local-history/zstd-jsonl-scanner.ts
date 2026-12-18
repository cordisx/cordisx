import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import * as zlib from 'node:zlib'
import type { ForwardScanOptions, ForwardScanSummary } from './jsonl-tail-scanner.js'

const LF = 0x0a
const CR = 0x0d
const DEFAULT_CHUNK_BYTES = 256 * 1024
const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_SCANNED_BYTES = 16 * 1024 * 1024 * 1024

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

  if (!options.forceSubprocess && hasNativeZstdDecompress()) {
    const source = createReadStream(filePath, { highWaterMark: chunkSize })
    const decompressor = zlib.createZstdDecompress({ chunkSize })
    source.on('error', err => {
      decompressor.destroy(err)
    })
    source.pipe(decompressor)

    const cleanup = () => {
      source.unpipe(decompressor)
      if (!source.destroyed) source.destroy()
      if (!decompressor.destroyed) decompressor.destroy()
    }

    return await consumeJsonLineStream(decompressor, cleanup, { fileSize, mtimeMs, ino }, options)
  }

  // Fallback for older Node runtimes without built-in zstd: stream via `zstd -dc`.
  let child
  try {
    child = spawn('zstd', ['-dc', '--quiet', filePath], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return { fileSize, mtimeMs, ino, scannedBytes: 0, lastNewlineOffset: 0, reachedEnd: false }
  }

  const stdout = child.stdout
  let spawnError: NodeJS.ErrnoException | undefined
  child.on('error', err => {
    spawnError = err as NodeJS.ErrnoException
    stdout.destroy(err)
  })

  const cleanup = () => {
    if (!stdout.destroyed) stdout.destroy()
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill()
      } catch {
        // Ignore kill failures on already-exited subprocesses.
      }
    }
  }

  try {
    return await consumeJsonLineStream(stdout, cleanup, { fileSize, mtimeMs, ino }, options)
  } catch (err) {
    if (spawnError?.code === 'ENOENT') {
      // Neither native zstd nor `zstd` CLI is available — safely skip.
      return { fileSize, mtimeMs, ino, scannedBytes: 0, lastNewlineOffset: 0, reachedEnd: false }
    }
    throw err
  }
}
