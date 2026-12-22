import type { ServerResponse } from 'node:http'
import { isAdminPrincipal, isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import {
  isValidMeshConversationId,
  isValidMeshMessageId,
  type MeshChannelBindingsResponse,
  type MeshChannelConversationsResponse,
  type MeshChannelMessageReactionResponse,
  type MeshChannelMessagesResponse,
  type MeshChannelSendMessageResponse,
  parseMeshChannelBindingsQuery,
  parseMeshChannelConversationsQuery,
  parseMeshChannelMessagesQuery,
  parseMeshChannelReactionBody,
  parseMeshChannelSendMessageBody,
  sanitizeMeshChannelCapabilities,
  sanitizeMeshChannelResolvedSource,
} from './channel-chat-types.js'
import {
  type MeshChannelConversationSettingsResponse,
  parseMeshChannelSettingsPatchBody,
  parseMeshChannelSettingsQuery,
  sanitizeMeshChannelConversationSettingsResponse,
} from './channel-settings-types.js'
import { isValidMeshChannelToken } from './channel-proxy-types.js'
import { parseOptionalZone, resolvePeerTarget } from './http-routes-capabilities-helpers.js'
import { effectivePeerDescriptor } from './peer-registry.js'
import {
  mapChatErrorStatus,
  safeDecodeChatSegment,
  sanitizeBindingList,
  sanitizeConversationList,
  sanitizeMessageList,
} from './http-routes-channels-chat.js'
import { writeMeshJson as writeJson } from './http-routes-support.js'
import type { MeshNodeService } from './node-service.js'
import { canMeshEdgeControl, isValidMeshNodeId, type MeshZoneId } from './protocol-v1.js'

const DEFAULT_CHAT_READ_PEER_TIMEOUT_MS = 12_000
const DEFAULT_CHAT_SEND_PEER_TIMEOUT_MS = 20_000
const DEFAULT_CHAT_MEDIA_SEND_PEER_TIMEOUT_MS = 60_000

const LOCAL_CONVERSATIONS_RE = /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)\/conversations$/u
const LOCAL_MESSAGES_RE =
  /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/messages$/u
const LOCAL_REACTIONS_RE =
  /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/messages\/([^/]+)\/reactions$/u
const LOCAL_BINDINGS_RE =
  /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/bindings$/u
const LOCAL_SETTINGS_RE =
  /^\/api\/mesh\/nodes\/([^/]+)\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/settings$/u

function normalizePeerFailure(
  res: { readonly status: number; readonly errorCode?: string; readonly errorMessage?: string },
  fallbackMessage: string,
): { readonly httpStatus: number; readonly code: string; readonly error: string } {
  if (res.status === 404 && (!res.errorCode || res.errorCode === 'NOT_FOUND')) {
    return {
      httpStatus: 501,
      code: 'CHANNEL_UNSUPPORTED',
      error: 'Remote peer does not support Mesh Channel Chat',
    }
  }
  const httpStatus = res.status || 503
  const code = res.errorCode ?? (httpStatus === 501 ? 'CHANNEL_UNSUPPORTED' : `HTTP_${httpStatus}`)
  const error = res.errorMessage ?? fallbackMessage
  return { httpStatus, code, error }
}

/**
 * Handle Local Manager Web `/api/mesh/nodes/:nodeId/channels/connections/:token/conversations...` routes.
 * Enforces guest 403 and `host.channels.manage` / owner on `POST .../messages`, handling `selfNodeId`
 * in-process and forwarding remote `nodeId`s via `meshService.httpClient.requestPeerJson`.
 */
