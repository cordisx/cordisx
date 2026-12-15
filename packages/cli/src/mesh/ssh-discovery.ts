import { spawn } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { deriveMeshNodeId, deriveMeshNodeIdFromRawPublicKey, formatMeshPublicKey, sha256Hex } from './crypto.js'
import type { MeshNodeService } from './node-service.js'
import {
  formatMeshHlc,
  isValidMeshNodeId,
  isValidMeshPeerLinkPolicy,
  isValidMeshPublicKey,
  isValidMeshZoneId,
  MESH_DEFAULT_MAX_DELEGATED_HOPS,
  MESH_DEFAULT_ZONE_ID,
  MESH_SCHEMA_VERSION,
  type MeshArch,
  type MeshControlDirection,
  type MeshNodeDescriptor,
  type MeshOs,
  type MeshPeerLinkPolicy,
  type MeshZoneId,
} from './protocol-v1.js'
import {
  buildSshEndpointUrl,
  isSafeSshHostAlias,
  parseSshConfigHosts,
  type SshConfigHostEntry,
} from './ssh-config-parser.js'
import { isValidMeshDeviceKind, type MeshDeviceKind, type MeshTopologyGraphResponse } from './topology-types.js'

export { buildSshEndpointUrl, isSafeSshHostAlias, parseSshConfigHosts, type SshConfigHostEntry }

const DEFAULT_PROBE_CONCURRENCY = 4
const DEFAULT_CONNECT_TIMEOUT_SEC = 4
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const DEFAULT_CACHE_TTL_MS = 15_000
const MAX_OUTPUT_BYTES = 128 * 1024

/** DER prefix for a 32-byte raw Ed25519 seed wrapped as PKCS#8 PrivateKeyInfo. */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

const RUNNING_STATUS_VALUES = new Set(['ready', 'running', 'healthy', 'online', 'active'])

/**
 * Static POSIX `sh` probe script executed on remote SSH hosts.
 * Never interpolates user input; checks PATH + common user install locations
 * for `cordisx` and emits structured delimited sections.
 */
export const REMOTE_CORDISX_PROBE_SCRIPT = [
  'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.nvm/current/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'export PATH',
  'printf \'__CX_OS__=%s\\n\' "$(uname -s 2>/dev/null || true)"',
  'printf \'__CX_ARCH__=%s\\n\' "$(uname -m 2>/dev/null || true)"',
  'printf \'__CX_HOST__=%s\\n\' "$(hostname 2>/dev/null || true)"',
  'BIN="$(command -v cordisx 2>/dev/null || true)"',
  'printf \'__CX_BIN__=%s\\n\' "$BIN"',
  'if [ -n "$BIN" ]; then',
  "  printf '__CX_SVC_START__\\n'",
  '  "$BIN" status --mode service --json 2>/dev/null || true',
  "  printf '\\n__CX_SVC_END__\\n'",
  "  printf '__CX_APP_START__\\n'",
  '  "$BIN" status --json 2>/dev/null || true',
  "  printf '\\n__CX_APP_END__\\n'",
  "  printf '__CX_MESH_START__\\n'",
  '  "$BIN" mesh status --json 2>/dev/null || true',
  "  printf '\\n__CX_MESH_END__\\n'",
  'fi',
].join('\n')

export type SshProbeState = 'ready' | 'service-stopped' | 'not-installed' | 'ssh-unreachable'

export type SshProbeReasonCode =
  | 'ok'
  | 'cordisx-stopped'
  | 'cordisx-not-found'
  | 'ssh-timeout'
  | 'ssh-auth-failed'
  | 'ssh-unreachable'
  | 'invalid-host-alias'

export interface SshCordisxProbeResult {
  readonly hostAlias: string
  readonly reachable: boolean
  readonly verified: boolean
  readonly probeState: SshProbeState
  readonly reasonCode: SshProbeReasonCode
  readonly reason: string
  readonly status?: string
  readonly version?: string
  readonly nodeId?: string
  readonly nodeName?: string
  readonly publicKey?: string
  readonly webPort?: number
  readonly apiPort?: number
  readonly platform?: MeshOs
  readonly arch?: MeshArch
  readonly probeDurationMs: number
}

export interface SshDiscoveryCandidate {
  readonly hostAlias: string
  readonly hostName: string
  readonly user?: string
  readonly port: number
  readonly proxyJump?: string
  readonly carrier: 'ssh'
  readonly probe: SshCordisxProbeResult
  readonly enableable: boolean
  readonly alreadyConnected: boolean
  readonly connectedNodeId?: string
  readonly connectedZoneId?: MeshZoneId
}

