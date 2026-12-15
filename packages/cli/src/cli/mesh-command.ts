import path from 'node:path'
import { loadHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import { type FetchLike, parseDurationToMs } from '../mesh/index.js'
import { normalizeMeshGroups } from '../mesh/identity-store.js'
import { MeshNodeService } from '../mesh/node-service.js'
import {
  isValidMeshNodeId,
  isValidMeshPeerLinkPolicy,
  isValidMeshZoneId,
  MESH_CONTROL_DIRECTIONS,
  type MeshControlDirection,
  type MeshEndpoint,
  type MeshInvitePayload,
  type MeshPairJoinResponse,
  type MeshPeerLinkPolicy,
  type MeshStatusResponse,
  type MeshZoneId,
  type MeshZoneSummary,
  type PeerRevocationRecord,
} from '../mesh/protocol-v1.js'
import {
  isValidMeshDeviceKind,
  MESH_DEVICE_KINDS,
  type MeshDeviceKind,
  type MeshTransportKind,
  normalizeMeshControlDirectionAlias,
  normalizeMeshTransportKind,
} from '../mesh/topology-types.js'
import type { SshDiscoveryResponse, SshProbeRunner } from '../mesh/ssh-discovery.js'
import { executeMeshDiscoverSshSubcommand } from './mesh-discover-ssh-command.js'
import { managerRendererGatewayPaths } from './manager-renderer-gateway.js'
import { executeMeshCapabilitiesSubcommand } from './mesh-capabilities-command.js'
import { executeMeshSyncSubcommand } from './mesh-sync-command.js'
import { executeMeshTopologySubcommand } from './mesh-topology-command.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { rootFromConfigPath } from './run-support.js'
import { readSupervisorState } from './supervisor-state.js'

export const MESH_COMMAND_HELP = `Usage:
  cordisx mesh init [--name <name>] [--groups <csv>] [--zone <zoneId>] [--json]
  cordisx mesh invite [--ttl <dur>] [--groups <csv>] [--endpoint <url>] [--zone <zoneId>] [--direction <dir>] [--export-scopes <csv>] [--relay-membership <true|false>] [--max-delegated-hops <n>] [--profile <id>] [--json]
  cordisx mesh join <token> [--name <name>] [--endpoint <url>] [--groups <csv>] [--zone <zoneId>] [--direction <dir>] [--export-scopes <csv>] [--relay-membership <true|false>] [--max-delegated-hops <n>] [--profile <id>] [--json]
  cordisx mesh peers [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh status [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh zones [--profile <id>] [--json]
  cordisx mesh policy show <nodeId> [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh policy set <nodeId> --zone <zoneId> [--direction <dir>] [--export-scopes <csv>] [--relay-membership <true|false>] [--max-delegated-hops <n>] [--profile <id>] [--json]
  cordisx mesh sync status [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh sync publish [--file <path>] [--core <json>] [--plugins <json>] [--runtimes <json>] [--locked <csv>] [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh sync plan [--zone <zoneId>] [--profile <id>] [--json]
  cordisx mesh sync apply [--zone <zoneId>] [--rollback] [--profile <id>] [--json]
  cordisx mesh topology show [--zone <zoneId>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology invite [--zone <zoneId>] [--direction <dir>] [--relay <true|false>] [--export <scopes>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology connect <token> [--device <kind>] [--transport <kind>] [--direction <dir>] [--relay <true|false>] [--export <scopes>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology link <nodeId> [--zone <zoneId>] [--direction <dir>] [--relay <true|false>] [--export <scopes>] [--device <kind>] [--transport <kind>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh topology disconnect <nodeId> [--zone <zoneId>] [--reason <text>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh capabilities [nodeId] [--zone <zoneId>] [--via <nodeId>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh invoke <nodeId> <capabilityId> <action> [--params <json>] [--zone <zoneId>] [--via <nodeId>] [--timeout <ms>] [--endpoint <url>] [--profile <id>] [--json]
  cordisx mesh discover-ssh [--profile <id>] [--json]
  cordisx mesh revoke <nodeId> [--zone <zoneId>] [--reason <text>] [--profile <id>] [--json]

Symmetric Peer-to-Peer Mesh management (@cordisx/protocol/mesh/v1).`

export class CordisXMeshCommandError extends Error {
  readonly code: string
  readonly reported: boolean
  readonly exitCode: number

  constructor(
    message: string,
    options: { readonly code?: string; readonly reported?: boolean; readonly exitCode?: number } = {},
  ) {
    super(message)
    this.name = 'CordisXMeshCommandError'
    this.code = options.code ?? 'mesh-command-failed'
    this.reported = options.reported ?? false
    this.exitCode = options.exitCode ?? 1
  }
}

function nextArgValue(argv: readonly string[], index: number, flag: string): string {
  const val = argv[index + 1]
  if (val === undefined || val.startsWith('--')) {
    throw new CordisXMeshCommandError(`Missing value for ${flag}`, { code: 'invalid-request' })
  }
  return val
}

async function resolveDefaultEndpointUrls(
  homeDir: string,
  profileId: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly managerLocalOrigin?: string
  readonly advertiseUrl: string
}> {
  const config = await loadHomeConfig({ env: { ...env, CORDISX_HOME: homeDir } }).catch(() => undefined)
  const state = await readSupervisorState(managerRendererGatewayPaths(homeDir, profileId)).catch(() => undefined)
  const managerLocalOrigin = state?.managerPublicOrigin?.startsWith('http://127.0.0.1:')
    ? state.managerPublicOrigin
    : undefined

  if (config?.webAccess?.publicOrigin) {
    return {
      ...(managerLocalOrigin ? { managerLocalOrigin } : {}),
      advertiseUrl: config.webAccess.publicOrigin,
    }
  }
  if (config?.webAccess?.enabled && config.webAccess.port) {
    const host = config.webAccess.bindHost && config.webAccess.bindHost !== '0.0.0.0'
      ? config.webAccess.bindHost
      : '127.0.0.1'
    return {
      ...(managerLocalOrigin ? { managerLocalOrigin } : {}),
      advertiseUrl: `http://${host}:${config.webAccess.port}`,
    }
  }
  if (state?.managerPublicOrigin) {
    return {
      ...(managerLocalOrigin ? { managerLocalOrigin } : {}),
      advertiseUrl: state.managerPublicOrigin,
    }
  }
  return { advertiseUrl: 'http://127.0.0.1:19646' }
}

async function tryDaemonMeshRequest<T>(input: {
  readonly managerOrigin: string | undefined
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly pathname: string
  readonly body?: Record<string, unknown>
  readonly fetchImpl: FetchLike
  readonly strictHttpErrors?: boolean
}): Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false }> {
  if (!input.managerOrigin) return { ok: false }
  const origin = input.managerOrigin.replace(/\/+$/u, '')
  try {
    const sessRes = await input.fetchImpl(`${origin}/api/session`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ direct: true, resume: true }),
    })
    if (!sessRes.ok) return { ok: false }
    const sessJson = (await sessRes.json()) as { token?: string }
    if (!sessJson.token) return { ok: false }

    const hasJsonBody = input.method === 'POST' || input.method === 'PUT'
    const apiRes = await input.fetchImpl(`${origin}${input.pathname}`, {
      method: input.method,
      headers: {
        origin,
        authorization: `Bearer ${sessJson.token}`,
        ...(hasJsonBody ? { 'content-type': 'application/json' } : {}),
      },
      ...(hasJsonBody ? { body: JSON.stringify(input.body ?? {}) } : {}),
    })
    if (!apiRes.ok) {
      if (apiRes.status === 400 || apiRes.status === 403 || input.strictHttpErrors) {
        const errBody = (await apiRes.json().catch(() => ({}))) as {
          message?: string
          reason?: string
          error?: string
        }
        throw new CordisXMeshCommandError(
          errBody.message ?? errBody.reason ?? errBody.error ?? `HTTP ${apiRes.status}`,
          { code: errBody.error ?? `http-${apiRes.status}` },
        )
      }
      return { ok: false }
    }
    const data = (await apiRes.json()) as T
    return { ok: true, data }
  } catch (error) {
    if (error instanceof CordisXMeshCommandError) throw error
    return { ok: false }
  }
}

