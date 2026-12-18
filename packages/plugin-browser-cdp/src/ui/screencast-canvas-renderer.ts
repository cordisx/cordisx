export type CanvasFrameInput =
  | {
    readonly kind: 'binary'
    readonly bytes: Uint8Array
    readonly mimeType: string
    readonly seq: number
    readonly deviceWidth: number
    readonly deviceHeight: number
  }
  | {
    readonly kind: 'dataUrl'
    readonly dataUrl: string
    readonly seq: number
    readonly deviceWidth: number
    readonly deviceHeight: number
  }

export interface PaintedCanvasFrameInfo {
  readonly seq: number
  readonly drawWidth: number
  readonly drawHeight: number
  readonly deviceWidth: number
  readonly deviceHeight: number
}

export interface ScreencastCanvasRendererOptions {
  readonly getCanvas: () => HTMLCanvasElement | null
  readonly getFallbackDimensions: () => { readonly width: number; readonly height: number }
  readonly onFramePainted?: ((info: PaintedCanvasFrameInfo) => void) | undefined
}

export interface ScreencastCanvasRenderer {
  enqueueFrame(frame: CanvasFrameInput): void
  reset(): void
  dispose(): void
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function dataUrlToBlob(dataUrl: string): Blob | undefined {
  if (typeof Blob === 'undefined') return undefined
  const commaIdx = dataUrl.indexOf(',')
  if (commaIdx <= 0) return undefined
  const header = dataUrl.slice(0, commaIdx)
  const payload = dataUrl.slice(commaIdx + 1)
  const mimeMatch = /^data:([^;,]+)/iu.exec(header)
  const mimeType = mimeMatch?.[1] || 'image/jpeg'
  if (!/;base64$/iu.test(header)) return undefined
  try {
    const raw = typeof Buffer !== 'undefined' && typeof Buffer.from === 'function'
      ? Buffer.from(payload, 'base64')
      : Uint8Array.from(atob(payload), c => c.charCodeAt(0))
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    return new Blob([view as unknown as BlobPart], { type: mimeType })
  } catch {
    return undefined
  }
}

/**
 * Zero-React-re-render canvas frame pipeline:
 * - Caches `canvas.getContext('2d', { alpha: false, desynchronized: true })` per canvas element
 * - Decodes off-main-thread via `createImageBitmap(blob)` (with clean `new Image()` fallback)
 * - Uses a 1-slot `pendingFrame` drop-queue so newer frames overwrite stale queued ones without latency buildup
 * - Only mutates `canvas.width` / `canvas.height` when dimensions actually change
 * - Calls `bitmap.close()` immediately after `drawImage` to prevent GPU memory leaks
 */
export function createScreencastCanvasRenderer(
  options: ScreencastCanvasRendererOptions,
): ScreencastCanvasRenderer {
  let cachedCanvas: HTMLCanvasElement | null = null
  let cachedCtx: CanvasRenderingContext2D | null = null
  let decoding = false
  let pendingFrame: CanvasFrameInput | undefined
  let activeObjectUrl: string | undefined
  let generation = 0
  let disposed = false

  const revokeActiveObjectUrl = () => {
    if (!activeObjectUrl) return
    const url = activeObjectUrl
    activeObjectUrl = undefined
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url)
      }
    } catch { /* ignore */ }
  }

  const resolveContext = (canvas: HTMLCanvasElement): CanvasRenderingContext2D | null => {
    if (cachedCanvas === canvas && cachedCtx) return cachedCtx
    cachedCanvas = canvas
    cachedCtx = canvas.getContext('2d', { alpha: false, desynchronized: true }) ?? canvas.getContext('2d')
    return cachedCtx
  }

  const paintToCanvas = (
    source: CanvasImageSource,
    naturalWidth: number,
    naturalHeight: number,
    frame: CanvasFrameInput,
  ): boolean => {
    const canvas = options.getCanvas()
    if (!canvas) return false
    const ctx2d = resolveContext(canvas)
    if (!ctx2d) return false
    const fallback = options.getFallbackDimensions()
    const drawWidth = naturalWidth > 0
      ? naturalWidth
      : frame.deviceWidth > 0
      ? frame.deviceWidth
      : fallback.width
    const drawHeight = naturalHeight > 0
      ? naturalHeight
      : frame.deviceHeight > 0
      ? frame.deviceHeight
      : fallback.height
    if (canvas.width !== drawWidth) canvas.width = drawWidth
    if (canvas.height !== drawHeight) canvas.height = drawHeight
    ctx2d.drawImage(source, 0, 0, drawWidth, drawHeight)
    options.onFramePainted?.({
      seq: frame.seq,
      drawWidth,
      drawHeight,
      deviceWidth: frame.deviceWidth,
      deviceHeight: frame.deviceHeight,
    })
    return true
  }

  const finishAndDrain = (frameGen: number) => {
    if (frameGen !== generation) return
    decoding = false
    if (disposed || !pendingFrame) return
    const next = pendingFrame
    pendingFrame = undefined
    startDecode(next)
  }

  const decodeWithImage = (frame: CanvasFrameInput, frameGen: number) => {
    if (typeof Image === 'undefined') {
      finishAndDrain(frameGen)
      return
    }
    let src: string
    let createdObjectUrl: string | undefined
    if (frame.kind === 'dataUrl') {
      src = frame.dataUrl
    } else if (
      typeof Blob !== 'undefined'
      && typeof URL !== 'undefined'
      && typeof URL.createObjectURL === 'function'
    ) {
      const blob = new Blob([frame.bytes as unknown as BlobPart], { type: frame.mimeType })
      createdObjectUrl = URL.createObjectURL(blob)
      revokeActiveObjectUrl()
      activeObjectUrl = createdObjectUrl
      src = createdObjectUrl
    } else {
      src = `data:${frame.mimeType};base64,${bytesToBase64(frame.bytes)}`
    }

    const img = new Image()
    const cleanupUrl = () => {
      if (createdObjectUrl && activeObjectUrl === createdObjectUrl) {
        revokeActiveObjectUrl()
      }
    }
    img.onload = () => {
      cleanupUrl()
      if (!disposed && frameGen === generation) {
        paintToCanvas(img, img.naturalWidth, img.naturalHeight, frame)
      }
      finishAndDrain(frameGen)
    }
    img.onerror = () => {
      cleanupUrl()
      finishAndDrain(frameGen)
    }
    img.src = src
  }

  const startDecode = (frame: CanvasFrameInput) => {
    if (disposed) return
    decoding = true
    const frameGen = generation

    if (typeof createImageBitmap === 'function' && typeof Blob !== 'undefined') {
      const blob = frame.kind === 'binary'
        ? new Blob([frame.bytes as unknown as BlobPart], { type: frame.mimeType })
        : dataUrlToBlob(frame.dataUrl)
      if (blob) {
        void createImageBitmap(blob)
          .then(bitmap => {
            try {
              if (!disposed && frameGen === generation) {
                paintToCanvas(bitmap, bitmap.width, bitmap.height, frame)
              }
            } finally {
              if (typeof bitmap.close === 'function') {
                bitmap.close()
              }
            }
            finishAndDrain(frameGen)
          })
          .catch(() => {
            if (!disposed && frameGen === generation) {
              decodeWithImage(frame, frameGen)
            } else {
              finishAndDrain(frameGen)
            }
          })
        return
      }
    }

    decodeWithImage(frame, frameGen)
  }

  return {
    enqueueFrame(frame) {
      if (disposed) return
      if (decoding) {
        // 1-slot drop-queue: always keep only the freshest unseen frame so decode latency never builds up.
        pendingFrame = frame
        return
      }
      startDecode(frame)
    },
    reset() {
      generation += 1
      decoding = false
      pendingFrame = undefined
      revokeActiveObjectUrl()
    },
    dispose() {
      disposed = true
      generation += 1
      decoding = false
      pendingFrame = undefined
      cachedCanvas = null
      cachedCtx = null
      revokeActiveObjectUrl()
    },
  }
}
