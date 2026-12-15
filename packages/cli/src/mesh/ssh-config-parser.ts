import { readdir, readFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const SAFE_SSH_HOST_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u
const MAX_INCLUDE_DEPTH = 8

export interface SshConfigHostEntry {
  readonly hostAlias: string
  readonly hostName: string
  readonly user?: string
  readonly port: number
  readonly identityFile?: string
  readonly proxyJump?: string
  readonly sourceFile?: string
}

/**
 * Strictly validate an SSH Host alias before passing it to `ssh`.
 * Rejects leading dashes (`-o...`), wildcards, whitespace, control characters,
 * and shell metacharacters to prevent option or command injection.
 */
export function isSafeSshHostAlias(alias: unknown): alias is string {
  if (typeof alias !== 'string') return false
  const trimmed = alias.trim()
  if (trimmed !== alias || trimmed.length === 0 || trimmed.length > 128) return false
  if (trimmed.startsWith('-') || trimmed.includes('..')) return false
  return SAFE_SSH_HOST_ALIAS_RE.test(trimmed)
}

export function buildSshEndpointUrl(entry: Pick<SshConfigHostEntry, 'hostName' | 'user' | 'port'>): string {
  const userPart = entry.user ? `${encodeURIComponent(entry.user)}@` : ''
  const hostPart = entry.hostName.includes(':') && !entry.hostName.startsWith('[')
    ? `[${entry.hostName}]`
    : entry.hostName
  return `ssh://${userPart}${hostPart}:${entry.port}`
}

function isWildcardPattern(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?') || pattern.startsWith('!')
}

function expandHome(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2))
  }
  return rawPath
}

