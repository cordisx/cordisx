import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveDefaultCordisxVersion } from './identity-store.js'
import type { MeshNodeService } from './node-service.js'
import { isValidMeshNodeId, MESH_SCHEMA_VERSION } from './protocol-v1.js'
import { createDefaultMeshSystemUpdateExecutor } from './system-update-executor.js'
import {
  isNewerSemver,
  MESH_SYSTEM_UPDATE_CONTRACT,
  type MeshFleetBatchNodeEntry,
  type MeshFleetUpdateBatch,
  type MeshFleetUpdateStatusResponse,
  type MeshInstalledPluginSummary,
  type MeshNodeUpdateStatus,
  type MeshPluginUpdateOutcome,
  type MeshSystemUpdateExecutor,
  type MeshSystemUpdateJob,
  type MeshSystemUpdateRequest,
} from './system-update-types.js'

export { createDefaultMeshSystemUpdateExecutor } from './system-update-executor.js'
export * from './system-update-types.js'

const MAX_RETAINED_JOBS = 20
const MAX_RETAINED_BATCHES = 20
const LATEST_VERSION_CACHE_MS = 60_000
const PLUGINS_CACHE_TTL_MS = 30_000
const PEER_TIMEOUT_MS = 12_000
const LAST_JOB_FILENAME = 'last-update-job.json'

export class MeshSystemUpdateManager {
  private readonly jobs = new Map<string, MeshSystemUpdateJob>()
  private activeJobId: string | null = null
  private lastJob: MeshSystemUpdateJob | null = null
  private readonly lastJobPath: string
  private readonly executor: MeshSystemUpdateExecutor
  private readonly now: () => number
  private cachedLatestVersion: { readonly version: string; readonly fetchedAtMs: number } | null = null
  private cachedPlugins:
    | { readonly plugins: readonly MeshInstalledPluginSummary[]; readonly fetchedAtMs: number }
    | null = null
  private pluginsInflight: Promise<readonly MeshInstalledPluginSummary[]> | null = null

  constructor(
    private readonly options: {
      readonly homeDir: string
      readonly currentHostVersion: string
      readonly getIdentity: () => { readonly nodeId: string; readonly displayName: string; readonly platform: string }
      readonly executor?: MeshSystemUpdateExecutor
      readonly now?: () => number
    },
  ) {
    this.now = options.now ?? Date.now
    this.lastJobPath = path.join(options.homeDir, 'mesh', LAST_JOB_FILENAME)
    this.executor = options.executor ?? createDefaultMeshSystemUpdateExecutor(options.homeDir)
  }

  private async loadLastJobIfNeeded(): Promise<MeshSystemUpdateJob | null> {
    if (this.lastJob) return this.lastJob
    try {
      const raw = await readFile(this.lastJobPath, 'utf8')
      const parsed = JSON.parse(raw) as MeshSystemUpdateJob
      if (parsed && typeof parsed.jobId === 'string' && typeof parsed.phase === 'string') {
        this.lastJob = parsed
        return parsed
      }
    } catch {
      // No persisted job receipt yet.
    }
    return null
  }

  private async persistLastJob(job: MeshSystemUpdateJob): Promise<void> {
    this.lastJob = job
    try {
      await mkdir(path.dirname(this.lastJobPath), { recursive: true })
      await writeFile(this.lastJobPath, `${JSON.stringify(job, null, 2)}\n`, 'utf8')
    } catch {
      // Best-effort job persistence across restarts.
    }
  }

  private saveJob(job: MeshSystemUpdateJob): MeshSystemUpdateJob {
    this.jobs.set(job.jobId, job)
    while (this.jobs.size > MAX_RETAINED_JOBS) {
      const oldestKey = this.jobs.keys().next().value
      if (oldestKey === undefined) break
      this.jobs.delete(oldestKey)
    }
    return job
  }

  async resolveLatestHostVersionCached(force = false): Promise<string | null> {
    const now = this.now()
    if (!force && this.cachedLatestVersion && now - this.cachedLatestVersion.fetchedAtMs < LATEST_VERSION_CACHE_MS) {
      return this.cachedLatestVersion.version
    }
    try {
      const version = await this.executor.resolveLatestHostVersion()
      this.cachedLatestVersion = { version, fetchedAtMs: now }
      return version
    } catch {
      return this.cachedLatestVersion?.version ?? null
    }
  }

