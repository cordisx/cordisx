import { type ChildProcess, execFile, spawn } from 'node:child_process'
import type { ScreencastFramePayload } from './types.js'

export type H264EncoderKind = 'h264_videotoolbox' | 'libx264'

export interface H264EncoderCapabilities {
  readonly available: boolean
  readonly ffmpegPath?: string | undefined
  readonly encoder?: H264EncoderKind | undefined
  readonly fallbackEncoder?: H264EncoderKind | undefined
  readonly reason?: string | undefined
}

export interface AnnexBNalUnit {
  readonly startCodeLength: 3 | 4
  readonly nalType: number
  /** NAL unit bytes WITHOUT leading Annex-B start code. */
  readonly payload: Uint8Array
}

export interface ParsedH264AccessUnit {
  /** Complete Annex-B byte buffer (4-byte start codes; SPS+PPS prepended on IDR keyframes). */
  readonly data: Uint8Array
  readonly isKeyframe: boolean
  readonly codec?: string | undefined
  readonly nalTypes: readonly number[]
}

export interface EncodedH264StreamChunk extends ParsedH264AccessUnit {
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly pageScaleFactor: number
}

const START_CODE_4 = Uint8Array.from([0x00, 0x00, 0x00, 0x01])
const NAL_TYPE_NON_IDR = 1
const NAL_TYPE_IDR = 5
const NAL_TYPE_SEI = 6
const NAL_TYPE_SPS = 7
const NAL_TYPE_PPS = 8
const NAL_TYPE_AUD = 9

function isVclNal(nalType: number): boolean {
  return nalType === NAL_TYPE_NON_IDR || nalType === NAL_TYPE_IDR
}

/**
 * Derive an RFC 6381 `avc1.PPCCLL` WebCodecs codec string from a raw H.264 SPS NAL unit
 * (excluding the Annex-B start code). Returns `undefined` if bytes are too short or not an SPS.
 */
export function deriveAvcCodecFromSps(spsPayload: Uint8Array): string | undefined {
  if (spsPayload.byteLength < 4 || (spsPayload[0]! & 0x1f) !== NAL_TYPE_SPS) {
    return undefined
  }
  const profileIdc = spsPayload[1]!.toString(16).padStart(2, '0').toUpperCase()
  const constraintFlags = spsPayload[2]!.toString(16).padStart(2, '0').toUpperCase()
  const levelIdc = spsPayload[3]!.toString(16).padStart(2, '0').toUpperCase()
  return `avc1.${profileIdc}${constraintFlags}${levelIdc}`
}

/**
 * Find the byte offset and length (3 or 4) of the next Annex-B start code (`0x000001` or `0x00000001`)
 * starting at or after `fromIndex`.
 */
export function findNextAnnexBStartCode(
  bytes: Uint8Array,
  fromIndex = 0,
): { readonly index: number; readonly length: 3 | 4 } | undefined {
  const len = bytes.byteLength
  let i = Math.max(0, fromIndex)
  while (i + 2 < len) {
    if (bytes[i] === 0x00 && bytes[i + 1] === 0x00) {
      if (bytes[i + 2] === 0x01) {
        return { index: i, length: 3 }
      }
      if (i + 3 < len && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x01) {
        return { index: i, length: 4 }
      }
    }
    i += 1
  }
  return undefined
}

/** Parse a complete Annex-B byte buffer into individual NAL units (start codes stripped). */
export function parseAnnexBNalUnits(bytes: Uint8Array): readonly AnnexBNalUnit[] {
  const result: AnnexBNalUnit[] = []
  let current = findNextAnnexBStartCode(bytes, 0)
  while (current) {
    const nalStart = current.index + current.length
    const next = findNextAnnexBStartCode(bytes, nalStart)
    const nalEnd = next ? next.index : bytes.byteLength
    if (nalEnd > nalStart) {
      const payload = bytes.subarray(nalStart, nalEnd)
      result.push({
        startCodeLength: current.length,
        nalType: payload[0]! & 0x1f,
        payload,
      })
    }
    current = next
  }
  return result
}

