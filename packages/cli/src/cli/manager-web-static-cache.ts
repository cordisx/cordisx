import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import {
  applyManagerWebAssetHeaders,
  MANAGER_WEB_MIME as mime,
  MANAGER_WEB_PWA_FILES,
  managerWebJson as json,
} from './manager-web-http.js'
import {
  buildManagerShellProjection,
  embedShellProjectionInHtml,
  resolveShellRequestLocale,
} from './manager-shell-projection.js'

type StaticEncoding = 'br' | 'gzip' | 'identity'

interface CachedStaticShellAsset {
  readonly filePath: string
  readonly mtimeMs: number
  readonly size: number
  readonly raw: Buffer
  readonly sha256: string
  readonly brotli: Promise<Buffer>
  readonly gzip: Promise<Buffer>
}

const MAX_STATIC_CACHE_ENTRIES = 32
const COMPRESS_MIN_BYTES = 256
const BROTLI_QUALITY = 6
const GZIP_LEVEL = 6

const COMPRESSIBLE_SHELL_EXTENSIONS = new Set(['.css', '.js'])
const WORKER_PATHS = new Set(['/manager-resource-worker.js', '/manager/manager-resource-worker.js'])

export const MANAGER_WEB_STATIC_FILES: Readonly<Record<string, string>> = {
  '/': 'manager-standalone.html',
  '/manager.js': 'manager.js',
  '/manager-shell.js': 'manager-shell.js',
  '/manager-host.css': 'manager-host.css',
  '/manager-schema.js': 'manager-schema.js',
  '/manager-channel-ui.js': 'manager-channel-ui.js',
  '/manager.css': 'manager.css',
  '/manager-resource-worker.js': 'manager-resource-worker.js',
  '/manager/manager-resource-worker.js': 'manager-resource-worker.js',
  '/manager-standalone.js': 'manager-standalone.js',
  '/manager-access-request.js': 'manager-access-request.js',
  ...MANAGER_WEB_PWA_FILES,
}

// Serve the same Host-owned styles used by the embedded Manager, never a copy.
export const MANAGER_WEB_SHARED_STYLES: Readonly<Record<string, URL>> = {
  '/shared/manager-navigation.css': new URL('../renderer/manager/manager-navigation.css', import.meta.url),
  '/shared/manager-content.css': new URL('../renderer/manager/manager-content.css', import.meta.url),
  '/shared/manager-browse.css': new URL('../renderer/manager/manager-browse.css', import.meta.url),
  '/shared/manager-catalog.css': new URL('../renderer/manager/manager-catalog.css', import.meta.url),
  '/shared/manager-compact-shell.css': new URL('../renderer/manager/manager-compact-shell.css', import.meta.url),
  '/shared/search.css': new URL('../renderer/host-ui/search.css', import.meta.url),
  '/shared/action-group.css': new URL('../renderer/host-ui/action-group.css', import.meta.url),
}

function compressBrotli(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    brotliCompress(
      input,
      {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.byteLength,
        },
      },
      (error, result) => {
        if (error) reject(error)
        else resolve(result)
      },
    )
  })
}

function compressGzip(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    gzip(input, { level: GZIP_LEVEL }, (error, result) => {
      if (error) reject(error)
      else resolve(result)
    })
  })
}

/** Whether this static file path should use ETag + private revalidation + br/gzip compression. */
export function isCacheableStaticShellAsset(pathname: string, extension: string): boolean {
  return COMPRESSIBLE_SHELL_EXTENSIONS.has(extension) && !WORKER_PATHS.has(pathname)
}

/** Negotiate br > gzip > identity from Accept-Encoding respecting RFC 9110 q-values. */
export function selectStaticShellEncoding(headers: IncomingHttpHeaders): StaticEncoding {
  const header = headers['accept-encoding']
  if (typeof header !== 'string' || header.trim() === '') return 'identity'
  let brQ: number | undefined
  let gzipQ: number | undefined
  let wildcardQ: number | undefined
  for (const rawPart of header.split(',')) {
    const trimmed = rawPart.trim()
    if (!trimmed) continue
    const [rawCoding, ...params] = trimmed.toLowerCase().split(';').map(part => part.trim())
    if (!rawCoding) continue
    let q = 1
    let valid = true
    for (const param of params) {
      const match = /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.exec(param)
      if (!match) {
        valid = false
        break
      }
      q = Number(match[1])
    }
    if (!valid) continue
    if (rawCoding === 'br') brQ = q
    else if (rawCoding === 'gzip' || rawCoding === 'x-gzip') gzipQ = q
    else if (rawCoding === '*') wildcardQ = q
  }
  const effectiveBr = brQ ?? (wildcardQ !== undefined && wildcardQ > 0 ? wildcardQ : 0)
  const effectiveGzip = gzipQ ?? (wildcardQ !== undefined && wildcardQ > 0 ? wildcardQ : 0)
  if (effectiveBr <= 0 && effectiveGzip <= 0) return 'identity'
  return effectiveBr >= effectiveGzip ? 'br' : 'gzip'
}

