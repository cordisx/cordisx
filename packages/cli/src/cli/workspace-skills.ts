import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

export type SkillRuntimeFamily = 'codex' | 'claude-code' | 'agy' | 'aiden' | 'dsh'

export interface WorkspaceSkillEntry {
  readonly name: string
  readonly description?: string
  readonly scope: 'workspace' | 'user'
  readonly sourceDir:
    | '.agents'
    | '.codex'
    | '.claude'
    | '.claude-code'
    | '.gemini/antigravity'
    | '.gemini/config'
    | '.agent'
    | '.aiden'
    | '.dsh'
    | string
  readonly relativePath: string
}

export interface WorkspaceSkillsRequest {
  readonly workspacePath?: string
  readonly runtimeId?: string
  readonly query?: string
  readonly limit?: number
}

export type WorkspaceSkillsResult =
  | { readonly ok: true; readonly skills: readonly WorkspaceSkillEntry[] }
  | { readonly ok: false; readonly error: string; readonly code: string }

export interface DiscoverWorkspaceSkillsOptions {
  readonly userHomeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly cacheTtlMs?: number
  readonly disableCache?: boolean
}

interface SkillRootSpec {
  readonly sourceDir: string
  readonly subPath: readonly string[]
  readonly allowSystemHiddenDir?: boolean
}

interface CandidateRoot {
  readonly dir: string
  readonly sourceDir: string
  readonly displayPrefix: string
  readonly requireWithinBase: boolean
  readonly allowSystemHiddenDir: boolean
}

interface ResolvedRoot {
  readonly realDir: string
  readonly sourceDir: string
  readonly displayPrefix: string
  readonly allowSystemHiddenDir: boolean
}

interface CacheEntry {
  readonly expiresAt: number
  readonly skills: readonly WorkspaceSkillEntry[]
}

const SHARED_AGENT_ROOT_SPEC: SkillRootSpec = { sourceDir: '.agents', subPath: ['.agents', 'skills'] }

const RUNTIME_WORKSPACE_ROOT_SPECS: Readonly<Record<SkillRuntimeFamily, readonly SkillRootSpec[]>> = {
  codex: [
    { sourceDir: '.codex', subPath: ['.codex', 'skills'], allowSystemHiddenDir: true },
  ],
  'claude-code': [
    { sourceDir: '.claude', subPath: ['.claude', 'skills'] },
    { sourceDir: '.claude-code', subPath: ['.claude-code', 'skills'] },
  ],
  agy: [
    { sourceDir: '.gemini/antigravity', subPath: ['.gemini', 'antigravity', 'skills'] },
    { sourceDir: '.agent', subPath: ['.agent', 'skills'] },
  ],
  aiden: [
    { sourceDir: '.aiden', subPath: ['.aiden', 'skills'] },
  ],
  dsh: [
    { sourceDir: '.dsh', subPath: ['.dsh', 'skills'] },
  ],
}

const RUNTIME_USER_EXTRA_ROOT_SPECS: Readonly<Partial<Record<SkillRuntimeFamily, readonly SkillRootSpec[]>>> = {
  agy: [
    { sourceDir: '.gemini/antigravity', subPath: ['.gemini', 'antigravity', 'builtin', 'skills'] },
    { sourceDir: '.gemini/config', subPath: ['.gemini', 'config', 'skills'] },
  ],
}

const UNIVERSAL_SKILL_ROOT_SPECS: readonly SkillRootSpec[] = [
  SHARED_AGENT_ROOT_SPEC,
  { sourceDir: '.codex', subPath: ['.codex', 'skills'], allowSystemHiddenDir: true },
  { sourceDir: '.claude', subPath: ['.claude', 'skills'] },
  { sourceDir: '.claude-code', subPath: ['.claude-code', 'skills'] },
  { sourceDir: '.cursor', subPath: ['.cursor', 'skills'] },
  { sourceDir: '.gemini/antigravity', subPath: ['.gemini', 'antigravity', 'skills'] },
  { sourceDir: '.agent', subPath: ['.agent', 'skills'] },
  { sourceDir: '.aiden', subPath: ['.aiden', 'skills'] },
  { sourceDir: '.dsh', subPath: ['.dsh', 'skills'] },
]

