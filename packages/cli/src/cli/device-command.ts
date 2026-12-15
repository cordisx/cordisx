import { resolveHomeConfigPath } from '../config/home-config.js'
import {
  CAPABILITY_ACCESS_LEVELS,
  type CapabilityAccessLevel,
  isValidCapabilityAccessLevel,
  isValidCapabilityId,
} from '../mesh/capabilities.js'
import type {
  MeshCapabilityPolicyUpdateResponse,
  MeshNodeCapabilitiesResponse,
} from '../mesh/http-routes-capabilities.js'
import { MeshNodeService } from '../mesh/node-service.js'
import {
  isValidMeshNodeId,
  isValidMeshZoneId,
  type MeshAdvertisedCapabilitySummary,
  type MeshAdvertisedDeviceEndpoint,
  type MeshNodeHealth,
} from '../mesh/protocol-v1.js'
import {
  discoverSshMeshCandidates,
  enableSshDiscoveredMeshHost,
  type EnableSshHostResult,
  formatSshDiscoveryCliOutput,
  isSafeSshHostAlias,
  type SshDiscoveryResponse,
  type SshProbeRunner,
} from '../mesh/ssh-discovery.js'
import {
  inferMeshDeviceClass,
  isValidMeshDeviceClass,
  isValidMeshDeviceKind,
  type MeshDeviceClass,
  type MeshDeviceKind,
  normalizeMeshControlDirectionAlias,
} from '../mesh/topology-types.js'
import { createManagerApiClient, type ManagerApiClientOptions, ManagerApiHttpError } from '../pane-control/index.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { rootFromConfigPath } from './run-support.js'

export const DEVICE_COMMAND_HELP = `Usage:
  cordisx device list [--kind <kind>] [--class physical|abstract] [--zone <zoneId>] [--manager <url>] [--api-key <key>] [--json]
  cordisx device discover-ssh [--manager <url>] [--api-key <key>] [--json]
  cordisx device connect-ssh <hostAlias> [--zone <zoneId>] [--device <kind>] [--direction <dir>] [--export-scopes <csv>] [--manager <url>] [--api-key <key>] [--json]
  cordisx device enable-capability <nodeId|self> <capabilityId> --level <disabled|view-only|comment-inspect|interact|full-control> [--zone <zoneId>] [--via <nodeId>] [--require-approval] [--manager <url>] [--api-key <key>] [--json]

Discover, inspect, connect, and configure physical & abstract CordisX Mesh devices.`

export class CordisXDeviceCommandError extends Error {
  readonly code: string
  readonly reported: boolean
  readonly exitCode: number

  constructor(
    message: string,
    options: { readonly code?: string; readonly reported?: boolean; readonly exitCode?: number } = {},
  ) {
    super(message)
    this.name = 'CordisXDeviceCommandError'
    this.code = options.code ?? 'device-command-failed'
    this.reported = options.reported ?? false
    this.exitCode = options.exitCode ?? 1
  }
}

export interface UnifiedDeviceCapabilitySummary {
  readonly id: string
  readonly kind: string
  readonly label?: string
  readonly available: boolean
  readonly accessLevel?: CapabilityAccessLevel
  readonly actions?: readonly string[]
}

export interface UnifiedMeshDeviceEntry {
  readonly id: string
  readonly nodeId: string
  readonly parentNodeId?: string
  readonly displayName: string
  readonly kind: string
  readonly deviceClass: MeshDeviceClass
  readonly isSelf: boolean
  readonly health: MeshNodeHealth
  readonly carrier?: string
  readonly zoneIds: readonly string[]
  readonly capabilities: readonly UnifiedDeviceCapabilitySummary[]
  readonly capabilityIds: readonly string[]
  readonly defaultAccessLevel?: CapabilityAccessLevel
}

export interface DeviceListResult {
  readonly ok: true
  readonly total: number
  readonly physicalCount: number
  readonly abstractCount: number
  readonly devices: readonly UnifiedMeshDeviceEntry[]
}

