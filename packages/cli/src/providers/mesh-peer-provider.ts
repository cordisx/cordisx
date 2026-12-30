import { randomUUID } from 'node:crypto'
import type {
  CordisXModelDescriptor,
  CordisXPlatformDiagnostic,
  CordisXPlatformModelRef,
  CordisXPlatformResult,
  CordisXPlatformSessionRef,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskControlInput,
  CordisXTaskControlOutcome,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
} from '../contracts.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { MeshAuth } from '../mesh/auth.js'
import type { MeshPeerHttpClient, MeshSseSubscription } from '../mesh/http-client.js'
import { currentMeshPrincipal } from '../mesh/principal-context.js'
import {
  canMeshEdgeControl,
  formatMeshProviderId,
  MESH_SCHEMA_VERSION,
  type MeshEdgeControlAction,
  type MeshNodeDescriptor,
  type MeshPeerLinkPolicy,
  type MeshPrincipalAssertion,
  type MeshRbacAction,
  type MeshTaskCreateRequest,
  type MeshTaskCreateResponse,
  type MeshTaskListRequest,
  type MeshTaskReadRequest,
  type MeshTaskReadResponse,
  type MeshTaskSummary,
  type MeshTaskTurnRequest,
  type MeshTaskTurnResponse,
  type MeshZoneId,
} from '../mesh/protocol-v1.js'
import type { CordisXTaskStreamEvent } from '../platform-task-stream.js'
import type {
  ProviderConnection,
  ProviderConnectionState,
  ProviderConnectionStatus,
  ProviderLifecycleSignal,
} from './contracts.js'
import {
  extractRemoteLiveStatusFields,
  formatMeshModelsCacheKey,
  formatMeshSessionsCacheKey,
  type MeshPeerListWireResponse,
  type MeshPeerReadCache,
} from './mesh-peer-read-cache.js'

export interface MeshRemoteProviderCatalogEntry {
  readonly providerId: string
  readonly displayName: string
  readonly runtimeId?: string
  readonly serviceId?: string
  readonly serviceLabel?: string
}

export interface MeshTasksModelsWireResponse {
  readonly schemaVersion: 'mesh/v1'
  readonly ok: true
  readonly nodeId: string
  readonly displayName?: string
  readonly providers?: readonly MeshRemoteProviderCatalogEntry[]
  readonly models: readonly CordisXModelDescriptor[]
}

export interface MeshPeerProviderConnectionOptions {
  readonly peer: MeshNodeDescriptor
  readonly remoteProviderId: string
  readonly remoteDisplayName?: string
  readonly runtimeId?: string
  readonly serviceId?: string
  readonly serviceLabel?: string
  readonly zoneId?: MeshZoneId
  readonly generation?: string
  readonly listTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly getPeerDescriptor: () => MeshNodeDescriptor | undefined
  readonly getLinkPolicy?: () => MeshPeerLinkPolicy | undefined
  readonly getAuth: () => MeshAuth | undefined
  readonly httpClient: MeshPeerHttpClient
  readonly realtimeHub?: SessionRealtimeHub
  readonly peerCache?: MeshPeerReadCache
}

function mapHttpFailureToDiagnostic(
  status: number,
  message: string,
  peerLabel: string,
): CordisXPlatformDiagnostic {
  if (status === 401 || status === 403) {
    return {
      code: 'permission-denied',
      message: message || `Access denied by Mesh peer ${peerLabel}`,
      retryable: false,
    }
  }
  if (status === 404) {
    return {
      code: 'task-not-found',
      message: message || `Session not found on Mesh peer ${peerLabel}`,
      retryable: false,
    }
  }
  if (status === 400) {
    return {
      code: 'invalid-request',
      message: message || `Invalid request rejected by Mesh peer ${peerLabel}`,
      retryable: false,
    }
  }
  return {
    code: 'adapter-unavailable',
    message: message || `Mesh peer ${peerLabel} is unavailable`,
    retryable: true,
  }
}

/**
 * `ProviderConnection` adapter projecting a paired Mesh peer's runtime provider
 * into `ProviderFleet` as `mesh:<nodeId>:<remoteProviderId>` with `hostId: nodeId`.
 */
