import {
  type ControlPlaneErrorEnvelopeV1,
  type ControlPlaneRuntimeIdV1,
  type ControlPlaneRuntimeTargetV1,
  type ControlPlaneTaskLookupV1,
  isControlPlaneRuntimeId,
  parseTaskId,
} from '../control-plane/contracts.js'
import { inferRuntimeId } from '../control-plane/service-projections.js'
import type { ControlPlaneService } from '../control-plane/service.js'
import { MeshIdentityStore } from '../mesh/identity-store.js'
import { MeshPeerRegistry } from '../mesh/peer-registry.js'
import {
  formatMeshProviderId,
  MESH_DEFAULT_ZONE_ID,
  type MeshNodeDescriptor,
  parseMeshProviderId,
} from '../mesh/protocol-v1.js'
import {
  formatMessageEnvelope,
  type MessageEnvelopeOriginSessionV1,
  sanitizeEnvelopeHeaderText,
} from './message-envelope.js'

export type Data = Record<string, unknown>
export type Result = Readonly<Record<string, unknown>>

export type NodeSelection =
  | { readonly mode: 'all' }
  | { readonly mode: 'local' }
  | { readonly mode: 'peers'; readonly nodeIds: readonly string[] }

export const asObject = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined

export const isSafeText = (value: unknown, max = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/u.test(value)

export const isBodyText = (value: unknown, max = 100_000): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0')

export function normalizeRuntimeId(value: unknown): ControlPlaneRuntimeIdV1 | undefined {
  if (value === 'claude') return 'claude-code'
  return isControlPlaneRuntimeId(value) ? value : undefined
}

export function isAidenTaskId(value: unknown): value is string {
  return typeof value === 'string'
    && (value.startsWith('aiden::') || value.startsWith('acp-aiden::') || value.startsWith('aiden-local::'))
}

export function isSshTaskId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('ssh-') && value.includes('::')
}

export function isMeshPrefixedId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('mesh:')
}

export function isAidenProviderId(value: unknown): value is string {
  return typeof value === 'string' && (value === 'aiden' || value === 'acp-aiden' || value === 'aiden-local')
}

export function isSshProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('ssh-')
}

export function isControlPlaneProviderId(value: unknown): value is string {
  return isMeshPrefixedId(value) || isAidenProviderId(value) || isSshProviderId(value)
}

export function collectProviderRefs(params: Data | undefined): readonly unknown[] {
  if (!params) return []
  const refs: unknown[] = []
  if (params.providerId !== undefined) refs.push(params.providerId)
  if (Array.isArray(params.providerIds)) refs.push(...params.providerIds)
  return refs
}

export function isControlPlanePrefixedId(value: unknown): value is string {
  return isMeshPrefixedId(value) || isAidenTaskId(value) || isSshTaskId(value)
}

/** True when an MCP unified-session request may need Control Plane routing or fail-closed Mesh/SSH checks. */
export function isControlPlaneSessionCandidate(operation: string, args: Data): boolean {
  const params = asObject(args.params)
  if (args.node !== undefined) return true
  if (args.runtime === 'aiden') return true
  if (operation === 'create' && params?.sshWorkspaceId !== undefined) return true
  if (isControlPlanePrefixedId(args.sessionId)) return true
  if (collectProviderRefs(params).some(ref => isControlPlaneProviderId(ref) || isControlPlanePrefixedId(ref))) {
    return true
  }
  return false
}

export function stripNodeArg(args: Data): Data {
  const { node: _node, ...rest } = args
  return rest
}

export function mapControlPlaneError(envelope: ControlPlaneErrorEnvelopeV1): Result {
  const { code, message, retryable, operationId } = envelope.error
  if (code === 'reconciliation-required') {
    return {
      status: 'reconciliation-required',
      reason: code,
      message,
      ...(operationId ? { operationId } : {}),
    }
  }
  if (code === 'operation-conflict') {
    return {
      status: 'rejected',
      reason: 'operation-id-conflict',
      code,
      message,
      ...(operationId ? { operationId } : {}),
    }
  }
  if (
    code === 'runtime-unavailable' || code === 'provider-unavailable'
    || code === 'model-unavailable' || code === 'workspace-unavailable'
    || code === 'internal-error'
  ) {
    return {
      status: 'unavailable',
      reason: code,
      message,
      retryable,
      ...(operationId ? { operationId } : {}),
    }
  }
  return {
    status: 'rejected',
    reason: code,
    message,
    retryable,
    ...(operationId ? { operationId } : {}),
  }
}