const UNIVERSAL_USER_EXTRA_ROOT_SPECS: readonly SkillRootSpec[] = [
  { sourceDir: '.gemini/antigravity', subPath: ['.gemini', 'antigravity', 'builtin', 'skills'] },
  { sourceDir: '.gemini/config', subPath: ['.gemini', 'config', 'skills'] },
]

const MAX_ANTIGRAVITY_PLUGIN_DIRS = 64

const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
])

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const INLINE_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu
const MAX_PATH_LENGTH = 4_096
const MAX_QUERY_LENGTH = 256
const MAX_DEPTH = 3
const MAX_SKILLS = 256
const MAX_SKILL_MD_BYTES = 8 * 1024
const MAX_SCANNED_ENTRIES = 2_048
const MAX_NAME_LENGTH = 128
const MAX_DESCRIPTION_LENGTH = 500
const DEFAULT_CACHE_TTL_MS = 8_000
const MAX_CACHE_ENTRIES = 64
const ALLOWED_HIDDEN_DIR = '.system'

const skillCatalogCache = new Map<string, CacheEntry>()

export function clearWorkspaceSkillsCache(): void {
  skillCatalogCache.clear()
}

/**
 * Map a runtime or provider identifier to its canonical skill-root family.
 * Returns `undefined` when omitted or unrecognized (universal fallback across all known roots).
 */
export function normalizeSkillRuntimeId(raw?: string): SkillRuntimeFamily | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim().toLowerCase()
  if (!clean) return undefined
  if (clean === 'codex' || clean === 'openai' || clean.startsWith('codex-') || clean.startsWith('codex_')) {
    return 'codex'
  }
  if (
    clean === 'claude'
    || clean === 'claude-code'
    || clean === 'claude_code'
    || clean.startsWith('claude-')
    || clean.startsWith('claude_')
  ) {
    return 'claude-code'
  }
  if (
    clean === 'agy'
    || clean === 'antigravity'
    || clean.startsWith('agy-')
    || clean.startsWith('agy_')
    || clean.startsWith('antigravity-')
    || clean.startsWith('antigravity_')
  ) {
    return 'agy'
  }
  if (clean === 'aiden' || clean === 'acp-aiden' || clean.startsWith('aiden-') || clean.startsWith('aiden_')) {
    return 'aiden'
  }
  if (
    clean === 'dsh'
    || clean === 'deepseek-harness'
    || clean === 'deepseek_harness'
    || clean === 'acp-dsh'
    || clean.startsWith('dsh-')
    || clean.startsWith('dsh_')
  ) {
    return 'dsh'
  }
  return undefined
}

function isPathWithin(candidate: string, root: string): boolean {
  if (candidate === root) return true
  const relative = path.relative(root, candidate)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function isPathWithinAny(candidate: string, roots: readonly string[]): boolean {
  return roots.some(root => isPathWithin(candidate, root))
}

function isSafeAbsolutePath(value: string): boolean {
  if (value.length === 0 || value.length > MAX_PATH_LENGTH || CONTROL_CHAR_PATTERN.test(value)) {
    return false
  }
  if (!path.isAbsolute(value)) return false
  return !value.split(/[\\/]/u).includes('..')
}

function sanitizeInlineText(raw: string, maxLength: number): string | undefined {
  const cleaned = raw.replace(INLINE_CONTROL_CHAR_PATTERN, ' ').replace(/\s+/gu, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned
}

function stripMatchingQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\(["\\])/gu, '$1').replace(/\\n/gu, ' ')
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/gu, "'")
    }
  }
  return trimmed
}

function parseFrontmatterFallback(
  block: string,
  options: { readonly allowFlowCollections?: boolean } = {},
): { readonly name?: string; readonly description?: string } {
  const allowFlow = options.allowFlowCollections ?? true
  const lines = block.split(/\r?\n/u)
  let name: string | undefined
  let description: string | undefined
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(name|description)\s*:\s*(.*)$/u.exec(lines[i]!)
    if (!match) continue
    const key = match[1]!
    const initial = match[2]!.trim()
    const isBlockScalar = /^[|>][-+]?$/u.test(initial)
    if (!allowFlow && (!initial || isBlockScalar || initial.startsWith('{') || initial.startsWith('['))) {
      continue
    }
    const parts: string[] = isBlockScalar ? [] : (initial ? [stripMatchingQuotes(initial)] : [])
    while (i + 1 < lines.length && /^[ \t]+\S/u.test(lines[i + 1]!)) {
      i += 1
      parts.push(lines[i]!.trim())
    }
    const joined = parts.join(' ').trim()
    if (key === 'name' && name === undefined) {
      name = sanitizeInlineText(joined, MAX_NAME_LENGTH)
    } else if (key === 'description' && description === undefined) {
      description = sanitizeInlineText(joined, MAX_DESCRIPTION_LENGTH)
    }
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  }
}

