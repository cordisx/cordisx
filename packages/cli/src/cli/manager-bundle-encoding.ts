import type { DecodedManagerBundle, ManagerHostChunk, ManagerHostCodeReader } from './manager-shared-renderer-code.js'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { brotliCompress, constants as zlibConstants, createBrotliCompress } from 'node:zlib'
import type { ManagerOwner } from './manager-owner.js'
import type { createManagerRendererBootstrap } from './manager-renderer-bootstrap.js'
import {
  compressHttpBuffer,
  DEFAULT_HTTP_COMPRESS_MIN_BYTES,
  negotiateHttpEncoding,
} from './manager-web-compression.js'
import { managerWebJson as json } from './manager-web-http.js'
import { matchesIfNoneMatch } from './manager-web-static-cache.js'

const SHARED_CORE_BROTLI_QUALITY = 6
const BROTLI_MAX_UNCOMPRESSED_METABLOCK = 1 << 24

/** Compress an immutable UTF-8 JavaScript chunk with Brotli text mode. */
export async function compressBrotliText(input: Buffer): Promise<Buffer> {
  return await new Promise((resolve, reject) => {
    brotliCompress(
      input,
      {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: SHARED_CORE_BROTLI_QUALITY,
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

/** Lazily compute and cache the Brotli representation of an immutable Host ESM chunk. */
export function getManagerHostChunkBrotli(chunk: ManagerHostChunk): Promise<Buffer> {
  if (chunk.brotli) return chunk.brotli
  const pending = compressBrotliText(chunk.raw)
  chunk.brotli = pending
  void pending.catch(() => {
    if (chunk.brotli === pending) delete chunk.brotli
  })
  return pending
}

/** Lazily compute and cache the Gzip representation of an immutable Host ESM chunk. */
export function getManagerHostChunkGzip(chunk: ManagerHostChunk): Promise<Buffer> {
  if (chunk.gzip) return chunk.gzip
  const pending = compressHttpBuffer(chunk.raw, 'gzip', true)
  chunk.gzip = pending
  void pending.catch(() => {
    if (chunk.gzip === pending) delete chunk.gzip
  })
  return pending
}

/**
 * Compress immutable shared Host code into a byte-aligned, flushed Brotli
 * stream prefix (no ISLAST metablock). Per-session launch tails can then be
 * appended as independent RFC 7932 metablocks without recompressing the core.
 */
export async function compressBrotliFlushedPrefix(input: Buffer): Promise<Buffer> {
  return await new Promise((resolve, reject) => {
    const stream = createBrotliCompress({
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: SHARED_CORE_BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.byteLength,
      },
    })
    const chunks: Buffer[] = []
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      stream.destroy()
      reject(error)
    }
    stream.on('data', (chunk: Buffer) => chunks.push(chunk))
    stream.on('error', fail)
    const flush = (error?: Error | null) => {
      if (error) return fail(error)
      stream.flush(zlibConstants.BROTLI_OPERATION_FLUSH, () => {
        if (settled) return
        settled = true
        stream.destroy()
        resolve(Buffer.concat(chunks))
      })
    }
    if (input.byteLength > 0) stream.write(input, flush)
    else flush()
  })
}

/**
 * Wrap a per-session launch tail into canonical RFC 7932 uncompressed Brotli
 * metablocks followed by a final empty ISLAST metablock (0x03). Appended to a
 * byte-aligned flushed prefix, this forms a complete standard Brotli stream
 * with zero dictionary coupling to the shared prefix.
 */
export function encodeBrotliUncompressedTail(tail: Buffer): Buffer {
  const blockCount = Math.ceil(tail.byteLength / BROTLI_MAX_UNCOMPRESSED_METABLOCK)
  let headerBytes = 1
  for (let offset = 0; offset < tail.byteLength; offset += BROTLI_MAX_UNCOMPRESSED_METABLOCK) {
    const length = Math.min(BROTLI_MAX_UNCOMPRESSED_METABLOCK, tail.byteLength - offset)
    headerBytes += length - 1 < 0x100000 ? 3 : 4
  }
  const output = Buffer.allocUnsafe(headerBytes + tail.byteLength)
  let writeOffset = 0
  for (let i = 0; i < blockCount; i++) {
    const start = i * BROTLI_MAX_UNCOMPRESSED_METABLOCK
    const length = Math.min(BROTLI_MAX_UNCOMPRESSED_METABLOCK, tail.byteLength - start)
    const mlenMinus1 = length - 1
    if (mlenMinus1 < 0x10000) {
      // ISLAST=0 (1b), MNIBBLES=4 (00, 2b), MLEN-1 (16b), ISUNCOMPRESSED=1 (1b), pad 0000 (4b)
      const bits = (mlenMinus1 << 3) | (1 << 19)
      output[writeOffset++] = bits & 0xff
      output[writeOffset++] = (bits >>> 8) & 0xff
      output[writeOffset++] = (bits >>> 16) & 0xff
    } else if (mlenMinus1 < 0x100000) {
      // ISLAST=0 (1b), MNIBBLES=5 (01, 2b), MLEN-1 (20b), ISUNCOMPRESSED=1 (1b)
      const bits = (1 << 1) | (mlenMinus1 << 3) | (1 << 23)
      output[writeOffset++] = bits & 0xff
      output[writeOffset++] = (bits >>> 8) & 0xff
      output[writeOffset++] = (bits >>> 16) & 0xff
    } else {
      // ISLAST=0 (1b), MNIBBLES=6 (10, 2b), MLEN-1 (24b), ISUNCOMPRESSED=1 (1b), pad 0000 (4b)
      const bits = (2 << 1) | (mlenMinus1 << 3) | (1 << 27)
      output[writeOffset++] = bits & 0xff
      output[writeOffset++] = (bits >>> 8) & 0xff
      output[writeOffset++] = (bits >>> 16) & 0xff
      output[writeOffset++] = (bits >>> 24) & 0xff
    }
    tail.copy(output, writeOffset, start, start + length)
    writeOffset += length
  }
  // ISLAST=1 (1b), ISLASTEMPTY=1 (1b), pad 000000 (6b)
  output[writeOffset++] = 0x03
  return output
}

function strictBrotliAccepted(headers: IncomingHttpHeaders): boolean {
  if (typeof headers['accept-encoding'] !== 'string') return false
  let accepted = false
  let seen = false
  for (const part of headers['accept-encoding'].split(',')) {
    const [coding, ...parameters] = part.trim().toLowerCase().split(';').map(value => value.trim())
    if (coding !== 'br') continue
    if (seen) return false
    seen = true
    if (parameters.length === 0) {
      accepted = true
      continue
    }
    if (parameters.length !== 1) return false
    const match = /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.exec(parameters[0]!)
    if (!match) return false
    accepted = Number(match[1]) > 0
  }
  return accepted
}

/**
 * Determine whether to serve precomputed Brotli for `bundle.js` or `host-*.js`.
 * Explicit `x-cordisx-resource-encoding: br-v1` negotiates Brotli at any size;
 * standard browser/HTTP clients without the worker header negotiate Brotli by default
 * whenever `decodedByteLength >= DEFAULT_HTTP_COMPRESS_MIN_BYTES` (1024 bytes).
 */
export function useBrotliManagerBundle(headers: IncomingHttpHeaders, decodedByteLength = 0): boolean {
  const workerHeader = headers['x-cordisx-resource-encoding']
  if (workerHeader === 'br-v1') return strictBrotliAccepted(headers)
  if (workerHeader !== undefined) return false
  if (decodedByteLength < DEFAULT_HTTP_COMPRESS_MIN_BYTES) return false
  return strictBrotliAccepted(headers) && negotiateHttpEncoding(headers) === 'br'
}

function useGzipManagerAsset(headers: IncomingHttpHeaders, decodedByteLength: number): boolean {
  if (headers['x-cordisx-resource-encoding'] !== undefined) return false
  if (decodedByteLength < DEFAULT_HTTP_COMPRESS_MIN_BYTES) return false
  return negotiateHttpEncoding(headers) === 'gzip'
}

/** The owner-authenticated bootstrap has already checked both representations. */
export function sendManagerBundle(
  request: IncomingMessage,
  response: ServerResponse,
  built: DecodedManagerBundle,
): void {
  if (built.shared?.esm !== undefined) {
    const decodedLength = built.bundle.byteLength
    const compressed = built.brotli.byteLength > 0 && useBrotliManagerBundle(request.headers, decodedLength)
    if (!compressed && useGzipManagerAsset(request.headers, decodedLength)) {
      const snapshot = Buffer.from(built.bundle)
      void compressHttpBuffer(snapshot, 'gzip', true).then(
        gzipped => {
          if (response.destroyed || response.writableEnded) return
          const useGz = gzipped.byteLength < decodedLength
          const out = useGz ? gzipped : snapshot
          response.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'content-length': out.byteLength,
            'cache-control': 'private, no-store, max-age=0',
            'cross-origin-resource-policy': 'same-origin',
            vary: 'Accept-Encoding, X-Cordisx-Resource-Encoding',
            ...(useGz ? { 'content-encoding': 'gzip', 'x-cordisx-decoded-length': String(decodedLength) } : {}),
          })
          response.end(request.method === 'HEAD' ? undefined : out)
        },
        () => {
          if (response.destroyed || response.writableEnded) return
          response.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'content-length': snapshot.byteLength,
            'cache-control': 'private, no-store, max-age=0',
            'cross-origin-resource-policy': 'same-origin',
            vary: 'Accept-Encoding, X-Cordisx-Resource-Encoding',
          })
          response.end(request.method === 'HEAD' ? undefined : snapshot)
        },
      )
      return
    }
    const bytes = compressed ? built.brotli : built.bundle
    response.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'content-length': bytes.byteLength,
      'cache-control': 'private, no-store, max-age=0',
      'cross-origin-resource-policy': 'same-origin',
      vary: 'Accept-Encoding, X-Cordisx-Resource-Encoding',
      ...(compressed ? { 'content-encoding': 'br', 'x-cordisx-decoded-length': String(decodedLength) } : {}),
    })
    response.end(request.method === 'HEAD' ? undefined : bytes)
    return
  }
  const core = built.shared?.bytes
  const coreBrotli = built.shared?.brotliPrefix
  const decodedLength = built.bundle.byteLength + (core?.byteLength ?? 0)
  const canCompress = built.brotli.byteLength > 0
    && (core === undefined || (coreBrotli !== undefined && coreBrotli.byteLength > 0))
  const compressed = canCompress && useBrotliManagerBundle(request.headers, decodedLength)
  if (!compressed && useGzipManagerAsset(request.headers, decodedLength)) {
    const combined = core ? Buffer.concat([core, built.bundle]) : Buffer.from(built.bundle)
    void compressHttpBuffer(combined, 'gzip', true).then(
      gzipped => {
        if (response.destroyed || response.writableEnded) return
        const useGz = gzipped.byteLength < decodedLength
        const out = useGz ? gzipped : combined
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': out.byteLength,
          'cache-control': 'private, no-store, max-age=0',
          'cross-origin-resource-policy': 'same-origin',
          vary: 'Accept-Encoding, X-Cordisx-Resource-Encoding',
          ...(useGz ? { 'content-encoding': 'gzip', 'x-cordisx-decoded-length': String(decodedLength) } : {}),
        })
        response.end(request.method === 'HEAD' ? undefined : out)
      },
      () => {
        if (response.destroyed || response.writableEnded) return
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': combined.byteLength,
          'cache-control': 'private, no-store, max-age=0',
          'cross-origin-resource-policy': 'same-origin',
          vary: 'Accept-Encoding, X-Cordisx-Resource-Encoding',
        })
        response.end(request.method === 'HEAD' ? undefined : combined)
      },
    )
    return
  }
  const prefix = compressed ? coreBrotli : core
  const bytes = compressed ? built.brotli : built.bundle
  response.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'content-length': bytes.byteLength + (prefix?.byteLength ?? 0),
    'cache-control': 'private, no-store, max-age=0',
    'cross-origin-resource-policy': 'same-origin',
    vary: 'Accept-Encoding, X-Cordisx-Resource-Encoding',
    ...(compressed ? { 'content-encoding': 'br', 'x-cordisx-decoded-length': String(decodedLength) } : {}),
  })
  if (request.method !== 'HEAD' && prefix) response.write(prefix)
  response.end(request.method === 'HEAD' ? undefined : bytes)
}

