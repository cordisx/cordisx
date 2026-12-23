import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import { resolveCanonicalServiceId, resolveTargetNodeId } from '../canonical-service-id.js'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import { inferMeshRemoteRuntimeId } from '../cli/service-runtime-model-catalog.js'
import { loadHomeConfig } from '../config/home-config.js'
import { isValidMeshNodeId, MESH_DEFAULT_ZONE_ID, MESH_SCHEMA_VERSION, type MeshModelProtocol } from './protocol-v1.js'
import type { MeshNodeService } from './node-service.js'
import { writeMeshJson as writeJson } from './http-routes-support.js'

const ASSIGNMENTS_RELATIVE_PATH = path.join('mesh', 'service-device-assignments.json')
const SUPPORTED_PROXY_PROTOCOLS = new Set<MeshModelProtocol>([
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
  'google-generative-ai',
])
const SERVICE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u

export type ModelServiceDeviceShareMode = 'all-zone' | 'selected-nodes'

export interface ModelServiceDeviceAssignment {
  readonly enabled: boolean
  readonly mode: ModelServiceDeviceShareMode
  readonly allowedNodeIds: readonly string[]
  readonly updatedAt: string
}

interface StoredServiceDeviceAssignmentsDoc {
  readonly version: 1
  readonly services: Readonly<Record<string, ModelServiceDeviceAssignment>>
}

export interface MeshModelServiceDeviceNode {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health: string
  readonly platform: string
  readonly zoneIds: readonly string[]
  readonly groups: readonly string[]
}

export interface MeshModelServiceDeviceUsage {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health: string
  readonly source: 'native' | 'proxy-shared'
  readonly runtimes: readonly string[]
  readonly providerIds: readonly string[]
}

export interface MeshModelServiceDeviceConfig {
  readonly enabled: boolean
  readonly mode: ModelServiceDeviceShareMode
  readonly allowedNodeIds: readonly string[]
  readonly backing: 'model-proxy' | 'assignment'
}

export interface MeshModelServiceDeviceSummary {
  readonly canonicalServiceId: string
  readonly displayName: string
  readonly canProxyExport: boolean
  readonly devices: readonly MeshModelServiceDeviceUsage[]
  readonly config: MeshModelServiceDeviceConfig
}

export interface MeshModelServicesOverviewResponse {
  readonly schemaVersion: typeof MESH_SCHEMA_VERSION
  readonly ok: true
  readonly selfNodeId: string
  readonly devices: readonly MeshModelServiceDeviceNode[]
  readonly services: readonly MeshModelServiceDeviceSummary[]
  readonly byService: Readonly<Record<string, MeshModelServiceDeviceSummary>>
}

function assignmentsFilePath(homeDir: string): string {
  return path.join(homeDir, ASSIGNMENTS_RELATIVE_PATH)
}

async function readAssignmentsDoc(homeDir: string): Promise<StoredServiceDeviceAssignmentsDoc> {
  const filePath = assignmentsFilePath(homeDir)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<StoredServiceDeviceAssignmentsDoc>
    if (parsed && parsed.version === 1 && parsed.services && typeof parsed.services === 'object') {
      return { version: 1, services: parsed.services }
    }
  } catch {
    // Missing or unreadable file defaults to empty assignments.
  }
  return { version: 1, services: {} }
}

async function writeAssignmentsDoc(homeDir: string, doc: StoredServiceDeviceAssignmentsDoc): Promise<void> {
  const filePath = assignmentsFilePath(homeDir)
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => undefined)
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

function extractProxyProtocols(raw: readonly string[] | undefined): readonly MeshModelProtocol[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((p): p is MeshModelProtocol => SUPPORTED_PROXY_PROTOCOLS.has(p as MeshModelProtocol)))]
}

function collectProviderModels(provider: {
  readonly models?: {
    readonly shared?: readonly string[]
    readonly codex?: readonly string[]
    readonly claude?: readonly string[]
    readonly agy?: readonly string[]
    readonly dsh?: readonly string[]
  }
}): readonly string[] {
  const models = provider.models
  if (!models) return []
  return [
    ...new Set(
      [
        ...(models.shared ?? []),
        ...(models.codex ?? []),
        ...(models.claude ?? []),
        ...(models.agy ?? []),
        ...(models.dsh ?? []),
      ]
        .map(m => m.trim())
        .filter(Boolean),
    ),
  ]
}