/**
 * Safely parse YAML frontmatter (`name`, `description`) from a `SKILL.md` prefix.
 * Uses YAML 1.2 core schema with zero custom tags and zero alias expansion, with a
 * simple line-based fallback for hand-written frontmatter containing unquoted colons.
 */
export function parseSkillFrontmatter(raw: string): { readonly name?: string; readonly description?: string } {
  const source = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const openMatch = /^---[ \t]*\r?\n/u.exec(source)
  if (!openMatch) return {}
  const rest = source.slice(openMatch[0].length)
  const closeMatch = /\r?\n---[ \t]*(?:\r?\n|$)/u.exec(rest)
  const block = closeMatch
    ? rest.slice(0, closeMatch.index)
    : (/^---[ \t]*(?:\r?\n|$)/u.test(rest) ? '' : undefined)
  if (block === undefined || !block.trim()) return {}

  try {
    const parsed: unknown = parseYaml(block, {
      schema: 'core',
      customTags: [],
      maxAliasCount: 0,
      logLevel: 'silent',
    })
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      let name = typeof record.name === 'string'
        ? sanitizeInlineText(record.name, MAX_NAME_LENGTH)
        : undefined
      let description = typeof record.description === 'string'
        ? sanitizeInlineText(record.description, MAX_DESCRIPTION_LENGTH)
        : undefined
      // Recover inline unquoted values containing `: ` that YAML parsed as implicit single-line maps.
      if (
        (name === undefined && record.name !== undefined)
        || (description === undefined && record.description !== undefined)
      ) {
        const inlineFallback = parseFrontmatterFallback(block, { allowFlowCollections: false })
        if (name === undefined && record.name !== undefined) name = inlineFallback.name
        if (description === undefined && record.description !== undefined) description = inlineFallback.description
      }
      return {
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
      }
    }
    return {}
  } catch {
    return parseFrontmatterFallback(block)
  }
}

async function readBoundedUtf8(filePath: string, maxBytes: number): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    if (!info.isFile()) return undefined
    const length = Math.min(info.size, maxBytes)
    if (length <= 0) return ''
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return buffer.subarray(0, offset).toString('utf8')
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function buildEnvOverrideCandidates(
  runtimeId: SkillRuntimeFamily | undefined,
  env: NodeJS.ProcessEnv,
): readonly CandidateRoot[] {
  const candidates: CandidateRoot[] = []
  const pushOverride = (
    value: string | undefined,
    subPath: readonly string[],
    sourceDir: string,
    displayPrefix: string,
    allowSystemHiddenDir = false,
  ) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (!isSafeAbsolutePath(trimmed)) return
    candidates.push({
      dir: path.join(trimmed, ...subPath),
      sourceDir,
      displayPrefix,
      requireWithinBase: false,
      allowSystemHiddenDir,
    })
  }

  if (runtimeId === undefined || runtimeId === 'codex') {
    pushOverride(env.CODEX_HOME, ['skills'], '.codex', '~/.codex/skills', true)
  }
  if (runtimeId === undefined || runtimeId === 'claude-code') {
    pushOverride(env.CLAUDE_CONFIG_DIR, ['skills'], '.claude', '~/.claude/skills')
  }
  if (runtimeId === undefined || runtimeId === 'agy') {
    pushOverride(env.ANTIGRAVITY_APP_DATA_DIR, ['skills'], '.gemini/antigravity', '~/.gemini/antigravity/skills')
    pushOverride(
      env.ANTIGRAVITY_APP_DATA_DIR,
      ['builtin', 'skills'],
      '.gemini/antigravity',
      '~/.gemini/antigravity/builtin/skills',
    )
  }
  if (runtimeId === undefined || runtimeId === 'aiden') {
    pushOverride(env.AIDEN_HOME, ['skills'], '.aiden', '~/.aiden/skills')
  }
  if (runtimeId === undefined || runtimeId === 'dsh') {
    pushOverride(env.DSH_HOME, ['skills'], '.dsh', '~/.dsh/skills')
  }
  return candidates
}