/** Write an immutable content-hashed Host ESM chunk or static runtime entry after authentication. */
export function writeManagerHostChunk(
  request: IncomingMessage,
  response: ServerResponse,
  raw: Buffer,
  compressedBytes?: Buffer,
  encoding: 'br' | 'gzip' = 'br',
  etagBase?: string,
): void {
  const compressed = compressedBytes !== undefined
    && compressedBytes.byteLength > 0
    && compressedBytes.byteLength < raw.byteLength
  const bytes = compressed ? compressedBytes : raw
  const etag = etagBase === undefined
    ? undefined
    : compressed
    ? `"${etagBase}-${encoding}"`
    : `"${etagBase}"`
  const commonHeaders = {
    'cache-control': 'private, max-age=31536000, immutable',
    'content-security-policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    vary: 'Accept-Encoding, X-Cordisx-Resource-Encoding',
    ...(etag === undefined ? {} : { etag }),
  }
  if (etag !== undefined && matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
    response.writeHead(304, commonHeaders)
    response.end()
    return
  }
  response.writeHead(200, {
    ...commonHeaders,
    'content-type': 'text/javascript; charset=utf-8',
    'content-length': bytes.byteLength,
    ...(compressed ? { 'content-encoding': encoding, 'x-cordisx-decoded-length': String(raw.byteLength) } : {}),
  })
  response.end(request.method === 'HEAD' ? undefined : bytes)
}