function concatAnnexBNals(nals: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const nal of nals) {
    total += START_CODE_4.byteLength + nal.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const nal of nals) {
    out.set(START_CODE_4, offset)
    offset += START_CODE_4.byteLength
    out.set(nal, offset)
    offset += nal.byteLength
  }
  return out
}

function isFirstSliceOfPicture(nalPayload: Uint8Array): boolean {
  // In H.264 slice_header, first_mb_in_slice is ue(v). Value 0 encodes as a single leading '1' bit (0x80).
  return nalPayload.byteLength >= 2 && (nalPayload[1]! & 0x80) !== 0
}

/**
 * Streaming Annex-B H.264 Access Unit splitter.
 * - Handles arbitrary chunk splits across 3-byte and 4-byte start codes
 * - Caches latest SPS (7) and PPS (8) NALUs
 * - Prepends cached SPS+PPS to every IDR keyframe (5) that lacks them so late-joining
 *   or reset WebCodecs decoders can initialize immediately
 */
export class AnnexBAccessUnitSplitter {
  private pendingBytes = new Uint8Array(0)
  private currentAuNals: AnnexBNalUnit[] = []
  private currentAuHasVcl = false
  private latestSps?: Uint8Array | undefined
  private latestPps?: Uint8Array | undefined
  private latestCodec?: string | undefined

  get sps(): Uint8Array | undefined {
    return this.latestSps
  }

  get pps(): Uint8Array | undefined {
    return this.latestPps
  }

  get codec(): string | undefined {
    return this.latestCodec
  }

  private emitCurrentAu(out: ParsedH264AccessUnit[]): void {
    if (this.currentAuNals.length === 0 || !this.currentAuHasVcl) {
      return
    }
    const nals = this.currentAuNals
    this.currentAuNals = []
    this.currentAuHasVcl = false

    let hasIdr = false
    let hasSps = false
    let hasPps = false
    for (const nal of nals) {
      if (nal.nalType === NAL_TYPE_IDR) hasIdr = true
      else if (nal.nalType === NAL_TYPE_SPS) hasSps = true
      else if (nal.nalType === NAL_TYPE_PPS) hasPps = true
    }

    const orderedPayloads: Uint8Array[] = []
    const nalTypes: number[] = []
    if (hasIdr && (!hasSps || !hasPps) && this.latestSps && this.latestPps) {
      if (!hasSps) {
        orderedPayloads.push(this.latestSps)
        nalTypes.push(NAL_TYPE_SPS)
      }
      if (!hasPps) {
        orderedPayloads.push(this.latestPps)
        nalTypes.push(NAL_TYPE_PPS)
      }
    }
    for (const nal of nals) {
      orderedPayloads.push(nal.payload)
      nalTypes.push(nal.nalType)
    }

    out.push({
      data: concatAnnexBNals(orderedPayloads),
      isKeyframe: hasIdr,
      codec: this.latestCodec,
      nalTypes,
    })
  }

  private ingestNal(nal: AnnexBNalUnit, out: ParsedH264AccessUnit[]): void {
    const nalType = nal.nalType
    if (nalType === NAL_TYPE_SPS) {
      this.latestSps = Uint8Array.from(nal.payload)
      this.latestCodec = deriveAvcCodecFromSps(this.latestSps) ?? this.latestCodec
    } else if (nalType === NAL_TYPE_PPS) {
      this.latestPps = Uint8Array.from(nal.payload)
    }

    // Standard H.264 AU boundary detection:
    // If the active AU already contains a VCL slice and we hit a non-VCL delimiter/header (AUD/SPS/PPS/SEI)
    // or a new VCL slice whose first_mb_in_slice == 0, flush the completed AU first.
    if (this.currentAuHasVcl) {
      const startsNewAu = nalType === NAL_TYPE_AUD
        || nalType === NAL_TYPE_SPS
        || nalType === NAL_TYPE_PPS
        || nalType === NAL_TYPE_SEI
        || (isVclNal(nalType) && isFirstSliceOfPicture(nal.payload))
      if (startsNewAu) {
        this.emitCurrentAu(out)
      }
    }

    this.currentAuNals.push({
      startCodeLength: nal.startCodeLength,
      nalType,
      payload: Uint8Array.from(nal.payload),
    })
    if (isVclNal(nalType)) {
      this.currentAuHasVcl = true
    }
  }

