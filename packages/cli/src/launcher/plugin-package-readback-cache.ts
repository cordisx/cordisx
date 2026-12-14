import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { PluginPackageReadbackProof } from './plugin-package-readback-proof.js'
import { loadStagedPluginPackage, type StagedPluginPackage } from './plugin-package.js'

const MAX_CACHED_PACKAGES = 128

interface PathStatSnapshot {
  readonly filePath: string
  readonly isDirectory: boolean
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

interface CachedStagedPackage {
  readonly staged: StagedPluginPackage
  readonly snapshots: readonly PathStatSnapshot[]
}

function packageRootDirectory(homeDir: string, digest: `sha256:${string}`): string {
  return path.join(homeDir, 'packages', 'sha256', digest.slice('sha256:'.length))
}

async function collectDirectorySnapshots(root: string): Promise<PathStatSnapshot[]> {
  const snapshots: PathStatSnapshot[] = []
  const visit = async (dirPath: string): Promise<void> => {
    const dirInfo = await lstat(dirPath)
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
      throw new Error('staged plugin package directory is invalid')
    }
    snapshots.push({
      filePath: dirPath,
      isDirectory: true,
      size: dirInfo.size,
      mtimeMs: dirInfo.mtimeMs,
      ctimeMs: dirInfo.ctimeMs,
    })
    const entries = await readdir(dirPath, { withFileTypes: true })
    await Promise.all(entries.map(async entry => {
      const childPath = path.join(dirPath, entry.name)
      if (entry.isSymbolicLink()) throw new Error('staged plugin package contains symbolic link')
      if (entry.isDirectory()) {
        await visit(childPath)
        return
      }
      if (!entry.isFile()) throw new Error('staged plugin package contains non-regular entry')
      const info = await lstat(childPath)
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error('staged plugin package file is invalid')
      }
      snapshots.push({
        filePath: childPath,
        isDirectory: false,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
      })
    }))
  }
  await visit(root)
  return snapshots
}

async function snapshotMatches(snap: PathStatSnapshot): Promise<boolean> {
  try {
    const info = await lstat(snap.filePath)
    if (info.isSymbolicLink()) return false
    if (snap.isDirectory) {
      return info.isDirectory()
        && info.mtimeMs === snap.mtimeMs
        && info.ctimeMs === snap.ctimeMs
    }
    return info.isFile()
      && info.size === snap.size
      && info.mtimeMs === snap.mtimeMs
      && info.ctimeMs === snap.ctimeMs
  } catch {
    return false
  }
}

/**
 * Stat-verified, fail-closed cache for immutable staged plugin packages.
 * On cache hit, verifies every file and directory lstat (type, non-symlink,
 * size, mtimeMs, ctimeMs) in parallel; any modification or missing/added entry
 * immediately evicts and falls back to full cryptographic readback.
 */
export class StagedPluginPackageReadbackCache {
  private readonly entries = new Map<string, CachedStagedPackage>()

  async load(
    homeDir: string,
    digest: `sha256:${string}`,
    proof?: PluginPackageReadbackProof,
  ): Promise<StagedPluginPackage> {
    const key = `${homeDir}\0${digest}`
    const cached = this.entries.get(key)
    if (cached !== undefined) {
      const checks = await Promise.all(cached.snapshots.map(snapshotMatches))
      if (checks.every(Boolean)) {
        this.entries.delete(key)
        this.entries.set(key, cached)
        return cached.staged
      }
      this.entries.delete(key)
    }
    const staged = await loadStagedPluginPackage(homeDir, digest, proof)
    try {
      const snapshots = await collectDirectorySnapshots(packageRootDirectory(homeDir, digest))
      this.entries.set(key, { staged, snapshots })
      while (this.entries.size > MAX_CACHED_PACKAGES) {
        const oldest = this.entries.keys().next().value
        if (oldest === undefined) break
        this.entries.delete(oldest)
      }
    } catch {
      // If stat snapshotting fails, still return the cryptographically verified package uncached.
    }
    return staged
  }

  prune(activeDigests: ReadonlySet<string>): void {
    for (const key of [...this.entries.keys()]) {
      const sep = key.indexOf('\0')
      const digest = sep < 0 ? key : key.slice(sep + 1)
      if (!activeDigests.has(digest)) this.entries.delete(key)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
