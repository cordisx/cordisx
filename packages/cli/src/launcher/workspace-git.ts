import { execFile } from 'node:child_process'
import { mkdir, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const MAX_WORKSPACE_GIT_META_PATHS = 64
export const DEFAULT_WORKSPACE_CLONE_DIR = '~/Projects'

const GIT_META_CACHE_TTL_MS = 60_000
const GIT_META_CACHE_MAX_ENTRIES = 512
const GIT_META_CONCURRENCY = 6
const GIT_META_TIMEOUT_MS = 1_500
const GIT_CLONE_TIMEOUT_MS = 120_000
const MAX_PATH_LENGTH = 4_096
const MAX_ORIGIN_URL_LENGTH = 2_048
const MAX_TARGET_DIR_LENGTH = 512
const MAX_REPO_NAME_LENGTH = 128

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const WHITESPACE_OR_CONTROL_PATTERN = /[\s\u0000-\u001f\u007f]/u
const SCP_ORIGIN_PATTERN = /^([A-Za-z0-9_][A-Za-z0-9._-]*)@([A-Za-z0-9][A-Za-z0-9.-]*):([A-Za-z0-9._~/@+-]+)$/u
const SAFE_REPO_NAME_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$/u

export interface WorkspaceGitMeta {
  readonly cwd: string
  readonly isGitRepo: boolean
  readonly repoRoot?: string
  readonly originUrl?: string
  readonly gitOriginKey?: string
  readonly branch?: string
  readonly exists: boolean
}

export interface ResolveWorkspaceGitMetaOptions {
  readonly signal?: AbortSignal
}

export interface CloneWorkspaceRepoInput {
  readonly originUrl: string
  readonly targetDir?: string
  readonly repoName?: string
  readonly userHomeDir?: string
  readonly signal?: AbortSignal
}

export type CloneWorkspaceRepoErrorCode =
  | 'invalid-origin'
  | 'invalid-target'
  | 'target-exists'
  | 'clone-failed'
  | 'forbidden'

export type CloneWorkspaceRepoResult =
  | { readonly ok: true; readonly path: string; readonly alreadyExisted: boolean }
  | { readonly ok: false; readonly code: CloneWorkspaceRepoErrorCode; readonly error: string }

interface CachedGitMetaEntry {
  readonly meta: WorkspaceGitMeta
  readonly expiresAt: number
}

const gitMetaCache = new Map<string, CachedGitMetaEntry>()
const inFlightGitMeta = new Map<string, Promise<WorkspaceGitMeta>>()

function buildGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  }
}

function defaultPortForProtocol(protocol: string): string {
  if (protocol === 'https:') return '443'
  if (protocol === 'http:') return '80'
  if (protocol === 'ssh:') return '22'
  if (protocol === 'git:') return '9418'
  return ''
}

