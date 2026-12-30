import type {
  CordisXModelDescriptor,
  CordisXNativeGroupSummary,
  CordisXNativeProjectSummary,
  CordisXSessionRunState,
  CordisXSessionSummary,
  CordisXTurnProjection,
} from '../contracts.js'

const VALID_RUN_STATES = new Set<CordisXSessionRunState>([
  'idle',
  'running',
  'awaiting-approval',
  'interrupted',
  'error',
])
const VALID_TURN_STATES = new Set<CordisXTurnProjection['state']>([
  'in-progress',
  'completed',
  'interrupted',
  'failed',
  'unknown',
])

export function extractRemoteLiveStatusFields(
  raw: Partial<CordisXSessionSummary> & { readonly status?: string },
): Pick<CordisXSessionSummary, 'runState' | 'activeTurn' | 'lastTurnState' | 'pendingApproval'> {
  const runState = typeof raw.runState === 'string' && VALID_RUN_STATES.has(raw.runState)
    ? raw.runState
    : raw.status === 'running'
    ? 'running'
    : raw.status === 'failed'
    ? 'error'
    : undefined
  const activeTurn = typeof raw.activeTurn === 'boolean'
    ? raw.activeTurn
    : runState === 'running' || runState === 'awaiting-approval'
    ? true
    : undefined
  const lastTurnState = typeof raw.lastTurnState === 'string' && VALID_TURN_STATES.has(raw.lastTurnState)
    ? raw.lastTurnState
    : undefined
  const pendingApproval = typeof raw.pendingApproval === 'boolean'
    ? raw.pendingApproval
    : runState === 'awaiting-approval'
    ? true
    : undefined
  return {
    ...(runState !== undefined ? { runState } : {}),
    ...(activeTurn !== undefined ? { activeTurn } : {}),
    ...(lastTurnState !== undefined ? { lastTurnState } : {}),
    ...(pendingApproval !== undefined ? { pendingApproval } : {}),
  }
}
import type { MeshHttpResponse } from '../mesh/http-client.js'
import type { MeshTaskListResponse, MeshTaskSummary } from '../mesh/protocol-v1.js'
import type { MeshTasksModelsWireResponse } from './mesh-peer-provider.js'

export const MESH_PEER_MODELS_FRESH_TTL_MS = 60_000
export const MESH_PEER_MODELS_STALE_TTL_MS = 5 * 60_000
export const MESH_PEER_MODELS_ERROR_COOLDOWN_MS = 30_000

export const MESH_PEER_SESSIONS_FRESH_TTL_MS = 15_000
export const MESH_PEER_SESSIONS_STALE_TTL_MS = 5 * 60_000
export const MESH_PEER_SESSIONS_ERROR_COOLDOWN_MS = 30_000

export type MeshPeerListWireResponse = MeshTaskListResponse & {
  readonly fullSessions?: readonly CordisXSessionSummary[]
  readonly nativeGroups?: readonly CordisXNativeGroupSummary[]
  readonly nativeProjects?: readonly CordisXNativeProjectSummary[]
}

export interface MeshPeerReadCacheOptions {
  readonly now?: () => number
  readonly modelsFreshTtlMs?: number
  readonly modelsStaleTtlMs?: number
  readonly modelsErrorCooldownMs?: number
  readonly sessionsFreshTtlMs?: number
  readonly sessionsStaleTtlMs?: number
  readonly sessionsErrorCooldownMs?: number
  readonly onSessionsUpdated?: () => void
}

interface CacheEntry<T> {
  value?: T
  fingerprint?: string
  fetchedAt?: number
  errorAt?: number
  lastError?: MeshHttpResponse<never>
}

function isAuthFailure(status: number): boolean {
  return status === 401 || status === 403
}

function extractRawSessions(
  data: MeshPeerListWireResponse,
): readonly (CordisXSessionSummary | MeshTaskSummary)[] {
  return Array.isArray(data.fullSessions) ? data.fullSessions : (data.sessions ?? [])
}

