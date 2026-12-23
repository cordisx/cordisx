import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, readdir, realpath, rename, stat, unlink } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_TURN_FILES,
  ATTACHMENT_MAX_TURN_TOTAL_BYTES,
  type CordisXStagedAttachment,
  isStagedImageMediaType,
  validStagedAttachment,
} from '../platform-attachments.js'

export const ATTACHMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const ATTACHMENT_MAX_DIR_FILES = 500
export const PROFILE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u
export const SAFE_ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.java': 'text/x-java-source',
  '.sh': 'text/x-shellscript',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.log': 'text/plain',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.tgz': 'application/gzip',
}

export class AttachmentStagingError extends Error {
  constructor(
    readonly code: 'invalid-request' | 'file-too-large' | 'invalid-path' | 'not-found' | 'staging-failed',
    message: string,
  ) {
    super(message)
    this.name = 'AttachmentStagingError'
  }
}

export function sanitizeAttachmentFilename(rawName: string): string {
  const base = path.posix.basename(rawName.replaceAll('\\', '/')).trim()
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[^A-Za-z0-9._-]/gu, '_')
    .replace(/^\.+/u, '')
    .replace(/_{2,}/gu, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment'
  if (cleaned.length <= 96) return cleaned
  const ext = path.posix.extname(cleaned)
  if (ext.length > 0 && ext.length <= 16) {
    const stem = cleaned.slice(0, 96 - ext.length).replace(/[._-]+$/u, '') || 'file'
    return `${stem}${ext}`
  }
  return cleaned.slice(0, 96)
}

export function cleanDisplayFilename(rawName: string): string {
  const base = path.posix.basename(rawName.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/gu, '').trim()
  if (!base || base === '.' || base === '..') return 'attachment'
  return base.slice(0, 256)
}

export function sniffImageMediaType(head: Uint8Array): string | undefined {
  if (
    head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) return 'image/png'
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (
    head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
    && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50
  ) return 'image/webp'
  if (
    head.length >= 6 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38
    && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61
  ) return 'image/gif'
  return undefined
}

export function inferAttachmentMediaType(
  name: string,
  declared?: string,
  headBytes?: Uint8Array,
): { readonly mediaType: string; readonly isImage: boolean } {
  const sniffed = headBytes ? sniffImageMediaType(headBytes) : undefined
  if (sniffed) return { mediaType: sniffed, isImage: true }
  const normalizedDeclared = declared?.split(';', 1)[0]?.trim().toLowerCase()
  const validDeclared = normalizedDeclared
      && /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u.test(normalizedDeclared)
      && normalizedDeclared !== 'application/octet-stream'
    ? normalizedDeclared
    : undefined
  const ext = path.posix.extname(name.toLowerCase())
  const byExt = EXTENSION_MIME[ext]
  const mediaType = validDeclared ?? byExt ?? 'application/octet-stream'
  return { mediaType, isImage: isStagedImageMediaType(mediaType) }
}

export function attachmentStagingRoot(homeDir: string, profileId: string): string {
  if (!homeDir || !path.isAbsolute(homeDir)) {
    throw new AttachmentStagingError('invalid-path', 'Attachment staging homeDir must be absolute')
  }
  if (!PROFILE_ID_PATTERN.test(profileId) || profileId === '.' || profileId === '..' || profileId.includes('..')) {
    throw new AttachmentStagingError('invalid-path', 'Invalid profileId for attachment staging')
  }
  return path.join(path.resolve(homeDir), 'attachments', profileId)
}

async function ensureStagingDir(homeDir: string, profileId: string): Promise<string> {
  const dir = attachmentStagingRoot(homeDir, profileId)
  await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 })
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => undefined)
  return await realpath(dir)
}

/** Delete stale or excess staged attachments in a profile directory. */
export async function pruneStagedAttachments(
  homeDir: string,
  profileId: string,
  options: {
    readonly now?: number
    readonly retentionMs?: number
    readonly maxFiles?: number
  } = {},
): Promise<number> {
  const now = options.now ?? Date.now()
  const retentionMs = options.retentionMs ?? ATTACHMENT_RETENTION_MS
  const maxFiles = options.maxFiles ?? ATTACHMENT_MAX_DIR_FILES
  const dir = attachmentStagingRoot(homeDir, profileId)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return 0
  }
  const files: { name: string; fullPath: string; mtimeMs: number }[] = []
  for (const name of entries) {
    if (name.startsWith('.tmp-')) continue
    const fullPath = path.join(dir, name)
    try {
      const info = await lstat(fullPath)
      if (!info.isFile()) continue
      files.push({ name, fullPath, mtimeMs: info.mtimeMs })
    } catch { /* ignore raced deletions */ }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let removed = 0
  const cutoff = now - retentionMs
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!
    const remainingAfter = files.length - removed
    if (file.mtimeMs < cutoff || remainingAfter > maxFiles) {
      try {
        await unlink(file.fullPath)
        removed += 1
      } catch { /* ignore raced deletions */ }
    }
  }
  return removed
}