  async getPluginsCached(forceRefresh = false): Promise<readonly MeshInstalledPluginSummary[]> {
    const now = this.now()
    if (!forceRefresh && this.cachedPlugins && now - this.cachedPlugins.fetchedAtMs < PLUGINS_CACHE_TTL_MS) {
      return this.cachedPlugins.plugins
    }
    if (this.pluginsInflight) return await this.pluginsInflight
    const inflight = this.executor.listPlugins()
      .then(plugins => {
        this.cachedPlugins = { plugins, fetchedAtMs: this.now() }
        return plugins
      })
      .catch(() => this.cachedPlugins?.plugins ?? [])
      .finally(() => {
        if (this.pluginsInflight === inflight) this.pluginsInflight = null
      })
    this.pluginsInflight = inflight
    return await inflight
  }

  async getStatus(): Promise<MeshNodeUpdateStatus> {
    const id = this.options.getIdentity()
    const [plugins, lastJob] = await Promise.all([
      this.getPluginsCached(),
      this.loadLastJobIfNeeded(),
    ])
    const activeJob = this.activeJobId ? (this.jobs.get(this.activeJobId) ?? null) : null
    return {
      nodeId: id.nodeId,
      displayName: id.displayName,
      isSelf: true,
      health: 'healthy',
      cordisxVersion: this.options.currentHostVersion,
      platform: id.platform,
      updateSupported: true,
      plugins,
      activeJob,
      lastJob,
    }
  }

  getJob(jobId: string): MeshSystemUpdateJob | null {
    const found = this.jobs.get(jobId)
    if (found) return found
    if (this.lastJob?.jobId === jobId) return this.lastJob
    return null
  }

  startUpdate(request: MeshSystemUpdateRequest):
    | { readonly ok: true; readonly job: MeshSystemUpdateJob }
    | {
      readonly ok: false
      readonly status: 409
      readonly code: 'UPDATE_ALREADY_IN_PROGRESS'
      readonly activeJob: MeshSystemUpdateJob | null
    }
  {
    if (this.activeJobId) {
      return {
        ok: false,
        status: 409,
        code: 'UPDATE_ALREADY_IN_PROGRESS',
        activeJob: this.jobs.get(this.activeJobId) ?? null,
      }
    }
    const id = this.options.getIdentity()
    const now = this.now()
    const job: MeshSystemUpdateJob = {
      jobId: `upd_${randomUUID().replace(/-/gu, '').slice(0, 16)}`,
      nodeId: id.nodeId,
      displayName: id.displayName,
      phase: 'queued',
      startedAtMs: now,
      updatedAtMs: now,
      currentHostVersion: this.options.currentHostVersion,
      ...(request.updateHost ? { hostStatus: 'pending' as const } : { hostStatus: 'skipped' as const }),
      plugins: [],
    }
    this.saveJob(job)
    this.activeJobId = job.jobId
    void this.runJob(job.jobId, request)
    return { ok: true, job }
  }