export class MeshPeerProviderConnection implements ProviderConnection {
  readonly providerId: `mesh:${string}:${string}`
  readonly peerNodeId: string
  readonly remoteProviderId: string
  readonly generation: string
  readonly runtimeId: string | undefined
  readonly serviceId: string | undefined
  readonly serviceLabel: string | undefined
  private displayNameValue: string
  private state: ProviderConnectionState
  private cachedModels: readonly CordisXModelDescriptor[] = []
  private cachedSessions = new Map<string, CordisXSessionSummary>()
  private readonly listTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly lifecycleListeners = new Set<(event: ProviderLifecycleSignal) => void>()
  private readonly activeSessionStreams = new Map<string, MeshSseSubscription>()

  constructor(private readonly options: MeshPeerProviderConnectionOptions) {
    this.peerNodeId = options.peer.nodeId
    this.remoteProviderId = options.remoteProviderId
    this.providerId = formatMeshProviderId(options.peer.nodeId, options.remoteProviderId)
    this.generation = options.generation
      ?? `mesh-gen:${options.peer.nodeId}:${options.remoteProviderId}:${randomUUID()}`
    this.runtimeId = options.runtimeId
    this.serviceId = options.serviceId
    this.serviceLabel = options.serviceLabel
    const remoteName = options.remoteDisplayName ?? options.remoteProviderId
    this.displayNameValue = `${options.peer.displayName} · ${remoteName}`
    this.state = options.peer.health === 'offline' ? 'unavailable' : 'ready'
    this.listTimeoutMs = options.listTimeoutMs ?? 4_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
  }

  get displayName(): string {
    return this.displayNameValue
  }

  get cachedSessionSummaries(): readonly CordisXSessionSummary[] {
    return [...this.cachedSessions.values()]
  }

  updatePeerState(peer: MeshNodeDescriptor | undefined): void {
    if (!peer || peer.health === 'offline') {
      this.state = 'unavailable'
      this.closeAllStreams()
      return
    }
    const remoteName = this.options.remoteDisplayName ?? this.remoteProviderId
    this.displayNameValue = `${peer.displayName} · ${remoteName}`
    if (this.state !== 'closed') {
      this.state = peer.health === 'draining' ? 'draining' : 'ready'
    }
  }

  status(): ProviderConnectionStatus {
    const peer = this.options.getPeerDescriptor()
    const effectiveState: ProviderConnectionState = this.state === 'closed'
      ? 'closed'
      : !peer || peer.health === 'offline'
      ? 'unavailable'
      : this.state
    return {
      providerId: this.providerId,
      displayName: this.displayNameValue,
      generation: this.generation,
      state: effectiveState,
      ...(effectiveState === 'unavailable'
        ? {
          diagnostic: {
            code: 'adapter-unavailable',
            message: `Peer ${peer?.displayName ?? this.peerNodeId} is offline`,
            retryable: true,
          },
        }
        : {}),
      external: true,
      nativeCurrentConnection: false,
      rawBridgeExposed: false,
    }
  }

  private resolveActivePeer():
    | { readonly ok: true; readonly peer: MeshNodeDescriptor; readonly auth: MeshAuth }
    | { readonly ok: false; readonly error: CordisXPlatformDiagnostic }
  {
    if (this.state === 'closed') {
      return {
        ok: false,
        error: { code: 'adapter-unavailable', message: `Mesh provider ${this.providerId} is closed`, retryable: false },
      }
    }
    const peer = this.options.getPeerDescriptor()
    if (!peer || peer.health === 'offline') {
      return {
        ok: false,
        error: {
          code: 'adapter-unavailable',
          message: `Peer ${peer?.displayName ?? this.peerNodeId} is offline`,
          retryable: true,
        },
      }
    }
    const auth = this.options.getAuth()
    if (!auth) {
      return {
        ok: false,
        error: { code: 'adapter-unavailable', message: 'Local Mesh service is not initialized', retryable: true },
      }
    }
    return { ok: true, peer, auth }
  }