function cleanRepoPath(rawPath: string): string | undefined {
  const withoutQuery = rawPath.split(/[?#]/u, 1)[0] ?? ''
  const collapsed = withoutQuery
    .replaceAll('\\', '/')
    .replace(/\/+/gu, '/')
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .replace(/\.git$/iu, '')
    .replace(/\/+$/u, '')
  if (!collapsed) return undefined
  const segments = collapsed.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return undefined
  return collapsed
}

function hasDotDotPathSegment(raw: string): boolean {
  const withoutQuery = raw.split(/[?#]/u, 1)[0] ?? ''
  return withoutQuery.split(/[\\/]/u).some(segment => segment === '..')
}

/**
 * Normalize a Git remote URL into a canonical host/path key so HTTPS and SSH forms
 * of the same repository (e.g. `git@github.com:org/repo.git` and
 * `https://user@github.com/org/repo.git?ref=1`) resolve to `github.com/org/repo`.
 */
export function normalizeGitOriginKey(rawUrl: string): string | undefined {
  if (typeof rawUrl !== 'string') return undefined
  const trimmed = rawUrl.trim()
  if (
    !trimmed || trimmed.length > MAX_ORIGIN_URL_LENGTH || WHITESPACE_OR_CONTROL_PATTERN.test(trimmed)
    || hasDotDotPathSegment(trimmed)
  ) {
    return undefined
  }
  if (trimmed.includes('://')) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return undefined
    }
    const protocol = parsed.protocol.toLowerCase()
    if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'ssh:' && protocol !== 'git:') {
      return undefined
    }
    const host = parsed.hostname.toLowerCase()
    if (!host) return undefined
    const port = parsed.port && parsed.port !== defaultPortForProtocol(protocol) ? `:${parsed.port}` : ''
    const repoPath = cleanRepoPath(parsed.pathname)
    if (!repoPath) return undefined
    return `${host}${port}/${repoPath}`
  }

  const scpMatch = SCP_ORIGIN_PATTERN.exec(trimmed)
  if (!scpMatch) return undefined
  const host = scpMatch[2]!.toLowerCase()
  const repoPath = cleanRepoPath(scpMatch[3]!)
  if (!host || !repoPath) return undefined
  return `${host}/${repoPath}`
}

/**
 * Strict allowlist validation for `git clone` origin URLs.
 * Allows ONLY `https://`, `http://`, `ssh://`, and SCP-style `user@host:org/repo`.
 * Rejects `file://`, `ext::`, option-like leading `-`, whitespace, and control characters.
 */
export function isAllowedCloneOriginUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false
  if (
    rawUrl.length === 0
    || rawUrl.length > MAX_ORIGIN_URL_LENGTH
    || rawUrl.startsWith('-')
    || WHITESPACE_OR_CONTROL_PATTERN.test(rawUrl)
    || hasDotDotPathSegment(rawUrl)
  ) {
    return false
  }
  if (rawUrl.includes('://')) {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return false
    }
    const protocol = parsed.protocol.toLowerCase()
    if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'ssh:') {
      return false
    }
    if (!parsed.hostname || parsed.hostname.startsWith('-')) return false
    const repoPath = cleanRepoPath(parsed.pathname)
    return repoPath !== undefined
  }
  const scpMatch = SCP_ORIGIN_PATTERN.exec(rawUrl)
  if (!scpMatch) return false
  const repoPath = cleanRepoPath(scpMatch[3]!)
  return repoPath !== undefined
}

function getCachedGitMeta(cwd: string, now: number): WorkspaceGitMeta | undefined {
  const entry = gitMetaCache.get(cwd)
  if (!entry) return undefined
  if (entry.expiresAt <= now) {
    gitMetaCache.delete(cwd)
    return undefined
  }
  // Refresh LRU order on cache hit.
  gitMetaCache.delete(cwd)
  gitMetaCache.set(cwd, entry)
  return entry.meta
}

function setCachedGitMeta(cwd: string, meta: WorkspaceGitMeta, now: number): void {
  if (gitMetaCache.has(cwd)) {
    gitMetaCache.delete(cwd)
  } else if (gitMetaCache.size >= GIT_META_CACHE_MAX_ENTRIES) {
    const oldestKey = gitMetaCache.keys().next().value
    if (oldestKey !== undefined) gitMetaCache.delete(oldestKey)
  }
  gitMetaCache.set(cwd, { meta, expiresAt: now + GIT_META_CACHE_TTL_MS })
}

/** Clear cached Git metadata for a specific path (or all paths when omitted). */
export function invalidateWorkspaceGitMetaCache(cwd?: string): void {
  if (cwd === undefined) {
    gitMetaCache.clear()
    return
  }
  const normalized = path.resolve(cwd)
  gitMetaCache.delete(cwd)
  gitMetaCache.delete(normalized)
}

async function runGitQuery(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: GIT_META_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      env: buildGitEnv(),
      windowsHide: true,
    })
    const value = stdout.trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

async function probeWorkspaceGitMeta(cwd: string): Promise<WorkspaceGitMeta> {
  let exists = false
  let isDir = false
  try {
    const info = await stat(cwd)
    exists = true
    isDir = info.isDirectory()
  } catch {
    return { cwd, isGitRepo: false, exists: false }
  }
  if (!isDir) {
    return { cwd, isGitRepo: false, exists }
  }

  const repoRoot = await runGitQuery(cwd, ['rev-parse', '--show-toplevel'])
  if (!repoRoot) {
    return { cwd, isGitRepo: false, exists: true }
  }

  const [originUrl, branch] = await Promise.all([
    runGitQuery(cwd, ['remote', 'get-url', 'origin']),
    runGitQuery(cwd, ['branch', '--show-current']),
  ])
  const gitOriginKey = originUrl ? normalizeGitOriginKey(originUrl) : undefined
  return {
    cwd,
    isGitRepo: true,
    repoRoot,
    ...(originUrl ? { originUrl } : {}),
    ...(gitOriginKey ? { gitOriginKey } : {}),
    ...(branch ? { branch } : {}),
    exists: true,
  }
}