export interface ExecuteDeviceCommandOptions extends ManagerApiClientOptions {
  readonly sshConfigPath?: string
  readonly runSshProbe?: SshProbeRunner
}

interface RawMeshNodeRecord {
  readonly nodeId: string
  readonly displayName?: string
  readonly deviceKind?: MeshDeviceKind
  readonly deviceClass?: MeshDeviceClass
  readonly health?: MeshNodeHealth
  readonly isSelf?: boolean
  readonly zoneIds?: readonly string[]
  readonly capabilities?:
    | readonly MeshAdvertisedCapabilitySummary[]
    | {
      readonly os?: string
      readonly deviceCapabilities?: readonly MeshAdvertisedCapabilitySummary[]
      readonly deviceEndpoints?: readonly MeshAdvertisedDeviceEndpoint[]
    }
  readonly deviceEndpoints?: readonly MeshAdvertisedDeviceEndpoint[]
}

interface MeshNodesApiResponse {
  readonly ok?: boolean
  readonly self?: RawMeshNodeRecord
  readonly peers?: readonly RawMeshNodeRecord[]
  readonly nodes?: readonly RawMeshNodeRecord[]
}

function nextArgValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new CordisXDeviceCommandError(`Missing value for ${flag}`, { code: 'invalid-request' })
  }
  return value
}

function resolveMeshHomeDir(options: ExecuteDeviceCommandOptions): string {
  if (options.homeDir) return options.homeDir
  return rootFromConfigPath(
    resolveHomeConfigPath({
      env: options.env ?? process.env,
      ...(options.homedir === undefined ? {} : { homedir: options.homedir }),
    }),
  )
}

function buildUnifiedDeviceInventory(
  nodes: readonly RawMeshNodeRecord[],
  selfCapabilities?: MeshNodeCapabilitiesResponse,
): readonly UnifiedMeshDeviceEntry[] {
  const entries: UnifiedMeshDeviceEntry[] = []
  const seenAbstractIds = new Set<string>()
  const selfCapMap = new Map(
    (selfCapabilities?.capabilities ?? []).map(entry => [entry.descriptor.id, entry] as const),
  )

  for (const node of nodes) {
    const rawCaps = node.capabilities
    const isCapArray = Array.isArray(rawCaps)
    const advertisedCaps: readonly MeshAdvertisedCapabilitySummary[] = isCapArray
      ? (rawCaps as readonly MeshAdvertisedCapabilitySummary[])
      : ((rawCaps as { readonly deviceCapabilities?: readonly MeshAdvertisedCapabilitySummary[] } | undefined)
        ?.deviceCapabilities ?? [])
    const nodeEndpoints: readonly MeshAdvertisedDeviceEndpoint[] = node.deviceEndpoints
      ?? (!isCapArray
        ? (rawCaps as { readonly deviceEndpoints?: readonly MeshAdvertisedDeviceEndpoint[] } | undefined)
          ?.deviceEndpoints
        : undefined)
      ?? []
    const kind = node.deviceKind ?? 'desktop'
    const deviceClass = node.deviceClass ?? inferMeshDeviceClass(kind)
    const caps: UnifiedDeviceCapabilitySummary[] = node.isSelf && selfCapMap.size > 0
      ? [...selfCapMap.values()].map(entry => ({
        id: entry.descriptor.id,
        kind: entry.descriptor.kind,
        label: entry.descriptor.label,
        available: entry.descriptor.available,
        accessLevel: entry.effectiveAccessLevel,
        actions: entry.descriptor.actions,
      }))
      : advertisedCaps.map((cap: MeshAdvertisedCapabilitySummary) => ({
        id: cap.id,
        kind: cap.kind,
        ...(cap.label ? { label: cap.label } : {}),
        available: cap.available,
        ...(cap.accessLevel ? { accessLevel: cap.accessLevel } : {}),
        ...(cap.actions ? { actions: cap.actions } : {}),
      }))

    entries.push({
      id: node.nodeId,
      nodeId: node.nodeId,
      displayName: node.displayName ?? node.nodeId,
      kind,
      deviceClass,
      isSelf: node.isSelf === true,
      health: node.health ?? (node.isSelf ? 'healthy' : 'offline'),
      zoneIds: node.zoneIds ?? [],
      capabilities: caps,
      capabilityIds: caps.map(c => c.id),
    })

    const endpoints: readonly MeshAdvertisedDeviceEndpoint[] = node.isSelf && selfCapabilities?.deviceEndpoints?.length
      ? selfCapabilities.deviceEndpoints
      : nodeEndpoints
    for (const ep of endpoints) {
      const abstractKey = `${node.nodeId}:${ep.id}`
      if (seenAbstractIds.has(abstractKey)) continue
      seenAbstractIds.add(abstractKey)
      const capIds: readonly string[] = ep.capabilityIds ?? (ep.capabilityId ? [ep.capabilityId] : [])
      entries.push({
        id: ep.id,
        nodeId: node.nodeId,
        parentNodeId: node.nodeId,
        displayName: ep.displayName,
        kind: ep.kind,
        deviceClass: ep.deviceClass ?? inferMeshDeviceClass(ep.kind),
        isSelf: node.isSelf === true,
        health: ep.health ?? 'healthy',
        carrier: ep.carrier,
        zoneIds: node.zoneIds ?? [],
        capabilities: capIds.map((capId: string) => {
          const matched = caps.find(c => c.id === capId)
          return matched ?? {
            id: capId,
            kind: ep.kind,
            available: ep.health !== 'offline',
          }
        }),
        capabilityIds: capIds,
      })
    }
  }
  return entries
}

