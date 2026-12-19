import type { PaintedCanvasFrameInfo } from './screencast-canvas-renderer.js'

export interface H264EncodedChunkInput {
  readonly data: Uint8Array
  readonly isKeyframe: boolean
  readonly seq: number
  readonly deviceWidth: number
  readonly deviceHeight: number
}

export interface WebCodecsH264RendererOptions {
  readonly getCanvas: () => HTMLCanvasElement | null
  readonly getFallbackDimensions: () => { readonly width: number; readonly height: number }
  readonly onFramePainted?: ((info: PaintedCanvasFrameInfo) => void) | undefined
  readonly onChunkSkipped?: ((seq: number) => void) | undefined
  readonly onFatalError?: ((error: Error) => void) | undefined
  readonly onStallTimeout?: ((reason: string) => void) | undefined
  readonly stallTimeoutMs?: number | undefined
}

export interface WebCodecsH264Renderer {
  enqueueChunk(chunk: H264EncodedChunkInput): boolean
  armStartupWatchdog(timeoutMs?: number): void
  reset(): void
  dispose(): void
}

export const DEFAULT_H264_CODEC = 'avc1.42E01F'
export const DEFAULT_H264_STALL_TIMEOUT_MS = 2000
const MAX_DECODE_QUEUE_SIZE = 3
const FRAME_TIMESTAMP_STEP_US = 33_333

interface MinimalVideoFrame {
  readonly displayWidth?: number
  readonly displayHeight?: number
  readonly codedWidth?: number
  readonly codedHeight?: number
  readonly timestamp?: number
  close(): void
}

interface MinimalVideoDecoder {
  readonly state: string
  readonly decodeQueueSize?: number
  configure(config: {
    readonly codec: string
    readonly hardwareAcceleration?: 'no-preference' | 'prefer-hardware' | 'prefer-software'
    readonly optimizeForLatency?: boolean
  }): void
  decode(chunk: unknown): void
  reset?(): void
  close(): void
}

type VideoDecoderCtor = new(init: {
  readonly output: (frame: MinimalVideoFrame) => void
  readonly error: (error: unknown) => void
}) => MinimalVideoDecoder

type EncodedVideoChunkCtor = new(init: {
  readonly type: 'key' | 'delta'
  readonly timestamp: number
  readonly data: BufferSource
}) => unknown

function getVideoDecoderCtor(): VideoDecoderCtor | undefined {
  const ctor = (globalThis as Record<string, unknown>).VideoDecoder
  return typeof ctor === 'function' ? (ctor as VideoDecoderCtor) : undefined
}

function getEncodedVideoChunkCtor(): EncodedVideoChunkCtor | undefined {
  const ctor = (globalThis as Record<string, unknown>).EncodedVideoChunk
  return typeof ctor === 'function' ? (ctor as EncodedVideoChunkCtor) : undefined
}

/** Check whether browser-native WebCodecs `VideoDecoder` + `EncodedVideoChunk` are available. */
export function isWebCodecsH264Supported(): boolean {
  return Boolean(getVideoDecoderCtor() && getEncodedVideoChunkCtor())
}

/**
 * Scan an Annex-B H.264 buffer for an SPS NAL unit (type 7) and derive `avc1.PPCCLL`.
 * Falls back to `undefined` if no valid SPS is present in the buffer.
 */
export function deriveAvcCodecFromAnnexB(bytes: Uint8Array): string | undefined {
  const len = bytes.byteLength
  let i = 0
  while (i + 3 < len) {
    let startCodeLen = 0
    if (bytes[i] === 0x00 && bytes[i + 1] === 0x00) {
      if (bytes[i + 2] === 0x01) {
        startCodeLen = 3
      } else if (i + 3 < len && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x01) {
        startCodeLen = 4
      }
    }
    if (startCodeLen > 0) {
      const nalStart = i + startCodeLen
      if (nalStart + 3 < len && (bytes[nalStart]! & 0x1f) === 7) {
        const profile = bytes[nalStart + 1]!.toString(16).padStart(2, '0').toUpperCase()
        const compat = bytes[nalStart + 2]!.toString(16).padStart(2, '0').toUpperCase()
        const level = bytes[nalStart + 3]!.toString(16).padStart(2, '0').toUpperCase()
        return `avc1.${profile}${compat}${level}`
      }
      i = nalStart + 1
      continue
    }
    i += 1
  }
  return undefined
}

