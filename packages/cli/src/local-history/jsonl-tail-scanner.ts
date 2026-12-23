import { open } from 'node:fs/promises'
import { readZstdHeadJsonLines, scanZstdJsonLinesBackward, scanZstdJsonLinesForward } from './zstd-jsonl-scanner.js'

export interface JsonLineWithOffsets {
  readonly record: Record<string, unknown>
  readonly startOffset: number
  readonly endOffset: number
}

export interface HeadScanOptions {
  readonly maxLines?: number
  readonly maxBytes?: number
  readonly maxLineBytes?: number
}

export interface ForwardScanOptions {
  /** Optional byte offset to resume scanning an appended plain `.jsonl` file from. */
  readonly startOffset?: number
  readonly chunkBytes?: number
  readonly maxLineBytes?: number
  readonly maxScannedBytes?: number
  /**
   * Optional raw-byte prefilter evaluated BEFORE UTF-8 decoding and JSON.parse.
   * Return false to skip heavy lines (tool outputs, world_state blobs, etc.) in O(1) memory.
   */
  readonly shouldIncludeRawLine?: (lineBuffer: Buffer) => boolean
  /**
   * Optional early-rejection predicate invoked on the leading prefix of a multi-chunk line
   * before accumulating `carry`. Returning true drops the rest of the line with zero copies.
   */
  readonly shouldSkipLinePrefix?: (prefixBuffer: Buffer) => boolean
  readonly onRecord: (item: JsonLineWithOffsets) => 'continue' | 'stop' | void
}

export interface ForwardScanSummary {
  readonly fileSize: number
  readonly mtimeMs: number
  readonly ino?: number
  readonly scannedBytes: number
  readonly lastNewlineOffset?: number
  readonly reachedEnd: boolean
}

export interface BackwardScanOptions {
  readonly beforeOffset?: number
  readonly chunkBytes?: number
  readonly maxLineBytes?: number
  readonly maxScannedBytes?: number
  readonly shouldSkipRawLine?: (lineBuffer: Buffer) => boolean
  readonly onRecord: (item: JsonLineWithOffsets) => 'continue' | 'stop'
}

export interface BackwardScanSummary {
  readonly fileSize: number
  readonly scannedFromOffset: number
  readonly stoppedAtOffset: number
  readonly reachedBeginning: boolean
}

const LF = 0x0a
const CR = 0x0d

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

/**
 * Reads a bounded prefix of a JSONL file using an explicit read-only file descriptor.
 * Never loads large files into memory.
 */
export async function readHeadJsonLines(
  filePath: string,
  options: HeadScanOptions = {},
): Promise<{ readonly fileSize: number; readonly records: readonly JsonLineWithOffsets[] }> {
  if (filePath.toLowerCase().endsWith('.zst')) {
    return await readZstdHeadJsonLines(filePath, options)
  }
  const maxLines = options.maxLines ?? 48
  const maxBytes = options.maxBytes ?? 512 * 1024
  const maxLineBytes = options.maxLineBytes ?? 4 * 1024 * 1024
  const chunkSize = Math.min(64 * 1024, maxBytes)

  const fh = await open(filePath, 'r')
  try {
    const stat = await fh.stat()
    const fileSize = stat.size
    const limitOffset = Math.min(fileSize, maxBytes)
    const records: JsonLineWithOffsets[] = []
    const scratch = Buffer.allocUnsafe(chunkSize)

    let pos = 0
    let carry: Buffer = Buffer.alloc(0)
    let carryStartOffset = 0
    let carryOversized = false

    while (pos < limitOffset && records.length < maxLines) {
      const toRead = Math.min(chunkSize, limitOffset - pos)
      const { bytesRead } = await fh.read(scratch, 0, toRead, pos)
      if (bytesRead <= 0) break
      const slice = scratch.subarray(0, bytesRead)

      let cursor = 0
      while (cursor < slice.length && records.length < maxLines) {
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
          if (full.length <= maxLineBytes) {
            const record = tryParseObject(full)
            if (record) {
              records.push({ record, startOffset: lineStartOffset, endOffset: lineEndOffset })
            }
          }
        }
        cursor = nl + 1
      }
      pos += bytesRead
    }

    if (pos >= fileSize && !carryOversized && carry.length > 0 && records.length < maxLines) {
      const record = tryParseObject(carry)
      if (record) {
        records.push({ record, startOffset: carryStartOffset, endOffset: fileSize })
      }
    }

    return { fileSize, records }
  } finally {
    await fh.close()
  }
}

