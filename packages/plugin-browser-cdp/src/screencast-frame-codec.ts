import type { ResolvedStreamQuality, ScreencastFramePayload, StreamQualityMode } from './types.js'

export type { ResolvedStreamQuality, StreamQualityMode }

/**
 * Compact 16-byte little-endian binary wire header for live CDP screencast & video WS frames:
 *
 *   [0..2]   ASCII magic 'C', 'X', 'B' (0x43, 0x58, 0x42)
 *   [3]      protocol version (1)
 *   [4..7]   uint32 LE sequence number (`seq`)
 *   [8..9]   uint16 LE CSS viewport width (`deviceWidth`)
 *   [10..11] uint16 LE CSS viewport height (`deviceHeight`)
 *   [12]     uint8 frame type (1 = Binary Image frame, 2 = Binary H.264 Annex-B Access Unit)
 *   [13]     uint8 flags:
 *              - for type=1 (Image): mime code (0 or 1 = image/jpeg, 2 = image/webp, 3 = image/png)
 *              - for type=2 (H.264): bit 0 (0x01) = isKeyframe (1 = IDR keyframe, 0 = delta frame)
 *   [14..15] uint16 LE pageScaleFactor * 100
 *   [16..N]  raw payload bytes (zero base64 inflation, zero JSON overhead)
 */
export const SCREENCAST_BINARY_HEADER_BYTES = 16
export const SCREENCAST_BINARY_VERSION = 1

export const SCREENCAST_BINARY_FRAME_TYPE_IMAGE = 1
export const SCREENCAST_BINARY_FRAME_TYPE_H264 = 2
export const SCREENCAST_H264_FLAG_KEYFRAME = 0x01

export const STREAM_MAX_DPR = 1.5
export const STREAM_JPEG_QUALITY = 64

export type BrowserStreamQualityPreset = ResolvedStreamQuality

export const DEFAULT_STREAM_QUALITY_MODE: StreamQualityMode = 'auto'
export const DEFAULT_RESOLVED_STREAM_QUALITY: ResolvedStreamQuality = 'balanced'

export interface StreamQualityConfig {
  readonly preset: ResolvedStreamQuality
  readonly maxDpr: number
  readonly jpegQuality: number
  readonly h264BitrateKbps: number
}

export const STREAM_QUALITY_PRESETS: Readonly<Record<ResolvedStreamQuality, StreamQualityConfig>> = {
  smooth: { preset: 'smooth', maxDpr: 1.0, jpegQuality: 50, h264BitrateKbps: 2000 },
  balanced: { preset: 'balanced', maxDpr: STREAM_MAX_DPR, jpegQuality: STREAM_JPEG_QUALITY, h264BitrateKbps: 4000 },
  sharp: { preset: 'sharp', maxDpr: 2.0, jpegQuality: 80, h264BitrateKbps: 8000 },
}

export function parseStreamQualityPreset(raw: unknown): ResolvedStreamQuality | undefined {
  if (raw === 'smooth' || raw === 'balanced' || raw === 'sharp') return raw
  return undefined
}

export function parseStreamQualityMode(raw: unknown): StreamQualityMode | undefined {
  if (raw === 'auto') return 'auto'
  return parseStreamQualityPreset(raw)
}

export function getStreamQualityConfig(
  preset: ResolvedStreamQuality = DEFAULT_RESOLVED_STREAM_QUALITY,
): StreamQualityConfig {
  return STREAM_QUALITY_PRESETS[preset] ?? STREAM_QUALITY_PRESETS.balanced
}

const MAGIC_0 = 0x43 // 'C'
const MAGIC_1 = 0x58 // 'X'
const MAGIC_2 = 0x42 // 'B'

const MIME_CODE_JPEG = 1
const MIME_CODE_WEBP = 2
const MIME_CODE_PNG = 3

export type ScreencastImageFormat = ScreencastFramePayload['format']