async function discoverAntigravityPluginCandidates(canonicalBase: string): Promise<readonly CandidateRoot[]> {
  const pluginsDir = path.join(canonicalBase, '.gemini', 'config', 'plugins')
  let dirents
  try {
    const realPluginsDir = await realpath(pluginsDir)
    if (!isPathWithin(realPluginsDir, canonicalBase)) return []
    dirents = await readdir(realPluginsDir, { withFileTypes: true })
  } catch {
    return []
  }
  dirents.sort((left, right) => left.name.localeCompare(right.name, 'en'))
  const candidates: CandidateRoot[] = []
  for (const dirent of dirents) {
    if (candidates.length >= MAX_ANTIGRAVITY_PLUGIN_DIRS) break
    const name = dirent.name
    if (!name || name.startsWith('.') || IGNORED_DIRECTORY_NAMES.has(name)) continue
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue
    candidates.push({
      dir: path.join(pluginsDir, name, 'skills'),
      sourceDir: '.gemini/config',
      displayPrefix: `~/.gemini/config/plugins/${name}/skills`,
      requireWithinBase: true,
      allowSystemHiddenDir: false,
    })
  }
  return candidates
}

async function buildScopeCandidates(
  scope: 'workspace' | 'user',
  baseDir: string,
  runtimeId: SkillRuntimeFamily | undefined,
  env: NodeJS.ProcessEnv,
): Promise<readonly CandidateRoot[]> {
  const candidates: CandidateRoot[] = []
  const pushSpec = (spec: SkillRootSpec) => {
    const dir = path.join(baseDir, ...spec.subPath)
    const displayPrefix = scope === 'user'
      ? `~/${spec.subPath.join('/')}`
      : spec.subPath.join('/')
    candidates.push({
      dir,
      sourceDir: spec.sourceDir,
      displayPrefix,
      requireWithinBase: true,
      allowSystemHiddenDir: Boolean(spec.allowSystemHiddenDir),
    })
  }

  if (runtimeId !== undefined) {
    // Explicit runtime: runtime-specific roots take precedence over shared `.agents` within the same scope.
    if (scope === 'user') {
      candidates.push(...buildEnvOverrideCandidates(runtimeId, env))
    }
    for (const spec of RUNTIME_WORKSPACE_ROOT_SPECS[runtimeId]) {
      pushSpec(spec)
    }
    if (scope === 'user') {
      for (const spec of RUNTIME_USER_EXTRA_ROOT_SPECS[runtimeId] ?? []) {
        pushSpec(spec)
      }
      if (runtimeId === 'agy') {
        candidates.push(...await discoverAntigravityPluginCandidates(baseDir))
      }
    }
    pushSpec(SHARED_AGENT_ROOT_SPEC)
    return candidates
  }

  // Universal fallback (omitted or unrecognized runtime): scan all known roots with `.agents` first.
  for (const spec of UNIVERSAL_SKILL_ROOT_SPECS) {
    pushSpec(spec)
  }
  if (scope === 'user') {
    for (const spec of UNIVERSAL_USER_EXTRA_ROOT_SPECS) {
      pushSpec(spec)
    }
    candidates.push(...await discoverAntigravityPluginCandidates(baseDir))
    candidates.push(...buildEnvOverrideCandidates(undefined, env))
  }
  return candidates
}

async function resolveScopeRoots(
  scope: 'workspace' | 'user',
  baseDir: string,
  runtimeId: SkillRuntimeFamily | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly roots: readonly ResolvedRoot[]; readonly allowedRealRoots: readonly string[] }> {
  let canonicalBase: string
  try {
    const baseInfo = await stat(baseDir)
    if (!baseInfo.isDirectory()) return { roots: [], allowedRealRoots: [] }
    canonicalBase = await realpath(baseDir)
  } catch {
    return { roots: [], allowedRealRoots: [] }
  }

  const candidates = await buildScopeCandidates(scope, canonicalBase, runtimeId, env)
  const roots: ResolvedRoot[] = []
  const allowedSet = new Set<string>()

  for (const candidate of candidates) {
    try {
      await lstat(candidate.dir)
      const info = await stat(candidate.dir)
      if (!info.isDirectory()) continue
      const realDir = await realpath(candidate.dir)
      if (candidate.requireWithinBase && !isPathWithin(realDir, canonicalBase)) {
        continue
      }
      if (allowedSet.has(realDir)) continue
      allowedSet.add(realDir)
      roots.push({
        realDir,
        sourceDir: candidate.sourceDir,
        displayPrefix: candidate.displayPrefix,
        allowSystemHiddenDir: candidate.allowSystemHiddenDir,
      })
    } catch {
      // Missing or unreadable skill root is normal and skipped silently.
    }
  }

  return { roots, allowedRealRoots: [...allowedSet] }
}

