import { createHash } from 'node:crypto'
import { build, type Plugin } from 'esbuild'
import {
  isValidHostChunkName,
  type StandaloneHostBundle,
  unpackStandaloneHostArchive,
} from '../launcher/standalone-host-archive.js'
import { StandaloneRendererSource } from '../launcher/standalone-renderer-source.js'
import { resourceRegistryInstallSource } from '../launcher/plugin-generation-artifact-server.js'
import { markEsbuildActive } from './service-owner-watchdog.js'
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
const hostChunkPrefix = '/api/renderer/host/'
const inlineLaunchVirtual = 'virtual:cordisx-inline-launch'
const inlineLaunchNamespace = 'cordisx-inline-launch'
const inlineHostNamespace = 'cordisx-inline-host'

/**
 * Flatten split ESM Host chunks and a private launch into one self-contained ESM
 * module for peers that omit `knownDigest` negotiation and expect a single
 * `cordisx.manager-renderer-bundle/v1` envelope. Resolves only the exact
 * owner-verified Host chunk graph and browser-origin runtime dynamic imports.
 */
async function inlineStandaloneHostBundle(host: StandaloneHostBundle, launch: string): Promise<Uint8Array> {
  if (!/^[a-f0-9]{64}$/u.test(host.digest) || !isValidHostChunkName(host.entry) || !host.chunks.has(host.entry)) {
    throw new Error('MANAGER_BUNDLE_INVALID')
  }
  if (createHash('sha256').update(host.archive).digest('hex') !== host.digest) {
    throw new Error('MANAGER_BUNDLE_INTEGRITY')
  }
  const entrySpecifier = `${hostChunkPrefix}${host.digest}/${host.entry}`
  const plugin: Plugin = {
    name: 'cordisx-inline-standalone-host',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^virtual:cordisx-inline-launch$/ }, args =>
        args.kind === 'entry-point'
          ? { path: 'launch.js', namespace: inlineLaunchNamespace }
          : { errors: [{ text: 'MANAGER_BUNDLE_INVALID' }] })
      pluginBuild.onResolve({ filter: /.*/, namespace: inlineLaunchNamespace }, args => {
        if (args.path === entrySpecifier) return { path: host.entry, namespace: inlineHostNamespace }
        if (args.kind === 'dynamic-import' && /^https?:\/\//u.test(args.path)) {
          return { path: args.path, external: true }
        }
        return { errors: [{ text: 'MANAGER_BUNDLE_INVALID' }] }
      })
      pluginBuild.onResolve({ filter: /.*/, namespace: inlineHostNamespace }, args => {
        if (args.path.startsWith('./')) {
          const name = args.path.slice(2)
          if (isValidHostChunkName(name) && host.chunks.has(name)) {
            return { path: name, namespace: inlineHostNamespace }
          }
        }
        return { errors: [{ text: 'MANAGER_BUNDLE_INVALID' }] }
      })
      pluginBuild.onLoad({ filter: /.*/, namespace: inlineLaunchNamespace }, () => ({
        contents: launch,
        loader: 'js',
      }))
      pluginBuild.onLoad({ filter: /.*/, namespace: inlineHostNamespace }, args => {
        const chunk = host.chunks.get(args.path)
        if (!chunk) return { errors: [{ text: 'MANAGER_BUNDLE_INVALID' }] }
        return { contents: chunk, loader: 'js' }
      })
    },
  }
  let result: Awaited<ReturnType<typeof build>>
  try {
    markEsbuildActive()
    result = await build({
      entryPoints: [inlineLaunchVirtual],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['chrome120'],
      sourcemap: false,
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      legalComments: 'none',
      plugins: [plugin],
      write: false,
      logLevel: 'silent',
    })
  } catch {
    throw new Error('MANAGER_BUNDLE_INVALID')
  }
  const output = result.outputFiles?.length === 1 ? result.outputFiles[0]?.contents : undefined
  if (!output) throw new Error('MANAGER_BUNDLE_INVALID')
  if (output.byteLength > MANAGER_BUNDLE_OUTPUT_LIMIT) {
    output.fill(0)
    throw new Error('MANAGER_BUNDLE_TOO_LARGE')
  }
  return output
}