export interface DecodedBinaryScreencastFrame {
  readonly frameType: typeof SCREENCAST_BINARY_FRAME_TYPE_IMAGE
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly format: ScreencastImageFormat
  readonly mimeType: string
  readonly pageScaleFactor: number
  readonly imageBytes: Uint8Array
}

export interface BinaryH264FrameInput {
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly pageScaleFactor?: number | undefined
  readonly isKeyframe: boolean
  readonly data: Uint8Array
}

export interface DecodedBinaryH264Frame {
  readonly frameType: typeof SCREENCAST_BINARY_FRAME_TYPE_H264
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly pageScaleFactor: number
  readonly isKeyframe: boolean
  readonly flags: number
  readonly data: Uint8Array
}

export type DecodedBinaryStreamPacket =
  | ({ readonly kind: 'image' } & DecodedBinaryScreencastFrame)
  | ({ readonly kind: 'h264' } & DecodedBinaryH264Frame)

export function clampRawClientDpr(dpr: number): number {
  if (!Number.isFinite(dpr)) return 1
  return Math.max(1, Math.min(3, Math.round(dpr * 100) / 100))
}

export function clampStreamDpr(dpr: number, preset: ResolvedStreamQuality = DEFAULT_RESOLVED_STREAM_QUALITY): number {
  if (!Number.isFinite(dpr)) return 1
  const maxDpr = getStreamQualityConfig(preset).maxDpr
  return Math.max(1, Math.min(maxDpr, Math.round(dpr * 100) / 100))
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
  if (code === 0 || code === MIME_CODE_JPEG) return 'jpeg'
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

function writeCommonHeader(
  packet: Uint8Array,
  view: DataView,
  input: {
    readonly seq: number
    readonly deviceWidth: number
    readonly deviceHeight: number
    readonly frameType: number
    readonly flags: number
    readonly pageScaleFactor?: number | undefined
  },
): void {
  packet[0] = MAGIC_0
  packet[1] = MAGIC_1
  packet[2] = MAGIC_2
  packet[3] = SCREENCAST_BINARY_VERSION
  view.setUint32(4, Math.max(0, Math.trunc(input.seq)) >>> 0, true)
  view.setUint16(8, Math.max(0, Math.min(65_535, Math.round(input.deviceWidth))), true)
  view.setUint16(10, Math.max(0, Math.min(65_535, Math.round(input.deviceHeight))), true)
  packet[12] = input.frameType & 0xff
  packet[13] = input.flags & 0xff
  const rawScale = input.pageScaleFactor ?? 1
  const scaled = Number.isFinite(rawScale) && rawScale > 0
    ? Math.max(1, Math.min(65_535, Math.round(rawScale * 100)))
    : 100
  view.setUint16(14, scaled, true)
}

export function encodeBinaryScreencastFrame(
  frame: Pick<ScreencastFramePayload, 'data' | 'format' | 'deviceWidth' | 'deviceHeight' | 'pageScaleFactor' | 'seq'>,
): Uint8Array {
  const imageBytes = decodeBase64ToBytes(frame.data)
  const packet = new Uint8Array(SCREENCAST_BINARY_HEADER_BYTES + imageBytes.byteLength)
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)

  writeCommonHeader(packet, view, {
    seq: frame.seq,
    deviceWidth: frame.deviceWidth,
    deviceHeight: frame.deviceHeight,
    frameType: SCREENCAST_BINARY_FRAME_TYPE_IMAGE,
    flags: formatToMimeCode(frame.format),
    pageScaleFactor: frame.pageScaleFactor,
  })
  packet.set(imageBytes, SCREENCAST_BINARY_HEADER_BYTES)
  return packet
}

