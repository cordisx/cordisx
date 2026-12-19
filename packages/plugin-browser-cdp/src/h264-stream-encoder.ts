import { type ChildProcess, execFile, spawn } from 'node:child_process'
import {
  AnnexBAccessUnitSplitter,
  type AnnexBNalUnit,
  deriveAvcCodecFromSps,
  findNextAnnexBStartCode,
  type JpegPixelDimensions,
  parseAnnexBNalUnits,
  type ParsedH264AccessUnit,
  parseJpegDimensions,
} from './h264-annexb-parser.js'
import type { ScreencastFramePayload } from './types.js'

export {
  AnnexBAccessUnitSplitter,
  type AnnexBNalUnit,
  deriveAvcCodecFromSps,
  findNextAnnexBStartCode,
  type JpegPixelDimensions,
  parseAnnexBNalUnits,
  type ParsedH264AccessUnit,
  parseJpegDimensions,
}

export type H264EncoderKind = 'h264_videotoolbox' | 'libx264'

export interface H264EncoderCapabilities {
  readonly available: boolean
  readonly ffmpegPath?: string | undefined
  readonly encoder?: H264EncoderKind | undefined
  readonly fallbackEncoder?: H264EncoderKind | undefined
  readonly reason?: string | undefined
}

export interface EncodedH264StreamChunk extends ParsedH264AccessUnit {
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
  readonly pageScaleFactor: number
}

const MPJPEG_BOUNDARY = '--cordisx-frame'
const MPJPEG_TRAILER = Buffer.from(`\r\n${MPJPEG_BOUNDARY}\r\n`, 'ascii')

/**
 * Wrap a single JPEG frame into an explicit-length `multipart/x-mixed-replace` (`mpjpeg`) part.
 * Unlike `image2pipe`, `Content-Length` tells `ffmpeg` the exact byte end of every JPEG frame
 * immediately without waiting for the next SOI marker, cutting demuxer latency to 1 frame even
 * for tiny (<6KB) JPEGs.
 */
export function wrapMpjpegFrame(jpegBytes: Uint8Array, isFirstFrame: boolean): Buffer {
  const lead = isFirstFrame ? `${MPJPEG_BOUNDARY}\r\n` : ''
  const header = Buffer.from(
    `${lead}Content-Type: image/jpeg\r\nContent-Length: ${jpegBytes.byteLength}\r\n\r\n`,
    'ascii',
  )
  return Buffer.concat([header, jpegBytes, MPJPEG_TRAILER])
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
    'nobuffer',
    '-flags',
    'low_delay',
    '-probesize',
    '32',
    '-analyzeduration',
    '0',
    '-threads',
    '1',
    '-f',
    'mpjpeg',
    '-i',
    'pipe:0',
    '-fps_mode',
    'passthrough',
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
      '-prio_speed',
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
      '-bsf:v',
      'h264_metadata=aud=insert',
      '-fflags',
      '+flush_packets',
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
    'aud=1:repeat-headers=1:scenecut=0:threads=1',
    '-fflags',
    '+flush_packets',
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
        // Prefer libx264 (-preset ultrafast -tune zerolatency) for interactive damage-driven streams
        // because it has 0-frame encoder lookahead (~55ms first IDR), whereas VideoToolbox buffers
        // 5-8 frames internally (~250ms+). Keep h264_videotoolbox as fallback / hardware-only option.
        if (hasLibx264) {
          resolve({
            available: true,
            ffmpegPath,
            encoder: 'libx264',
            ...(platform === 'darwin' && hasVideoToolbox ? { fallbackEncoder: 'h264_videotoolbox' as const } : {}),
          })
          return
        }
        if (hasVideoToolbox) {
          resolve({ available: true, ffmpegPath, encoder: 'h264_videotoolbox' })
          return
        }
        resolve({ available: false, reason: 'No supported H.264 encoder (libx264/h264_videotoolbox) found in ffmpeg' })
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
  readonly idlePaceMs?: number | undefined
  readonly idleFlushMaxPushes?: number | undefined
  readonly stallWatchdogMs?: number | undefined
  readonly spawnFn?: ((command: string, args: readonly string[]) => ChildProcess) | undefined
}

const MAX_STDIN_BUFFERED_BYTES = 512 * 1024
const MAX_META_QUEUE_SIZE = 32
const DEFAULT_IDLE_FLUSH_MS = 40
const DEFAULT_STALL_WATCHDOG_MS = 2000

function defaultIdlePaceConfig(encoder: H264EncoderKind): { readonly maxPushes: number; readonly intervalMs: number } {
  // VideoToolbox buffers ~6-8 frames internally before emitting; libx264 zerolatency buffers ~1 frame.
  // Bounded idle pushes drain the latest frame + a trailing AUD delimiter, then stop at 0% idle CPU.
  return encoder === 'h264_videotoolbox'
    ? { maxPushes: 9, intervalMs: 8 }
    : { maxPushes: 3, intervalMs: 14 }
}

