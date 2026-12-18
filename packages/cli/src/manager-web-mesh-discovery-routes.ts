import type { ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from './cli/manager-auth-principal.js'
import type { FetchLike } from './mesh/http-client.js'
import { writeMeshJson } from './mesh/http-routes-support.js'
import type { MeshNodeService } from './mesh/node-service.js'
import {
  isValidMeshNodeId,
  isValidMeshZoneId,
  MESH_SCHEMA_VERSION,
  type MeshControlDirection,
  type MeshZoneId,
} from './mesh/protocol-v1.js'
import {
  clearSshDiscoveryCache,
  discoverSshMeshCandidates,
  enableSshDiscoveredMeshHost,
  type HttpMeshPortProbeRunner,
  isSafeSshHostAlias,
  MeshSshDiscoverySettingsStore,
  parseSshIgnoredHostsInput,
  parseSshProbePortsInput,
  parseSshProbeTimeoutMsInput,
  type RemoteSshInviteRunner,
  SshDiscoveryError,
  type SshDiscoverySettingsPatch,
  type SshProbeRunner,
} from './mesh/ssh-discovery.js'
import {
  isValidMeshDeviceKind,
  type MeshDeviceKind,
  normalizeMeshControlDirectionAlias,
} from './mesh/topology-types.js'

export interface MeshDiscoveryRouteDependencies {
  readonly homeDir?: string
  readonly sshConfigPath?: string
  readonly probePorts?: readonly number[]
  readonly connectTimeoutSec?: number
  readonly timeoutMs?: number
  readonly httpProbeTimeoutMs?: number
  readonly maxConcurrency?: number
  readonly cacheTtlMs?: number
  readonly now?: () => number
  readonly fetch?: FetchLike
  readonly runSshProbe?: SshProbeRunner
  readonly probeHttpPort?: HttpMeshPortProbeRunner
  readonly runSshInvite?: RemoteSshInviteRunner
}

function parseOptionalZoneId(raw: unknown): MeshZoneId | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw new SshDiscoveryError('Invalid zoneId', 'INVALID_ZONE', 400)
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!isValidMeshZoneId(trimmed)) throw new SshDiscoveryError(`Invalid zoneId "${trimmed}"`, 'INVALID_ZONE', 400)
  return trimmed
}

function parseOptionalDeviceKind(raw: unknown): MeshDeviceKind | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (!isValidMeshDeviceKind(raw)) {
    throw new SshDiscoveryError(`Invalid deviceKind "${String(raw)}"`, 'INVALID_DEVICE_KIND', 400)
  }
  return raw
}

function parseOptionalDirection(raw: unknown): MeshControlDirection | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const normalized = normalizeMeshControlDirectionAlias(raw)
  if (!normalized) {
    throw new SshDiscoveryError(`Invalid controlDirection "${String(raw)}"`, 'INVALID_DIRECTION', 400)
  }
  return normalized
}

function parseOptionalScopes(raw: unknown): readonly string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((s): s is string => typeof s === 'string').map(s => s.trim()).filter(Boolean))]
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))]
  }
  return undefined
}

function parseOptionalServicePort(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw.trim(), 10) : Number.NaN
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new SshDiscoveryError(`Invalid servicePort "${String(raw)}"`, 'INVALID_SERVICE_PORT', 400)
  }
  return parsed
}

function parseOptionalRemoteNodeId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !isValidMeshNodeId(raw.trim())) {
    throw new SshDiscoveryError(`Invalid remoteNodeId "${String(raw)}"`, 'INVALID_NODE_ID', 400)
  }
  return raw.trim()
}

function parseOptionalCordisxHome(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') {
    throw new SshDiscoveryError('Invalid cordisxHome', 'INVALID_REQUEST', 400)
  }
  const trimmed = raw.trim()
  if (!trimmed || /[\u0000\r\n]/u.test(trimmed)) {
    throw new SshDiscoveryError('Invalid cordisxHome', 'INVALID_REQUEST', 400)
  }
  return trimmed
}

interface ParsedEnableTarget {
  readonly hostAlias: string
  readonly servicePort?: number
  readonly remoteNodeId?: string
  readonly cordisxHome?: string
}

