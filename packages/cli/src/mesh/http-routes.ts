import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  CordisXModelDescriptor,
  CordisXPlatformResult,
  CordisXSessionPage,
  CordisXSessionProjection,
  CordisXSessionSummary,
  CordisXTaskCreateInput,
  CordisXTaskReadInput,
  CordisXTasksListInput,
  CordisXTurnControlInput,
  CordisXTurnControlOutcome,
  CordisXTurnStart,
  CordisXTurnSubmitInput,
} from '../contracts.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { MeshRemoteProviderCatalogEntry, MeshTasksModelsWireResponse } from '../providers/mesh-peer-provider.js'
import { decodePrincipalAssertionHeader } from './auth.js'
import {
  checkInboundEdgeControl,
  decodeDelegatedRouteQueryParam,
  extractZoneHint,
  handleMeshLocalManagerApiRoutes,
  maybeForwardDelegatedRequest,
  parseDurationToMs,
  verifyTaskPrincipalAndDelegation,
  writeMeshJson as writeJson,
} from './http-routes-support.js'
import type { MeshNodeService } from './node-service.js'
import {
  canMeshEdgeExportScope,
  isValidMeshZoneId,
  MESH_HTTP_HEADERS,
  MESH_SCHEMA_VERSION,
  type MeshHeartbeatRequest,
  type MeshPairJoinRequest,
  type MeshPrincipalAssertion,
  type MeshRuntimeId,
  type MeshTaskCreateRequest,
  type MeshTaskCreateResponse,
  type MeshTaskListRequest,
  type MeshTaskListResponse,
  type MeshTaskReadRequest,
  type MeshTaskReadResponse,
  type MeshTaskSummary,
  type MeshTaskTurnRequest,
  type MeshTaskTurnResponse,
  type MeshZoneId,
  parseMeshProviderId,
} from './protocol-v1.js'

export { handleMeshLocalManagerApiRoutes, parseDurationToMs }

const MAX_MESH_BODY_BYTES = 2 * 1024 * 1024