function formatDeviceListText(result: DeviceListResult): string {
  const lines = [
    `Mesh devices (${result.total} total: ${result.physicalCount} physical, ${result.abstractCount} abstract):`,
  ]
  if (result.devices.length === 0) {
    lines.push('  (no devices found)')
    return lines.join('\n')
  }
  for (const dev of result.devices) {
    const selfTag = dev.isSelf ? ' [self]' : ''
    const parent = dev.parentNodeId ? ` host=${dev.parentNodeId}` : ''
    const carrier = dev.carrier ? ` carrier=${dev.carrier}` : ''
    const caps = dev.capabilities.length > 0
      ? ` caps=[${dev.capabilities.map(c => `${c.id}:${c.accessLevel ?? (c.available ? 'ready' : 'off')}`).join(', ')}]`
      : ''
    lines.push(
      `  - ${dev.id} | ${dev.displayName}${selfTag} | ${dev.deviceClass}/${dev.kind} | ${dev.health}${carrier}${parent}${caps}`,
    )
  }
  return lines.join('\n')
}

export async function executeDeviceCommand(
  argv: readonly string[],
  options: ExecuteDeviceCommandOptions = {},
): Promise<{ readonly output: string }> {
  const env = options.env ?? process.env
  const subcommand = argv[0]

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { output: DEVICE_COMMAND_HELP }
  }

  const validSubcommands = new Set(['list', 'discover-ssh', 'connect-ssh', 'enable-capability'])
  if (!validSubcommands.has(subcommand)) {
    throw new CordisXDeviceCommandError(
      `Unknown device subcommand: "${subcommand}" (expected list, discover-ssh, connect-ssh, or enable-capability)`,
      { code: 'invalid-request' },
    )
  }

  let jsonOut = false
  let kindFilter: string | undefined
  let classFilter: MeshDeviceClass | undefined
  let zoneFlag: string | undefined
  let viaFlag: string | undefined
  let levelFlag: string | undefined
  let deviceKindFlag: string | undefined
  let directionFlag: string | undefined
  let exportScopesCsv: string | undefined
  let requireApproval = false
  let managerOrigin = options.managerOrigin
  let apiKey = options.apiKey
  let cordisxProfileId = options.profileId
  const positionals: string[] = []

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      return { output: DEVICE_COMMAND_HELP }
    }
    if (arg === '--json') {
      jsonOut = true
    } else if (arg === '--require-approval') {
      requireApproval = true
    } else if (arg === '--kind') {
      kindFilter = nextArgValue(argv, i, '--kind').trim().toLowerCase()
      i += 1
    } else if (arg === '--class') {
      const raw = nextArgValue(argv, i, '--class').trim().toLowerCase()
      if (!isValidMeshDeviceClass(raw)) {
        throw new CordisXDeviceCommandError(
          `Invalid --class "${raw}" (expected "physical" or "abstract")`,
          { code: 'invalid-request' },
        )
      }
      classFilter = raw
      i += 1
    } else if (arg === '--zone') {
      zoneFlag = nextArgValue(argv, i, '--zone')
      i += 1
    } else if (arg === '--via') {
      viaFlag = nextArgValue(argv, i, '--via')
      i += 1
    } else if (arg === '--level') {
      levelFlag = nextArgValue(argv, i, '--level')
      i += 1
    } else if (arg === '--device') {
      deviceKindFlag = nextArgValue(argv, i, '--device')
      i += 1
    } else if (arg === '--direction') {
      directionFlag = nextArgValue(argv, i, '--direction')
      i += 1
    } else if (arg === '--export-scopes') {
      exportScopesCsv = nextArgValue(argv, i, '--export-scopes')
      i += 1
    } else if (arg === '--profile' || arg === '--cordisx-profile') {
      cordisxProfileId = nextArgValue(argv, i, arg)
      i += 1
    } else if (arg === '--manager' || arg === '--endpoint') {
      managerOrigin = nextArgValue(argv, i, arg)
      i += 1
    } else if (arg === '--api-key') {
      apiKey = nextArgValue(argv, i, '--api-key')
      i += 1
    } else if (arg.startsWith('--')) {
      throw new CordisXDeviceCommandError(`Unknown option: ${arg}`, { code: 'invalid-request' })
    } else {
      positionals.push(arg)
    }
  }

  if (zoneFlag !== undefined && !isValidMeshZoneId(zoneFlag)) {
    throw new CordisXDeviceCommandError(`Invalid --zone "${zoneFlag}"`, { code: 'invalid-request' })
  }
  if (viaFlag !== undefined && !isValidMeshNodeId(viaFlag)) {
    throw new CordisXDeviceCommandError(`Invalid --via "${viaFlag}"`, { code: 'invalid-request' })
  }
  if (deviceKindFlag !== undefined && !isValidMeshDeviceKind(deviceKindFlag)) {
    throw new CordisXDeviceCommandError(`Invalid --device "${deviceKindFlag}"`, { code: 'invalid-request' })
  }
  const normalizedDirection = directionFlag !== undefined
    ? normalizeMeshControlDirectionAlias(directionFlag)
    : undefined
  if (directionFlag !== undefined && !normalizedDirection) {
    throw new CordisXDeviceCommandError(`Invalid --direction "${directionFlag}"`, { code: 'invalid-request' })
  }

  const client = await createManagerApiClient({
    ...options,
    env,
    ...(cordisxProfileId !== undefined ? { profileId: cordisxProfileId } : {}),
    ...(managerOrigin !== undefined ? { managerOrigin } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  })

  try {
    if (subcommand === 'list') {
      const nodesResp = await client.request<MeshNodesApiResponse>({
        method: 'GET',
        pathname: '/api/mesh/nodes',
      })
      const rawNodes: readonly RawMeshNodeRecord[] = Array.isArray(nodesResp.nodes)
        ? nodesResp.nodes
        : [
          ...(nodesResp.self ? [{ ...nodesResp.self, isSelf: true }] : []),
          ...(nodesResp.peers ?? []).map(p => ({ ...p, isSelf: false })),
        ]
      const selfCaps = await client.request<MeshNodeCapabilitiesResponse>({
        method: 'GET',
        pathname: '/api/mesh/capabilities',
      }).catch(() => undefined)

      let devices = buildUnifiedDeviceInventory(rawNodes, selfCaps)
      if (kindFilter) {
        devices = devices.filter(d => d.kind.toLowerCase() === kindFilter)
      }
      if (classFilter) {
        devices = devices.filter(d => d.deviceClass === classFilter)
      }
      if (zoneFlag) {
        devices = devices.filter(d => d.zoneIds.includes(zoneFlag!))
      }
      const result: DeviceListResult = {
        ok: true,
        total: devices.length,
        physicalCount: devices.filter(d => d.deviceClass === 'physical').length,
        abstractCount: devices.filter(d => d.deviceClass === 'abstract').length,
        devices,
      }
      return { output: jsonOut ? JSON.stringify(result, null, 2) : formatDeviceListText(result) }
    }

    if (subcommand === 'discover-ssh') {
      if (positionals.length > 0) {
        throw new CordisXDeviceCommandError('`cordisx device discover-ssh` does not accept positional arguments', {
          code: 'invalid-request',
        })
      }
      let discovered: SshDiscoveryResponse
      if (!options.sshConfigPath && !options.runSshProbe) {
        try {
          discovered = await client.request<SshDiscoveryResponse>({
            method: 'GET',
            pathname: '/api/mesh/discovery/ssh?refresh=1',
          })
        } catch (error) {
          if (error instanceof ManagerApiHttpError && error.code === 'MANAGER_UNREACHABLE') {
            discovered = await discoverSshMeshCandidates({
              ...(options.homedir ? { homeDir: options.homedir } : {}),
              forceRefresh: true,
            })
          } else {
            throw error
          }
        }
      } else {
        const service = new MeshNodeService({
          homeDir: resolveMeshHomeDir(options),
          ...(options.fetch ? { fetch: options.fetch } : {}),
        })
        try {
          const existing = await service.identityStore.load()
          if (existing) await service.init()
          discovered = await discoverSshMeshCandidates({
            ...(existing ? { service } : {}),
            ...(options.homedir ? { homeDir: options.homedir } : {}),
            ...(options.sshConfigPath ? { sshConfigPath: options.sshConfigPath } : {}),
            ...(options.runSshProbe ? { runSshProbe: options.runSshProbe } : {}),
            forceRefresh: true,
          })
        } finally {
          await service.close()
        }
      }
      return { output: jsonOut ? JSON.stringify(discovered, null, 2) : formatSshDiscoveryCliOutput(discovered) }
    }

    if (subcommand === 'connect-ssh') {
      const hostAlias = positionals[0]
      if (!hostAlias) {
        throw new CordisXDeviceCommandError('`cordisx device connect-ssh <hostAlias>` requires an SSH host alias', {
          code: 'invalid-request',
        })
      }
      if (!isSafeSshHostAlias(hostAlias)) {
        throw new CordisXDeviceCommandError(`Invalid SSH host alias "${hostAlias}"`, { code: 'invalid-host-alias' })
      }
      const exportScopes = exportScopesCsv
        ? [...new Set(exportScopesCsv.split(',').map(s => s.trim()).filter(Boolean))]
        : undefined
      let enabled: EnableSshHostResult
      if (!options.sshConfigPath && !options.runSshProbe) {
        enabled = await client.request<EnableSshHostResult>({
          method: 'POST',
          pathname: '/api/mesh/discovery/ssh/enable',
          body: {
            hostAlias,
            ...(zoneFlag ? { zoneId: zoneFlag } : {}),
            ...(deviceKindFlag ? { deviceKind: deviceKindFlag } : {}),
            ...(normalizedDirection ? { controlDirection: normalizedDirection } : {}),
            ...(exportScopes && exportScopes.length > 0 ? { exportScopes } : {}),
          },
        })
      } else {
        const service = new MeshNodeService({
          homeDir: resolveMeshHomeDir(options),
          ...(options.fetch ? { fetch: options.fetch } : {}),
        })
        try {
          await service.init()
          enabled = await enableSshDiscoveredMeshHost({
            service,
            hostAlias,
            ...(zoneFlag ? { zoneId: zoneFlag } : {}),
            ...(deviceKindFlag ? { deviceKind: deviceKindFlag as MeshDeviceKind } : {}),
            ...(normalizedDirection ? { controlDirection: normalizedDirection } : {}),
            ...(exportScopes && exportScopes.length > 0 ? { exportScopes } : {}),
            ...(options.homedir ? { homeDir: options.homedir } : {}),
            ...(options.sshConfigPath ? { sshConfigPath: options.sshConfigPath } : {}),
            ...(options.runSshProbe ? { runSshProbe: options.runSshProbe } : {}),
          })
        } finally {
          await service.close()
        }
      }
      if (jsonOut) return { output: JSON.stringify(enabled, null, 2) }
      const peerId = enabled.node?.nodeId ?? 'unknown'
      const zone = enabled.zoneId ?? 'default'
      return {
        output: `[device] connected verified SSH CordisX node "${hostAlias}" -> ${peerId} (zone=${zone})`,
      }
    }

    // subcommand === 'enable-capability'
    const targetNodeId = positionals[0]
    const capabilityId = positionals[1]
    if (!targetNodeId || !capabilityId) {
      throw new CordisXDeviceCommandError(
        'Usage: `cordisx device enable-capability <nodeId|self> <capabilityId> --level <view-only|comment-inspect|interact|full-control|disabled>`',
        { code: 'invalid-request' },
      )
    }
    if (targetNodeId !== 'self' && targetNodeId !== 'local' && !isValidMeshNodeId(targetNodeId)) {
      throw new CordisXDeviceCommandError(
        `Invalid nodeId "${targetNodeId}" (expected "self" or node_<24hex>)`,
        { code: 'invalid-request' },
      )
    }
    if (!isValidCapabilityId(capabilityId)) {
      throw new CordisXDeviceCommandError(`Invalid capabilityId "${capabilityId}"`, { code: 'invalid-request' })
    }
    if (!levelFlag || !isValidCapabilityAccessLevel(levelFlag)) {
      throw new CordisXDeviceCommandError(
        `Invalid or missing --level (expected one of: ${CAPABILITY_ACCESS_LEVELS.join(', ')})`,
        { code: 'invalid-request' },
      )
    }
    const normalizedNodeId = targetNodeId === 'local' ? 'self' : targetNodeId
    const updated = await client.request<MeshCapabilityPolicyUpdateResponse>({
      method: 'PUT',
      pathname: `/api/mesh/nodes/${encodeURIComponent(normalizedNodeId)}/capabilities/${
        encodeURIComponent(capabilityId)
      }/policy`,
      body: {
        ...(zoneFlag ? { zoneId: zoneFlag } : {}),
        ...(viaFlag ? { viaNodeId: viaFlag } : {}),
        policy: {
          enabled: levelFlag !== 'disabled',
          accessLevel: levelFlag,
          ...(requireApproval ? { requireApproval: true } : {}),
        },
      },
    })
    return {
      output: jsonOut
        ? JSON.stringify(updated, null, 2)
        : `[device] updated capability ${updated.capabilityId} on ${updated.nodeId} -> accessLevel=${updated.effectiveAccessLevel}`,
    }
  } catch (error) {
    if (error instanceof CordisXDeviceCommandError) throw error
    if (error instanceof ManagerApiHttpError) {
      throw new CordisXDeviceCommandError(error.message, { code: error.code })
    }
    throw new CordisXDeviceCommandError(error instanceof Error ? error.message : String(error))
  }
}

export async function runDeviceCommand(
  argv: readonly string[],
  runtime: CordisXCliRuntime = {},
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  const jsonOut = argv.includes('--json')
  try {
    const result = await executeDeviceCommand(argv, {
      ...(runtime.env !== undefined ? { env: runtime.env } : {}),
      ...(runtime.homedir !== undefined ? { homedir: runtime.homedir } : {}),
    })
    stdout(result.output)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof CordisXDeviceCommandError ? error.code : 'device-command-failed'
    if (jsonOut) {
      stdout(JSON.stringify({ ok: false, error: { code, message } }))
    } else {
      console.error(`[cordisx device] ${message}`)
    }
    throw new CordisXDeviceCommandError(message, { code, reported: true })
  }
}