interface ManagerRendererBundleSession {
  readonly rendererBootstrap?: ReturnType<typeof createManagerRendererBootstrap>
  readonly rendererBundle?: Promise<DecodedManagerBundle>
  resources?: Set<ServerResponse>
}

async function serveImmutableChunkResponse(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly owner: Pick<ManagerOwner, 'isCurrent'>
  readonly session: ManagerRendererBundleSession
  readonly chunk: ManagerHostChunk
  readonly etagBase: string
  readonly activeSession: () => boolean
  readonly retireSession: () => Promise<boolean>
}): Promise<void> {
  const { request, response, owner, session, chunk, etagBase, activeSession, retireSession } = input
  session.resources ??= new Set()
  session.resources.add(response)
  response.once('close', () => session.resources?.delete(response))
  const wantBrotli = useBrotliManagerBundle(request.headers, chunk.raw.byteLength)
  const wantGzip = !wantBrotli && useGzipManagerAsset(request.headers, chunk.raw.byteLength)
  const encoding: 'br' | 'gzip' = wantGzip ? 'gzip' : 'br'
  const compressedBytes = wantBrotli
    ? await getManagerHostChunkBrotli(chunk)
    : wantGzip
    ? await getManagerHostChunkGzip(chunk)
    : undefined
  if (!activeSession() || !await owner.isCurrent().catch(() => false) || !activeSession()) {
    await retireSession()
    json(response, 401, { error: 'UNAUTHORIZED' })
    return
  }
  writeManagerHostChunk(request, response, chunk.raw, compressedBytes, encoding, etagBase)
}