/** Stream raw binary chunks directly to disk under `~/.cordisx/attachments/<profileId>/<uuid>-<sanitizedFilename>`. */
export async function stageAttachmentStream(options: {
  readonly homeDir: string
  readonly profileId: string
  readonly name: string
  readonly mediaType?: string
  readonly stream: AsyncIterable<Uint8Array | Buffer>
  readonly maxBytes?: number
  readonly skipPrune?: boolean
}): Promise<CordisXStagedAttachment> {
  const maxBytes = options.maxBytes ?? ATTACHMENT_MAX_FILE_BYTES
  const displayName = cleanDisplayFilename(options.name)
  const sanitized = sanitizeAttachmentFilename(displayName)
  const id = `${randomUUID()}-${sanitized}`
  const canonicalDir = await ensureStagingDir(options.homeDir, options.profileId)
  const tempPath = path.join(canonicalDir, `.tmp-${randomUUID()}`)
  const finalPath = path.join(canonicalDir, id)

  const hash = createHash('sha256')
  const headChunks: Uint8Array[] = []
  let headBytes = 0
  let totalBytes = 0

  const writer = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
  const writeChunk = (chunk: Uint8Array) =>
    new Promise<void>((resolve, reject) => {
      if (writer.write(chunk)) {
        resolve()
        return
      }
      const onDrain = () => {
        writer.off('error', onError)
        resolve()
      }
      const onError = (error: Error) => {
        writer.off('drain', onDrain)
        reject(error)
      }
      writer.once('drain', onDrain)
      writer.once('error', onError)
    })

  try {
    for await (const rawChunk of options.stream) {
      const chunk = rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk)
      if (chunk.byteLength === 0) continue
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        throw new AttachmentStagingError(
          'file-too-large',
          `Attachment exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MiB`,
        )
      }
      hash.update(chunk)
      if (headBytes < 16) {
        const take = chunk.subarray(0, Math.min(chunk.byteLength, 16 - headBytes))
        headChunks.push(take)
        headBytes += take.byteLength
      }
      await writeChunk(chunk)
    }
    await new Promise<void>((resolve, reject) => {
      writer.once('error', reject)
      writer.end(() => resolve())
    })
    await rename(tempPath, finalPath)
    await chmod(finalPath, 0o600).catch(() => undefined)
  } catch (error) {
    writer.destroy()
    await unlink(tempPath).catch(() => undefined)
    if (error instanceof AttachmentStagingError) throw error
    throw new AttachmentStagingError('staging-failed', 'Failed to stage attachment on disk')
  }

  const head = new Uint8Array(headBytes)
  let offset = 0
  for (const part of headChunks) {
    head.set(part, offset)
    offset += part.byteLength
  }
  const { mediaType, isImage } = inferAttachmentMediaType(displayName, options.mediaType, head)
  const canonicalFile = await realpath(finalPath)
  if (!canonicalFile.startsWith(`${canonicalDir}${path.sep}`)) {
    await unlink(finalPath).catch(() => undefined)
    throw new AttachmentStagingError('invalid-path', 'Staged attachment escaped staging directory')
  }
  if (!options.skipPrune) {
    void pruneStagedAttachments(options.homeDir, options.profileId).catch(() => undefined)
  }
  return {
    id,
    name: displayName,
    path: canonicalFile,
    mediaType,
    size: totalBytes,
    sha256: hash.digest('hex'),
    isImage,
  }
}

export async function stageAttachmentBuffer(options: {
  readonly homeDir: string
  readonly profileId: string
  readonly name: string
  readonly mediaType?: string
  readonly bytes: Uint8Array
  readonly maxBytes?: number
  readonly skipPrune?: boolean
}): Promise<CordisXStagedAttachment> {
  async function* singleChunk(): AsyncIterable<Uint8Array> {
    yield options.bytes
  }
  return await stageAttachmentStream({
    homeDir: options.homeDir,
    profileId: options.profileId,
    name: options.name,
    ...(options.mediaType === undefined ? {} : { mediaType: options.mediaType }),
    stream: singleChunk(),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.skipPrune === undefined ? {} : { skipPrune: options.skipPrune }),
  })
}

