import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CuaCommandRunner } from './cua-capability-adapter.js'

export interface CuaDisplayDescriptor {
  readonly displayId: string
  readonly index: number
  readonly name: string
  readonly width: number
  readonly height: number
  readonly pixelWidth: number
  readonly pixelHeight: number
  readonly scaleFactor: number
  readonly isMain: boolean
  readonly isBuiltIn?: boolean | undefined
}

export interface CuaDesktopMediaOptions {
  readonly runner: CuaCommandRunner
  readonly useNativeMacOsMedia: boolean
  readonly now: () => number
  readonly platform?: NodeJS.Platform
  readonly displayCacheTtlMs?: number
  readonly thumbnailCacheTtlMs?: number
  readonly appIconCacheTtlMs?: number
}

interface CacheEntry<T> {
  readonly expiresAtMs: number
  readonly value: T
}

const DEFAULT_DISPLAY_CACHE_TTL_MS = 15_000
const DEFAULT_THUMBNAIL_CACHE_TTL_MS = 20_000
const DEFAULT_APP_ICON_CACHE_TTL_MS = 10 * 60_000
const MAX_THUMBNAIL_CACHE_ENTRIES = 48
const MAX_APP_ICON_CACHE_ENTRIES = 128
const MAX_THUMBNAIL_BYTES = 512 * 1024
const MAX_ICON_BYTES = 128 * 1024

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function parseDimensionPair(raw: unknown): { readonly width: number; readonly height: number } | undefined {
  if (typeof raw !== 'string') return undefined
  const match = /(\d{2,5})\s*[x×]\s*(\d{2,5})/iu.exec(raw)
  if (!match) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined
  return { width, height }
}

/**
 * Parse macOS `system_profiler SPDisplaysDataType -json` output into normalized displays.
 * Sorts the main display first (`index: 1`) to align with `screencapture -D <index>`.
 */
export function parseMacOsDisplaysProfilerJson(rawJson: string): CuaDisplayDescriptor[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.SPDisplaysDataType)) return []

  const rawDisplays: Array<{
    readonly displayId: string
    readonly name: string
    readonly width: number
    readonly height: number
    readonly pixelWidth: number
    readonly pixelHeight: number
    readonly scaleFactor: number
    readonly isMain: boolean
    readonly isBuiltIn: boolean
  }> = []

  for (const gpu of parsed.SPDisplaysDataType) {
    if (!isPlainRecord(gpu) || !Array.isArray(gpu.spdisplays_ndrvs)) continue
    for (const ndrv of gpu.spdisplays_ndrvs) {
      if (!isPlainRecord(ndrv)) continue
      if (ndrv.spdisplays_online === 'spdisplays_no') continue
      const displayId = asNonEmptyString(ndrv._spdisplays_displayID) ?? String(rawDisplays.length + 1)
      const name = asNonEmptyString(ndrv._name) ?? `Display ${rawDisplays.length + 1}`
      const logical = parseDimensionPair(ndrv.spdisplays_resolution ?? ndrv._spdisplays_resolution)
      const pixels = parseDimensionPair(ndrv._spdisplays_pixels) ?? logical
      if (!logical && !pixels) continue
      const width = logical?.width ?? pixels!.width
      const height = logical?.height ?? pixels!.height
      const pixelWidth = pixels?.width ?? width
      const pixelHeight = pixels?.height ?? height
      const scaleFactor = width > 0 ? Math.max(1, Math.round((pixelWidth / width) * 100) / 100) : 1
      const isMain = ndrv.spdisplays_main === 'spdisplays_yes'
      const isBuiltIn = ndrv.spdisplays_connection_type === 'spdisplays_internal'
        || /built-in|internal|color lcd/iu.test(name)
      rawDisplays.push({
        displayId,
        name,
        width,
        height,
        pixelWidth,
        pixelHeight,
        scaleFactor,
        isMain,
        isBuiltIn,
      })
    }
  }

  rawDisplays.sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
    return 0
  })

  return rawDisplays.map((item, idx) => ({
    ...item,
    index: idx + 1,
    isMain: idx === 0 ? true : item.isMain,
  }))
}