function formatStaticEtag(sha256: string, encoding: StaticEncoding): string {
  return encoding === 'identity' ? `"${sha256}"` : `"${sha256}-${encoding}"`
}

/** RFC 9110 weak-comparison If-None-Match matcher for GET/HEAD conditional requests. */
export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  const trimmed = raw.trim()
  if (trimmed === '') return false
  if (trimmed === '*') return true
  const target = etag.startsWith('W/') ? etag.slice(2) : etag
  for (const part of trimmed.split(',')) {
    const candidate = part.trim()
    if (!candidate) continue
    if (candidate === '*') return true
    const normalized = candidate.startsWith('W/') ? candidate.slice(2) : candidate
    if (normalized === target) return true
  }
  return false
}

const generatedFallbackFiles = new Set([
  'manager-shell.js',
  'manager-host.css',
  'manager-standalone.js',
  'manager-access-request.js',
])

/** Resolve primary and dev-dist fallback file URLs for a static Manager web asset. */
export function resolveManagerWebAssetUrls(input: {
  readonly assetsRoot: URL
  readonly distAssetsBase: URL
  readonly file: string | undefined
  readonly shared: URL | undefined
}): readonly URL[] {
  if (input.shared !== undefined) return [input.shared]
  const primary = new URL(input.file!, input.assetsRoot)
  if (!generatedFallbackFiles.has(input.file!)) return [primary]
  return [primary, new URL(input.file!, input.distAssetsBase)]
}

/** Return immutable modulepreload URLs when warm Host ESM + static runtime entry are ready. */
export function resolveManagerModulePreloadUrls(
  host: {
    readonly digest: string
    readonly esm?: { readonly entry: string }
    readonly staticBundle?: { readonly digest: string }
  } | undefined,
): readonly string[] | undefined {
  if (!host?.esm || !host.staticBundle) return undefined
  return [
    `/api/renderer/bundle/${host.staticBundle.digest}.js`,
    `/api/renderer/host/${host.digest}/${host.esm.entry}`,
  ]
}

/** Inject `<link rel="modulepreload">` hints into the standalone Manager HTML `<head>`. */
export function embedModulePreloadLinksInHtml(html: Buffer, urls: readonly string[] | undefined): Buffer {
  if (!urls || urls.length === 0) return html
  const text = html.toString('utf8')
  const headCloseIndex = text.indexOf('</head>')
  if (headCloseIndex < 0) return html
  const tags = urls
    .filter(href => /^\/api\/renderer\/(?:host|bundle)\/[A-Za-z0-9._/-]+\.js$/u.test(href))
    .map(href => `  <link rel="modulepreload" href="${href}">\n`)
    .join('')
  if (!tags) return html
  return Buffer.from(`${text.slice(0, headCloseIndex)}${tags}${text.slice(headCloseIndex)}`, 'utf8')
}

/** Serve Manager HTML documents (with local-only ShellProjection) and static assets (with ETag + br/gzip). */
export async function serveManagerWebStaticOrDocument(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly pathname: string
  readonly document: boolean
  readonly urls: readonly URL[]
  readonly staticCache: ManagerWebStaticAssetCache
  readonly publicOrigin: string | undefined
  readonly homeDir: string | undefined
  readonly profileId: string
  readonly modulePreloadUrls?: readonly string[] | undefined
}): Promise<void> {
  const {
    request,
    response,
    pathname,
    document,
    urls,
    staticCache,
    publicOrigin,
    homeDir,
    profileId,
    modulePreloadUrls,
  } = input
  const extension = document ? '.html' : pathname.slice(pathname.lastIndexOf('.'))
  const contentType = mime[extension] ?? 'application/octet-stream'
  try {
    if (!document && isCacheableStaticShellAsset(pathname, extension)) {
      await staticCache.serve({ request, response, urls, contentType })
      return
    }
    let contents: Buffer | undefined
    let lastError: unknown
    for (const candidate of urls) {
      try {
        contents = await readFile(candidate)
        break
      } catch (error) {
        lastError = error
      }
    }
    if (contents === undefined) throw lastError ?? new Error('MANAGER_ASSETS_UNAVAILABLE')
    if (document) {
      response.setHeader('x-cordisx-manager-document', '1')
      if (publicOrigin === undefined) {
        response.setHeader('x-cordisx-manager-nested-allowed', '1')
        const projection = await buildManagerShellProjection({
          homeDir,
          profileId,
          locale: resolveShellRequestLocale(request.headers['accept-language']),
        })
        contents = embedShellProjectionInHtml(contents, projection)
      }
      contents = embedModulePreloadLinksInHtml(contents, modulePreloadUrls)
    }
    applyManagerWebAssetHeaders(pathname, response)
    response.writeHead(200, { 'content-type': contentType })
    response.end(request.method === 'HEAD' ? undefined : contents)
  } catch {
    json(response, 503, { error: 'MANAGER_ASSETS_UNAVAILABLE' })
  }
}