async function resolveSingleWorkspaceGitMeta(cwd: string): Promise<WorkspaceGitMeta> {
  const now = Date.now()
  const cached = getCachedGitMeta(cwd, now)
  if (cached) return cached

  const existing = inFlightGitMeta.get(cwd)
  if (existing) return await existing

  const promise = probeWorkspaceGitMeta(cwd)
    .then(meta => {
      setCachedGitMeta(cwd, meta, Date.now())
      return meta
    })
    .finally(() => {
      inFlightGitMeta.delete(cwd)
    })
  inFlightGitMeta.set(cwd, promise)
  return await promise
}

function sanitizeInputPaths(paths: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const raw of paths) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > MAX_PATH_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
    if (unique.length >= MAX_WORKSPACE_GIT_META_PATHS) break
  }
  return unique
}

/**
 * Resolve Git repository metadata for up to 64 workspace directories using
 * bounded concurrency, short per-command timeouts, in-flight deduplication,
 * and an LRU+TTL cache.
 */
export async function resolveWorkspaceGitMeta(
  paths: readonly string[],
  options: ResolveWorkspaceGitMetaOptions = {},
): Promise<readonly WorkspaceGitMeta[]> {
  const uniquePaths = sanitizeInputPaths(paths)
  if (uniquePaths.length === 0) return []

  const results = new Array<WorkspaceGitMeta>(uniquePaths.length)
  let cursor = 0
  const workerCount = Math.min(GIT_META_CONCURRENCY, uniquePaths.length)

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < uniquePaths.length) {
        if (options.signal?.aborted) return
        const index = cursor
        cursor += 1
        const cwd = uniquePaths[index]!
        results[index] = await resolveSingleWorkspaceGitMeta(cwd)
      }
    }),
  )

  return results.filter((entry): entry is WorkspaceGitMeta => entry !== undefined)
}

function resolveTargetParentDir(rawTargetDir: string | undefined, userHomeDir: string): string | undefined {
  const candidate = (rawTargetDir ?? '').trim() || DEFAULT_WORKSPACE_CLONE_DIR
  if (candidate.length === 0 || candidate.length > MAX_TARGET_DIR_LENGTH || CONTROL_CHAR_PATTERN.test(candidate)) {
    return undefined
  }
  if (candidate.split(/[\\/]/u).includes('..')) {
    return undefined
  }
  let expanded: string
  if (candidate === '~') {
    expanded = userHomeDir
  } else if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    expanded = path.join(userHomeDir, candidate.slice(2))
  } else if (path.isAbsolute(candidate)) {
    expanded = candidate
  } else {
    return undefined
  }
  return path.resolve(expanded)
}

function resolveSafeRepoName(explicitRepoName: string | undefined, expectedOriginKey: string): string | undefined {
  if (explicitRepoName !== undefined && explicitRepoName.trim().length > 0) {
    const trimmed = explicitRepoName.trim()
    if (
      trimmed === '.'
      || trimmed === '..'
      || trimmed.includes('..')
      || trimmed.length > MAX_REPO_NAME_LENGTH
      || CONTROL_CHAR_PATTERN.test(trimmed)
      || /[\\/]/u.test(trimmed)
      || !SAFE_REPO_NAME_PATTERN.test(trimmed)
    ) {
      return undefined
    }
    return trimmed
  }
  const segments = expectedOriginKey.split('/').filter(Boolean)
  const rawLast = segments.at(-1)?.replace(/\.git$/iu, '').trim() ?? ''
  if (!rawLast || rawLast === '.' || rawLast === '..' || rawLast.includes('..')) {
    return undefined
  }
  const sanitized = rawLast.replace(/[^A-Za-z0-9._-]/gu, '-').replace(/^-+/u, '').slice(0, MAX_REPO_NAME_LENGTH)
  if (!sanitized || sanitized === '.' || sanitized === '..' || !SAFE_REPO_NAME_PATTERN.test(sanitized)) {
    return undefined
  }
  return sanitized
}

