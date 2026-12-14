import { createHash } from 'node:crypto'
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeader,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'

export type NegotiatedHttpEncoding = 'br' | 'gzip' | 'identity'

export const DEFAULT_HTTP_COMPRESS_MIN_BYTES = 1024
const BROTLI_QUALITY = 5
const GZIP_LEVEL = 6
const MAX_BUFFERED_RESPONSE_BYTES = 32 * 1024 * 1024
const MAX_CACHE_ENTRIES = 256
const MAX_CACHE_RAW_BYTES = 64 * 1024 * 1024

interface CachedCompressedEntry {
  readonly rawByteLength: number
  readonly isText: boolean
  br?: Promise<Buffer>
  gzip?: Promise<Buffer>
}

function headerString(value: OutgoingHttpHeader | string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.join(', ')
  return undefined
}

/** Extract the lowercase `type/subtype` essence of a `Content-Type` header. */
export function extractMediaType(contentType: OutgoingHttpHeader | string | string[] | undefined): string {
  const raw = headerString(contentType)
  if (!raw) return ''
  const semi = raw.indexOf(';')
  return (semi < 0 ? raw : raw.slice(0, semi)).trim().toLowerCase()
}

/**
 * Determine whether an HTTP `Content-Type` should be compressed by default.
 * Includes `text/*` (excluding `text/event-stream`), JS, JSON, `+json`, XML, SVG (`+xml`), and WASM;
 * excludes SSE streams and already-compressed binaries (PNG, JPEG, WebP, AVIF, GIF, WOFF/WOFF2).
 */
export function isCompressibleContentType(contentType: OutgoingHttpHeader | string | string[] | undefined): boolean {
  const mediaType = extractMediaType(contentType)
  if (!mediaType || mediaType === 'text/event-stream') return false
  if (mediaType.startsWith('text/')) return true
  if (
    mediaType === 'application/javascript'
    || mediaType === 'application/x-javascript'
    || mediaType === 'application/ecmascript'
    || mediaType === 'application/json'
    || mediaType === 'application/xml'
    || mediaType === 'application/wasm'
    || mediaType === 'image/svg+xml'
  ) {
    return true
  }
  return mediaType.endsWith('+json') || mediaType.endsWith('+xml')
}

function isTextCompressibleMediaType(contentType: OutgoingHttpHeader | string | string[] | undefined): boolean {
  return extractMediaType(contentType) !== 'application/wasm'
}