  /** Push raw Annex-B bytes from ffmpeg stdout; returns any complete Access Units ready now. */
  push(chunk: Uint8Array): readonly ParsedH264AccessUnit[] {
    if (chunk.byteLength === 0) return []
    const combined = new Uint8Array(this.pendingBytes.byteLength + chunk.byteLength)
    combined.set(this.pendingBytes, 0)
    combined.set(chunk, this.pendingBytes.byteLength)

    const out: ParsedH264AccessUnit[] = []
    let current = findNextAnnexBStartCode(combined, 0)
    if (!current) {
      // Keep only the last 3 bytes in case a 4-byte start code straddles the chunk boundary.
      this.pendingBytes = combined.byteLength > 3 ? combined.subarray(combined.byteLength - 3) : combined
      return out
    }

    while (current) {
      const nalStart = current.index + current.length
      const next = findNextAnnexBStartCode(combined, nalStart)
      if (!next) {
        // Incomplete trailing NAL — keep from this start code onward for the next chunk or flush().
        this.pendingBytes = Uint8Array.from(combined.subarray(current.index))
        return out
      }
      if (next.index > nalStart) {
        const payload = combined.subarray(nalStart, next.index)
        this.ingestNal(
          {
            startCodeLength: current.length,
            nalType: payload[0]! & 0x1f,
            payload,
          },
          out,
        )
      }
      current = next
    }

    this.pendingBytes = new Uint8Array(0)
    return out
  }

  /**
   * Flush any buffered trailing NAL / Access Unit (e.g. after a brief idle pause on ffmpeg stdout
   * or at end-of-stream so the final frame of a burst is never left stuck in the buffer).
   */
  flush(): readonly ParsedH264AccessUnit[] {
    const out: ParsedH264AccessUnit[] = []
    if (this.pendingBytes.byteLength > 0) {
      const trailing = parseAnnexBNalUnits(this.pendingBytes)
      this.pendingBytes = new Uint8Array(0)
      for (const nal of trailing) {
        this.ingestNal(nal, out)
      }
    }
    this.emitCurrentAu(out)
    return out
  }

  reset(): void {
    this.pendingBytes = new Uint8Array(0)
    this.currentAuNals = []
    this.currentAuHasVcl = false
    this.latestSps = undefined
    this.latestPps = undefined
    this.latestCodec = undefined
  }
}

// ---------------------------------------------------------------------------
// Process lifecycle registry (guarantees ZERO orphan ffmpeg child processes)
// ---------------------------------------------------------------------------

const activeFfmpegChildren = new Set<ChildProcess>()
let exitHookRegistered = false

function ensureProcessExitCleanupRegistered(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    for (const child of activeFfmpegChildren) {
      try {
        child.kill('SIGKILL')
      } catch { /* ignore already dead */ }
    }
    activeFfmpegChildren.clear()
  })
}

export function getActiveH264EncoderProcessCount(): number {
  return activeFfmpegChildren.size
}

function forceKillProcess(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    activeFfmpegChildren.delete(child)
    return
  }
  try {
    child.stdin?.end()
  } catch { /* ignore */ }
  try {
    child.kill('SIGTERM')
  } catch {
    activeFfmpegChildren.delete(child)
    return
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch { /* ignore */ }
    }
    activeFfmpegChildren.delete(child)
  }, 800)
  killTimer.unref?.()
  child.once('exit', () => {
    clearTimeout(killTimer)
    activeFfmpegChildren.delete(child)
  })
}