/**
 * Per-stream JPEG-to-H.264 low-latency transcoder backed by an isolated `ffmpeg` child process.
 * - Uses explicit-length `mpjpeg` framing + AUD NAL delimiters so >64KB IDR keyframes are never chopped
 * - Runs a bounded idle-flush pacer so even 1 single static damage frame flushes cleanly and stops at 0% CPU
 * - Detects true JPEG pixel dimensions via SOF0/SOF2 markers to safely restart on Retina mixed-DPR frames
 * - Guards against silent encoder stalls via a 2s watchdog and guarantees zero orphan `ffmpeg` processes
 */
export class H264StreamEncoder {
  private readonly ffmpegPath: string
  private activeEncoder: H264EncoderKind
  private readonly fallbackEncoder?: H264EncoderKind | undefined
  private bitrateKbps: number
  private readonly onChunk: (chunk: EncodedH264StreamChunk) => void
  private readonly onError?: ((error: Error) => void) | undefined
  private readonly idleFlushMs: number
  private readonly idlePaceMsOverride?: number | undefined
  private readonly idleFlushMaxPushesOverride?: number | undefined
  private readonly stallWatchdogMs: number
  private readonly spawnFn: (command: string, args: readonly string[]) => ChildProcess
  private child?: ChildProcess | undefined
  private readonly splitter = new AnnexBAccessUnitSplitter()
  private readonly metaQueue: QueuedFrameMeta[] = []
  private lastMeta: QueuedFrameMeta = { seq: 0, deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1 }
  private lastJpegBytes?: Buffer | undefined
  private wroteFirstMpjpegFrame = false
  private currentWidth = 0
  private currentHeight = 0
  private producedAnyChunk = false
  private idleFlushTimer?: NodeJS.Timeout | undefined
  private idlePaceTimer?: NodeJS.Timeout | undefined
  private stallWatchdogTimer?: NodeJS.Timeout | undefined
  private disposed = false