  private prepareAuthorizedAssertion(
    auth: MeshAuth,
    action: MeshRbacAction,
    remoteSessionId?: string,
  ):
    | { readonly ok: true; readonly assertion: MeshPrincipalAssertion }
    | { readonly ok: false; readonly error: CordisXPlatformDiagnostic }
  {
    const linkPolicy = this.options.getLinkPolicy?.()
    if (linkPolicy) {
      const edgeAction: MeshEdgeControlAction = action === 'session.write'
        ? 'outbound.manage'
        : 'outbound.observe'
      if (!canMeshEdgeControl(linkPolicy.controlDirection, edgeAction)) {
        return {
          ok: false,
          error: {
            code: 'permission-denied',
            message: `Forbidden by Mesh edge link policy (${linkPolicy.controlDirection} disallows ${edgeAction})`,
            retryable: false,
          },
        }
      }
    }
    const principal = currentMeshPrincipal()
    const effectiveZoneId = this.options.zoneId ?? linkPolicy?.zoneId ?? auth.zoneId
    const assertion = auth.signPrincipalAssertion(principal, {
      ...(effectiveZoneId ? { zoneId: effectiveZoneId } : {}),
    })
    const decision = auth.authorizeAction(assertion, action, {
      localOrMeshProviderId: this.providerId,
      ...(remoteSessionId ? { remoteSessionId } : {}),
    })
    if (!decision.ok) {
      return {
        ok: false,
        error: {
          code: 'permission-denied',
          message: `Forbidden by Mesh RBAC (${decision.reason})`,
          retryable: false,
        },
      }
    }
    return { ok: true, assertion }
  }

  private projectRemoteModel(model: CordisXModelDescriptor): CordisXModelDescriptor {
    return {
      ...model,
      contract: 'cordisx.platform-model/v1',
      schemaVersion: 1,
      hostId: this.peerNodeId,
      ref: {
        providerId: this.providerId,
        modelId: model.ref.modelId,
      },
    }
  }

  private projectRemoteSummary(
    raw: Partial<CordisXSessionSummary> & {
      readonly remoteSessionId?: string
      readonly modelId?: string
      readonly status?: string
    },
  ): CordisXSessionSummary {
    const remoteSessionId = raw.ref?.remoteSessionId ?? raw.remoteSessionId ?? ''
    const modelId = raw.model?.modelId ?? raw.modelId ?? 'default'
    const effectiveRuntimeId = raw.runtimeId ?? this.runtimeId
    const effectiveRuntime = raw.runtime ?? this.runtimeId
    const summary: CordisXSessionSummary = {
      contract: 'cordisx.platform-session/v1',
      schemaVersion: 1,
      ref: {
        providerId: this.providerId,
        remoteSessionId,
      },
      hostId: this.peerNodeId,
      ...(effectiveRuntimeId !== undefined ? { runtimeId: effectiveRuntimeId } : {}),
      ...(effectiveRuntime !== undefined ? { runtime: effectiveRuntime } : {}),
      ...(typeof raw.runtimeLabel === 'string' ? { runtimeLabel: raw.runtimeLabel } : {}),
      ...(typeof raw.reasoningEffort === 'string' ? { reasoningEffort: raw.reasoningEffort } : {}),
      ...(typeof raw.fastMode === 'boolean' ? { fastMode: raw.fastMode } : {}),
      model: {
        providerId: this.providerId,
        modelId,
      },
      cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
      state: raw.state === 'archived' || raw.state === 'deleted' || raw.state === 'unknown' ? raw.state : 'active',
      ...extractRemoteLiveStatusFields(raw),
      ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
      ...(typeof raw.preview === 'string' ? { preview: raw.preview } : {}),
      ...(raw.pinned === true ? { pinned: true } : {}),
      ...(typeof raw.pinnedOrder === 'number' && Number.isFinite(raw.pinnedOrder)
        ? { pinnedOrder: raw.pinnedOrder }
        : {}),
      ...(raw.archived === true ? { archived: true } : {}),
      ...(typeof raw.projectId === 'string' && raw.projectId ? { projectId: raw.projectId } : {}),
      ...(typeof raw.projectName === 'string' ? { projectName: raw.projectName } : {}),
      ...(typeof raw.groupId === 'string' && raw.groupId ? { groupId: raw.groupId } : {}),
      ...(typeof raw.groupName === 'string' ? { groupName: raw.groupName } : {}),
      ...(typeof raw.groupOrder === 'number' && Number.isFinite(raw.groupOrder)
        ? { groupOrder: raw.groupOrder }
        : {}),
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
      ...(typeof raw.createdAt === 'string' ? { createdAt: raw.createdAt } : {}),
    }
    if (remoteSessionId) {
      this.cachedSessions.set(remoteSessionId, summary)
      while (this.cachedSessions.size > 256) {
        const oldest = this.cachedSessions.keys().next().value
        if (oldest === undefined) break
        this.cachedSessions.delete(oldest)
      }
    }
    return summary
  }

