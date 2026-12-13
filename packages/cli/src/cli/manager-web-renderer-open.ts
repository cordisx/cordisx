import type { IncomingMessage, ServerResponse } from 'node:http'
import { isManagerOwnerOpenFailure, type ManagerWebOpenFailure } from './manager-renderer-open-failure.js'
import type { ManagerHostCodeReader } from './manager-shared-renderer-code.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import type { ManagerRendererHandle } from './manager-renderer-sessions.js'
import { createManagerRendererGraphSession } from './manager-renderer-graph-session.js'
import { createManagerRendererBootstrap } from './manager-renderer-bootstrap.js'
import { managerWebJson as json, managerWebObject as object } from './manager-web-http.js'
import {
  GUEST_ALLOWED_PLUGIN_IDS,
  isGuestPrincipal,
  LOCAL_OWNER_PRINCIPAL,
  type ManagerPrincipal,
  toSessionPrincipalV1,
} from './manager-auth-principal.js'
import {
  buildManagerShellProjection,
  resolveShellRequestLocale,
  updateManagerShellProjectionCache,
} from './manager-shell-projection.js'

const rendererChannelAllowlist = new Set([
  'plugin-management',
  'managed-service-ui',
  'channel-actions',
  'channel-credentials',
  'desktop-package-config',
  'model-services',
  'native-catalog',
  'service-config',
  'marketplace',
  'permission-policy',
  'permission-once',
  'permission-history',
  'owner-document',
  'platform-models',
  'platform-tasks',
  'platform-mcp-apps',
  'certified-trust',
])

export type ManagerWebOpenResult = ManagerRendererHandle | ManagerWebOpenFailure

type OpenSession = {
  readonly id: string
  readonly controller: AbortController
  readonly principal?: ManagerPrincipal
  rendererOpenAttempted?: boolean
  rendererOpen?: Promise<ManagerWebOpenResult>
  rendererCommands: boolean
  rendererChannels: readonly string[]
  graphs?: ReturnType<typeof createManagerRendererGraphSession>
  rendererBootstrap?: ReturnType<typeof createManagerRendererBootstrap>
}

/** Coalesce concurrent opens. Only a definite owner rejection permits a fresh attempt with the same browser identity. */
export async function openManagerWebRenderer(
  owner: ManagerOwner,
  gateway: ManagerRendererGatewayProof,
  session: OpenSession,
  managerOrigin: string,
  token: string,
  activeSession: () => boolean,
  hostCode?: ManagerHostCodeReader,
) {
  if (session.rendererOpen) return await session.rendererOpen
  // Retirement must reconcile every attempted open, including one with a lost owner reply.
  session.rendererOpenAttempted = true
  let retryable = false
  const opening = (async (): Promise<ManagerWebOpenResult> => {
    try {
      const result = object(
        await owner.request({
          kind: 'manager-renderer',
          action: 'open',
          gateway,
          browserSessionId: session.id,
        }, { signal: session.controller.signal }),
      )
      if (result?.status === 'unavailable') {
        const legacyRefusal = Object.keys(result).length === 1
        const knownReason = Object.keys(result).length === 2 && isManagerOwnerOpenFailure(result.reason)
          ? result.reason
          : undefined
        if (legacyRefusal || knownReason) {
          // The owner still enforces its per-browser tombstone if it allocated and retired a peer.
          retryable = true
          return knownReason ?? 'owner-refused'
        }
      }
      const handle = object(result?.handle)
      if (
        result?.status !== 'ok' || !handle
        || !Array.isArray(result.channels) || !result.channels.includes('plugin-management')
        || result.channels.length > rendererChannelAllowlist.size
        || new Set(result.channels).size !== result.channels.length
        || result.channels.some(channel => typeof channel !== 'string' || !rendererChannelAllowlist.has(channel))
        || result.commands !== undefined && typeof result.commands !== 'boolean'
        || typeof handle.rendererId !== 'string' || !/^[a-f0-9]{64}$/u.test(handle.rendererId)
        || typeof handle.grant !== 'string' || !/^[a-f0-9]{64}$/u.test(handle.grant)
        || handle.ownerGeneration !== owner.generation
      ) return 'owner-reply-invalid'
      const privateHandle = {
        rendererId: handle.rendererId,
        grant: handle.grant,
        ownerGeneration: handle.ownerGeneration,
      }
      if (!activeSession()) {
        // The normal revocation is already in flight. If a transport
        // still delivers a late handle, retire that exact handle too.
        void owner.request({
          kind: 'manager-renderer',
          action: 'close',
          gateway,
          browserSessionId: session.id,
          handle: privateHandle,
        }, { timeoutMs: 1_000 }).catch(() => undefined)
        return 'session-retired'
      }
      const principal = session.principal ?? LOCAL_OWNER_PRINCIPAL
      const guest = isGuestPrincipal(principal)
      session.rendererCommands = result.commands === true
      session.rendererChannels = guest
        ? ([...result.channels] as string[]).filter(channel =>
          channel === 'platform-tasks' || channel === 'plugin-management' || channel === 'certified-trust'
        )
        : [...result.channels] as string[]
      if (session.rendererCommands) {
        session.graphs = createManagerRendererGraphSession({
          managerOrigin,
          profileId: owner.profileId,
          generation: owner.generation,
          rendererId: privateHandle.rendererId,
          isCurrent: activeSession,
          forbiddenSecrets: [token, gateway.instanceToken, privateHandle.grant],
          ...(guest ? { allowedPluginIds: GUEST_ALLOWED_PLUGIN_IDS } : {}),
        })
        session.rendererBootstrap = createManagerRendererBootstrap({
          ...(hostCode ? { hostCode } : {}),
          owner,
          invocation: { gateway, browserSessionId: session.id, handle: privateHandle },
          managerOrigin,
          projection: session.graphs,
          isCurrent: async () => activeSession() && await owner.isCurrent().catch(() => false) && activeSession(),
          signal: session.controller.signal,
          forbiddenSecrets: [token, gateway.instanceToken, privateHandle.grant],
          ...(guest ? { allowFilteredGraphs: true } : {}),
          ...(guest
              || (managerOrigin.startsWith('http://')
                && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|$)/u.test(managerOrigin))
            ? { allowOptionalPermissionKey: true }
            : {}),
        })
      }
      return privateHandle
    } catch {
      return 'owner-result-unknown'
    }
  })()
  session.rendererOpen = opening
  const result = await opening
  if (retryable && activeSession() && session.rendererOpen === opening) delete session.rendererOpen
  return result
}