export async function handleMeshChannelChatLocalManagerRoutes(input: {
  readonly method: string
  readonly pathname: string
  readonly searchParams?: URLSearchParams
  readonly body?: Record<string, unknown>
  readonly principal: ManagerPrincipal
  readonly canManageChannels?: boolean
  readonly canManageMesh?: boolean
  readonly response: ServerResponse
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { method, pathname, searchParams, body, principal, response, service } = input

  const convsMatch = LOCAL_CONVERSATIONS_RE.exec(pathname)
  const msgsMatch = LOCAL_MESSAGES_RE.exec(pathname)
  const reactionsMatch = LOCAL_REACTIONS_RE.exec(pathname)
  const bindingsMatch = LOCAL_BINDINGS_RE.exec(pathname)
  const settingsMatch = LOCAL_SETTINGS_RE.exec(pathname)
  if (!convsMatch && !msgsMatch && !reactionsMatch && !bindingsMatch && !settingsMatch) return false

  if (isGuestPrincipal(principal)) {
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN' })
    return true
  }

  const isWrite = (msgsMatch !== null && method === 'POST')
    || (reactionsMatch !== null && method === 'POST')
    || (settingsMatch !== null && method === 'PATCH')
  const isRead = !isWrite
  if ((convsMatch || bindingsMatch) && method !== 'GET') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (msgsMatch && method !== 'GET' && method !== 'POST') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (reactionsMatch && method !== 'POST') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }
  if (settingsMatch && method !== 'GET' && method !== 'PATCH') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  if (isWrite) {
    const canManage = input.canManageChannels
      ?? input.canManageMesh
      ?? (isAdminPrincipal(principal) || principal.role === 'admin')
    if (!canManage) {
      writeJson(response, 403, {
        ok: false,
        code: 'FORBIDDEN',
        error: 'FORBIDDEN',
        requiredScope: 'host.channels.manage',
      })
      return true
    }
  }

  const rawNodeId = (convsMatch ?? msgsMatch ?? reactionsMatch ?? bindingsMatch ?? settingsMatch)![1]!
  const nodeId = safeDecodeChatSegment(rawNodeId)?.trim() ?? ''
  let zoneId: MeshZoneId | undefined
  try {
    zoneId = parseOptionalZone(searchParams?.get('zoneId') ?? body?.zoneId)
  } catch (error) {
    writeJson(response, 400, {
      ok: false,
      code: 'INVALID_REQUEST',
      error: error instanceof Error ? error.message : 'Invalid zoneId',
    })
    return true
  }
  const viaNodeId = (searchParams?.get('viaNodeId') ?? (typeof body?.viaNodeId === 'string' ? body.viaNodeId : ''))
    .trim() || undefined
  const self = await service.getSelfDescriptor(undefined, zoneId)
  const isSelf = nodeId === 'self' || nodeId === 'local' || nodeId === self.nodeId

  if (!isSelf && !isValidMeshNodeId(nodeId)) {
    writeJson(response, 400, {
      ok: false,
      ...(convsMatch || bindingsMatch ? { items: [] } : msgsMatch && !isWrite ? { items: [], source: 'activity' } : {}),
      code: 'INVALID_NODE_ID',
      error: `Invalid nodeId "${nodeId}"`,
    })
    return true
  }

  const rawToken = (convsMatch ?? msgsMatch ?? reactionsMatch ?? bindingsMatch ?? settingsMatch)![2]!
  const connectionToken = safeDecodeChatSegment(rawToken)
  if (!connectionToken || !isValidMeshChannelToken(connectionToken)) {
    writeJson(response, 400, {
      ok: false,
      ...(convsMatch || bindingsMatch ? { items: [] } : msgsMatch && !isWrite ? { items: [], source: 'activity' } : {}),
      code: 'INVALID_REQUEST',
      error: 'Invalid connectionToken',
    })
    return true
  }

  let conversationId: string | undefined
  if (msgsMatch || reactionsMatch || bindingsMatch || settingsMatch) {
    const decoded = safeDecodeChatSegment((msgsMatch ?? reactionsMatch ?? bindingsMatch ?? settingsMatch)![3]!)
    if (!decoded || !isValidMeshConversationId(decoded)) {
      writeJson(response, 400, {
        ok: false,
        ...(bindingsMatch ? { items: [] } : msgsMatch && !isWrite ? { items: [], source: 'activity' } : {}),
        code: 'INVALID_REQUEST',
        error: 'Invalid conversationId',
      })
      return true
    }
    conversationId = decoded
  }

  let messageId: string | undefined
  if (reactionsMatch) {
    const decoded = safeDecodeChatSegment(reactionsMatch[4]!)
    if (!decoded || !isValidMeshMessageId(decoded)) {
      writeJson(response, 400, {
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'Invalid messageId',
      })
      return true
    }
    messageId = decoded
  }

  const parsedConvs = convsMatch ? parseMeshChannelConversationsQuery(searchParams) : undefined
  if (parsedConvs && !parsedConvs.ok) {
    writeJson(response, 400, { ok: false, items: [], code: 'INVALID_REQUEST', error: parsedConvs.message })
    return true
  }

  const parsedMsgs = msgsMatch && !isWrite ? parseMeshChannelMessagesQuery(searchParams) : undefined
  if (parsedMsgs && !parsedMsgs.ok) {
    writeJson(response, 400, {
      ok: false,
      items: [],
      source: 'activity',
      code: 'INVALID_REQUEST',
      error: parsedMsgs.message,
    })
    return true
  }

  const parsedBindings = bindingsMatch ? parseMeshChannelBindingsQuery(searchParams) : undefined
  if (parsedBindings && !parsedBindings.ok) {
    writeJson(response, 400, { ok: false, items: [], code: 'INVALID_REQUEST', error: parsedBindings.message })
    return true
  }

  const parsedSend = msgsMatch && isWrite ? parseMeshChannelSendMessageBody(body ?? {}) : undefined
  if (parsedSend && !parsedSend.ok) {
    writeJson(response, parsedSend.status ?? 400, { ok: false, code: parsedSend.code, error: parsedSend.message })
    return true
  }

  const parsedReaction = reactionsMatch ? parseMeshChannelReactionBody(body ?? {}) : undefined
  if (parsedReaction && !parsedReaction.ok) {
    writeJson(response, 400, { ok: false, code: parsedReaction.code, error: parsedReaction.message })
    return true
  }

  const parsedSettingsQuery = settingsMatch && !isWrite ? parseMeshChannelSettingsQuery(searchParams) : undefined
  if (parsedSettingsQuery && !parsedSettingsQuery.ok) {
    writeJson(response, 400, { ok: false, code: 'INVALID_REQUEST', error: parsedSettingsQuery.message })
    return true
  }

  const parsedSettingsPatch = settingsMatch && isWrite ? parseMeshChannelSettingsPatchBody(body ?? {}) : undefined
  if (parsedSettingsPatch && !parsedSettingsPatch.ok) {
    writeJson(response, 400, { ok: false, code: parsedSettingsPatch.code, error: parsedSettingsPatch.message })
    return true
  }

  if (isSelf) {
    const bridge = service.getLocalChannelBridge()
    if (!bridge) {
      writeJson(response, 501, {
        ok: false,
        ...(convsMatch || bindingsMatch
          ? { items: [] }
          : msgsMatch && !isWrite
          ? { items: [], source: 'activity' }
          : {}),
        code: 'CHANNEL_UNSUPPORTED',
        error: 'Channel service is not enabled on this node',
      })
      return true
    }
    if (convsMatch && parsedConvs?.ok) {
      if (!bridge.listConversations) {
        writeJson(response, 501, {
          ok: false,
          items: [],
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel conversations endpoint is not supported on this node',
        })
        return true
      }
      const res = await bridge.listConversations(connectionToken, {
        ...(parsedConvs.limit !== undefined ? { limit: parsedConvs.limit } : {}),
        ...(parsedConvs.cursor !== undefined ? { cursor: parsedConvs.cursor } : {}),
      })
      if (!res.ok) {
        writeJson(response, mapChatErrorStatus(res.code), {
          ok: false,
          items: [],
          ...(res.code ? { code: res.code } : {}),
          error: res.error ?? 'Channel conversations unavailable',
        })
        return true
      }
      writeJson(response, 200, {
        ok: true,
        items: sanitizeConversationList(res.items),
        ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
      })
      return true
    }
    if (bindingsMatch && parsedBindings?.ok && conversationId) {
      if (!bridge.listBindings) {
        writeJson(response, 501, {
          ok: false,
          items: [],
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel bindings endpoint is not supported on this node',
        })
        return true
      }
      const res = await bridge.listBindings(connectionToken, conversationId, { kind: parsedBindings.kind })
      if (!res.ok) {
        writeJson(response, mapChatErrorStatus(res.code), {
          ok: false,
          items: [],
          ...(res.code ? { code: res.code } : {}),
          error: res.error ?? 'Channel bindings unavailable',
        })
        return true
      }
      writeJson(response, 200, {
        ok: true,
        items: sanitizeBindingList(res.items, self.nodeId),
      })
      return true
    }
    if (msgsMatch && !isWrite && parsedMsgs?.ok && conversationId) {
      if (!bridge.listMessages) {
        writeJson(response, 501, {
          ok: false,
          items: [],
          source: 'activity',
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel messages endpoint is not supported on this node',
        })
        return true
      }
      const res = await bridge.listMessages(connectionToken, conversationId, {
        kind: parsedMsgs.kind,
        ...(parsedMsgs.limit !== undefined ? { limit: parsedMsgs.limit } : {}),
        ...(parsedMsgs.cursor !== undefined ? { cursor: parsedMsgs.cursor } : {}),
        source: parsedMsgs.source,
      })
      if (!res.ok) {
        writeJson(response, mapChatErrorStatus(res.code), {
          ok: false,
          items: [],
          source: sanitizeMeshChannelResolvedSource(res.source),
          ...(res.code ? { code: res.code } : {}),
          error: res.error ?? 'Channel messages unavailable',
        })
        return true
      }
      const capabilities = sanitizeMeshChannelCapabilities(res.capabilities)
      writeJson(response, 200, {
        ok: true,
        items: sanitizeMessageList(res.items, self.nodeId),
        ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
        source: sanitizeMeshChannelResolvedSource(res.source),
        ...(capabilities !== undefined ? { capabilities } : {}),
      })
      return true
    }
    if (msgsMatch && isWrite && parsedSend?.ok && conversationId) {
      if (!bridge.sendMessage) {
        writeJson(response, 501, {
          ok: false,
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel message send is not supported on this node',
        })
        return true
      }
      const res = await bridge.sendMessage(connectionToken, conversationId, parsedSend.data)
      writeJson(response, res.ok ? 200 : mapChatErrorStatus(res.code, true), res)
      return true
    }
    if (reactionsMatch && parsedReaction?.ok && conversationId && messageId) {
      if (!bridge.reactToMessage) {
        writeJson(response, 501, {
          ok: false,
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel message reactions are not supported on this node',
        })
        return true
      }
      const res = await bridge.reactToMessage(connectionToken, conversationId, messageId, parsedReaction.data)
      writeJson(response, res.ok ? 200 : mapChatErrorStatus(res.code, true), res)
      return true
    }
    if (settingsMatch && !isWrite && parsedSettingsQuery?.ok && conversationId) {
      if (!bridge.getConversationSettings) {
        writeJson(response, 501, {
          ok: false,
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel conversation settings endpoint is not supported on this node',
        })
        return true
      }
      const res = await bridge.getConversationSettings(
        connectionToken,
        conversationId,
        parsedSettingsQuery.kind !== undefined ? { kind: parsedSettingsQuery.kind } : {},
      )
      if (!res.ok) {
        writeJson(response, mapChatErrorStatus(res.code), res)
        return true
      }
      const sanitized = sanitizeMeshChannelConversationSettingsResponse(res, {
        nodeId: self.nodeId,
        connectionToken,
        conversationId,
      })
      writeJson(response, 200, sanitized ?? res)
      return true
    }
    if (settingsMatch && isWrite && parsedSettingsPatch?.ok && conversationId) {
      if (!bridge.patchConversationSettings) {
        writeJson(response, 501, {
          ok: false,
          code: 'CHANNEL_UNSUPPORTED',
          error: 'Channel conversation settings update is not supported on this node',
        })
        return true
      }
      const res = await bridge.patchConversationSettings(connectionToken, conversationId, parsedSettingsPatch.data)
      if (!res.ok) {
        writeJson(response, mapChatErrorStatus(res.code), res)
        return true
      }
      const sanitized = sanitizeMeshChannelConversationSettingsResponse(res, {
        nodeId: self.nodeId,
        connectionToken,
        conversationId,
      })
      writeJson(response, 200, sanitized ?? res)
      return true
    }
    return false
  }

  const resolved = resolvePeerTarget(service, nodeId, {
    ...(zoneId ? { zoneId } : {}),
    ...(viaNodeId ? { viaNodeId } : {}),
  })
  if ('error' in resolved) {
    writeJson(response, resolved.status, {
      ok: false,
      ...(convsMatch || bindingsMatch ? { items: [] } : msgsMatch && !isWrite ? { items: [], source: 'activity' } : {}),
      code: resolved.code,
      error: resolved.error,
    })
    return true
  }

  const outboundAction = isRead ? 'outbound.observe' : 'outbound.manage'
  if (
    resolved.transportPeer.linkPolicy
    && !canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, outboundAction)
  ) {
    writeJson(response, 403, {
      ok: false,
      ...(convsMatch || bindingsMatch ? { items: [] } : msgsMatch && !isWrite ? { items: [], source: 'activity' } : {}),
      code: 'FORBIDDEN',
      error: `edge-control-denied:${outboundAction}`,
    })
    return true
  }

  const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
  const assertion = resolved.runtime.auth.signPrincipalAssertion(
    principal,
    ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
  )
  const encodedToken = encodeURIComponent(connectionToken)

  if (convsMatch && parsedConvs?.ok) {
    const query = new URLSearchParams()
    if (parsedConvs.limit !== undefined) query.set('limit', String(parsedConvs.limit))
    if (parsedConvs.cursor !== undefined) query.set('cursor', parsedConvs.cursor)
    if (effectiveZone) query.set('zoneId', effectiveZone)
    if (resolved.delegated) query.set('targetNodeId', nodeId)
    const pathAndQuery = query.toString()
      ? `/mesh/v1/channels/connections/${encodedToken}/conversations?${query.toString()}`
      : `/mesh/v1/channels/connections/${encodedToken}/conversations`
    const res = await service.httpClient.requestPeerJson<MeshChannelConversationsResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'GET',
      pathAndQuery,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: DEFAULT_CHAT_READ_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      writeJson(response, 200, {
        ok: true,
        items: sanitizeConversationList(res.data.items),
        ...(typeof res.data.nextCursor === 'string' && res.data.nextCursor ? { nextCursor: res.data.nextCursor } : {}),
      })
      return true
    }
    const failed = normalizePeerFailure(res, 'Failed to fetch remote channel conversations')
    writeJson(response, failed.httpStatus, { ok: false, items: [], code: failed.code, error: failed.error })
    return true
  }

  const encodedConv = encodeURIComponent(conversationId!)

  if (bindingsMatch && parsedBindings?.ok) {
    const query = new URLSearchParams()
    query.set('kind', parsedBindings.kind)
    if (effectiveZone) query.set('zoneId', effectiveZone)
    if (resolved.delegated) query.set('targetNodeId', nodeId)
    const pathAndQuery =
      `/mesh/v1/channels/connections/${encodedToken}/conversations/${encodedConv}/bindings?${query.toString()}`
    const res = await service.httpClient.requestPeerJson<MeshChannelBindingsResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'GET',
      pathAndQuery,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: DEFAULT_CHAT_READ_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      writeJson(response, 200, {
        ok: true,
        items: sanitizeBindingList(res.data.items, nodeId),
      })
      return true
    }
    const failed = normalizePeerFailure(res, 'Failed to fetch remote channel bindings')
    writeJson(response, failed.httpStatus, { ok: false, items: [], code: failed.code, error: failed.error })
    return true
  }

  if (msgsMatch && !isWrite && parsedMsgs?.ok) {
    const query = new URLSearchParams()
    query.set('kind', parsedMsgs.kind)
    if (parsedMsgs.limit !== undefined) query.set('limit', String(parsedMsgs.limit))
    if (parsedMsgs.cursor !== undefined) query.set('cursor', parsedMsgs.cursor)
    query.set('source', parsedMsgs.source)
    if (effectiveZone) query.set('zoneId', effectiveZone)
    if (resolved.delegated) query.set('targetNodeId', nodeId)
    const pathAndQuery =
      `/mesh/v1/channels/connections/${encodedToken}/conversations/${encodedConv}/messages?${query.toString()}`
    const res = await service.httpClient.requestPeerJson<MeshChannelMessagesResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'GET',
      pathAndQuery,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: DEFAULT_CHAT_READ_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      const capabilities = sanitizeMeshChannelCapabilities(res.data.capabilities)
      writeJson(response, 200, {
        ok: true,
        items: sanitizeMessageList(res.data.items, nodeId),
        ...(typeof res.data.nextCursor === 'string' && res.data.nextCursor ? { nextCursor: res.data.nextCursor } : {}),
        source: sanitizeMeshChannelResolvedSource(res.data.source),
        ...(capabilities !== undefined ? { capabilities } : {}),
      })
      return true
    }
    const failed = normalizePeerFailure(res, 'Failed to fetch remote channel messages')
    writeJson(response, failed.httpStatus, {
      ok: false,
      items: [],
      source: 'activity',
      code: failed.code,
      error: failed.error,
    })
    return true
  }

  if (msgsMatch && isWrite && parsedSend?.ok) {
    const peerPath = `/mesh/v1/channels/connections/${encodedToken}/conversations/${encodedConv}/messages`
    const forwardPayload: Record<string, unknown> = { ...parsedSend.data }
    if (effectiveZone) forwardPayload.zoneId = effectiveZone
    if (resolved.delegated) forwardPayload.targetNodeId = nodeId
    const res = await service.httpClient.requestPeerJson<MeshChannelSendMessageResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'POST',
      pathAndQuery: peerPath,
      body: forwardPayload,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: parsedSend.data.attachments && parsedSend.data.attachments.length > 0
        ? DEFAULT_CHAT_MEDIA_SEND_PEER_TIMEOUT_MS
        : DEFAULT_CHAT_SEND_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      writeJson(response, 200, res.data)
      return true
    }
    const failed = normalizePeerFailure(res, 'Failed to send message to remote channel')
    writeJson(response, failed.httpStatus, { ok: false, code: failed.code, error: failed.error })
    return true
  }

  if (reactionsMatch && parsedReaction?.ok && messageId) {
    const encodedMsg = encodeURIComponent(messageId)
    const peerPath =
      `/mesh/v1/channels/connections/${encodedToken}/conversations/${encodedConv}/messages/${encodedMsg}/reactions`
    const forwardPayload: Record<string, unknown> = { ...parsedReaction.data }
    if (effectiveZone) forwardPayload.zoneId = effectiveZone
    if (resolved.delegated) forwardPayload.targetNodeId = nodeId
    const res = await service.httpClient.requestPeerJson<MeshChannelMessageReactionResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'POST',
      pathAndQuery: peerPath,
      body: forwardPayload,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: DEFAULT_CHAT_SEND_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      writeJson(response, 200, res.data)
      return true
    }
    const failed = normalizePeerFailure(res, 'Failed to update reaction on remote channel')
    writeJson(response, failed.httpStatus, { ok: false, code: failed.code, error: failed.error })
    return true
  }

  if (settingsMatch && !isWrite && parsedSettingsQuery?.ok) {
    const query = new URLSearchParams()
    if (parsedSettingsQuery.kind !== undefined) query.set('kind', parsedSettingsQuery.kind)
    if (effectiveZone) query.set('zoneId', effectiveZone)
    if (resolved.delegated) query.set('targetNodeId', nodeId)
    const pathAndQuery = query.toString()
      ? `/mesh/v1/channels/connections/${encodedToken}/conversations/${encodedConv}/settings?${query.toString()}`
      : `/mesh/v1/channels/connections/${encodedToken}/conversations/${encodedConv}/settings`
    const res = await service.httpClient.requestPeerJson<MeshChannelConversationSettingsResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'GET',
      pathAndQuery,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: DEFAULT_CHAT_READ_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      const sanitized = sanitizeMeshChannelConversationSettingsResponse(res.data, {
        nodeId,
        connectionToken,
        conversationId: conversationId!,
      })
      if (sanitized) {
        writeJson(response, 200, sanitized)
        return true
      }
    }
    const failed = normalizePeerFailure(res, 'Failed to fetch remote channel conversation settings')
    writeJson(response, failed.httpStatus, { ok: false, code: failed.code, error: failed.error })
    return true
  }

  if (settingsMatch && isWrite && parsedSettingsPatch?.ok) {
    const peerPath = `/mesh/v1/channels/connections/${encodedToken}/conversations/${encodedConv}/settings`
    const forwardPayload: Record<string, unknown> = { ...parsedSettingsPatch.data }
    if (effectiveZone) forwardPayload.zoneId = effectiveZone
    if (resolved.delegated) forwardPayload.targetNodeId = nodeId
    const res = await service.httpClient.requestPeerJson<MeshChannelConversationSettingsResponse>({
      peer: effectivePeerDescriptor(resolved.transportPeer),
      method: 'PATCH',
      pathAndQuery: peerPath,
      body: forwardPayload,
      principalAssertion: assertion,
      authOverride: resolved.runtime.auth,
      timeoutMs: DEFAULT_CHAT_SEND_PEER_TIMEOUT_MS,
    })
    if (res.ok && res.data && res.data.ok) {
      const sanitized = sanitizeMeshChannelConversationSettingsResponse(res.data, {
        nodeId,
        connectionToken,
        conversationId: conversationId!,
      })
      if (sanitized) {
        writeJson(response, 200, sanitized)
        return true
      }
    }
    const failed = normalizePeerFailure(res, 'Failed to update remote channel conversation settings')
    writeJson(response, failed.httpStatus, { ok: false, code: failed.code, error: failed.error })
    return true
  }

  return false
}
