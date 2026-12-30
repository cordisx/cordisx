import type { MESH_SCHEMA_VERSION, MeshNodeHealth } from './protocol-v1.js'

export const MESH_SYSTEM_UPDATE_CONTRACT = 'cordisx.mesh-system-update/v1' as const
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u
const MAX_PLUGIN_LIST = 16

export type MeshSystemUpdatePhase =
  | 'queued'
  | 'checking'
  | 'updating-host'
  | 'updating-plugins'
  | 'restarting'
  | 'completed'
  | 'failed'

export interface MeshInstalledPluginSummary {
  readonly id: string
  readonly version: string
  readonly enabled: boolean
}

export interface MeshPluginUpdateOutcome {
  readonly id: string
  readonly previousVersion?: string
  readonly nextVersion?: string
  readonly status: 'updated' | 'up-to-date' | 'failed'
  readonly error?: string
}

export interface MeshSystemUpdateRequest {
  readonly updateHost?: boolean
  readonly hostVersion?: string
  readonly updatePlugins?: boolean | readonly string[]
  readonly restartService?: boolean
}

export interface MeshSystemUpdateJob {
  readonly jobId: string
  readonly nodeId: string
  readonly displayName: string
  readonly phase: MeshSystemUpdatePhase
  readonly startedAtMs: number
  readonly updatedAtMs: number
  readonly completedAtMs?: number
  readonly currentHostVersion: string
  readonly targetHostVersion?: string
  readonly hostStatus?: 'pending' | 'updated' | 'up-to-date' | 'skipped' | 'failed'
  readonly plugins: readonly MeshPluginUpdateOutcome[]
  readonly restartScheduled?: boolean
  readonly error?: string
}

export interface MeshNodeUpdateStatus {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly health: MeshNodeHealth
  readonly cordisxVersion: string
  readonly platform: string
  readonly updateSupported: boolean
  readonly unsupportedReason?: string
  readonly plugins: readonly MeshInstalledPluginSummary[]
  readonly activeJob?: MeshSystemUpdateJob | null
  readonly lastJob?: MeshSystemUpdateJob | null
}

export interface MeshFleetUpdateStatusResponse {
  readonly schemaVersion: typeof MESH_SCHEMA_VERSION
  readonly contract: typeof MESH_SYSTEM_UPDATE_CONTRACT
  readonly ok: true
  readonly latestHostVersion: string | null
  readonly checkedAtMs: number
  readonly nodes: readonly MeshNodeUpdateStatus[]
}

export interface MeshFleetBatchNodeEntry {
  readonly nodeId: string
  readonly displayName: string
  readonly isSelf: boolean
  readonly phase: MeshSystemUpdatePhase
  readonly jobId?: string
  readonly currentHostVersion?: string
  readonly targetHostVersion?: string
  readonly hostStatus?: MeshSystemUpdateJob['hostStatus']
  readonly plugins: readonly MeshPluginUpdateOutcome[]
  readonly restartScheduled?: boolean
  readonly error?: string
  readonly updatedAtMs: number
  readonly completedAtMs?: number
}

export interface MeshFleetUpdateBatch {
  readonly batchId: string
  readonly startedAtMs: number
  readonly updatedAtMs: number
  readonly status: 'running' | 'completed' | 'partial-failure' | 'failed'
  readonly request: MeshSystemUpdateRequest
  readonly nodes: readonly MeshFleetBatchNodeEntry[]
}

export interface MeshSystemUpdateExecutor {
  resolveLatestHostVersion(): Promise<string>
  listPlugins(): Promise<readonly MeshInstalledPluginSummary[]>
  updatePlugin(pluginId: string): Promise<{ readonly nextVersion?: string }>
  installHostVersion(version: string): Promise<{ readonly binPath: string }>
  scheduleServiceRestart(binPath?: string): Promise<boolean>
}

export function isValidHostVersionSpec(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64) return false
  return trimmed === 'latest' || SEMVER_RE.test(trimmed)
}

export function validateMeshSystemUpdateRequest(raw: unknown):
  | { readonly ok: true; readonly request: MeshSystemUpdateRequest }
  | { readonly ok: false; readonly reason: string }
{
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid-update-request-object' }
  }
  const rec = raw as Record<string, unknown>
  const updateHost = rec.updateHost === true
  const rawHostVersion = rec.hostVersion
  let hostVersion: string | undefined
  if (rawHostVersion !== undefined && rawHostVersion !== null && rawHostVersion !== '') {
    if (!isValidHostVersionSpec(rawHostVersion)) {
      return { ok: false, reason: 'invalid-host-version' }
    }
    hostVersion = rawHostVersion.trim()
  }

  let updatePlugins: boolean | readonly string[] | undefined
  if (typeof rec.updatePlugins === 'boolean') {
    updatePlugins = rec.updatePlugins
  } else if (Array.isArray(rec.updatePlugins)) {
    if (rec.updatePlugins.length > MAX_PLUGIN_LIST) {
      return { ok: false, reason: 'too-many-plugins' }
    }
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const item of rec.updatePlugins) {
      if (typeof item !== 'string' || !PLUGIN_ID_RE.test(item.trim())) {
        return { ok: false, reason: 'invalid-plugin-id' }
      }
      const id = item.trim()
      if (!seen.has(id)) {
        seen.add(id)
        cleaned.push(id)
      }
    }
    updatePlugins = cleaned
  } else if (rec.updatePlugins !== undefined) {
    return { ok: false, reason: 'invalid-update-plugins' }
  }

  const wantsPlugins = updatePlugins === true || (Array.isArray(updatePlugins) && updatePlugins.length > 0)
  if (!updateHost && !wantsPlugins) {
    return { ok: false, reason: 'empty-update-request' }
  }

  const restartService = rec.restartService !== false
  return {
    ok: true,
    request: {
      updateHost,
      ...(hostVersion ? { hostVersion } : {}),
      ...(updatePlugins !== undefined ? { updatePlugins } : {}),
      restartService,
    },
  }
}

export function isNewerSemver(candidate: string, current: string): boolean {
  if (!candidate || candidate === current) return false
  const parse = (v: string) => {
    const [core] = v.split('-', 1)
    const parts = (core ?? '').split('.').map(p => Number.parseInt(p, 10))
    return parts.length === 3 && parts.every(Number.isFinite) ? parts : null
  }
  const a = parse(candidate)
  const b = parse(current)
  if (!a || !b) return candidate !== current
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!
  }
  const aPre = candidate.includes('-')
  const bPre = current.includes('-')
  if (aPre !== bPre) return !aPre
  return false
}