function normalizeDisplayNameForCanonical(canonicalId: string, fallback?: string): string {
  if (fallback && fallback.trim()) {
    const clean = fallback.trim()
    const sep = clean.indexOf(' · ')
    if (sep > 0 && sep + 3 < clean.length) return clean.slice(sep + 3).trim()
    return clean
  }
  switch (canonicalId) {
    case 'openai':
      return 'Codex'
    case 'agy':
      return 'AGY'
    case 'claude-code':
      return 'Claude Code'
    case 'aiden':
      return 'Aiden'
    default:
      return canonicalId
  }
}

/**
 * Handle local Manager Web `/api/mesh/model-services` and `/api/mesh/model-services/devices`
 * routes. Exposes zero secrets (no baseUrl, API keys, env var names, or headers).
 */
export async function handleMeshModelServicesLocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly canManageMesh?: boolean
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { method, pathname, body, principal, response, service } = input
  if (pathname !== '/api/mesh/model-services' && pathname !== '/api/mesh/model-services/devices') {
    return false
  }
  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN' })
    return true
  }

  const homeDir = service.homeDir

  if (pathname === '/api/mesh/model-services' && method === 'GET') {
    try {
      const [status, localExports, assignmentsDoc, homeConfig] = await Promise.all([
        service.getStatus(),
        service.phase2.modelProxy.listLocalExports().catch(() => []),
        readAssignmentsDoc(homeDir),
        loadHomeConfig(path.join(homeDir, 'config.json')).catch(() => undefined),
      ])

      const selfNode: MeshModelServiceDeviceNode = {
        nodeId: status.self.nodeId,
        displayName: status.self.displayName,
        isSelf: true,
        health: status.self.health,
        platform: `${status.self.capabilities.os}/${status.self.capabilities.arch}`,
        zoneIds: status.self.zoneIds ?? [MESH_DEFAULT_ZONE_ID],
        groups: status.self.groups,
      }
      const peerNodes: MeshModelServiceDeviceNode[] = status.peers.map(peer => ({
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        isSelf: false,
        health: peer.health,
        platform: `${peer.capabilities.os}/${peer.capabilities.arch}`,
        zoneIds: peer.zoneId ? [peer.zoneId] : [MESH_DEFAULT_ZONE_ID],
        groups: peer.groups,
      }))
      const allDevices = [selfNode, ...peerNodes]
      const deviceByNodeId = new Map<string, MeshModelServiceDeviceNode>()
      for (const dev of allDevices) {
        deviceByNodeId.set(dev.nodeId, dev)
      }

      const localProviders = homeConfig?.providers ?? []
      const localProviderById = new Map(localProviders.map(p => [p.id, p]))
      const localExportById = new Map(localExports.map(e => [e.serviceId, e]))

      interface MutableServiceBucket {
        displayName: string
        canProxyExport: boolean
        devices: Map<string, {
          nodeId: string
          displayName: string
          isSelf: boolean
          health: string
          source: 'native' | 'proxy-shared'
          runtimes: Set<string>
          providerIds: Set<string>
        }>
      }

      const buckets = new Map<string, MutableServiceBucket>()
      const ensureBucket = (canonicalId: string, label?: string): MutableServiceBucket => {
        let bucket = buckets.get(canonicalId)
        if (!bucket) {
          const cfg = localProviderById.get(canonicalId)
          const exp = localExportById.get(canonicalId)
          const hasProxy = Boolean(
            exp
              || (cfg && cfg.kind !== 'cli-proxy-api' && cfg.baseUrl
                && extractProxyProtocols(cfg.protocols).length > 0),
          )
          bucket = {
            displayName: normalizeDisplayNameForCanonical(canonicalId, cfg?.displayName ?? exp?.displayName ?? label),
            canProxyExport: hasProxy,
            devices: new Map(),
          }
          buckets.set(canonicalId, bucket)
        }
        return bucket
      }

      const recordDeviceUsage = (params: {
        canonicalId: string
        rawProviderId: string
        nodeId: string
        label?: string
        runtime?: string
        source: 'native' | 'proxy-shared'
      }) => {
        const bucket = ensureBucket(params.canonicalId, params.label)
        const resolvedNodeId = params.nodeId === 'local' ? selfNode.nodeId : params.nodeId
        const devMeta = deviceByNodeId.get(resolvedNodeId)
        let usage = bucket.devices.get(resolvedNodeId)
        if (!usage) {
          usage = {
            nodeId: resolvedNodeId,
            displayName: devMeta?.displayName ?? resolvedNodeId,
            isSelf: devMeta?.isSelf ?? false,
            health: devMeta?.health ?? 'unknown',
            source: params.source,
            runtimes: new Set(),
            providerIds: new Set(),
          }
          bucket.devices.set(resolvedNodeId, usage)
        } else if (params.source === 'native' && usage.source === 'proxy-shared') {
          usage.source = 'native'
        }
        if (params.runtime) usage.runtimes.add(params.runtime)
        usage.providerIds.add(params.rawProviderId)
      }

      // 1. Seed from local config.json providers (without leaking baseUrl / secrets).
      for (const provider of localProviders) {
        if (provider.enabled === false) continue
        const canonicalId = resolveCanonicalServiceId({ serviceId: provider.id }) ?? provider.id
        recordDeviceUsage({
          canonicalId,
          rawProviderId: provider.id,
          nodeId: selfNode.nodeId,
          label: provider.displayName,
          runtime: 'codex',
          source: 'native',
        })
      }

      // 2. Seed from live Fleet provider statuses (covers local + all connected Mesh peers).
      const bridge = service.getLocalTaskBridge()
      const fleetStatuses = bridge?.providerStatuses?.() ?? []
      for (const entry of fleetStatuses) {
        if (entry.state !== 'ready') continue
        const canonicalId = resolveCanonicalServiceId({ providerId: entry.providerId })
        if (!canonicalId) continue
        const rawNodeId = resolveTargetNodeId(entry.providerId)
        const isRemote = rawNodeId !== 'local'
        const runtime = isRemote
          ? inferMeshRemoteRuntimeId(entry.providerId.slice(entry.providerId.indexOf(':', 5) + 1))
          : inferMeshRemoteRuntimeId(entry.providerId)
        recordDeviceUsage({
          canonicalId,
          rawProviderId: entry.providerId,
          nodeId: rawNodeId,
          label: entry.displayName,
          runtime,
          source: 'native',
        })
      }

      // 3. Seed from local model-proxy exports (so proxy-shared services appear cleanly).
      for (const exp of localExports) {
        if (!exp.enabled) continue
        const canonicalId = resolveCanonicalServiceId({ serviceId: exp.serviceId }) ?? exp.serviceId
        ensureBucket(canonicalId, exp.displayName)
        if (exp.allowedNodeIds && exp.allowedNodeIds.length > 0) {
          for (const allowedId of exp.allowedNodeIds) {
            if (!deviceByNodeId.has(allowedId)) continue
            recordDeviceUsage({
              canonicalId,
              rawProviderId: exp.serviceId,
              nodeId: allowedId,
              label: exp.displayName,
              source: 'proxy-shared',
            })
          }
        }
      }

      // 4. Include any saved assignment-only services so UI always reflects persisted state.
      for (const [serviceId, assignment] of Object.entries(assignmentsDoc.services)) {
        const canonicalId = resolveCanonicalServiceId({ serviceId }) ?? serviceId
        ensureBucket(canonicalId)
        if (assignment.enabled && assignment.mode === 'selected-nodes') {
          for (const allowedId of assignment.allowedNodeIds) {
            if (!deviceByNodeId.has(allowedId)) continue
            const bucket = buckets.get(canonicalId)!
            if (!bucket.devices.has(allowedId)) {
              const devMeta = deviceByNodeId.get(allowedId)!
              bucket.devices.set(allowedId, {
                nodeId: allowedId,
                displayName: devMeta.displayName,
                isSelf: devMeta.isSelf,
                health: devMeta.health,
                source: bucket.canProxyExport ? 'proxy-shared' : 'native',
                runtimes: new Set(),
                providerIds: new Set([serviceId]),
              })
            }
          }
        }
      }

      const byService: Record<string, MeshModelServiceDeviceSummary> = {}
      const services: MeshModelServiceDeviceSummary[] = []
      for (const [canonicalId, bucket] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const exp = localExportById.get(canonicalId)
        const saved = assignmentsDoc.services[canonicalId]
        let config: MeshModelServiceDeviceConfig
        if (exp) {
          const allowedNodeIds = exp.allowedNodeIds ? [...exp.allowedNodeIds] : []
          config = {
            enabled: exp.enabled,
            mode: allowedNodeIds.length > 0 ? 'selected-nodes' : 'all-zone',
            allowedNodeIds,
            backing: 'model-proxy',
          }
        } else if (saved) {
          config = {
            enabled: saved.enabled,
            mode: saved.mode,
            allowedNodeIds: [...saved.allowedNodeIds],
            backing: bucket.canProxyExport ? 'model-proxy' : 'assignment',
          }
        } else {
          config = {
            enabled: false,
            mode: 'all-zone',
            allowedNodeIds: [],
            backing: bucket.canProxyExport ? 'model-proxy' : 'assignment',
          }
        }

        const deviceList: MeshModelServiceDeviceUsage[] = [...bucket.devices.values()]
          .sort((a, b) => (a.isSelf === b.isSelf ? a.displayName.localeCompare(b.displayName) : a.isSelf ? -1 : 1))
          .map(d => ({
            nodeId: d.nodeId,
            displayName: d.displayName,
            isSelf: d.isSelf,
            health: d.health,
            source: d.source,
            runtimes: [...d.runtimes].sort(),
            providerIds: [...d.providerIds].sort(),
          }))

        const summary: MeshModelServiceDeviceSummary = {
          canonicalServiceId: canonicalId,
          displayName: bucket.displayName,
          canProxyExport: bucket.canProxyExport,
          devices: deviceList,
          config,
        }
        byService[canonicalId] = summary
        services.push(summary)
      }

      const payload: MeshModelServicesOverviewResponse = {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        selfNodeId: selfNode.nodeId,
        devices: allDevices,
        services,
        byService,
      }
      writeJson(response, 200, payload)
    } catch (error) {
      writeJson(response, 500, {
        ok: false,
        error: 'MODEL_SERVICES_OVERVIEW_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/model-services/devices' && method === 'POST') {
    const canManage = input.canManageMesh ?? (isAdminPrincipal(principal) || principal.role === 'admin')
    if (!canManage) {
      writeJson(response, 403, { ok: false, error: 'FORBIDDEN', requiredScope: 'host.mesh.manage' })
      return true
    }
    try {
      const rawServiceId = typeof body?.serviceId === 'string' ? body.serviceId.trim() : ''
      if (!SERVICE_ID_RE.test(rawServiceId)) {
        writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Invalid serviceId' })
        return true
      }
      const canonicalId = resolveCanonicalServiceId({ serviceId: rawServiceId }) ?? rawServiceId
      const enabled = body?.enabled === true
      const mode: ModelServiceDeviceShareMode = body?.mode === 'selected-nodes' ? 'selected-nodes' : 'all-zone'
      const rawAllowed = Array.isArray(body?.allowedNodeIds) ? body.allowedNodeIds : []
      const allowedNodeIds: string[] = []
      for (const item of rawAllowed) {
        if (typeof item !== 'string' || !isValidMeshNodeId(item.trim())) {
          writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: `Invalid nodeId "${String(item)}"` })
          return true
        }
        allowedNodeIds.push(item.trim())
      }
      const uniqueAllowedNodeIds = [...new Set(allowedNodeIds)].sort()
      const assignment: ModelServiceDeviceAssignment = {
        enabled,
        mode,
        allowedNodeIds: mode === 'selected-nodes' ? uniqueAllowedNodeIds : [],
        updatedAt: new Date().toISOString(),
      }

      const currentDoc = await readAssignmentsDoc(homeDir)
      await writeAssignmentsDoc(homeDir, {
        version: 1,
        services: { ...currentDoc.services, [canonicalId]: assignment },
      })

      let proxySynced = false
      const [homeConfig, status] = await Promise.all([
        loadHomeConfig(path.join(homeDir, 'config.json')).catch(() => undefined),
        service.getStatus().catch(() => undefined),
      ])
      const rawLocalProvider = homeConfig?.providers.find(p => p.id === canonicalId)
      const localProvider = rawLocalProvider && rawLocalProvider.kind !== 'cli-proxy-api'
        ? rawLocalProvider
        : undefined
      const protocols = extractProxyProtocols(localProvider?.protocols)
      if (localProvider?.baseUrl && protocols.length > 0) {
        if (!enabled) {
          await service.phase2.modelProxy.removeExport(canonicalId).catch(() => undefined)
          proxySynced = true
        } else {
          const zones = status?.self.zoneIds && status.self.zoneIds.length > 0
            ? status.self.zoneIds
            : [MESH_DEFAULT_ZONE_ID]
          const models = collectProviderModels(localProvider)
          await service.phase2.modelProxy.upsertExport({
            serviceId: canonicalId,
            displayName: localProvider.displayName || canonicalId,
            baseUrl: localProvider.baseUrl,
            ...(localProvider.apiKeyEnv?.trim() ? { apiKeyEnv: localProvider.apiKeyEnv.trim() } : {}),
            protocols,
            ...(models.length > 0 ? { models } : {}),
            allowedZones: [...zones],
            ...(mode === 'selected-nodes' ? { allowedNodeIds: uniqueAllowedNodeIds } : {}),
            enabled: true,
          })
          proxySynced = true
        }
      }

      const config: MeshModelServiceDeviceConfig = {
        enabled: assignment.enabled,
        mode: assignment.mode,
        allowedNodeIds: assignment.allowedNodeIds,
        backing: proxySynced ? 'model-proxy' : 'assignment',
      }
      writeJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        serviceId: canonicalId,
        config,
        proxySynced,
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'MODEL_SERVICE_DEVICES_UPDATE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  return false
}