/**
 * Scans a JSONL file from `beforeOffset` (default EOF) backwards toward byte 0 in fixed-size
 * byte chunks, keeping peak buffer memory strictly bounded (< chunkBytes + maxLineBytes) even
 * on multi-GB transcripts or transcripts containing multi-MB single-line payloads.
 */
export async function scanJsonLinesBackward(
  filePath: string,
  options: BackwardScanOptions,
): Promise<BackwardScanSummary> {
  if (filePath.toLowerCase().endsWith('.zst')) {
    return await scanZstdJsonLinesBackward(filePath, options)
  }
  const chunkBytes = options.chunkBytes ?? 512 * 1024
  const maxLineBytes = options.maxLineBytes ?? 8 * 1024 * 1024
  const maxScannedBytes = options.maxScannedBytes ?? 2 * 1024 * 1024 * 1024

  const fh = await open(filePath, 'r')
  try {
    const stat = await fh.stat()
    const fileSize = stat.size
    const initialEnd = options.beforeOffset !== undefined
      ? Math.max(0, Math.min(fileSize, Math.floor(options.beforeOffset)))
      : fileSize
    if (initialEnd <= 0) {
      return {
        fileSize,
        scannedFromOffset: 0,
        stoppedAtOffset: 0,
        reachedBeginning: true,
      }
    }

    const scratch = Buffer.allocUnsafe(Math.min(chunkBytes, initialEnd))
    let pos = initialEnd
    let scannedBytes = 0
    let carry: Buffer = Buffer.alloc(0)
    let carryEndOffset = initialEnd
    let carryOversized = false
    let stopped = false
    let lastProcessedStartOffset = initialEnd

    const emitLine = (lineBuf: Buffer, startOffset: number, endOffset: number): boolean => {
      lastProcessedStartOffset = startOffset
      const clean = trimCr(lineBuf)
      if (clean.length < 2) return false
      if (options.shouldSkipRawLine?.(clean) === true) return false
      const record = tryParseObject(clean)
      if (!record) return false
      return options.onRecord({ record, startOffset, endOffset }) === 'stop'
    }

    while (pos > 0 && !stopped && scannedBytes < maxScannedBytes) {
      const remainingBudget = maxScannedBytes - scannedBytes
      const toRead = Math.min(scratch.length, pos, remainingBudget)
      if (toRead <= 0) break
      const chunkStart = pos - toRead
      const { bytesRead } = await fh.read(scratch, 0, toRead, chunkStart)
      if (bytesRead <= 0) break
      const chunk = scratch.subarray(0, bytesRead)
      pos = chunkStart
      scannedBytes += bytesRead

      // Drop trailing newline right at initialEnd so empty trailing EOF newline doesn't produce an empty line.
      let searchEnd = chunk.length
      if (carry.length === 0 && !carryOversized && searchEnd > 0 && chunk[searchEnd - 1] === LF) {
        searchEnd -= 1
        carryEndOffset = chunkStart + searchEnd + 1
      }

      const lastNl = searchEnd > 0 ? chunk.lastIndexOf(LF, searchEnd - 1) : -1
      if (lastNl === -1) {
        const piece = chunk.subarray(0, searchEnd)
        if (!carryOversized) {
          if (carry.length + piece.length > maxLineBytes) {
            carry = Buffer.alloc(0)
            carryOversized = true
          } else {
            carry = carry.length === 0 ? Buffer.from(piece) : Buffer.concat([piece, carry])
          }
        }
        continue
      }

      // Complete the pending carry line using the suffix after `lastNl`.
      const suffix = chunk.subarray(lastNl + 1, searchEnd)
      const completedStart = chunkStart + lastNl + 1
      if (carryOversized) {
        carryOversized = false
        carry = Buffer.alloc(0)
        lastProcessedStartOffset = completedStart
      } else {
        const full = carry.length > 0 ? Buffer.concat([suffix, carry]) : suffix
        const endOff = carry.length > 0 ? carryEndOffset : chunkStart + searchEnd + 1
        carry = Buffer.alloc(0)
        if (full.length > 0 && full.length <= maxLineBytes) {
          if (emitLine(full, completedStart, endOff)) {
            stopped = true
            break
          }
        }
      }

      // Process complete lines inside `chunk(firstNl .. lastNl]` right-to-left (newest to oldest).
      // `chunk[0 .. firstNl]` is a partial prefix unless at BOF, so leave it for `carry` below.
      let lineRight = lastNl
      while (lineRight > 0) {
        const prevNl = chunk.lastIndexOf(LF, lineRight - 1)
        if (prevNl === -1) break
        const sliceStart = prevNl + 1
        const lineBuf = chunk.subarray(sliceStart, lineRight)
        const absStart = chunkStart + sliceStart
        const absEnd = chunkStart + lineRight + 1
        if (lineBuf.length <= maxLineBytes) {
          if (emitLine(lineBuf, absStart, absEnd)) {
            stopped = true
            break
          }
        } else {
          lastProcessedStartOffset = absStart
        }
        lineRight = prevNl
      }

      if (stopped) break

      // Remainder `chunk[0 .. firstNl]` becomes the new carry toward earlier chunks.
      const firstNl = chunk.indexOf(LF)
      if (firstNl > 0) {
        const prefix = chunk.subarray(0, firstNl)
        carryEndOffset = chunkStart + firstNl + 1
        if (prefix.length > maxLineBytes) {
          carry = Buffer.alloc(0)
          carryOversized = true
        } else {
          carry = Buffer.from(prefix)
          carryOversized = false
        }
      } else {
        // firstNl === 0 -> byte 0 of chunk was LF, so carry is empty ending at chunkStart + 1.
        carry = Buffer.alloc(0)
        carryOversized = false
        carryEndOffset = chunkStart + 1
      }
    }

    if (!stopped && pos === 0 && !carryOversized && carry.length > 0) {
      emitLine(carry, 0, carryEndOffset)
    }

    return {
      fileSize,
      scannedFromOffset: initialEnd,
      stoppedAtOffset: pos === 0 && !stopped ? 0 : lastProcessedStartOffset,
      reachedBeginning: pos === 0 && !stopped,
    }
  } finally {
    await fh.close()
  }
}

