import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const SSH_DISCOVERY_MAX_PROBE_PORTS = 32
export const SSH_DISCOVERY_MAX_IGNORED_HOSTS = 128
export const SSH_DISCOVERY_MIN_PROBE_TIMEOUT_MS = 1_000
export const SSH_DISCOVERY_MAX_PROBE_TIMEOUT_MS = 15_000
export const SSH_DISCOVERY_DEFAULT_PROBE_TIMEOUT_MS = 12_000

const PORT_TOKEN_RE = /^\d{1,5}$/u
const IGNORED_HOST_MAX_LEN = 255
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const IGNORED_HOST_TOKEN_RE = /^[A-Za-z0-9._:*?-]+$/u

export interface SshDiscoverySettings {
  readonly probePorts: readonly number[]
  readonly enableCustomPortProbe: boolean
  readonly enableProcessDiscovery: boolean
  readonly ignoredHosts: readonly string[]
  readonly probeTimeoutMs: number
  readonly updatedAt?: string
}

export interface SshDiscoverySettingsPatch {
  readonly probePorts?: readonly number[]
  readonly enableCustomPortProbe?: boolean
  readonly enableProcessDiscovery?: boolean
  readonly ignoredHosts?: readonly string[]
  readonly probeTimeoutMs?: number
}

export const DEFAULT_SSH_DISCOVERY_SETTINGS: SshDiscoverySettings = Object.freeze({
  probePorts: Object.freeze([]),
  enableCustomPortProbe: true,
  enableProcessDiscovery: true,
  ignoredHosts: Object.freeze([]),
  probeTimeoutMs: SSH_DISCOVERY_DEFAULT_PROBE_TIMEOUT_MS,
})

interface StoredSshDiscoverySettingsDocument {
  readonly version: 1
  readonly probePorts: readonly number[]
  readonly enableCustomPortProbe?: boolean
  readonly enableProcessDiscovery?: boolean
  readonly ignoredHosts?: readonly string[]
  readonly probeTimeoutMs?: number
  readonly updatedAt: string
}

export type ParseProbePortsResult =
  | { readonly ok: true; readonly ports: readonly number[] }
  | { readonly ok: false; readonly message: string }

export type ParseIgnoredHostsResult =
  | { readonly ok: true; readonly hosts: readonly string[] }
  | { readonly ok: false; readonly message: string }

export type ParseProbeTimeoutResult =
  | { readonly ok: true; readonly timeoutMs: number }
  | { readonly ok: false; readonly message: string }

function parseSinglePortToken(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 && raw <= 65_535 ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!PORT_TOKEN_RE.test(trimmed)) return null
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : null
  }
  return null
}

function parseSingleIgnoredHostToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (
    !trimmed
    || trimmed.length > IGNORED_HOST_MAX_LEN
    || CONTROL_CHAR_RE.test(trimmed)
    || !IGNORED_HOST_TOKEN_RE.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

/**
 * Strictly parse and deduplicate user-supplied custom CordisX probe ports.
 * Accepts an array of port numbers/strings or a delimiter-separated string
 * (commas, spaces, semicolons, or CJK commas).
 */
export function parseSshProbePortsInput(raw: unknown): ParseProbePortsResult {
  let rawItems: unknown[]
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, ports: [] }
  }
  if (Array.isArray(raw)) {
    rawItems = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: true, ports: [] }
    rawItems = trimmed.split(/[\s,;，、]+/u).filter(Boolean)
  } else if (typeof raw === 'number') {
    rawItems = [raw]
  } else {
    return { ok: false, message: 'probePorts must be an array of TCP port numbers (1-65535)' }
  }

  const ports: number[] = []
  const seen = new Set<number>()
  for (const item of rawItems) {
    if (typeof item === 'string' && !item.trim()) continue
    const port = parseSinglePortToken(item)
    if (port === null) {
      return {
        ok: false,
        message: `Invalid TCP port "${String(item)}" (expected integer between 1 and 65535)`,
      }
    }
    if (!seen.has(port)) {
      seen.add(port)
      ports.push(port)
      if (ports.length > SSH_DISCOVERY_MAX_PROBE_PORTS) {
        return {
          ok: false,
          message: `At most ${SSH_DISCOVERY_MAX_PROBE_PORTS} custom probe ports may be configured`,
        }
      }
    }
  }
  return { ok: true, ports }
}

/**
 * Leniently sanitize probe ports loaded from persisted disk state or internal callers.
 */
export function sanitizeSshProbePorts(raw: unknown): readonly number[] {
  if (!Array.isArray(raw)) return []
  const ports: number[] = []
  const seen = new Set<number>()
  for (const item of raw) {
    const port = parseSinglePortToken(item)
    if (port !== null && !seen.has(port)) {
      seen.add(port)
      ports.push(port)
      if (ports.length >= SSH_DISCOVERY_MAX_PROBE_PORTS) break
    }
  }
  return ports
}