/** The service supplies its compiled Host entry, never a caller-selected prefix. */
export class ManagerHostCodeEncoder {
  private code?: { source: string; encoded: ReturnType<typeof encodeManagerRendererBundle> }
  private hostCode?: { digest: string; encoded: ReturnType<typeof encodeManagerRendererBundle> }
  private readonly launchCache = new Map<string, ReturnType<typeof encodeManagerRendererBundle>>()

  private encodeLaunch(launchSource: string): ReturnType<typeof encodeManagerRendererBundle> {
    const existing = this.launchCache.get(launchSource)
    if (existing !== undefined) {
      this.launchCache.delete(launchSource)
      this.launchCache.set(launchSource, existing)
      return existing
    }
    const tail = Buffer.from(launchSource)
    const encoded = encodeManagerRendererBundle(tail)
    tail.fill(0)
    this.launchCache.set(launchSource, encoded)
    while (this.launchCache.size > 16) {
      const oldest = this.launchCache.keys().next().value
      if (oldest === undefined) break
      this.launchCache.delete(oldest)
    }
    void encoded.catch(() => {
      if (this.launchCache.get(launchSource) === encoded) this.launchCache.delete(launchSource)
    })
    return encoded
  }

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
      const launchLength = Buffer.byteLength(source.launch)
      if (source.host.archive.byteLength + launchLength > MANAGER_BUNDLE_OUTPUT_LIMIT) {
        throw new Error('MANAGER_BUNDLE_TOO_LARGE')
      }
      if (knownDigest === undefined) {
        const full = await inlineStandaloneHostBundle(source.host, source.launch)
        try {
          return await encodeManagerRendererBundle(full)
        } finally {
          full.fill(0)
        }
      }
      const [core, launch] = await Promise.all([this.warmHost(source.host), this.encodeLaunch(source.launch)])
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
    }
    const byteLength = Buffer.byteLength(source.runtime) + Buffer.byteLength(source.launch)
    if (byteLength > MANAGER_BUNDLE_OUTPUT_LIMIT) throw new Error('MANAGER_BUNDLE_TOO_LARGE')
    if (knownDigest !== undefined) {
      const [core, launch] = await Promise.all([this.warm(source.runtime), this.encodeLaunch(source.launch)])
      const response = { contract, digest: core.sha256, ...(knownDigest === core.sha256 ? {} : { core }), launch }
      if (Buffer.byteLength(JSON.stringify(response)) <= MANAGER_BUNDLE_ENVELOPE_LIMIT) return response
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
  /** Lazily computed & cached Gzip-compressed representation of `raw`. */
  gzip?: Promise<Buffer>
}

export interface ManagerStaticBundleEntry extends ManagerHostChunk {
  readonly digest: string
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
  /** Immutable content-hashed static runtime entry served at `/api/renderer/bundle/<digest>.js`. */
  readonly staticBundle?: ManagerStaticBundleEntry
}

/**
 * Build the secret-free, immutable static standalone runtime entry for one
 * verified ESM Host digest. Per-session plugins, metadata, and graph leases
 * are supplied dynamically at boot time via `bootstrapConfig`.
 */
