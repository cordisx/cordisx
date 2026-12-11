import { createHash } from 'node:crypto'

const ARCHIVE_MAGIC = Buffer.from('CXHM01\0\0', 'ascii')
const MAX_HOST_CHUNK_COUNT = 1024
const MAX_HOST_ARCHIVE_BYTES = 64 * 1024 * 1024
const HOST_CHUNK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.js$/u

export interface StandaloneHostBundle {
  /** SHA-256 hex digest of the canonical serialized Host ESM module graph. */
  readonly digest: string
  /** Relative filename of the ESM entry chunk (e.g. `host-XXXXXXXX.js`). */
  readonly entry: string
  /** Immutable map from validated chunk filename to UTF-8 JavaScript bytes. */
  readonly chunks: ReadonlyMap<string, Buffer>
  /** Canonical binary archive used for owner-to-web transfer and dev snapshots. */
  readonly archive: Buffer
}

export function isValidHostChunkName(name: string): boolean {
  return HOST_CHUNK_NAME.test(name) && !name.includes('..')
}

function u32(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4)
  bytes.writeUInt32BE(value, 0)
  return bytes
}

/** Serialize an immutable ESM Host chunk graph into a deterministic canonical binary archive. */
export function packStandaloneHostArchive(
  entry: string,
  chunks: ReadonlyMap<string, Uint8Array>,
  maxBytes = MAX_HOST_ARCHIVE_BYTES,
): StandaloneHostBundle {
  if (!isValidHostChunkName(entry) || chunks.size === 0 || chunks.size > MAX_HOST_CHUNK_COUNT) {
    throw new Error('standalone-runtime-bundle-unavailable')
  }
  const names = [...chunks.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const entryBuffer = Buffer.from(entry, 'utf8')
  const normalized = new Map<string, Buffer>()
  let totalBytes = ARCHIVE_MAGIC.byteLength + 4 + entryBuffer.byteLength + 4
  const parts: Buffer[] = [ARCHIVE_MAGIC, u32(entryBuffer.byteLength), entryBuffer, u32(names.length)]
  for (const name of names) {
    if (!isValidHostChunkName(name)) throw new Error('standalone-runtime-bundle-unavailable')
    const raw = chunks.get(name)
    if (!raw) throw new Error('standalone-runtime-bundle-unavailable')
    const content = Buffer.from(raw)
    const nameBuffer = Buffer.from(name, 'utf8')
    totalBytes += 4 + nameBuffer.byteLength + 4 + content.byteLength
    if (totalBytes > maxBytes) throw new Error('standalone-runtime-bundle-unavailable')
    normalized.set(name, content)
    parts.push(u32(nameBuffer.byteLength), nameBuffer, u32(content.byteLength), content)
  }
  if (!normalized.has(entry)) throw new Error('standalone-runtime-bundle-unavailable')
  const archive = Buffer.concat(parts, totalBytes)
  const digest = createHash('sha256').update(archive).digest('hex')
  return { digest, entry, chunks: normalized, archive }
}

/** Strictly parse and validate a canonical Host ESM chunk archive. */
export function unpackStandaloneHostArchive(
  archive: Buffer,
  maxBytes = MAX_HOST_ARCHIVE_BYTES,
): StandaloneHostBundle {
  if (
    !Buffer.isBuffer(archive)
    || archive.byteLength < ARCHIVE_MAGIC.byteLength + 8
    || archive.byteLength > maxBytes
    || !archive.subarray(0, ARCHIVE_MAGIC.byteLength).equals(ARCHIVE_MAGIC)
  ) {
    throw new Error('MANAGER_BUNDLE_INVALID')
  }
  let offset = ARCHIVE_MAGIC.byteLength
  const readU32 = (): number => {
    if (offset + 4 > archive.byteLength) throw new Error('MANAGER_BUNDLE_INVALID')
    const value = archive.readUInt32BE(offset)
    offset += 4
    return value
  }
  const entryLength = readU32()
  if (entryLength === 0 || entryLength > 256 || offset + entryLength > archive.byteLength) {
    throw new Error('MANAGER_BUNDLE_INVALID')
  }
  const entry = archive.subarray(offset, offset + entryLength).toString('utf8')
  offset += entryLength
  if (!isValidHostChunkName(entry)) throw new Error('MANAGER_BUNDLE_INVALID')
  const fileCount = readU32()
  if (fileCount === 0 || fileCount > MAX_HOST_CHUNK_COUNT) throw new Error('MANAGER_BUNDLE_INVALID')
  const chunks = new Map<string, Buffer>()
  let previousName: string | undefined
  for (let index = 0; index < fileCount; index++) {
    const nameLength = readU32()
    if (nameLength === 0 || nameLength > 256 || offset + nameLength > archive.byteLength) {
      throw new Error('MANAGER_BUNDLE_INVALID')
    }
    const name = archive.subarray(offset, offset + nameLength).toString('utf8')
    offset += nameLength
    if (!isValidHostChunkName(name) || (previousName !== undefined && name <= previousName)) {
      throw new Error('MANAGER_BUNDLE_INVALID')
    }
    previousName = name
    const contentLength = readU32()
    if (offset + contentLength > archive.byteLength) throw new Error('MANAGER_BUNDLE_INVALID')
    // Copy each chunk slice so clearing/detaching any external buffer cannot mutate cached chunks.
    chunks.set(name, Buffer.from(archive.subarray(offset, offset + contentLength)))
    offset += contentLength
  }
  if (offset !== archive.byteLength || !chunks.has(entry)) throw new Error('MANAGER_BUNDLE_INVALID')
  const digest = createHash('sha256').update(archive).digest('hex')
  return { digest, entry, chunks, archive }
}