  private projectRemoteProjection(raw: Record<string, unknown>, fallbackSessionId: string): CordisXSessionProjection {
    const summary = this.projectRemoteSummary(raw as Partial<CordisXSessionSummary>)
    const turns = Array.isArray(raw.turns) ? raw.turns : []
    return {
      ...(raw as unknown as CordisXSessionProjection),
      ...summary,
      ref: {
        providerId: this.providerId,
        remoteSessionId: summary.ref.remoteSessionId || fallbackSessionId,
      },
      hostId: this.peerNodeId,
      model: summary.model,
      turns,
    }
  }

  async listModels(): Promise<CordisXPlatformResult<readonly CordisXModelDescriptor[]>> {
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved
    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'mesh.view')
    if (!authz.ok) return authz

    const principal = currentMeshPrincipal()
    const peerCache = this.options.peerCache
    const zoneQuery = authz.assertion.zoneId ? `&zoneId=${encodeURIComponent(authz.assertion.zoneId)}` : ''
    const res = peerCache && principal.kind !== 'guest'
      ? await peerCache.getModels(
        formatMeshModelsCacheKey(authz.assertion.zoneId, `${principal.kind}:${principal.accountId}:${principal.role}`),
        resolved.peer.nodeId,
        async () =>
          await this.options.httpClient.requestPeerJson<MeshTasksModelsWireResponse>({
            peer: resolved.peer,
            method: 'GET',
            pathAndQuery: `/mesh/v1/tasks/models${
              authz.assertion.zoneId ? `?zoneId=${encodeURIComponent(authz.assertion.zoneId)}` : ''
            }`,
            principalAssertion: authz.assertion,
            authOverride: resolved.auth,
            timeoutMs: this.listTimeoutMs,
          }),
      )
      : await this.options.httpClient.requestPeerJson<MeshTasksModelsWireResponse>({
        peer: resolved.peer,
        method: 'GET',
        pathAndQuery: `/mesh/v1/tasks/models?providerId=${encodeURIComponent(this.remoteProviderId)}${zoneQuery}`,
        principalAssertion: authz.assertion,
        authOverride: resolved.auth,
        timeoutMs: this.listTimeoutMs,
      })
    if (!res.ok || !res.data || !Array.isArray(res.data.models)) {
      if (this.cachedModels.length > 0 && res.status >= 500) {
        return {
          ok: false,
          error: mapHttpFailureToDiagnostic(res.status, res.errorMessage ?? '', resolved.peer.displayName),
        }
      }
      return {
        ok: false,
        error: mapHttpFailureToDiagnostic(res.status, res.errorMessage ?? '', resolved.peer.displayName),
      }
    }
    const projected = res.data.models
      .filter(m => !m.ref?.providerId || m.ref.providerId === this.remoteProviderId)
      .map(m => this.projectRemoteModel(m))
    this.cachedModels = projected
    return { ok: true, value: projected }
  }

  async listSessions(
    input: Omit<CordisXTasksListInput, 'providerIds'>,
  ): Promise<
    CordisXPlatformResult<{
      readonly sessions: readonly CordisXSessionSummary[]
      readonly nextCursor?: string
    }>
  > {
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved

    const principal = currentMeshPrincipal()
    // Scoped guest share: never enumerate remote peer session list; only resolve the single scoped session if matching.
    if (principal.kind === 'guest') {
      if (principal.scope.providerId !== this.providerId) {
        return { ok: true, value: { sessions: [] } }
      }
      const read = await this.readSession({
        providerId: this.providerId,
        remoteSessionId: principal.scope.remoteSessionId,
      })
      if (!read.ok) return { ok: true, value: { sessions: [] } }
      const { turns: _turns, ...summary } = read.value
      return { ok: true, value: { sessions: [summary] } }
    }

    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'session.list')
    if (!authz.ok) return authz

    const peerCache = this.options.peerCache
    const usePeerCache = Boolean(peerCache && !input.cursor)
    const effectiveLimit = usePeerCache ? Math.max(input.limit ?? 30, 100) : input.limit
    const body: MeshTaskListRequest = {
      schemaVersion: MESH_SCHEMA_VERSION,
      assertion: authz.assertion,
      ...(usePeerCache ? {} : { providerId: this.remoteProviderId }),
      ...(authz.assertion.zoneId ? { zoneId: authz.assertion.zoneId } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(effectiveLimit !== undefined ? { limit: effectiveLimit } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.searchTerm ? { searchTerm: input.searchTerm } : {}),
      ...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
    }

    const res = usePeerCache && peerCache
      ? await peerCache.listPeerSessions(
        formatMeshSessionsCacheKey({
          zoneId: authz.assertion.zoneId,
          principalKey: `${principal.kind}:${principal.accountId}:${principal.role}`,
          cwd: input.cwd,
          searchTerm: input.searchTerm,
          includeArchived: input.includeArchived,
          limit: effectiveLimit!,
        }),
        async () =>
          await this.options.httpClient.requestPeerJson<MeshPeerListWireResponse>({
            peer: resolved.peer,
            method: 'POST',
            pathAndQuery: '/mesh/v1/tasks/list',
            body,
            principalAssertion: authz.assertion,
            authOverride: resolved.auth,
            timeoutMs: this.listTimeoutMs,
          }),
      )
      : await this.options.httpClient.requestPeerJson<MeshPeerListWireResponse>({
        peer: resolved.peer,
        method: 'POST',
        pathAndQuery: '/mesh/v1/tasks/list',
        body,
        principalAssertion: authz.assertion,
        authOverride: resolved.auth,
        timeoutMs: this.listTimeoutMs,
      })

    if (!res.ok || !res.data) {
      if (!res.ok && res.status !== 401 && res.status !== 403 && this.cachedSessions.size > 0) {
        return { ok: true, value: { sessions: [...this.cachedSessions.values()] } }
      }
      return {
        ok: false,
        error: mapHttpFailureToDiagnostic(res.status, res.errorMessage ?? '', resolved.peer.displayName),
      }
    }

    const allRawItems: readonly (CordisXSessionSummary | MeshTaskSummary)[] = Array.isArray(res.data.fullSessions)
      ? res.data.fullSessions
      : (res.data.sessions ?? [])
    const rawItems = usePeerCache
      ? allRawItems.filter(item => {
        const itemProviderId = (item as Partial<CordisXSessionSummary>).ref?.providerId
          ?? (item as Partial<MeshTaskSummary>).providerId
        return itemProviderId === this.remoteProviderId
      })
      : allRawItems
    const sessions = rawItems.map(item => this.projectRemoteSummary(item as Partial<CordisXSessionSummary>))
    if (!input.cursor && !input.searchTerm && !input.cwd) {
      const nextCache = new Map<string, CordisXSessionSummary>()
      for (const session of sessions) {
        if (!session.ref.remoteSessionId) continue
        nextCache.set(session.ref.remoteSessionId, session)
        while (nextCache.size > 256) {
          const oldest = nextCache.keys().next().value
          if (oldest === undefined) break
          nextCache.delete(oldest)
        }
      }
      this.cachedSessions = nextCache
    }
    return {
      ok: true,
      value: {
        sessions,
        ...(!usePeerCache && res.data.nextCursor ? { nextCursor: res.data.nextCursor } : {}),
        ...(Array.isArray(res.data.nativeGroups) && res.data.nativeGroups.length > 0
          ? { nativeGroups: res.data.nativeGroups }
          : {}),
        ...(Array.isArray(res.data.nativeProjects) && res.data.nativeProjects.length > 0
          ? { nativeProjects: res.data.nativeProjects }
          : {}),
      },
    }
  }

  async readSession(
    ref: CordisXPlatformSessionRef,
    options?: { readonly limit?: number; readonly beforeCursor?: string },
  ): Promise<CordisXPlatformResult<CordisXSessionProjection>> {
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved
    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'session.read', ref.remoteSessionId)
    if (!authz.ok) return authz

    const body: MeshTaskReadRequest = {
      schemaVersion: MESH_SCHEMA_VERSION,
      assertion: authz.assertion,
      providerId: this.remoteProviderId,
      remoteSessionId: ref.remoteSessionId,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.beforeCursor !== undefined ? { beforeCursor: options.beforeCursor } : {}),
      ...(authz.assertion.zoneId ? { zoneId: authz.assertion.zoneId } : {}),
    }
    const res = await this.options.httpClient.requestPeerJson<MeshTaskReadResponse>({
      peer: resolved.peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/read',
      body,
      principalAssertion: authz.assertion,
      authOverride: resolved.auth,
      timeoutMs: this.requestTimeoutMs,
    })
    if (!res.ok || !res.data || !res.data.session) {
      return {
        ok: false,
        error: mapHttpFailureToDiagnostic(res.status, res.errorMessage ?? '', resolved.peer.displayName),
      }
    }
    return {
      ok: true,
      value: this.projectRemoteProjection(res.data.session as Record<string, unknown>, ref.remoteSessionId),
    }
  }

  async createSession(
    input: {
      readonly model: CordisXPlatformModelRef
      readonly cwd: string
      readonly settings?: import('../platform-creation-settings.js').CordisXCreationSettings
      readonly developerInstructions?: string
      readonly effort?: 'low' | 'medium' | 'high' | 'xhigh'
      readonly approvalPolicy?: 'never' | 'on-request'
    },
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXSessionSummary>> {
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved
    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'session.write')
    if (!authz.ok) return authz
    if (beforeEffect && !beforeEffect()) {
      return {
        ok: false,
        error: { code: 'adapter-unavailable', message: 'Provider generation changed before dispatch', retryable: true },
      }
    }

    const body: MeshTaskCreateRequest = {
      schemaVersion: MESH_SCHEMA_VERSION,
      assertion: authz.assertion,
      operationId: `op_${randomUUID()}`,
      providerId: this.remoteProviderId,
      modelId: input.model.modelId,
      cwd: input.cwd,
      prompt: '',
      ...(authz.assertion.zoneId ? { zoneId: authz.assertion.zoneId } : {}),
      options: {
        ...(input.settings ? { settings: input.settings } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
      },
    }

    const res = await this.options.httpClient.requestPeerJson<MeshTaskCreateResponse>({
      peer: resolved.peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/create',
      body,
      principalAssertion: authz.assertion,
      authOverride: resolved.auth,
      timeoutMs: this.requestTimeoutMs,
    })
    if (!res.ok || !res.data || !res.data.remoteSessionId) {
      return {
        ok: false,
        error: mapHttpFailureToDiagnostic(res.status, res.errorMessage ?? '', resolved.peer.displayName),
      }
    }

    const summary = res.data.summary
      ? this.projectRemoteSummary(res.data.summary as Partial<CordisXSessionSummary>)
      : this.projectRemoteSummary({
        remoteSessionId: res.data.remoteSessionId,
        modelId: input.model.modelId,
        cwd: input.cwd,
        state: 'active',
        updatedAt: new Date().toISOString(),
      })

    this.options.peerCache?.invalidateSessions()
    this.ensureBackgroundSessionStream(summary.ref.remoteSessionId)
    return { ok: true, value: summary }
  }

  async submitTurn(
    input: {
      readonly session: CordisXPlatformSessionRef
      readonly message: string
      readonly operationId?: string
      readonly operationDigest?: string
    },
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTurnStart>> {
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved
    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'session.write', input.session.remoteSessionId)
    if (!authz.ok) return authz
    if (beforeEffect && !beforeEffect()) {
      return {
        ok: false,
        error: { code: 'adapter-unavailable', message: 'Provider generation changed before dispatch', retryable: true },
      }
    }

    this.ensureBackgroundSessionStream(input.session.remoteSessionId)

    const body: MeshTaskTurnRequest = {
      schemaVersion: MESH_SCHEMA_VERSION,
      assertion: authz.assertion,
      operationId: input.operationId ?? `op_${randomUUID()}`,
      providerId: this.remoteProviderId,
      remoteSessionId: input.session.remoteSessionId,
      action: 'send',
      prompt: input.message,
      ...(authz.assertion.zoneId ? { zoneId: authz.assertion.zoneId } : {}),
    }
    const res = await this.options.httpClient.requestPeerJson<MeshTaskTurnResponse>({
      peer: resolved.peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/turn',
      body,
      principalAssertion: authz.assertion,
      authOverride: resolved.auth,
      timeoutMs: this.requestTimeoutMs,
    })
    if (!res.ok || !res.data) {
      return {
        ok: false,
        error: mapHttpFailureToDiagnostic(res.status, res.errorMessage ?? '', resolved.peer.displayName),
      }
    }
    this.options.peerCache?.invalidateSessions()
    return {
      ok: true,
      value: {
        session: {
          providerId: this.providerId,
          remoteSessionId: input.session.remoteSessionId,
        },
        turnId: res.data.turnId ?? `turn_${randomUUID()}`,
      },
    }
  }

  async controlTurn(
    input: CordisXTurnControlInput,
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>> {
    if (input.action !== 'steer' && input.action !== 'interrupt') {
      return {
        ok: false,
        error: { code: 'invalid-request', message: `Unsupported Mesh turn control action: ${input.action}` },
      }
    }
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved
    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'session.write', input.session.remoteSessionId)
    if (!authz.ok) return authz
    if (beforeEffect && !beforeEffect()) {
      return {
        ok: false,
        error: { code: 'adapter-unavailable', message: 'Provider generation changed before dispatch', retryable: true },
      }
    }

    const body: MeshTaskTurnRequest = {
      schemaVersion: MESH_SCHEMA_VERSION,
      assertion: authz.assertion,
      operationId: `op_${randomUUID()}`,
      providerId: this.remoteProviderId,
      remoteSessionId: input.session.remoteSessionId,
      action: input.action,
      ...(authz.assertion.zoneId ? { zoneId: authz.assertion.zoneId } : {}),
      ...(input.action === 'steer' ? { prompt: input.message } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
    }
    const res = await this.options.httpClient.requestPeerJson<MeshTaskTurnResponse>({
      peer: resolved.peer,
      method: 'POST',
      pathAndQuery: '/mesh/v1/tasks/turn',
      body,
      principalAssertion: authz.assertion,
      authOverride: resolved.auth,
      timeoutMs: this.requestTimeoutMs,
    })
    if (!res.ok || !res.data) {
      return {
        ok: false,
        error: mapHttpFailureToDiagnostic(res.status, res.errorMessage ?? '', resolved.peer.displayName),
      }
    }
    return {
      ok: true,
      value: {
        action: input.action,
        session: {
          providerId: this.providerId,
          remoteSessionId: input.session.remoteSessionId,
        },
        ...(res.data.turnId ?? input.turnId ? { turnId: (res.data.turnId ?? input.turnId)! } : {}),
      },
    }
  }

  async controlSession(
    input: CordisXTaskControlInput,
    beforeEffect?: () => boolean,
  ): Promise<CordisXPlatformResult<CordisXTaskControlOutcome>> {
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved
    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'session.write', input.session.remoteSessionId)
    if (!authz.ok) return authz
    if (beforeEffect && !beforeEffect()) {
      return {
        ok: false,
        error: { code: 'adapter-unavailable', message: 'Provider generation changed before dispatch', retryable: true },
      }
    }
    if (input.action === 'continue') {
      const read = await this.readSession(input.session)
      if (!read.ok) return read
      this.options.peerCache?.invalidateSessions()
      const { turns: _turns, ...summary } = read.value
      return { ok: true, value: { action: 'continue', session: summary } }
    }
    return {
      ok: false,
      error: {
        code: 'adapter-read-only',
        message: `Session action "${input.action}" is not supported across Mesh peers in Phase 1`,
      },
    }
  }

  async decideApproval(): Promise<
    CordisXPlatformResult<
      { readonly turnId: string; readonly approvalId: string; readonly decision: 'approved' | 'denied' | 'cancelled' }
    >
  > {
    return {
      ok: false,
      error: { code: 'adapter-read-only', message: 'Cross-peer approval delegation is not enabled' },
    }
  }

  async requestMemberSelfIntroduction(): Promise<
    CordisXPlatformResult<{ readonly turnId: string; readonly messageId: string }>
  > {
    return {
      ok: false,
      error: { code: 'adapter-read-only', message: 'Self-introduction is local-only' },
    }
  }

  async cancelMemberSelfIntroduction(): Promise<CordisXPlatformResult<{ readonly turnId: string }>> {
    return {
      ok: false,
      error: { code: 'adapter-read-only', message: 'Self-introduction cancellation is local-only' },
    }
  }

  subscribeLifecycle(listener: (event: ProviderLifecycleSignal) => void): () => void {
    this.lifecycleListeners.add(listener)
    return () => {
      this.lifecycleListeners.delete(listener)
    }
  }

  /** Open a live SSE stream (`GET /mesh/v1/tasks/events`) for a specific remote session. */
  async openSessionEventStream(
    remoteSessionId: string,
    onEvent?: (event: CordisXTaskStreamEvent | Record<string, unknown>) => void,
  ): Promise<CordisXPlatformResult<MeshSseSubscription>> {
    const resolved = this.resolveActivePeer()
    if (!resolved.ok) return resolved
    const authz = this.prepareAuthorizedAssertion(resolved.auth, 'session.stream', remoteSessionId)
    if (!authz.ok) return authz

    const zoneQuery = authz.assertion.zoneId ? `&zoneId=${encodeURIComponent(authz.assertion.zoneId)}` : ''
    const query = `/mesh/v1/tasks/events?providerId=${encodeURIComponent(this.remoteProviderId)}&sessionId=${
      encodeURIComponent(remoteSessionId)
    }${zoneQuery}`
    const opened = await this.options.httpClient.openPeerSseStream({
      peer: resolved.peer,
      pathAndQuery: query,
      principalAssertion: authz.assertion,
      authOverride: resolved.auth,
      onFrame: frame => {
        if (!frame.data) return
        try {
          const parsed = JSON.parse(frame.data) as Record<string, unknown>
          const rewritten = this.ingestRemoteStreamFrame(remoteSessionId, parsed)
          onEvent?.(rewritten)
        } catch {
          // Ignore non-JSON keepalive frames.
        }
      },
    })
    if (!opened.ok) {
      return {
        ok: false,
        error: mapHttpFailureToDiagnostic(opened.status, opened.errorMessage, resolved.peer.displayName),
      }
    }
    return { ok: true, value: opened.subscription }
  }

  private ensureBackgroundSessionStream(remoteSessionId: string): void {
    if (!this.options.realtimeHub && this.lifecycleListeners.size === 0) return
    if (this.activeSessionStreams.has(remoteSessionId)) return
    void this.openSessionEventStream(remoteSessionId).then(result => {
      if (!result.ok) return
      if (this.state === 'closed' || this.state === 'unavailable') {
        result.value.close()
        return
      }
      this.activeSessionStreams.set(remoteSessionId, result.value)
      void result.value.closed.finally(() => {
        if (this.activeSessionStreams.get(remoteSessionId) === result.value) {
          this.activeSessionStreams.delete(remoteSessionId)
        }
      })
    })
  }

  private ingestRemoteStreamFrame(
    remoteSessionId: string,
    frame: Record<string, unknown>,
  ): CordisXTaskStreamEvent | Record<string, unknown> {
    const rewritten: Record<string, unknown> = {
      ...frame,
      providerId: this.providerId,
      sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : remoteSessionId,
    }

    if (this.options.realtimeHub && typeof rewritten.kind === 'string' && rewritten.kind !== 'resync') {
      this.options.realtimeHub.publish(rewritten as Exclude<CordisXTaskStreamEvent, { readonly kind: 'resync' }>)
    }

    const kind = rewritten.kind
    const turnId = typeof rewritten.turnId === 'string' ? rewritten.turnId : 'turn'
    if (kind === 'turn' && typeof rewritten.status === 'string') {
      const lifecycleType: ProviderLifecycleSignal['type'] | undefined = rewritten.status === 'running'
        ? 'turn.started'
        : rewritten.status === 'completed' || rewritten.status === 'interrupted'
        ? 'turn.completed'
        : rewritten.status === 'failed'
        ? 'turn.failed'
        : rewritten.status === 'awaiting-approval'
        ? 'approval.required'
        : undefined
      if (lifecycleType) {
        this.options.peerCache?.invalidateSessions()
        this.emitLifecycle({
          session: { providerId: this.providerId, remoteSessionId },
          turnId,
          type: lifecycleType,
        })
      }
    } else if (typeof rewritten.type === 'string') {
      if (
        rewritten.type === 'turn.started'
        || rewritten.type === 'turn.completed'
        || rewritten.type === 'turn.failed'
      ) {
        this.options.peerCache?.invalidateSessions()
        this.emitLifecycle({
          session: { providerId: this.providerId, remoteSessionId },
          turnId,
          type: rewritten.type,
          ...(typeof rewritten.outputText === 'string'
            ? { output: [{ type: 'text', text: rewritten.outputText }] }
            : {}),
        })
      }
    }

    return rewritten
  }

  private emitLifecycle(signal: ProviderLifecycleSignal): void {
    for (const listener of [...this.lifecycleListeners]) {
      try {
        listener(signal)
      } catch {
        // Isolate lifecycle subscriber errors.
      }
    }
  }

  private closeAllStreams(): void {
    for (const sub of this.activeSessionStreams.values()) {
      sub.close()
    }
    this.activeSessionStreams.clear()
  }

  async close(): Promise<void> {
    this.state = 'closed'
    this.closeAllStreams()
    this.lifecycleListeners.clear()
  }
}