  private async runJob(jobId: string, request: MeshSystemUpdateRequest): Promise<void> {
    let current = this.jobs.get(jobId)!
    const patch = (next: Partial<MeshSystemUpdateJob>) => {
      current = this.saveJob({ ...current, ...next, updatedAtMs: this.now() })
    }
    let restartBinPath: string | undefined
    let needsRestart = false
    const pluginOutcomes: MeshPluginUpdateOutcome[] = []
    let hadFailure = false

    try {
      patch({ phase: 'checking' })
      if (request.updateHost) {
        const explicitPin = Boolean(request.hostVersion && request.hostVersion !== 'latest')
        const targetVersion = explicitPin
          ? request.hostVersion!
          : await this.executor.resolveLatestHostVersion()
        patch({ targetHostVersion: targetVersion })
        if (
          targetVersion === this.options.currentHostVersion
          || (!explicitPin && !isNewerSemver(targetVersion, this.options.currentHostVersion))
        ) {
          patch({ hostStatus: 'up-to-date' })
        } else {
          patch({ phase: 'updating-host', hostStatus: 'pending' })
          const installed = await this.executor.installHostVersion(targetVersion)
          restartBinPath = installed.binPath
          needsRestart = true
          patch({ hostStatus: 'updated' })
        }
      }

      const wantsPlugins = request.updatePlugins === true
        || (Array.isArray(request.updatePlugins) && request.updatePlugins.length > 0)
      if (wantsPlugins) {
        patch({ phase: 'updating-plugins' })
        const installedPlugins = await this.executor.listPlugins().catch(() =>
          [] as readonly MeshInstalledPluginSummary[]
        )
        const byId = new Map(installedPlugins.map(p => [p.id, p]))
        const targetIds = request.updatePlugins === true
          ? installedPlugins.filter(p => p.enabled).map(p => p.id)
          : (request.updatePlugins as readonly string[])
        for (const pluginId of targetIds) {
          const prev = byId.get(pluginId)
          try {
            const res = await this.executor.updatePlugin(pluginId)
            const nextVersion = res.nextVersion ?? prev?.version
            const changed = nextVersion !== undefined && prev?.version !== undefined && nextVersion !== prev.version
            pluginOutcomes.push({
              id: pluginId,
              ...(prev?.version ? { previousVersion: prev.version } : {}),
              ...(nextVersion ? { nextVersion } : {}),
              status: changed ? 'updated' : 'up-to-date',
            })
            if (changed) needsRestart = true
          } catch (err) {
            hadFailure = true
            pluginOutcomes.push({
              id: pluginId,
              ...(prev?.version ? { previousVersion: prev.version } : {}),
              status: 'failed',
              error: err instanceof Error ? err.message : String(err),
            })
          }
          patch({ plugins: [...pluginOutcomes] })
        }
        this.cachedPlugins = null
      }

      let restartScheduled = false
      if (needsRestart && request.restartService !== false) {
        patch({ phase: 'restarting' })
        restartScheduled = await this.executor.scheduleServiceRestart(restartBinPath).catch(() => false)
      }

      const finalJob: MeshSystemUpdateJob = {
        ...current,
        phase: hadFailure ? 'failed' : 'completed',
        updatedAtMs: this.now(),
        completedAtMs: this.now(),
        plugins: pluginOutcomes,
        restartScheduled,
        ...(hadFailure && !current.error ? { error: 'one-or-more-plugins-failed' } : {}),
      }
      this.saveJob(finalJob)
      await this.persistLastJob(finalJob)
    } catch (err) {
      const failedJob: MeshSystemUpdateJob = {
        ...current,
        phase: 'failed',
        ...(current.hostStatus === 'pending' ? { hostStatus: 'failed' as const } : {}),
        plugins: pluginOutcomes,
        updatedAtMs: this.now(),
        completedAtMs: this.now(),
        error: err instanceof Error ? err.message : String(err),
      }
      this.saveJob(failedJob)
      await this.persistLastJob(failedJob)
    } finally {
      this.cachedPlugins = null
      if (this.activeJobId === jobId) this.activeJobId = null
    }
  }
}

function summarizeBatchStatus(nodes: readonly MeshFleetBatchNodeEntry[]): MeshFleetUpdateBatch['status'] {
  if (nodes.some(n => n.phase !== 'completed' && n.phase !== 'failed')) return 'running'
  const failedCount = nodes.filter(n => n.phase === 'failed').length
  if (failedCount === 0) return 'completed'
  return failedCount === nodes.length ? 'failed' : 'partial-failure'
}

export class MeshFleetUpdateCoordinator {
  private readonly batches = new Map<string, MeshFleetUpdateBatch>()
  private readonly now: () => number

  constructor(options: { readonly now?: () => number } = {}) {
    this.now = options.now ?? Date.now
  }

  private saveBatch(batch: MeshFleetUpdateBatch): MeshFleetUpdateBatch {
    this.batches.set(batch.batchId, batch)
    while (this.batches.size > MAX_RETAINED_BATCHES) {
      const oldestKey = this.batches.keys().next().value
      if (oldestKey === undefined) break
      this.batches.delete(oldestKey)
    }
    return batch
  }

