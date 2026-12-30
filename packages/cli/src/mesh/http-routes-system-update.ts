import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { checkInboundEdgeControl, writeMeshJson as writeJson } from './http-routes-support.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from './node-service.js'
import { MESH_SCHEMA_VERSION } from './protocol-v1.js'
import { MESH_SYSTEM_UPDATE_CONTRACT, validateMeshSystemUpdateRequest } from './system-update.js'

const PEER_JOB_RE = /^\/mesh\/v1\/system\/update\/([A-Za-z0-9_-]{4,64})$/u
const LOCAL_BATCH_RE = /^\/api\/mesh\/updates\/batches\/([A-Za-z0-9_-]{4,64})$/u

/**
 * Peer-to-Peer Mutual-Ed25519 routes for remote node Host & plugin updates:
 *   - `GET  /mesh/v1/system/update-status` (`inbound.observe`)
 *   - `POST /mesh/v1/system/update`        (`inbound.manage`)
 *   - `GET  /mesh/v1/system/update/:jobId` (`inbound.observe`)
 */
export async function handleMeshSystemUpdatePeerRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly method: string
  readonly parsedBody: Record<string, unknown> | null
  readonly verified: VerifiedInboundMeshRequest
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { response, url, method, parsedBody, verified, service } = input

  if (url.pathname === '/mesh/v1/system/update-status') {
    if (method !== 'GET') {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const status = await service.systemUpdate.getStatus()
    writeJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      contract: MESH_SYSTEM_UPDATE_CONTRACT,
      ...status,
    })
    return true
  }

  if (url.pathname === '/mesh/v1/system/update') {
    if (method !== 'POST') {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const edgeCheck = checkInboundEdgeControl(verified, true)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    if (!parsedBody) {
      writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
      return true
    }
    const validated = validateMeshSystemUpdateRequest(parsedBody)
    if (!validated.ok) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', reason: validated.reason })
      return true
    }
    const started = service.systemUpdate.startUpdate(validated.request)
    if (!started.ok) {
      writeJson(response, started.status, {
        ok: false,
        error: started.code,
        activeJob: started.activeJob,
      })
      return true
    }
    writeJson(response, 202, {
      schemaVersion: MESH_SCHEMA_VERSION,
      contract: MESH_SYSTEM_UPDATE_CONTRACT,
      ok: true,
      job: started.job,
    })
    return true
  }

  const jobMatch = PEER_JOB_RE.exec(url.pathname)
  if (jobMatch) {
    if (method !== 'GET') {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const job = service.systemUpdate.getJob(jobMatch[1]!)
    if (!job) {
      writeJson(response, 404, { ok: false, error: 'JOB_NOT_FOUND' })
      return true
    }
    writeJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      contract: MESH_SYSTEM_UPDATE_CONTRACT,
      ok: true,
      job,
    })
    return true
  }

  return false
}

/**
 * Local Manager API routes for Fleet parallel updates (requires `admin` or `host.mesh.manage`):
 *   - `GET  /api/mesh/updates/status`
 *   - `POST /api/mesh/updates/run`
 *   - `GET  /api/mesh/updates/batches/:batchId`
 */
export async function handleMeshSystemUpdateLocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly canManageMesh?: boolean
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { method, pathname, body, principal, response, service } = input
  if (!pathname.startsWith('/api/mesh/updates')) return false

  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }
  const isAdmin = input.canManageMesh ?? (isAdminPrincipal(principal) || principal.role === 'admin')
  if (!isAdmin) {
    writeJson(response, 403, { error: 'FORBIDDEN', requiredScope: 'host.mesh.manage' })
    return true
  }

  if (pathname === '/api/mesh/updates/status') {
    if (method !== 'GET') {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const status = await service.fleetUpdate.getFleetStatus(service)
    writeJson(response, 200, status)
    return true
  }

  if (pathname === '/api/mesh/updates/run') {
    if (method !== 'POST') {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const rawNodeIds = body?.nodeIds
    if (!Array.isArray(rawNodeIds) || rawNodeIds.some(id => typeof id !== 'string')) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', reason: 'invalid-node-ids' })
      return true
    }
    const validated = validateMeshSystemUpdateRequest(body)
    if (!validated.ok) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', reason: validated.reason })
      return true
    }
    const started = await service.fleetUpdate.startBatch(service, {
      nodeIds: rawNodeIds,
      request: validated.request,
    })
    if (!started.ok) {
      writeJson(response, started.status, { ok: false, error: 'INVALID_REQUEST', reason: started.reason })
      return true
    }
    writeJson(response, 202, {
      schemaVersion: MESH_SCHEMA_VERSION,
      contract: MESH_SYSTEM_UPDATE_CONTRACT,
      ok: true,
      batch: started.batch,
    })
    return true
  }

  const batchMatch = LOCAL_BATCH_RE.exec(pathname)
  if (batchMatch) {
    if (method !== 'GET') {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const batch = await service.fleetUpdate.getBatch(service, batchMatch[1]!)
    if (!batch) {
      writeJson(response, 404, { ok: false, error: 'BATCH_NOT_FOUND' })
      return true
    }
    writeJson(response, 200, {
      schemaVersion: MESH_SCHEMA_VERSION,
      contract: MESH_SYSTEM_UPDATE_CONTRACT,
      ok: true,
      batch,
    })
    return true
  }

  writeJson(response, 404, { ok: false, error: 'NOT_FOUND' })
  return true
}