/** Parse `cua-driver get_screen_size` output into a single main display descriptor. */
export function parseCuaScreenSizeDisplay(data: unknown): CuaDisplayDescriptor | undefined {
  if (!isPlainRecord(data)) return undefined
  const width = asPositiveNumber(data.width)
  const height = asPositiveNumber(data.height)
  if (!width || !height) return undefined
  const scaleFactor = asPositiveNumber(data.scale_factor ?? data.scaleFactor) ?? 1
  return {
    displayId: 'main',
    index: 1,
    name: 'Main Display',
    width: Math.round(width),
    height: Math.round(height),
    pixelWidth: Math.round(width * scaleFactor),
    pixelHeight: Math.round(height * scaleFactor),
    scaleFactor,
    isMain: true,
  }
}

function pruneCache<T>(cache: Map<string, CacheEntry<T>>, maxEntries: number, nowMs: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAtMs <= nowMs) cache.delete(key)
  }
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

function isSafeAppBundlePath(launchPath: string): boolean {
  const trimmed = launchPath.trim()
  if (!trimmed.endsWith('.app') || trimmed.includes('\0') || trimmed.includes('..')) return false
  return path.isAbsolute(trimmed)
}

async function resolveIcnsFileInBundle(
  runner: CuaCommandRunner,
  bundlePath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!isSafeAppBundlePath(bundlePath)) return undefined
  const resolvedBundle = await realpath(bundlePath).catch(() => undefined)
  if (!resolvedBundle) return undefined

  const plistPath = path.join(resolvedBundle, 'Contents', 'Info.plist')
  const plistRes = await runner({
    binary: '/usr/bin/plutil',
    argv: ['-convert', 'json', '-o', '-', plistPath],
    timeoutMs: 1_500,
    maxStdoutBytes: 256 * 1024,
    maxStderrBytes: 16 * 1024,
    ...(signal ? { signal } : {}),
  })
  if (plistRes.spawnErrorCode || plistRes.timedOut || plistRes.exitCode !== 0) return undefined

  let plist: unknown
  try {
    plist = JSON.parse(plistRes.stdout)
  } catch {
    return undefined
  }
  if (!isPlainRecord(plist)) return undefined

  const rawIcon = asNonEmptyString(plist.CFBundleIconFile) ?? asNonEmptyString(plist.CFBundleIconName)
  if (!rawIcon || rawIcon.includes('/') || rawIcon.includes('\\') || rawIcon.includes('..')) return undefined

  const candidates = rawIcon.endsWith('.icns') ? [rawIcon] : [`${rawIcon}.icns`, rawIcon]
  const resourcesDir = path.join(resolvedBundle, 'Contents', 'Resources')
  for (const fileName of candidates) {
    const candidatePath = path.join(resourcesDir, fileName)
    const resolvedIcon = await realpath(candidatePath).catch(() => undefined)
    if (!resolvedIcon) continue
    const rel = path.relative(resolvedBundle, resolvedIcon)
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue
    const info = await stat(resolvedIcon).catch(() => undefined)
    if (info?.isFile()) return resolvedIcon
  }
  return undefined
}

/**
 * Bounded, cached helper for `desktop-cua` multi-display enumeration, fast JPEG thumbnails,
 * and macOS `.app` bundle icon extraction (all argv-safe, temp files strictly cleaned up).
 */
export class CuaDesktopMediaHelper {
  private readonly runner: CuaCommandRunner
  private readonly useNativeMacOsMedia: boolean
  private readonly now: () => number
  private readonly platform: NodeJS.Platform
  private readonly displayCacheTtlMs: number
  private readonly thumbnailCacheTtlMs: number
  private readonly appIconCacheTtlMs: number
  private cachedDisplays: CacheEntry<readonly CuaDisplayDescriptor[]> | null = null
  private readonly thumbnailCache = new Map<string, CacheEntry<string>>()
  private readonly appIconCache = new Map<string, CacheEntry<string | null>>()