function sessionsFingerprint(items: readonly (CordisXSessionSummary | MeshTaskSummary)[]): string {
  const parts: string[] = []
  for (const item of items) {
    const asSummary = item as Partial<CordisXSessionSummary>
    const asTask = item as Partial<MeshTaskSummary>
    const providerId = asSummary.ref?.providerId ?? asTask.providerId ?? ''
    const remoteSessionId = asSummary.ref?.remoteSessionId ?? asTask.remoteSessionId ?? ''
    const updatedAt = asSummary.updatedAt ?? asTask.updatedAt ?? ''
    const title = asSummary.title ?? asTask.title ?? ''
    const state = asSummary.state ?? asTask.status ?? ''
    const runState = asSummary.runState ?? asTask.runState ?? ''
    const activeTurn = (asSummary.activeTurn ?? asTask.activeTurn) === true ? '1' : '0'
    const lastTurnState = asSummary.lastTurnState ?? asTask.lastTurnState ?? ''
    const pendingApproval = (asSummary.pendingApproval ?? asTask.pendingApproval) === true ? '1' : '0'
    const pinned = asSummary.pinned === true ? '1' : '0'
    const pinnedOrder = typeof asSummary.pinnedOrder === 'number' ? String(asSummary.pinnedOrder) : ''
    parts.push(
      `${providerId}\0${remoteSessionId}\0${updatedAt}\0${title}\0${state}\0${runState}\0${activeTurn}\0${lastTurnState}\0${pendingApproval}\0${pinned}\0${pinnedOrder}`,
    )
  }
  parts.sort()
  return parts.join('\n')
}

export function formatMeshModelsCacheKey(zoneId: string | undefined, principalKey: string): string {
  return `${zoneId ?? ''}::${principalKey}`
}

export function formatMeshSessionsCacheKey(input: {
  readonly zoneId?: string | undefined
  readonly principalKey: string
  readonly cwd?: string | undefined
  readonly searchTerm?: string | undefined
  readonly includeArchived?: boolean | undefined
  readonly limit: number
}): string {
  return [
    input.zoneId ?? '',
    input.principalKey,
    input.cwd ?? '',
    input.searchTerm ?? '',
    input.includeArchived ? '1' : '0',
    String(input.limit),
  ].join('::')
}

/**
 * Per-peer coalescing + SWR read cache shared across all `MeshPeerProviderConnection`
 * instances belonging to the same Mesh peer node.
 */
export class MeshPeerReadCache {
  private readonly now: () => number
  private readonly modelsFreshTtlMs: number
  private readonly modelsStaleTtlMs: number
  private readonly modelsErrorCooldownMs: number
  private readonly sessionsFreshTtlMs: number
  private readonly sessionsStaleTtlMs: number
  private readonly sessionsErrorCooldownMs: number
  private onSessionsUpdated: (() => void) | undefined

  private readonly modelsByKey = new Map<string, CacheEntry<readonly CordisXModelDescriptor[]>>()
  private readonly modelsInFlight = new Map<string, Promise<MeshHttpResponse<MeshTasksModelsWireResponse>>>()
  private readonly sessionsByKey = new Map<string, CacheEntry<MeshPeerListWireResponse>>()
  private readonly sessionsInFlight = new Map<string, Promise<MeshHttpResponse<MeshPeerListWireResponse>>>()
  private modelsEpoch = 0
  private sessionsEpoch = 0