export interface MeshLocalTaskBridge {
  providerStatuses?(): readonly {
    readonly providerId: string
    readonly displayName: string
    readonly state: string
  }[]
  listRuntimeTargets?(): Promise<
    CordisXPlatformResult<{
      readonly targets: readonly {
        readonly runtimeId: string
        readonly runtimeLabel: string
        readonly serviceId: string
        readonly serviceLabel: string
        readonly model: CordisXModelDescriptor
      }[]
    }>
  >
  listModels(input: { readonly providerIds?: readonly string[] }): Promise<
    CordisXPlatformResult<{ readonly models: readonly CordisXModelDescriptor[] }>
  >
  listTasks(input: CordisXTasksListInput): Promise<CordisXPlatformResult<CordisXSessionPage>>
  readTask(input: CordisXTaskReadInput): Promise<CordisXPlatformResult<CordisXSessionProjection>>
  createTask(
    input: Omit<CordisXTaskCreateInput, 'initialMessage' | 'cwd'> & { readonly cwd: string },
  ): Promise<CordisXPlatformResult<CordisXSessionSummary>>
  submitTurn(input: CordisXTurnSubmitInput): Promise<CordisXPlatformResult<CordisXTurnStart>>
  controlTurn(input: CordisXTurnControlInput): Promise<CordisXPlatformResult<CordisXTurnControlOutcome>>
  subscribeLifecycle?(
    listener: (event: {
      readonly session: { readonly providerId: string; readonly remoteSessionId: string }
      readonly turnId: string
      readonly type: string
      readonly output?: readonly { readonly type: 'text'; readonly text: string }[]
    }) => void,
  ): () => void
  readonly realtimeHub?: SessionRealtimeHub
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_MESH_BODY_BYTES): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.byteLength
    if (total > maxBytes) return null
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function parseJsonObject(raw: Buffer): Record<string, unknown> | null {
  if (raw.byteLength === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function extractHeaderAssertion(req: IncomingMessage): MeshPrincipalAssertion | null {
  const headerVal = req.headers[MESH_HTTP_HEADERS.principalAssertion.toLowerCase()]
  const encoded = typeof headerVal === 'string'
    ? headerVal
    : Array.isArray(headerVal)
    ? headerVal[0]
    : undefined
  return decodePrincipalAssertionHeader(encoded)
}

function inferLocalProviderRuntimeId(providerId: string): string {
  if (providerId === 'acp-aiden' || providerId === 'aiden-local') return 'aiden'
  if (providerId === 'agy-local' || providerId === 'agy' || providerId.startsWith('acp-agy-')) return 'agy'
  if (
    providerId === 'claude-code-local'
    || providerId === 'claude-code'
    || providerId.startsWith('acp-claude-code-')
  ) {
    return 'claude-code'
  }
  if (providerId.startsWith('acp-dsh-')) return 'dsh'
  return 'codex'
}

function mapDiagnosticStatus(code: string): number {
  if (code === 'permission-denied' || code === 'permission-scope-denied') return 403
  if (code === 'task-not-found' || code === 'turn-not-found') return 404
  if (code === 'invalid-request' || code === 'invalid-provider' || code === 'invalid-model') return 400
  return 503
}

/**
 * Handle Peer-to-Peer `/mesh/v1/*` requests (authenticated by Mutual Ed25519 or Pairing Invite + PoP).
 */
export async function handleMeshPeerHttpRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { request, response, service } = input
  const rawUrl = request.url ?? '/'
  if (!rawUrl.startsWith('/mesh/v1/')) return false

  let url: URL
  try {
    url = new URL(rawUrl, 'http://mesh.local')
  } catch {
    writeJson(response, 400, { ok: false, error: 'INVALID_URL', message: 'Malformed request URL' })
    return true
  }
  const pathAndQuery = `${url.pathname}${url.search}`
  const method = (request.method ?? 'GET').toUpperCase()

  if (url.pathname === '/mesh/v1/pair/join') {
    if (method !== 'POST') {
      writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      return true
    }
    const rawBody = await readRawBody(request)
    if (!rawBody) {
      writeJson(response, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' })
      return true
    }
    const body = parseJsonObject(rawBody)
    if (!body) {
      writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
      return true
    }
    const joined = await service.acceptPairJoin(body as unknown as MeshPairJoinRequest)
    if (!joined.ok) {
      writeJson(response, joined.status, {
        ok: false,
        error: joined.code,
        reason: joined.reason,
        message: joined.reason,
      })
      return true
    }
    writeJson(response, 200, joined.response)
    return true
  }

  const rawBody = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRawBody(request)
  if (!rawBody) {
    writeJson(response, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' })
    return true
  }

  const parsedBodyForZone = method === 'POST' ? parseJsonObject(rawBody) : null
  const headerAssertionForZone = extractHeaderAssertion(request)
  const zoneHint = extractZoneHint(url, parsedBodyForZone, headerAssertionForZone)

  if (!service.getAuth()) {
    writeJson(response, 503, { ok: false, error: 'MESH_UNINITIALIZED', message: 'Mesh node is not initialized' })
    return true
  }

  const verified = service.verifyInboundHttpRequest(
    {
      method,
      pathAndQuery,
      headers: request.headers,
      rawBody,
    },
    zoneHint,
  )
  if (!verified.ok) {
    writeJson(response, verified.status, {
      ok: false,
      error: verified.code,
      reason: verified.reason,
      message: verified.reason,
    })
    return true
  }
  const auth = verified.auth

  if (url.pathname === '/mesh/v1/gossip/heartbeat' && method === 'POST') {
    if (!parsedBodyForZone) {
      writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
      return true
    }
    try {
      const reply = await service.handleIncomingHeartbeat(
        verified.senderNodeId,
        parsedBodyForZone as unknown as MeshHeartbeatRequest,
        verified.zoneId,
      )
      writeJson(response, 200, reply)
    } catch (error) {
      writeJson(response, 403, {
        ok: false,
        error: 'FORBIDDEN',
        reason: error instanceof Error ? error.message : String(error),
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  const taskBridge = service.getLocalTaskBridge()
  if (!taskBridge) {
    writeJson(response, 503, { ok: false, error: 'TASK_BRIDGE_UNAVAILABLE', message: 'Local task runtime unavailable' })
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/models' && method === 'GET') {
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const headerAssertion = headerAssertionForZone
    const targetNodeId = url.searchParams.get('targetNodeId')?.trim() || undefined
    const delegatedRoute = decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
    if (targetNodeId && targetNodeId !== auth.nodeId) {
      return await maybeForwardDelegatedRequest({
        service,
        verified,
        ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
        method: 'GET',
        pathname: url.pathname,
        url,
        body: null,
        assertionInput: headerAssertion,
        targetNodeId,
        incomingRoute: delegatedRoute,
        isWrite: false,
        response,
      })
    }
    const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      assertionInput: headerAssertion,
      ...(delegatedRoute !== undefined ? { delegatedRoute } : {}),
    })
    if (!verifiedPrincipal.ok) {
      writeJson(response, verifiedPrincipal.status, {
        ok: false,
        error: verifiedPrincipal.code,
        reason: verifiedPrincipal.reason,
        message: verifiedPrincipal.reason,
      })
      return true
    }
    const authz = auth.authorizeAction(verifiedPrincipal.assertion, 'mesh.view')
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
      return true
    }

    if (
      edgeCheck.linkPolicy?.exportCategories !== undefined
      && !edgeCheck.linkPolicy.exportCategories.includes('models')
    ) {
      const self = await service.getSelfDescriptor(undefined, verified.zoneId)
      const emptyPayload: MeshTasksModelsWireResponse = {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId: self.nodeId,
        displayName: self.displayName,
        providers: [],
        models: [],
      }
      writeJson(response, 200, emptyPayload)
      return true
    }

    const requestedProvider = url.searchParams.get('providerId')?.trim() || undefined
    if (requestedProvider && parseMeshProviderId(requestedProvider) !== null) {
      writeJson(response, 400, {
        ok: false,
        error: 'INVALID_PROVIDER',
        message: 'Cannot recursively query mesh:* provider',
      })
      return true
    }

    const localStatuses = (taskBridge.providerStatuses?.() ?? [])
      .filter(s => s.state === 'ready' && parseMeshProviderId(s.providerId) === null)
      .filter(s => !requestedProvider || s.providerId === requestedProvider)

    const localProviderIds = localStatuses.map(s => s.providerId)
    const modelsResult = requestedProvider
      ? await taskBridge.listModels({ providerIds: [requestedProvider] })
      : localProviderIds.length > 0
      ? await taskBridge.listModels({ providerIds: localProviderIds })
      : { ok: true as const, value: { models: [] as readonly CordisXModelDescriptor[] } }

    const models = modelsResult.ok
      ? modelsResult.value.models.filter(m => parseMeshProviderId(m.ref.providerId) === null)
      : []

    const providerEntryMap = new Map<string, MeshRemoteProviderCatalogEntry>()
    for (const st of localStatuses) {
      providerEntryMap.set(st.providerId, {
        providerId: st.providerId,
        displayName: st.displayName,
        runtimeId: inferLocalProviderRuntimeId(st.providerId),
        serviceId: st.providerId,
        serviceLabel: st.displayName,
      })
    }
    for (const model of models) {
      if (!providerEntryMap.has(model.ref.providerId)) {
        providerEntryMap.set(model.ref.providerId, {
          providerId: model.ref.providerId,
          displayName: model.ref.providerId,
          runtimeId: inferLocalProviderRuntimeId(model.ref.providerId),
          serviceId: model.ref.providerId,
          serviceLabel: model.ref.providerId,
        })
      }
    }

    const self = await service.getSelfDescriptor()
    const payload: MeshTasksModelsWireResponse = {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      nodeId: self.nodeId,
      displayName: self.displayName,
      providers: [...providerEntryMap.values()],
      models: models.map(m => ({ ...m, hostId: self.nodeId })),
    }
    writeJson(response, 200, payload)
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/events' && method === 'GET') {
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const providerId = url.searchParams.get('providerId')?.trim() ?? ''
    const sessionId = url.searchParams.get('sessionId')?.trim() ?? ''
    if (!providerId || !sessionId || parseMeshProviderId(providerId) !== null) {
      writeJson(response, 400, {
        ok: false,
        error: 'INVALID_REQUEST',
        message: 'providerId and sessionId are required',
      })
      return true
    }
    const headerAssertion = headerAssertionForZone
    const delegatedRoute = decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
    const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      assertionInput: headerAssertion,
      ...(delegatedRoute !== undefined ? { delegatedRoute } : {}),
    })
    if (!verifiedPrincipal.ok) {
      writeJson(response, verifiedPrincipal.status, {
        ok: false,
        error: verifiedPrincipal.code,
        reason: verifiedPrincipal.reason,
        message: verifiedPrincipal.reason,
      })
      return true
    }
    const authz = auth.authorizeAction(verifiedPrincipal.assertion, 'session.stream', {
      localOrMeshProviderId: providerId,
      remoteSessionId: sessionId,
    })
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason, message: authz.reason })
      return true
    }
    if (edgeCheck.linkPolicy) {
      if (
        edgeCheck.linkPolicy.exportCategories !== undefined
        && !edgeCheck.linkPolicy.exportCategories.includes('sessions')
      ) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'export-category-denied:sessions' })
        return true
      }
      const itemZones = service.resolveItemZones({ providerId, remoteSessionId: sessionId })
      if (!canMeshEdgeExportScope(itemZones, edgeCheck.linkPolicy)) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'export-scope-denied' })
        return true
      }
    }

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.write(': mesh-sse-connected\n\n')

    const untrackSse = service.trackInboundSseResponse(verified.senderNodeId, response)
    const writeFrame = (eventName: string, data: unknown, id?: string) => {
      if (response.writableEnded || response.destroyed) return
      if (id !== undefined) response.write(`id: ${id}\n`)
      response.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
    }

    const hub = service.getRealtimeHub() ?? taskBridge.realtimeHub
    const lastSeqRaw = url.searchParams.get('lastSeq')
    const lastSeq = lastSeqRaw && /^\d+$/u.test(lastSeqRaw) ? Number.parseInt(lastSeqRaw, 10) : undefined
    const hubSub = hub?.subscribeSession(
      { providerId, sessionId },
      entry => {
        writeFrame('task-event', entry.event, String(entry.seq))
      },
      lastSeq !== undefined ? { lastSeq } : {},
    )
    if (hubSub) {
      for (const entry of hubSub.replay) {
        writeFrame('task-event', entry.event, String(entry.seq))
      }
    }

    const lifecycleUnsub = !hub && taskBridge.subscribeLifecycle
      ? taskBridge.subscribeLifecycle(evt => {
        if (evt.session.providerId === providerId && evt.session.remoteSessionId === sessionId) {
          writeFrame('lifecycle', {
            type: evt.type,
            providerId,
            sessionId,
            turnId: evt.turnId,
            ...(evt.output?.[0]?.text ? { outputText: evt.output[0].text } : {}),
            ts: Date.now(),
          })
        }
      })
      : undefined

    const keepalive = setInterval(() => {
      if (!response.writableEnded && !response.destroyed) {
        response.write(': keepalive\n\n')
      }
    }, 15_000)
    keepalive.unref?.()

    const cleanup = () => {
      clearInterval(keepalive)
      hubSub?.unsubscribe()
      lifecycleUnsub?.()
      untrackSse()
    }
    request.once('close', cleanup)
    response.once('close', cleanup)
    return true
  }

  if (method !== 'POST') {
    writeJson(response, 404, { ok: false, error: 'NOT_FOUND' })
    return true
  }

  const body = parsedBodyForZone
  if (!body) {
    writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/list') {
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const reqBody = body as unknown as MeshTaskListRequest
    if (reqBody.targetNodeId && reqBody.targetNodeId !== auth.nodeId) {
      return await maybeForwardDelegatedRequest({
        service,
        verified,
        ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
        method: 'POST',
        pathname: url.pathname,
        url,
        body,
        assertionInput: reqBody.assertion ?? headerAssertionForZone,
        targetNodeId: reqBody.targetNodeId,
        incomingRoute: reqBody.delegatedRoute,
        isWrite: false,
        response,
      })
    }
    const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      assertionInput: reqBody.assertion ?? headerAssertionForZone,
      ...(reqBody.delegatedRoute !== undefined ? { delegatedRoute: reqBody.delegatedRoute } : {}),
    })
    if (!verifiedPrincipal.ok) {
      writeJson(response, verifiedPrincipal.status, {
        ok: false,
        error: verifiedPrincipal.code,
        reason: verifiedPrincipal.reason,
      })
      return true
    }
    const authz = auth.authorizeAction(verifiedPrincipal.assertion, 'session.list')
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
      return true
    }
    if (reqBody.providerId && parseMeshProviderId(reqBody.providerId) !== null) {
      writeJson(response, 400, { ok: false, error: 'INVALID_PROVIDER' })
      return true
    }

    const localReadyProviders = (taskBridge.providerStatuses?.() ?? [])
      .filter(s => s.state === 'ready' && parseMeshProviderId(s.providerId) === null)
      .map(s => s.providerId)

    const providerIds = reqBody.providerId
      ? [reqBody.providerId]
      : localReadyProviders.length > 0
      ? localReadyProviders
      : undefined

    const listed = await taskBridge.listTasks({
      ...(providerIds ? { providerIds } : {}),
      ...(reqBody.cursor ? { cursor: reqBody.cursor } : {}),
      ...(reqBody.limit !== undefined ? { limit: reqBody.limit } : {}),
      ...(reqBody.cwd ? { cwd: reqBody.cwd } : {}),
      ...(reqBody.searchTerm ? { searchTerm: reqBody.searchTerm } : {}),
      ...(reqBody.includeArchived !== undefined ? { includeArchived: reqBody.includeArchived } : {}),
    })
    if (!listed.ok) {
      writeJson(response, mapDiagnosticStatus(listed.error.code), {
        ok: false,
        error: listed.error.code,
        message: listed.error.message,
      })
      return true
    }

    const selfNodeId = auth.nodeId
    const categoryAllowed = !edgeCheck.linkPolicy?.exportCategories
      || edgeCheck.linkPolicy.exportCategories.includes('sessions')
    const fullSessions = !categoryAllowed
      ? []
      : listed.value.sessions
        .filter(s => parseMeshProviderId(s.ref.providerId) === null)
        .filter(s => {
          if (!edgeCheck.linkPolicy) return true
          const itemZones = service.resolveItemZones({
            providerId: s.ref.providerId,
            remoteSessionId: s.ref.remoteSessionId,
            ...(s.cwd ? { cwd: s.cwd } : {}),
            ...(s.title ? { title: s.title } : {}),
            ...(s.groupName ? { groupName: s.groupName } : {}),
          })
          return canMeshEdgeExportScope(itemZones, edgeCheck.linkPolicy)
        })
        .map(s => ({ ...s, hostId: selfNodeId }))

    const summaries: MeshTaskSummary[] = fullSessions.map(s => {
      const itemZones = service.resolveItemZones({
        providerId: s.ref.providerId,
        remoteSessionId: s.ref.remoteSessionId,
        ...(s.cwd ? { cwd: s.cwd } : {}),
        ...(s.title ? { title: s.title } : {}),
        ...(s.groupName ? { groupName: s.groupName } : {}),
      })
      const owningZone = itemZones.find(z => isValidMeshZoneId(z)) as MeshZoneId | undefined
      return {
        providerId: s.ref.providerId,
        remoteSessionId: s.ref.remoteSessionId,
        hostId: selfNodeId,
        ...(s.title ? { title: s.title } : {}),
        ...(s.runtimeId ? { runtimeId: s.runtimeId as MeshRuntimeId } : {}),
        ...(s.model?.modelId ? { modelId: s.model.modelId } : {}),
        ...(s.cwd ? { cwd: s.cwd } : {}),
        status: 'idle',
        updatedAt: s.updatedAt ?? new Date().toISOString(),
        ...(owningZone ? { zoneId: owningZone } : {}),
        ...(itemZones.length > 0 ? { exportScopes: itemZones } : {}),
      }
    })

    const resPayload: MeshTaskListResponse & { readonly fullSessions: readonly CordisXSessionSummary[] } = {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      nodeId: selfNodeId,
      sessions: summaries,
      fullSessions,
      ...(listed.value.nextCursor ? { nextCursor: listed.value.nextCursor } : {}),
    }
    writeJson(response, 200, resPayload)
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/read') {
    const edgeCheck = checkInboundEdgeControl(verified, false)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const reqBody = body as unknown as MeshTaskReadRequest
    if (
      typeof reqBody.providerId !== 'string'
      || !reqBody.providerId.trim()
      || parseMeshProviderId(reqBody.providerId) !== null
      || typeof reqBody.remoteSessionId !== 'string'
      || !reqBody.remoteSessionId.trim()
    ) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST' })
      return true
    }
    if (reqBody.targetNodeId && reqBody.targetNodeId !== auth.nodeId) {
      return await maybeForwardDelegatedRequest({
        service,
        verified,
        ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
        method: 'POST',
        pathname: url.pathname,
        url,
        body,
        assertionInput: reqBody.assertion ?? headerAssertionForZone,
        targetNodeId: reqBody.targetNodeId,
        incomingRoute: reqBody.delegatedRoute,
        isWrite: false,
        response,
      })
    }
    const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      assertionInput: reqBody.assertion ?? headerAssertionForZone,
      ...(reqBody.delegatedRoute !== undefined ? { delegatedRoute: reqBody.delegatedRoute } : {}),
    })
    if (!verifiedPrincipal.ok) {
      writeJson(response, verifiedPrincipal.status, {
        ok: false,
        error: verifiedPrincipal.code,
        reason: verifiedPrincipal.reason,
      })
      return true
    }
    const authz = auth.authorizeAction(verifiedPrincipal.assertion, 'session.read', {
      localOrMeshProviderId: reqBody.providerId,
      remoteSessionId: reqBody.remoteSessionId,
    })
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
      return true
    }

    const read = await taskBridge.readTask({
      session: { providerId: reqBody.providerId, remoteSessionId: reqBody.remoteSessionId },
    })
    if (!read.ok) {
      writeJson(response, mapDiagnosticStatus(read.error.code), {
        ok: false,
        error: read.error.code,
        message: read.error.message,
      })
      return true
    }
    if (edgeCheck.linkPolicy) {
      if (
        edgeCheck.linkPolicy.exportCategories !== undefined
        && !edgeCheck.linkPolicy.exportCategories.includes('sessions')
      ) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'export-category-denied:sessions' })
        return true
      }
      const itemZones = service.resolveItemZones({
        providerId: reqBody.providerId,
        remoteSessionId: reqBody.remoteSessionId,
        ...(read.value.cwd ? { cwd: read.value.cwd } : {}),
        ...(read.value.title ? { title: read.value.title } : {}),
        ...(read.value.groupName ? { groupName: read.value.groupName } : {}),
      })
      if (!canMeshEdgeExportScope(itemZones, edgeCheck.linkPolicy)) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'export-scope-denied' })
        return true
      }
    }
    const resPayload: MeshTaskReadResponse = {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      nodeId: auth.nodeId,
      session: { ...read.value, hostId: auth.nodeId } as unknown as Readonly<Record<string, unknown>>,
    }
    writeJson(response, 200, resPayload)
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/create') {
    const edgeCheck = checkInboundEdgeControl(verified, true)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const reqBody = body as unknown as MeshTaskCreateRequest
    if (
      typeof reqBody.providerId !== 'string'
      || !reqBody.providerId.trim()
      || parseMeshProviderId(reqBody.providerId) !== null
      || typeof reqBody.prompt !== 'string'
    ) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST' })
      return true
    }
    if (reqBody.targetNodeId && reqBody.targetNodeId !== auth.nodeId) {
      return await maybeForwardDelegatedRequest({
        service,
        verified,
        ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
        method: 'POST',
        pathname: url.pathname,
        url,
        body,
        assertionInput: reqBody.assertion ?? headerAssertionForZone,
        targetNodeId: reqBody.targetNodeId,
        incomingRoute: reqBody.delegatedRoute,
        isWrite: true,
        response,
      })
    }
    const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      assertionInput: reqBody.assertion ?? headerAssertionForZone,
      ...(reqBody.delegatedRoute !== undefined ? { delegatedRoute: reqBody.delegatedRoute } : {}),
    })
    if (!verifiedPrincipal.ok) {
      writeJson(response, verifiedPrincipal.status, {
        ok: false,
        error: verifiedPrincipal.code,
        reason: verifiedPrincipal.reason,
      })
      return true
    }
    const authz = auth.authorizeAction(verifiedPrincipal.assertion, 'session.write', {
      localOrMeshProviderId: reqBody.providerId,
    })
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
      return true
    }

    let modelId = reqBody.modelId?.trim() || ''
    if (!modelId) {
      const models = await taskBridge.listModels({ providerIds: [reqBody.providerId] })
      if (models.ok && models.value.models.length > 0) {
        modelId = (models.value.models.find(m => m.isDefault) ?? models.value.models[0]!).ref.modelId
      } else {
        modelId = 'default'
      }
    }

    const settings = reqBody.options?.settings as CordisXTaskCreateInput['settings'] | undefined
    const created = await taskBridge.createTask({
      model: { providerId: reqBody.providerId, modelId },
      cwd: reqBody.cwd ?? process.cwd(),
      ...(settings ? { settings } : {}),
    })
    if (!created.ok) {
      writeJson(response, mapDiagnosticStatus(created.error.code), {
        ok: false,
        error: created.error.code,
        message: created.error.message,
      })
      return true
    }
    if (verified.zoneId) {
      service.setSessionZones(created.value.ref.remoteSessionId, [verified.zoneId])
    }

    let turnId: string | undefined
    if (reqBody.prompt.trim().length > 0) {
      const submitted = await taskBridge.submitTurn({
        session: created.value.ref,
        message: reqBody.prompt,
      })
      if (!submitted.ok) {
        writeJson(response, mapDiagnosticStatus(submitted.error.code), {
          ok: false,
          error: submitted.error.code,
          message: submitted.error.message,
        })
        return true
      }
      turnId = submitted.value.turnId
    }

    const resPayload: MeshTaskCreateResponse = {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      nodeId: auth.nodeId,
      providerId: created.value.ref.providerId,
      remoteSessionId: created.value.ref.remoteSessionId,
      ...(turnId ? { turnId } : {}),
      summary: { ...created.value, hostId: auth.nodeId } as unknown as Readonly<Record<string, unknown>>,
    }
    writeJson(response, 200, resPayload)
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/turn') {
    const edgeCheck = checkInboundEdgeControl(verified, true)
    if (!edgeCheck.ok) {
      writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
      return true
    }
    const reqBody = body as unknown as MeshTaskTurnRequest
    if (
      typeof reqBody.providerId !== 'string'
      || !reqBody.providerId.trim()
      || parseMeshProviderId(reqBody.providerId) !== null
      || typeof reqBody.remoteSessionId !== 'string'
      || !reqBody.remoteSessionId.trim()
      || (reqBody.action !== 'send' && reqBody.action !== 'steer' && reqBody.action !== 'interrupt')
    ) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST' })
      return true
    }
    if (reqBody.targetNodeId && reqBody.targetNodeId !== auth.nodeId) {
      return await maybeForwardDelegatedRequest({
        service,
        verified,
        ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
        method: 'POST',
        pathname: url.pathname,
        url,
        body,
        assertionInput: reqBody.assertion ?? headerAssertionForZone,
        targetNodeId: reqBody.targetNodeId,
        incomingRoute: reqBody.delegatedRoute,
        isWrite: true,
        response,
      })
    }
    const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      assertionInput: reqBody.assertion ?? headerAssertionForZone,
      ...(reqBody.delegatedRoute !== undefined ? { delegatedRoute: reqBody.delegatedRoute } : {}),
    })
    if (!verifiedPrincipal.ok) {
      writeJson(response, verifiedPrincipal.status, {
        ok: false,
        error: verifiedPrincipal.code,
        reason: verifiedPrincipal.reason,
      })
      return true
    }
    const authz = auth.authorizeAction(verifiedPrincipal.assertion, 'session.write', {
      localOrMeshProviderId: reqBody.providerId,
      remoteSessionId: reqBody.remoteSessionId,
    })
    if (!authz.ok) {
      writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
      return true
    }
    if (edgeCheck.linkPolicy) {
      const itemZones = service.resolveItemZones({
        providerId: reqBody.providerId,
        remoteSessionId: reqBody.remoteSessionId,
      })
      if (itemZones.length > 0 && !canMeshEdgeExportScope(itemZones, edgeCheck.linkPolicy)) {
        writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'export-scope-denied' })
        return true
      }
    }

    const sessionRef = { providerId: reqBody.providerId, remoteSessionId: reqBody.remoteSessionId }
    if (reqBody.action === 'send') {
      if (typeof reqBody.prompt !== 'string' || !reqBody.prompt.trim()) {
        writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'prompt is required for send' })
        return true
      }
      const sent = await taskBridge.submitTurn({ session: sessionRef, message: reqBody.prompt })
      if (!sent.ok) {
        writeJson(response, mapDiagnosticStatus(sent.error.code), {
          ok: false,
          error: sent.error.code,
          message: sent.error.message,
        })
        return true
      }
      const resPayload: MeshTaskTurnResponse = {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        nodeId: auth.nodeId,
        providerId: reqBody.providerId,
        remoteSessionId: reqBody.remoteSessionId,
        action: 'send',
        turnId: sent.value.turnId,
      }
      writeJson(response, 200, resPayload)
      return true
    }

    if (reqBody.action === 'steer' && (typeof reqBody.prompt !== 'string' || !reqBody.prompt.trim())) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'prompt is required for steer' })
      return true
    }
    const controlled = await taskBridge.controlTurn(
      reqBody.action === 'steer'
        ? {
          action: 'steer',
          session: sessionRef,
          message: reqBody.prompt!,
          ...(reqBody.turnId ? { turnId: reqBody.turnId } : {}),
        }
        : {
          action: 'interrupt',
          session: sessionRef,
          ...(reqBody.turnId ? { turnId: reqBody.turnId } : {}),
        },
    )
    if (!controlled.ok) {
      writeJson(response, mapDiagnosticStatus(controlled.error.code), {
        ok: false,
        error: controlled.error.code,
        message: controlled.error.message,
      })
      return true
    }
    const resPayload: MeshTaskTurnResponse = {
      schemaVersion: MESH_SCHEMA_VERSION,
      ok: true,
      nodeId: auth.nodeId,
      providerId: reqBody.providerId,
      remoteSessionId: reqBody.remoteSessionId,
      action: reqBody.action,
      ...(controlled.value.turnId ? { turnId: controlled.value.turnId } : {}),
    }
    writeJson(response, 200, resPayload)
    return true
  }

  writeJson(response, 404, { ok: false, error: 'NOT_FOUND' })
  return true
}