/**
 * Strictly parse and deduplicate ignored SSH host rules (exact hostnames/aliases or `*`/`?` wildcards).
 */
export function parseSshIgnoredHostsInput(raw: unknown): ParseIgnoredHostsResult {
  let rawItems: unknown[]
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, hosts: [] }
  }
  if (Array.isArray(raw)) {
    rawItems = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: true, hosts: [] }
    rawItems = trimmed.split(/[\s,;，、]+/u).filter(Boolean)
  } else {
    return { ok: false, message: 'ignoredHosts must be an array of host aliases or patterns' }
  }

  const hosts: string[] = []
  const seenLower = new Set<string>()
  for (const item of rawItems) {
    if (typeof item === 'string' && !item.trim()) continue
    const token = parseSingleIgnoredHostToken(item)
    if (token === null) {
      return {
        ok: false,
        message: `Invalid SSH host rule "${String(item)}" (use host aliases, hostnames, or * wildcards)`,
      }
    }
    const lower = token.toLowerCase()
    if (!seenLower.has(lower)) {
      seenLower.add(lower)
      hosts.push(token)
      if (hosts.length > SSH_DISCOVERY_MAX_IGNORED_HOSTS) {
        return {
          ok: false,
          message: `At most ${SSH_DISCOVERY_MAX_IGNORED_HOSTS} ignored host rules may be configured`,
        }
      }
    }
  }
  return { ok: true, hosts }
}

/**
 * Leniently sanitize ignored SSH host rules from persisted disk state or internal callers.
 */
export function sanitizeSshIgnoredHosts(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  const hosts: string[] = []
  const seenLower = new Set<string>()
  for (const item of raw) {
    const token = parseSingleIgnoredHostToken(item)
    if (token !== null) {
      const lower = token.toLowerCase()
      if (!seenLower.has(lower)) {
        seenLower.add(lower)
        hosts.push(token)
        if (hosts.length >= SSH_DISCOVERY_MAX_IGNORED_HOSTS) break
      }
    }
  }
  return hosts
}

/**
 * Strictly parse and validate per-host probe timeout (milliseconds, 1000–15000).
 */
export function parseSshProbeTimeoutMsInput(raw: unknown): ParseProbeTimeoutResult {
  const parsed = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d{1,6}$/u.test(raw.trim())
    ? Number.parseInt(raw.trim(), 10)
    : Number.NaN
  if (
    !Number.isSafeInteger(parsed)
    || parsed < SSH_DISCOVERY_MIN_PROBE_TIMEOUT_MS
    || parsed > SSH_DISCOVERY_MAX_PROBE_TIMEOUT_MS
  ) {
    return {
      ok: false,
      message:
        `probeTimeoutMs must be an integer between ${SSH_DISCOVERY_MIN_PROBE_TIMEOUT_MS} and ${SSH_DISCOVERY_MAX_PROBE_TIMEOUT_MS}`,
    }
  }
  return { ok: true, timeoutMs: parsed }
}

/**
 * Leniently sanitize per-host probe timeout loaded from disk or internal callers.
 */
export function sanitizeSshProbeTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return SSH_DISCOVERY_DEFAULT_PROBE_TIMEOUT_MS
  }
  return Math.max(
    SSH_DISCOVERY_MIN_PROBE_TIMEOUT_MS,
    Math.min(SSH_DISCOVERY_MAX_PROBE_TIMEOUT_MS, Math.trunc(raw)),
  )
}

function wildcardRuleMatches(rule: string, target: string): boolean {
  const ruleLower = rule.toLowerCase()
  const targetLower = target.toLowerCase()
  if (!ruleLower.includes('*') && !ruleLower.includes('?')) {
    return ruleLower === targetLower
  }
  const escaped = ruleLower
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*')
    .replace(/\?/gu, '.')
  return new RegExp(`^${escaped}$`, 'u').test(targetLower)
}

/**
 * Returns true if an SSH config entry's alias or hostname matches any configured ignored-host rule.
 */
export function matchesIgnoredSshHost(
  entry: { readonly hostAlias: string; readonly hostName: string },
  ignoredHosts: readonly string[],
): boolean {
  if (ignoredHosts.length === 0) return false
  for (const rule of ignoredHosts) {
    if (wildcardRuleMatches(rule, entry.hostAlias) || wildcardRuleMatches(rule, entry.hostName)) {
      return true
    }
  }
  return false
}

/**
 * Atomic 0600 store (`<CORDISX_HOME>/mesh/ssh-discovery-settings.json`)
 * persisting SSH auto-discovery ports and rules.
 */
