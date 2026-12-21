import { stat } from 'node:fs/promises'
import { sha256Hex } from './crypto.js'
import type { FetchLike } from './http-client.js'
import type { MeshNodeService } from './node-service.js'
import { MESH_SCHEMA_VERSION, type MeshNodeDescriptor, type MeshZoneId } from './protocol-v1.js'
import {
  buildSshEndpointUrl,
  isSafeSshHostAlias,
  parseSshConfigHosts,
  type SshConfigHostEntry,
} from './ssh-config-parser.js'
import {
  buildRemoteSshInviteCommand,
  enableSshDiscoveredMeshHostInternal,
  type EnableSshHostInput,
  type EnableSshHostResult,
  findConnectedPeerForCandidate,
  mintRemoteSshMeshInvite,
  REMOTE_MINT_INVITE_SCRIPT,
  type RemoteSshInviteInput,
  type RemoteSshInviteResult,
  type RemoteSshInviteRunner,
  SshDiscoveryError,
} from './ssh-discovery-enable.js'
import {
  type HttpMeshPortProbeResult,
  type HttpMeshPortProbeRunner,
  mapWithConcurrency,
  probeHostWithCustomPorts,
  probeHttpMeshPort,
  probeSshHostCordisxInstances,
} from './ssh-discovery-http.js'
import {
  buildHttpEndpointUrl,
  buildSshProbeArgs,
  deduplicateSshHostProbes,
  getRemoteCordisxProbeScript,
  normalizeCordisxHome,
  parseRemoteCordisxProbeInstances,
  REMOTE_CORDISX_BASE_PROBE_SCRIPT,
  REMOTE_CORDISX_PROBE_SCRIPT,
  REMOTE_CORDISX_PROCESS_PROBE_SCRIPT,
  type SshCordisxProbeResult,
  type SshDiscoverySource,
  type SshProbeExecOutput,
  type SshProbeReasonCode,
  type SshProbeRunner,
  type SshProbeState,
} from './ssh-discovery-probe.js'
import {
  DEFAULT_SSH_DISCOVERY_SETTINGS,
  matchesIgnoredSshHost,
  MeshSshDiscoverySettingsStore,
  type ParseIgnoredHostsResult,
  type ParseProbePortsResult,
  type ParseProbeTimeoutResult,
  parseSshIgnoredHostsInput,
  parseSshProbePortsInput,
  parseSshProbeTimeoutMsInput,
  sanitizeSshIgnoredHosts,
  sanitizeSshProbePorts,
  sanitizeSshProbeTimeoutMs,
  SSH_DISCOVERY_DEFAULT_PROBE_TIMEOUT_MS,
  SSH_DISCOVERY_MAX_IGNORED_HOSTS,
  SSH_DISCOVERY_MAX_PROBE_PORTS,
  SSH_DISCOVERY_MAX_PROBE_TIMEOUT_MS,
  SSH_DISCOVERY_MIN_PROBE_TIMEOUT_MS,
  type SshDiscoverySettings,
  type SshDiscoverySettingsPatch,
} from './ssh-discovery-settings.js'

export {
  buildHttpEndpointUrl,
  buildRemoteSshInviteCommand,
  buildSshEndpointUrl,
  buildSshProbeArgs,
  deduplicateSshHostProbes,
  DEFAULT_SSH_DISCOVERY_SETTINGS,
  type EnableSshHostInput,
  type EnableSshHostResult,
  getRemoteCordisxProbeScript,
  type HttpMeshPortProbeResult,
  type HttpMeshPortProbeRunner,
  isSafeSshHostAlias,
  matchesIgnoredSshHost,
  MeshSshDiscoverySettingsStore,
  mintRemoteSshMeshInvite,
  normalizeCordisxHome,
  type ParseIgnoredHostsResult,
  type ParseProbePortsResult,
  type ParseProbeTimeoutResult,
  parseRemoteCordisxProbeInstances,
  parseSshConfigHosts,
  parseSshIgnoredHostsInput,
  parseSshProbePortsInput,
  parseSshProbeTimeoutMsInput,
  probeHttpMeshPort,
  probeSshHostCordisxInstances,
  REMOTE_CORDISX_BASE_PROBE_SCRIPT,
  REMOTE_CORDISX_PROBE_SCRIPT,
  REMOTE_CORDISX_PROCESS_PROBE_SCRIPT,
  REMOTE_MINT_INVITE_SCRIPT,
  type RemoteSshInviteInput,
  type RemoteSshInviteResult,
  type RemoteSshInviteRunner,
  sanitizeSshIgnoredHosts,
  sanitizeSshProbePorts,
  sanitizeSshProbeTimeoutMs,
  SSH_DISCOVERY_DEFAULT_PROBE_TIMEOUT_MS,
  SSH_DISCOVERY_MAX_IGNORED_HOSTS,
  SSH_DISCOVERY_MAX_PROBE_PORTS,
  SSH_DISCOVERY_MAX_PROBE_TIMEOUT_MS,
  SSH_DISCOVERY_MIN_PROBE_TIMEOUT_MS,
  type SshConfigHostEntry,
  type SshCordisxProbeResult,
  SshDiscoveryError,
  type SshDiscoverySettings,
  type SshDiscoverySettingsPatch,
  type SshDiscoverySource,
  type SshProbeExecOutput,
  type SshProbeReasonCode,
  type SshProbeRunner,
  type SshProbeState,
}