  async getFleetStatus(service: MeshNodeService): Promise<MeshFleetUpdateStatusResponse> {
    const status = await service.getStatus()
    const [latestHostVersion, selfStatus] = await Promise.all([
      service.systemUpdate.resolveLatestHostVersionCached(),
      service.systemUpdate.getStatus(),
    ])
    const peerResults = await Promise.allSettled(
      status.peers.map(async (peer): Promise<MeshNodeUpdateStatus> => {
        if (peer.health === 'offline') {
          return {
            nodeId: peer.nodeId,
            displayName: peer.displayName,
            isSelf: false,
            health: peer.health,
            cordisxVersion: peer.cordisxVersion,
            platform: `${peer.capabilities.os}-${peer.capabilities.arch}`,
            updateSupported: false,
            unsupportedReason: 'peer-offline',
            plugins: [],
          }
        }
        try {
          let res = await service.httpClient.requestPeerJson<MeshNodeUpdateStatus>({
            peer,
            method: 'GET',
            pathAndQuery: '/mesh/v1/system/update-status',
            timeoutMs: PEER_TIMEOUT_MS,
          })
          // Perform one bounded retry on transient 503 (e.g. relay tunnel jitter or endpoint failover).
          if (!res.ok && res.status === 503) {
            res = await service.httpClient.requestPeerJson<MeshNodeUpdateStatus>({
              peer,
              method: 'GET',
              pathAndQuery: '/mesh/v1/system/update-status',
              timeoutMs: PEER_TIMEOUT_MS,
            })
          }
          if (res.status === 404 || res.status === 405 || res.status === 501) {
            return {
              nodeId: peer.nodeId,
              displayName: peer.displayName,
              isSelf: false,
              health: peer.health,
              cordisxVersion: peer.cordisxVersion,
              platform: `${peer.capabilities.os}-${peer.capabilities.arch}`,
              updateSupported: false,
              unsupportedReason: 'peer-upgrade-required',
              plugins: [],
            }
          }
          if (!res.ok || !res.data) {
            return {
              nodeId: peer.nodeId,
              displayName: peer.displayName,
              isSelf: false,
              health: peer.health,
              cordisxVersion: peer.cordisxVersion,
              platform: `${peer.capabilities.os}-${peer.capabilities.arch}`,
              updateSupported: false,
              unsupportedReason: `probe-failed-${res.status}`,
              plugins: [],
            }
          }
          return {
            ...res.data,
            nodeId: peer.nodeId,
            displayName: peer.displayName,
            isSelf: false,
            health: peer.health,
            updateSupported: true,
          }
        } catch {
          return {
            nodeId: peer.nodeId,
            displayName: peer.displayName,
            isSelf: false,
            health: peer.health,
            cordisxVersion: peer.cordisxVersion,
            platform: `${peer.capabilities.os}-${peer.capabilities.arch}`,
            updateSupported: false,
            unsupportedReason: 'peer-unreachable',
            plugins: [],
          }
        }
      }),
    )

    const nodes: MeshNodeUpdateStatus[] = [
      selfStatus,
      ...peerResults.map(r => (r.status === 'fulfilled' ? r.value : null)).filter((x): x is MeshNodeUpdateStatus =>
        x !== null
      ),
    ]
    return {
      schemaVersion: MESH_SCHEMA_VERSION,
      contract: MESH_SYSTEM_UPDATE_CONTRACT,
      ok: true,
      latestHostVersion,
      checkedAtMs: this.now(),
      nodes,
    }
  }