  constructor(options: H264StreamEncoderOptions) {
    this.ffmpegPath = options.ffmpegPath
    this.activeEncoder = options.encoder
    this.fallbackEncoder = options.fallbackEncoder
    this.bitrateKbps = options.bitrateKbps ?? 4000
    this.onChunk = options.onChunk
    this.onError = options.onError
    this.idleFlushMs = options.idleFlushMs ?? DEFAULT_IDLE_FLUSH_MS
    this.idlePaceMsOverride = options.idlePaceMs
    this.idleFlushMaxPushesOverride = options.idleFlushMaxPushes
    this.stallWatchdogMs = options.stallWatchdogMs ?? DEFAULT_STALL_WATCHDOG_MS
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

  private clearIdlePaceTimer(): void {
    if (this.idlePaceTimer) {
      clearTimeout(this.idlePaceTimer)
      this.idlePaceTimer = undefined
    }
  }

  private clearStallWatchdog(): void {
    if (this.stallWatchdogTimer) {
      clearTimeout(this.stallWatchdogTimer)
      this.stallWatchdogTimer = undefined
    }
  }

  private armStallWatchdog(child: ChildProcess): void {
    if (this.stallWatchdogMs <= 0 || this.stallWatchdogTimer || this.disposed) return
    this.stallWatchdogTimer = setTimeout(() => {
      this.stallWatchdogTimer = undefined
      if (this.disposed || this.child !== child) return
      // If hardware VideoToolbox stalled before producing a single chunk, fail over to libx264 once.
      if (!this.producedAnyChunk && this.fallbackEncoder && this.activeEncoder !== this.fallbackEncoder) {
        const pendingFrame = this.lastJpegBytes
        const pendingMeta = this.lastMeta
        this.activeEncoder = this.fallbackEncoder
        this.spawnChild()
        if (pendingFrame && this.child) {
          this.writeFrameToChild(this.child, pendingFrame, pendingMeta, true)
        }
        return
      }
      this.stopChild()
      this.onError?.(new Error(`ffmpeg (${this.activeEncoder}) stalled with 0 H.264 output frames`))
    }, this.stallWatchdogMs)
    this.stallWatchdogTimer.unref?.()
  }

  private emitAccessUnits(units: readonly ParsedH264AccessUnit[]): void {
    if (this.disposed || units.length === 0) return
    this.clearStallWatchdog()
    for (const unit of units) {
      this.producedAnyChunk = true
      const meta = this.metaQueue.shift() ?? { ...this.lastMeta, seq: 0 }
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
    this.clearIdlePaceTimer()
    this.clearStallWatchdog()
    const current = this.child
    this.child = undefined
    this.wroteFirstMpjpegFrame = false
    this.splitter.reset()
    this.metaQueue.length = 0
    if (current) {
      forceKillProcess(current)
    }
  }

  private scheduleIdlePace(child: ChildProcess, remainingPushes: number, intervalMs: number): void {
    this.clearIdlePaceTimer()
    if (this.disposed || this.child !== child || remainingPushes <= 0 || !this.lastJpegBytes) return
    this.idlePaceTimer = setTimeout(() => {
      this.idlePaceTimer = undefined
      if (this.disposed || this.child !== child || !this.lastJpegBytes) return
      const stdin = child.stdin
      if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableLength > MAX_STDIN_BUFFERED_BYTES) {
        return
      }
      const duplicateMeta: QueuedFrameMeta = {
        seq: 0,
        deviceWidth: this.lastMeta.deviceWidth,
        deviceHeight: this.lastMeta.deviceHeight,
        pageScaleFactor: this.lastMeta.pageScaleFactor,
      }
      if (this.metaQueue.length >= MAX_META_QUEUE_SIZE) {
        this.metaQueue.shift()
      }
      this.metaQueue.push(duplicateMeta)
      try {
        stdin.write(wrapMpjpegFrame(this.lastJpegBytes, !this.wroteFirstMpjpegFrame))
        this.wroteFirstMpjpegFrame = true
      } catch {
        return
      }
      if (remainingPushes > 1) {
        this.scheduleIdlePace(child, remainingPushes - 1, intervalMs)
      }
    }, intervalMs)
    this.idlePaceTimer.unref?.()
  }

  private writeFrameToChild(
    child: ChildProcess,
    jpegBytes: Buffer,
    meta: QueuedFrameMeta,
    armIdlePacer: boolean,
  ): boolean {
    const stdin = child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) return false
    if (stdin.writableLength > MAX_STDIN_BUFFERED_BYTES) {
      // Drop intermediate frame under heavy stdin backpressure so latency never queues up.
      return false
    }

    this.clearIdlePaceTimer()
    this.lastJpegBytes = jpegBytes
    this.lastMeta = meta
    if (this.metaQueue.length >= MAX_META_QUEUE_SIZE) {
      this.metaQueue.shift()
    }
    this.metaQueue.push(meta)

    try {
      stdin.write(wrapMpjpegFrame(jpegBytes, !this.wroteFirstMpjpegFrame))
      this.wroteFirstMpjpegFrame = true
    } catch {
      return false
    }

    this.armStallWatchdog(child)

    if (armIdlePacer) {
      const defaults = defaultIdlePaceConfig(this.activeEncoder)
      const maxPushes = this.idleFlushMaxPushesOverride ?? defaults.maxPushes
      const intervalMs = this.idlePaceMsOverride ?? defaults.intervalMs
      if (maxPushes > 0) {
        this.scheduleIdlePace(child, maxPushes, intervalMs)
      }
    }
    return true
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
      // Safety flush for trailing AU after stdout goes quiet (AUD delimiters flush real frames at 0ms).
      if (this.splitter.hasPendingData) {
        this.idleFlushTimer = setTimeout(() => {
          this.idleFlushTimer = undefined
          if (this.disposed || this.child !== child) return
          const flushed = this.splitter.flush()
          this.emitAccessUnits(flushed)
        }, this.idleFlushMs)
        this.idleFlushTimer.unref?.()
      }
    })
    child.once('error', err => {
      activeFfmpegChildren.delete(child)
      if (this.disposed || this.child !== child) return
      this.child = undefined
      this.clearIdlePaceTimer()
      this.clearStallWatchdog()
      this.onError?.(err)
    })
    child.once('exit', (code, signal) => {
      activeFfmpegChildren.delete(child)
      if (this.disposed || this.child !== child) return
      this.child = undefined
      this.clearIdleFlushTimer()
      this.clearIdlePaceTimer()
      this.clearStallWatchdog()
      // If hardware VideoToolbox failed before emitting any frame, transparently fall back to libx264 once.
      if (!this.producedAnyChunk && this.fallbackEncoder && this.activeEncoder !== this.fallbackEncoder) {
        const pendingFrame = this.lastJpegBytes
        const pendingMeta = this.lastMeta
        this.activeEncoder = this.fallbackEncoder
        this.spawnChild()
        if (pendingFrame && this.child) {
          this.writeFrameToChild(this.child, pendingFrame, pendingMeta, true)
        }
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
   * Feed a raw JPEG frame (base64 ScreencastFramePayload) into ffmpeg.
   * Parses actual JPEG pixel dimensions from SOF0/SOF2 markers so mixed-DPR Retina frames
   * (`captureScreenshot` 2x vs `startScreencast` 1.5x) cleanly restart ffmpeg instead of corrupting the pipe.
   */
  pushJpegFrame(
    frame: Pick<ScreencastFramePayload, 'data' | 'deviceWidth' | 'deviceHeight' | 'pageScaleFactor' | 'seq'>,
  ): boolean {
    if (this.disposed) return false
    const jpegBytes = Buffer.from(frame.data, 'base64')
    if (jpegBytes.byteLength === 0) return false

    const parsedDims = parseJpegDimensions(jpegBytes)
    const width = parsedDims?.width ?? Math.max(0, Math.round(frame.deviceWidth))
    const height = parsedDims?.height ?? Math.max(0, Math.round(frame.deviceHeight))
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
    if (!child) return false

    const meta: QueuedFrameMeta = {
      seq: frame.seq,
      deviceWidth: frame.deviceWidth,
      deviceHeight: frame.deviceHeight,
      pageScaleFactor: frame.pageScaleFactor || 1,
    }
    return this.writeFrameToChild(child, jpegBytes, meta, true)
  }

  /** Stop and terminate the underlying ffmpeg child process immediately (0 orphans). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lastJpegBytes = undefined
    this.stopChild()
  }
}