const DEFAULT_PROBE_CONCURRENCY = 4
const DEFAULT_CONNECT_TIMEOUT_SEC = 4
const DEFAULT_CACHE_TTL_MS = 15_000

export type SshDiscoveryPairingMode = 'ssh-auto' | 'invite-required' | 'unavailable'

export interface SshDiscoveryCandidate {
  readonly candidateId: string
  readonly hostAlias: string
  readonly hostName: string
  readonly user?: string
  readonly port: number
  readonly servicePort?: number
  readonly endpointUrl?: string
  readonly instanceLabel?: string
  readonly proxyJump?: string
  readonly carrier: 'ssh'
  readonly discoverySource?: SshDiscoverySource
  readonly pairingMode: SshDiscoveryPairingMode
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
  readonly probePorts: readonly number[]
  readonly candidates: readonly SshDiscoveryCandidate[]
}

export interface SshDiscoveryOptions {
  readonly service?: MeshNodeService
  readonly homeDir?: string
  readonly cordisxHomeDir?: string
  readonly sshConfigPath?: string
  readonly probePorts?: readonly number[]
  readonly enableCustomPortProbe?: boolean
  readonly enableProcessDiscovery?: boolean
  readonly ignoredHosts?: readonly string[]
  readonly maxConcurrency?: number
  readonly connectTimeoutSec?: number
  readonly timeoutMs?: number
  readonly httpProbeTimeoutMs?: number
  readonly forceRefresh?: boolean
  readonly cacheTtlMs?: number
  readonly now?: () => number
  readonly fetch?: FetchLike
  readonly runSshProbe?: SshProbeRunner
  readonly probeHttpPort?: HttpMeshPortProbeRunner
}

interface CacheEntry {
  readonly expiresAtMs: number
  readonly mtimeMs: number
  readonly configExists: boolean
  readonly probes: ReadonlyMap<string, readonly SshCordisxProbeResult[]>
}

const discoveryCache = new Map<string, CacheEntry>()

export function clearSshDiscoveryCache(): void {
  discoveryCache.clear()
}

export function parseRemoteCordisxProbeOutput(
  hostAlias: string,
  execOutput: SshProbeExecOutput,
  probeDurationMs: number,
  hostName?: string,
): SshCordisxProbeResult {
  return parseRemoteCordisxProbeInstances(hostAlias, execOutput, probeDurationMs, hostName)[0]!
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
  const list = await probeSshHostCordisxInstances(entry, options)
  return list[0]!
}

function resolveCandidateId(entry: SshConfigHostEntry, probe: SshCordisxProbeResult): string {
  if (probe.webPort !== undefined) return `${entry.hostAlias}:${probe.webPort}`
  if (probe.nodeId) return `${entry.hostAlias}:${probe.nodeId}`
  if (probe.cordisxHome) return `${entry.hostAlias}:${sha256Hex(probe.cordisxHome).slice(0, 8)}`
  return entry.hostAlias
}

function resolvePairingMode(probe: SshCordisxProbeResult): SshDiscoveryPairingMode {
  if (!probe.verified) return 'unavailable'
  if (probe.discoverySource === 'http-probe') return 'invite-required'
  return 'ssh-auto'
}

function candidateSortRank(candidate: SshDiscoveryCandidate): number {
  if (candidate.probe.verified && candidate.pairingMode === 'ssh-auto' && !candidate.alreadyConnected) return 0
  if (candidate.probe.verified && candidate.pairingMode === 'invite-required' && !candidate.alreadyConnected) return 1
  if (candidate.alreadyConnected) return 2
  if (candidate.probe.probeState === 'service-stopped') return 3
  if (candidate.probe.probeState === 'not-installed') return 4
  return 5
}

