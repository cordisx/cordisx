import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type {
  CordisXFileReference,
  CordisXWorkspaceSearchEntriesInput,
  CordisXWorkspaceSearchEntriesResult,
} from '../platform-attachments.js'

const IGNORED_DIRECTORY_NAMES = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'target',
  '.turbo',
  '.cache',
  'coverage',
  '.nuxt',
  '.svelte-kit',
  '.venv',
  '__pycache__',
])

const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db'])
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const DEFAULT_LIMIT = 40
const MAX_LIMIT = 200
const DEFAULT_MAX_DEPTH = 8
const DEFAULT_MAX_SCANNED = 8_000
const CONCURRENCY = 16

interface CandidateEntry {
  readonly path: string
  readonly relativePath: string
  readonly name: string
  readonly kind: 'file' | 'directory'
  readonly depth: number
  readonly score: number
}

function isSubsequence(needle: string, haystack: string): boolean {
  let j = 0
  for (let i = 0; i < haystack.length && j < needle.length; i += 1) {
    if (haystack.charCodeAt(i) === needle.charCodeAt(j)) j += 1
  }
  return j === needle.length
}

function matchScore(queryLower: string, name: string, relativePath: string, depth: number): number | undefined {
  if (!queryLower) {
    return 100 - Math.min(depth, 20) * 3
  }
  const nameLower = name.toLowerCase()
  const relLower = relativePath.toLowerCase()
  if (nameLower === queryLower || relLower === queryLower) return 1000 - depth * 2
  if (nameLower.startsWith(queryLower)) return 850 - depth * 2 - Math.min(nameLower.length, 64) * 0.1
  if (relLower.startsWith(queryLower)) return 750 - depth * 2 - Math.min(relLower.length, 128) * 0.05
  const nameIdx = nameLower.indexOf(queryLower)
  if (nameIdx !== -1) return 650 - nameIdx * 2 - depth * 2
  const relIdx = relLower.indexOf(queryLower)
  if (relIdx !== -1) {
    const atBoundary = relIdx === 0 || relLower[relIdx - 1] === '/'
    return (atBoundary ? 580 : 500) - depth * 2 - relIdx * 0.2
  }
  if (isSubsequence(queryLower, nameLower)) return 360 - depth * 2 - Math.min(nameLower.length, 64) * 0.2
  if (isSubsequence(queryLower, relLower)) return 260 - depth * 2 - Math.min(relLower.length, 128) * 0.1
  return undefined
}

function compareCandidates(a: CandidateEntry, b: CandidateEntry): number {
  if (b.score !== a.score) return b.score - a.score
  if (a.depth !== b.depth) return a.depth - b.depth
  if (a.relativePath.length !== b.relativePath.length) return a.relativePath.length - b.relativePath.length
  return a.relativePath.localeCompare(b.relativePath)
}

export interface SearchWorkspaceEntriesOptions {
  readonly maxDepth?: number
  readonly maxScanned?: number
  readonly signal?: AbortSignal
}

/**
 * Fast bounded async BFS directory walk matching BOTH files and directories in a workspace.
 * Skips heavy build/vendor directories and only stats the final top-K file results to answer in <40ms.
 */
