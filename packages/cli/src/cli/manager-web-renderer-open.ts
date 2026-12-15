import type { IncomingMessage, ServerResponse } from 'node:http'
import { isManagerOwnerOpenFailure, type ManagerWebOpenFailure } from './manager-renderer-open-failure.js'
import type { ManagerHostCodeReader } from './manager-shared-renderer-code.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import type { ManagerRendererHandle } from './manager-renderer-sessions.js'
import { createManagerRendererGraphSession } from './manager-renderer-graph-session.js'
import { createManagerRendererBootstrap, type ManagerRendererBootstrapCache } from './manager-renderer-bootstrap.js'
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
import type { EvaluatedPermissionPolicy } from '../rbac-policy.js'
import { filterShellProjectionByPolicy, policyBootstrapFilterKey } from './manager-web-rbac-guard.js'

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
  rendererBundle?: Promise<Awaited<ReturnType<ReturnType<typeof createManagerRendererBootstrap>['prepare']>>>
  rendererPermissionKey?: string
}

export interface GraphBearerSession {
  readonly authGrantToken?: string
  readonly deadline: number
  readonly controller: AbortController
  readonly graphs?: ReturnType<typeof createManagerRendererGraphSession>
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
  bootstrapCache?: ManagerRendererBootstrapCache,
  policy?: EvaluatedPermissionPolicy,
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
      const rbacFilteredPlugins = !guest && policy !== undefined && !policy.isAdmin
        && !policy.isUnrestrictedPluginAccess()
      const filteredGraphs = guest || rbacFilteredPlugins
      session.rendererCommands = result.commands === true
      session.rendererChannels = guest
        ? ([...result.channels] as string[]).filter(channel =>
          channel === 'platform-tasks' || channel === 'plugin-management' || channel === 'certified-trust'
        )
        : policy && !policy.isAdmin
        ? ([...result.channels] as string[]).filter(channel => {
          if (channel === 'channel-credentials') return policy.can('host.channels.manage')
          if (channel === 'permission-policy' || channel === 'permission-once') {
            return policy.hasAnyPluginPermissionAccess()
          }
          return true
        })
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
          ...(rbacFilteredPlugins ? { isPluginAllowed: pluginId => policy.canAccessPlugin(pluginId) } : {}),
        })
        const filteredSetKey = policy
          ? policyBootstrapFilterKey(principal, policy)
          : (guest ? [...GUEST_ALLOWED_PLUGIN_IDS].sort().join(',') : '*')
        session.rendererBootstrap = createManagerRendererBootstrap({
          ...(hostCode ? { hostCode } : {}),
          ...(bootstrapCache ? { bootstrapCache } : {}),
          filteredSetKey,
          owner,
          invocation: { gateway, browserSessionId: session.id, handle: privateHandle },
          managerOrigin,
          projection: session.graphs,
          isCurrent: async () => activeSession() && await owner.isCurrent().catch(() => false) && activeSession(),
          signal: session.controller.signal,
          forbiddenSecrets: [token, gateway.instanceToken, privateHandle.grant],
          ...(filteredGraphs ? { allowFilteredGraphs: true } : {}),
          ...(guest || !session.rendererChannels.includes('permission-policy')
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

function buildBootstrapPayload(
  built: Awaited<ReturnType<ReturnType<typeof createManagerRendererBootstrap>['prepare']>>,
  principal: ManagerPrincipal,
  policy?: EvaluatedPermissionPolicy,
) {
  const immutableBundleUrl = built.shared?.staticBundle !== undefined && built.bootstrapConfig !== undefined
    ? `/api/renderer/bundle/${built.shared.staticBundle.digest}.js`
    : undefined
  return {
    status: 'ok',
    bundleUrl: '/api/renderer/bundle.js',
    ...(immutableBundleUrl === undefined ? {} : { immutableBundleUrl }),
    ...(immutableBundleUrl !== undefined && built.bootstrapConfig !== undefined
      ? { bootstrapConfig: built.bootstrapConfig }
      : {}),
    initialGraphs: built.initialGraphs,
    principal: toSessionPrincipalV1(principal, policy?.toSnapshot()),
  }
}

/** Handle `/api/renderer/open` (including optional combined bootstrap + ShellProjection) and `/api/renderer/shell-cache`. */
export async function handleManagerWebRendererOpenHttp(params: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly pathname: string
  readonly input: Record<string, unknown>
  readonly owner: ManagerOwner
  readonly gateway: ManagerRendererGatewayProof | undefined
  readonly session: OpenSession
  readonly managerOrigin: string
  readonly isPublicListener?: boolean
  readonly token: string
  readonly activeSession: () => boolean
  readonly retireSession?: (preserveResume?: boolean) => Promise<boolean>
  readonly hostCode: ManagerHostCodeReader
  readonly bootstrapCache?: ManagerRendererBootstrapCache
  readonly homeDir: string | undefined
  readonly policy?: EvaluatedPermissionPolicy
  readonly scopedReply: (value: unknown) => void
  readonly revoked: () => void
}): Promise<boolean> {
  const { request, response, pathname, input, owner, gateway, session, managerOrigin, token, activeSession } = params
  if (pathname === '/api/renderer/open') {
    const inputKeys = Object.keys(input)
    const wantsBootstrap = input.bootstrap === true
    const hasPermissionKey = Object.hasOwn(input, 'permissionPublicKey')
    const validOpenInput = inputKeys.length === 0
      || (wantsBootstrap
        && inputKeys.every(key => key === 'bootstrap' || key === 'permissionPublicKey')
        && (!hasPermissionKey || Boolean(object(input.permissionPublicKey))))
    const principal = session.principal ?? LOCAL_OWNER_PRINCIPAL
    const guest = isGuestPrincipal(principal)
    const projectionPromise = !guest && validOpenInput && gateway !== undefined
      ? buildManagerShellProjection({
        homeDir: params.homeDir,
        profileId: owner.profileId,
        locale: resolveShellRequestLocale(request.headers['accept-language']),
      }).catch(() => undefined)
      : Promise.resolve(undefined)
    const handle = !validOpenInput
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
        params.bootstrapCache,
        params.policy,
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
    let combinedBootstrap: ReturnType<typeof buildBootstrapPayload> | undefined
    if (wantsBootstrap && session.rendererCommands && session.rendererBootstrap) {
      const isPlainHttpNonLoopback = managerOrigin.startsWith('http://')
        && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|$)/u.test(managerOrigin)
      const supportsPermissionPolicy = session.rendererChannels.includes('permission-policy')
      const needsPermissionKey = supportsPermissionPolicy && !params.isPublicListener && !isPlainHttpNonLoopback
      const effectivePermissionPublicKey = supportsPermissionPolicy && hasPermissionKey
        ? input.permissionPublicKey
        : undefined
      if (!needsPermissionKey || effectivePermissionPublicKey !== undefined) {
        const permissionKey = effectivePermissionPublicKey === undefined
          ? undefined
          : JSON.stringify(effectivePermissionPublicKey)
        if (!session.rendererBundle || session.rendererPermissionKey === permissionKey) {
          if (!session.rendererBundle) {
            if (permissionKey !== undefined) session.rendererPermissionKey = permissionKey
            session.rendererBundle = session.rendererBootstrap.prepare(effectivePermissionPublicKey)
          }
          try {
            const built = await session.rendererBundle
            if (!activeSession() || !await session.rendererBootstrap.isSessionCurrent() || !activeSession()) {
              throw new Error('renderer-session-unavailable')
            }
            combinedBootstrap = buildBootstrapPayload(built, principal, params.policy)
          } catch {
            await params.retireSession?.()
            json(response, 503, { error: 'RENDERER_UNAVAILABLE' })
            return true
          }
        }
      }
    }
    const rawShellProjection = await projectionPromise
    const shellProjection = params.policy
      ? filterShellProjectionByPolicy(rawShellProjection, params.policy)
      : rawShellProjection
    if (!activeSession()) {
      params.revoked()
      return true
    }
    json(response, 200, {
      status: 'ok',
      profileId: owner.profileId,
      channels: session.rendererChannels,
      principal: toSessionPrincipalV1(principal, params.policy?.toSnapshot()),
      // Public opaque identity is distinct from the private owner grant.
      ...(session.rendererCommands
        ? { commands: true, rendererId: handle.rendererId, generation: handle.ownerGeneration }
        : {}),
      ...(shellProjection === undefined ? {} : { shellProjection }),
      ...(combinedBootstrap === undefined ? {} : { bootstrap: combinedBootstrap }),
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

/** Serve `GET/HEAD /api/renderer/graphs/*` with sibling-tab cookie fallback on plain-HTTP LAN. */
export async function handleManagerRendererGraphsHttp(params: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly pathname: string
  readonly target: string
  readonly owner: ManagerOwner
  readonly session: GraphBearerSession
  readonly allSessions: Iterable<GraphBearerSession>
  readonly activeSession: () => boolean
  readonly retireSession: () => Promise<boolean>
}): Promise<boolean> {
  const { request, response, pathname, target, owner, session, allSessions, activeSession, retireSession } = params
  if ((request.method !== 'GET' && request.method !== 'HEAD') || !pathname.startsWith('/api/renderer/graphs/')) {
    return false
  }
  const graphSessions = [
    ...(session.graphs ? [session] : []),
    ...(!request.headers.authorization && session.authGrantToken
      ? [...allSessions].filter(s =>
        s !== session && s.authGrantToken === session.authGrantToken && s.graphs !== undefined
        && s.deadline > Date.now() && !s.controller.signal.aborted
      )
      : []),
  ]
  if (graphSessions.length === 0) {
    json(response, 404, { error: 'NOT_FOUND' })
    return true
  }
  if (!activeSession() || !await owner.isCurrent().catch(() => false)) {
    await retireSession()
    json(response, 401, { error: 'UNAUTHORIZED' })
    return true
  }
  const transfer = new AbortController()
  const abortOnClose = () => {
    if (!response.writableEnded) transfer.abort()
  }
  response.once('close', abortOnClose)
  const timer = setTimeout(() => transfer.abort(), 20_000)
  timer.unref()
  let result: Awaited<ReturnType<NonNullable<GraphBearerSession['graphs']>['resolve']>> | undefined
  try {
    const ifNoneMatch = request.headers['if-none-match']
    for (const candidate of graphSessions) {
      result = await candidate.graphs!.resolve({
        method: request.method,
        target,
        ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
        signal: AbortSignal.any([candidate.controller.signal, transfer.signal]),
      })
      if (result.status !== 404) break
    }
  } finally {
    clearTimeout(timer)
    response.off('close', abortOnClose)
  }
  if (!result) {
    json(response, 404, { error: 'NOT_FOUND' })
    return true
  }
  if (transfer.signal.aborted) {
    response.destroy()
    return true
  }
  if (!activeSession() || !await owner.isCurrent().catch(() => false)) {
    await retireSession()
    json(response, 401, { error: 'UNAUTHORIZED' })
    return true
  }
  if (result.status === 403) {
    json(response, 403, { error: 'FORBIDDEN' })
    return true
  }
  if (result.status === 304) {
    response.writeHead(304, result.headers)
    response.end()
    return true
  }
  response.writeHead(result.status, result.headers)
  response.end(request.method === 'HEAD' ? undefined : result.body)
  return true
}

/** Handle `/api/renderer/session`, `/api/renderer/bootstrap`, and `/api/renderer/close`. */
export async function handleManagerWebRendererBootstrapHttp(params: {
  readonly response: ServerResponse
  readonly pathname: string
  readonly input: Record<string, unknown>
  readonly session: OpenSession
  readonly effectiveOrigin: string
  readonly isPublicListener: boolean
  readonly policy?: EvaluatedPermissionPolicy
  readonly activeSession: () => boolean
  readonly retireSession: (preserveResume?: boolean) => Promise<boolean>
  readonly revoked: () => void
}): Promise<boolean> {
  const { response, pathname, input, session, effectiveOrigin, isPublicListener, activeSession, retireSession } = params
  if (!['/api/renderer/session', '/api/renderer/bootstrap', '/api/renderer/close'].includes(pathname)) {
    return false
  }
  if (pathname === '/api/renderer/close') {
    if (Object.keys(input).length !== 0 && !(Object.keys(input).length === 1 && input.preserveResume === true)) {
      json(response, 400, { error: 'INVALID_REQUEST' })
      return true
    }
    if (await retireSession(input.preserveResume === true)) {
      json(response, 200, { closed: true })
    } else {
      json(response, 503, { error: 'RENDERER_CLOSE_UNAVAILABLE' })
    }
    return true
  }
  const isPlainHttpNonLoopback = effectiveOrigin.startsWith('http://')
    && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|$)/u.test(effectiveOrigin)
  const needsPermissionKey = pathname === '/api/renderer/bootstrap'
    && session.rendererChannels.includes('permission-policy') && !isPublicListener && !isPlainHttpNonLoopback
  const hasPermissionKey = Object.hasOwn(input, 'permissionPublicKey')
  if (
    needsPermissionKey || hasPermissionKey
      ? Object.keys(input).length !== 1 || !object(input.permissionPublicKey)
      : Object.keys(input).length !== 0
  ) {
    json(response, 400, { error: 'INVALID_REQUEST' })
    return true
  }
  if (!session.rendererBootstrap || !session.rendererOpen) {
    json(response, 503, { error: 'RENDERER_UNAVAILABLE' })
    return true
  }
  const handle = await session.rendererOpen
  if (typeof handle === 'string' || !activeSession()) {
    params.revoked()
    return true
  }
  if (pathname === '/api/renderer/session') {
    if (!await session.rendererBootstrap.isSessionCurrent() || !activeSession()) {
      await retireSession()
      json(response, 401, { error: 'UNAUTHORIZED' })
      return true
    }
    json(response, 200, {
      current: true,
      rendererId: handle.rendererId,
      generation: handle.ownerGeneration,
    })
    return true
  }
  const permissionKey = hasPermissionKey ? JSON.stringify(input.permissionPublicKey) : undefined
  if (session.rendererBundle && session.rendererPermissionKey !== permissionKey) {
    json(response, 400, { error: 'INVALID_REQUEST' })
    return true
  }
  if (!session.rendererBundle) {
    if (permissionKey !== undefined) session.rendererPermissionKey = permissionKey
    session.rendererBundle = session.rendererBootstrap.prepare(input.permissionPublicKey)
  }
  try {
    const built = await session.rendererBundle
    if (!activeSession() || !await session.rendererBootstrap.isSessionCurrent() || !activeSession()) {
      throw new Error('renderer-session-unavailable')
    }
    json(response, 200, buildBootstrapPayload(built, session.principal ?? LOCAL_OWNER_PRINCIPAL, params.policy))
    return true
  } catch {
    await retireSession()
    json(response, 503, { error: 'RENDERER_UNAVAILABLE' })
    return true
  }
}