export class MeshSshDiscoverySettingsStore {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(readonly homeDir: string) {
    this.filePath = path.join(homeDir, 'mesh', 'ssh-discovery-settings.json')
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async readUnlocked(): Promise<SshDiscoverySettings> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredSshDiscoverySettingsDocument>
      if (!parsed || typeof parsed !== 'object') {
        return { ...DEFAULT_SSH_DISCOVERY_SETTINGS }
      }
      return {
        probePorts: sanitizeSshProbePorts(parsed.probePorts),
        enableCustomPortProbe: typeof parsed.enableCustomPortProbe === 'boolean'
          ? parsed.enableCustomPortProbe
          : DEFAULT_SSH_DISCOVERY_SETTINGS.enableCustomPortProbe,
        enableProcessDiscovery: typeof parsed.enableProcessDiscovery === 'boolean'
          ? parsed.enableProcessDiscovery
          : DEFAULT_SSH_DISCOVERY_SETTINGS.enableProcessDiscovery,
        ignoredHosts: sanitizeSshIgnoredHosts(parsed.ignoredHosts),
        probeTimeoutMs: sanitizeSshProbeTimeoutMs(parsed.probeTimeoutMs),
        ...(typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim()
          ? { updatedAt: parsed.updatedAt.trim() }
          : {}),
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ...DEFAULT_SSH_DISCOVERY_SETTINGS }
      }
      return { ...DEFAULT_SSH_DISCOVERY_SETTINGS }
    }
  }

  async load(): Promise<SshDiscoverySettings> {
    return await this.serialized(() => this.readUnlocked())
  }

  async save(input: readonly number[] | SshDiscoverySettingsPatch): Promise<SshDiscoverySettings> {
    const patch: SshDiscoverySettingsPatch = Array.isArray(input)
      ? { probePorts: input as readonly number[] }
      : input as SshDiscoverySettingsPatch
    let nextProbePorts: readonly number[] | undefined
    if (patch.probePorts !== undefined) {
      const parsedPorts = parseSshProbePortsInput(patch.probePorts)
      if (!parsedPorts.ok) throw new Error(parsedPorts.message)
      nextProbePorts = parsedPorts.ports
    }
    let nextIgnoredHosts: readonly string[] | undefined
    if (patch.ignoredHosts !== undefined) {
      const parsedHosts = parseSshIgnoredHostsInput(patch.ignoredHosts)
      if (!parsedHosts.ok) throw new Error(parsedHosts.message)
      nextIgnoredHosts = parsedHosts.hosts
    }
    let nextTimeoutMs: number | undefined
    if (patch.probeTimeoutMs !== undefined) {
      const parsedTimeout = parseSshProbeTimeoutMsInput(patch.probeTimeoutMs)
      if (!parsedTimeout.ok) throw new Error(parsedTimeout.message)
      nextTimeoutMs = parsedTimeout.timeoutMs
    }
    if (patch.enableCustomPortProbe !== undefined && typeof patch.enableCustomPortProbe !== 'boolean') {
      throw new Error('enableCustomPortProbe must be a boolean')
    }
    if (patch.enableProcessDiscovery !== undefined && typeof patch.enableProcessDiscovery !== 'boolean') {
      throw new Error('enableProcessDiscovery must be a boolean')
    }

    return await this.serialized(async () => {
      const current = await this.readUnlocked()
      const updatedAt = new Date().toISOString()
      const doc: StoredSshDiscoverySettingsDocument = {
        version: 1,
        probePorts: nextProbePorts ?? current.probePorts,
        enableCustomPortProbe: patch.enableCustomPortProbe ?? current.enableCustomPortProbe,
        enableProcessDiscovery: patch.enableProcessDiscovery ?? current.enableProcessDiscovery,
        ignoredHosts: nextIgnoredHosts ?? current.ignoredHosts,
        probeTimeoutMs: nextTimeoutMs ?? current.probeTimeoutMs,
        updatedAt,
      }
      const dir = path.dirname(this.filePath)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700).catch(() => undefined)
      const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
      try {
        await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
        await chmod(tmpPath, 0o600).catch(() => undefined)
        await rename(tmpPath, this.filePath)
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined)
        throw error
      }
      return {
        probePorts: doc.probePorts,
        enableCustomPortProbe: doc.enableCustomPortProbe ?? true,
        enableProcessDiscovery: doc.enableProcessDiscovery ?? true,
        ignoredHosts: doc.ignoredHosts ?? [],
        probeTimeoutMs: doc.probeTimeoutMs ?? SSH_DISCOVERY_DEFAULT_PROBE_TIMEOUT_MS,
        updatedAt,
      }
    })
  }
}