/**
 * Zero-React-re-render WebCodecs hardware H.264 decoder & canvas painter:
 * - Waits for first IDR keyframe before feeding delta frames
 * - Derives exact `avc1.PPCCLL` codec string from SPS NAL bytes (default `avc1.42E01F`)
 * - Configures `VideoDecoder` with `hardwareAcceleration: 'prefer-hardware'` & `optimizeForLatency: true`
 * - Guards `canvas.width`/`canvas.height` mutations strictly on dimension changes
 * - Always closes every `VideoFrame` in a `finally` block (zero GPU memory leaks)
 * - Triggers `onFatalError` on unsupported browser or decode failure for seamless Binary JPEG fallback
 */
export function createWebCodecsH264Renderer(
  options: WebCodecsH264RendererOptions,
): WebCodecsH264Renderer {
  let cachedCanvas: HTMLCanvasElement | null = null
  let cachedCtx: CanvasRenderingContext2D | null = null
  let decoder: MinimalVideoDecoder | null = null
  let configuredCodec: string | undefined
  let waitingForKeyframe = true
  let nextTimestampUs = 0
  let disposed = false
  let fatalReported = false
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const defaultStallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_H264_STALL_TIMEOUT_MS
  const frameMetaByTs = new Map<number, {
    readonly seq: number
    readonly deviceWidth: number
    readonly deviceHeight: number
  }>()

  const clearStallTimer = () => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer)
      stallTimer = undefined
    }
  }

  const armStallTimer = (reason: string, timeoutMs = defaultStallTimeoutMs) => {
    if (disposed || fatalReported || timeoutMs <= 0 || stallTimer !== undefined) return
    stallTimer = setTimeout(() => {
      stallTimer = undefined
      if (disposed || fatalReported) return
      fatalReported = true
      closeDecoder()
      if (options.onStallTimeout) {
        options.onStallTimeout(reason)
      } else {
        options.onFatalError?.(new Error(reason))
      }
    }, timeoutMs)
  }

  const resolveContext = (canvas: HTMLCanvasElement): CanvasRenderingContext2D | null => {
    if (cachedCanvas === canvas && cachedCtx) return cachedCtx
    cachedCanvas = canvas
    cachedCtx = canvas.getContext('2d', { alpha: false, desynchronized: true }) ?? canvas.getContext('2d')
    return cachedCtx
  }

  const closeDecoder = () => {
    clearStallTimer()
    const active = decoder
    decoder = null
    configuredCodec = undefined
    waitingForKeyframe = true
    frameMetaByTs.clear()
    if (!active) return
    try {
      if (active.state !== 'closed') {
        active.close()
      }
    } catch { /* ignore */ }
  }

  const reportFatal = (rawError: unknown) => {
    if (disposed || fatalReported) return
    fatalReported = true
    closeDecoder()
    const error = rawError instanceof Error ? rawError : new Error(String(rawError || 'WebCodecs H.264 decode error'))
    options.onFatalError?.(error)
  }

  const handleDecodedFrame = (videoFrame: MinimalVideoFrame) => {
    try {
      if (disposed) return
      const canvas = options.getCanvas()
      if (!canvas) return
      const ctx2d = resolveContext(canvas)
      if (!ctx2d) return

      const ts = typeof videoFrame.timestamp === 'number' ? videoFrame.timestamp : -1
      const meta = frameMetaByTs.get(ts)
      if (meta) frameMetaByTs.delete(ts)

      const fallback = options.getFallbackDimensions()
      const frameW = videoFrame.displayWidth || videoFrame.codedWidth || 0
      const frameH = videoFrame.displayHeight || videoFrame.codedHeight || 0
      const drawWidth = frameW > 0
        ? frameW
        : meta && meta.deviceWidth > 0
        ? meta.deviceWidth
        : fallback.width
      const drawHeight = frameH > 0
        ? frameH
        : meta && meta.deviceHeight > 0
        ? meta.deviceHeight
        : fallback.height

      if (canvas.width !== drawWidth) canvas.width = drawWidth
      if (canvas.height !== drawHeight) canvas.height = drawHeight
      ctx2d.drawImage(videoFrame as unknown as CanvasImageSource, 0, 0, drawWidth, drawHeight)
      clearStallTimer()

      options.onFramePainted?.({
        seq: meta?.seq ?? 0,
        drawWidth,
        drawHeight,
        deviceWidth: meta?.deviceWidth ?? drawWidth,
        deviceHeight: meta?.deviceHeight ?? drawHeight,
      })
    } catch (err) {
      reportFatal(err)
    } finally {
      try {
        videoFrame.close()
      } catch { /* ignore */ }
    }
  }

  const ensureDecoderConfigured = (codec: string): boolean => {
    const DecoderCtor = getVideoDecoderCtor()
    if (!DecoderCtor) {
      reportFatal(new Error('WebCodecs VideoDecoder is not supported in this browser'))
      return false
    }
    if (decoder && decoder.state !== 'closed' && configuredCodec === codec) {
      return true
    }
    closeDecoder()
    try {
      const next = new DecoderCtor({
        output: handleDecodedFrame,
        error: err => reportFatal(err),
      })
      next.configure({
        codec,
        hardwareAcceleration: 'prefer-hardware',
        optimizeForLatency: true,
      })
      decoder = next
      configuredCodec = codec
      return true
    } catch (err) {
      reportFatal(err)
      return false
    }
  }

  return {
    enqueueChunk(chunk) {
      if (disposed || fatalReported) return false
      const ChunkCtor = getEncodedVideoChunkCtor()
      if (!ChunkCtor || !getVideoDecoderCtor()) {
        reportFatal(new Error('WebCodecs VideoDecoder is not supported in this browser'))
        return false
      }

      if (waitingForKeyframe && !chunk.isKeyframe) {
        // Ignore leading delta frames until the first IDR keyframe arrives, while unblocking server ack.
        options.onChunkSkipped?.(chunk.seq)
        return false
      }

      if (chunk.isKeyframe) {
        const nextCodec = deriveAvcCodecFromAnnexB(chunk.data) ?? configuredCodec ?? DEFAULT_H264_CODEC
        if (!ensureDecoderConfigured(nextCodec)) {
          return false
        }
        waitingForKeyframe = false
      }

      const active = decoder
      if (!active || active.state !== 'configured') {
        waitingForKeyframe = true
        options.onChunkSkipped?.(chunk.seq)
        return false
      }

      if (
        !chunk.isKeyframe && typeof active.decodeQueueSize === 'number'
        && active.decodeQueueSize > MAX_DECODE_QUEUE_SIZE
      ) {
        // Drop queued delta frame under decoder backpressure and wait for next keyframe so latency stays minimal.
        waitingForKeyframe = true
        options.onChunkSkipped?.(chunk.seq)
        return false
      }

      const timestamp = nextTimestampUs
      nextTimestampUs += FRAME_TIMESTAMP_STEP_US
      if (frameMetaByTs.size > 32) {
        const oldestKey = frameMetaByTs.keys().next().value
        if (oldestKey !== undefined) frameMetaByTs.delete(oldestKey)
      }
      frameMetaByTs.set(timestamp, {
        seq: chunk.seq,
        deviceWidth: chunk.deviceWidth,
        deviceHeight: chunk.deviceHeight,
      })

      try {
        const encoded = new ChunkCtor({
          type: chunk.isKeyframe ? 'key' : 'delta',
          timestamp,
          data: chunk.data as unknown as BufferSource,
        })
        active.decode(encoded)
        armStallTimer('h264-decode-stall')
        return true
      } catch (err) {
        frameMetaByTs.delete(timestamp)
        reportFatal(err)
        return false
      }
    },
    armStartupWatchdog(timeoutMs?: number) {
      if (disposed || fatalReported) return
      clearStallTimer()
      armStallTimer('h264-stall-timeout', timeoutMs ?? defaultStallTimeoutMs)
    },
    reset() {
      fatalReported = false
      closeDecoder()
    },
    dispose() {
      disposed = true
      closeDecoder()
      cachedCanvas = null
      cachedCtx = null
    },
  }
}