/**
 * Serve the authenticated per-session `/api/renderer/bundle.js` entry,
 * immutable static runtime entry `/api/renderer/bundle/<digest>.js`, and
 * immutable content-hashed `/api/renderer/host/<digest>/<chunk>.js` chunks.
 */
export async function handleManagerRendererBundleHttp(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly target: string
  readonly pathname: string
  readonly owner: Pick<ManagerOwner, 'isCurrent'>
  readonly session: ManagerRendererBundleSession
  readonly hostCode?: ManagerHostCodeReader
  readonly activeSession: () => boolean
  readonly retireSession: () => Promise<boolean>
}): Promise<boolean> {
  const { request, response, target, pathname, owner, session, hostCode, activeSession, retireSession } = input
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  if (target === '/api/renderer/bundle.js') {
    if (!session.rendererBootstrap || !session.rendererBundle) {
      json(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    const built = await session.rendererBundle
    if (!activeSession() || !await session.rendererBootstrap.isSessionCurrent() || !activeSession()) {
      await retireSession()
      json(response, 401, { error: 'UNAUTHORIZED' })
      return true
    }
    session.resources ??= new Set()
    session.resources.add(response)
    response.once('close', () => session.resources?.delete(response))
    sendManagerBundle(request, response, built)
    return true
  }
  if (pathname.startsWith('/api/renderer/bundle/')) {
    const match = /^\/api\/renderer\/bundle\/([a-f0-9]{64})\.js$/u.exec(target)
    const digest = match?.[1]
    if (!digest) {
      json(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    if (!activeSession() || !await owner.isCurrent().catch(() => false) || !activeSession()) {
      await retireSession()
      json(response, 401, { error: 'UNAUTHORIZED' })
      return true
    }
    let staticBundle = hostCode?.current?.staticBundle?.digest === digest
      ? hostCode.current.staticBundle
      : undefined
    if (!staticBundle && session.rendererBootstrap && session.rendererBundle) {
      const built = await session.rendererBundle
      if (!activeSession() || !await owner.isCurrent().catch(() => false) || !activeSession()) {
        await retireSession()
        json(response, 401, { error: 'UNAUTHORIZED' })
        return true
      }
      if (built.shared?.staticBundle?.digest === digest) {
        staticBundle = built.shared.staticBundle
      }
    }
    if (!staticBundle) {
      json(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    await serveImmutableChunkResponse({
      request,
      response,
      owner,
      session,
      chunk: staticBundle,
      etagBase: digest,
      activeSession,
      retireSession,
    })
    return true
  }
  if (!pathname.startsWith('/api/renderer/host/')) return false
  const match = /^\/api\/renderer\/host\/([a-f0-9]{64})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}\.js)$/u.exec(target)
  const digest = match?.[1]
  const chunkPath = match?.[2]
  if (!digest || !chunkPath || chunkPath.includes('..')) {
    json(response, 404, { error: 'NOT_FOUND' })
    return true
  }
  if (!activeSession() || !await owner.isCurrent().catch(() => false) || !activeSession()) {
    await retireSession()
    json(response, 401, { error: 'UNAUTHORIZED' })
    return true
  }
  let chunk = hostCode?.current?.esm && hostCode.current.digest === digest
    ? hostCode.current.esm.chunks.get(chunkPath)
    : undefined
  if (!chunk) {
    if (!session.rendererBootstrap || !session.rendererBundle) {
      json(response, 404, { error: 'NOT_FOUND' })
      return true
    }
    const built = await session.rendererBundle
    if (!activeSession() || !await owner.isCurrent().catch(() => false) || !activeSession()) {
      await retireSession()
      json(response, 401, { error: 'UNAUTHORIZED' })
      return true
    }
    chunk = built.shared?.esm && built.shared.digest === digest
      ? built.shared.esm.chunks.get(chunkPath)
      : undefined
  }
  if (!chunk) {
    json(response, 404, { error: 'NOT_FOUND' })
    return true
  }
  await serveImmutableChunkResponse({
    request,
    response,
    owner,
    session,
    chunk,
    etagBase: `${digest}:${chunkPath}`,
    activeSession,
    retireSession,
  })
  return true
}