// ---------------------------------------------------------------------------
// Capability detection (cached; overridable in tests)
// ---------------------------------------------------------------------------

let cachedCapabilities: H264EncoderCapabilities | undefined

export function resetH264EncoderCapabilitiesCache(): void {
  cachedCapabilities = undefined
}

export function buildFfmpegH264Args(encoder: H264EncoderKind, bitrateKbps = 4000): readonly string[] {
  const clampedKbps = Math.max(500, Math.min(20_000, Math.round(bitrateKbps)))
  const bitrateArg = `${clampedKbps}k`
  const inputArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-fflags',
    'nobuffer+flush_packets',
    '-flags',
    'low_delay',
    '-avioflags',
    'direct',
    '-probesize',
    '32',
    '-analyzeduration',
    '0',
    '-threads',
    '1',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    '-framerate',
    '30',
    '-i',
    'pipe:0',
    '-vf',
    'scale=trunc(iw/2)*2:trunc(ih/2)*2',
  ]
  if (encoder === 'h264_videotoolbox') {
    return [
      ...inputArgs,
      '-c:v',
      'h264_videotoolbox',
      '-realtime',
      'true',
      '-allow_sw',
      '1',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'baseline',
      '-bf',
      '0',
      '-g',
      '60',
      '-b:v',
      bitrateArg,
      '-flush_packets',
      '1',
      '-f',
      'h264',
      'pipe:1',
    ]
  }
  return [
    ...inputArgs,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-pix_fmt',
    'yuv420p',
    '-profile:v',
    'baseline',
    '-bf',
    '0',
    '-g',
    '60',
    '-b:v',
    bitrateArg,
    '-x264-params',
    'repeat-headers=1:scenecut=0',
    '-flush_packets',
    '1',
    '-f',
    'h264',
    'pipe:1',
  ]
}

export async function detectH264EncoderCapabilities(options: {
  readonly ffmpegPath?: string | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly forceRefresh?: boolean | undefined
  readonly execFileFn?: typeof execFile | undefined
} = {}): Promise<H264EncoderCapabilities> {
  if (!options.forceRefresh && !options.ffmpegPath && !options.execFileFn && cachedCapabilities) {
    return cachedCapabilities
  }
  const ffmpegPath = options.ffmpegPath ?? process.env.CORDISX_FFMPEG_PATH ?? 'ffmpeg'
  const platform = options.platform ?? process.platform
  const runExecFile = options.execFileFn ?? execFile

  const result = await new Promise<H264EncoderCapabilities>(resolve => {
    try {
      runExecFile(ffmpegPath, ['-hide_banner', '-encoders'], { timeout: 4000 }, (err, stdout) => {
        if (err) {
          resolve({ available: false, reason: err.message || 'ffmpeg unavailable' })
          return
        }
        const text = String(stdout ?? '')
        const hasVideoToolbox = /\bh264_videotoolbox\b/u.test(text)
        const hasLibx264 = /\blibx264\b/u.test(text)
        if (platform === 'darwin' && hasVideoToolbox) {
          resolve({
            available: true,
            ffmpegPath,
            encoder: 'h264_videotoolbox',
            ...(hasLibx264 ? { fallbackEncoder: 'libx264' as const } : {}),
          })
          return
        }
        if (hasLibx264) {
          resolve({ available: true, ffmpegPath, encoder: 'libx264' })
          return
        }
        if (hasVideoToolbox) {
          resolve({ available: true, ffmpegPath, encoder: 'h264_videotoolbox' })
          return
        }
        resolve({ available: false, reason: 'No supported H.264 encoder (h264_videotoolbox/libx264) found in ffmpeg' })
      })
    } catch (err) {
      resolve({ available: false, reason: err instanceof Error ? err.message : 'ffmpeg detection failed' })
    }
  })

  if (!options.ffmpegPath && !options.execFileFn) {
    cachedCapabilities = result
  }
  return result
}