export async function removeStagedAttachment(options: {
  readonly homeDir: string
  readonly profileId: string
  readonly id: string
}): Promise<boolean> {
  if (!SAFE_ATTACHMENT_ID_PATTERN.test(options.id) || options.id.includes('..')) {
    throw new AttachmentStagingError('invalid-path', 'Invalid staged attachment id')
  }
  const dir = attachmentStagingRoot(options.homeDir, options.profileId)
  let canonicalDir: string
  try {
    canonicalDir = await realpath(dir)
  } catch {
    return false
  }
  const candidate = path.join(canonicalDir, options.id)
  let info
  try {
    info = await lstat(candidate)
  } catch {
    return false
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new AttachmentStagingError('invalid-path', 'Refusing to remove non-regular staged attachment')
  }
  const canonicalFile = await realpath(candidate)
  if (!canonicalFile.startsWith(`${canonicalDir}${path.sep}`)) {
    throw new AttachmentStagingError('invalid-path', 'Attachment path escapes staging directory')
  }
  await unlink(canonicalFile)
  return true
}

/**
 * Verify that every staged attachment resides strictly inside `~/.cordisx/attachments/<profileId>/`
 * (or the supplied `stagingDir`), is a real regular file without symlinks escaping the root,
 * and conforms to per-file and per-turn size and count limits.
 */
export async function verifyStagedAttachments(options: {
  readonly attachments: readonly CordisXStagedAttachment[]
  readonly homeDir?: string
  readonly profileId?: string
  readonly stagingDir?: string
}): Promise<readonly CordisXStagedAttachment[]> {
  if (options.attachments.length === 0 || options.attachments.length > ATTACHMENT_MAX_TURN_FILES) {
    throw new AttachmentStagingError('invalid-request', 'Invalid staged attachment count')
  }
  let canonicalRoot: string | undefined
  if (options.stagingDir !== undefined) {
    canonicalRoot = await realpath(options.stagingDir).catch(() => undefined)
    if (!canonicalRoot) throw new AttachmentStagingError('invalid-path', 'Staging directory does not exist')
  } else if (options.homeDir !== undefined && options.profileId !== undefined) {
    const dir = attachmentStagingRoot(options.homeDir, options.profileId)
    canonicalRoot = await realpath(dir).catch(() => undefined)
    if (!canonicalRoot) throw new AttachmentStagingError('invalid-path', 'Staging directory does not exist')
  }

  let totalBytes = 0
  const verified: CordisXStagedAttachment[] = []
  const seen = new Set<string>()
  for (const item of options.attachments) {
    if (!validStagedAttachment(item) || seen.has(item.id)) {
      throw new AttachmentStagingError('invalid-request', 'Invalid staged attachment metadata')
    }
    seen.add(item.id)
    if (item.path.includes('\0') || item.path.split(/[\\/]/u).includes('..')) {
      throw new AttachmentStagingError('invalid-path', 'Path traversal rejected in staged attachment')
    }
    if (!SAFE_ATTACHMENT_ID_PATTERN.test(item.id) || item.id.includes('..')) {
      throw new AttachmentStagingError('invalid-path', 'Invalid staged attachment id')
    }
    if (path.basename(item.path) !== item.id) {
      throw new AttachmentStagingError('invalid-path', 'Staged attachment id does not match filename')
    }
    let linkStat
    try {
      linkStat = await lstat(item.path)
    } catch {
      throw new AttachmentStagingError('not-found', `Staged attachment not found: ${item.name}`)
    }
    if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
      throw new AttachmentStagingError('invalid-path', 'Staged attachment must be a regular file')
    }
    const canonicalPath = await realpath(item.path)
    if (path.basename(canonicalPath) !== item.id) {
      throw new AttachmentStagingError('invalid-path', 'Staged attachment id does not match canonical filename')
    }
    if (canonicalRoot !== undefined) {
      if (!canonicalPath.startsWith(`${canonicalRoot}${path.sep}`)) {
        throw new AttachmentStagingError('invalid-path', 'Staged attachment escapes profile staging directory')
      }
    } else {
      // Even when called without explicit profile context, verify the canonical parent structure is
      // `.../attachments/<profileId>/<id>` and has no traversal.
      const profileDir = path.dirname(canonicalPath)
      const attachmentsDir = path.dirname(profileDir)
      if (
        path.basename(attachmentsDir) !== 'attachments'
        || !PROFILE_ID_PATTERN.test(path.basename(profileDir))
      ) {
        throw new AttachmentStagingError('invalid-path', 'Staged attachment is outside CordisX attachments directory')
      }
    }
    const fileInfo = await stat(canonicalPath)
    if (!fileInfo.isFile() || fileInfo.size > ATTACHMENT_MAX_FILE_BYTES) {
      throw new AttachmentStagingError('file-too-large', 'Staged attachment exceeds size limit')
    }
    totalBytes += fileInfo.size
    if (totalBytes > ATTACHMENT_MAX_TURN_TOTAL_BYTES) {
      throw new AttachmentStagingError('file-too-large', 'Combined staged attachments exceed 50 MiB limit')
    }
    verified.push({
      ...item,
      path: canonicalPath,
      size: fileInfo.size,
      isImage: item.isImage && isStagedImageMediaType(item.mediaType),
    })
  }
  return verified
}