  async startBatch(
    service: MeshNodeService,
    input: { readonly nodeIds: readonly string[]; readonly request: MeshSystemUpdateRequest },
  ): Promise<
    | { readonly ok: true; readonly batch: MeshFleetUpdateBatch }
    | { readonly ok: false; readonly status: 400; readonly reason: string }
  > {
    const uniqueIds = [...new Set(input.nodeIds.map(id => id.trim()).filter(Boolean))]
    if (uniqueIds.length === 0 || uniqueIds.some(id => !isValidMeshNodeId(id))) {
      return { ok: false, status: 400, reason: 'invalid-node-ids' }
    }
    const status = await service.getStatus()
    const peerById = new Map(status.peers.map(p => [p.nodeId, p]))
    const selfId = status.self.nodeId
    const remoteIds = uniqueIds.filter(id => id !== selfId)
    const includesSelf = uniqueIds.includes(selfId)
    const now = this.now()

    const dispatchRemote = async (nodeId: string): Promise<MeshFleetBatchNodeEntry> => {
      const peer = peerById.get(nodeId)
      if (!peer) {
        return {
          nodeId,
          displayName: nodeId,
          isSelf: false,
          phase: 'failed',
          plugins: [],
          error: 'peer-not-found',
          updatedAtMs: this.now(),
          completedAtMs: this.now(),
        }
      }
      if (peer.health === 'offline') {
        return {
          nodeId,
          displayName: peer.displayName,
          isSelf: false,
          phase: 'failed',
          currentHostVersion: peer.cordisxVersion,
          plugins: [],
          error: 'peer-offline',
          updatedAtMs: this.now(),
          completedAtMs: this.now(),
        }
      }
      try {
        const res = await service.httpClient.requestPeerJson<
          { readonly ok: boolean; readonly job?: MeshSystemUpdateJob; readonly error?: string }
        >({
          peer,
          method: 'POST',
          pathAndQuery: '/mesh/v1/system/update',
          body: input.request,
          timeoutMs: 10_000,
        })
        if (!res.ok || !res.data?.job) {
          const reason = res.status === 404 || res.status === 405
            ? 'peer-upgrade-required'
            : (res.data?.error ?? `http-${res.status}`)
          return {
            nodeId,
            displayName: peer.displayName,
            isSelf: false,
            phase: 'failed',
            currentHostVersion: peer.cordisxVersion,
            plugins: [],
            error: reason,
            updatedAtMs: this.now(),
            completedAtMs: this.now(),
          }
        }
        const job = res.data.job
        return {
          nodeId,
          displayName: peer.displayName,
          isSelf: false,
          phase: job.phase,
          jobId: job.jobId,
          currentHostVersion: job.currentHostVersion,
          ...(job.targetHostVersion ? { targetHostVersion: job.targetHostVersion } : {}),
          ...(job.hostStatus ? { hostStatus: job.hostStatus } : {}),
          plugins: job.plugins,
          updatedAtMs: job.updatedAtMs,
        }
      } catch (err) {
        return {
          nodeId,
          displayName: peer.displayName,
          isSelf: false,
          phase: 'failed',
          currentHostVersion: peer.cordisxVersion,
          plugins: [],
          error: err instanceof Error ? err.message : String(err),
          updatedAtMs: this.now(),
          completedAtMs: this.now(),
        }
      }
    }

    // Dispatch all remote peers concurrently FIRST so self never restarts before peers receive the command.
    const settledRemotes = await Promise.allSettled(remoteIds.map(dispatchRemote))
    const entries: MeshFleetBatchNodeEntry[] = settledRemotes.map((r, idx) =>
      r.status === 'fulfilled'
        ? r.value
        : {
          nodeId: remoteIds[idx]!,
          displayName: peerById.get(remoteIds[idx]!)?.displayName ?? remoteIds[idx]!,
          isSelf: false,
          phase: 'failed',
          plugins: [],
          error: r.reason instanceof Error ? r.reason.message : String(r.reason),
          updatedAtMs: this.now(),
          completedAtMs: this.now(),
        }
    )

    if (includesSelf) {
      const started = service.systemUpdate.startUpdate(input.request)
      if (!started.ok) {
        entries.unshift({
          nodeId: selfId,
          displayName: status.self.displayName,
          isSelf: true,
          phase: 'failed',
          currentHostVersion: status.self.cordisxVersion,
          plugins: [],
          error: started.code,
          updatedAtMs: this.now(),
          completedAtMs: this.now(),
        })
      } else {
        const job = started.job
        entries.unshift({
          nodeId: selfId,
          displayName: status.self.displayName,
          isSelf: true,
          phase: job.phase,
          jobId: job.jobId,
          currentHostVersion: job.currentHostVersion,
          ...(job.targetHostVersion ? { targetHostVersion: job.targetHostVersion } : {}),
          ...(job.hostStatus ? { hostStatus: job.hostStatus } : {}),
          plugins: job.plugins,
          updatedAtMs: job.updatedAtMs,
        })
      }
    }

    const batch: MeshFleetUpdateBatch = {
      batchId: `batch_${randomUUID().replace(/-/gu, '').slice(0, 16)}`,
      startedAtMs: now,
      updatedAtMs: this.now(),
      status: summarizeBatchStatus(entries),
      request: input.request,
      nodes: entries,
    }
    return { ok: true, batch: this.saveBatch(batch) }
  }