export interface SshDiscoveryResponse {
  readonly schemaVersion: typeof MESH_SCHEMA_VERSION
  readonly ok: true
  readonly sshConfigPath: string
  readonly configExists: boolean
  readonly discoveredAt: string
  readonly cached: boolean
  readonly candidates: readonly SshDiscoveryCandidate[]
}

export interface SshProbeExecOutput {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

export type SshProbeRunner = (input: {
  readonly hostAlias: string
  readonly entry: SshConfigHostEntry
  readonly args: readonly string[]
  readonly script: string
  readonly timeoutMs: number
}) => Promise<SshProbeExecOutput>

export interface SshDiscoveryOptions {
  readonly service?: MeshNodeService
  readonly homeDir?: string
  readonly sshConfigPath?: string
  readonly maxConcurrency?: number
  readonly connectTimeoutSec?: number
  readonly timeoutMs?: number
  readonly forceRefresh?: boolean
  readonly cacheTtlMs?: number
  readonly now?: () => number
  readonly runSshProbe?: SshProbeRunner
}

export interface EnableSshHostInput {
  readonly service: MeshNodeService
  readonly hostAlias: string
  readonly zoneId?: MeshZoneId
  readonly deviceKind?: MeshDeviceKind
  readonly controlDirection?: MeshControlDirection
  readonly relayMembership?: boolean
  readonly exportScopes?: readonly string[]
  readonly homeDir?: string
  readonly sshConfigPath?: string
  readonly connectTimeoutSec?: number
  readonly timeoutMs?: number
  readonly now?: () => number
  readonly runSshProbe?: SshProbeRunner
}

export interface EnableSshHostResult {
  readonly schemaVersion: typeof MESH_SCHEMA_VERSION
  readonly ok: true
  readonly carrier: 'ssh'
  readonly sshHostAlias: string
  readonly hostname: string
  readonly port: number
  readonly user?: string
  readonly zoneId: MeshZoneId
  readonly node: MeshNodeDescriptor
  readonly alreadyConnected: boolean
  readonly topology: MeshTopologyGraphResponse
}

export class SshDiscoveryError extends Error {
  readonly code: string
  readonly statusCode: number

  constructor(message: string, code: string, statusCode = 400) {
    super(message)
    this.name = 'SshDiscoveryError'
    this.code = code
    this.statusCode = statusCode
  }
}

interface CacheEntry {
  readonly expiresAtMs: number
  readonly mtimeMs: number
  readonly configExists: boolean
  readonly probes: ReadonlyMap<string, SshCordisxProbeResult>
}

const discoveryCache = new Map<string, CacheEntry>()

export function clearSshDiscoveryCache(): void {
  discoveryCache.clear()
}

function normalizePlatform(raw: unknown): MeshOs | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower.includes('darwin') || lower.includes('macos')) return 'darwin'
  if (lower.includes('linux')) return 'linux'
  if (lower.includes('win') || lower.includes('mingw') || lower.includes('msys')) return 'win32'
  return undefined
}

function normalizeArch(raw: unknown): MeshArch | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'arm64' || lower === 'aarch64') return 'arm64'
  if (lower === 'x64' || lower === 'x86_64' || lower === 'amd64') return 'x64'
  return undefined
}

function extractPortFromUrl(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= 65_535) return raw
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = new URL(raw.trim())
    if (parsed.port) {
      const port = Number.parseInt(parsed.port, 10)
      if (Number.isSafeInteger(port) && port >= 1 && port <= 65_535) return port
    }
    return parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : undefined
  } catch {
    return undefined
  }
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : null
      } catch {
        return null
      }
    }
    return null
  }
}

function extractDelimitedSection(stdout: string, startMarker: string, endMarker: string): string {
  const startIdx = stdout.indexOf(startMarker)
  if (startIdx < 0) return ''
  const contentStart = startIdx + startMarker.length
  const endIdx = stdout.indexOf(endMarker, contentStart)
  if (endIdx < 0) return ''
  return stdout.slice(contentStart, endIdx).trim()
}

function extractLineMarker(stdout: string, prefix: string): string {
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim()
  }
  return ''
}