/** Handle `/api/renderer/open` (including authenticated ShellProjection) and `/api/renderer/shell-cache`. */
export async function handleManagerWebRendererOpenHttp(params: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly pathname: string
  readonly input: Record<string, unknown>
  readonly owner: ManagerOwner
  readonly gateway: ManagerRendererGatewayProof | undefined
  readonly session: OpenSession
  readonly managerOrigin: string
  readonly token: string
  readonly activeSession: () => boolean
  readonly hostCode: ManagerHostCodeReader
  readonly homeDir: string | undefined
  readonly scopedReply: (value: unknown) => void
  readonly revoked: () => void
}): Promise<boolean> {
  const { request, response, pathname, input, owner, gateway, session, managerOrigin, token, activeSession } = params
  if (pathname === '/api/renderer/open') {
    const principal = session.principal ?? LOCAL_OWNER_PRINCIPAL
    const guest = isGuestPrincipal(principal)
    const projectionPromise = !guest && Object.keys(input).length === 0 && gateway !== undefined
      ? buildManagerShellProjection({
        homeDir: params.homeDir,
        profileId: owner.profileId,
        locale: resolveShellRequestLocale(request.headers['accept-language']),
      }).catch(() => undefined)
      : Promise.resolve(undefined)
    const handle = Object.keys(input).length !== 0
      ? 'invalid-open-request'
      : gateway === undefined
      ? 'gateway-unavailable'
      : await openManagerWebRenderer(
        owner,
        gateway,
        session,
        managerOrigin,
        token,
        activeSession,
        params.hostCode,
      )
    if (!activeSession()) {
      params.revoked()
      return true
    }
    if (typeof handle === 'string') {
      response.setHeader('x-cordisx-renderer-open-reason', handle)
      json(response, 503, { error: 'RENDERER_UNAVAILABLE' })
      return true
    }
    const shellProjection = await projectionPromise
    if (!activeSession()) {
      params.revoked()
      return true
    }
    json(response, 200, {
      status: 'ok',
      profileId: owner.profileId,
      channels: session.rendererChannels,
      principal: toSessionPrincipalV1(principal),
      // Public opaque identity is distinct from the private owner grant.
      ...(session.rendererCommands
        ? { commands: true, rendererId: handle.rendererId, generation: handle.ownerGeneration }
        : {}),
      ...(shellProjection === undefined ? {} : { shellProjection }),
    })
    return true
  }
  if (pathname === '/api/renderer/shell-cache') {
    if (isGuestPrincipal(session.principal ?? LOCAL_OWNER_PRINCIPAL)) {
      json(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    if (
      Object.keys(input).length !== 1 || !Array.isArray(input.updates)
      || Buffer.byteLength(JSON.stringify(input)) > 131_072
    ) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    const updated = params.homeDir === undefined
      ? false
      : await updateManagerShellProjectionCache({
        homeDir: params.homeDir,
        profileId: owner.profileId,
        updates: input.updates,
      }).catch(() => false)
    params.scopedReply({ status: 'ok', updated })
    return true
  }
  return false
}