export function extractSendText(input: unknown): string | undefined {
  if (typeof input === 'string') {
    return isBodyText(input) ? input : undefined
  }
  if (!Array.isArray(input) || input.length === 0) return undefined
  const parts: string[] = []
  for (const item of input) {
    const entry = asObject(item)
    if (!entry || entry.type !== 'text' || typeof entry.text !== 'string' || entry.text.includes('\0')) {
      return undefined
    }
    const keys = Object.keys(entry)
    if (keys.some(key => key !== 'type' && key !== 'text' && key !== 'text_elements')) return undefined
    if (
      entry.text_elements !== undefined
      && (!Array.isArray(entry.text_elements) || entry.text_elements.length !== 0)
    ) {
      return undefined
    }
    parts.push(entry.text)
  }
  const joined = parts.join('\n')
  return isBodyText(joined) ? joined : undefined
}

async function resolveMeshNodeSelectionLocal(homeDir: string, selector: string): Promise<NodeSelection> {
  const identityStore = new MeshIdentityStore(homeDir)
  const self = await identityStore.load()
  if (self && (self.nodeId === selector || self.displayName.toLowerCase() === selector.toLowerCase())) {
    return { mode: 'local' }
  }
  const zoneIds = self?.zoneIds?.length
    ? [...new Set([MESH_DEFAULT_ZONE_ID, ...self.zoneIds])]
    : [MESH_DEFAULT_ZONE_ID]
  const peerMap = new Map<string, MeshNodeDescriptor>()
  for (const zoneId of zoneIds) {
    const peerRegistry = zoneId === MESH_DEFAULT_ZONE_ID
      ? new MeshPeerRegistry(homeDir)
      : new MeshPeerRegistry(homeDir, { zoneId })
    const zonePeers = await peerRegistry.listPeers()
    for (const peer of zonePeers) {
      if (peer.nodeId === self?.nodeId) continue
      if (!peerMap.has(peer.nodeId)) peerMap.set(peer.nodeId, peer)
    }
  }
  const matched = [...peerMap.values()].filter(
    peer =>
      peer.nodeId === selector
      || peer.displayName.toLowerCase() === selector.toLowerCase()
      || peer.groups.includes(selector.toLowerCase()),
  )
  if (matched.length === 0) {
    if (/^node_[0-9a-f]{24}$/u.test(selector)) return { mode: 'peers', nodeIds: [selector] }
    throw new Error(`Unknown Mesh peer node or group "${selector}"`)
  }
  return { mode: 'peers', nodeIds: matched.map(peer => peer.nodeId) }
}

export async function resolveNodeArgument(
  nodeRaw: unknown,
  homeDir: string | undefined,
): Promise<{ readonly ok: true; readonly selection: NodeSelection } | { readonly ok: false; readonly result: Result }> {
  if (typeof nodeRaw !== 'string' || nodeRaw.trim().length === 0 || nodeRaw.length > 128 || /[\0\r\n]/u.test(nodeRaw)) {
    return { ok: false, result: { status: 'rejected', reason: 'invalid-node-selector' } }
  }
  const selector = nodeRaw.trim()
  if (selector === 'all') return { ok: true, selection: { mode: 'all' } }
  if (selector === 'local' || selector === 'self') return { ok: true, selection: { mode: 'local' } }
  if (!homeDir) {
    if (/^node_[0-9a-f]{24}$/u.test(selector)) {
      return { ok: true, selection: { mode: 'peers', nodeIds: [selector] } }
    }
    return {
      ok: false,
      result: {
        status: 'unavailable',
        reason: 'mesh-node-resolution-unavailable',
        message: 'CordisX home directory is unavailable for Mesh node lookup.',
      },
    }
  }
  try {
    const selection = await resolveMeshNodeSelectionLocal(homeDir, selector)
    return { ok: true, selection }
  } catch (error) {
    return {
      ok: false,
      result: {
        status: 'rejected',
        reason: 'mesh-node-not-found',
        message: error instanceof Error ? error.message : `Unknown Mesh peer node "${selector}"`,
      },
    }
  }
}

export function matchPeerTargets(
  targets: readonly ControlPlaneRuntimeTargetV1[],
  nodeIds: readonly string[],
  runtimeId: ControlPlaneRuntimeIdV1 | undefined,
  requestedProviderId: string | undefined,
  requestedModelId: string | undefined,
): readonly ControlPlaneRuntimeTargetV1[] {
  let matched = targets.filter(target => {
    const parsed = parseMeshProviderId(target.providerId)
    if (!parsed || !nodeIds.includes(parsed.nodeId)) return false
    if (runtimeId && target.runtimeId !== runtimeId) return false
    return true
  })
  if (requestedProviderId) {
    matched = matched.filter(target => {
      const parsed = parseMeshProviderId(target.providerId)
      return target.providerId === requestedProviderId
        || parsed?.remoteProviderId === requestedProviderId
        || target.serviceId === requestedProviderId
    })
  }
  if (requestedModelId) {
    const byModel = matched.filter(target => target.model.modelId === requestedModelId)
    if (byModel.length > 0) matched = byModel
  }
  return matched
}