async function resolveEffectiveDiscoverySettings(
  options: SshDiscoveryOptions,
): Promise<SshDiscoverySettings> {
  const storeHome = options.cordisxHomeDir ?? options.service?.identityStore.homeDir
  const loaded = storeHome
    ? await new MeshSshDiscoverySettingsStore(storeHome).load()
    : { ...DEFAULT_SSH_DISCOVERY_SETTINGS }
  return {
    probePorts: options.probePorts !== undefined ? sanitizeSshProbePorts(options.probePorts) : loaded.probePorts,
    enableCustomPortProbe: options.enableCustomPortProbe ?? loaded.enableCustomPortProbe,
    enableProcessDiscovery: options.enableProcessDiscovery ?? loaded.enableProcessDiscovery,
    ignoredHosts: options.ignoredHosts !== undefined
      ? sanitizeSshIgnoredHosts(options.ignoredHosts)
      : loaded.ignoredHosts,
    probeTimeoutMs: options.timeoutMs !== undefined
      ? sanitizeSshProbeTimeoutMs(options.timeoutMs)
      : loaded.probeTimeoutMs,
    ...(loaded.updatedAt ? { updatedAt: loaded.updatedAt } : {}),
  }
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
  const settings = await resolveEffectiveDiscoverySettings(options)
  const probePorts = settings.probePorts
  const activeCustomPorts = settings.enableCustomPortProbe ? probePorts : []
  const effectiveTimeoutMs = options.timeoutMs ?? settings.probeTimeoutMs
  const effectiveConnectTimeoutSec = options.connectTimeoutSec
    ?? Math.max(1, Math.min(DEFAULT_CONNECT_TIMEOUT_SEC, Math.floor(effectiveTimeoutMs / 1000)))
  const effectiveHttpProbeTimeoutMs = options.httpProbeTimeoutMs ?? Math.min(1_500, effectiveTimeoutMs)
  const activeEntries = parsed.entries.filter(entry => !matchesIgnoredSshHost(entry, settings.ignoredHosts))

  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  const cacheKey = [
    parsed.sshConfigPath,
    String(effectiveConnectTimeoutSec),
    String(effectiveTimeoutMs),
    settings.enableCustomPortProbe ? '1' : '0',
    settings.enableProcessDiscovery ? '1' : '0',
    activeCustomPorts.join(','),
    settings.ignoredHosts.map(h => h.toLowerCase()).join(','),
  ].join('|')
  const mtimeMs = parsed.configExists
    ? await stat(parsed.sshConfigPath).then(s => s.mtimeMs).catch(() => 0)
    : 0

  const hasCustomRunners = Boolean(options.runSshProbe || options.probeHttpPort || options.fetch)
  let probesByAlias: ReadonlyMap<string, readonly SshCordisxProbeResult[]>
  let cached = false
  const cachedEntry = !options.forceRefresh && !hasCustomRunners ? discoveryCache.get(cacheKey) : undefined

  if (
    cachedEntry
    && cachedEntry.expiresAtMs > currentMs
    && cachedEntry.mtimeMs === mtimeMs
    && cachedEntry.configExists === parsed.configExists
  ) {
    probesByAlias = cachedEntry.probes
    cached = true
  } else {
    const hostProbeLists = await mapWithConcurrency(
      activeEntries,
      options.maxConcurrency ?? DEFAULT_PROBE_CONCURRENCY,
      async entry => ({
        hostAlias: entry.hostAlias,
        probes: await probeHostWithCustomPorts(entry, activeCustomPorts, {
          connectTimeoutSec: effectiveConnectTimeoutSec,
          timeoutMs: effectiveTimeoutMs,
          httpProbeTimeoutMs: effectiveHttpProbeTimeoutMs,
          enableProcessDiscovery: settings.enableProcessDiscovery,
          now,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.runSshProbe ? { runSshProbe: options.runSshProbe } : {}),
          ...(options.probeHttpPort ? { probeHttpPort: options.probeHttpPort } : {}),
        }),
      }),
    )
    const map = new Map<string, readonly SshCordisxProbeResult[]>()
    for (const item of hostProbeLists) map.set(item.hostAlias, item.probes)
    probesByAlias = map
    if (!hasCustomRunners && cacheTtlMs > 0) {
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

  const candidates: SshDiscoveryCandidate[] = []
  for (const entry of activeEntries) {
    const hostProbes = deduplicateSshHostProbes(
      probesByAlias.get(entry.hostAlias) ?? [{
        hostAlias: entry.hostAlias,
        reachable: false,
        verified: false,
        probeState: 'ssh-unreachable' as const,
        reasonCode: 'ssh-unreachable' as const,
        reason: 'SSH probe unavailable',
        probeDurationMs: 0,
      }],
    )
    const verifiedCount = hostProbes.filter(item => item.verified).length
    for (const probe of hostProbes) {
      const pairingMode = resolvePairingMode(probe)
      const connectedPeer = findConnectedPeerForCandidate(existingPeers, entry, probe, verifiedCount > 1)
      const alreadyConnected = Boolean(connectedPeer)
      const servicePort = probe.webPort
      const endpointUrl = probe.endpointUrl
        ?? (servicePort !== undefined ? buildHttpEndpointUrl(entry.hostName, servicePort) : undefined)
      candidates.push({
        candidateId: resolveCandidateId(entry, probe),
        hostAlias: entry.hostAlias,
        hostName: entry.hostName,
        ...(entry.user ? { user: entry.user } : {}),
        port: entry.port,
        ...(servicePort !== undefined ? { servicePort } : {}),
        ...(endpointUrl ? { endpointUrl } : {}),
        ...(probe.instanceLabel ? { instanceLabel: probe.instanceLabel } : {}),
        ...(entry.proxyJump ? { proxyJump: entry.proxyJump } : {}),
        carrier: 'ssh',
        ...(probe.discoverySource ? { discoverySource: probe.discoverySource } : {}),
        pairingMode,
        probe,
        enableable: probe.verified && pairingMode === 'ssh-auto' && !alreadyConnected,
        alreadyConnected,
        ...(connectedPeer ? { connectedNodeId: connectedPeer.nodeId } : {}),
        ...(connectedPeer?.zoneId ? { connectedZoneId: connectedPeer.zoneId } : {}),
      })
    }
  }

  candidates.sort((a, b) =>
    candidateSortRank(a) - candidateSortRank(b)
    || a.hostAlias.localeCompare(b.hostAlias)
    || (a.servicePort ?? 0) - (b.servicePort ?? 0)
  )

  return {
    schemaVersion: MESH_SCHEMA_VERSION,
    ok: true,
    sshConfigPath: parsed.sshConfigPath,
    configExists: parsed.configExists,
    discoveredAt: new Date(currentMs).toISOString(),
    cached,
    probePorts,
    candidates,
  }
}

export async function enableSshDiscoveredMeshHost(
  input: EnableSshHostInput,
): Promise<EnableSshHostResult> {
  return await enableSshDiscoveredMeshHostInternal(input, clearSshDiscoveryCache)
}

export function formatSshDiscoveryCliOutput(result: SshDiscoveryResponse): string {
  if (!result.configExists) return `[cordisx] SSH config not found at ${result.sshConfigPath}.`
  if (result.candidates.length === 0) return `[cordisx] No concrete SSH host aliases found in ${result.sshConfigPath}.`
  const portNote = result.probePorts.length > 0 ? ` (probe ports: ${result.probePorts.join(', ')})` : ''
  const lines = [
    `[cordisx] Discovered ${result.candidates.length} SSH candidate(s) from ${result.sshConfigPath}${portNote}:`,
  ]
  for (const item of result.candidates) {
    const endpoint = `${item.user ? `${item.user}@` : ''}${item.hostName}:${item.port}`
    const badge = item.alreadyConnected
      ? 'CONNECTED'
      : item.pairingMode === 'invite-required'
      ? 'INVITE-ONLY'
      : item.probe.verified
      ? 'READY'
      : item.probe.probeState === 'service-stopped'
      ? 'STOPPED'
      : item.probe.probeState === 'not-installed'
      ? 'NO-CORDISX'
      : 'UNREACHABLE'
    const labelPart = item.servicePort !== undefined
      ? `${item.hostAlias}:${item.servicePort}${item.instanceLabel ? ` (${item.instanceLabel})` : ''}`
      : item.hostAlias
    const detail = item.probe.verified
      ? [
        item.probe.version ? `v${item.probe.version}` : undefined,
        item.probe.nodeName ? `node=${item.probe.nodeName}` : undefined,
        item.probe.platform && item.probe.arch ? `${item.probe.platform}/${item.probe.arch}` : undefined,
      ].filter(Boolean).join(' ')
      : item.probe.reason
    lines.push(`  [${badge.padEnd(11)}] ${labelPart} (${endpoint})${detail ? ` — ${detail}` : ''}`)
  }
  return lines.join('\n')
}
