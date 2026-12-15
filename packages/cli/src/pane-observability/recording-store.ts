import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { PaneRecordingConfig } from '../config/layered-config-pane-observability.js'
import { assertContainedStoragePath } from './storage-paths.js'
import type {
  AppendPaneRecordingFrameInput,
  PaneRecordingDetail,
  PaneRecordingFormat,
  PaneRecordingManifest,
  StartPaneRecordingInput,
} from './types.js'

const execFileAsync = promisify(execFile)

const RECORDING_ID_PATTERN = /^rec_[a-zA-Z0-9_-]{6,64}$/u
const MAX_FRAME_BYTES = 6 * 1024 * 1024
const FRAMES_SUBDIR = 'frames'
const MANIFEST_FILENAME = 'recording.json'

export type RecordingFfmpegMuxer = (input: {
  readonly framesDir: string
  readonly frameExt: 'jpg' | 'webp' | 'png'
  readonly outputVideoPath: string
  readonly fps: number
}) => Promise<boolean>

export interface PaneRecordingStoreOptions {
  readonly ffmpegMuxer?: RecordingFfmpegMuxer | undefined
  readonly disableFfmpeg?: boolean | undefined
}

async function writeAtomicJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

export async function defaultFfmpegMuxer(input: {
  readonly framesDir: string
  readonly frameExt: 'jpg' | 'webp' | 'png'
  readonly outputVideoPath: string
  readonly fps: number
}): Promise<boolean> {
  const pattern = path.join(input.framesDir, `frame-%06d.${input.frameExt}`)
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-framerate',
        String(input.fps),
        '-i',
        pattern,
        '-c:v',
        'libvpx-vp9',
        '-pix_fmt',
        'yuv420p',
        input.outputVideoPath,
      ],
      { timeout: 30_000 },
    )
    const info = await stat(input.outputVideoPath).catch(() => undefined)
    return Boolean(info && info.isFile() && info.size > 0)
  } catch {
    await unlink(input.outputVideoPath).catch(() => undefined)
    return false
  }
}

function resolveFrameExtension(
  input: AppendPaneRecordingFrameInput,
): { readonly kind: 'image'; readonly ext: 'jpg' | 'webp' | 'png' } | {
  readonly kind: 'video'
  readonly ext: 'webm' | 'mp4'
} {
  const mime = input.mimeType?.toLowerCase() ?? ''
  if (input.format === 'webm' || mime.includes('video/webm')) return { kind: 'video', ext: 'webm' }
  if (input.format === 'mp4' || mime.includes('video/mp4')) return { kind: 'video', ext: 'mp4' }
  if (input.format === 'webp' || mime.includes('image/webp')) return { kind: 'image', ext: 'webp' }
  if (input.format === 'png' || mime.includes('image/png')) return { kind: 'image', ext: 'png' }
  return { kind: 'image', ext: 'jpg' }
}

function decodeFramePayload(input: AppendPaneRecordingFrameInput): Buffer {
  if (Buffer.isBuffer(input.data)) {
    if (input.data.byteLength === 0) throw new Error('EMPTY_FRAME_DATA')
    if (input.data.byteLength > MAX_FRAME_BYTES) throw new Error('FRAME_TOO_LARGE')
    return input.data
  }
  if (typeof input.dataBase64 === 'string' && input.dataBase64.trim().length > 0) {
    const cleaned = input.dataBase64.replace(/^data:[^;]+;base64,/iu, '').trim()
    const buf = Buffer.from(cleaned, 'base64')
    if (buf.byteLength === 0) throw new Error('EMPTY_FRAME_DATA')
    if (buf.byteLength > MAX_FRAME_BYTES) throw new Error('FRAME_TOO_LARGE')
    return buf
  }
  throw new Error('EMPTY_FRAME_DATA')
}

export function isValidRecordingId(id: string): boolean {
  return RECORDING_ID_PATTERN.test(id)
}

/**
 * Filesystem recording session store under `<recordingsDir>/<recordingId>/`.
 * Stores `recording.json` manifest + captured JPEG/WebP/PNG frames (or uploaded WebM/MP4 chunks)
 * and optionally muxes frames into WebM via `ffmpeg` when available, gracefully keeping the
 * browsable frame sequence + manifest when `ffmpeg` is absent.
 */