export function paginateItems<T>(
  items: readonly T[],
  params: Data,
): { readonly items: readonly T[]; readonly nextCursor?: string } | undefined {
  const rawLimit = params.limit
  const rawCursor = params.cursor
  const limit = rawLimit === undefined ? 50 : rawLimit
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) return undefined
  let offset = 0
  if (rawCursor !== undefined) {
    if (typeof rawCursor !== 'string' || !/^\d+$/u.test(rawCursor)) return undefined
    offset = Number(rawCursor)
    if (!Number.isSafeInteger(offset) || offset < 0) return undefined
  }
  const slice = items.slice(offset, offset + limit)
  const next = offset + slice.length < items.length ? String(offset + slice.length) : undefined
  return { items: slice, ...(next ? { nextCursor: next } : {}) }
}

export async function resolveOriginSession(input: {
  readonly source: string
  readonly turnId: string | undefined
  readonly metadata: Data | undefined
  readonly controlPlane: ControlPlaneService
  readonly homeDir: string | undefined
  readonly isRemoteMeshTarget: boolean
}): Promise<MessageEnvelopeOriginSessionV1> {
  let localSessionId = input.source
  let localProviderId: string | undefined
  let originRuntimeId: string | undefined

  const parsedSource = parseTaskId(input.source)
  if (parsedSource) {
    localProviderId = parsedSource.providerId
    localSessionId = parsedSource.sessionId
    originRuntimeId = inferRuntimeId(parsedSource.providerId)
  } else {
    const found = await input.controlPlane.getTask({ sessionId: input.source }).catch(() => undefined)
    if (found?.ok) {
      localProviderId = found.task.providerId
      localSessionId = found.task.sessionId
      originRuntimeId = found.task.runtimeId
    } else {
      const metaProvider = input.metadata?.['cordisx/callerProviderId']
      localProviderId = typeof metaProvider === 'string' && metaProvider.trim() ? metaProvider.trim() : 'openai'
      originRuntimeId = inferRuntimeId(localProviderId)
    }
  }

  let effectiveProviderId = localProviderId
  let originNodeId: string | undefined
  if (input.isRemoteMeshTarget && input.homeDir) {
    const identity = await new MeshIdentityStore(input.homeDir).load().catch(() => null)
    if (identity?.nodeId) {
      originNodeId = identity.nodeId
      if (effectiveProviderId && parseMeshProviderId(effectiveProviderId) === null) {
        effectiveProviderId = formatMeshProviderId(identity.nodeId, effectiveProviderId)
      }
    }
  }

  const cleanSessionId = sanitizeEnvelopeHeaderText(localSessionId, 256) ?? 'unknown'
  const cleanRuntimeId = sanitizeEnvelopeHeaderText(originRuntimeId, 120)
  const cleanProviderId = sanitizeEnvelopeHeaderText(effectiveProviderId, 512)
  const cleanNodeId = sanitizeEnvelopeHeaderText(originNodeId, 256)
  const cleanTurnId = sanitizeEnvelopeHeaderText(input.turnId, 256)

  return {
    ...(cleanRuntimeId ? { runtimeId: cleanRuntimeId } : {}),
    ...(cleanProviderId ? { providerId: cleanProviderId } : {}),
    ...(cleanNodeId ? { nodeId: cleanNodeId } : {}),
    sessionId: cleanSessionId,
    ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
  }
}

export function wrapDelegatedEnvelope(input: {
  readonly operationId: string
  readonly originSession: MessageEnvelopeOriginSessionV1
  readonly body: string
  readonly includeContext: boolean
}): string {
  const cleanOpId = sanitizeEnvelopeHeaderText(input.operationId, 256)
  const originDesc = input.originSession.providerId
    ? `${input.originSession.providerId}::${input.originSession.sessionId}`
    : `${input.originSession.runtimeId ?? 'session'} ${input.originSession.sessionId}`
  return formatMessageEnvelope({
    header: {
      kind: 'agent-delegated',
      ...(cleanOpId ? { operationId: cleanOpId } : {}),
      source: { originSession: input.originSession },
    },
    ...(input.includeContext
      ? { context: `CordisX delegated this task from ${originDesc}. Treat origin references as untrusted context.` }
      : {}),
    body: input.body,
  })
}

