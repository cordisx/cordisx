import { createPrivateKey, createPublicKey } from 'node:crypto'
import { decodeMeshInviteToken } from './auth.js'
import { deriveMeshNodeId, deriveMeshNodeIdFromRawPublicKey, formatMeshPublicKey, sha256Hex } from './crypto.js'
import type { FetchLike } from './http-client.js'
import type { MeshNodeService } from './node-service.js'
import {
  formatMeshHlc,
  isValidMeshPeerLinkPolicy,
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
import { type HttpMeshPortProbeRunner, probeHostWithCustomPorts } from './ssh-discovery-http.js'
import {
  buildHttpEndpointUrl,
  extractPortFromUrl,
  spawnSshCommand,
  type SshCordisxProbeResult,
  type SshProbeRunner,
  tryParseJsonObject,
} from './ssh-discovery-probe.js'
import { MeshSshDiscoverySettingsStore, sanitizeSshProbePorts } from './ssh-discovery-settings.js'
import { isValidMeshDeviceKind, type MeshDeviceKind, type MeshTopologyGraphResponse } from './topology-types.js'

const DEFAULT_CONNECT_TIMEOUT_SEC = 4

/** DER prefix for a 32-byte raw Ed25519 seed wrapped as PKCS#8 PrivateKeyInfo. */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

/**
 * Static POSIX `sh` script for minting a one-time Mesh invite token on a remote
 * CordisX instance. Arguments are passed strictly via positional parameters `$1..$8`.
 */
export const REMOTE_MINT_INVITE_SCRIPT = [
  'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.nvm/current/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'export PATH',
  '_home="$1"; _node="$2"; _cli="$3"; _endpoint="$4"; _zone="$5"; _dir="$6"; _relay="$7"; _scopes="$8"',
  'if [ -n "$_home" ]; then CORDISX_HOME="$_home"; export CORDISX_HOME; fi',
  'set -- mesh invite --endpoint "$_endpoint" --json',
  'if [ -n "$_zone" ]; then',
  '  set -- "$@" --zone "$_zone"',
  '  if [ -n "$_dir" ]; then set -- "$@" --direction "$_dir"; fi',
  '  if [ -n "$_relay" ]; then set -- "$@" --relay-membership "$_relay"; fi',
  '  if [ -n "$_scopes" ]; then set -- "$@" --export-scopes "$_scopes"; fi',
  'fi',
  '_node_base="$(basename "$_node" 2>/dev/null || true)"',
  'case "$_node_base" in',
  '  node|node-*|node[0-9]*|bun|deno)',
  '    if [ -n "$_cli" ] && [ -f "$_cli" ]; then exec "$_node" "$_cli" "$@"; fi',
  '    ;;',
  'esac',
  'if [ -n "$_node" ] && [ -x "$_node" ]; then exec "$_node" "$@"; fi',
  'if [ -n "$_cli" ] && [ -f "$_cli" ]; then',
  '  _sys_node="$(command -v node 2>/dev/null || true)"',
  '  if [ -n "$_sys_node" ]; then exec "$_sys_node" "$_cli" "$@"; fi',
  'fi',
  '_bin="$(command -v cordisx 2>/dev/null || true)"',
  'if [ -n "$_bin" ]; then exec "$_bin" "$@"; fi',
  'echo "cordisx CLI not found for remote invite" >&2',
  'exit 127',
].join('\n')

export interface RemoteSshInviteInput {
  readonly entry: SshConfigHostEntry
  readonly probe: SshCordisxProbeResult
  readonly endpointUrl: string
  readonly zoneId?: MeshZoneId
  readonly controlDirection?: MeshControlDirection
  readonly relayMembership?: boolean
  readonly exportScopes?: readonly string[]
  readonly connectTimeoutSec?: number
  readonly timeoutMs?: number
}

export interface RemoteSshInviteResult {
  readonly ok: true
  readonly token: string
}

export type RemoteSshInviteRunner = (input: RemoteSshInviteInput) => Promise<RemoteSshInviteResult>

export interface EnableSshHostInput {
  readonly service: MeshNodeService
  readonly hostAlias: string
  readonly servicePort?: number
  readonly remoteNodeId?: string
  readonly cordisxHome?: string
  readonly probePorts?: readonly number[]
  readonly zoneId?: MeshZoneId
  readonly deviceKind?: MeshDeviceKind
  readonly controlDirection?: MeshControlDirection
  readonly relayMembership?: boolean
  readonly exportScopes?: readonly string[]
  readonly homeDir?: string
  readonly sshConfigPath?: string
  readonly connectTimeoutSec?: number
  readonly timeoutMs?: number
  readonly httpProbeTimeoutMs?: number
  readonly now?: () => number
  readonly fetch?: FetchLike
  readonly runSshProbe?: SshProbeRunner
  readonly probeHttpPort?: HttpMeshPortProbeRunner
  readonly runSshInvite?: RemoteSshInviteRunner
}

export interface EnableSshHostResult {
  readonly schemaVersion: typeof MESH_SCHEMA_VERSION
  readonly ok: true
  readonly carrier: 'ssh'
  readonly pairingMethod?: 'http-invite' | 'ssh-stub'
  readonly sshHostAlias: string
  readonly hostname: string
  readonly port: number
  readonly servicePort?: number
  readonly endpointUrl?: string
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

function shellSingleQuote(value: string): string {
  if (/[\u0000\r\n]/u.test(value)) {
    throw new Error('Unsafe control character in remote SSH argument')
  }
  return `'${value.replace(/'/gu, "'\\''")}'`
}

function shellSingleQuoteScript(script: string): string {
  if (/[\u0000\r]/u.test(script)) {
    throw new Error('Unsafe control character in remote SSH script')
  }
  return `'${script.replace(/'/gu, "'\\''")}'`
}

export function buildRemoteSshInviteCommand(
  input: Omit<RemoteSshInviteInput, 'connectTimeoutSec' | 'timeoutMs'>,
): string {
  const useExplicitZone = input.zoneId !== undefined && input.zoneId !== MESH_DEFAULT_ZONE_ID
  const positionalArgs = [
    input.probe.cordisxHome ?? '',
    input.probe.runtimeNodePath ?? '',
    input.probe.runtimeCliPath ?? '',
    input.endpointUrl,
    useExplicitZone ? input.zoneId! : '',
    useExplicitZone && input.controlDirection ? input.controlDirection : '',
    useExplicitZone && input.relayMembership !== undefined ? String(input.relayMembership) : '',
    useExplicitZone && input.exportScopes && input.exportScopes.length > 0 ? input.exportScopes.join(',') : '',
  ]
  return `sh -c ${shellSingleQuoteScript(REMOTE_MINT_INVITE_SCRIPT)} _ ${
    positionalArgs.map(shellSingleQuote).join(' ')
  }`
}

/**
 * Mint a one-time Mesh invite token on a remote CordisX instance over SSH using
 * its discovered `CORDISX_HOME` and runtime CLI binary (zero shell injection).
 */
export async function mintRemoteSshMeshInvite(input: RemoteSshInviteInput): Promise<RemoteSshInviteResult> {
  if (!isSafeSshHostAlias(input.entry.hostAlias)) {
    throw new Error(`Unsafe SSH host alias "${input.entry.hostAlias}"`)
  }
  if (!input.endpointUrl.startsWith('http://') && !input.endpointUrl.startsWith('https://')) {
    throw new Error(`Invalid HTTP endpoint URL "${input.endpointUrl}"`)
  }
  if (input.zoneId !== undefined && !isValidMeshZoneId(input.zoneId)) {
    throw new Error(`Invalid zoneId "${String(input.zoneId)}"`)
  }

  const timeoutSec = Math.max(1, Math.min(30, Math.trunc(input.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC)))
  const timeoutMs = input.timeoutMs ?? 12_000
  const remoteCommand = buildRemoteSshInviteCommand(input)

  const execOutput = await spawnSshCommand({
    args: [
      '-o',
      'BatchMode=yes',
      '-o',
      `ConnectTimeout=${timeoutSec}`,
      '-o',
      'NumberOfPasswordPrompts=0',
      '--',
      input.entry.hostAlias,
      remoteCommand,
    ],
    timeoutMs,
  })

  if (execOutput.timedOut || execOutput.exitCode !== 0) {
    const detail = execOutput.stderr.trim()
      || (execOutput.timedOut ? 'SSH invite command timed out' : 'SSH invite failed')
    throw new Error(`Failed to mint remote Mesh invite on "${input.entry.hostAlias}": ${detail}`)
  }

  const parsed = tryParseJsonObject(execOutput.stdout)
  const token = typeof parsed?.token === 'string' && parsed.token.trim() ? parsed.token.trim() : ''
  if (!token) {
    throw new Error(`Remote CordisX on "${input.entry.hostAlias}" did not return a valid Mesh invite token`)
  }
  return { ok: true, token }
}

export function deriveDeterministicSshIdentity(entry: SshConfigHostEntry): {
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

function endpointMatchesHostAndPort(rawUrl: string, hostName: string, servicePort: number): boolean {
  try {
    const parsed = new URL(rawUrl)
    const epHost = parsed.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
    const targetHost = hostName.replace(/^\[|\]$/gu, '').toLowerCase()
    if (epHost !== targetHost) return false
    return extractPortFromUrl(rawUrl) === servicePort
  } catch {
    return false
  }
}

export function findConnectedPeerForCandidate(
  peers: readonly MeshNodeDescriptor[],
  entry: SshConfigHostEntry,
  probe: SshCordisxProbeResult,
  hostHasMultipleVerified: boolean,
): MeshNodeDescriptor | undefined {
  if (probe.nodeId) {
    const byId = peers.find(peer => peer.nodeId === probe.nodeId || peer.tags?.remoteNodeId === probe.nodeId)
    if (byId) return byId
  }

  if (probe.webPort !== undefined) {
    const portStr = String(probe.webPort)
    const byHttpEndpoint = peers.find(peer =>
      peer.endpoints.some(ep => endpointMatchesHostAndPort(ep.url, entry.hostName, probe.webPort!))
      || (peer.tags?.sshHostAlias === entry.hostAlias && peer.tags?.webPort === portStr)
    )
    if (byHttpEndpoint) return byHttpEndpoint
    if (hostHasMultipleVerified || probe.discoverySource === 'http-probe') {
      return undefined
    }
  }

  const endpointUrl = buildSshEndpointUrl(entry)
  const deterministicId = deriveDeterministicSshIdentity(entry).nodeId
  return peers.find(peer =>
    (peer.tags?.sshHostAlias === entry.hostAlias
      && (!peer.tags?.webPort || peer.tags.webPort === String(probe.webPort ?? '')))
    || peer.nodeId === deterministicId
    || peer.endpoints.some(ep => ep.transport === 'ssh-tunnel' && ep.url === endpointUrl)
  )
}

function buildIsolatedSshZoneId(hostAlias: string, servicePort?: number, instanceLabel?: string): MeshZoneId {
  const rawSlug = [instanceLabel || hostAlias, servicePort ? String(servicePort) : '']
    .filter(Boolean)
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
  const candidate = `zone:ssh-${rawSlug || 'node'}`
  if (isValidMeshZoneId(candidate)) return candidate
  return `zone:ssh-${sha256Hex(`${hostAlias}:${servicePort ?? 0}`).slice(0, 12)}`
}

function selectTargetProbe(
  probes: readonly SshCordisxProbeResult[],
  selector: {
    readonly servicePort?: number
    readonly remoteNodeId?: string
    readonly cordisxHome?: string
  },
): SshCordisxProbeResult {
  if (selector.remoteNodeId) {
    const byId = probes.find(p => p.nodeId === selector.remoteNodeId)
    if (byId) return byId
  }
  if (selector.cordisxHome) {
    const byHome = probes.find(p => p.cordisxHome === selector.cordisxHome)
    if (byHome) return byHome
  }
  if (selector.servicePort !== undefined) {
    const byPort = probes.find(p => p.webPort === selector.servicePort)
    if (byPort) return byPort
  }
  const sshAuto = probes.find(p => p.verified && p.discoverySource !== 'http-probe')
  if (sshAuto) return sshAuto
  return probes[0]!
}

/**
 * Fail-closed activation of a discovered SSH CordisX instance into the local Mesh cluster.
 * Re-probes live, mints a one-time invite over SSH + runs real `/mesh/v1/pair/join`
 * when a remote CLI + HTTP endpoint are available, and safely prevents wiping existing
 * peers in a different `meshId`.
 */
export async function enableSshDiscoveredMeshHostInternal(
  input: EnableSshHostInput,
  onClearCache: () => void,
): Promise<EnableSshHostResult> {
  if (!isSafeSshHostAlias(input.hostAlias)) {
    throw new SshDiscoveryError(`Invalid SSH host alias "${String(input.hostAlias)}"`, 'INVALID_HOST_ALIAS', 400)
  }

  const explicitZoneRequested = input.zoneId !== undefined && input.zoneId !== MESH_DEFAULT_ZONE_ID
  const requestedZoneId: MeshZoneId = input.zoneId ?? MESH_DEFAULT_ZONE_ID
  if (!isValidMeshZoneId(requestedZoneId)) {
    throw new SshDiscoveryError(`Invalid zoneId "${String(requestedZoneId)}"`, 'INVALID_ZONE', 400)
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

  const configuredPorts = input.probePorts !== undefined
    ? sanitizeSshProbePorts(input.probePorts)
    : (await new MeshSshDiscoverySettingsStore(input.service.identityStore.homeDir).load()).probePorts
  const portsToProbe = input.servicePort !== undefined && !configuredPorts.includes(input.servicePort)
    ? [...configuredPorts, input.servicePort]
    : configuredPorts

  const now = input.now ?? Date.now
  const probes = await probeHostWithCustomPorts(entry, portsToProbe, {
    ...(input.connectTimeoutSec !== undefined ? { connectTimeoutSec: input.connectTimeoutSec } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.httpProbeTimeoutMs !== undefined ? { httpProbeTimeoutMs: input.httpProbeTimeoutMs } : {}),
    now,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.runSshProbe ? { runSshProbe: input.runSshProbe } : {}),
    ...(input.probeHttpPort ? { probeHttpPort: input.probeHttpPort } : {}),
  })

  const probe = selectTargetProbe(probes, {
    ...(input.servicePort !== undefined ? { servicePort: input.servicePort } : {}),
    ...(input.remoteNodeId ? { remoteNodeId: input.remoteNodeId } : {}),
    ...(input.cordisxHome ? { cordisxHome: input.cordisxHome } : {}),
  })

  if (!probe || !probe.verified) {
    throw new SshDiscoveryError(
      `Cannot enable "${entry.hostAlias}": ${probe?.reason ?? 'No running CordisX service detected'}`,
      'CORDISX_SERVICE_NOT_VERIFIED',
      422,
    )
  }
  if (probe.discoverySource === 'http-probe') {
    throw new SshDiscoveryError(
      `Instance ${entry.hostAlias}:${
        probe.webPort ?? ''
      } was detected by HTTP port probe only; pair it with an invite token under Manual pairing.`,
      'INVITE_TOKEN_REQUIRED',
      422,
    )
  }

  const service = input.service
  if (!service.getZoneRuntime(requestedZoneId)) await service.init({ zoneId: requestedZoneId })
  const status = await service.getStatus(requestedZoneId)
  const self = status.self
  if (probe.nodeId && probe.nodeId === self.nodeId) {
    throw new SshDiscoveryError(
      `SSH host "${entry.hostAlias}" points to the local CordisX node itself`,
      'SELF_NODE_TARGET',
      400,
    )
  }

  const remoteOs: MeshOs = probe.platform ?? 'linux'
  const remoteArch: MeshArch = probe.arch ?? 'x64'
  const resolvedDeviceKind: MeshDeviceKind = input.deviceKind && isValidMeshDeviceKind(input.deviceKind)
    ? input.deviceKind
    : (remoteOs === 'darwin' ? 'desktop' : 'server')
  const httpEndpointUrl = probe.endpointUrl
    ?? (probe.webPort !== undefined ? buildHttpEndpointUrl(entry.hostName, probe.webPort) : undefined)
  const canUseRealHttpInviteJoin = Boolean(
    httpEndpointUrl && (probe.cordisxHome || probe.runtimeNodePath || input.runSshInvite),
  )

  if (canUseRealHttpInviteJoin && httpEndpointUrl) {
    let effectiveZoneId: MeshZoneId = requestedZoneId
    const existingPeersInRequestedZone = status.peers
    const hasDifferentMeshConflict = (candidateMeshId: string | undefined): boolean =>
      existingPeersInRequestedZone.length > 0 && Boolean(candidateMeshId && candidateMeshId !== status.meshId)

    if (hasDifferentMeshConflict(probe.meshId)) {
      if (explicitZoneRequested) {
        throw new SshDiscoveryError(
          `Zone "${requestedZoneId}" already has ${existingPeersInRequestedZone.length} paired peer(s) in mesh "${status.meshId}", which differs from "${entry.hostAlias}" (${probe.meshId}). Select a separate isolation zone to avoid wiping existing peers.`,
          'MESH_ID_CONFLICT',
          409,
        )
      }
      effectiveZoneId = buildIsolatedSshZoneId(entry.hostAlias, probe.webPort, probe.instanceLabel)
    }

    const inviteRunner: RemoteSshInviteRunner = input.runSshInvite ?? mintRemoteSshMeshInvite
    const mintForZone = async (zoneId: MeshZoneId) => {
      try {
        return await inviteRunner({
          entry,
          probe,
          endpointUrl: httpEndpointUrl,
          zoneId,
          ...(input.controlDirection ? { controlDirection: input.controlDirection } : {}),
          ...(input.relayMembership !== undefined ? { relayMembership: input.relayMembership } : {}),
          ...(input.exportScopes ? { exportScopes: input.exportScopes } : {}),
          ...(input.connectTimeoutSec !== undefined ? { connectTimeoutSec: input.connectTimeoutSec } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        })
      } catch (error) {
        throw new SshDiscoveryError(
          error instanceof Error ? error.message : `Failed to mint remote Mesh invite on "${entry.hostAlias}"`,
          'SSH_INVITE_FAILED',
          502,
        )
      }
    }

    let minted = await mintForZone(effectiveZoneId)
    let decodedInvite = decodeMeshInviteToken(minted.token)
    if (!decodedInvite) {
      throw new SshDiscoveryError(
        `Remote CordisX on "${entry.hostAlias}" returned a malformed Mesh invite token`,
        'SSH_INVITE_INVALID',
        502,
      )
    }
    if (decodedInvite.inviterNodeId === self.nodeId) {
      throw new SshDiscoveryError(
        `SSH host "${entry.hostAlias}" points to the local CordisX node itself`,
        'SELF_NODE_TARGET',
        400,
      )
    }

    if (effectiveZoneId === requestedZoneId && hasDifferentMeshConflict(decodedInvite.meshId)) {
      if (explicitZoneRequested) {
        throw new SshDiscoveryError(
          `Zone "${requestedZoneId}" already has ${existingPeersInRequestedZone.length} paired peer(s) in mesh "${status.meshId}", which differs from "${entry.hostAlias}" (${decodedInvite.meshId}). Select a separate isolation zone to avoid wiping existing peers.`,
          'MESH_ID_CONFLICT',
          409,
        )
      }
      effectiveZoneId = buildIsolatedSshZoneId(entry.hostAlias, probe.webPort, probe.instanceLabel)
      minted = await mintForZone(effectiveZoneId)
      decodedInvite = decodeMeshInviteToken(minted.token)
      if (!decodedInvite) {
        throw new SshDiscoveryError(
          `Remote CordisX on "${entry.hostAlias}" returned a malformed Mesh invite token`,
          'SSH_INVITE_INVALID',
          502,
        )
      }
    }

    const linkPolicy: MeshPeerLinkPolicy = {
      zoneId: effectiveZoneId,
      controlDirection: input.controlDirection ?? 'mutual',
      exportScopes: input.exportScopes && input.exportScopes.length > 0
        ? [...new Set([effectiveZoneId, ...input.exportScopes])]
        : [effectiveZoneId],
      relayMembership: input.relayMembership ?? true,
      maxDelegatedHops: MESH_DEFAULT_MAX_DELEGATED_HOPS,
    }
    if (!isValidMeshPeerLinkPolicy(linkPolicy)) {
      throw new SshDiscoveryError('Constructed invalid MeshPeerLinkPolicy', 'INVALID_LINK_POLICY', 400)
    }

    const allPeersBefore = (await service.getStatus()).peers
    const existingPeerBefore = allPeersBefore.find(p => p.nodeId === decodedInvite!.inviterNodeId)

    let joined
    try {
      joined = await service.joinWithInviteToken({
        token: minted.token,
        ...(effectiveZoneId !== MESH_DEFAULT_ZONE_ID ? { zoneId: effectiveZoneId } : {}),
        linkPolicy,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isConflict = message.includes('already has') && message.includes('paired peer(s)')
      throw new SshDiscoveryError(
        message,
        isConflict ? 'MESH_ID_CONFLICT' : 'HTTP_PAIR_JOIN_FAILED',
        isConflict ? 409 : 502,
      )
    }

    const inviterNodeId = joined.membershipPatch.signerNodeId
    const joinedZoneRegistry = service.getPeerRegistry(effectiveZoneId)
    const storedPeer = (await joinedZoneRegistry.getPeer(inviterNodeId))?.descriptor
      ?? joined.peers.find(p => p.nodeId === inviterNodeId)
    if (!storedPeer) {
      throw new SshDiscoveryError(
        `Pair handshake succeeded but peer "${inviterNodeId}" was not found in local registry`,
        'HTTP_PAIR_JOIN_FAILED',
        502,
      )
    }

    await service.topology.setTransportKindOverride(inviterNodeId, 'http')
    await service.topology.setDeviceKindOverride(inviterNodeId, resolvedDeviceKind)
    onClearCache()

    const topology = await service.topology.buildTopologyGraph(service)
    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      carrier: 'ssh',
      pairingMethod: 'http-invite',
      sshHostAlias: entry.hostAlias,
      hostname: entry.hostName,
      port: entry.port,
      ...(probe.webPort !== undefined ? { servicePort: probe.webPort } : {}),
      endpointUrl: httpEndpointUrl,
      ...(entry.user ? { user: entry.user } : {}),
      zoneId: effectiveZoneId,
      node: storedPeer,
      alreadyConnected: Boolean(existingPeerBefore),
      topology,
    }
  }

  // Fallback for legacy SSH-only hosts without an HTTP endpoint or remote CLI invocation context.
  const existingPeer = findConnectedPeerForCandidate(status.peers, entry, probe, probes.length > 1)
  const zoneRuntime = service.getZoneRuntime(requestedZoneId)
  const zoneAuth = zoneRuntime?.auth ?? service.getAuth()
  const zoneRegistry = zoneRuntime?.registry ?? service.getPeerRegistry(requestedZoneId)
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

  const nowMs = now()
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
    ...(requestedZoneId !== MESH_DEFAULT_ZONE_ID ? { zoneId: requestedZoneId } : {}),
    deviceKind: resolvedDeviceKind,
  }

  const linkPolicy: MeshPeerLinkPolicy = {
    zoneId: requestedZoneId,
    controlDirection: input.controlDirection ?? 'mutual',
    exportScopes: input.exportScopes && input.exportScopes.length > 0
      ? [...new Set([requestedZoneId, ...input.exportScopes])]
      : [requestedZoneId],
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
    ...(requestedZoneId !== MESH_DEFAULT_ZONE_ID ? { zoneId: requestedZoneId } : {}),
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
  onClearCache()

  const topology = await service.topology.buildTopologyGraph(service)
  return {
    schemaVersion: MESH_SCHEMA_VERSION,
    ok: true,
    carrier: 'ssh',
    pairingMethod: 'ssh-stub',
    sshHostAlias: entry.hostAlias,
    hostname: entry.hostName,
    port: entry.port,
    ...(probe.webPort !== undefined ? { servicePort: probe.webPort } : {}),
    ...(entry.user ? { user: entry.user } : {}),
    zoneId: requestedZoneId,
    node: upserted.entry?.descriptor ?? descriptor,
    alreadyConnected: Boolean(existingPeer),
    topology,
  }
}