export async function executeMeshCommand(
  argv: readonly string[],
  options: {
    readonly homeDir?: string
    readonly env?: NodeJS.ProcessEnv
    readonly homedir?: string
    readonly fetch?: FetchLike
    readonly managerOrigin?: string
    readonly sshConfigPath?: string
    readonly runSshProbe?: SshProbeRunner
  } = {},
): Promise<{ readonly output: string }> {
  const env = options.env ?? process.env
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
  const subcommand = argv[0]

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { output: MESH_COMMAND_HELP }
  }

  const validSubcommands = new Set([
    'init',
    'invite',
    'join',
    'peers',
    'status',
    'revoke',
    'zones',
    'policy',
    'sync',
    'topology',
    'capabilities',
    'invoke',
    'discover-ssh',
  ])
  if (!validSubcommands.has(subcommand)) {
    throw new CordisXMeshCommandError(
      `Unknown mesh subcommand: "${subcommand}" (expected init, invite, join, peers, status, zones, policy, sync, topology, capabilities, invoke, discover-ssh, or revoke)`,
      { code: 'invalid-request' },
    )
  }

  let jsonOut = false
  let displayName: string | undefined
  let groupsCsv: string | undefined
  let ttlRaw: string | undefined
  let endpointOverride: string | undefined
  let reason: string | undefined
  let zoneRaw: string | undefined
  let directionRaw: string | undefined
  let exportScopesCsv: string | undefined
  let relayMembershipRaw: string | undefined
  let maxDelegatedHopsRaw: string | undefined
  let deviceKindRaw: string | undefined
  let transportKindRaw: string | undefined
  let filePath: string | undefined
  let coreJson: string | undefined
  let pluginsJson: string | undefined
  let runtimesJson: string | undefined
  let lockedKeysCsv: string | undefined
  let paramsJson: string | undefined
  let viaNodeIdRaw: string | undefined
  let timeoutRaw: string | undefined
  let rollbackFlag = false
  let profileId = 'default'
  const positionals: string[] = []

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--json') {
      jsonOut = true
    } else if (arg === '--rollback') {
      rollbackFlag = true
    } else if (arg === '--help' || arg === '-h') {
      return { output: MESH_COMMAND_HELP }
    } else if (arg === '--name') {
      displayName = nextArgValue(argv, i++, arg)
    } else if (arg === '--groups') {
      groupsCsv = nextArgValue(argv, i++, arg)
    } else if (arg === '--ttl') {
      ttlRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--endpoint' || arg === '--node') {
      endpointOverride = nextArgValue(argv, i++, arg)
    } else if (arg === '--reason') {
      reason = nextArgValue(argv, i++, arg)
    } else if (arg === '--zone') {
      zoneRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--direction') {
      directionRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--export-scopes' || arg === '--export') {
      exportScopesCsv = nextArgValue(argv, i++, arg)
    } else if (arg === '--relay-membership' || arg === '--relay') {
      relayMembershipRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--device') {
      deviceKindRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--transport') {
      transportKindRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--max-delegated-hops') {
      maxDelegatedHopsRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--file') {
      filePath = nextArgValue(argv, i++, arg)
    } else if (arg === '--core') {
      coreJson = nextArgValue(argv, i++, arg)
    } else if (arg === '--plugins') {
      pluginsJson = nextArgValue(argv, i++, arg)
    } else if (arg === '--runtimes') {
      runtimesJson = nextArgValue(argv, i++, arg)
    } else if (arg === '--locked') {
      lockedKeysCsv = nextArgValue(argv, i++, arg)
    } else if (arg === '--params') {
      paramsJson = nextArgValue(argv, i++, arg)
    } else if (arg === '--via') {
      viaNodeIdRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--timeout') {
      timeoutRaw = nextArgValue(argv, i++, arg)
    } else if (arg === '--profile') {
      profileId = nextArgValue(argv, i++, arg)
    } else if (arg.startsWith('-')) {
      throw new CordisXMeshCommandError(`Unknown mesh option: ${arg}`, { code: 'invalid-request' })
    } else {
      positionals.push(arg)
    }
  }

  let zoneId: MeshZoneId | undefined
  if (zoneRaw !== undefined) {
    const trimmedZone = zoneRaw.trim()
    if (!isValidMeshZoneId(trimmedZone)) {
      throw new CordisXMeshCommandError(
        `Invalid --zone "${zoneRaw}" (expected zone:<name>, e.g. zone:work or zone:personal)`,
        { code: 'invalid-request' },
      )
    }
    zoneId = trimmedZone
  }

  let controlDirection: MeshControlDirection | undefined
  if (directionRaw !== undefined) {
    const normalizedDir = normalizeMeshControlDirectionAlias(directionRaw)
    if (!normalizedDir || !MESH_CONTROL_DIRECTIONS.includes(normalizedDir)) {
      throw new CordisXMeshCommandError(
        `Invalid --direction "${directionRaw}" (expected ${MESH_CONTROL_DIRECTIONS.join(', ')})`,
        { code: 'invalid-request' },
      )
    }
    controlDirection = normalizedDir
  }

  let deviceKind: MeshDeviceKind | undefined
  if (deviceKindRaw !== undefined) {
    const trimmedDevice = deviceKindRaw.trim().toLowerCase()
    if (!isValidMeshDeviceKind(trimmedDevice)) {
      throw new CordisXMeshCommandError(
        `Invalid --device "${deviceKindRaw}" (expected ${MESH_DEVICE_KINDS.join(', ')})`,
        { code: 'invalid-request' },
      )
    }
    deviceKind = trimmedDevice
  }

  let transportKind: MeshTransportKind | undefined
  if (transportKindRaw !== undefined) {
    const normalizedTransport = normalizeMeshTransportKind(transportKindRaw)
    if (!normalizedTransport) {
      throw new CordisXMeshCommandError(
        `Invalid --transport "${transportKindRaw}" (expected http|lan|ssh|usb|bluetooth|channel or [a-z0-9._-]+)`,
        { code: 'invalid-request' },
      )
    }
    transportKind = normalizedTransport
  }

  let relayMembership: boolean | undefined
  if (relayMembershipRaw !== undefined) {
    const normalized = relayMembershipRaw.trim().toLowerCase()
    if (normalized === 'true') relayMembership = true
    else if (normalized === 'false') relayMembership = false
    else {
      throw new CordisXMeshCommandError(
        `Invalid --relay-membership "${relayMembershipRaw}" (expected true or false)`,
        { code: 'invalid-request' },
      )
    }
  }

  let maxDelegatedHops: number | undefined
  if (maxDelegatedHopsRaw !== undefined) {
    const parsed = Number.parseInt(maxDelegatedHopsRaw.trim(), 10)
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 16) {
      throw new CordisXMeshCommandError(
        `Invalid --max-delegated-hops "${maxDelegatedHopsRaw}" (expected integer 0..16)`,
        { code: 'invalid-request' },
      )
    }
    maxDelegatedHops = parsed
  }

  const exportScopes = exportScopesCsv !== undefined
    ? exportScopesCsv.split(',').map(s => s.trim()).filter(Boolean)
    : undefined

  const hasPolicyFlags = controlDirection !== undefined
    || exportScopes !== undefined
    || relayMembership !== undefined
    || maxDelegatedHops !== undefined

  const buildCliLinkPolicy = (targetZoneId: MeshZoneId, base?: MeshPeerLinkPolicy): MeshPeerLinkPolicy => {
    const candidate: MeshPeerLinkPolicy = {
      zoneId: targetZoneId,
      controlDirection: controlDirection ?? base?.controlDirection ?? 'mutual',
      exportScopes: exportScopes ?? base?.exportScopes ?? [targetZoneId],
      relayMembership: relayMembership ?? base?.relayMembership ?? true,
      ...(maxDelegatedHops !== undefined
        ? { maxDelegatedHops }
        : base?.maxDelegatedHops !== undefined
        ? { maxDelegatedHops: base.maxDelegatedHops }
        : {}),
    }
    if (!isValidMeshPeerLinkPolicy(candidate)) {
      throw new CordisXMeshCommandError('Constructed invalid MeshPeerLinkPolicy', { code: 'invalid-request' })
    }
    return candidate
  }

  const groups = groupsCsv !== undefined ? normalizeMeshGroups(groupsCsv.split(',')) : undefined
  const homeDir = options.homeDir
    ?? rootFromConfigPath(
      resolveHomeConfigPath({
        env,
        ...(options.homedir ? { homedir: options.homedir } : {}),
      }),
    )

  const resolvedEndpoints = await resolveDefaultEndpointUrls(homeDir, profileId, env)
  const daemonOrigin = options.managerOrigin ?? resolvedEndpoints.managerLocalOrigin
  const advertiseEndpoint = endpointOverride ?? resolvedEndpoints.advertiseUrl

  const createLocalService = () =>
    new MeshNodeService({
      homeDir,
      fetch: fetchImpl,
      autoInitIfPresent: false,
      getEndpoints: (): readonly MeshEndpoint[] => [{
        transport: advertiseEndpoint.startsWith('https://') ? 'https' : 'lan-http',
        url: advertiseEndpoint.replace(/\/+$/u, ''),
        priority: 10,
      }],
    })

  const makeMeshError = (message: string, code?: string) => new CordisXMeshCommandError(message, code ? { code } : {})
  const daemonSubcommandRequest = <T>(input: {
    readonly endpointOverride?: string
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    readonly pathname: string
    readonly body?: Record<string, unknown>
    readonly strictHttpErrors?: boolean
  }) =>
    tryDaemonMeshRequest<T>({
      managerOrigin: input.endpointOverride ?? daemonOrigin,
      method: input.method,
      pathname: input.pathname,
      ...(input.body ? { body: input.body } : {}),
      ...(input.strictHttpErrors !== undefined ? { strictHttpErrors: input.strictHttpErrors } : {}),
      fetchImpl,
    })

  if (subcommand === 'discover-ssh') {
    return await executeMeshDiscoverSshSubcommand({
      positionals,
      jsonOut,
      options,
      tryDaemonRequest: () =>
        daemonSubcommandRequest<SshDiscoveryResponse>({ method: 'GET', pathname: '/api/mesh/discovery/ssh?refresh=1' }),
      createLocalService,
      createError: makeMeshError,
    })
  }

  if (subcommand === 'capabilities' || subcommand === 'invoke') {
    const viaNodeId = viaNodeIdRaw?.trim() || undefined
    if (viaNodeId !== undefined && !isValidMeshNodeId(viaNodeId)) {
      throw new CordisXMeshCommandError(`Invalid --via "${viaNodeIdRaw}"`, { code: 'invalid-request' })
    }
    const timeoutMs = timeoutRaw !== undefined ? parseDurationToMs(timeoutRaw, 20_000) : undefined
    return await executeMeshCapabilitiesSubcommand({
      subcommand,
      positionals,
      ...(zoneId ? { zoneId } : {}),
      ...(viaNodeId ? { viaNodeId } : {}),
      ...(paramsJson !== undefined ? { paramsJson } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      jsonOut,
      ...(endpointOverride ? { endpointOverride } : {}),
      tryDaemonRequest: daemonSubcommandRequest,
      createLocalService,
      createError: makeMeshError,
    })
  }

  if (subcommand === 'topology') {
    return await executeMeshTopologySubcommand({
      positionals,
      ...(zoneId ? { zoneId } : {}),
      jsonOut,
      ...(displayName ? { displayName } : {}),
      ...(groupsCsv ? { groupsCsv } : {}),
      ttlMs: parseDurationToMs(ttlRaw, 10 * 60_000),
      ...(endpointOverride ? { endpointOverride } : {}),
      ...(reason ? { reason } : {}),
      ...(deviceKind ? { deviceKind } : {}),
      ...(transportKind ? { transportKind } : {}),
      ...(controlDirection ? { controlDirection } : {}),
      ...(relayMembership !== undefined ? { relayMembership } : {}),
      ...(exportScopes ? { exportScopes } : {}),
      ...(maxDelegatedHops !== undefined ? { maxDelegatedHops } : {}),
      tryDaemonRequest: daemonSubcommandRequest,
      createLocalService,
      createError: makeMeshError,
    })
  }

  if (subcommand === 'sync') {
    return await executeMeshSyncSubcommand({
      positionals,
      ...(zoneId ? { zoneId } : {}),
      jsonOut,
      ...(filePath ? { filePath } : {}),
      ...(coreJson ? { coreJson } : {}),
      ...(pluginsJson ? { pluginsJson } : {}),
      ...(runtimesJson ? { runtimesJson } : {}),
      ...(lockedKeysCsv !== undefined ? { lockedKeysCsv } : {}),
      rollbackFlag,
      tryDaemonRequest: daemonSubcommandRequest,
      createLocalService,
      createError: makeMeshError,
    })
  }

  if (subcommand === 'init') {
    if (positionals.length > 0) {
      throw new CordisXMeshCommandError('`cordisx mesh init` does not accept positional arguments')
    }
    const service = createLocalService()
    try {
      const identity = await service.init({
        ...(displayName ? { displayName } : {}),
        ...(groups ? { groups } : {}),
        ...(zoneId ? { zoneId } : {}),
      })
      const self = await service.getSelfDescriptor(endpointOverride, zoneId)
      if (jsonOut) {
        return {
          output: JSON.stringify(
            {
              ok: true,
              meshId: zoneId ? (identity.zones[zoneId]?.meshId ?? identity.meshId) : identity.meshId,
              nodeId: identity.nodeId,
              displayName: identity.displayName,
              publicKey: identity.publicKey,
              groups: identity.groups,
              zoneIds: identity.zoneIds,
              ...(zoneId ? { zoneId } : {}),
              self,
            },
            null,
            2,
          ),
        }
      }
      return {
        output: [
          `[cordisx] Mesh node initialized`,
          `  meshId:      ${zoneId ? (identity.zones[zoneId]?.meshId ?? identity.meshId) : identity.meshId}`,
          `  nodeId:      ${identity.nodeId}`,
          `  displayName: ${identity.displayName}`,
          `  zones:       ${identity.zoneIds.join(', ')}`,
          `  groups:      ${identity.groups.length > 0 ? identity.groups.join(', ') : '(none)'}`,
        ].join('\n'),
      }
    } finally {
      await service.close()
    }
  }

  if (subcommand === 'invite') {
    if (positionals.length > 0) {
      throw new CordisXMeshCommandError('`cordisx mesh invite` does not accept positional arguments')
    }
    if (hasPolicyFlags && !zoneId) {
      throw new CordisXMeshCommandError(
        'Specifying --direction, --export-scopes, --relay-membership, or --max-delegated-hops requires --zone <zoneId>',
        { code: 'invalid-request' },
      )
    }
    const linkPolicy = zoneId && hasPolicyFlags ? buildCliLinkPolicy(zoneId) : undefined
    const ttlMs = parseDurationToMs(ttlRaw, 10 * 60_000)
    const viaDaemon = await tryDaemonMeshRequest<{
      readonly ok: true
      readonly token: string
      readonly invite: MeshInvitePayload
    }>({
      managerOrigin: daemonOrigin,
      method: 'POST',
      pathname: '/api/mesh/invite',
      body: {
        ttlMs,
        ...(groups ? { groups } : {}),
        ...(endpointOverride ? { endpoint: endpointOverride } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(linkPolicy ? { linkPolicy } : {}),
      },
      fetchImpl,
    })
    if (viaDaemon.ok) {
      if (jsonOut) {
        return { output: JSON.stringify(viaDaemon.data, null, 2) }
      }
      return {
        output: [
          `[cordisx] Mesh invite token (expires ${new Date(viaDaemon.data.invite.exp).toISOString()}):`,
          viaDaemon.data.token,
        ].join('\n'),
      }
    }

    const service = createLocalService()
    try {
      await service.init({ ...(zoneId ? { zoneId } : {}) })
      const minted = await service.createInvite({
        ttlMs,
        ...(groups ? { defaultGroups: groups } : {}),
        ...(endpointOverride ? { endpointOverride } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(linkPolicy ? { linkPolicy } : {}),
      })
      if (jsonOut) {
        return {
          output: JSON.stringify({ ok: true, token: minted.token, invite: minted.invite }, null, 2),
        }
      }
      return {
        output: [
          `[cordisx] Mesh invite token (expires ${new Date(minted.invite.exp).toISOString()}):`,
          minted.token,
        ].join('\n'),
      }
    } finally {
      await service.close()
    }
  }

  if (subcommand === 'join') {
    const token = positionals[0]
    if (!token || positionals.length > 1) {
      throw new CordisXMeshCommandError('`cordisx mesh join <token>` requires exactly one invite token')
    }
    if (hasPolicyFlags && !zoneId) {
      throw new CordisXMeshCommandError(
        'Specifying --direction, --export-scopes, --relay-membership, or --max-delegated-hops on join requires --zone <zoneId>',
        { code: 'invalid-request' },
      )
    }
    const linkPolicy = zoneId && hasPolicyFlags ? buildCliLinkPolicy(zoneId) : undefined
    const viaDaemon = await tryDaemonMeshRequest<MeshPairJoinResponse>({
      managerOrigin: daemonOrigin,
      method: 'POST',
      pathname: '/api/mesh/join',
      body: {
        token,
        ...(displayName ? { displayName } : {}),
        ...(endpointOverride ? { endpoint: endpointOverride } : {}),
        ...(groups ? { groups } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(linkPolicy ? { linkPolicy } : {}),
      },
      fetchImpl,
    })
    const joined = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = createLocalService()
        try {
          return await service.joinWithInviteToken({
            token,
            ...(displayName ? { displayName } : {}),
            ...(endpointOverride ? { selfEndpointOverride: endpointOverride } : {}),
            ...(groups ? { groups } : {}),
            ...(zoneId ? { zoneId } : {}),
            ...(linkPolicy ? { linkPolicy } : {}),
          })
        } finally {
          await service.close()
        }
      })()

    if (jsonOut) {
      return { output: JSON.stringify(joined, null, 2) }
    }
    return {
      output: [
        `[cordisx] Joined Mesh ${joined.meshId}${joined.zoneId ? ` (${joined.zoneId})` : ''}`,
        `  known peers: ${joined.peers.length}`,
      ].join('\n'),
    }
  }

  if (subcommand === 'zones') {
    if (positionals.length > 0) {
      throw new CordisXMeshCommandError('`cordisx mesh zones` does not accept positional arguments')
    }
    const viaDaemon = await tryDaemonMeshRequest<{
      readonly ok: true
      readonly zones: readonly MeshZoneSummary[]
    }>({
      managerOrigin: daemonOrigin,
      method: 'GET',
      pathname: '/api/mesh/zones',
      fetchImpl,
    })
    const statusOrZones = viaDaemon.ok
      ? {
        zones: viaDaemon.data.zones,
        peerLinkPolicies: undefined as Readonly<Record<string, MeshPeerLinkPolicy>> | undefined,
      }
      : await (async () => {
        const service = createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) {
            throw new CordisXMeshCommandError('Mesh is not initialized; run `cordisx mesh init` or `cordisx mesh join`')
          }
          await service.init()
          const status = await service.getStatus()
          return { zones: status.zones ?? [], peerLinkPolicies: status.peerLinkPolicies }
        } finally {
          await service.close()
        }
      })()

    if (jsonOut) {
      return {
        output: JSON.stringify(
          {
            ok: true,
            zones: statusOrZones.zones,
            ...(statusOrZones.peerLinkPolicies ? { peerLinkPolicies: statusOrZones.peerLinkPolicies } : {}),
          },
          null,
          2,
        ),
      }
    }
    if (statusOrZones.zones.length === 0) {
      return { output: '[cordisx] No Mesh zones joined.' }
    }
    const lines = statusOrZones.zones.map(z =>
      `${z.zoneId}  mesh=${z.meshId}  peers=${z.peerCount} (${z.activePeerCount} online)`
    )
    return { output: lines.join('\n') }
  }

  if (subcommand === 'policy') {
    const action = positionals[0]
    const targetNodeId = positionals[1]
    if (
      (action !== 'show' && action !== 'set') || !targetNodeId || positionals.length > 2
      || !isValidMeshNodeId(targetNodeId)
    ) {
      throw new CordisXMeshCommandError(
        'Usage: `cordisx mesh policy show|set <nodeId> [--zone <zoneId>] [--direction <dir>] [--export-scopes <csv>] [--relay-membership <true|false>]`',
        { code: 'invalid-request' },
      )
    }

    if (action === 'show') {
      const viaDaemon = await tryDaemonMeshRequest<{
        readonly ok: true
        readonly nodeId: string
        readonly policy: MeshPeerLinkPolicy | null
      }>({
        managerOrigin: daemonOrigin,
        method: 'POST',
        pathname: '/api/mesh/policy',
        body: { action: 'show', nodeId: targetNodeId, ...(zoneId ? { zoneId } : {}) },
        fetchImpl,
      })
      const policy = viaDaemon.ok
        ? viaDaemon.data.policy
        : await (async () => {
          const service = createLocalService()
          try {
            const existing = await service.identityStore.load()
            if (!existing) throw new CordisXMeshCommandError('Mesh is not initialized')
            await service.init()
            return (await service.getPeerLinkPolicy(targetNodeId, zoneId)) ?? null
          } finally {
            await service.close()
          }
        })()

      if (jsonOut) {
        return { output: JSON.stringify({ ok: true, nodeId: targetNodeId, policy }, null, 2) }
      }
      if (!policy) {
        return { output: `[cordisx] No explicit MeshPeerLinkPolicy configured for ${targetNodeId}.` }
      }
      return {
        output: [
          `Peer:             ${targetNodeId}`,
          `Zone:             ${policy.zoneId}`,
          `Direction:        ${policy.controlDirection}`,
          `Export scopes:    ${policy.exportScopes.join(', ') || '(none)'}`,
          `Relay membership: ${String(policy.relayMembership)}`,
          ...(policy.maxDelegatedHops !== undefined ? [`Max hops:         ${policy.maxDelegatedHops}`] : []),
        ].join('\n'),
      }
    }

    // policy set
    if (!zoneId) {
      throw new CordisXMeshCommandError('`cordisx mesh policy set <nodeId>` requires --zone <zoneId>', {
        code: 'invalid-request',
      })
    }
    const existingPolicy = await (async () => {
      const service = createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (!existing) return undefined
        await service.init()
        return await service.getPeerLinkPolicy(targetNodeId, zoneId)
      } finally {
        await service.close()
      }
    })()
    const nextPolicy = buildCliLinkPolicy(zoneId, existingPolicy)
    const viaDaemon = await tryDaemonMeshRequest<{
      readonly ok: true
      readonly nodeId: string
      readonly policy: MeshPeerLinkPolicy
    }>({
      managerOrigin: daemonOrigin,
      method: 'POST',
      pathname: '/api/mesh/policy',
      body: { action: 'set', nodeId: targetNodeId, policy: nextPolicy },
      fetchImpl,
    })
    const saved = viaDaemon.ok
      ? viaDaemon.data.policy
      : await (async () => {
        const service = createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) throw new CordisXMeshCommandError('Mesh is not initialized')
          await service.init()
          return await service.setPeerLinkPolicy(targetNodeId, nextPolicy)
        } finally {
          await service.close()
        }
      })()

    if (jsonOut) {
      return { output: JSON.stringify({ ok: true, nodeId: targetNodeId, policy: saved }, null, 2) }
    }
    return {
      output:
        `[cordisx] Updated link policy for ${targetNodeId} (${saved.zoneId}, direction=${saved.controlDirection}, relayMembership=${saved.relayMembership})`,
    }
  }

  if (subcommand === 'status' || subcommand === 'peers') {
    if (positionals.length > 0) {
      throw new CordisXMeshCommandError(`\`cordisx mesh ${subcommand}\` does not accept positional arguments`)
    }
    const viaDaemon = !zoneId
      ? await tryDaemonMeshRequest<MeshStatusResponse>({
        managerOrigin: daemonOrigin,
        method: 'GET',
        pathname: '/api/mesh/status',
        fetchImpl,
      })
      : ({ ok: false } as const)
    const status = viaDaemon.ok
      ? viaDaemon.data
      : await (async () => {
        const service = createLocalService()
        try {
          const existing = await service.identityStore.load()
          if (!existing) {
            throw new CordisXMeshCommandError('Mesh is not initialized; run `cordisx mesh init` or `cordisx mesh join`')
          }
          await service.init()
          return await service.getStatus(zoneId)
        } finally {
          await service.close()
        }
      })()

    if (subcommand === 'peers') {
      if (jsonOut) {
        return {
          output: JSON.stringify(
            {
              ok: true,
              meshId: status.meshId,
              ...(status.zoneId ? { zoneId: status.zoneId } : {}),
              selfNodeId: status.self.nodeId,
              peers: status.peers,
              revokedNodeIds: status.revokedNodeIds,
              ...(status.peerLinkPolicies ? { peerLinkPolicies: status.peerLinkPolicies } : {}),
            },
            null,
            2,
          ),
        }
      }
      if (status.peers.length === 0) {
        return { output: `[cordisx] No paired Mesh peers (self=${status.self.nodeId}).` }
      }
      const lines = status.peers.map(peer => {
        const groupsBadge = peer.groups.length > 0 ? ` groups=${peer.groups.join(',')}` : ''
        const policy = status.peerLinkPolicies?.[peer.nodeId]
        const zoneBadge = policy
          ? ` zone=${policy.zoneId}(${policy.controlDirection})`
          : (peer.zoneId ? ` zone=${peer.zoneId}` : '')
        const url = peer.endpoints[0]?.url ?? '-'
        return `${peer.nodeId}  ${peer.displayName}  [${peer.health}]${zoneBadge}${groupsBadge}  sessions=${peer.activeSessionCount}  endpoint=${url}`
      })
      return { output: lines.join('\n') }
    }

    if (jsonOut) {
      return { output: JSON.stringify(status, null, 2) }
    }
    const onlineCount = status.peers.filter(p => p.health !== 'offline').length
    return {
      output: [
        `Mesh: ${status.meshId}${status.zoneId ? ` (${status.zoneId})` : ''}`,
        `Self: ${status.self.nodeId} (${status.self.displayName}) [${status.self.health}]`,
        ...(status.zones && status.zones.length > 0 ? [`Zones: ${status.zones.map(z => z.zoneId).join(', ')}`] : []),
        `Peers: ${status.peers.length} total (${onlineCount} online, ${status.peers.length - onlineCount} offline)`,
        `Revoked: ${status.revokedNodeIds.length}`,
      ].join('\n'),
    }
  }

  // revoke
  const targetNodeId = positionals[0]
  if (!targetNodeId || positionals.length > 1 || !isValidMeshNodeId(targetNodeId)) {
    throw new CordisXMeshCommandError('`cordisx mesh revoke <nodeId>` requires a valid node_<24hex> identifier')
  }
  const effectiveReason = reason?.trim() || 'Revoked via CLI'
  const viaDaemon = await tryDaemonMeshRequest<{
    readonly ok: true
    readonly revocation: PeerRevocationRecord
  }>({
    managerOrigin: daemonOrigin,
    method: 'POST',
    pathname: '/api/mesh/revoke',
    body: { nodeId: targetNodeId, reason: effectiveReason, ...(zoneId ? { zoneId } : {}) },
    fetchImpl,
  })
  const revocation = viaDaemon.ok
    ? viaDaemon.data.revocation
    : await (async () => {
      const service = createLocalService()
      try {
        const existing = await service.identityStore.load()
        if (!existing) {
          throw new CordisXMeshCommandError('Mesh is not initialized')
        }
        await service.init()
        return await service.revokePeer({
          nodeId: targetNodeId,
          reason: effectiveReason,
          ...(zoneId ? { zoneId } : {}),
        })
      } finally {
        await service.close()
      }
    })()

  if (jsonOut) {
    return { output: JSON.stringify({ ok: true, revocation }, null, 2) }
  }
  return {
    output: `[cordisx] Revoked peer ${revocation.revokedNodeId} (revocationId=${revocation.revocationId.slice(0, 16)})`,
  }
}

export async function runMeshCommand(
  argv: readonly string[],
  runtime: CordisXCliRuntime = {},
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  const jsonRequested = argv.includes('--json')
  try {
    const result = await executeMeshCommand(argv, {
      ...(runtime.env ? { env: runtime.env } : {}),
      ...(runtime.homedir ? { homedir: runtime.homedir } : {}),
    })
    stdout(result.output)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof CordisXMeshCommandError ? error.code : 'mesh-command-failed'
    if (jsonRequested) {
      stdout(JSON.stringify({ ok: false, error: { code, message } }, null, 2))
      throw new CordisXMeshCommandError(message, { code, reported: true })
    }
    throw error
  }
}