// ---------------------------------------------------------------------------
// Per-stream ffmpeg H.264 encoder
// ---------------------------------------------------------------------------

interface QueuedFrameMeta {
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly pageScaleFactor: number
}

export interface H264StreamEncoderOptions {
  readonly ffmpegPath: string
  readonly encoder: H264EncoderKind
  readonly fallbackEncoder?: H264EncoderKind | undefined
  readonly bitrateKbps?: number | undefined
  readonly onChunk: (chunk: EncodedH264StreamChunk) => void
  readonly onError?: ((error: Error) => void) | undefined
  readonly idleFlushMs?: number | undefined
  readonly spawnFn?: ((command: string, args: readonly string[]) => ChildProcess) | undefined
}

const MAX_STDIN_BUFFERED_BYTES = 512 * 1024
const DEFAULT_IDLE_FLUSH_MS = 8

/**
 * Per-stream JPEG-to-H.264 low-latency transcoder backed by an isolated `ffmpeg` child process.
 * Automatically restarts on frame dimension changes, falls back from `h264_videotoolbox` to
 * `libx264` if hardware initialization fails, and guarantees zero orphan `ffmpeg` processes.
 */
export class H264StreamEncoder {
  private readonly ffmpegPath: string
  private activeEncoder: H264EncoderKind
  private readonly fallbackEncoder?: H264EncoderKind | undefined
  private bitrateKbps: number
  private readonly onChunk: (chunk: EncodedH264StreamChunk) => void
  private readonly onError?: ((error: Error) => void) | undefined
  private readonly idleFlushMs: number
  private readonly spawnFn: (command: string, args: readonly string[]) => ChildProcess
  private child?: ChildProcess | undefined
  private readonly splitter = new AnnexBAccessUnitSplitter()
  private readonly metaQueue: QueuedFrameMeta[] = []
  private lastMeta: QueuedFrameMeta = { seq: 0, deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1 }
  private currentWidth = 0
  private currentHeight = 0
  private producedAnyChunk = false
  private idleFlushTimer?: NodeJS.Timeout | undefined
  private disposed = false

  constructor(options: H264StreamEncoderOptions) {
    this.ffmpegPath = options.ffmpegPath
    this.activeEncoder = options.encoder
    this.fallbackEncoder = options.fallbackEncoder
    this.bitrateKbps = options.bitrateKbps ?? 4000
    this.onChunk = options.onChunk
    this.onError = options.onError
    this.idleFlushMs = options.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS
    this.spawnFn = options.spawnFn
      ?? ((cmd, args) => spawn(cmd, [...args], { stdio: ['pipe', 'pipe', 'pipe'], shell: false }))
    ensureProcessExitCleanupRegistered()
  }

  get encoder(): H264EncoderKind {
    return this.activeEncoder
  }