  async getBatch(service: MeshNodeService, batchId: string): Promise<MeshFleetUpdateBatch | null> {
    const existing = this.batches.get(batchId)
    if (!existing) return null
    if (existing.status !== 'running') return existing
    const status = await service.getStatus()
    const peerById = new Map(status.peers.map(p => [p.nodeId, p]))

    const updatedNodes = await Promise.all(
      existing.nodes.map(async (entry): Promise<MeshFleetBatchNodeEntry> => {
        if (entry.phase === 'completed' || entry.phase === 'failed' || !entry.jobId) return entry
        if (entry.isSelf) {
          const job = service.systemUpdate.getJob(entry.jobId)
          if (!job) return entry
          return {
            ...entry,
            phase: job.phase,
            currentHostVersion: job.currentHostVersion,
            ...(job.targetHostVersion ? { targetHostVersion: job.targetHostVersion } : {}),
            ...(job.hostStatus ? { hostStatus: job.hostStatus } : {}),
            plugins: job.plugins,
            ...(job.restartScheduled !== undefined ? { restartScheduled: job.restartScheduled } : {}),
            ...(job.error ? { error: job.error } : {}),
            updatedAtMs: job.updatedAtMs,
            ...(job.completedAtMs ? { completedAtMs: job.completedAtMs } : {}),
          }
        }
        const peer = peerById.get(entry.nodeId)
        if (!peer) return entry
        try {
          const res = await service.httpClient.requestPeerJson<
            { readonly ok: boolean; readonly job?: MeshSystemUpdateJob }
          >({
            peer,
            method: 'GET',
            pathAndQuery: `/mesh/v1/system/update/${encodeURIComponent(entry.jobId)}`,
            timeoutMs: PEER_TIMEOUT_MS,
          })
          if (res.ok && res.data?.job) {
            const job = res.data.job
            return {
              ...entry,
              phase: job.phase,
              currentHostVersion: job.currentHostVersion,
              ...(job.targetHostVersion ? { targetHostVersion: job.targetHostVersion } : {}),
              ...(job.hostStatus ? { hostStatus: job.hostStatus } : {}),
              plugins: job.plugins,
              ...(job.restartScheduled !== undefined ? { restartScheduled: job.restartScheduled } : {}),
              ...(job.error ? { error: job.error } : {}),
              updatedAtMs: job.updatedAtMs,
              ...(job.completedAtMs ? { completedAtMs: job.completedAtMs } : {}),
            }
          }
        } catch {
          // Transient connection drop while peer restarts its service.
          if (entry.phase === 'restarting' || entry.restartScheduled) {
            return { ...entry, phase: 'restarting', updatedAtMs: this.now() }
          }
        }
        // Fallback: if peer already came back on the target version during restart, mark completed.
        if (entry.targetHostVersion && peer.health !== 'offline' && peer.cordisxVersion === entry.targetHostVersion) {
          return {
            ...entry,
            phase: 'completed',
            currentHostVersion: peer.cordisxVersion,
            hostStatus: 'updated',
            updatedAtMs: this.now(),
            completedAtMs: this.now(),
          }
        }
        return entry
      }),
    )

    const updated: MeshFleetUpdateBatch = {
      ...existing,
      updatedAtMs: this.now(),
      status: summarizeBatchStatus(updatedNodes),
      nodes: updatedNodes,
    }
    return this.saveBatch(updated)
  }
}

export function createNodeSystemUpdateManagers(input: {
  readonly homeDir: string
  readonly cordisxVersion?: string
  readonly getIdentity: () => { readonly nodeId: string; readonly displayName: string; readonly platform: string }
  readonly now?: () => number
}): { readonly systemUpdate: MeshSystemUpdateManager; readonly fleetUpdate: MeshFleetUpdateCoordinator } {
  const now = input.now ?? Date.now
  return {
    systemUpdate: new MeshSystemUpdateManager({
      homeDir: input.homeDir,
      currentHostVersion: input.cordisxVersion ?? resolveDefaultCordisxVersion(),
      getIdentity: input.getIdentity,
      now,
    }),
    fleetUpdate: new MeshFleetUpdateCoordinator({ now }),
  }
}