export async function searchWorkspaceEntries(
  input: CordisXWorkspaceSearchEntriesInput,
  options: SearchWorkspaceEntriesOptions = {},
): Promise<CordisXWorkspaceSearchEntriesResult> {
  if (
    typeof input.cwd !== 'string' || input.cwd.trim().length === 0 || input.cwd.length > 4096
    || CONTROL_CHAR_PATTERN.test(input.cwd)
  ) {
    return { ok: false, error: 'Workspace cwd must be a valid absolute path', code: 'invalid-cwd' }
  }
  if (!path.isAbsolute(input.cwd)) {
    return { ok: false, error: 'Workspace cwd must be an absolute path', code: 'invalid-cwd' }
  }
  if (input.cwd.split(/[\\/]/u).includes('..')) {
    return { ok: false, error: 'Workspace cwd must not contain traversal segments', code: 'invalid-cwd' }
  }
  const rawQuery = input.query ?? ''
  if (typeof rawQuery !== 'string' || rawQuery.length > 256 || CONTROL_CHAR_PATTERN.test(rawQuery)) {
    return { ok: false, error: 'Search query is invalid', code: 'invalid-query' }
  }
  const limit = input.limit === undefined ? DEFAULT_LIMIT : input.limit
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return { ok: false, error: `Search limit must be between 1 and ${MAX_LIMIT}`, code: 'invalid-limit' }
  }

  let rootPath: string
  try {
    const info = await stat(input.cwd)
    if (!info.isDirectory()) {
      return { ok: false, error: 'Workspace cwd is not a directory', code: 'invalid-cwd' }
    }
    rootPath = await realpath(input.cwd)
  } catch {
    return { ok: false, error: 'Workspace cwd does not exist or is unreadable', code: 'invalid-cwd' }
  }

  const queryNormalized = rawQuery.trim().replaceAll('\\', '/').replace(/^\.\//u, '').replace(/^\/+/u, '')
  const queryLower = queryNormalized.replace(/\/+$/u, '').toLowerCase()
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxScanned = options.maxScanned ?? DEFAULT_MAX_SCANNED
  const signal = options.signal

  interface QueueItem {
    readonly fullDir: string
    readonly relDir: string
    readonly depth: number
  }
  let currentLevel: QueueItem[] = [{ fullDir: rootPath, relDir: '', depth: 0 }]
  const matches: CandidateEntry[] = []
  let scanned = 0

  while (currentLevel.length > 0 && scanned < maxScanned) {
    if (signal?.aborted) {
      return { ok: false, error: 'Workspace search aborted', code: 'aborted' }
    }
    const nextLevel: QueueItem[] = []
    for (let i = 0; i < currentLevel.length && scanned < maxScanned; i += CONCURRENCY) {
      const batch = currentLevel.slice(i, i + CONCURRENCY)
      const batchResults = await Promise.all(
        batch.map(async item => {
          try {
            const dirents = await readdir(item.fullDir, { withFileTypes: true })
            return { item, dirents }
          } catch {
            return { item, dirents: undefined }
          }
        }),
      )
      for (const { item, dirents } of batchResults) {
        if (!dirents) continue
        for (const dirent of dirents) {
          if (scanned >= maxScanned) break
          const name = dirent.name
          if (!name || dirent.isSymbolicLink()) continue
          const isDir = dirent.isDirectory()
          const isFile = dirent.isFile()
          if (!isDir && !isFile) continue
          if (isDir && IGNORED_DIRECTORY_NAMES.has(name)) continue
          if (isFile && IGNORED_FILE_NAMES.has(name)) continue
          scanned += 1

          const relativePath = item.relDir ? `${item.relDir}/${name}` : name
          const fullPath = path.join(item.fullDir, name)
          const score = matchScore(queryLower, name, relativePath, item.depth)
          if (score !== undefined) {
            matches.push({
              path: fullPath,
              relativePath,
              name,
              kind: isDir ? 'directory' : 'file',
              depth: item.depth,
              score,
            })
          }
          if (isDir && item.depth + 1 < maxDepth) {
            nextLevel.push({ fullDir: fullPath, relDir: relativePath, depth: item.depth + 1 })
          }
        }
      }
    }
    // For empty queries, stop early once we have plenty of shallow entries to fill `limit`.
    if (!queryLower && matches.length >= limit * 2) break
    currentLevel = nextLevel
  }

  matches.sort(compareCandidates)
  const top = matches.slice(0, limit)
  const entries = await Promise.all(
    top.map(async (entry): Promise<CordisXFileReference> => {
      if (entry.kind === 'directory') {
        return {
          path: entry.path,
          relativePath: entry.relativePath,
          name: entry.name,
          kind: 'directory',
        }
      }
      let size: number | undefined
      try {
        const info = await stat(entry.path)
        if (info.isFile()) size = info.size
      } catch { /* size remains optional */ }
      return {
        path: entry.path,
        relativePath: entry.relativePath,
        name: entry.name,
        kind: 'file',
        ...(size === undefined ? {} : { size }),
      }
    }),
  )

  return { ok: true, entries }
}