export class ManagerWebStaticAssetCache {
  private readonly entries = new Map<string, CachedStaticShellAsset>()

  private async resolveFile(
    urls: readonly URL[],
  ): Promise<{ readonly filePath: string; readonly mtimeMs: number; readonly size: number }> {
    let lastError: unknown
    for (const candidate of urls) {
      const filePath = fileURLToPath(candidate)
      try {
        const info = await stat(filePath)
        if (!info.isFile()) throw new Error('STATIC_ASSET_NOT_FILE')
        return { filePath, mtimeMs: info.mtimeMs, size: info.size }
      } catch (error) {
        lastError = error
      }
    }
    throw lastError ?? new Error('STATIC_ASSET_UNAVAILABLE')
  }

  async load(urls: readonly URL[]): Promise<CachedStaticShellAsset> {
    const resolved = await this.resolveFile(urls)
    const cached = this.entries.get(resolved.filePath)
    if (cached && cached.mtimeMs === resolved.mtimeMs && cached.size === resolved.size) {
      return cached
    }
    const raw = await readFile(resolved.filePath)
    const sha256 = createHash('sha256').update(raw).digest('hex')
    const brotli = raw.byteLength >= COMPRESS_MIN_BYTES ? compressBrotli(raw) : Promise.resolve(raw)
    const gzipped = raw.byteLength >= COMPRESS_MIN_BYTES ? compressGzip(raw) : Promise.resolve(raw)
    // Prevent unhandled rejections if a caller does not consume both representations.
    void brotli.catch(() => undefined)
    void gzipped.catch(() => undefined)
    const entry: CachedStaticShellAsset = {
      filePath: resolved.filePath,
      mtimeMs: resolved.mtimeMs,
      size: resolved.size,
      raw,
      sha256,
      brotli,
      gzip: gzipped,
    }
    this.entries.delete(resolved.filePath)
    this.entries.set(resolved.filePath, entry)
    while (this.entries.size > MAX_STATIC_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return entry
  }

  async serve(input: {
    readonly request: IncomingMessage
    readonly response: ServerResponse
    readonly urls: readonly URL[]
    readonly contentType: string
  }): Promise<void> {
    const { request, response, urls, contentType } = input
    const asset = await this.load(urls)
    const requestedEncoding = selectStaticShellEncoding(request.headers)
    let encoding: StaticEncoding = requestedEncoding
    let body: Buffer = asset.raw
    if (asset.raw.byteLength >= COMPRESS_MIN_BYTES) {
      if (requestedEncoding === 'br') {
        const compressed = await asset.brotli
        if (compressed.byteLength < asset.raw.byteLength) {
          body = compressed
        } else {
          encoding = 'identity'
        }
      } else if (requestedEncoding === 'gzip') {
        const compressed = await asset.gzip
        if (compressed.byteLength < asset.raw.byteLength) {
          body = compressed
        } else {
          encoding = 'identity'
        }
      }
    } else {
      encoding = 'identity'
    }
    const etag = formatStaticEtag(asset.sha256, encoding)
    response.setHeader('cache-control', 'private, no-cache')
    response.setHeader('etag', etag)
    response.setHeader('vary', 'Accept-Encoding')
    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
      response.writeHead(304)
      response.end()
      return
    }
    response.writeHead(200, {
      'content-type': contentType,
      'content-length': body.byteLength,
      ...(encoding === 'identity' ? {} : { 'content-encoding': encoding }),
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  }
}