async function scanScopeSkills(input: {
  readonly scope: 'workspace' | 'user'
  readonly baseDir: string
  readonly runtimeId: SkillRuntimeFamily | undefined
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal | undefined
  readonly seenNames: Set<string>
  readonly output: WorkspaceSkillEntry[]
}): Promise<boolean> {
  const { roots, allowedRealRoots } = await resolveScopeRoots(
    input.scope,
    input.baseDir,
    input.runtimeId,
    input.env,
  )
  if (roots.length === 0) return false

  const visitedRealDirs = new Set<string>()
  let scannedEntries = 0

  const visit = async (
    currentDir: string,
    root: ResolvedRoot,
    relSegments: readonly string[],
    depth: number,
  ): Promise<boolean> => {
    if (input.signal?.aborted) return true
    if (input.output.length >= MAX_SKILLS || scannedEntries >= MAX_SCANNED_ENTRIES) return false

    let dirents
    try {
      dirents = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return false
    }
    dirents.sort((left, right) => left.name.localeCompare(right.name, 'en'))

    if (depth >= 1) {
      const skillFileDirent = dirents.find(entry => entry.name === 'SKILL.md')
      if (skillFileDirent) {
        const skillFilePath = path.join(currentDir, 'SKILL.md')
        try {
          const realFilePath = await realpath(skillFilePath)
          if (isPathWithinAny(realFilePath, allowedRealRoots)) {
            const content = await readBoundedUtf8(realFilePath, MAX_SKILL_MD_BYTES)
            if (content !== undefined) {
              const frontmatter = parseSkillFrontmatter(content)
              const fallbackName = sanitizeInlineText(relSegments[relSegments.length - 1] ?? '', MAX_NAME_LENGTH)
              const name = frontmatter.name ?? fallbackName
              if (name) {
                const key = name.toLowerCase()
                if (!input.seenNames.has(key) && input.output.length < MAX_SKILLS) {
                  input.seenNames.add(key)
                  let sourceDir = root.sourceDir
                  if (root.sourceDir === '.agents') {
                    const markerPath = path.join(currentDir, '.cordisx-managed.json')
                    try {
                      const markerStat = await lstat(markerPath)
                      if (markerStat.isFile() && !markerStat.isSymbolicLink() && markerStat.size <= 16_384) {
                        const markerRaw = await readBoundedUtf8(markerPath, 16_384)
                        if (markerRaw) {
                          const marker = JSON.parse(markerRaw) as { managedBy?: unknown; pluginId?: unknown }
                          if (
                            marker?.managedBy === 'cordisx-plugin'
                            && typeof marker.pluginId === 'string'
                            && marker.pluginId.trim()
                          ) {
                            sourceDir = `plugin:${marker.pluginId.trim()}`
                          }
                        }
                      }
                    } catch {
                      // Missing or invalid marker leaves default sourceDir intact.
                    }
                  }
                  input.output.push({
                    name,
                    ...(frontmatter.description === undefined ? {} : { description: frontmatter.description }),
                    scope: input.scope,
                    sourceDir,
                    relativePath: [root.displayPrefix, ...relSegments, 'SKILL.md'].join('/'),
                  })
                }
              }
            }
          }
        } catch {
          // Broken symlink or unreadable SKILL.md is skipped safely.
        }
        return false
      }
    }

    if (depth >= MAX_DEPTH) return false

    for (const dirent of dirents) {
      if (input.signal?.aborted) return true
      if (input.output.length >= MAX_SKILLS || scannedEntries >= MAX_SCANNED_ENTRIES) break
      const entryName = dirent.name
      if (!entryName || IGNORED_DIRECTORY_NAMES.has(entryName)) continue
      if (entryName.startsWith('.') && !(root.allowSystemHiddenDir && entryName === ALLOWED_HIDDEN_DIR)) continue
      if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue

      scannedEntries += 1
      const childPath = path.join(currentDir, entryName)
      let realChildPath: string
      try {
        realChildPath = await realpath(childPath)
        if (!isPathWithinAny(realChildPath, allowedRealRoots)) continue
        const childInfo = await stat(realChildPath)
        if (!childInfo.isDirectory()) continue
      } catch {
        continue
      }
      if (visitedRealDirs.has(realChildPath)) continue
      visitedRealDirs.add(realChildPath)

      const aborted = await visit(realChildPath, root, [...relSegments, entryName], depth + 1)
      if (aborted) return true
    }

    return false
  }

  for (const root of roots) {
    if (input.signal?.aborted) return true
    if (input.output.length >= MAX_SKILLS || scannedEntries >= MAX_SCANNED_ENTRIES) break
    if (visitedRealDirs.has(root.realDir)) continue
    visitedRealDirs.add(root.realDir)
    const aborted = await visit(root.realDir, root, [], 0)
    if (aborted) return true
  }

  return false
}

