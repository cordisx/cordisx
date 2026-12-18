import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  isValidMeshConversationId,
  isValidMeshMessageId,
  type MeshChannelBindingItem,
  type MeshChannelConversationItem,
  type MeshChannelMessageItem,
  parseMeshChannelBindingsQuery,
  parseMeshChannelConversationsQuery,
  parseMeshChannelMessagesQuery,
  parseMeshChannelReactionBody,
  parseMeshChannelSendMessageBody,
  sanitizeMeshChannelBindingItem,
  sanitizeMeshChannelCapabilities,
  sanitizeMeshChannelConversationItem,
  sanitizeMeshChannelMessageItem,
  sanitizeMeshChannelResolvedSource,
} from './channel-chat-types.js'
import {
  type MeshChannelConversationSettingsResponse,
  parseMeshChannelSettingsPatchBody,
  parseMeshChannelSettingsQuery,
  sanitizeMeshChannelConversationSettingsResponse,
} from './channel-settings-types.js'
import { isValidMeshChannelToken } from './channel-proxy-types.js'
import {
  checkInboundEdgeControl,
  decodeDelegatedRouteQueryParam,
  extractMeshHeaderAssertion,
  maybeForwardDelegatedRequest,
  verifyTaskPrincipalAndDelegation,
  writeMeshJson as writeJson,
} from './http-routes-support.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from './node-service.js'
import type { MeshDelegatedRouteHop, MeshPrincipalAssertion } from './protocol-v1.js'

const PEER_CONVERSATIONS_RE = /^\/mesh\/v1\/channels\/connections\/([^/]+)\/conversations$/u
const PEER_MESSAGES_RE = /^\/mesh\/v1\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/messages$/u
const PEER_REACTIONS_RE =
  /^\/mesh\/v1\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/messages\/([^/]+)\/reactions$/u
const PEER_BINDINGS_RE = /^\/mesh\/v1\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/bindings$/u
const PEER_SETTINGS_RE = /^\/mesh\/v1\/channels\/connections\/([^/]+)\/conversations\/([^/]+)\/settings$/u

export function safeDecodeChatSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

export function mapChatErrorStatus(code: string | undefined, isSend = false): number {
  if (code === 'TARGET_UNAVAILABLE' || code === 'NOT_FOUND') return 404
  if (code === 'ATTACHMENT_TOO_LARGE' || code === 'PAYLOAD_TOO_LARGE') return 413
  if (
    code === 'STALE_CURSOR'
    || code === 'INVALID_REQUEST'
    || code === 'INVALID_TARGET'
    || code === 'TOO_MANY_ATTACHMENTS'
    || code === 'INVALID_CONTINUATION_POLICY'
    || code === 'INVALID_TASK_CONFIGURATION'
    || code === 'INVALID_REPLY_MODE'
  ) return 400
  if (code === 'FORBIDDEN' || code === 'PERMISSION_DENIED') return 403
  if (
    code === 'CHANNEL_UNSUPPORTED'
    || code === 'CHANNEL_CHAT_UNSUPPORTED'
    || code === 'CHANNEL_REACTION_UNAVAILABLE'
  ) return 501
  if (code === 'CONNECTION_NOT_READY' || code === 'CHANNEL_UNAVAILABLE') return 503
  return isSend ? 502 : 503
}

export function sanitizeConversationList(raw: unknown): readonly MeshChannelConversationItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(sanitizeMeshChannelConversationItem)
    .filter((item): item is MeshChannelConversationItem => item !== null)
}

export function sanitizeMessageList(raw: unknown, fallbackNodeId?: string): readonly MeshChannelMessageItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(sanitizeMeshChannelMessageItem)
    .filter((item): item is MeshChannelMessageItem => item !== null)
    .map(item =>
      item.sourceSession && !item.sourceSession.nodeId && fallbackNodeId
        ? { ...item, sourceSession: { ...item.sourceSession, nodeId: fallbackNodeId } }
        : item
    )
}

export function sanitizeBindingList(raw: unknown, fallbackNodeId?: string): readonly MeshChannelBindingItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(sanitizeMeshChannelBindingItem)
    .filter((item): item is MeshChannelBindingItem => item !== null)
    .map(item => (!item.nodeId && fallbackNodeId ? { ...item, nodeId: fallbackNodeId } : item))
}

/**
 * Handle Peer-to-Peer `/mesh/v1/channels/connections/:token/conversations...` routes
 * (Mutual Ed25519 already verified by `handleMeshPeerHttpRoutes`).
 */
export async function handleMeshChannelChatPeerRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly method: string
  readonly parsedBody: Record<string, unknown> | null
  readonly verified: VerifiedInboundMeshRequest
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { request, response, url, method, parsedBody, verified, service } = input
  const pathname = url.pathname

  const convsMatch = PEER_CONVERSATIONS_RE.exec(pathname)
  const msgsMatch = PEER_MESSAGES_RE.exec(pathname)
  const reactionsMatch = PEER_REACTIONS_RE.exec(pathname)
  const bindingsMatch = PEER_BINDINGS_RE.exec(pathname)
  const settingsMatch = PEER_SETTINGS_RE.exec(pathname)
  if (!convsMatch && !msgsMatch && !reactionsMatch && !bindingsMatch && !settingsMatch) return false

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

  const edgeCheck = checkInboundEdgeControl(verified, isWrite)
  if (!edgeCheck.ok) {
    writeJson(response, edgeCheck.status, {
      ok: false,
      error: edgeCheck.code,
      reason: edgeCheck.reason,
      message: edgeCheck.reason,
    })
    return true
  }

  const headerAssertion = extractMeshHeaderAssertion(request)
  if (isWrite && !parsedBody) {
    writeJson(response, 400, { ok: false, code: 'INVALID_JSON', error: 'INVALID_JSON', message: 'Invalid JSON body' })
    return true
  }

  const targetNodeId = isRead
    ? url.searchParams.get('targetNodeId')?.trim() || undefined
    : typeof parsedBody?.targetNodeId === 'string'
    ? parsedBody.targetNodeId.trim() || undefined
    : url.searchParams.get('targetNodeId')?.trim() || undefined
  const delegatedRoute = isRead
    ? decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
    : Array.isArray(parsedBody?.delegatedRoute)
    ? (parsedBody.delegatedRoute as readonly MeshDelegatedRouteHop[])
    : decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
  const assertionInput = isRead
    ? headerAssertion
    : (parsedBody?.assertion as MeshPrincipalAssertion | undefined) ?? headerAssertion

  if (targetNodeId && targetNodeId !== verified.auth.nodeId) {
    return await maybeForwardDelegatedRequest({
      service,
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      method: method as 'GET' | 'POST' | 'PATCH',
      pathname,
      url,
      body: isRead ? null : parsedBody,
      assertionInput,
      targetNodeId,
      incomingRoute: delegatedRoute,
      isWrite,
      response,
    })
  }

  const verifiedPrincipal = await verifyTaskPrincipalAndDelegation({
    verified,
    ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
    assertionInput,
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
  if (verifiedPrincipal.assertion.principalKind === 'guest') {
    writeJson(response, 403, {
      ok: false,
      error: 'FORBIDDEN',
      reason: isRead ? 'guest-cannot-view-channels' : 'guest-cannot-manage-channels',
    })
    return true
  }
  const requiredAction = isRead ? 'mesh.view' : 'peer.manage'
  const authz = verified.auth.authorizeAction(verifiedPrincipal.assertion, requiredAction)
  if (!authz.ok) {
    writeJson(response, authz.status, {
      ok: false,
      error: authz.code,
      reason: authz.reason,
      message: authz.reason,
    })
    return true
  }

  const bridge = service.getLocalChannelBridge()
  if (!bridge) {
    writeJson(response, 501, {
      ok: false,
      ...(convsMatch || bindingsMatch ? { items: [] } : msgsMatch && !isWrite ? { items: [], source: 'activity' } : {}),
      code: 'CHANNEL_UNSUPPORTED',
      error: 'CHANNEL_UNSUPPORTED',
      message: 'Channel service is not enabled on this node',
    })
    return true
  }

  const rawToken = (convsMatch ?? msgsMatch ?? reactionsMatch ?? bindingsMatch ?? settingsMatch)![1]!
  const connectionToken = safeDecodeChatSegment(rawToken)
  if (!connectionToken || !isValidMeshChannelToken(connectionToken)) {
    writeJson(response, 400, {
      ok: false,
      ...(convsMatch || bindingsMatch ? { items: [] } : msgsMatch && !isWrite ? { items: [], source: 'activity' } : {}),
      code: 'INVALID_REQUEST',
      error: 'INVALID_REQUEST',
      message: 'Invalid connectionToken',
    })
    return true
  }

  if (convsMatch) {
    if (!bridge.listConversations) {
      writeJson(response, 501, {
        ok: false,
        items: [],
        code: 'CHANNEL_UNSUPPORTED',
        error: 'CHANNEL_UNSUPPORTED',
        message: 'Channel conversations endpoint is not supported on this node',
      })
      return true
    }
    const parsedQuery = parseMeshChannelConversationsQuery(url.searchParams)
    if (!parsedQuery.ok) {
      writeJson(response, 400, {
        ok: false,
        items: [],
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: parsedQuery.message,
      })
      return true
    }
    const result = await bridge.listConversations(connectionToken, {
      ...(parsedQuery.limit !== undefined ? { limit: parsedQuery.limit } : {}),
      ...(parsedQuery.cursor !== undefined ? { cursor: parsedQuery.cursor } : {}),
    })
    if (!result.ok) {
      writeJson(response, mapChatErrorStatus(result.code), {
        ok: false,
        items: [],
        ...(result.code ? { code: result.code } : {}),
        error: result.code ?? 'CONVERSATIONS_UNAVAILABLE',
        message: result.error ?? 'Channel conversations unavailable',
      })
      return true
    }
    writeJson(response, 200, {
      ok: true,
      items: sanitizeConversationList(result.items),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    })
    return true
  }

  const rawConversationId = (msgsMatch ?? reactionsMatch ?? bindingsMatch ?? settingsMatch)![2]!
  const conversationId = safeDecodeChatSegment(rawConversationId)
  if (!conversationId || !isValidMeshConversationId(conversationId)) {
    writeJson(response, 400, {
      ok: false,
      ...(bindingsMatch ? { items: [] } : !isWrite ? { items: [], source: 'activity' } : {}),
      code: 'INVALID_REQUEST',
      error: 'INVALID_REQUEST',
      message: 'Invalid conversationId',
    })
    return true
  }

  if (bindingsMatch) {
    if (!bridge.listBindings) {
      writeJson(response, 501, {
        ok: false,
        items: [],
        code: 'CHANNEL_UNSUPPORTED',
        error: 'CHANNEL_UNSUPPORTED',
        message: 'Channel bindings endpoint is not supported on this node',
      })
      return true
    }
    const parsedQuery = parseMeshChannelBindingsQuery(url.searchParams)
    if (!parsedQuery.ok) {
      writeJson(response, 400, {
        ok: false,
        items: [],
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: parsedQuery.message,
      })
      return true
    }
    const result = await bridge.listBindings(connectionToken, conversationId, { kind: parsedQuery.kind })
    if (!result.ok) {
      writeJson(response, mapChatErrorStatus(result.code), {
        ok: false,
        items: [],
        ...(result.code ? { code: result.code } : {}),
        error: result.code ?? 'BINDINGS_UNAVAILABLE',
        message: result.error ?? 'Channel bindings unavailable',
      })
      return true
    }
    writeJson(response, 200, {
      ok: true,
      items: sanitizeBindingList(result.items, verified.auth.nodeId),
    })
    return true
  }

  if (msgsMatch && !isWrite) {
    if (!bridge.listMessages) {
      writeJson(response, 501, {
        ok: false,
        items: [],
        source: 'activity',
        code: 'CHANNEL_UNSUPPORTED',
        error: 'CHANNEL_UNSUPPORTED',
        message: 'Channel messages endpoint is not supported on this node',
      })
      return true
    }
    const parsedQuery = parseMeshChannelMessagesQuery(url.searchParams)
    if (!parsedQuery.ok) {
      writeJson(response, 400, {
        ok: false,
        items: [],
        source: 'activity',
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: parsedQuery.message,
      })
      return true
    }
    const result = await bridge.listMessages(connectionToken, conversationId, {
      kind: parsedQuery.kind,
      ...(parsedQuery.limit !== undefined ? { limit: parsedQuery.limit } : {}),
      ...(parsedQuery.cursor !== undefined ? { cursor: parsedQuery.cursor } : {}),
      source: parsedQuery.source,
    })
    if (!result.ok) {
      writeJson(response, mapChatErrorStatus(result.code), {
        ok: false,
        items: [],
        source: sanitizeMeshChannelResolvedSource(result.source),
        ...(result.code ? { code: result.code } : {}),
        error: result.code ?? 'MESSAGES_UNAVAILABLE',
        message: result.error ?? 'Channel messages unavailable',
      })
      return true
    }
    const capabilities = sanitizeMeshChannelCapabilities(result.capabilities)
    writeJson(response, 200, {
      ok: true,
      items: sanitizeMessageList(result.items, verified.auth.nodeId),
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      source: sanitizeMeshChannelResolvedSource(result.source),
      ...(capabilities !== undefined ? { capabilities } : {}),
    })
    return true
  }

  if (msgsMatch && isWrite) {
    if (!bridge.sendMessage) {
      writeJson(response, 501, {
        ok: false,
        code: 'CHANNEL_UNSUPPORTED',
        error: 'CHANNEL_UNSUPPORTED',
        message: 'Channel message send is not supported on this node',
      })
      return true
    }
    const parsed = parseMeshChannelSendMessageBody(parsedBody!)
    if (!parsed.ok) {
      writeJson(response, parsed.status ?? 400, {
        ok: false,
        code: parsed.code,
        error: parsed.code,
        message: parsed.message,
      })
      return true
    }
    const result = await bridge.sendMessage(connectionToken, conversationId, parsed.data)
    if (!result.ok) {
      writeJson(response, mapChatErrorStatus(result.code, true), {
        ok: false,
        ...(result.code ? { code: result.code } : {}),
        error: result.code ?? 'CHANNEL_SEND_FAILED',
        message: result.error ?? 'Failed to send channel message',
      })
      return true
    }
    writeJson(response, 200, result)
    return true
  }

  if (reactionsMatch) {
    const messageId = safeDecodeChatSegment(reactionsMatch[3]!)
    if (!messageId || !isValidMeshMessageId(messageId)) {
      writeJson(response, 400, {
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: 'Invalid messageId',
      })
      return true
    }
    if (!bridge.reactToMessage) {
      writeJson(response, 501, {
        ok: false,
        code: 'CHANNEL_UNSUPPORTED',
        error: 'CHANNEL_UNSUPPORTED',
        message: 'Channel message reactions are not supported on this node',
      })
      return true
    }
    const parsed = parseMeshChannelReactionBody(parsedBody!)
    if (!parsed.ok) {
      writeJson(response, 400, {
        ok: false,
        code: parsed.code,
        error: parsed.code,
        message: parsed.message,
      })
      return true
    }
    const result = await bridge.reactToMessage(connectionToken, conversationId, messageId, parsed.data)
    if (!result.ok) {
      writeJson(response, mapChatErrorStatus(result.code, true), {
        ok: false,
        ...(result.code ? { code: result.code } : {}),
        error: result.code ?? 'CHANNEL_REACTION_FAILED',
        message: result.error ?? 'Failed to update message reaction',
      })
      return true
    }
    writeJson(response, 200, result)
    return true
  }

  if (settingsMatch && !isWrite) {
    if (!bridge.getConversationSettings) {
      writeJson(response, 501, {
        ok: false,
        code: 'CHANNEL_UNSUPPORTED',
        error: 'CHANNEL_UNSUPPORTED',
        message: 'Channel conversation settings endpoint is not supported on this node',
      })
      return true
    }
    const parsedQuery = parseMeshChannelSettingsQuery(url.searchParams)
    if (!parsedQuery.ok) {
      writeJson(response, 400, {
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'INVALID_REQUEST',
        message: parsedQuery.message,
      })
      return true
    }
    const result: MeshChannelConversationSettingsResponse = await bridge.getConversationSettings(
      connectionToken,
      conversationId,
      parsedQuery.kind !== undefined ? { kind: parsedQuery.kind } : {},
    )
    if (!result.ok) {
      writeJson(response, mapChatErrorStatus(result.code), {
        ok: false,
        ...(result.code ? { code: result.code } : {}),
        error: result.code ?? 'SETTINGS_UNAVAILABLE',
        message: result.error ?? 'Channel conversation settings unavailable',
      })
      return true
    }
    const sanitized = sanitizeMeshChannelConversationSettingsResponse(result, {
      nodeId: verified.auth.nodeId,
      connectionToken,
      conversationId,
    })
    writeJson(response, 200, sanitized ?? result)
    return true
  }

  if (settingsMatch && isWrite) {
    if (!bridge.patchConversationSettings) {
      writeJson(response, 501, {
        ok: false,
        code: 'CHANNEL_UNSUPPORTED',
        error: 'CHANNEL_UNSUPPORTED',
        message: 'Channel conversation settings update is not supported on this node',
      })
      return true
    }
    const parsed = parseMeshChannelSettingsPatchBody(parsedBody!)
    if (!parsed.ok) {
      writeJson(response, 400, {
        ok: false,
        code: parsed.code,
        error: parsed.code,
        message: parsed.message,
      })
      return true
    }
    const result: MeshChannelConversationSettingsResponse = await bridge.patchConversationSettings(
      connectionToken,
      conversationId,
      parsed.data,
    )
    if (!result.ok) {
      writeJson(response, mapChatErrorStatus(result.code), {
        ok: false,
        ...(result.code ? { code: result.code } : {}),
        error: result.code ?? 'SETTINGS_UPDATE_FAILED',
        message: result.error ?? 'Failed to update channel conversation settings',
      })
      return true
    }
    const sanitized = sanitizeMeshChannelConversationSettingsResponse(result, {
      nodeId: verified.auth.nodeId,
      connectionToken,
      conversationId,
    })
    writeJson(response, 200, sanitized ?? result)
    return true
  }

  return false
}