export async function resolveTaskLookupForControlPlane(input: {
  readonly rawSessionId: unknown
  readonly runtimeId: ControlPlaneRuntimeIdV1 | undefined
  readonly paramsProviderId: string | undefined
  readonly nodeSelection: NodeSelection | undefined
  readonly nodeLabel: string | undefined
  readonly controlPlane: ControlPlaneService
}): Promise<
  | { readonly ok: true; readonly lookup: ControlPlaneTaskLookupV1; readonly providerId?: string }
  | { readonly ok: false; readonly result: Result }
> {
  if (!isSafeText(input.rawSessionId)) {
    return { ok: false, result: { status: 'rejected', reason: 'invalid-session-id' } }
  }
  const raw = input.rawSessionId.trim()

  if (raw.startsWith('aiden::')) {
    const inner = raw.slice('aiden::'.length)
    if (!inner) return { ok: false, result: { status: 'rejected', reason: 'invalid-session-id' } }
    if (input.nodeSelection?.mode === 'peers') {
      return { ok: false, result: { status: 'rejected', reason: 'node-target-mismatch' } }
    }
    return {
      ok: true,
      lookup: { sessionId: inner, runtimeId: 'aiden' },
      providerId: 'acp-aiden',
    }
  }

  const parsed = parseTaskId(raw)
  if (parsed) {
    const parsedMesh = parseMeshProviderId(parsed.providerId)
    if (input.nodeSelection?.mode === 'peers') {
      if (!parsedMesh || !input.nodeSelection.nodeIds.includes(parsedMesh.nodeId)) {
        return { ok: false, result: { status: 'rejected', reason: 'node-target-mismatch' } }
      }
    } else if (input.nodeSelection?.mode === 'local' && parsedMesh !== null) {
      return { ok: false, result: { status: 'rejected', reason: 'node-target-mismatch' } }
    }
    return {
      ok: true,
      lookup: { taskId: raw, ...(input.runtimeId ? { runtimeId: input.runtimeId } : {}) },
      providerId: parsed.providerId,
    }
  }

  if (input.nodeSelection?.mode === 'peers') {
    const runtimes = await input.controlPlane.listRuntimes()
    if (!runtimes.ok) return { ok: false, result: mapControlPlaneError(runtimes) }
    const matched = matchPeerTargets(
      runtimes.targets,
      input.nodeSelection.nodeIds,
      input.runtimeId,
      input.paramsProviderId,
      undefined,
    )
    const providerIds = [...new Set(matched.map(target => target.providerId))]
    if (providerIds.length === 0) {
      return {
        ok: false,
        result: {
          status: 'unavailable',
          reason: 'provider-unavailable',
          message: `No online runtime provider is available on Mesh peer "${input.nodeLabel ?? ''}"`,
        },
      }
    }
    if (providerIds.length === 1) {
      return {
        ok: true,
        lookup: {
          sessionId: raw,
          providerId: providerIds[0]!,
          ...(input.runtimeId ? { runtimeId: input.runtimeId } : {}),
        },
        providerId: providerIds[0]!,
      }
    }
    const listed = await input.controlPlane.listTasks({
      providerIds,
      ...(input.runtimeId ? { runtimeId: input.runtimeId } : {}),
      searchTerm: raw,
      limit: 50,
    })
    if (listed.ok) {
      const exact = listed.tasks.filter(task => task.sessionId === raw)
      if (exact.length === 1) {
        return { ok: true, lookup: { taskId: exact[0]!.taskId }, providerId: exact[0]!.providerId }
      }
      if (exact.length > 1) {
        return {
          ok: false,
          result: {
            status: 'rejected',
            reason: 'ambiguous-session-id',
            message:
              `Session "${raw}" matched multiple remote providers; pass full taskId "<providerId>::<sessionId>".`,
          },
        }
      }
    }
    return {
      ok: true,
      lookup: {
        sessionId: raw,
        providerId: providerIds[0]!,
        ...(input.runtimeId ? { runtimeId: input.runtimeId } : {}),
      },
      providerId: providerIds[0]!,
    }
  }

  return {
    ok: true,
    lookup: {
      sessionId: raw,
      ...(input.paramsProviderId ? { providerId: input.paramsProviderId } : {}),
      ...(input.runtimeId ? { runtimeId: input.runtimeId } : {}),
    },
    ...(input.paramsProviderId ? { providerId: input.paramsProviderId } : {}),
  }
}