export class PaneRecordingStore {
  private readonly ffmpegMuxer?: RecordingFfmpegMuxer
  private readonly activeByPane = new Map<string, string>()
  private readonly lastFrameExtByRecording = new Map<string, 'jpg' | 'webp' | 'png'>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: PaneRecordingStoreOptions = {}) {
    if (!options.disableFfmpeg) {
      this.ffmpegMuxer = options.ffmpegMuxer ?? defaultFfmpegMuxer
    }
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private recordingRoot(recordingsDir: string, recordingId: string): string {
    if (!isValidRecordingId(recordingId)) {
      throw new Error(`Invalid recording id: ${recordingId}`)
    }
    return assertContainedStoragePath(recordingsDir, recordingId)
  }

  private async readManifest(recordingsDir: string, recordingId: string): Promise<PaneRecordingManifest | undefined> {
    const root = this.recordingRoot(recordingsDir, recordingId)
    const manifestPath = assertContainedStoragePath(root, MANIFEST_FILENAME)
    try {
      const raw = await readFile(manifestPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PaneRecordingManifest>
      if (!parsed || typeof parsed.id !== 'string' || typeof parsed.paneId !== 'string') return undefined
      return parsed as PaneRecordingManifest
    } catch {
      return undefined
    }
  }

  /** Return the currently active recording id for a given pane, if any. */
  getActiveRecordingIdForPane(paneId: string): string | undefined {
    return this.activeByPane.get(paneId)
  }

  async start(
    recordingsDir: string,
    input: StartPaneRecordingInput,
    config: PaneRecordingConfig,
    options: { readonly now?: Date } = {},
  ): Promise<PaneRecordingManifest> {
    const now = options.now ?? new Date()
    const id = `rec_${now.toISOString().replaceAll(/[-:.TZ]/gu, '').slice(0, 14)}_${randomUUID().slice(0, 8)}`
    const root = this.recordingRoot(recordingsDir, id)
    const framesDir = assertContainedStoragePath(root, FRAMES_SUBDIR)
    const manifestPath = assertContainedStoragePath(root, MANIFEST_FILENAME)

    const conversationId = typeof input.conversationId === 'string' && input.conversationId.trim()
      ? input.conversationId.trim().slice(0, 160)
      : undefined
    const targetNodeId = typeof input.targetNodeId === 'string' && input.targetNodeId.trim()
      ? input.targetNodeId.trim().slice(0, 160)
      : undefined
    const accountId = typeof input.accountId === 'string' && input.accountId.trim()
      ? input.accountId.trim().slice(0, 128)
      : undefined

    const manifest: PaneRecordingManifest = Object.freeze({
      id,
      ...(conversationId ? { conversationId } : {}),
      paneId: input.paneId.trim().slice(0, 160),
      paneType: input.paneType.trim().slice(0, 80),
      ...(targetNodeId ? { targetNodeId } : {}),
      ...(accountId ? { accountId } : {}),
      status: 'recording',
      mode: input.mode ?? config.mode,
      fps: input.fps ?? config.fps,
      quality: input.quality ?? config.quality,
      maxSegmentMinutes: input.maxSegmentMinutes ?? config.maxSegmentMinutes,
      startedAt: now.toISOString(),
      frameCount: 0,
      totalBytes: 0,
      format: 'frames',
      framesDir,
    })

    await this.serialized(async () => {
      await mkdir(framesDir, { recursive: true, mode: 0o700 })
      await writeAtomicJson(manifestPath, manifest)
      this.activeByPane.set(manifest.paneId, manifest.id)
    })

    return manifest
  }

  async appendFrame(
    recordingsDir: string,
    recordingId: string,
    input: AppendPaneRecordingFrameInput,
    options: { readonly now?: Date } = {},
  ): Promise<
    { readonly recording: PaneRecordingManifest; readonly frameIndex: number; readonly autoStopped?: boolean }
  > {
    const payload = decodeFramePayload(input)
    const target = resolveFrameExtension(input)
    const now = options.now ?? new Date()

    return await this.serialized(async () => {
      const current = await this.readManifest(recordingsDir, recordingId)
      if (!current) {
        const err = new Error(`Recording "${recordingId}" not found`) as Error & { code: string; status: number }
        err.code = 'RECORDING_NOT_FOUND'
        err.status = 404
        throw err
      }
      if (current.status !== 'recording') {
        const err = new Error(`Recording "${recordingId}" is already stopped`) as Error & {
          code: string
          status: number
        }
        err.code = 'RECORDING_STOPPED'
        err.status = 409
        throw err
      }

      const elapsedMs = now.getTime() - Date.parse(current.startedAt)
      if (Number.isFinite(elapsedMs) && elapsedMs > current.maxSegmentMinutes * 60_000) {
        const stopped = await this.stopUnlocked(recordingsDir, current, now)
        return { recording: stopped, frameIndex: stopped.frameCount, autoStopped: true }
      }

      const root = this.recordingRoot(recordingsDir, recordingId)
      const manifestPath = assertContainedStoragePath(root, MANIFEST_FILENAME)
      const nextCount = current.frameCount + 1
      let nextFormat: PaneRecordingFormat = current.format
      let nextVideoPath = current.videoPath

      if (target.kind === 'video') {
        const videoFile = assertContainedStoragePath(root, `recording.${target.ext}`)
        await mkdir(root, { recursive: true, mode: 0o700 })
        await appendFile(videoFile, payload, { mode: 0o600 })
        await chmod(videoFile, 0o600).catch(() => undefined)
        nextFormat = target.ext
        nextVideoPath = videoFile
      } else {
        const framesDir = assertContainedStoragePath(root, FRAMES_SUBDIR)
        await mkdir(framesDir, { recursive: true, mode: 0o700 })
        const frameName = `frame-${String(nextCount).padStart(6, '0')}.${target.ext}`
        const framePath = assertContainedStoragePath(framesDir, frameName)
        await writeFile(framePath, payload, { mode: 0o600 })
        this.lastFrameExtByRecording.set(recordingId, target.ext)
      }

      const updated: PaneRecordingManifest = Object.freeze({
        ...current,
        frameCount: nextCount,
        totalBytes: current.totalBytes + payload.byteLength,
        format: nextFormat,
        ...(nextVideoPath ? { videoPath: nextVideoPath } : {}),
      })
      await writeAtomicJson(manifestPath, updated)
      return { recording: updated, frameIndex: nextCount }
    })
  }

  async stop(
    recordingsDir: string,
    recordingId: string,
    options: { readonly now?: Date } = {},
  ): Promise<PaneRecordingManifest | undefined> {
    const now = options.now ?? new Date()
    return await this.serialized(async () => {
      const current = await this.readManifest(recordingsDir, recordingId)
      if (!current) return undefined
      if (current.status === 'stopped') return current
      return await this.stopUnlocked(recordingsDir, current, now)
    })
  }

  private async stopUnlocked(
    recordingsDir: string,
    current: PaneRecordingManifest,
    now: Date,
  ): Promise<PaneRecordingManifest> {
    if (this.activeByPane.get(current.paneId) === current.id) {
      this.activeByPane.delete(current.paneId)
    }

    const root = this.recordingRoot(recordingsDir, current.id)
    const framesDir = assertContainedStoragePath(root, FRAMES_SUBDIR)
    const manifestPath = assertContainedStoragePath(root, MANIFEST_FILENAME)

    let format: PaneRecordingFormat = current.format
    let videoPath = current.videoPath
    let totalBytes = current.totalBytes
    let muxedWithFfmpeg = false

    if (format === 'frames' && current.frameCount > 0 && this.ffmpegMuxer) {
      const frameExt = this.lastFrameExtByRecording.get(current.id) ?? await this.detectFrameExt(framesDir)
      if (frameExt) {
        const outVideo = assertContainedStoragePath(root, 'recording.webm')
        const ok = await this.ffmpegMuxer({
          framesDir,
          frameExt,
          outputVideoPath: outVideo,
          fps: current.fps,
        }).catch(() => false)
        if (ok) {
          format = 'webm'
          videoPath = outVideo
          muxedWithFfmpeg = true
          const info = await stat(outVideo).catch(() => undefined)
          if (info?.isFile()) totalBytes += info.size
        }
      }
    }
    this.lastFrameExtByRecording.delete(current.id)

    const stopped: PaneRecordingManifest = Object.freeze({
      ...current,
      status: 'stopped',
      endedAt: now.toISOString(),
      format,
      totalBytes,
      ...(videoPath ? { videoPath } : {}),
      muxedWithFfmpeg,
    })
    await writeAtomicJson(manifestPath, stopped)
    return stopped
  }

  private async detectFrameExt(framesDir: string): Promise<'jpg' | 'webp' | 'png' | undefined> {
    const entries = await readdir(framesDir).catch(() => [])
    const first = entries.sort()[0]
    if (!first) return undefined
    if (first.endsWith('.webp')) return 'webp'
    if (first.endsWith('.png')) return 'png'
    if (first.endsWith('.jpg')) return 'jpg'
    return undefined
  }

  async list(
    recordingsDir: string,
    filter: {
      readonly conversationId?: string | undefined
      readonly paneId?: string | undefined
      readonly paneType?: string | undefined
      readonly limit?: number | undefined
    } = {},
  ): Promise<readonly PaneRecordingManifest[]> {
    const entries = await readdir(recordingsDir, { withFileTypes: true }).catch(() => [])
    const manifests: PaneRecordingManifest[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidRecordingId(entry.name)) continue
      const manifest = await this.readManifest(recordingsDir, entry.name)
      if (!manifest) continue
      if (filter.conversationId?.trim() && manifest.conversationId !== filter.conversationId.trim()) continue
      if (filter.paneId?.trim() && manifest.paneId !== filter.paneId.trim()) continue
      if (filter.paneType?.trim() && manifest.paneType !== filter.paneType.trim()) continue
      manifests.push(manifest)
    }
    manifests.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)))
    return Object.freeze(manifests.slice(0, limit))
  }

  async get(recordingsDir: string, recordingId: string): Promise<PaneRecordingDetail | undefined> {
    if (!isValidRecordingId(recordingId)) return undefined
    const manifest = await this.readManifest(recordingsDir, recordingId)
    if (!manifest) return undefined
    const root = this.recordingRoot(recordingsDir, recordingId)
    const framesDir = assertContainedStoragePath(root, FRAMES_SUBDIR)
    const entries = await readdir(framesDir).catch(() => [])
    const frames = entries
      .filter(name => /^frame-\d{6}\.(?:jpg|webp|png)$/u.test(name))
      .sort()
    return Object.freeze({ manifest, frames: Object.freeze(frames) })
  }

  async delete(recordingsDir: string, recordingId: string): Promise<boolean> {
    if (!isValidRecordingId(recordingId)) return false
    return await this.serialized(async () => {
      const existing = await this.readManifest(recordingsDir, recordingId)
      if (!existing) return false
      if (this.activeByPane.get(existing.paneId) === existing.id) {
        this.activeByPane.delete(existing.paneId)
      }
      this.lastFrameExtByRecording.delete(recordingId)
      const root = this.recordingRoot(recordingsDir, recordingId)
      await rm(root, { recursive: true, force: true })
      return true
    })
  }

  async prune(
    recordingsDir: string,
    config: Pick<PaneRecordingConfig, 'retentionDays'>,
    options: { readonly nowMs?: number } = {},
  ): Promise<{ readonly removedRecordings: number; readonly freedBytes: number }> {
    const nowMs = options.nowMs ?? Date.now()
    const cutoffMs = nowMs - Math.max(1, config.retentionDays) * 86_400_000
    return await this.serialized(async () => {
      const entries = await readdir(recordingsDir, { withFileTypes: true }).catch(() => [])
      let removedRecordings = 0
      let freedBytes = 0
      for (const entry of entries) {
        if (!entry.isDirectory() || !isValidRecordingId(entry.name)) continue
        const manifest = await this.readManifest(recordingsDir, entry.name)
        if (!manifest || manifest.status === 'recording') continue
        const refMs = Date.parse(manifest.endedAt ?? manifest.startedAt)
        if (Number.isFinite(refMs) && refMs < cutoffMs) {
          const root = this.recordingRoot(recordingsDir, entry.name)
          await rm(root, { recursive: true, force: true })
          removedRecordings += 1
          freedBytes += manifest.totalBytes
        }
      }
      return { removedRecordings, freedBytes }
    })
  }
}
