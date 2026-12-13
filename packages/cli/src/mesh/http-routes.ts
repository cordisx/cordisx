import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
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
import { normalizeMeshGroups } from './identity-store.js'
import type { MeshNodeService } from './node-service.js'
import {
  isValidMeshNodeId,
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
  parseMeshProviderId,
} from './protocol-v1.js'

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

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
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

export function parseDurationToMs(raw: unknown, fallbackMs = 10 * 60_000): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.trunc(raw)
  if (typeof raw !== 'string' || !raw.trim()) return fallbackMs
  const match = /^(\d+)\s*(ms|s|m|h|d)?$/iu.exec(raw.trim())
  if (!match) throw new Error(`Invalid TTL duration "${raw}" (examples: 10m, 300s, 1h)`)
  const amount = Number.parseInt(match[1]!, 10)
  const unit = (match[2] ?? 's').toLowerCase()
  const multiplier = unit === 'ms'
    ? 1
    : unit === 's'
    ? 1_000
    : unit === 'm'
    ? 60_000
    : unit === 'h'
    ? 3_600_000
    : 86_400_000
  return amount * multiplier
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

  // All remaining `/mesh/v1/*` routes require Mutual Ed25519 request signature verification.
  const rawBody = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRawBody(request)
  if (!rawBody) {
    writeJson(response, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' })
    return true
  }

  const auth = service.getAuth()
  if (!auth) {
    writeJson(response, 503, { ok: false, error: 'MESH_UNINITIALIZED', message: 'Mesh node is not initialized' })
    return true
  }

  const verified = auth.verifyHttpRequest({
    method,
    pathAndQuery,
    headers: request.headers,
    rawBody,
  })
  if (!verified.ok) {
    writeJson(response, verified.status, {
      ok: false,
      error: verified.code,
      reason: verified.reason,
      message: verified.reason,
    })
    return true
  }

  if (url.pathname === '/mesh/v1/gossip/heartbeat' && method === 'POST') {
    const body = parseJsonObject(rawBody)
    if (!body) {
      writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
      return true
    }
    const reply = await service.handleIncomingHeartbeat(verified.senderNodeId, body as unknown as MeshHeartbeatRequest)
    writeJson(response, 200, reply)
    return true
  }

  const taskBridge = service.getLocalTaskBridge()
  if (!taskBridge) {
    writeJson(response, 503, { ok: false, error: 'TASK_BRIDGE_UNAVAILABLE', message: 'Local task runtime unavailable' })
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/models' && method === 'GET') {
    const headerAssertion = extractHeaderAssertion(request)
    const verifiedPrincipal = await auth.verifyPrincipalAssertion(headerAssertion, verified.senderNodeId)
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
    const headerAssertion = extractHeaderAssertion(request)
    const verifiedPrincipal = await auth.verifyPrincipalAssertion(headerAssertion, verified.senderNodeId)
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

  const body = parseJsonObject(rawBody)
  if (!body) {
    writeJson(response, 400, { ok: false, error: 'INVALID_JSON' })
    return true
  }

  if (url.pathname === '/mesh/v1/tasks/list') {
    const reqBody = body as unknown as MeshTaskListRequest
    const verifiedPrincipal = await auth.verifyPrincipalAssertion(
      reqBody.assertion ?? extractHeaderAssertion(request),
      verified.senderNodeId,
    )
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
    const fullSessions = listed.value.sessions
      .filter(s => parseMeshProviderId(s.ref.providerId) === null)
      .map(s => ({ ...s, hostId: selfNodeId }))

    const summaries: MeshTaskSummary[] = fullSessions.map(s => ({
      providerId: s.ref.providerId,
      remoteSessionId: s.ref.remoteSessionId,
      hostId: selfNodeId,
      ...(s.title ? { title: s.title } : {}),
      ...(s.runtimeId ? { runtimeId: s.runtimeId as MeshRuntimeId } : {}),
      ...(s.model?.modelId ? { modelId: s.model.modelId } : {}),
      ...(s.cwd ? { cwd: s.cwd } : {}),
      status: 'idle',
      updatedAt: s.updatedAt ?? new Date().toISOString(),
    }))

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
    const verifiedPrincipal = await auth.verifyPrincipalAssertion(
      reqBody.assertion ?? extractHeaderAssertion(request),
      verified.senderNodeId,
    )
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
    const verifiedPrincipal = await auth.verifyPrincipalAssertion(
      reqBody.assertion ?? extractHeaderAssertion(request),
      verified.senderNodeId,
    )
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
    const verifiedPrincipal = await auth.verifyPrincipalAssertion(
      reqBody.assertion ?? extractHeaderAssertion(request),
      verified.senderNodeId,
    )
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

/**
 * Handle Local Manager API `/api/mesh/*` routes (authenticated via local `ManagerPrincipal`).
 */
export async function handleMeshLocalManagerApiRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { method, pathname, body, principal, response, service } = input
  if (pathname !== '/api/mesh' && !pathname.startsWith('/api/mesh/')) return false

  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  if (pathname === '/api/mesh/status' && method === 'GET') {
    const status = await service.getStatus()
    writeJson(response, 200, status)
    return true
  }

  // Mutations (/api/mesh/invite, /api/mesh/join, /api/mesh/revoke) are strictly `admin` only.
  const isAdmin = isAdminPrincipal(principal) || principal.role === 'admin'
  if (!isAdmin) {
    writeJson(response, 403, { error: 'FORBIDDEN' })
    return true
  }

  if (pathname === '/api/mesh/invite' && method === 'POST') {
    try {
      const ttlMs = parseDurationToMs(body?.ttl ?? body?.ttlMs, 10 * 60_000)
      const defaultGroups = Array.isArray(body?.groups)
        ? normalizeMeshGroups(body.groups.filter((g): g is string => typeof g === 'string'))
        : typeof body?.groups === 'string'
        ? normalizeMeshGroups(body.groups.split(','))
        : undefined
      const endpointOverride = typeof body?.endpoint === 'string' && body.endpoint.trim()
        ? body.endpoint.trim()
        : undefined
      const minted = await service.createInvite({
        ttlMs,
        ...(defaultGroups ? { defaultGroups } : {}),
        ...(endpointOverride ? { endpointOverride } : {}),
      })
      writeJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        token: minted.token,
        invite: minted.invite,
        qrPayload: minted.token,
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/join' && method === 'POST') {
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    if (!token) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'token is required' })
      return true
    }
    try {
      const displayName = typeof body?.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim()
        : undefined
      const endpointOverride = typeof body?.endpoint === 'string' && body.endpoint.trim()
        ? body.endpoint.trim()
        : undefined
      const groups = Array.isArray(body?.groups)
        ? normalizeMeshGroups(body.groups.filter((g): g is string => typeof g === 'string'))
        : undefined
      const joined = await service.joinWithInviteToken({
        token,
        ...(displayName ? { displayName } : {}),
        ...(endpointOverride ? { selfEndpointOverride: endpointOverride } : {}),
        ...(groups ? { groups } : {}),
      })
      writeJson(response, 200, joined)
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'JOIN_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  if (pathname === '/api/mesh/revoke' && method === 'POST') {
    const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim() : ''
    if (!isValidMeshNodeId(nodeId)) {
      writeJson(response, 400, { ok: false, error: 'INVALID_REQUEST', message: 'Valid nodeId is required' })
      return true
    }
    const reason = typeof body?.reason === 'string' && body.reason.trim()
      ? body.reason.trim()
      : 'Revoked by administrator'
    try {
      const revocation = await service.revokePeer({
        nodeId,
        reason,
        signerPrincipalId: 'accountId' in principal ? principal.accountId : 'owner',
      })
      writeJson(response, 200, {
        schemaVersion: MESH_SCHEMA_VERSION,
        ok: true,
        revocation,
      })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: 'REVOKE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  writeJson(response, 404, { error: 'NOT_FOUND' })
  return true
}