function isSubsequence(needle: string, haystack: string): boolean {
  let j = 0
  for (let i = 0; i < haystack.length && j < needle.length; i += 1) {
    if (haystack.charCodeAt(i) === needle.charCodeAt(j)) j += 1
  }
  return j === needle.length
}

function scoreSkillMatch(queryLower: string, skill: WorkspaceSkillEntry): number | undefined {
  const scopeBonus = skill.scope === 'workspace' ? 20 : 0
  if (!queryLower) return 100 + scopeBonus

  const nameLower = skill.name.toLowerCase()
  const descLower = (skill.description ?? '').toLowerCase()
  const sourceLower = skill.sourceDir.toLowerCase()

  if (nameLower === queryLower) return 1000 + scopeBonus
  if (nameLower.startsWith(queryLower)) {
    return 850 + scopeBonus - Math.min(nameLower.length, 64) * 0.1
  }
  const nameIdx = nameLower.indexOf(queryLower)
  if (nameIdx !== -1) {
    const prev = nameIdx > 0 ? nameLower[nameIdx - 1] : undefined
    const atBoundary = prev === '-' || prev === '_' || prev === '/' || prev === ':'
    return (atBoundary ? 720 : 650) + scopeBonus - nameIdx * 0.5
  }
  if (isSubsequence(queryLower, nameLower)) {
    return 480 + scopeBonus - Math.min(nameLower.length, 64) * 0.2
  }
  if (sourceLower === queryLower || sourceLower.includes(queryLower)) {
    return 420 + scopeBonus
  }
  const descIdx = descLower.indexOf(queryLower)
  if (descIdx !== -1) {
    return 320 + scopeBonus - Math.min(descIdx, 200) * 0.1
  }
  if (isSubsequence(queryLower, sourceLower)) {
    return 240 + scopeBonus
  }
  if (descLower && isSubsequence(queryLower, descLower)) {
    return 160 + scopeBonus
  }
  return undefined
}

function filterAndRankSkills(
  skills: readonly WorkspaceSkillEntry[],
  queryLower: string,
  limit: number,
): readonly WorkspaceSkillEntry[] {
  const scored: { readonly skill: WorkspaceSkillEntry; readonly score: number }[] = []
  for (const skill of skills) {
    const score = scoreSkillMatch(queryLower, skill)
    if (score !== undefined) scored.push({ skill, score })
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    if (left.skill.scope !== right.skill.scope) return left.skill.scope === 'workspace' ? -1 : 1
    if (left.skill.name.length !== right.skill.name.length) {
      return left.skill.name.length - right.skill.name.length
    }
    return left.skill.name.localeCompare(right.skill.name, 'en')
  })
  return scored.slice(0, limit).map(item => item.skill)
}

function cacheKeyFor(
  workspacePath: string | undefined,
  userHomeDir: string,
  runtimeId: SkillRuntimeFamily | undefined,
  env: NodeJS.ProcessEnv,
): string {
  return [
    workspacePath ?? '',
    userHomeDir,
    runtimeId ?? '*',
    env.CODEX_HOME ?? '',
    env.CLAUDE_CONFIG_DIR ?? '',
    env.ANTIGRAVITY_APP_DATA_DIR ?? '',
    env.AIDEN_HOME ?? '',
    env.DSH_HOME ?? '',
  ].join('\u0000')
}

