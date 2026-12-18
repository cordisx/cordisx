import type { ScreencastFramePayload } from './types.js'

/**
 * Compact 16-byte little-endian binary wire header for live CDP screencast WS frames:
 *
 *   [0..2]  ASCII magic 'C', 'X', 'B' (0x43, 0x58, 0x42)
 *   [3]     protocol version (1)
 *   [4..7]  uint32 LE sequence number (`seq`)
 *   [8..9]  uint16 LE CSS viewport width (`deviceWidth`)
 *   [10..11] uint16 LE CSS viewport height (`deviceHeight`)
 *   [12]    uint8 mime code (1 = image/jpeg, 2 = image/webp, 3 = image/png)
 *   [13]    uint8 reserved flags (0)
 *   [14..15] uint16 LE pageScaleFactor * 100
 *   [16..N] raw encoded image bytes (zero base64 inflation, zero JSON overhead)
 */
export const SCREENCAST_BINARY_HEADER_BYTES = 16
export const SCREENCAST_BINARY_VERSION = 1

export const STREAM_MAX_DPR = 1.5
export const STREAM_JPEG_QUALITY = 64

const MAGIC_0 = 0x43 // 'C'
const MAGIC_1 = 0x58 // 'X'
const MAGIC_2 = 0x42 // 'B'

const MIME_CODE_JPEG = 1
const MIME_CODE_WEBP = 2
const MIME_CODE_PNG = 3

export type ScreencastImageFormat = ScreencastFramePayload['format']

export interface DecodedBinaryScreencastFrame {
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly format: ScreencastImageFormat
  readonly mimeType: string
  readonly pageScaleFactor: number
  readonly imageBytes: Uint8Array
}

export function clampStreamDpr(dpr: number): number {
  if (!Number.isFinite(dpr)) return 1
  return Math.max(1, Math.min(STREAM_MAX_DPR, Math.round(dpr * 100) / 100))
}

export function mimeTypeForScreencastFormat(format: ScreencastImageFormat): string {
  if (format === 'webp') return 'image/webp'
  if (format === 'png') return 'image/png'
  return 'image/jpeg'
}

function formatToMimeCode(format: ScreencastImageFormat): number {
  if (format === 'webp') return MIME_CODE_WEBP
  if (format === 'png') return MIME_CODE_PNG
  return MIME_CODE_JPEG
}

function mimeCodeToFormat(code: number): ScreencastImageFormat | undefined {
  if (code === MIME_CODE_JPEG) return 'jpeg'
  if (code === MIME_CODE_WEBP) return 'webp'
  if (code === MIME_CODE_PNG) return 'png'
  return undefined
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    const buf = Buffer.from(base64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function encodeBinaryScreencastFrame(
  frame: Pick<ScreencastFramePayload, 'data' | 'format' | 'deviceWidth' | 'deviceHeight' | 'pageScaleFactor' | 'seq'>,
): Uint8Array {
  const imageBytes = decodeBase64ToBytes(frame.data)
  const packet = new Uint8Array(SCREENCAST_BINARY_HEADER_BYTES + imageBytes.byteLength)
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)

  packet[0] = MAGIC_0
  packet[1] = MAGIC_1
  packet[2] = MAGIC_2
  packet[3] = SCREENCAST_BINARY_VERSION
  view.setUint32(4, Math.max(0, Math.trunc(frame.seq)) >>> 0, true)
  view.setUint16(8, Math.max(0, Math.min(65_535, Math.round(frame.deviceWidth))), true)
  view.setUint16(10, Math.max(0, Math.min(65_535, Math.round(frame.deviceHeight))), true)
  packet[12] = formatToMimeCode(frame.format)
  packet[13] = 0
  const scaled = Number.isFinite(frame.pageScaleFactor) && frame.pageScaleFactor > 0
    ? Math.max(1, Math.min(65_535, Math.round(frame.pageScaleFactor * 100)))
    : 100
  view.setUint16(14, scaled, true)
  packet.set(imageBytes, SCREENCAST_BINARY_HEADER_BYTES)
  return packet
}

export function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]'
}

export function decodeBinaryScreencastFrame(
  input: ArrayBuffer | ArrayBufferView,
): DecodedBinaryScreencastFrame | undefined {
  const bytes = isArrayBufferLike(input)
    ? new Uint8Array(input)
    : new Uint8Array(input.buffer, input.byteOffset, input.byteLength)

  if (bytes.byteLength <= SCREENCAST_BINARY_HEADER_BYTES) return undefined
  if (
    bytes[0] !== MAGIC_0
    || bytes[1] !== MAGIC_1
    || bytes[2] !== MAGIC_2
    || bytes[3] !== SCREENCAST_BINARY_VERSION
  ) {
    return undefined
  }
  const format = mimeCodeToFormat(bytes[12]!)
  if (!format) return undefined

  const view = new DataView(bytes.buffer, bytes.byteOffset, SCREENCAST_BINARY_HEADER_BYTES)
  const seq = view.getUint32(4, true)
  const deviceWidth = view.getUint16(8, true)
  const deviceHeight = view.getUint16(10, true)
  const scaleRaw = view.getUint16(14, true)
  const pageScaleFactor = scaleRaw > 0 ? scaleRaw / 100 : 1

  return {
    seq,
    deviceWidth,
    deviceHeight,
    format,
    mimeType: mimeTypeForScreencastFormat(format),
    pageScaleFactor,
    imageBytes: bytes.subarray(SCREENCAST_BINARY_HEADER_BYTES),
  }
}