/** Negotiate `br` (preferred) > `gzip` > `identity` from `Accept-Encoding` respecting RFC 9110 q-values. */
export function negotiateHttpEncoding(headers: IncomingHttpHeaders): NegotiatedHttpEncoding {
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

/** Append a token to `Vary` without duplicating existing case-insensitive tokens. */
export function appendVaryHeader(existing: OutgoingHttpHeader | undefined, token: string): string {
  const raw = headerString(existing)?.trim() ?? ''
  if (!raw) return token
  const parts = raw.split(',').map(part => part.trim()).filter(Boolean)
  if (parts.some(part => part === '*' || part.toLowerCase() === token.toLowerCase())) {
    return parts.join(', ')
  }
  return [...parts, token].join(', ')
}

/** Derive a representation-specific RFC 9110 ETag (`"<hash>-br"` / `"<hash>-gzip"`). */
export function formatRepresentationEtag(rawEtag: string, encoding: NegotiatedHttpEncoding): string {
  const trimmed = rawEtag.trim()
  if (encoding === 'identity' || !trimmed.endsWith('"')) return trimmed
  const suffix = `-${encoding}"`
  if (trimmed.endsWith(suffix)) return trimmed
  return `${trimmed.slice(0, -1)}${suffix}`
}

/** RFC 9110 weak-comparison `If-None-Match` matcher for `GET`/`HEAD` conditional requests. */
export function matchesRepresentationEtag(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  const trimmed = raw.trim()
  if (!trimmed) return false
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

/** Asynchronously compress a buffer using Brotli or Gzip on Node's libuv threadpool. */
export function compressHttpBuffer(input: Buffer, encoding: 'br' | 'gzip', isText = true): Promise<Buffer> {
  if (encoding === 'br') {
    return new Promise((resolve, reject) => {
      brotliCompress(
        input,
        {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
            [zlibConstants.BROTLI_PARAM_MODE]: isText
              ? zlibConstants.BROTLI_MODE_TEXT
              : zlibConstants.BROTLI_MODE_GENERIC,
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
  return new Promise((resolve, reject) => {
    gzip(input, { level: GZIP_LEVEL }, (error, result) => {
      if (error) reject(error)
      else resolve(result)
    })
  })
}

/**
 * Bounded LRU cache of compressed representations keyed by immutable asset ETag or content digest.
 * Repeated hits for immutable graph JS/CSS, static assets, or Host chunks cost ~0ms CPU.
 */
export class ManagerWebCompressionCache {
  private readonly entries = new Map<string, CachedCompressedEntry>()
  private totalRawBytes = 0

  getOrCompress(key: string, raw: Buffer, encoding: 'br' | 'gzip', isText: boolean): Promise<Buffer> {
    let entry = this.entries.get(key)
    if (entry && entry.rawByteLength === raw.byteLength) {
      this.entries.delete(key)
      this.entries.set(key, entry)
    } else {
      if (entry) {
        this.totalRawBytes -= entry.rawByteLength
        this.entries.delete(key)
      }
      entry = { rawByteLength: raw.byteLength, isText }
      this.entries.set(key, entry)
      this.totalRawBytes += raw.byteLength
      this.evictIfNeeded(key)
    }
    const existing = encoding === 'br' ? entry.br : entry.gzip
    if (existing) return existing
    const snapshot = Buffer.from(raw)
    const pending = compressHttpBuffer(snapshot, encoding, isText)
    if (encoding === 'br') entry.br = pending
    else entry.gzip = pending
    const target = entry
    void pending.catch(() => {
      if (encoding === 'br' && target.br === pending) delete target.br
      if (encoding === 'gzip' && target.gzip === pending) delete target.gzip
    })
    return pending
  }

  clear(): void {
    this.entries.clear()
    this.totalRawBytes = 0
  }

  private evictIfNeeded(protectedKey: string): void {
    while (this.entries.size > MAX_CACHE_ENTRIES || this.totalRawBytes > MAX_CACHE_RAW_BYTES) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined || (oldestKey === protectedKey && this.entries.size === 1)) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest) this.totalRawBytes -= oldest.rawByteLength
    }
  }
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  return Buffer.from(String(chunk), encoding)
}

function resolveImmutableCacheKey(response: ServerResponse, raw: Buffer): string | undefined {
  const etag = headerString(response.getHeader('etag'))?.trim()
  if (etag && etag.length <= 160) return `etag:${etag}`
  const cacheControl = headerString(response.getHeader('cache-control'))?.toLowerCase() ?? ''
  if (cacheControl.includes('immutable')) {
    return `sha256:${createHash('sha256').update(raw).digest('hex')}`
  }
  return undefined
}

function hasNonIdentityEncoding(response: ServerResponse): boolean {
  const current = headerString(response.getHeader('content-encoding'))?.trim().toLowerCase()
  return Boolean(current && current !== 'identity')
}

function applyHeadersObject(
  response: ServerResponse,
  headers: OutgoingHttpHeaders | readonly [string, OutgoingHttpHeader][],
): void {
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      if (value !== undefined) response.setHeader(name, value)
    }
    return
  }
  for (const [name, value] of Object.entries(headers as OutgoingHttpHeaders)) {
    if (value !== undefined) response.setHeader(name, value)
  }
}

/**
 * Install unified automatic Brotli/Gzip response compression on a Web Manager `ServerResponse`.
 *
 * - Automatically negotiates `br` > `gzip` > `identity` for all compressible non-streaming responses
 *   with body >= `minBytes` (default 1024 bytes).
 * - Always adds `Vary: Accept-Encoding` on compressible responses.
 * - Preserves pre-compressed routes (e.g. prewarmed Host chunks, static shell cache) without double-compressing.
 * - Immediately bypasses `text/event-stream`, `flushHeaders()`, `204`/`304`/`1xx`, and binary media types.
 * - Updates representation ETags (`-<encoding>`) and evaluates `If-None-Match` -> `304 Not Modified`.
 */
export function wrapManagerWebCompression(
  request: IncomingMessage,
  response: ServerResponse,
  cache: ManagerWebCompressionCache,
  options?: { readonly minBytes?: number },
): void {
  if (request.headers.upgrade !== undefined) return
  const minBytes = options?.minBytes ?? DEFAULT_HTTP_COMPRESS_MIN_BYTES
  const origWriteHead = response.writeHead.bind(response)
  const origWrite = response.write.bind(response)
  const origEnd = response.end.bind(response)
  const origFlushHeaders = response.flushHeaders.bind(response)

  let pendingStatus: number | undefined
  let pendingStatusMessage: string | undefined
  let passthrough = false
  let headCommitted = false
  let ended = false
  const chunks: Buffer[] = []
  let bufferedBytes = 0

  const commitHead = (overrideStatus?: number): void => {
    if (headCommitted) return
    headCommitted = true
    const code = overrideStatus ?? pendingStatus ?? response.statusCode ?? 200
    response.statusCode = code
    if (pendingStatusMessage !== undefined && overrideStatus === undefined) {
      origWriteHead(code, pendingStatusMessage)
    } else {
      origWriteHead(code)
    }
  }

  const enterPassthrough = (): void => {
    if (passthrough) return
    passthrough = true
    if (isCompressibleContentType(response.getHeader('content-type'))) {
      response.setHeader('vary', appendVaryHeader(response.getHeader('vary'), 'Accept-Encoding'))
    }
    commitHead()
    if (chunks.length > 0) {
      for (const buffered of chunks.splice(0)) origWrite(buffered)
      bufferedBytes = 0
    }
  }

  const shouldBypassImmediately = (statusCode: number): boolean => {
    if (statusCode < 200 || statusCode === 204 || statusCode === 304) return true
    if (hasNonIdentityEncoding(response)) return true
    const contentType = response.getHeader('content-type')
    if (contentType !== undefined && !isCompressibleContentType(contentType)) return true
    return false
  }

  response.writeHead = ((
    statusCode: number,
    statusMessageOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    maybeHeaders?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ): ServerResponse => {
    pendingStatus = statusCode
    response.statusCode = statusCode
    if (typeof statusMessageOrHeaders === 'string') {
      pendingStatusMessage = statusMessageOrHeaders
      if (maybeHeaders) {
        applyHeadersObject(response, maybeHeaders as OutgoingHttpHeaders | readonly [string, OutgoingHttpHeader][])
      }
    } else if (statusMessageOrHeaders && typeof statusMessageOrHeaders === 'object') {
      applyHeadersObject(
        response,
        statusMessageOrHeaders as OutgoingHttpHeaders | readonly [string, OutgoingHttpHeader][],
      )
    }
    if (passthrough || headCommitted) {
      commitHead()
      return response
    }
    if (shouldBypassImmediately(statusCode)) {
      enterPassthrough()
    }
    return response
  }) as typeof response.writeHead

  response.flushHeaders = (): void => {
    enterPassthrough()
    origFlushHeaders()
  }

  response.write = ((
    chunk: unknown,
    encodingOrCallback?: BufferEncoding | ((error: Error | null | undefined) => void),
    maybeCallback?: (error: Error | null | undefined) => void,
  ): boolean => {
    const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined
    const callback = typeof encodingOrCallback === 'function' ? encodingOrCallback : maybeCallback
    if (!passthrough) {
      const status = pendingStatus ?? response.statusCode ?? 200
      if (shouldBypassImmediately(status)) {
        enterPassthrough()
      }
    }
    if (passthrough) {
      return origWrite(chunk as Buffer, encoding as BufferEncoding, callback)
    }
    if (chunk !== undefined && chunk !== null) {
      const buf = toBuffer(chunk, encoding)
      if (bufferedBytes + buf.byteLength > MAX_BUFFERED_RESPONSE_BYTES) {
        enterPassthrough()
        return origWrite(buf, callback)
      }
      chunks.push(buf)
      bufferedBytes += buf.byteLength
    }
    callback?.(null)
    return true
  }) as typeof response.write

  response.end = ((
    chunkOrCallback?: unknown,
    encodingOrCallback?: BufferEncoding | (() => void),
    maybeCallback?: () => void,
  ): ServerResponse => {
    let finalChunk: unknown
    let encoding: BufferEncoding | undefined
    let callback: (() => void) | undefined
    if (typeof chunkOrCallback === 'function') {
      callback = chunkOrCallback as () => void
    } else {
      finalChunk = chunkOrCallback
      if (typeof encodingOrCallback === 'function') {
        callback = encodingOrCallback
      } else {
        encoding = encodingOrCallback
        callback = maybeCallback
      }
    }

    if (ended) return response
    ended = true

    if (passthrough) {
      if (finalChunk !== undefined) return origEnd(finalChunk as Buffer, encoding as BufferEncoding, callback)
      return origEnd(callback)
    }

    if (finalChunk !== undefined && finalChunk !== null) {
      const buf = toBuffer(finalChunk, encoding)
      chunks.push(buf)
      bufferedBytes += buf.byteLength
    }

    const status = pendingStatus ?? response.statusCode ?? 200
    const contentType = response.getHeader('content-type')
    const compressible = isCompressibleContentType(contentType)
    if (compressible) {
      response.setHeader('vary', appendVaryHeader(response.getHeader('vary'), 'Accept-Encoding'))
    }

    const rawBody = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
    chunks.length = 0

    const isHead = request.method === 'HEAD'
    const canCheckConditional = request.method === 'GET' || isHead
    const rawEtag = headerString(response.getHeader('etag'))?.trim()

    if (
      !compressible
      || hasNonIdentityEncoding(response)
      || status < 200
      || status >= 300
      || status === 204
    ) {
      if (
        status === 200 && canCheckConditional && rawEtag
        && matchesRepresentationEtag(request.headers['if-none-match'], rawEtag)
      ) {
        response.removeHeader('content-length')
        response.removeHeader('content-encoding')
        commitHead(304)
        origEnd(callback)
        return response
      }
      if (!isHead && response.getHeader('content-length') === undefined && status !== 204 && status !== 304) {
        response.setHeader('content-length', rawBody.byteLength)
      }
      commitHead()
      origEnd(isHead ? undefined : rawBody, callback)
      return response
    }

    const negotiated = negotiateHttpEncoding(request.headers)
    if (negotiated === 'identity' || rawBody.byteLength < minBytes) {
      // On HEAD requests where the handler omitted the body (`rawBody.byteLength === 0`)
      // but set `ETag` and `Content-Length >= minBytes`, still project the representation ETag for 304 checks.
      const declaredLength = Number(headerString(response.getHeader('content-length')) ?? '0')
      if (isHead && rawBody.byteLength === 0 && negotiated !== 'identity' && declaredLength >= minBytes && rawEtag) {
        const headRepEtag = formatRepresentationEtag(rawEtag, negotiated)
        if (matchesRepresentationEtag(request.headers['if-none-match'], headRepEtag)) {
          response.setHeader('etag', headRepEtag)
          response.removeHeader('content-length')
          commitHead(304)
          origEnd(callback)
          return response
        }
      }
      if (canCheckConditional && rawEtag && matchesRepresentationEtag(request.headers['if-none-match'], rawEtag)) {
        response.removeHeader('content-length')
        commitHead(304)
        origEnd(callback)
        return response
      }
      if (!isHead) {
        response.setHeader('content-length', rawBody.byteLength)
      }
      commitHead()
      origEnd(isHead ? undefined : rawBody, callback)
      return response
    }

    // Fast path before compressing: if an ETag is present and `If-None-Match` already matches
    // the negotiated representation ETag, return 304 immediately with zero compression work.
    if (canCheckConditional && rawEtag) {
      const candidateEtag = formatRepresentationEtag(rawEtag, negotiated)
      if (matchesRepresentationEtag(request.headers['if-none-match'], candidateEtag)) {
        response.setHeader('etag', candidateEtag)
        response.removeHeader('content-length')
        response.removeHeader('content-encoding')
        commitHead(304)
        origEnd(callback)
        return response
      }
    }

    const isText = isTextCompressibleMediaType(contentType)
    const cacheKey = resolveImmutableCacheKey(response, rawBody)
    const compressionPromise = cacheKey
      ? cache.getOrCompress(cacheKey, rawBody, negotiated, isText)
      : compressHttpBuffer(rawBody, negotiated, isText)

    void compressionPromise.then(
      compressed => {
        if (response.destroyed || response.writableEnded) return
        if (compressed.byteLength >= rawBody.byteLength) {
          if (canCheckConditional && rawEtag && matchesRepresentationEtag(request.headers['if-none-match'], rawEtag)) {
            response.removeHeader('content-length')
            commitHead(304)
            origEnd(callback)
            return
          }
          response.setHeader('content-length', rawBody.byteLength)
          commitHead()
          origEnd(isHead ? undefined : rawBody, callback)
          return
        }
        if (rawEtag) {
          const finalEtag = formatRepresentationEtag(rawEtag, negotiated)
          response.setHeader('etag', finalEtag)
          if (canCheckConditional && matchesRepresentationEtag(request.headers['if-none-match'], finalEtag)) {
            response.removeHeader('content-length')
            response.removeHeader('content-encoding')
            commitHead(304)
            origEnd(callback)
            return
          }
        }
        response.setHeader('content-encoding', negotiated)
        response.setHeader('content-length', compressed.byteLength)
        response.setHeader('x-cordisx-decoded-length', String(rawBody.byteLength))
        commitHead()
        origEnd(isHead ? undefined : compressed, callback)
      },
      () => {
        if (response.destroyed || response.writableEnded) return
        response.setHeader('content-length', rawBody.byteLength)
        commitHead()
        origEnd(isHead ? undefined : rawBody, callback)
      },
    )

    return response
  }) as typeof response.end
}