export function encodeBinaryH264Frame(frame: BinaryH264FrameInput): Uint8Array {
  const packet = new Uint8Array(SCREENCAST_BINARY_HEADER_BYTES + frame.data.byteLength)
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)

  writeCommonHeader(packet, view, {
    seq: frame.seq,
    deviceWidth: frame.deviceWidth,
    deviceHeight: frame.deviceHeight,
    frameType: SCREENCAST_BINARY_FRAME_TYPE_H264,
    flags: frame.isKeyframe ? SCREENCAST_H264_FLAG_KEYFRAME : 0,
    pageScaleFactor: frame.pageScaleFactor,
  })
  packet.set(frame.data, SCREENCAST_BINARY_HEADER_BYTES)
  return packet
}

export function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]'
}

function toUint8Array(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  return isArrayBufferLike(input)
    ? new Uint8Array(input)
    : new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
}

export function decodeBinaryStreamPacket(
  input: ArrayBuffer | ArrayBufferView,
): DecodedBinaryStreamPacket | undefined {
  const bytes = toUint8Array(input)
  if (bytes.byteLength <= SCREENCAST_BINARY_HEADER_BYTES) return undefined
  if (
    bytes[0] !== MAGIC_0
    || bytes[1] !== MAGIC_1
    || bytes[2] !== MAGIC_2
    || bytes[3] !== SCREENCAST_BINARY_VERSION
  ) {
    return undefined
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, SCREENCAST_BINARY_HEADER_BYTES)
  const seq = view.getUint32(4, true)
  const deviceWidth = view.getUint16(8, true)
  const deviceHeight = view.getUint16(10, true)
  const frameType = bytes[12]!
  const flags = bytes[13]!
  const scaleRaw = view.getUint16(14, true)
  const pageScaleFactor = scaleRaw > 0 ? scaleRaw / 100 : 1
  const payload = bytes.subarray(SCREENCAST_BINARY_HEADER_BYTES)

  if (frameType === SCREENCAST_BINARY_FRAME_TYPE_IMAGE) {
    const format = mimeCodeToFormat(flags)
    if (!format) return undefined
    return {
      kind: 'image',
      frameType: SCREENCAST_BINARY_FRAME_TYPE_IMAGE,
      seq,
      deviceWidth,
      deviceHeight,
      format,
      mimeType: mimeTypeForScreencastFormat(format),
      pageScaleFactor,
      imageBytes: payload,
    }
  }

  if (frameType === SCREENCAST_BINARY_FRAME_TYPE_H264) {
    return {
      kind: 'h264',
      frameType: SCREENCAST_BINARY_FRAME_TYPE_H264,
      seq,
      deviceWidth,
      deviceHeight,
      pageScaleFactor,
      isKeyframe: (flags & SCREENCAST_H264_FLAG_KEYFRAME) !== 0,
      flags,
      data: payload,
    }
  }

  return undefined
}

export function decodeBinaryScreencastFrame(
  input: ArrayBuffer | ArrayBufferView,
): DecodedBinaryScreencastFrame | undefined {
  const decoded = decodeBinaryStreamPacket(input)
  if (!decoded || decoded.kind !== 'image') return undefined
  return {
    frameType: decoded.frameType,
    seq: decoded.seq,
    deviceWidth: decoded.deviceWidth,
    deviceHeight: decoded.deviceHeight,
    format: decoded.format,
    mimeType: decoded.mimeType,
    pageScaleFactor: decoded.pageScaleFactor,
    imageBytes: decoded.imageBytes,
  }
}

export function decodeBinaryH264Frame(
  input: ArrayBuffer | ArrayBufferView,
): DecodedBinaryH264Frame | undefined {
  const decoded = decodeBinaryStreamPacket(input)
  if (!decoded || decoded.kind !== 'h264') return undefined
  return {
    frameType: decoded.frameType,
    seq: decoded.seq,
    deviceWidth: decoded.deviceWidth,
    deviceHeight: decoded.deviceHeight,
    pageScaleFactor: decoded.pageScaleFactor,
    isKeyframe: decoded.isKeyframe,
    flags: decoded.flags,
    data: decoded.data,
  }
}