function writeCache(key: string, skills: readonly WorkspaceSkillEntry[], expiresAt: number): void {
  if (skillCatalogCache.has(key)) skillCatalogCache.delete(key)
  skillCatalogCache.set(key, { expiresAt, skills })
  while (skillCatalogCache.size > MAX_CACHE_ENTRIES) {
    const oldest = skillCatalogCache.keys().next().value
    if (oldest === undefined) break
    skillCatalogCache.delete(oldest)
  }
}

/**
 * Discover local workspace and user-home `SKILL.md` files for Web Chat `/` and `$` autocomplete.
 * Strictly bounds recursion depth, entry count, file read size, and symlink containment, with
 * workspace skills taking precedence over user-home skills on duplicate names.
 */
export async function discoverWorkspaceSkills(
  input: WorkspaceSkillsRequest = {},
  options: DiscoverWorkspaceSkillsOptions = {},
): Promise<WorkspaceSkillsResult> {
  const rawWorkspacePath = input.workspacePath
  let workspacePath: string | undefined
  if (rawWorkspacePath !== undefined) {
    if (typeof rawWorkspacePath !== 'string') {
      return { ok: false, error: 'Workspace path must be a string', code: 'invalid-workspace-path' }
    }
    const trimmed = rawWorkspacePath.trim()
    if (trimmed.length > 0) {
      if (!isSafeAbsolutePath(trimmed)) {
        return {
          ok: false,
          error: 'Workspace path must be a valid absolute path without traversal segments',
          code: 'invalid-workspace-path',
        }
      }
      workspacePath = trimmed
    }
  }

  let runtimeId: SkillRuntimeFamily | undefined
  if (input.runtimeId !== undefined) {
    if (
      typeof input.runtimeId !== 'string'
      || input.runtimeId.length > MAX_NAME_LENGTH
      || CONTROL_CHAR_PATTERN.test(input.runtimeId)
    ) {
      return { ok: false, error: 'Runtime id is invalid', code: 'invalid-runtime-id' }
    }
    runtimeId = normalizeSkillRuntimeId(input.runtimeId)
  }

  const rawQuery = input.query ?? ''
  if (typeof rawQuery !== 'string' || rawQuery.length > MAX_QUERY_LENGTH || CONTROL_CHAR_PATTERN.test(rawQuery)) {
    return { ok: false, error: 'Skill search query is invalid', code: 'invalid-query' }
  }

  const limit = input.limit === undefined ? MAX_SKILLS : input.limit
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SKILLS) {
    return { ok: false, error: `Skill search limit must be between 1 and ${MAX_SKILLS}`, code: 'invalid-limit' }
  }

  if (options.signal?.aborted) {
    return { ok: false, error: 'Workspace skill search aborted', code: 'aborted' }
  }

  const env = options.env ?? (options.userHomeDir === undefined ? process.env : {})
  const userHomeDir = options.userHomeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir()
  const now = options.now ?? Date.now
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  const cacheKey = cacheKeyFor(workspacePath, userHomeDir, runtimeId, env)
  const queryLower = rawQuery.trim().toLowerCase()

  if (!options.disableCache && cacheTtlMs > 0) {
    const cached = skillCatalogCache.get(cacheKey)
    if (cached && cached.expiresAt > now()) {
      return { ok: true, skills: filterAndRankSkills(cached.skills, queryLower, limit) }
    }
  }

  const discovered: WorkspaceSkillEntry[] = []
  const seenNames = new Set<string>()

  if (workspacePath !== undefined) {
    const aborted = await scanScopeSkills({
      scope: 'workspace',
      baseDir: workspacePath,
      runtimeId,
      env,
      signal: options.signal,
      seenNames,
      output: discovered,
    })
    if (aborted) return { ok: false, error: 'Workspace skill search aborted', code: 'aborted' }
  }

  if (typeof userHomeDir === 'string' && isSafeAbsolutePath(userHomeDir)) {
    const aborted = await scanScopeSkills({
      scope: 'user',
      baseDir: userHomeDir,
      runtimeId,
      env,
      signal: options.signal,
      seenNames,
      output: discovered,
    })
    if (aborted) return { ok: false, error: 'Workspace skill search aborted', code: 'aborted' }
  }

  if (!options.disableCache && cacheTtlMs > 0) {
    writeCache(cacheKey, discovered, now() + cacheTtlMs)
  }

  return { ok: true, skills: filterAndRankSkills(discovered, queryLower, limit) }
}