/**
 * Streams a JSONL file forward from byte 0 in fixed-size byte chunks with an optional raw-Buffer
 * prefilter (`shouldIncludeRawLine`) so lightweight outline scans skip multi-MB blobs without
 * decoding strings or parsing JSON.
 */
export async function scanJsonLinesForward(
  filePath: string,
  options: ForwardScanOptions,
): Promise<ForwardScanSummary> {
  if (filePath.toLowerCase().endsWith('.zst')) {
    return await scanZstdJsonLinesForward(filePath, options)
  }

  const chunkBytes = options.chunkBytes ?? 512 * 1024
  const maxLineBytes = options.maxLineBytes ?? 8 * 1024 * 1024
  const maxScannedBytes = options.maxScannedBytes ?? 16 * 1024 * 1024 * 1024

  const fh = await open(filePath, 'r')
  try {
    const stat = await fh.stat()
    const fileSize = stat.size
    const mtimeMs = stat.mtimeMs
    const ino = stat.ino
    const startPos =
      options.startOffset !== undefined && Number.isFinite(options.startOffset) && options.startOffset > 0
        ? Math.min(fileSize, Math.floor(options.startOffset))
        : 0
    if (fileSize <= 0 || startPos >= fileSize) {
      return {
        fileSize,
        mtimeMs,
        ino,
        scannedBytes: 0,
        lastNewlineOffset: startPos,
        reachedEnd: true,
      }
    }

    const scratch = Buffer.allocUnsafe(Math.min(chunkBytes, fileSize - startPos))
    let pos = startPos
    let scannedBytes = 0
    let lastNewlineOffset = startPos
    let carry: Buffer = Buffer.alloc(0)
    let carryStartOffset = startPos
    let carryOversized = false
    let stopped = false

    const emitLine = (lineBuf: Buffer, startOffset: number, endOffset: number): boolean => {
      const clean = trimCr(lineBuf)
      if (clean.length < 2) return false
      if (options.shouldIncludeRawLine && options.shouldIncludeRawLine(clean) !== true) return false
      const record = tryParseObject(clean)
      if (!record) return false
      return options.onRecord({ record, startOffset, endOffset }) === 'stop'
    }

    while (pos < fileSize && !stopped && scannedBytes < maxScannedBytes) {
      const remainingBudget = maxScannedBytes - scannedBytes
      const toRead = Math.min(scratch.length, fileSize - pos, remainingBudget)
      if (toRead <= 0) break
      const { bytesRead } = await fh.read(scratch, 0, toRead, pos)
      if (bytesRead <= 0) break
      const slice = scratch.subarray(0, bytesRead)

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

      pos += bytesRead
      scannedBytes += bytesRead
    }

    if (!stopped && pos >= fileSize && !carryOversized && carry.length > 0) {
      emitLine(carry, carryStartOffset, fileSize)
    }

    return {
      fileSize,
      mtimeMs,
      ino,
      scannedBytes,
      lastNewlineOffset,
      reachedEnd: !stopped && pos >= fileSize,
    }
  } finally {
    await fh.close()
  }
}
