import type { ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from './cli/manager-auth-principal.js'
import { writeMeshJson } from './mesh/http-routes-support.js'
import type { MeshNodeService } from './mesh/node-service.js'
import {
  isValidMeshZoneId,
  MESH_SCHEMA_VERSION,
  type MeshControlDirection,
  type MeshZoneId,
} from './mesh/protocol-v1.js'
import {
  discoverSshMeshCandidates,
  enableSshDiscoveredMeshHost,
  isSafeSshHostAlias,
  SshDiscoveryError,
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
  readonly connectTimeoutSec?: number
  readonly timeoutMs?: number
  readonly maxConcurrency?: number
  readonly cacheTtlMs?: number
  readonly now?: () => number
  readonly runSshProbe?: SshProbeRunner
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

/**
 * Authenticated HTTP routes for Mesh `~/.ssh/config` auto-discovery & fail-closed enablement:
 *   - `GET  /api/mesh/discovery/ssh`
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

  if (pathname === '/api/mesh/discovery/ssh' && method === 'GET') {
    try {
      const refreshRaw = searchParams?.get('refresh')
      const forceRefresh = refreshRaw === '1' || refreshRaw === 'true'
      const result = await discoverSshMeshCandidates({
        service,
        forceRefresh,
        ...discoveryDeps,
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

      // Support enabling either a single `hostAlias` or multiple `hostAliases`.
      const rawBatch = Array.isArray(body?.hostAliases) ? body.hostAliases : undefined
      if (rawBatch !== undefined) {
        if (rawBatch.length === 0 || rawBatch.length > 32) {
          throw new SshDiscoveryError('hostAliases must contain between 1 and 32 entries', 'INVALID_REQUEST', 400)
        }
        const aliases: string[] = []
        for (const item of rawBatch) {
          if (!isSafeSshHostAlias(item)) {
            throw new SshDiscoveryError(`Invalid SSH host alias "${String(item)}"`, 'INVALID_HOST_ALIAS', 400)
          }
          if (!aliases.includes(item)) aliases.push(item)
        }
        const results = []
        let latestTopology
        for (const alias of aliases) {
          const enabled = await enableSshDiscoveredMeshHost({
            service,
            hostAlias: alias,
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

      const enabled = await enableSshDiscoveredMeshHost({
        service,
        hostAlias,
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
