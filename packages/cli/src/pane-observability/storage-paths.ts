import { lstat, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_PANE_LOGS_SUBDIR,
  DEFAULT_PANE_RECORDINGS_SUBDIR,
  DEFAULT_PANE_STORAGE_BASE_DIR,
  hasPathTraversalSegment,
  isValidPaneStorageBaseDir,
  isValidPaneStorageSubdir,
  type PaneStorageConfig,
} from '../config/layered-config-pane-observability.js'
import type { PaneObservabilityStoragePaths } from './types.js'

/** Verify that `candidatePath` is strictly contained within `approvedRoot` (or equal to it). */
export function isPathWithinRoot(approvedRoot: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(approvedRoot)
  const resolvedCandidate = path.resolve(candidatePath)
  const rel = path.relative(resolvedRoot, resolvedCandidate)
  if (rel === '') return true
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** Resolve a child path under `approvedRoot`, throwing if it escapes containment or contains traversal. */
export function assertContainedStoragePath(approvedRoot: string, ...segments: readonly string[]): string {
  for (const segment of segments) {
    if (hasPathTraversalSegment(segment)) {
      throw new Error(`Unsafe storage path segment rejected: ${segment}`)
    }
  }
  const resolvedRoot = path.resolve(approvedRoot)
  const target = path.resolve(resolvedRoot, ...segments)
  if (!isPathWithinRoot(resolvedRoot, target)) {
    throw new Error(`Resolved storage path escapes approved root: ${target}`)
  }
  return target
}

/**
 * Resolve `PaneStorageConfig` against `homeDir` (`CORDISX_HOME`) with strict path-traversal rejection
 * and root containment guarantees. Never resolves outside an approved directory.
 */
export function resolvePaneObservabilityPaths(
  homeDir: string,
  storage: PaneStorageConfig,
): PaneObservabilityStoragePaths {
  const resolvedHome = path.resolve(homeDir)
  const rawBase = storage.baseDir?.trim() || DEFAULT_PANE_STORAGE_BASE_DIR
  if (!isValidPaneStorageBaseDir(rawBase)) {
    throw new Error(`Invalid pane observability storage.baseDir: ${rawBase}`)
  }

  let baseDir: string
  if (rawBase === DEFAULT_PANE_STORAGE_BASE_DIR) {
    baseDir = path.join(resolvedHome, 'pane-artifacts')
  } else if (rawBase === '<CORDISX_HOME>') {
    baseDir = resolvedHome
  } else if (rawBase.startsWith('<CORDISX_HOME>/')) {
    const suffix = rawBase.slice('<CORDISX_HOME>/'.length)
    baseDir = assertContainedStoragePath(resolvedHome, suffix)
  } else if (rawBase === '~' || rawBase.startsWith('~/') || rawBase.startsWith('~\\')) {
    const suffix = rawBase.slice(2)
    baseDir = suffix ? assertContainedStoragePath(os.homedir(), suffix) : path.resolve(os.homedir())
  } else if (path.isAbsolute(rawBase)) {
    baseDir = path.resolve(rawBase)
  } else {
    baseDir = assertContainedStoragePath(resolvedHome, rawBase)
  }

  const logsSubdir = storage.logsSubdir?.trim() || DEFAULT_PANE_LOGS_SUBDIR
  const recordingsSubdir = storage.recordingsSubdir?.trim() || DEFAULT_PANE_RECORDINGS_SUBDIR
  if (!isValidPaneStorageSubdir(logsSubdir)) {
    throw new Error(`Invalid pane observability storage.logsSubdir: ${logsSubdir}`)
  }
  if (!isValidPaneStorageSubdir(recordingsSubdir)) {
    throw new Error(`Invalid pane observability storage.recordingsSubdir: ${recordingsSubdir}`)
  }

  const logsDir = assertContainedStoragePath(baseDir, logsSubdir)
  const recordingsDir = assertContainedStoragePath(baseDir, recordingsSubdir)

  return Object.freeze({ baseDir, logsDir, recordingsDir })
}

export async function computeDirectoryUsage(
  dirPath: string,
): Promise<{ readonly fileCount: number; readonly totalBytes: number }> {
  let fileCount = 0
  let totalBytes = 0
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 6) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile()) {
        const info = await lstat(fullPath).catch(() => undefined)
        if (info && info.isFile()) {
          fileCount += 1
          totalBytes += info.size
        }
      }
    }
  }
  await walk(dirPath, 0)
  return { fileCount, totalBytes }
}
