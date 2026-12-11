import { type StandaloneHostBundle, unpackStandaloneHostArchive } from '../launcher/standalone-host-archive.js'
import { StandaloneRendererSource } from '../launcher/standalone-renderer-source.js'
import {
  compressBrotliFlushedPrefix,
  encodeBrotliUncompressedTail,
  getManagerHostChunkBrotli,
} from './manager-bundle-encoding.js'
import {
  decodeManagerRendererBundle,
  decodeManagerRendererBundleForTransport,
  encodeManagerRendererBundle,
  MANAGER_BUNDLE_ENVELOPE_LIMIT,
  MANAGER_BUNDLE_OUTPUT_LIMIT,
} from './manager-renderer-bundle-codec.js'

const contract = 'cordisx.manager-renderer-composition/v1'
const esmHostContract = 'cordisx.manager-renderer-esm-host/v1'

/** The service supplies its compiled Host entry, never a caller-selected prefix. */
export class ManagerHostCodeEncoder {
  private code?: { source: string; encoded: ReturnType<typeof encodeManagerRendererBundle> }
  private hostCode?: { digest: string; encoded: ReturnType<typeof encodeManagerRendererBundle> }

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

  warmHost(host: StandaloneHostBundle): ReturnType<typeof encodeManagerRendererBundle> {
    if (this.hostCode?.digest === host.digest) return this.hostCode.encoded
    const encoded = encodeManagerRendererBundle(host.archive)
    this.hostCode = { digest: host.digest, encoded }
    void encoded.catch(() => {
      if (this.hostCode?.encoded === encoded) delete this.hostCode
    })
    return encoded
  }

  async encodeSource(source: StandaloneRendererSource, knownDigest: string | undefined) {
    if (source.host !== undefined) {
      if (knownDigest === undefined) throw new Error('MANAGER_BUNDLE_INVALID')
      const launchLength = Buffer.byteLength(source.launch)
      if (source.host.archive.byteLength + launchLength > MANAGER_BUNDLE_OUTPUT_LIMIT) {
        throw new Error('MANAGER_BUNDLE_TOO_LARGE')
      }
      const tail = Buffer.from(source.launch)
      try {
        const [core, launch] = await Promise.all([this.warmHost(source.host), encodeManagerRendererBundle(tail)])
        if (core.sha256 !== source.host.digest) throw new Error('MANAGER_BUNDLE_INTEGRITY')
        const response = {
          contract: esmHostContract,
          digest: source.host.digest,
          ...(knownDigest === source.host.digest ? {} : { core }),
          launch,
        }
        if (Buffer.byteLength(JSON.stringify(response)) > MANAGER_BUNDLE_ENVELOPE_LIMIT) {
          throw new Error('MANAGER_BUNDLE_TOO_LARGE')
        }
        return response
      } finally {
        tail.fill(0)
      }
    }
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

export interface ManagerHostChunk {
  readonly raw: Buffer
  /** Lazily computed & cached Brotli-compressed representation of `raw`. */
  brotli?: Promise<Buffer>
}

export interface ManagerHostCode {
  readonly digest: string
  readonly bytes: Buffer
  /** Byte-aligned, flushed Brotli stream prefix for legacy `bytes` (no ISLAST metablock). */
  readonly brotliPrefix?: Buffer
  /** Immutable content-hashed ESM chunks served at `/api/renderer/host/<digest>/<chunk>`. */
  readonly esm?: {
    readonly entry: string
    readonly chunks: ReadonlyMap<string, ManagerHostChunk>
  }
}

export interface DecodedManagerBundle {
  /** Private launch bytes for a negotiated core/ESM host, otherwise the complete legacy bundle. */
  readonly bundle: Buffer
  /**
   * Compressed transport bytes: a full Brotli stream for legacy single-envelope or
   * ESM-host launch bundles, or RFC 7932 tail frames meant to follow `shared.brotliPrefix`.
   */
  readonly brotli: Buffer
  readonly shared?: ManagerHostCode
}

/** Check all bytes, including a secret spanning the legacy immutable-core/private-launch boundary. */
export function managerBundleContains(built: DecodedManagerBundle, value: string): boolean {
  if (built.bundle.includes(value)) return true
  if (built.shared?.esm !== undefined) {
    for (const chunk of built.shared.esm.chunks.values()) {
      if (chunk.raw.includes(value)) return true
    }
    return false
  }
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
  private pending?: { envelope: unknown; esm: boolean; result: Promise<ManagerHostCode> }

  private async verifyCore(envelope: unknown, digest: string): Promise<ManagerHostCode> {
    if (this.pending && !this.pending.esm && sameCoreEnvelope(this.pending.envelope, envelope)) {
      return await this.pending.result
    }
    const result = decodeManagerRendererBundle(envelope).then(async bytes => {
      try {
        return { bytes, digest, brotliPrefix: await compressBrotliFlushedPrefix(bytes) }
      } catch (error) {
        bytes.fill(0)
        throw error
      }
    })
    this.pending = { envelope, esm: false, result }
    try {
      return await result
    } finally {
      if (this.pending?.result === result) delete this.pending
    }
  }

  private async verifyEsmHost(envelope: unknown, digest: string): Promise<ManagerHostCode> {
    if (this.pending && this.pending.esm && sameCoreEnvelope(this.pending.envelope, envelope)) {
      return await this.pending.result
    }
    const result = decodeManagerRendererBundle(envelope).then(bytes => {
      try {
        const unpacked = unpackStandaloneHostArchive(bytes)
        if (unpacked.digest !== digest) throw new Error('MANAGER_BUNDLE_INTEGRITY')
        const chunks = new Map<string, ManagerHostChunk>()
        for (const [name, raw] of unpacked.chunks) chunks.set(name, { raw })
        const entryChunk = chunks.get(unpacked.entry)
        // Warm the entry chunk's Brotli stream in parallel with the browser receiving bootstrap.
        if (entryChunk) void getManagerHostChunkBrotli(entryChunk).catch(() => undefined)
        return { digest, bytes, esm: { entry: unpacked.entry, chunks } }
      } catch (error) {
        bytes.fill(0)
        throw error
      }
    })
    this.pending = { envelope, esm: true, result }
    try {
      return await result
    } finally {
      if (this.pending?.result === result) delete this.pending
    }
  }

  async decode(value: unknown, offered: ManagerHostCode | undefined): Promise<DecodedManagerBundle> {
    const parts = value as Record<string, unknown> | null
    if (parts?.contract === esmHostContract) {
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
        shared = await this.verifyEsmHost(core, digest)
      } else {
        if (!offered || offered.digest !== digest || offered.esm === undefined) {
          throw new Error('MANAGER_BUNDLE_INTEGRITY')
        }
        shared = offered
      }
      const decodedLaunch = await decodeManagerRendererBundleForTransport(launch)
      if (shared.bytes.length + decodedLaunch.bundle.length > MANAGER_BUNDLE_OUTPUT_LIMIT) {
        decodedLaunch.bundle.fill(0)
        decodedLaunch.brotli.fill(0)
        throw new Error('MANAGER_BUNDLE_TOO_LARGE')
      }
      return { bundle: decodedLaunch.bundle, brotli: decodedLaunch.brotli, shared }
    }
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
      if (!offered || offered.digest !== digest || offered.esm !== undefined) {
        throw new Error('MANAGER_BUNDLE_INTEGRITY')
      }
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
