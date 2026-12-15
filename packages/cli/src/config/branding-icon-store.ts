import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { BRANDING_ICON_ID_PATTERN } from './layered-config.js'
import { isValidUserConfigAccountId } from './layered-config-store.js'

export type BrandingIconExtension = 'png' | 'webp' | 'svg'
export type BrandingIconScope = 'platform' | 'user'

export const MAX_BRANDING_ICON_BYTES = 512 * 1024 // 512 KiB

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii')
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii')

const MIME_BY_EXT: Readonly<Record<BrandingIconExtension, string>> = Object.freeze({
  png: 'image/png',
  webp: 'image/webp',
  svg: 'image/svg+xml; charset=utf-8',
})

const ALLOWED_DECLARED_MIMES: Readonly<Record<BrandingIconExtension, readonly string[]>> = Object.freeze({
  png: ['image/png'],
  webp: ['image/webp'],
  svg: ['image/svg+xml'],
})

const FORBIDDEN_SVG_PATTERNS: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  { pattern: /<\s*script\b/iu, reason: 'SVG contains <script> element' },
  { pattern: /<\s*foreignobject\b/iu, reason: 'SVG contains <foreignObject> element' },
  {
    pattern: /<\s*(?:iframe|object|embed|applet|meta|base|link)\b/iu,
    reason: 'SVG contains disallowed embedded element',
  },
  { pattern: /<!\s*(?:entity|doctype)\b/iu, reason: 'SVG contains disallowed DOCTYPE or ENTITY declaration' },
  { pattern: /\bon[a-z]+\s*=/iu, reason: 'SVG contains inline event handler attribute' },
  { pattern: /\b(?:javascript|vbscript)\s*:/iu, reason: 'SVG contains script URL scheme' },
  { pattern: /\bdata\s*:\s*(?:text\/html|application\/|image\/svg)/iu, reason: 'SVG contains unsafe data: URI' },
  { pattern: /@import\b/iu, reason: 'SVG contains @import stylesheet directive' },
  { pattern: /\burl\s*\(\s*['"]?\s*(?:https?:|\/\/)/iu, reason: 'SVG references external network resource' },
  { pattern: /\b(?:xlink:)?href\s*=\s*['"]?\s*(?:https?:|\/\/)/iu, reason: 'SVG contains external href' },
]

function decodeSimpleNumericEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/giu, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#([0-9]+);?/gu, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
}

export type BrandingIconValidationResult =
  | {
    readonly ok: true
    readonly ext: BrandingIconExtension
    readonly contentType: string
    readonly iconId: string
    readonly data: Buffer
  }
  | {
    readonly ok: false
    readonly status: 400 | 413
    readonly error:
      | 'EMPTY_ICON'
      | 'ICON_TOO_LARGE'
      | 'UNSUPPORTED_ICON_FORMAT'
      | 'MIME_MISMATCH'
      | 'UNSAFE_SVG'
    readonly message: string
  }

export interface StoredBrandingIcon {
  readonly iconId: string
  readonly ext: BrandingIconExtension
  readonly contentType: string
  readonly data: Buffer
}

export function brandingIconExtensionFromId(iconId: string): BrandingIconExtension | undefined {
  if (!BRANDING_ICON_ID_PATTERN.test(iconId)) return undefined
  if (iconId.endsWith('.png')) return 'png'
  if (iconId.endsWith('.webp')) return 'webp'
  if (iconId.endsWith('.svg')) return 'svg'
  return undefined
}

export function brandingIconMimeFromId(iconId: string): string | undefined {
  const ext = brandingIconExtensionFromId(iconId)
  return ext ? MIME_BY_EXT[ext] : undefined
}

export function isPngBuffer(buffer: Buffer): boolean {
  return buffer.byteLength >= 24 && buffer.subarray(0, 8).equals(PNG_MAGIC)
}

export function isWebpBuffer(buffer: Buffer): boolean {
  return buffer.byteLength >= 12
    && buffer.subarray(0, 4).equals(RIFF_MAGIC)
    && buffer.subarray(8, 12).equals(WEBP_MAGIC)
}

export function validateSafeSvg(
  buffer: Buffer,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (buffer.includes(0)) {
    return { ok: false, reason: 'SVG contains NUL byte' }
  }
  const text = buffer.toString('utf8')
  const trimmed = text.replace(/^\uFEFF/u, '').trim()
  const withoutProlog = trimmed
    .replace(/^<\?xml\b[^>]*\?>\s*/iu, '')
    .replace(/^(?:<!--[\s\S]*?-->\s*)*/u, '')
  const withoutTrailingComments = withoutProlog.replace(/(?:\s*<!--[\s\S]*?-->)*\s*$/u, '')
  if (!/^<svg\b/iu.test(withoutTrailingComments)) {
    return { ok: false, reason: 'Not a valid root <svg> document' }
  }
  if (!/<\/svg>$/iu.test(withoutTrailingComments)) {
    return { ok: false, reason: 'SVG document is missing closing </svg> tag' }
  }
  const decoded = decodeSimpleNumericEntities(trimmed)
  for (const rule of FORBIDDEN_SVG_PATTERNS) {
    if (rule.pattern.test(trimmed) || rule.pattern.test(decoded)) {
      return { ok: false, reason: rule.reason }
    }
  }
  return { ok: true }
}

function normalizeDeclaredMime(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const base = raw.split(';', 1)[0]?.trim().toLowerCase()
  return base || undefined
}

/**
 * Strictly validate an uploaded PWA branding icon by size, magic bytes, declared MIME,
 * and active-content checks for SVG.
 */
export function validateBrandingIconUpload(input: {
  readonly data: Buffer
  readonly declaredContentType?: string
}): BrandingIconValidationResult {
  const { data } = input
  if (data.byteLength === 0) {
    return { ok: false, status: 400, error: 'EMPTY_ICON', message: 'Icon file is empty' }
  }
  if (data.byteLength > MAX_BRANDING_ICON_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'ICON_TOO_LARGE',
      message: `Icon file exceeds maximum size of ${MAX_BRANDING_ICON_BYTES} bytes`,
    }
  }

  const declared = normalizeDeclaredMime(input.declaredContentType)
  let detectedExt: BrandingIconExtension | undefined

  if (isPngBuffer(data)) {
    detectedExt = 'png'
  } else if (isWebpBuffer(data)) {
    detectedExt = 'webp'
  } else {
    const preview = data.subarray(0, Math.min(data.byteLength, 256)).toString('utf8').replace(/^\uFEFF/u, '')
      .trimStart()
    if (preview.startsWith('<svg') || preview.startsWith('<?xml') || declared === 'image/svg+xml') {
      const svgCheck = validateSafeSvg(data)
      if (!svgCheck.ok) {
        return { ok: false, status: 400, error: 'UNSAFE_SVG', message: svgCheck.reason }
      }
      detectedExt = 'svg'
    }
  }

  if (!detectedExt) {
    return {
      ok: false,
      status: 400,
      error: 'UNSUPPORTED_ICON_FORMAT',
      message: 'Only PNG, WebP, and safe SVG icons are supported',
    }
  }

  if (declared && declared !== 'application/octet-stream') {
    const allowed = ALLOWED_DECLARED_MIMES[detectedExt]
    if (!allowed.includes(declared)) {
      return {
        ok: false,
        status: 400,
        error: 'MIME_MISMATCH',
        message: `Declared content type "${declared}" does not match detected ${detectedExt.toUpperCase()} content`,
      }
    }
  }

  const hash = createHash('sha256').update(data).digest('hex').slice(0, 32)
  const iconId = `${hash}.${detectedExt}`
  return {
    ok: true,
    ext: detectedExt,
    contentType: MIME_BY_EXT[detectedExt],
    iconId,
    data,
  }
}

async function writeAtomicPrivateBinary(filePath: string, data: Buffer): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, data, { mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

function ensureContainedPath(rootDir: string, targetFile: string, label: string): string {
  const normalizedRoot = path.resolve(rootDir)
  const resolved = path.resolve(normalizedRoot, targetFile)
  const rootWithSep = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`
  if (!resolved.startsWith(rootWithSep)) {
    throw new Error(`Path traversal rejected for ${label}`)
  }
  return resolved
}

/**
 * Safe content-addressed storage for platform and per-account PWA branding icons:
 * - Platform icons: `<CORDISX_HOME>/branding/platform/<hash>.<ext>`
 * - User icons: `<CORDISX_HOME>/user-configs/<accountId>/branding/<hash>.<ext>`
 */
export class BrandingIconStore {
  readonly platformDir: string
  readonly userConfigsDir: string
  private readonly resizeCache = new Map<string, Buffer>()

  constructor(homeDir: string) {
    this.platformDir = path.join(homeDir, 'branding', 'platform')
    this.userConfigsDir = path.join(homeDir, 'user-configs')
  }

  filePathForPlatform(iconId: string): string {
    if (!BRANDING_ICON_ID_PATTERN.test(iconId)) {
      throw new Error(`Invalid branding iconId: ${iconId}`)
    }
    return ensureContainedPath(this.platformDir, iconId, 'platform branding icon')
  }

  filePathForUser(accountId: string, iconId: string): string {
    if (!isValidUserConfigAccountId(accountId)) {
      throw new Error(`Invalid accountId for branding icon store: ${accountId}`)
    }
    if (!BRANDING_ICON_ID_PATTERN.test(iconId)) {
      throw new Error(`Invalid branding iconId: ${iconId}`)
    }
    const accountBrandingDir = ensureContainedPath(
      this.userConfigsDir,
      path.join(accountId, 'branding'),
      'account branding dir',
    )
    return ensureContainedPath(accountBrandingDir, iconId, 'user branding icon')
  }

  async savePlatformIcon(input: {
    readonly data: Buffer
    readonly declaredContentType?: string
  }): Promise<BrandingIconValidationResult> {
    const validated = validateBrandingIconUpload(input)
    if (!validated.ok) return validated
    const filePath = this.filePathForPlatform(validated.iconId)
    await writeAtomicPrivateBinary(filePath, validated.data)
    return validated
  }

  async saveUserIcon(
    accountId: string,
    input: {
      readonly data: Buffer
      readonly declaredContentType?: string
    },
  ): Promise<BrandingIconValidationResult> {
    if (!isValidUserConfigAccountId(accountId)) {
      throw new Error(`Invalid accountId for branding icon store: ${accountId}`)
    }
    const validated = validateBrandingIconUpload(input)
    if (!validated.ok) return validated
    const filePath = this.filePathForUser(accountId, validated.iconId)
    await writeAtomicPrivateBinary(filePath, validated.data)
    return validated
  }

  async readIcon(
    scope: BrandingIconScope,
    iconId: string,
    accountId?: string,
  ): Promise<StoredBrandingIcon | undefined> {
    const ext = brandingIconExtensionFromId(iconId)
    if (!ext) return undefined
    let filePath: string
    try {
      if (scope === 'platform') {
        filePath = this.filePathForPlatform(iconId)
      } else {
        if (!accountId || !isValidUserConfigAccountId(accountId)) return undefined
        filePath = this.filePathForUser(accountId, iconId)
      }
    } catch {
      return undefined
    }
    try {
      const data = await readFile(filePath)
      return {
        iconId,
        ext,
        contentType: MIME_BY_EXT[ext],
        data,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
      throw error
    }
  }

  /**
   * Resize a raster PNG/WebP branding icon to an exact square PWA dimension (`180`, `192`, or `512`).
   * SVG icons are returned verbatim; if resizing is unavailable, raw bytes are returned cleanly.
   */
  async readIconResized(input: {
    readonly scope: BrandingIconScope
    readonly iconId: string
    readonly accountId?: string
    readonly size?: 180 | 192 | 512
    readonly purpose?: 'any' | 'maskable'
  }): Promise<StoredBrandingIcon | undefined> {
    const stored = await this.readIcon(input.scope, input.iconId, input.accountId)
    if (!stored) return undefined
    if (stored.ext === 'svg' || !input.size) return stored

    const cacheKey = `${input.scope}:${input.accountId ?? ''}:${stored.iconId}:${input.size}:${input.purpose ?? 'any'}`
    const cached = this.resizeCache.get(cacheKey)
    if (cached) {
      return { ...stored, data: cached }
    }

    try {
      const sharpModule = await import('sharp')
      const sharpFn = sharpModule.default
      const size = input.size
      const transparent = { r: 0, g: 0, b: 0, alpha: 0 }
      let pipeline = sharpFn(stored.data)
      if (input.purpose === 'maskable') {
        const inner = Math.round(size * 0.8)
        const pad = Math.floor((size - inner) / 2)
        const extra = size - inner - pad * 2
        pipeline = pipeline
          .resize(inner, inner, { fit: 'contain', background: transparent })
          .extend({
            top: pad,
            bottom: pad + extra,
            left: pad,
            right: pad + extra,
            background: transparent,
          })
      } else {
        pipeline = pipeline.resize(size, size, { fit: 'contain', background: transparent })
      }
      const resized = stored.ext === 'webp'
        ? await pipeline.webp({ quality: 92 }).toBuffer()
        : await pipeline.png().toBuffer()

      this.resizeCache.set(cacheKey, resized)
      while (this.resizeCache.size > 32) {
        const oldest = this.resizeCache.keys().next().value
        if (oldest === undefined) break
        this.resizeCache.delete(oldest)
      }
      return { ...stored, data: resized }
    } catch {
      return stored
    }
  }
}