function stripInlineComment(line: string): string {
  let inQuotes = false
  let quoteChar = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (inQuotes) {
      if (ch === quoteChar) inQuotes = false
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuotes = true
      quoteChar = ch
      continue
    }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

function tokenizeSshValues(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  let quoteChar = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (inQuotes) {
      if (ch === quoteChar) inQuotes = false
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuotes = true
      quoteChar = ch
      continue
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

function parseDirectiveLine(rawLine: string): { readonly keyword: string; readonly rawValue: string } | null {
  const cleaned = stripInlineComment(rawLine).trim()
  if (!cleaned) return null
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/u.exec(cleaned)
  if (!match) return null
  return { keyword: match[1]!.toLowerCase(), rawValue: match[2]!.trim() }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`^${escaped.replace(/\*/gu, '.*').replace(/\?/gu, '.')}$`, 'u')
}

async function resolveIncludePaths(patternToken: string, sshDir: string, homeDir: string): Promise<string[]> {
  const expanded = expandHome(patternToken, homeDir)
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(sshDir, expanded)
  if (!resolved.includes('*') && !resolved.includes('?')) return [resolved]
  const dir = path.dirname(resolved)
  const matcher = globToRegExp(path.basename(resolved))
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && matcher.test(entry.name))
      .map(entry => path.join(dir, entry.name))
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

interface MutableHostDraft {
  readonly hostAlias: string
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
  proxyJump?: string
  readonly sourceFile: string
}

interface WildcardDefaults {
  user?: string
  port?: number
  identityFile?: string
  proxyJump?: string
}

async function parseSshConfigRecursive(input: {
  readonly filePath: string
  readonly sshDir: string
  readonly homeDir: string
  readonly visited: Set<string>
  readonly depth: number
  readonly hostMap: Map<string, MutableHostDraft>
  readonly hostOrder: string[]
  readonly wildcardDefaults: WildcardDefaults
}): Promise<boolean> {
  if (input.depth > MAX_INCLUDE_DEPTH) return false
  let canonicalPath: string
  try {
    canonicalPath = await realpath(input.filePath)
  } catch {
    return false
  }
  if (input.visited.has(canonicalPath)) return false
  input.visited.add(canonicalPath)

  let content: string
  try {
    content = await readFile(canonicalPath, 'utf8')
  } catch {
    return false
  }

  let activeTargets: string[] = []
  let activeWildcard = false
  let inMatchBlock = false

  for (const rawLine of content.split(/\r?\n/u)) {
    const directive = parseDirectiveLine(rawLine)
    if (!directive) continue
    const { keyword, rawValue } = directive

    if (keyword === 'include') {
      for (const pattern of tokenizeSshValues(rawValue)) {
        const matchedFiles = await resolveIncludePaths(pattern, input.sshDir, input.homeDir)
        for (const nextFile of matchedFiles) {
          await parseSshConfigRecursive({ ...input, filePath: nextFile, depth: input.depth + 1 })
        }
      }
      continue
    }

    if (keyword === 'match') {
      inMatchBlock = true
      activeTargets = []
      activeWildcard = false
      continue
    }

    if (keyword === 'host') {
      inMatchBlock = false
      const patterns = tokenizeSshValues(rawValue)
      activeTargets = []
      activeWildcard = patterns.some(p => p === '*')
      for (const pattern of patterns) {
        if (isWildcardPattern(pattern) || !isSafeSshHostAlias(pattern)) continue
        if (!input.hostMap.has(pattern)) {
          input.hostMap.set(pattern, { hostAlias: pattern, sourceFile: canonicalPath })
          input.hostOrder.push(pattern)
        }
        activeTargets.push(pattern)
      }
      continue
    }

    if (inMatchBlock) continue
    const firstValue = tokenizeSshValues(rawValue)[0]
    if (!firstValue) continue

    const applyTo = (target: WildcardDefaults & { hostName?: string }, allowHostName: boolean) => {
      if (allowHostName && keyword === 'hostname' && target.hostName === undefined) {
        target.hostName = firstValue
      } else if (keyword === 'user' && target.user === undefined) {
        target.user = firstValue
      } else if (keyword === 'port' && target.port === undefined) {
        const parsedPort = Number.parseInt(firstValue, 10)
        if (Number.isSafeInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535) {
          target.port = parsedPort
        }
      } else if (keyword === 'identityfile' && target.identityFile === undefined) {
        target.identityFile = expandHome(firstValue, input.homeDir)
      } else if (keyword === 'proxyjump' && target.proxyJump === undefined) {
        target.proxyJump = rawValue.replace(/^["']|["']$/gu, '')
      }
    }

    for (const alias of activeTargets) {
      const draft = input.hostMap.get(alias)
      if (draft) applyTo(draft, true)
    }
    if (activeWildcard) applyTo(input.wildcardDefaults, false)
  }
  return true
}

export async function parseSshConfigHosts(options: {
  readonly homeDir?: string
  readonly sshConfigPath?: string
} = {}): Promise<{
  readonly sshConfigPath: string
  readonly configExists: boolean
  readonly entries: readonly SshConfigHostEntry[]
}> {
  const homeDir = options.homeDir ?? os.homedir()
  const sshDir = path.join(homeDir, '.ssh')
  const sshConfigPath = options.sshConfigPath ?? path.join(sshDir, 'config')
  const hostMap = new Map<string, MutableHostDraft>()
  const hostOrder: string[] = []
  const wildcardDefaults: WildcardDefaults = {}

  const configExists = await parseSshConfigRecursive({
    filePath: sshConfigPath,
    sshDir: path.dirname(sshConfigPath),
    homeDir,
    visited: new Set<string>(),
    depth: 0,
    hostMap,
    hostOrder,
    wildcardDefaults,
  })

  const entries: SshConfigHostEntry[] = hostOrder.map(alias => {
    const draft = hostMap.get(alias)!
    const user = draft.user ?? wildcardDefaults.user
    const port = draft.port ?? wildcardDefaults.port ?? 22
    const identityFile = draft.identityFile ?? wildcardDefaults.identityFile
    const proxyJump = draft.proxyJump ?? wildcardDefaults.proxyJump
    return {
      hostAlias: draft.hostAlias,
      hostName: draft.hostName ?? draft.hostAlias,
      ...(user ? { user } : {}),
      port,
      ...(identityFile ? { identityFile } : {}),
      ...(proxyJump ? { proxyJump } : {}),
      sourceFile: draft.sourceFile,
    }
  })

  return { sshConfigPath, configExists, entries }
}