/** Parse a `multipart/form-data` single-file upload within `maxBytes` + small header allowance. */
export async function parseMultipartSingleFile(
  request: IncomingMessage,
  contentType: string,
  maxBytes = ATTACHMENT_MAX_FILE_BYTES,
): Promise<{ readonly name: string; readonly mediaType?: string; readonly bytes: Uint8Array }> {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/iu.exec(contentType)
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2]
  if (!boundary || boundary.length > 128) {
    throw new AttachmentStagingError('invalid-request', 'Missing multipart boundary')
  }
  const maxBodyBytes = maxBytes + 64 * 1024
  const chunks: Buffer[] = []
  let received = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    received += buf.byteLength
    if (received > maxBodyBytes) {
      throw new AttachmentStagingError(
        'file-too-large',
        `Attachment exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MiB`,
      )
    }
    chunks.push(buf)
  }
  const body = Buffer.concat(chunks, received)
  const delimiter = Buffer.from(`--${boundary}`)
  const headerSep = Buffer.from('\r\n\r\n')
  let offset = body.indexOf(delimiter)
  while (offset !== -1) {
    const partStart = offset + delimiter.byteLength
    if (body[partStart] === 0x2d && body[partStart + 1] === 0x2d) break
    const contentStart = body[partStart] === 0x0d && body[partStart + 1] === 0x0a ? partStart + 2 : partStart
    const nextDelimiter = body.indexOf(delimiter, contentStart)
    if (nextDelimiter === -1) break
    const headerEnd = body.indexOf(headerSep, contentStart)
    if (headerEnd !== -1 && headerEnd < nextDelimiter) {
      const headersText = body.subarray(contentStart, headerEnd).toString('utf8')
      const disposition = /^content-disposition:\s*(.+)$/imu.exec(headersText)?.[1] ?? ''
      const filenameStar = /filename\*\s*=\s*utf-8''([^;\r\n]+)/iu.exec(disposition)?.[1]
      const filenamePlain = /filename\s*=\s*"([^"\r\n]*)"|filename\s*=\s*([^;\r\n]+)/iu.exec(disposition)
      const rawFilename = filenameStar
        ? decodeURIComponent(filenameStar)
        : filenamePlain?.[1] ?? filenamePlain?.[2]?.trim()
      if (rawFilename !== undefined) {
        const partMediaType = /^content-type:\s*([^\r\n;]+)/imu.exec(headersText)?.[1]?.trim()
        let dataEnd = nextDelimiter
        if (dataEnd >= 2 && body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2
        const bytes = new Uint8Array(
          body.buffer,
          body.byteOffset + headerEnd + 4,
          Math.max(0, dataEnd - (headerEnd + 4)),
        )
        if (bytes.byteLength > maxBytes) {
          throw new AttachmentStagingError(
            'file-too-large',
            `Attachment exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MiB`,
          )
        }
        return {
          name: rawFilename || 'attachment',
          ...(partMediaType ? { mediaType: partMediaType } : {}),
          bytes,
        }
      }
    }
    offset = nextDelimiter
  }
  throw new AttachmentStagingError('invalid-request', 'Multipart upload did not include a file part')
}