function summarizeCloneError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { stderr?: unknown; message?: unknown; killed?: unknown; code?: unknown }
    const stderr = typeof record.stderr === 'string' ? record.stderr.trim() : ''
    if (stderr) {
      const firstLines = stderr.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).slice(0, 3).join(' | ')
      if (firstLines) return firstLines.slice(0, 300)
    }
    if (record.killed === true) return 'Git clone timed out'
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message.trim().slice(0, 300)
    }
  }
  return 'Git clone failed'
}

/**
 * Safely clone a remote Git repository into a user-configured base directory.
 * Enforces strict origin URL scheme allowlisting, path traversal guards, and
 * idempotent reuse when the destination already holds a matching checkout.
 */
export async function cloneWorkspaceRepo(input: CloneWorkspaceRepoInput): Promise<CloneWorkspaceRepoResult> {
  const originUrl = typeof input.originUrl === 'string' ? input.originUrl.trim() : ''
  if (!isAllowedCloneOriginUrl(originUrl)) {
    return {
      ok: false,
      code: 'invalid-origin',
      error: 'Unsupported or invalid Git origin URL (only https://, http://, ssh://, and SCP syntax are allowed)',
    }
  }
  const expectedOriginKey = normalizeGitOriginKey(originUrl)
  if (!expectedOriginKey) {
    return {
      ok: false,
      code: 'invalid-origin',
      error: 'Unable to parse Git origin URL',
    }
  }

  const homeDir = (input.userHomeDir && input.userHomeDir.trim()) || os.homedir()
  const resolvedTargetDir = resolveTargetParentDir(input.targetDir, homeDir)
  if (!resolvedTargetDir) {
    return {
      ok: false,
      code: 'invalid-target',
      error: 'Target clone directory must be an absolute path or start with ~/ without traversal segments',
    }
  }

  const safeRepoName = resolveSafeRepoName(input.repoName, expectedOriginKey)
  if (!safeRepoName) {
    return {
      ok: false,
      code: 'invalid-target',
      error: 'Invalid repository directory name',
    }
  }

  const destPath = path.join(resolvedTargetDir, safeRepoName)
  if (path.dirname(destPath) !== resolvedTargetDir) {
    return {
      ok: false,
      code: 'invalid-target',
      error: 'Resolved destination escapes target directory',
    }
  }

  try {
    const existingStat = await stat(destPath)
    if (!existingStat.isDirectory()) {
      return {
        ok: false,
        code: 'target-exists',
        error: `Target path already exists and is not a directory: ${destPath}`,
      }
    }
    invalidateWorkspaceGitMetaCache(destPath)
    const [existingMeta] = await resolveWorkspaceGitMeta([destPath], {
      ...(input.signal ? { signal: input.signal } : {}),
    })
    if (existingMeta?.isGitRepo && existingMeta.gitOriginKey && existingMeta.gitOriginKey === expectedOriginKey) {
      return { ok: true, path: destPath, alreadyExisted: true }
    }
    const entries = await readdir(destPath)
    if (entries.length > 0) {
      return {
        ok: false,
        code: 'target-exists',
        error: `Target directory already exists and is not a matching Git checkout: ${destPath}`,
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') {
      return {
        ok: false,
        code: 'target-exists',
        error: `Unable to inspect target path: ${destPath}`,
      }
    }
  }

  try {
    await mkdir(resolvedTargetDir, { recursive: true })
  } catch (error) {
    return {
      ok: false,
      code: 'clone-failed',
      error: `Failed to create target directory: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  try {
    await execFileAsync('git', ['clone', '--', originUrl, destPath], {
      timeout: GIT_CLONE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: buildGitEnv(),
      windowsHide: true,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } catch (error) {
    return {
      ok: false,
      code: 'clone-failed',
      error: summarizeCloneError(error),
    }
  }

  invalidateWorkspaceGitMetaCache(destPath)
  return { ok: true, path: destPath, alreadyExisted: false }
}