  setBitrateKbps(nextKbps: number): void {
    const clamped = Math.max(500, Math.min(20_000, Math.round(nextKbps)))
    if (clamped === this.bitrateKbps) return
    this.bitrateKbps = clamped
    if (this.child && !this.disposed) {
      this.spawnChild()
    }
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  private clearIdleFlushTimer(): void {
    if (this.idleFlushTimer) {
      clearTimeout(this.idleFlushTimer)
      this.idleFlushTimer = undefined
    }
  }

  private emitAccessUnits(units: readonly ParsedH264AccessUnit[]): void {
    if (this.disposed || units.length === 0) return
    for (const unit of units) {
      this.producedAnyChunk = true
      const meta = this.metaQueue.shift() ?? this.lastMeta
      this.onChunk({
        ...unit,
        seq: meta.seq,
        deviceWidth: meta.deviceWidth,
        deviceHeight: meta.deviceHeight,
        pageScaleFactor: meta.pageScaleFactor,
      })
    }
  }

  private stopChild(): void {
    this.clearIdleFlushTimer()
    const current = this.child
    this.child = undefined
    this.splitter.reset()
    this.metaQueue.length = 0
    if (current) {
      forceKillProcess(current)
    }
  }

  private spawnChild(): void {
    if (this.disposed) return
    this.stopChild()
    const args = buildFfmpegH264Args(this.activeEncoder, this.bitrateKbps)
    const child = this.spawnFn(this.ffmpegPath, args)
    this.child = child
    activeFfmpegChildren.add(child)

    let stderrTail = ''
    child.stdin?.on('error', () => {
      // Ignore EPIPE when ffmpeg shuts down between frames.
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderrTail = (stderrTail + text).slice(-1024)
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.disposed || this.child !== child) return
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      const units = this.splitter.push(bytes)
      this.emitAccessUnits(units)
      this.clearIdleFlushTimer()
      this.idleFlushTimer = setTimeout(() => {
        if (this.disposed || this.child !== child) return
        const flushed = this.splitter.flush()
        this.emitAccessUnits(flushed)
      }, this.idleFlushMs)
      this.idleFlushTimer.unref?.()
    })
    child.once('error', err => {
      activeFfmpegChildren.delete(child)
      if (this.disposed || this.child !== child) return
      this.child = undefined
      this.onError?.(err)
    })
    child.once('exit', (code, signal) => {
      activeFfmpegChildren.delete(child)
      if (this.disposed || this.child !== child) return
      this.child = undefined
      this.clearIdleFlushTimer()
      // If hardware VideoToolbox failed before emitting any frame, transparently fall back to libx264 once.
      if (!this.producedAnyChunk && this.fallbackEncoder && this.activeEncoder !== this.fallbackEncoder) {
        this.activeEncoder = this.fallbackEncoder
        this.spawnChild()
        return
      }
      if (code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
        this.onError?.(
          new Error(
            `ffmpeg (${this.activeEncoder}) exited unexpectedly (code=${String(code)}, signal=${
              String(signal)
            }): ${stderrTail.trim()}`,
          ),
        )
      }
    })
  }

  /**
   * Feed a raw JPEG frame (Buffer or base64 ScreencastFramePayload) into ffmpeg.
   * Restarts ffmpeg cleanly if frame viewport dimensions changed.
   */
  pushJpegFrame(
    frame: Pick<ScreencastFramePayload, 'data' | 'deviceWidth' | 'deviceHeight' | 'pageScaleFactor' | 'seq'>,
  ): boolean {
    if (this.disposed) return false
    const width = Math.max(0, Math.round(frame.deviceWidth))
    const height = Math.max(0, Math.round(frame.deviceHeight))
    const dimensionsChanged = this.child !== undefined
      && width > 0
      && height > 0
      && (width !== this.currentWidth || height !== this.currentHeight)

    if (!this.child || dimensionsChanged) {
      this.currentWidth = width
      this.currentHeight = height
      this.spawnChild()
    }

    const child = this.child
    const stdin = child?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) return false
    if (stdin.writableLength > MAX_STDIN_BUFFERED_BYTES) {
      // Drop intermediate frame under heavy stdin backpressure so latency never queues up.
      return false
    }

    const jpegBytes = Buffer.from(frame.data, 'base64')
    if (jpegBytes.byteLength === 0) return false
    const meta: QueuedFrameMeta = {
      seq: frame.seq,
      deviceWidth: frame.deviceWidth,
      deviceHeight: frame.deviceHeight,
      pageScaleFactor: frame.pageScaleFactor || 1,
    }
    this.lastMeta = meta
    if (this.metaQueue.length >= 8) {
      this.metaQueue.shift()
    }
    this.metaQueue.push(meta)

    try {
      stdin.write(jpegBytes)
      return true
    } catch {
      return false
    }
  }

  /** Stop and terminate the underlying ffmpeg child process immediately (0 orphans). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopChild()
  }
}
