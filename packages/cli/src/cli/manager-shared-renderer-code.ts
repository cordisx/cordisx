import { StandaloneRendererSource } from '../launcher/standalone-renderer-source.js'
import { compressBrotliFlushedPrefix, encodeBrotliUncompressedTail } from './manager-bundle-encoding.js'
import {
  decodeManagerRendererBundle,
  decodeManagerRendererBundleForTransport,
  encodeManagerRendererBundle,
  MANAGER_BUNDLE_ENVELOPE_LIMIT,
  MANAGER_BUNDLE_OUTPUT_LIMIT,
} from './manager-renderer-bundle-codec.js'

const contract = 'cordisx.manager-renderer-composition/v1'

/** The service supplies its compiled Host entry, never a caller-selected prefix. */
export class ManagerHostCodeEncoder {
  private code?: { source: string; encoded: ReturnType<typeof encodeManagerRendererBundle> }

  warm(source: string): ReturnType<typeof encodeManagerRendererBundle> {
    if (this.code?.source === source) return this.code.encoded
    const bytes = Buffer.from(source)
    const encoded = encodeManagerRendererBundle(bytes)
    bytes.fill(0)
    this.code = { source, encoded }
    void encoded.catch(() => {
      if (this.code?.encoded === encoded) delete this.code
    })
    return encoded
  }

  async encodeSource(source: StandaloneRendererSource, knownDigest: string | undefined) {
    const byteLength = Buffer.byteLength(source.runtime) + Buffer.byteLength(source.launch)
    if (byteLength > MANAGER_BUNDLE_OUTPUT_LIMIT) throw new Error('MANAGER_BUNDLE_TOO_LARGE')
    if (knownDigest !== undefined) {
      const tail = Buffer.from(source.launch)
      try {
        const [core, launch] = await Promise.all([this.warm(source.runtime), encodeManagerRendererBundle(tail)])
        const response = { contract, digest: core.sha256, ...(knownDigest === core.sha256 ? {} : { core }), launch }
        if (Buffer.byteLength(JSON.stringify(response)) <= MANAGER_BUNDLE_ENVELOPE_LIMIT) return response
      } finally {
        tail.fill(0)
      }
    }
    const full = Buffer.allocUnsafe(byteLength)
    try {
      const offset = full.write(source.runtime)
      full.write(source.launch, offset)
      return await encodeManagerRendererBundle(full)
    } finally {
      full.fill(0)
    }
  }
}

export interface ManagerHostCode {
  readonly digest: string
  readonly bytes: Buffer
  /** Byte-aligned, flushed Brotli stream prefix for `bytes` (no ISLAST metablock). */
  readonly brotliPrefix?: Buffer
}

export interface DecodedManagerBundle {
  /** Private launch bytes for a negotiated core, otherwise the complete legacy bundle. */
  readonly bundle: Buffer
  /**
   * Compressed transport bytes: a full Brotli stream when `shared` is absent, or
   * RFC 7932 tail frames meant to follow `shared.brotliPrefix` when `shared` is set.
   */
  readonly brotli: Buffer
  readonly shared?: ManagerHostCode
}

/** Check all bytes, including a secret spanning the immutable-core/private-launch boundary. */
export function managerBundleContains(built: DecodedManagerBundle, value: string): boolean {
  if (built.bundle.includes(value)) return true
  const core = built.shared?.bytes
  if (!core) return false
  if (core.includes(value)) return true
  const bytes = Buffer.from(value)
  if (bytes.length < 2) return false
  const edge = bytes.length - 1
  const boundary = Buffer.concat([core.subarray(-edge), built.bundle.subarray(0, edge)])
  try {
    return boundary.includes(bytes)
  } finally {
    bytes.fill(0)
    boundary.fill(0)
  }
}

// Coalesce only byte-for-byte equivalent authenticated envelopes. A peer-provided digest
// on its own is never evidence that this particular encoded payload passed verification.
const coreKeys = ['contract', 'encoding', 'byteLength', 'sha256', 'payload'] as const
function sameCoreEnvelope(first: unknown, second: unknown): boolean {
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object') return false
  if (Object.keys(first).length !== coreKeys.length || Object.keys(second).length !== coreKeys.length) return false
  return coreKeys.every(key =>
    Object.hasOwn(first, key) && Object.hasOwn(second, key)
    && (first as Record<string, unknown>)[key] === (second as Record<string, unknown>)[key]
  )
}

/** Owned by exactly one Manager Web server and authenticated owner generation. */
export class ManagerHostCodeReader {
  current?: ManagerHostCode
  private pending?: { envelope: unknown; result: Promise<ManagerHostCode> }

  private async verifyCore(envelope: unknown, digest: string): Promise<ManagerHostCode> {
    if (this.pending && sameCoreEnvelope(this.pending.envelope, envelope)) return await this.pending.result
    const result = decodeManagerRendererBundle(envelope).then(async bytes => {
      try {
        return { bytes, digest, brotliPrefix: await compressBrotliFlushedPrefix(bytes) }
      } catch (error) {
        bytes.fill(0)
        throw error
      }
    })
    this.pending = { envelope, result }
    try {
      return await result
    } finally {
      if (this.pending?.result === result) delete this.pending
    }
  }

  async decode(value: unknown, offered: ManagerHostCode | undefined): Promise<DecodedManagerBundle> {
    const parts = value as Record<string, unknown> | null
    if (parts?.contract !== contract) return await decodeManagerRendererBundleForTransport(value)
    const { core, digest, launch } = parts
    if (
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)
      || Object.keys(parts).some(k => !['contract', 'digest', 'launch', 'core'].includes(k))
    ) {
      throw new Error('MANAGER_BUNDLE_INVALID')
    }
    let shared: ManagerHostCode
    if (core !== undefined) {
      if ((core as Record<string, unknown> | null)?.sha256 !== digest) throw new Error('MANAGER_BUNDLE_INTEGRITY')
      shared = await this.verifyCore(core, digest)
    } else {
      if (!offered || offered.digest !== digest) throw new Error('MANAGER_BUNDLE_INTEGRITY')
      shared = offered
    }
    const tail = await decodeManagerRendererBundle(launch)
    if (shared.bytes.length + tail.length > MANAGER_BUNDLE_OUTPUT_LIMIT) {
      tail.fill(0)
      throw new Error('MANAGER_BUNDLE_TOO_LARGE')
    }
    let brotli: Buffer = Buffer.alloc(0)
    if (shared.brotliPrefix && shared.brotliPrefix.byteLength > 0) {
      const framedTail = encodeBrotliUncompressedTail(tail)
      if (shared.brotliPrefix.byteLength + framedTail.byteLength <= MANAGER_BUNDLE_OUTPUT_LIMIT) {
        brotli = framedTail
      } else {
        framedTail.fill(0)
      }
    }
    return { bundle: tail, brotli, shared }
  }
}