  constructor(options: MeshPeerReadCacheOptions = {}) {
    this.now = options.now ?? Date.now
    this.modelsFreshTtlMs = options.modelsFreshTtlMs ?? MESH_PEER_MODELS_FRESH_TTL_MS
    this.modelsStaleTtlMs = options.modelsStaleTtlMs ?? MESH_PEER_MODELS_STALE_TTL_MS
    this.modelsErrorCooldownMs = options.modelsErrorCooldownMs ?? MESH_PEER_MODELS_ERROR_COOLDOWN_MS
    this.sessionsFreshTtlMs = options.sessionsFreshTtlMs ?? MESH_PEER_SESSIONS_FRESH_TTL_MS
    this.sessionsStaleTtlMs = options.sessionsStaleTtlMs ?? MESH_PEER_SESSIONS_STALE_TTL_MS
    this.sessionsErrorCooldownMs = options.sessionsErrorCooldownMs ?? MESH_PEER_SESSIONS_ERROR_COOLDOWN_MS
    this.onSessionsUpdated = options.onSessionsUpdated
  }

  setOnSessionsUpdated(listener: (() => void) | undefined): void {
    this.onSessionsUpdated = listener
  }

  seedModels(
    zoneId: string | undefined,
    models: readonly CordisXModelDescriptor[],
    principalKey = 'owner:local-owner:admin',
  ): void {
    const key = formatMeshModelsCacheKey(zoneId, principalKey)
    this.modelsByKey.set(key, {
      value: models,
      fetchedAt: this.now(),
    })
  }

  async getModels(
    key: string,
    nodeId: string,
    fetcher: () => Promise<MeshHttpResponse<MeshTasksModelsWireResponse>>,
  ): Promise<MeshHttpResponse<MeshTasksModelsWireResponse>> {
    const now = this.now()
    const entry = this.modelsByKey.get(key)
    if (entry?.value !== undefined && entry.fetchedAt !== undefined) {
      const age = now - entry.fetchedAt
      if (age < this.modelsFreshTtlMs) {
        return { ok: true, status: 200, data: { schemaVersion: 'mesh/v1', ok: true, nodeId, models: entry.value } }
      }
      if (age < this.modelsStaleTtlMs) {
        const inCooldown = entry.errorAt !== undefined && now - entry.errorAt < this.modelsErrorCooldownMs
        if (!inCooldown && !this.modelsInFlight.has(key)) {
          void this.refreshModels(key, fetcher, false)
        }
        return { ok: true, status: 200, data: { schemaVersion: 'mesh/v1', ok: true, nodeId, models: entry.value } }
      }
    }
    if (entry?.errorAt !== undefined && entry.lastError && now - entry.errorAt < this.modelsErrorCooldownMs) {
      return entry.lastError
    }
    return await this.refreshModels(key, fetcher, false)
  }

  private refreshModels(
    key: string,
    fetcher: () => Promise<MeshHttpResponse<MeshTasksModelsWireResponse>>,
    _background: boolean,
  ): Promise<MeshHttpResponse<MeshTasksModelsWireResponse>> {
    const existing = this.modelsInFlight.get(key)
    if (existing) return existing
    const epoch = this.modelsEpoch
    let promise!: Promise<MeshHttpResponse<MeshTasksModelsWireResponse>>
    promise = (async () => {
      try {
        const res = await fetcher()
        if (this.modelsEpoch !== epoch) return res
        const current = this.modelsByKey.get(key) ?? {}
        if (res.ok && res.data && Array.isArray(res.data.models)) {
          this.modelsByKey.set(key, { value: res.data.models, fetchedAt: this.now() })
        } else if (!isAuthFailure(res.status)) {
          this.modelsByKey.set(key, {
            ...current,
            errorAt: this.now(),
            lastError: res as MeshHttpResponse<never>,
          })
        }
        return res
      } catch (error) {
        const errRes: MeshHttpResponse<MeshTasksModelsWireResponse> = {
          ok: false,
          status: 503,
          errorCode: 'PEER_UNREACHABLE',
          errorMessage: error instanceof Error ? error.message : String(error),
        }
        if (this.modelsEpoch === epoch) {
          const current = this.modelsByKey.get(key) ?? {}
          this.modelsByKey.set(key, {
            ...current,
            errorAt: this.now(),
            lastError: errRes as MeshHttpResponse<never>,
          })
        }
        return errRes
      } finally {
        if (this.modelsInFlight.get(key) === promise) this.modelsInFlight.delete(key)
      }
    })()
    this.modelsInFlight.set(key, promise)
    return promise
  }