function classifySshFailure(stderr: string, timedOut: boolean): {
  readonly reasonCode: SshProbeReasonCode
  readonly reason: string
} {
  if (timedOut) return { reasonCode: 'ssh-timeout', reason: 'SSH connection timed out' }
  const lower = stderr.toLowerCase()
  if (
    lower.includes('permission denied')
    || lower.includes('authentication failed')
    || lower.includes('host key verification failed')
    || lower.includes('no such identity')
    || lower.includes('publickey')
  ) {
    return { reasonCode: 'ssh-auth-failed', reason: 'SSH non-interactive authentication not ready' }
  }
  if (lower.includes('timed out') || lower.includes('operation timed out')) {
    return { reasonCode: 'ssh-timeout', reason: 'SSH connection timed out' }
  }
  return { reasonCode: 'ssh-unreachable', reason: 'SSH host unreachable' }
}

export function buildSshProbeArgs(
  hostAlias: string,
  connectTimeoutSec = DEFAULT_CONNECT_TIMEOUT_SEC,
): readonly string[] {
  if (!isSafeSshHostAlias(hostAlias)) {
    throw new SshDiscoveryError(`Unsafe SSH host alias "${hostAlias}"`, 'INVALID_HOST_ALIAS', 400)
  }
  const timeoutSec = Math.max(1, Math.min(30, Math.trunc(connectTimeoutSec)))
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${timeoutSec}`,
    '-o',
    'NumberOfPasswordPrompts=0',
    '--',
    hostAlias,
    REMOTE_CORDISX_PROBE_SCRIPT,
  ]
}

async function defaultSpawnSshProbe(input: {
  readonly args: readonly string[]
  readonly timeoutMs: number
}): Promise<SshProbeExecOutput> {
  return await new Promise<SshProbeExecOutput>(resolve => {
    const child = spawn('ssh', [...input.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode, stdout, stderr, timedOut })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill races.
      }
      finish(null)
    }, input.timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8', 0, Math.min(chunk.length, MAX_OUTPUT_BYTES - stdout.length))
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8', 0, Math.min(chunk.length, MAX_OUTPUT_BYTES - stderr.length))
      }
    })
    child.on('error', err => {
      stderr += err.message
      finish(1)
    })
    child.on('close', code => finish(code))
  })
}

export function parseRemoteCordisxProbeOutput(
  hostAlias: string,
  execOutput: SshProbeExecOutput,
  probeDurationMs: number,
): SshCordisxProbeResult {
  if (execOutput.timedOut || execOutput.exitCode !== 0) {
    const failure = classifySshFailure(execOutput.stderr, Boolean(execOutput.timedOut))
    return {
      hostAlias,
      reachable: false,
      verified: false,
      probeState: 'ssh-unreachable',
      reasonCode: failure.reasonCode,
      reason: failure.reason,
      probeDurationMs,
    }
  }

  const stdout = execOutput.stdout.trim()
  const hasMarkers = stdout.includes('__CX_BIN__=') || stdout.includes('__CX_SVC_START__')

  if (!hasMarkers) {
    const direct = tryParseJsonObject(stdout)
    if (!direct) {
      return {
        hostAlias,
        reachable: true,
        verified: false,
        probeState: 'not-installed',
        reasonCode: 'cordisx-not-found',
        reason: 'CordisX CLI not detected on remote host',
        probeDurationMs,
      }
    }
    const rawStatus = typeof direct.status === 'string' ? direct.status.trim().toLowerCase() : ''
    const installed = direct.installed !== false && rawStatus !== 'not-installed'
    const platform = normalizePlatform(direct.platform)
    const arch = normalizeArch(direct.arch)
    if (!installed) {
      return {
        hostAlias,
        reachable: true,
        verified: false,
        probeState: 'not-installed',
        reasonCode: 'cordisx-not-found',
        reason: 'CordisX CLI not detected on remote host',
        ...(platform ? { platform } : {}),
        ...(arch ? { arch } : {}),
        probeDurationMs,
      }
    }
    const verified = RUNNING_STATUS_VALUES.has(rawStatus)
    const webPort = extractPortFromUrl(direct.webPort ?? direct.webOrigin)
    const apiPort = extractPortFromUrl(direct.apiPort ?? direct.modelApiUrl)
    const version = typeof direct.version === 'string' && direct.version.trim() ? direct.version.trim() : undefined
    const nodeId = typeof direct.nodeId === 'string' && isValidMeshNodeId(direct.nodeId.trim())
      ? direct.nodeId.trim()
      : undefined
    const nodeName = typeof direct.nodeName === 'string' && direct.nodeName.trim()
      ? direct.nodeName.trim()
      : typeof direct.displayName === 'string' && direct.displayName.trim()
      ? direct.displayName.trim()
      : undefined
    const publicKey = typeof direct.publicKey === 'string' && isValidMeshPublicKey(direct.publicKey.trim())
      ? direct.publicKey.trim()
      : undefined

    return {
      hostAlias,
      reachable: true,
      verified,
      probeState: verified ? 'ready' : 'service-stopped',
      reasonCode: verified ? 'ok' : 'cordisx-stopped',
      reason: verified ? 'CordisX service is running' : 'CordisX is installed but service is not running',
      ...(rawStatus ? { status: rawStatus } : {}),
      ...(version ? { version } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(nodeName ? { nodeName } : {}),
      ...(publicKey ? { publicKey } : {}),
      ...(webPort !== undefined ? { webPort } : {}),
      ...(apiPort !== undefined ? { apiPort } : {}),
      ...(platform ? { platform } : {}),
      ...(arch ? { arch } : {}),
      probeDurationMs,
    }
  }

  const detectedPlatform = normalizePlatform(extractLineMarker(stdout, '__CX_OS__='))
  const detectedArch = normalizeArch(extractLineMarker(stdout, '__CX_ARCH__='))
  const remoteHostName = extractLineMarker(stdout, '__CX_HOST__=')
  const binPath = extractLineMarker(stdout, '__CX_BIN__=')

  if (!binPath) {
    return {
      hostAlias,
      reachable: true,
      verified: false,
      probeState: 'not-installed',
      reasonCode: 'cordisx-not-found',
      reason: 'CordisX CLI not detected on remote host',
      ...(detectedPlatform ? { platform: detectedPlatform } : {}),
      ...(detectedArch ? { arch: detectedArch } : {}),
      probeDurationMs,
    }
  }

  const svcJson = tryParseJsonObject(extractDelimitedSection(stdout, '__CX_SVC_START__', '__CX_SVC_END__'))
  const appJson = tryParseJsonObject(extractDelimitedSection(stdout, '__CX_APP_START__', '__CX_APP_END__'))
  const meshJson = tryParseJsonObject(extractDelimitedSection(stdout, '__CX_MESH_START__', '__CX_MESH_END__'))

  const svcStatus = typeof svcJson?.status === 'string' ? svcJson.status.trim().toLowerCase() : ''
  const appStatus = typeof appJson?.status === 'string' ? appJson.status.trim().toLowerCase() : ''
  const primaryJson = RUNNING_STATUS_VALUES.has(svcStatus)
    ? svcJson
    : RUNNING_STATUS_VALUES.has(appStatus)
    ? appJson
    : (svcJson ?? appJson)
  const effectiveStatus = RUNNING_STATUS_VALUES.has(svcStatus)
    ? svcStatus
    : RUNNING_STATUS_VALUES.has(appStatus)
    ? appStatus
    : (svcStatus || appStatus || 'stopped')

  const meshSelf = meshJson && typeof meshJson.self === 'object' && meshJson.self !== null
    ? meshJson.self as Record<string, unknown>
    : null
  const meshCaps = meshSelf && typeof meshSelf.capabilities === 'object' && meshSelf.capabilities !== null
    ? meshSelf.capabilities as Record<string, unknown>
    : null

  const version = typeof primaryJson?.version === 'string' && primaryJson.version.trim()
    ? primaryJson.version.trim()
    : typeof meshSelf?.cordisxVersion === 'string' && meshSelf.cordisxVersion.trim()
    ? meshSelf.cordisxVersion.trim()
    : undefined
  const nodeId = typeof meshSelf?.nodeId === 'string' && isValidMeshNodeId(meshSelf.nodeId.trim())
    ? meshSelf.nodeId.trim()
    : undefined
  const publicKey = typeof meshSelf?.publicKey === 'string' && isValidMeshPublicKey(meshSelf.publicKey.trim())
    ? meshSelf.publicKey.trim()
    : undefined
  const nodeName = typeof meshSelf?.displayName === 'string' && meshSelf.displayName.trim()
    ? meshSelf.displayName.trim()
    : remoteHostName || undefined
  const webPort = extractPortFromUrl(primaryJson?.webPort ?? primaryJson?.webOrigin)
  const apiPort = extractPortFromUrl(primaryJson?.apiPort ?? primaryJson?.modelApiUrl)
  const platform = normalizePlatform(meshCaps?.os) ?? detectedPlatform
  const arch = normalizeArch(meshCaps?.arch) ?? detectedArch
  const verified = RUNNING_STATUS_VALUES.has(effectiveStatus)

  return {
    hostAlias,
    reachable: true,
    verified,
    probeState: verified ? 'ready' : 'service-stopped',
    reasonCode: verified ? 'ok' : 'cordisx-stopped',
    reason: verified ? 'CordisX service is running' : 'CordisX is installed but service is not running',
    status: effectiveStatus,
    ...(version ? { version } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(publicKey ? { publicKey } : {}),
    ...(webPort !== undefined ? { webPort } : {}),
    ...(apiPort !== undefined ? { apiPort } : {}),
    ...(platform ? { platform } : {}),
    ...(arch ? { arch } : {}),
    probeDurationMs,
  }
}

export async function probeSshHostCordisx(
  entry: SshConfigHostEntry,
  options: {
    readonly connectTimeoutSec?: number
    readonly timeoutMs?: number
    readonly now?: () => number
    readonly runSshProbe?: SshProbeRunner
  } = {},
): Promise<SshCordisxProbeResult> {
  const now = options.now ?? Date.now
  const startedAt = now()
  if (!isSafeSshHostAlias(entry.hostAlias)) {
    return {
      hostAlias: entry.hostAlias,
      reachable: false,
      verified: false,
      probeState: 'ssh-unreachable',
      reasonCode: 'invalid-host-alias',
      reason: 'Invalid SSH host alias',
      probeDurationMs: 0,
    }
  }
  const args = buildSshProbeArgs(entry.hostAlias, options.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC)
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const runner = options.runSshProbe
    ?? (input => defaultSpawnSshProbe({ args: input.args, timeoutMs: input.timeoutMs }))

  try {
    const execOutput = await runner({
      hostAlias: entry.hostAlias,
      entry,
      args,
      script: REMOTE_CORDISX_PROBE_SCRIPT,
      timeoutMs,
    })
    return parseRemoteCordisxProbeOutput(entry.hostAlias, execOutput, Math.max(0, now() - startedAt))
  } catch (error) {
    return {
      hostAlias: entry.hostAlias,
      reachable: false,
      verified: false,
      probeState: 'ssh-unreachable',
      reasonCode: 'ssh-unreachable',
      reason: error instanceof Error ? error.message : 'SSH probe failed',
      probeDurationMs: Math.max(0, now() - startedAt),
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(16, Math.trunc(maxConcurrency)))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runNext = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current]!, current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runNext()))
  return results
}

function deriveDeterministicSshIdentity(entry: SshConfigHostEntry): {
  readonly nodeId: string
  readonly publicKey: string
} {
  const seed = Buffer.from(
    sha256Hex(`cordisx-ssh-peer-v1:${entry.hostAlias}:${entry.hostName}:${entry.port}:${entry.user ?? ''}`),
    'hex',
  )
  const privKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  })
  const jwk = createPublicKey(privKey).export({ format: 'jwk' }) as { readonly x?: string }
  if (!jwk.x) throw new Error('Failed to derive Ed25519 public key for SSH peer')
  const rawPub = Buffer.from(jwk.x, 'base64url')
  return {
    nodeId: deriveMeshNodeIdFromRawPublicKey(rawPub),
    publicKey: formatMeshPublicKey(rawPub),
  }
}

function findConnectedPeerForEntry(
  peers: readonly MeshNodeDescriptor[],
  entry: SshConfigHostEntry,
  probe: SshCordisxProbeResult,
): MeshNodeDescriptor | undefined {
  const endpointUrl = buildSshEndpointUrl(entry)
  const deterministicId = deriveDeterministicSshIdentity(entry).nodeId
  return peers.find(peer =>
    peer.tags?.sshHostAlias === entry.hostAlias
    || (probe.nodeId !== undefined && (peer.nodeId === probe.nodeId || peer.tags?.remoteNodeId === probe.nodeId))
    || peer.nodeId === deterministicId
    || peer.endpoints.some(ep => ep.transport === 'ssh-tunnel' && ep.url === endpointUrl)
  )
}

function candidateSortRank(candidate: SshDiscoveryCandidate): number {
  if (candidate.probe.verified && !candidate.alreadyConnected) return 0
  if (candidate.alreadyConnected) return 1
  if (candidate.probe.probeState === 'service-stopped') return 2
  if (candidate.probe.probeState === 'not-installed') return 3
  return 4
}

export async function discoverSshMeshCandidates(
  options: SshDiscoveryOptions = {},
): Promise<SshDiscoveryResponse> {
  const now = options.now ?? Date.now
  const currentMs = now()
  const parsed = await parseSshConfigHosts({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.sshConfigPath ? { sshConfigPath: options.sshConfigPath } : {}),
  })

  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  const cacheKey = `${parsed.sshConfigPath}:${options.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC}`
  const mtimeMs = parsed.configExists
    ? await stat(parsed.sshConfigPath).then(s => s.mtimeMs).catch(() => 0)
    : 0

  let probesByAlias: ReadonlyMap<string, SshCordisxProbeResult>
  let cached = false
  const cachedEntry = !options.forceRefresh && !options.runSshProbe ? discoveryCache.get(cacheKey) : undefined

  if (
    cachedEntry
    && cachedEntry.expiresAtMs > currentMs
    && cachedEntry.mtimeMs === mtimeMs
    && cachedEntry.configExists === parsed.configExists
  ) {
    probesByAlias = cachedEntry.probes
    cached = true
  } else {
    const probes = await mapWithConcurrency(
      parsed.entries,
      options.maxConcurrency ?? DEFAULT_PROBE_CONCURRENCY,
      entry =>
        probeSshHostCordisx(entry, {
          ...(options.connectTimeoutSec !== undefined ? { connectTimeoutSec: options.connectTimeoutSec } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          now,
          ...(options.runSshProbe ? { runSshProbe: options.runSshProbe } : {}),
        }),
    )
    const map = new Map<string, SshCordisxProbeResult>()
    for (const probe of probes) map.set(probe.hostAlias, probe)
    probesByAlias = map
    if (!options.runSshProbe && cacheTtlMs > 0) {
      discoveryCache.set(cacheKey, {
        expiresAtMs: currentMs + cacheTtlMs,
        mtimeMs,
        configExists: parsed.configExists,
        probes: map,
      })
    }
  }

  let existingPeers: readonly MeshNodeDescriptor[] = []
  if (options.service) {
    try {
      existingPeers = (await options.service.getStatus()).peers
    } catch {
      existingPeers = []
    }
  }

  const candidates: SshDiscoveryCandidate[] = parsed.entries
    .map(entry => {
      const probe = probesByAlias.get(entry.hostAlias) ?? {
        hostAlias: entry.hostAlias,
        reachable: false,
        verified: false,
        probeState: 'ssh-unreachable' as const,
        reasonCode: 'ssh-unreachable' as const,
        reason: 'SSH probe unavailable',
        probeDurationMs: 0,
      }
      const connectedPeer = findConnectedPeerForEntry(existingPeers, entry, probe)
      const alreadyConnected = Boolean(connectedPeer)
      return {
        hostAlias: entry.hostAlias,
        hostName: entry.hostName,
        ...(entry.user ? { user: entry.user } : {}),
        port: entry.port,
        ...(entry.proxyJump ? { proxyJump: entry.proxyJump } : {}),
        carrier: 'ssh' as const,
        probe,
        enableable: probe.verified && !alreadyConnected,
        alreadyConnected,
        ...(connectedPeer ? { connectedNodeId: connectedPeer.nodeId } : {}),
        ...(connectedPeer?.zoneId ? { connectedZoneId: connectedPeer.zoneId } : {}),
      }
    })
    .sort((a, b) => candidateSortRank(a) - candidateSortRank(b) || a.hostAlias.localeCompare(b.hostAlias))

  return {
    schemaVersion: MESH_SCHEMA_VERSION,
    ok: true,
    sshConfigPath: parsed.sshConfigPath,
    configExists: parsed.configExists,
    discoveredAt: new Date(currentMs).toISOString(),
    cached,
    candidates,
  }
}

/**
 * Fail-closed activation of a discovered SSH CordisX host into the local Mesh cluster.
 * Re-probes the host live and refuses to register any host without a verified running CordisX service.
 */
export async function enableSshDiscoveredMeshHost(
  input: EnableSshHostInput,
): Promise<EnableSshHostResult> {
  if (!isSafeSshHostAlias(input.hostAlias)) {
    throw new SshDiscoveryError(`Invalid SSH host alias "${String(input.hostAlias)}"`, 'INVALID_HOST_ALIAS', 400)
  }

  const targetZoneId: MeshZoneId = input.zoneId ?? MESH_DEFAULT_ZONE_ID
  if (!isValidMeshZoneId(targetZoneId)) {
    throw new SshDiscoveryError(`Invalid zoneId "${String(targetZoneId)}"`, 'INVALID_ZONE', 400)
  }

  const parsed = await parseSshConfigHosts({
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    ...(input.sshConfigPath ? { sshConfigPath: input.sshConfigPath } : {}),
  })
  const entry = parsed.entries.find(item => item.hostAlias === input.hostAlias)
  if (!entry) {
    throw new SshDiscoveryError(
      `SSH host "${input.hostAlias}" was not found in ~/.ssh/config`,
      'SSH_HOST_NOT_FOUND',
      404,
    )
  }

  // Always re-verify live (fail-closed) before enabling into Mesh.
  const probe = await probeSshHostCordisx(entry, {
    ...(input.connectTimeoutSec !== undefined ? { connectTimeoutSec: input.connectTimeoutSec } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.runSshProbe ? { runSshProbe: input.runSshProbe } : {}),
  })
  if (!probe.verified) {
    throw new SshDiscoveryError(
      `Cannot enable "${entry.hostAlias}": ${probe.reason}`,
      'CORDISX_SERVICE_NOT_VERIFIED',
      422,
    )
  }

  const service = input.service
  if (!service.getZoneRuntime(targetZoneId)) await service.init({ zoneId: targetZoneId })
  const status = await service.getStatus(targetZoneId)
  const self = status.self
  const existingPeer = findConnectedPeerForEntry(status.peers, entry, probe)

  const zoneRuntime = service.getZoneRuntime(targetZoneId)
  const zoneAuth = zoneRuntime?.auth ?? service.getAuth()
  const zoneRegistry = zoneRuntime?.registry ?? service.getPeerRegistry(targetZoneId)
  if (!zoneAuth) throw new SshDiscoveryError('Mesh service is not initialized', 'MESH_UNINITIALIZED', 500)

  let nodeId: string
  let publicKey: string
  if (probe.publicKey && probe.nodeId && deriveMeshNodeId(probe.publicKey) === probe.nodeId) {
    nodeId = probe.nodeId
    publicKey = probe.publicKey
  } else if (existingPeer) {
    nodeId = existingPeer.nodeId
    publicKey = existingPeer.publicKey
  } else {
    const derived = deriveDeterministicSshIdentity(entry)
    nodeId = derived.nodeId
    publicKey = derived.publicKey
  }

  if (nodeId === self.nodeId) {
    throw new SshDiscoveryError(
      `SSH host "${entry.hostAlias}" points to the local CordisX node itself`,
      'SELF_NODE_TARGET',
      400,
    )
  }

  const nowMs = (input.now ?? Date.now)()
  const remoteOs: MeshOs = probe.platform ?? 'linux'
  const remoteArch: MeshArch = probe.arch ?? 'x64'
  const resolvedDeviceKind: MeshDeviceKind = input.deviceKind && isValidMeshDeviceKind(input.deviceKind)
    ? input.deviceKind
    : (remoteOs === 'darwin' ? 'desktop' : 'server')
  const endpointUrl = buildSshEndpointUrl(entry)

  const descriptor: MeshNodeDescriptor = {
    schemaVersion: MESH_SCHEMA_VERSION,
    meshId: status.meshId,
    nodeId,
    displayName: probe.nodeName?.trim() || entry.hostAlias,
    publicKey,
    cordisxVersion: probe.version ?? '1.2.0',
    groups: ['ssh-discovered'],
    tags: {
      carrier: 'ssh',
      transportKind: 'ssh',
      sshHostAlias: entry.hostAlias,
      sshHostName: entry.hostName,
      sshPort: String(entry.port),
      ...(entry.user ? { sshUser: entry.user } : {}),
      ...(entry.proxyJump ? { sshProxyJump: entry.proxyJump } : {}),
      ...(probe.nodeId ? { remoteNodeId: probe.nodeId } : {}),
      ...(probe.webPort !== undefined ? { webPort: String(probe.webPort) } : {}),
      ...(probe.apiPort !== undefined ? { apiPort: String(probe.apiPort) } : {}),
    },
    capabilities: {
      os: remoteOs,
      arch: remoteArch,
      hasDesktopUi: remoteOs === 'darwin',
      installedRuntimes: [],
      supportedTransports: ['ssh-tunnel'],
    },
    endpoints: [{ transport: 'ssh-tunnel', url: endpointUrl, priority: 10 }],
    activeSessionCount: 0,
    health: 'healthy',
    observedStateHash: sha256Hex(`${nodeId}:${endpointUrl}:${probe.version ?? ''}:${probe.status ?? 'ready'}`),
    lastSeenHlc: formatMeshHlc({ wallMs: nowMs, logical: 0, nodeId }),
    ...(targetZoneId !== MESH_DEFAULT_ZONE_ID ? { zoneId: targetZoneId } : {}),
    deviceKind: resolvedDeviceKind,
  }

  const linkPolicy: MeshPeerLinkPolicy = {
    zoneId: targetZoneId,
    controlDirection: input.controlDirection ?? 'mutual',
    exportScopes: input.exportScopes && input.exportScopes.length > 0
      ? [...new Set([targetZoneId, ...input.exportScopes])]
      : [targetZoneId],
    relayMembership: input.relayMembership ?? true,
    maxDelegatedHops: MESH_DEFAULT_MAX_DELEGATED_HOPS,
  }
  if (!isValidMeshPeerLinkPolicy(linkPolicy)) {
    throw new SshDiscoveryError('Constructed invalid MeshPeerLinkPolicy', 'INVALID_LINK_POLICY', 400)
  }

  const membershipPatch = zoneAuth.signMembershipPatch({
    action: existingPeer ? 'update' : 'admit',
    node: descriptor,
    signerPrincipalId: 'owner',
    ...(targetZoneId !== MESH_DEFAULT_ZONE_ID ? { zoneId: targetZoneId } : {}),
    linkPolicy,
  })
  const upserted = await zoneRegistry.upsertPeer(descriptor, {
    nowMs,
    membershipPatch,
    linkPolicy,
    selfNodeId: self.nodeId,
    resetHeartbeat: true,
  })
  if (!upserted.accepted) {
    throw new SshDiscoveryError(
      `Peer "${entry.hostAlias}" could not be registered (revoked or conflicting identity)`,
      'PEER_REGISTRATION_REJECTED',
      409,
    )
  }

  await service.topology.setTransportKindOverride(nodeId, 'ssh')
  await service.topology.setDeviceKindOverride(nodeId, resolvedDeviceKind)
  await service.syncFleetProviders()
  clearSshDiscoveryCache()

  const topology = await service.topology.buildTopologyGraph(service)
  return {
    schemaVersion: MESH_SCHEMA_VERSION,
    ok: true,
    carrier: 'ssh',
    sshHostAlias: entry.hostAlias,
    hostname: entry.hostName,
    port: entry.port,
    ...(entry.user ? { user: entry.user } : {}),
    zoneId: targetZoneId,
    node: upserted.entry?.descriptor ?? descriptor,
    alreadyConnected: Boolean(existingPeer),
    topology,
  }
}

export function formatSshDiscoveryCliOutput(result: SshDiscoveryResponse): string {
  if (!result.configExists) return `[cordisx] SSH config not found at ${result.sshConfigPath}.`
  if (result.candidates.length === 0) return `[cordisx] No concrete SSH host aliases found in ${result.sshConfigPath}.`
  const lines = [`[cordisx] Discovered ${result.candidates.length} SSH host(s) from ${result.sshConfigPath}:`]
  for (const item of result.candidates) {
    const endpoint = `${item.user ? `${item.user}@` : ''}${item.hostName}:${item.port}`
    const badge = item.alreadyConnected
      ? 'CONNECTED'
      : item.probe.verified
      ? 'READY'
      : item.probe.probeState === 'service-stopped'
      ? 'STOPPED'
      : item.probe.probeState === 'not-installed'
      ? 'NO-CORDISX'
      : 'UNREACHABLE'
    const detail = item.probe.verified
      ? [
        item.probe.version ? `v${item.probe.version}` : undefined,
        item.probe.nodeName ? `node=${item.probe.nodeName}` : undefined,
        item.probe.platform && item.probe.arch ? `${item.probe.platform}/${item.probe.arch}` : undefined,
      ].filter(Boolean).join(' ')
      : item.probe.reason
    lines.push(`  [${badge.padEnd(11)}] ${item.hostAlias} (${endpoint})${detail ? ` — ${detail}` : ''}`)
  }
  return lines.join('\n')
}