  constructor(options: CuaDesktopMediaOptions) {
    this.runner = options.runner
    this.useNativeMacOsMedia = options.useNativeMacOsMedia
    this.now = options.now
    this.platform = options.platform ?? process.platform
    this.displayCacheTtlMs = options.displayCacheTtlMs ?? DEFAULT_DISPLAY_CACHE_TTL_MS
    this.thumbnailCacheTtlMs = options.thumbnailCacheTtlMs ?? DEFAULT_THUMBNAIL_CACHE_TTL_MS
    this.appIconCacheTtlMs = options.appIconCacheTtlMs ?? DEFAULT_APP_ICON_CACHE_TTL_MS
  }

  async listDisplays(
    fetchScreenSize: (signal?: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<readonly CuaDisplayDescriptor[]> {
    const nowMs = this.now()
    if (this.cachedDisplays && this.cachedDisplays.expiresAtMs > nowMs) {
      return this.cachedDisplays.value
    }

    let displays: CuaDisplayDescriptor[] = []
    if (this.useNativeMacOsMedia && this.platform === 'darwin') {
      const res = await this.runner({
        binary: '/usr/sbin/system_profiler',
        argv: ['SPDisplaysDataType', '-json'],
        timeoutMs: 2_500,
        maxStdoutBytes: 512 * 1024,
        maxStderrBytes: 16 * 1024,
        ...(signal ? { signal } : {}),
      })
      if (!res.spawnErrorCode && !res.timedOut && res.exitCode === 0) {
        displays = parseMacOsDisplaysProfilerJson(res.stdout)
      }
    }

    if (displays.length === 0) {
      const screenSizeData = await fetchScreenSize(signal).catch(() => undefined)
      const fallback = parseCuaScreenSizeDisplay(screenSizeData)
      if (fallback) displays = [fallback]
    }

    if (displays.length > 0 && this.displayCacheTtlMs > 0) {
      this.cachedDisplays = { value: displays, expiresAtMs: nowMs + this.displayCacheTtlMs }
    }
    return displays
  }

  private async captureMacOsJpeg(
    screencaptureArgs: readonly string[],
    maxWidth: number | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!this.useNativeMacOsMedia || this.platform !== 'darwin') return undefined
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cua-cap-'))
    const rawFile = path.join(tmpDir, 'capture.jpg')
    try {
      const cap = await this.runner({
        binary: '/usr/sbin/screencapture',
        argv: [...screencaptureArgs, rawFile],
        timeoutMs,
        maxStdoutBytes: 8 * 1024,
        maxStderrBytes: 8 * 1024,
        ...(signal ? { signal } : {}),
      })
      if (cap.spawnErrorCode || cap.timedOut || cap.exitCode !== 0) return undefined

      if (maxWidth && maxWidth >= 64 && maxWidth <= 2048) {
        await this.runner({
          binary: '/usr/bin/sips',
          argv: ['-Z', String(Math.round(maxWidth)), '-s', 'format', 'jpeg', '-s', 'formatOptions', '72', rawFile],
          timeoutMs: 1_500,
          maxStdoutBytes: 8 * 1024,
          maxStderrBytes: 8 * 1024,
          ...(signal ? { signal } : {}),
        }).catch(() => undefined)
      }

      const buf = await readFile(rawFile).catch(() => undefined)
      if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_THUMBNAIL_BYTES) return undefined
      return `data:image/jpeg;base64,${buf.toString('base64')}`
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async captureDisplayJpeg(
    input: {
      readonly displayId?: string | undefined
      readonly displayIndex?: number | undefined
      readonly maxWidth?: number | undefined
      readonly useCache?: boolean | undefined
    },
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const index = Math.max(1, Math.min(16, Math.round(input.displayIndex ?? 1)))
    const maxWidth = input.maxWidth ? Math.max(120, Math.min(2048, Math.round(input.maxWidth))) : undefined
    const cacheKey = `display:${input.displayId ?? index}:${maxWidth ?? 'full'}`
    const nowMs = this.now()
    if (input.useCache) {
      const cached = this.thumbnailCache.get(cacheKey)
      if (cached && cached.expiresAtMs > nowMs) return cached.value
    }

    const dataUrl = await this.captureMacOsJpeg(['-x', '-D', String(index), '-t', 'jpg'], maxWidth, 2_000, signal)
    if (dataUrl && input.useCache && this.thumbnailCacheTtlMs > 0) {
      this.thumbnailCache.set(cacheKey, { value: dataUrl, expiresAtMs: nowMs + this.thumbnailCacheTtlMs })
      pruneCache(this.thumbnailCache, MAX_THUMBNAIL_CACHE_ENTRIES, nowMs)
    }
    return dataUrl
  }

  async captureWindowThumbnail(
    windowId: number,
    maxWidth = 320,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const clampedWidth = Math.max(120, Math.min(800, Math.round(maxWidth)))
    const cacheKey = `window:${windowId}:${clampedWidth}`
    const nowMs = this.now()
    const cached = this.thumbnailCache.get(cacheKey)
    if (cached && cached.expiresAtMs > nowMs) return cached.value

    const dataUrl = await this.captureMacOsJpeg(
      ['-x', '-o', '-l', String(windowId), '-t', 'jpg'],
      clampedWidth,
      1_500,
      signal,
    )
    if (dataUrl && this.thumbnailCacheTtlMs > 0) {
      this.thumbnailCache.set(cacheKey, { value: dataUrl, expiresAtMs: nowMs + this.thumbnailCacheTtlMs })
      pruneCache(this.thumbnailCache, MAX_THUMBNAIL_CACHE_ENTRIES, nowMs)
    }
    return dataUrl
  }

  async resolveAppIcons(
    apps: readonly { readonly name: string; readonly launchPath?: string | undefined }[],
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    const result: Record<string, string> = {}
    if (!this.useNativeMacOsMedia || this.platform !== 'darwin' || apps.length === 0) return result

    const nowMs = this.now()
    const targets = apps.slice(0, 16)
    await Promise.all(
      targets.map(async app => {
        const name = app.name.trim()
        const launchPath = app.launchPath?.trim()
        if (!name || !launchPath || !isSafeAppBundlePath(launchPath)) return

        const cached = this.appIconCache.get(launchPath)
        if (cached && cached.expiresAtMs > nowMs) {
          if (cached.value) result[name] = cached.value
          return
        }

        const icnsPath = await resolveIcnsFileInBundle(this.runner, launchPath, signal)
        if (!icnsPath) {
          this.appIconCache.set(launchPath, { value: null, expiresAtMs: nowMs + this.appIconCacheTtlMs })
          return
        }

        const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-cua-icon-'))
        const outPng = path.join(tmpDir, 'icon.png')
        try {
          const conv = await this.runner({
            binary: '/usr/bin/sips',
            argv: ['-s', 'format', 'png', '-z', '64', '64', icnsPath, '--out', outPng],
            timeoutMs: 1_500,
            maxStdoutBytes: 8 * 1024,
            maxStderrBytes: 8 * 1024,
            ...(signal ? { signal } : {}),
          })
          if (conv.spawnErrorCode || conv.timedOut || conv.exitCode !== 0) return
          const buf = await readFile(outPng).catch(() => undefined)
          if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_ICON_BYTES) return
          const dataUrl = `data:image/png;base64,${buf.toString('base64')}`
          result[name] = dataUrl
          this.appIconCache.set(launchPath, { value: dataUrl, expiresAtMs: nowMs + this.appIconCacheTtlMs })
          pruneCache(this.appIconCache, MAX_APP_ICON_CACHE_ENTRIES, nowMs)
        } finally {
          await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }),
    )

    return result
  }
}
