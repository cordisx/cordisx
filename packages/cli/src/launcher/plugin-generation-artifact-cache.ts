import { createHash } from 'node:crypto'
import { lstat, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { PluginGenerationArtifactFileV1, PluginGenerationArtifactV1 } from './plugin-generation-artifact-server.js'

const MIN_CACHED_FILE_BYTES = 4096
const MAX_CACHED_ARTIFACTS = 64
const MAX_CACHED_FILE_BYTES_TOTAL = 64 * 1024 * 1024

export interface VerifiedArtifactFileSnapshot {
  readonly unresolved: string
  readonly resolved: string
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly cachedBytes?: Buffer
}

export interface CachedVerifiedPluginArtifact {
  readonly artifact: PluginGenerationArtifactV1
  readonly artifactDigest: string
  readonly manifestStat?: { readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number }
  readonly files: ReadonlyMap<string, PluginGenerationArtifactFileV1>
  readonly snapshots: ReadonlyMap<string, VerifiedArtifactFileSnapshot>
  readonly retainedBytes: number
}

function digestJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

async function readStat(filePath: string): Promise<{ size: number; mtimeMs: number; ctimeMs: number } | undefined> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return undefined
    return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs }
  } catch {
    return undefined
  }
}

async function snapshotStillValid(snapshot: VerifiedArtifactFileSnapshot): Promise<boolean> {
  try {
    const linkInfo = await lstat(snapshot.unresolved)
    if (linkInfo.isSymbolicLink()) {
      const target = await realpath(snapshot.unresolved)
      if (target !== snapshot.resolved) return false
    } else if (!linkInfo.isFile() || snapshot.unresolved !== snapshot.resolved) {
      return false
    }
    const info = linkInfo.isSymbolicLink() ? await stat(snapshot.resolved) : linkInfo
    return info.isFile()
      && info.size === snapshot.size
      && info.mtimeMs === snapshot.mtimeMs
      && info.ctimeMs === snapshot.ctimeMs
  } catch {
    return false
  }
}

/**
 * Stat-verified cache for immutable plugin generation browser artifacts.
 * Eliminates repeated multi-megabyte disk reads and JS/CSS AST validation across
 * browser reloads while failing closed immediately if any file on disk changes.
 */
export class PluginGenerationArtifactVerificationCache {
  private readonly entries = new Map<string, CachedVerifiedPluginArtifact>()
  private totalRetainedBytes = 0

  async getOrVerify(input: {
    readonly root: string
    readonly pluginId: string
    readonly version: string
    readonly integrity: string
    readonly runtimeEntry: string
    readonly suppliedArtifact: unknown
    readonly parseArtifact: (value: unknown) => PluginGenerationArtifactV1
    readonly readArtifact: (root: string) => Promise<PluginGenerationArtifactV1 | undefined>
    readonly readVerifiedFile: (root: string, file: PluginGenerationArtifactFileV1) => Promise<Buffer>
    readonly verifyReferences: (
      artifact: PluginGenerationArtifactV1,
      files: ReadonlyMap<`./${string}`, Uint8Array>,
    ) => Promise<void>
  }): Promise<CachedVerifiedPluginArtifact> {
    const key = `${input.root}\0${input.pluginId}\0${input.version}\0${input.integrity}\0${input.runtimeEntry}`
    const parsedSupplied = input.suppliedArtifact === undefined
      ? undefined
      : input.parseArtifact(input.suppliedArtifact)
    const suppliedDigest = parsedSupplied === undefined ? undefined : digestJson(parsedSupplied)

    const existing = this.entries.get(key)
    if (existing !== undefined) {
      const manifestMatches = suppliedDigest !== undefined
        ? existing.artifactDigest === suppliedDigest
        : existing.manifestStat !== undefined && await (async () => {
          const current = await readStat(path.join(input.root, 'artifact.json'))
          return current !== undefined
            && current.size === existing.manifestStat!.size
            && current.mtimeMs === existing.manifestStat!.mtimeMs
            && current.ctimeMs === existing.manifestStat!.ctimeMs
        })()
      if (manifestMatches) {
        const checks = await Promise.all([...existing.snapshots.values()].map(snapshotStillValid))
        if (checks.every(Boolean)) {
          this.entries.delete(key)
          this.entries.set(key, existing)
          return existing
        }
      }
      this.entries.delete(key)
      this.totalRetainedBytes -= existing.retainedBytes
    }

    const manifestStat = parsedSupplied === undefined
      ? await readStat(path.join(input.root, 'artifact.json'))
      : undefined
    const artifact = parsedSupplied ?? await input.readArtifact(input.root)
    if (artifact === undefined) throw new Error('plugin generation artifact graph is unavailable')
    if (input.runtimeEntry !== artifact.entry) throw new Error('runtime module projection entry is invalid')

    const verifiedFiles = new Map<`./${string}`, Uint8Array>()
    const snapshots = new Map<string, VerifiedArtifactFileSnapshot>()
    let retainedBytes = 0
    for (const file of artifact.files) {
      const bytes = await input.readVerifiedFile(input.root, file)
      verifiedFiles.set(file.path, bytes)
      const unresolved = path.resolve(input.root, file.path.slice(2))
      const resolved = await realpath(unresolved)
      const info = await stat(resolved)
      const cacheBytes = bytes.byteLength >= MIN_CACHED_FILE_BYTES
        && this.totalRetainedBytes + retainedBytes + bytes.byteLength <= MAX_CACHED_FILE_BYTES_TOTAL
      if (cacheBytes) retainedBytes += bytes.byteLength
      snapshots.set(file.path, {
        unresolved,
        resolved,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        ...(cacheBytes ? { cachedBytes: bytes } : {}),
      })
    }
    await input.verifyReferences(artifact, verifiedFiles)

    const files = new Map(artifact.files.map(file => [file.path, file]))
    const entry: CachedVerifiedPluginArtifact = {
      artifact,
      artifactDigest: suppliedDigest ?? digestJson(artifact),
      ...(manifestStat === undefined ? {} : { manifestStat }),
      files,
      snapshots,
      retainedBytes,
    }
    this.entries.set(key, entry)
    this.totalRetainedBytes += retainedBytes
    while (this.entries.size > MAX_CACHED_ARTIFACTS || this.totalRetainedBytes > MAX_CACHED_FILE_BYTES_TOTAL) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined || (oldestKey === key && this.entries.size === 1)) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest) this.totalRetainedBytes -= oldest.retainedBytes
    }
    return entry
  }

  async readFile(
    root: string,
    file: PluginGenerationArtifactFileV1,
    snapshot: VerifiedArtifactFileSnapshot | undefined,
    fallback: (root: string, file: PluginGenerationArtifactFileV1) => Promise<Buffer>,
  ): Promise<Buffer> {
    if (snapshot?.cachedBytes !== undefined && await snapshotStillValid(snapshot)) {
      return snapshot.cachedBytes
    }
    return await fallback(root, file)
  }

  clear(): void {
    this.entries.clear()
    this.totalRetainedBytes = 0
  }
}