  async listPeerSessions(
    key: string,
    fetcher: () => Promise<MeshHttpResponse<MeshPeerListWireResponse>>,
  ): Promise<MeshHttpResponse<MeshPeerListWireResponse>> {
    const now = this.now()
    const entry = this.sessionsByKey.get(key)
    if (entry?.value !== undefined && entry.fetchedAt !== undefined) {
      const age = now - entry.fetchedAt
      if (age < this.sessionsFreshTtlMs) {
        return { ok: true, status: 200, data: entry.value }
      }
      if (age < this.sessionsStaleTtlMs) {
        const inCooldown = entry.errorAt !== undefined && now - entry.errorAt < this.sessionsErrorCooldownMs
        if (!inCooldown && !this.sessionsInFlight.has(key)) {
          void this.refreshSessions(key, fetcher, entry.fingerprint)
        }
        return { ok: true, status: 200, data: entry.value }
      }
    }
    if (entry?.errorAt !== undefined && entry.lastError && now - entry.errorAt < this.sessionsErrorCooldownMs) {
      return entry.lastError
    }
    return await this.refreshSessions(key, fetcher, undefined)
  }

  private refreshSessions(
    key: string,
    fetcher: () => Promise<MeshHttpResponse<MeshPeerListWireResponse>>,
    previousFingerprint: string | undefined,
  ): Promise<MeshHttpResponse<MeshPeerListWireResponse>> {
    const existing = this.sessionsInFlight.get(key)
    if (existing) return existing
    const epoch = this.sessionsEpoch
    let promise!: Promise<MeshHttpResponse<MeshPeerListWireResponse>>
    promise = (async () => {
      try {
        const res = await fetcher()
        if (this.sessionsEpoch !== epoch) return res
        const current = this.sessionsByKey.get(key) ?? {}
        if (res.ok && res.data) {
          const nextFingerprint = sessionsFingerprint(extractRawSessions(res.data))
          this.sessionsByKey.set(key, {
            value: res.data,
            fingerprint: nextFingerprint,
            fetchedAt: this.now(),
          })
          if (previousFingerprint !== undefined && nextFingerprint !== previousFingerprint) {
            try {
              this.onSessionsUpdated?.()
            } catch {
              // Ignore catalog notification listener errors.
            }
          }
        } else if (!isAuthFailure(res.status)) {
          this.sessionsByKey.set(key, {
            ...current,
            errorAt: this.now(),
            lastError: res as MeshHttpResponse<never>,
          })
        }
        return res
      } catch (error) {
        const errRes: MeshHttpResponse<MeshPeerListWireResponse> = {
          ok: false,
          status: 503,
          errorCode: 'PEER_UNREACHABLE',
          errorMessage: error instanceof Error ? error.message : String(error),
        }
        if (this.sessionsEpoch === epoch) {
          const current = this.sessionsByKey.get(key) ?? {}
          this.sessionsByKey.set(key, {
            ...current,
            errorAt: this.now(),
            lastError: errRes as MeshHttpResponse<never>,
          })
        }
        return errRes
      } finally {
        if (this.sessionsInFlight.get(key) === promise) this.sessionsInFlight.delete(key)
      }
    })()
    this.sessionsInFlight.set(key, promise)
    return promise
  }

  invalidateSessions(): void {
    this.sessionsEpoch += 1
    this.sessionsByKey.clear()
    this.sessionsInFlight.clear()
  }

  clear(): void {
    this.modelsEpoch += 1
    this.sessionsEpoch += 1
    this.modelsByKey.clear()
    this.modelsInFlight.clear()
    this.sessionsByKey.clear()
    this.sessionsInFlight.clear()
  }
}