function parseBatchTargets(rawTargets: unknown): readonly ParsedEnableTarget[] {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0 || rawTargets.length > 32) {
    throw new SshDiscoveryError('targets must contain between 1 and 32 entries', 'INVALID_REQUEST', 400)
  }
  const targets: ParsedEnableTarget[] = []
  const seen = new Set<string>()
  for (const item of rawTargets) {
    if (!item || typeof item !== 'object') {
      throw new SshDiscoveryError('Invalid target entry', 'INVALID_REQUEST', 400)
    }
    const obj = item as Record<string, unknown>
    const hostAlias = typeof obj.hostAlias === 'string'
      ? obj.hostAlias
      : typeof obj.sshHostAlias === 'string'
      ? obj.sshHostAlias
      : ''
    if (!isSafeSshHostAlias(hostAlias)) {
      throw new SshDiscoveryError(`Invalid SSH host alias "${String(hostAlias)}"`, 'INVALID_HOST_ALIAS', 400)
    }
    const servicePort = parseOptionalServicePort(obj.servicePort)
    const remoteNodeId = parseOptionalRemoteNodeId(obj.remoteNodeId)
    const cordisxHome = parseOptionalCordisxHome(obj.cordisxHome)
    const dedupeKey = `${hostAlias}:${servicePort ?? ''}:${remoteNodeId ?? ''}:${cordisxHome ?? ''}`
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey)
      targets.push({
        hostAlias,
        ...(servicePort !== undefined ? { servicePort } : {}),
        ...(remoteNodeId ? { remoteNodeId } : {}),
        ...(cordisxHome ? { cordisxHome } : {}),
      })
    }
  }
  return targets
}

/**
 * Authenticated HTTP routes for Mesh `~/.ssh/config` auto-discovery & fail-closed enablement:
 *   - `GET  /api/mesh/discovery/ssh`
 *   - `GET  /api/mesh/discovery/ssh/settings`
 *   - `PUT  /api/mesh/discovery/ssh/settings`
 *   - `POST /api/mesh/discovery/ssh/enable`
 *
 * Strictly RBAC-gated (`host.mesh.manage || host.settings.platform`, or owner/admin principal).
 */
export async function handleMeshDiscoveryLocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly searchParams?: URLSearchParams
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly canManageMesh?: boolean
  readonly response: ServerResponse
  readonly service: MeshNodeService
  readonly discoveryDeps?: MeshDiscoveryRouteDependencies
}): Promise<boolean> {
  const { method, pathname, searchParams, body, principal, response, service, discoveryDeps } = input

  if (pathname !== '/api/mesh/discovery' && !pathname.startsWith('/api/mesh/discovery/')) {
    return false
  }

  if (isGuestPrincipal(principal)) {
    writeMeshJson(response, 403, { ok: false, error: 'FORBIDDEN' })
    return true
  }

  const authorized = input.canManageMesh ?? (isAdminPrincipal(principal) || principal.role === 'admin')
  if (!authorized) {
    writeMeshJson(response, 403, {
      ok: false,
      error: 'FORBIDDEN',
      requiredScope: 'host.mesh.manage',
      message: 'Permission host.mesh.manage or host.settings.platform is required',
    })
    return true
  }

  const settingsStore = new MeshSshDiscoverySettingsStore(service.identityStore.homeDir)

  if (pathname === '/api/mesh/discovery/ssh/settings' && method === 'GET') {
    const settings = await settingsStore.load()
    writeMeshJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      probePorts: settings.probePorts,
      enableCustomPortProbe: settings.enableCustomPortProbe,
      enableProcessDiscovery: settings.enableProcessDiscovery,
      ignoredHosts: settings.ignoredHosts,
      probeTimeoutMs: settings.probeTimeoutMs,
      ...(settings.updatedAt ? { updatedAt: settings.updatedAt } : {}),
    })
    return true
  }

  if (pathname === '/api/mesh/discovery/ssh/settings' && (method === 'PUT' || method === 'POST')) {
    const patch: {
      probePorts?: readonly number[]
      enableCustomPortProbe?: boolean
      enableProcessDiscovery?: boolean
      ignoredHosts?: readonly string[]
      probeTimeoutMs?: number
    } = {}

    if (body?.probePorts !== undefined || body?.ports !== undefined) {
      const rawPorts = body?.probePorts !== undefined ? body.probePorts : body?.ports
      const parsedPorts = parseSshProbePortsInput(rawPorts)
      if (!parsedPorts.ok) {
        writeMeshJson(response, 400, {
          ok: false,
          error: 'INVALID_PROBE_PORTS',
          message: parsedPorts.message,
        })
        return true
      }
      patch.probePorts = parsedPorts.ports
    }

    if (body?.enableCustomPortProbe !== undefined) {
      if (typeof body.enableCustomPortProbe !== 'boolean') {
        writeMeshJson(response, 400, {
          ok: false,
          error: 'INVALID_DISCOVERY_SETTINGS',
          message: 'enableCustomPortProbe must be a boolean',
        })
        return true
      }
      patch.enableCustomPortProbe = body.enableCustomPortProbe
    }

    if (body?.enableProcessDiscovery !== undefined) {
      if (typeof body.enableProcessDiscovery !== 'boolean') {
        writeMeshJson(response, 400, {
          ok: false,
          error: 'INVALID_DISCOVERY_SETTINGS',
          message: 'enableProcessDiscovery must be a boolean',
        })
        return true
      }
      patch.enableProcessDiscovery = body.enableProcessDiscovery
    }

    if (body?.ignoredHosts !== undefined) {
      const parsedHosts = parseSshIgnoredHostsInput(body.ignoredHosts)
      if (!parsedHosts.ok) {
        writeMeshJson(response, 400, {
          ok: false,
          error: 'INVALID_IGNORED_HOSTS',
          message: parsedHosts.message,
        })
        return true
      }
      patch.ignoredHosts = parsedHosts.hosts
    }

    if (body?.probeTimeoutMs !== undefined) {
      const parsedTimeout = parseSshProbeTimeoutMsInput(body.probeTimeoutMs)
      if (!parsedTimeout.ok) {
        writeMeshJson(response, 400, {
          ok: false,
          error: 'INVALID_PROBE_TIMEOUT',
          message: parsedTimeout.message,
        })
        return true
      }
      patch.probeTimeoutMs = parsedTimeout.timeoutMs
    }

    try {
      const saved = await settingsStore.save(patch as SshDiscoverySettingsPatch)
      clearSshDiscoveryCache()
      writeMeshJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        probePorts: saved.probePorts,
        enableCustomPortProbe: saved.enableCustomPortProbe,
        enableProcessDiscovery: saved.enableProcessDiscovery,
        ignoredHosts: saved.ignoredHosts,
        probeTimeoutMs: saved.probeTimeoutMs,
        ...(saved.updatedAt ? { updatedAt: saved.updatedAt } : {}),
      })
    } catch (error) {
      writeMeshJson(response, 400, {
        ok: false,
        error: 'SSH_SETTINGS_SAVE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/discovery/ssh' && method === 'GET') {
    try {
      const refreshRaw = searchParams?.get('refresh')
      const forceRefresh = refreshRaw === '1' || refreshRaw === 'true'
      const queryPortsRaw = searchParams?.get('ports')
      let probePorts: readonly number[] | undefined = discoveryDeps?.probePorts
      if (queryPortsRaw !== null && queryPortsRaw !== undefined) {
        const parsedPorts = parseSshProbePortsInput(queryPortsRaw)
        if (!parsedPorts.ok) {
          throw new SshDiscoveryError(parsedPorts.message, 'INVALID_PROBE_PORTS', 400)
        }
        probePorts = parsedPorts.ports
      }
      const result = await discoverSshMeshCandidates({
        service,
        forceRefresh,
        ...discoveryDeps,
        ...(probePorts !== undefined ? { probePorts } : {}),
      })
      writeMeshJson(response, 200, result)
    } catch (error) {
      const statusCode = error instanceof SshDiscoveryError ? error.statusCode : 500
      writeMeshJson(response, statusCode, {
        ok: false,
        error: error instanceof SshDiscoveryError ? error.code : 'SSH_DISCOVERY_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/discovery/ssh/enable' && method === 'POST') {
    try {
      const zoneId = parseOptionalZoneId(body?.zoneId)
      const deviceKind = parseOptionalDeviceKind(body?.deviceKind ?? body?.device)
      const controlDirection = parseOptionalDirection(body?.controlDirection ?? body?.direction)
      const relayMembership = typeof body?.relayMembership === 'boolean' ? body.relayMembership : undefined
      const exportScopes = parseOptionalScopes(body?.exportScopes)

      // Support batch targets (`targets: [{ hostAlias, servicePort?, remoteNodeId?, cordisxHome? }]`)
      // as well as legacy `hostAliases: string[]`.
      const rawTargets = Array.isArray(body?.targets) ? body.targets : undefined
      const rawBatch = Array.isArray(body?.hostAliases) ? body.hostAliases : undefined
      if (rawTargets !== undefined || rawBatch !== undefined) {
        const targets: readonly ParsedEnableTarget[] = rawTargets !== undefined
          ? parseBatchTargets(rawTargets)
          : (() => {
            if (rawBatch!.length === 0 || rawBatch!.length > 32) {
              throw new SshDiscoveryError('hostAliases must contain between 1 and 32 entries', 'INVALID_REQUEST', 400)
            }
            const aliases: string[] = []
            for (const item of rawBatch!) {
              if (!isSafeSshHostAlias(item)) {
                throw new SshDiscoveryError(`Invalid SSH host alias "${String(item)}"`, 'INVALID_HOST_ALIAS', 400)
              }
              if (!aliases.includes(item)) aliases.push(item)
            }
            return aliases.map(hostAlias => ({ hostAlias }))
          })()

        const results = []
        let latestTopology
        for (const target of targets) {
          const enabled = await enableSshDiscoveredMeshHost({
            service,
            hostAlias: target.hostAlias,
            ...(target.servicePort !== undefined ? { servicePort: target.servicePort } : {}),
            ...(target.remoteNodeId ? { remoteNodeId: target.remoteNodeId } : {}),
            ...(target.cordisxHome ? { cordisxHome: target.cordisxHome } : {}),
            ...(zoneId ? { zoneId } : {}),
            ...(deviceKind ? { deviceKind } : {}),
            ...(controlDirection ? { controlDirection } : {}),
            ...(relayMembership !== undefined ? { relayMembership } : {}),
            ...(exportScopes ? { exportScopes } : {}),
            ...discoveryDeps,
          })
          latestTopology = enabled.topology
          results.push(enabled)
        }
        writeMeshJson(response, 200, {
          schemaVersion: MESH_SCHEMA_VERSION,
          ok: true,
          enabled: results.map(({ topology: _ignored, ...rest }) => rest),
          ...(latestTopology ? { topology: latestTopology } : {}),
        })
        return true
      }

      const hostAlias = typeof body?.hostAlias === 'string'
        ? body.hostAlias
        : typeof body?.sshHostAlias === 'string'
        ? body.sshHostAlias
        : ''
      if (!isSafeSshHostAlias(hostAlias)) {
        throw new SshDiscoveryError(
          hostAlias ? `Invalid SSH host alias "${hostAlias}"` : 'hostAlias is required',
          'INVALID_HOST_ALIAS',
          400,
        )
      }
      const servicePort = parseOptionalServicePort(body?.servicePort)
      const remoteNodeId = parseOptionalRemoteNodeId(body?.remoteNodeId)
      const cordisxHome = parseOptionalCordisxHome(body?.cordisxHome)

      const enabled = await enableSshDiscoveredMeshHost({
        service,
        hostAlias,
        ...(servicePort !== undefined ? { servicePort } : {}),
        ...(remoteNodeId ? { remoteNodeId } : {}),
        ...(cordisxHome ? { cordisxHome } : {}),
        ...(zoneId ? { zoneId } : {}),
        ...(deviceKind ? { deviceKind } : {}),
        ...(controlDirection ? { controlDirection } : {}),
        ...(relayMembership !== undefined ? { relayMembership } : {}),
        ...(exportScopes ? { exportScopes } : {}),
        ...discoveryDeps,
      })
      writeMeshJson(response, 200, enabled)
    } catch (error) {
      const statusCode = error instanceof SshDiscoveryError ? error.statusCode : 400
      writeMeshJson(response, statusCode, {
        ok: false,
        error: error instanceof SshDiscoveryError ? error.code : 'SSH_ENABLE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  writeMeshJson(response, 404, { ok: false, error: 'NOT_FOUND' })
  return true
}