export function buildStaticStandaloneBundleEntry(hostDigest: string, hostEntry: string): ManagerStaticBundleEntry {
  const hostSpecifier = JSON.stringify(`${hostChunkPrefix}${hostDigest}/${hostEntry}`)
  const registryBootstrap = resourceRegistryInstallSource()
  const source = `import { installCordisX, installCordisXComposition } from ${hostSpecifier};
let __cordisxStandaloneStarted = false;
export function startStandaloneManagerComposition(signal, verifySession, onResultUnknown, registerPolicyAdopter, permissionSigner, registerCertifiedAdopter, config) {
  if (__cordisxStandaloneStarted || !signal || signal.aborted || typeof signal.addEventListener !== 'function' || !config || typeof config !== 'object') {
    throw new Error('Standalone Manager session is unavailable');
  }
  __cordisxStandaloneStarted = true;
  ${registryBootstrap};
  return Promise.resolve().then(() => {
    signal.throwIfAborted();
    const registry = globalThis.__cordisxPluginGenerationResourcesV1;
    const graphs = Array.isArray(config.graphs) ? config.graphs : [];
    const graphByPlugin = new Map(graphs.map(g => [g.pluginId, g]));
    const plugins = (Array.isArray(config.plugins) ? config.plugins : []).map(plugin => {
      const graph = plugin && plugin.enabled && !plugin.standaloneUnavailable ? graphByPlugin.get(plugin.id) : undefined;
      if (!graph) return plugin;
      const base = graph.baseUrl;
      const relStyles = (Array.isArray(graph.initialStyleUrls) ? graph.initialStyleUrls : []).map(u => './' + u.slice(base.length));
      const stageLazy = { id: graph.leaseId, baseUrl: base, initialStyles: [] };
      return {
        ...plugin,
        loadModule: async () => {
          if (!registry) throw new Error('plugin graph registry unavailable');
          const lease = registry.stage(stageLazy);
          await lease.ready;
          await registry.loadLazyStyles(graph.entryUrl, relStyles);
          return await import(graph.entryUrl);
        },
      };
    });
    const metadata = {
      ...(config.metadata && typeof config.metadata === 'object' ? config.metadata : {}),
      standaloneReviewSession: verifySession,
      standaloneWriteUncertain: onResultUnknown,
      standalonePolicyAdopter: registerPolicyAdopter,
      standalonePermissionSigner: permissionSigner,
      standaloneCertifiedAdopter: registerCertifiedAdopter,
    };
    if (graphs.length === 0) {
      return installCordisX(plugins, metadata, undefined, signal);
    }
    return installCordisXComposition(async () => {
      if (!registry) throw new Error('plugin graph registry unavailable');
      for (const graph of graphs) {
        registry.stage({ id: graph.leaseId, baseUrl: graph.baseUrl, initialStyles: [] });
      }
      return plugins;
    }, metadata, () => {
      for (const graph of graphs) {
        if (!registry || registry.publish(graph.leaseId) !== true) {
          throw new Error('plugin graph publication failed');
        }
      }
    }, () => {
      for (const graph of graphs) {
        try { registry?.retire(graph.leaseId); } catch {}
      }
    }, undefined, signal);
  }).catch(error => {
    globalThis.__cordisxPluginGenerationResourcesV1?.dispose();
    throw error;
  });
}
`
  const raw = Buffer.from(source, 'utf8')
  const digest = createHash('sha256').update(raw).digest('hex')
  return { digest, raw }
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

const sharedCodeContainsCache = new WeakMap<ManagerHostCode, Map<string, boolean>>()
const ARTIFACT_LEASE_PREFIX = /^(https?:\/\/[^/]+\/cordisx-plugin-artifacts\/[a-f0-9]{64}\/)[a-f0-9]{64}\/$/u

function sharedHostCodeContains(shared: ManagerHostCode, value: string): boolean {
  let cache = sharedCodeContainsCache.get(shared)
  if (cache === undefined) {
    cache = new Map()
    sharedCodeContainsCache.set(shared, cache)
  }
  const existing = cache.get(value)
  if (existing !== undefined) return existing
  const leasePrefix = ARTIFACT_LEASE_PREFIX.exec(value)?.[1]
  if (leasePrefix !== undefined && !sharedHostCodeContains(shared, leasePrefix)) {
    return false
  }
  let found = false
  if (shared.esm !== undefined) {
    for (const chunk of shared.esm.chunks.values()) {
      if (chunk.raw.includes(value)) {
        found = true
        break
      }
    }
  } else {
    found = shared.bytes.includes(value)
  }
  if (cache.size >= 512) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(value, found)
  return found
}

/** Check all bytes, including a secret spanning the legacy immutable-core/private-launch boundary. */
export function managerBundleContains(built: DecodedManagerBundle, value: string): boolean {
  if (built.bundle.includes(value)) return true
  if (built.shared?.esm !== undefined) {
    return sharedHostCodeContains(built.shared, value)
  }
  const core = built.shared?.bytes
  if (!core) return false
  if (sharedHostCodeContains(built.shared!, value)) return true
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
        const staticBundle = buildStaticStandaloneBundleEntry(digest, unpacked.entry)
        // Warm the entry chunk and static runtime entry Brotli streams in parallel with bootstrap.
        if (entryChunk) void getManagerHostChunkBrotli(entryChunk).catch(() => undefined)
        void getManagerHostChunkBrotli(staticBundle).catch(() => undefined)
        return { digest, bytes, esm: { entry: unpacked.entry, chunks }, staticBundle }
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
