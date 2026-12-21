import type { IncomingMessage, ServerResponse } from 'node:http'
import { isGuestPrincipal, type ManagerPrincipal } from '../cli/manager-auth-principal.js'
import {
  MAX_WORKSPACE_GIT_META_PATHS,
  resolveWorkspaceGitMeta,
  type WorkspaceGitMeta,
} from '../launcher/workspace-git.js'
import { defaultOwnerPrincipal, resolvePeerTarget } from './http-routes-capabilities-helpers.js'
import {
  checkInboundEdgeControl,
  decodeDelegatedRouteQueryParam,
  extractMeshHeaderAssertion,
  maybeForwardDelegatedRequest,
  verifyTaskPrincipalAndDelegation,
  writeMeshJson as writeJson,
} from './http-routes-support.js'
import type { MeshNodeService, VerifiedInboundMeshRequest } from './node-service.js'
import { effectivePeerDescriptor } from './peer-registry.js'
import {
  canMeshEdgeControl,
  MESH_SCHEMA_VERSION,
  type MeshDelegatedRouteHop,
  type MeshPrincipalAssertion,
} from './protocol-v1.js'

const DEFAULT_PEER_WORKSPACE_GIT_META_TIMEOUT_MS = 4_000

export interface MeshPeerWorkspaceGitMetaQuery {
  readonly nodeId: string
  readonly paths: readonly string[]
  readonly principal?: ManagerPrincipal
  readonly timeoutMs?: number
}

export interface MeshWorkspaceGitMetaResponse {
  readonly schemaVersion: typeof MESH_SCHEMA_VERSION
  readonly ok: true
  readonly nodeId: string
  readonly items: readonly WorkspaceGitMeta[]
}

function isValidWorkspaceGitMetaItem(value: unknown): value is WorkspaceGitMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.cwd !== 'string' || typeof record.isGitRepo !== 'boolean' || typeof record.exists !== 'boolean') {
    return false
  }
  if (record.repoRoot !== undefined && typeof record.repoRoot !== 'string') return false
  if (record.originUrl !== undefined && typeof record.originUrl !== 'string') return false
  if (record.gitOriginKey !== undefined && typeof record.gitOriginKey !== 'string') return false
  if (record.branch !== undefined && typeof record.branch !== 'string') return false
  return true
}

function parseRequestedPaths(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') return undefined
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_WORKSPACE_GIT_META_PATHS) break
  }
  return out
}

/**
 * Handle Peer-to-Peer `POST /mesh/v1/workspaces/git-meta` requests (already verified by Mutual Ed25519
 * in `handleMeshPeerHttpRoutes`). Enforces inbound edge control (`inbound.observe`), principal
 * verification/delegation, guest denial, and `mesh.view` RBAC before resolving local Git metadata.
 */
export async function handleMeshWorkspacePeerRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly method: string
  readonly parsedBody: Record<string, unknown> | null
  readonly verified: VerifiedInboundMeshRequest
  readonly service: MeshNodeService
}): Promise<boolean> {
  const { request, response, url, method, parsedBody, verified, service } = input
  if (url.pathname !== '/mesh/v1/workspaces/git-meta') return false

  if (method !== 'POST') {
    writeJson(response, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
    return true
  }

  const edgeCheck = checkInboundEdgeControl(verified, false)
  if (!edgeCheck.ok) {
    writeJson(response, edgeCheck.status, { ok: false, error: edgeCheck.code, reason: edgeCheck.reason })
    return true
  }

  if (!parsedBody) {
    writeJson(response, 400, { ok: false, error: 'INVALID_JSON', message: 'Invalid JSON body' })
    return true
  }

  const headerAssertion = extractMeshHeaderAssertion(request)
  const targetNodeId = typeof parsedBody.targetNodeId === 'string'
    ? parsedBody.targetNodeId.trim() || undefined
    : url.searchParams.get('targetNodeId')?.trim() || undefined
  const delegatedRoute = Array.isArray(parsedBody.delegatedRoute)
    ? (parsedBody.delegatedRoute as readonly MeshDelegatedRouteHop[])
    : decodeDelegatedRouteQueryParam(url.searchParams.get('delegatedRoute'))
  const assertionInput = (parsedBody.assertion as MeshPrincipalAssertion | undefined) ?? headerAssertion

  if (targetNodeId && targetNodeId !== verified.auth.nodeId) {
    return await maybeForwardDelegatedRequest({
      service,
      verified,
      ...(edgeCheck.linkPolicy ? { senderLinkPolicy: edgeCheck.linkPolicy } : {}),
      method: 'POST',
      pathname: url.pathname,
      url,
      body: parsedBody,
      assertionInput,
      targetNodeId,
      incomingRoute: delegatedRoute,
      isWrite: false,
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
    writeJson(response, 403, { ok: false, error: 'FORBIDDEN', reason: 'guest-cannot-view-workspace-git-meta' })
    return true
  }
  const authz = verified.auth.authorizeAction(verifiedPrincipal.assertion, 'mesh.view')
  if (!authz.ok) {
    writeJson(response, authz.status, { ok: false, error: authz.code, reason: authz.reason })
    return true
  }

  const paths = parseRequestedPaths(parsedBody.paths)
  if (!paths) {
    writeJson(response, 400, {
      ok: false,
      error: 'INVALID_REQUEST',
      message: 'paths must be an array of strings',
    })
    return true
  }

  const items = await resolveWorkspaceGitMeta(paths)
  const payload: MeshWorkspaceGitMetaResponse = {
    schemaVersion: MESH_SCHEMA_VERSION,
    ok: true,
    nodeId: verified.auth.nodeId,
    items,
  }
  writeJson(response, 200, payload)
  return true
}

/**
 * Query a paired Mesh peer's `POST /mesh/v1/workspaces/git-meta` endpoint.
 * Gracefully degrades to `{ ok: true, items: [] }` on offline/unknown peers,
 * edge-policy denials, or older peers returning 404/501.
 */
export async function queryMeshPeerWorkspaceGitMeta(
  service: MeshNodeService,
  input: MeshPeerWorkspaceGitMetaQuery,
): Promise<{ readonly ok: true; readonly items: readonly WorkspaceGitMeta[] }> {
  const paths = parseRequestedPaths(input.paths)
  if (!paths || paths.length === 0) {
    return { ok: true, items: [] }
  }
  const principal = input.principal ?? defaultOwnerPrincipal()
  if (isGuestPrincipal(principal)) {
    return { ok: true, items: [] }
  }
  const nodeId = input.nodeId.trim()
  if (!nodeId) {
    return { ok: true, items: [] }
  }
  if (nodeId === service.getSelfNodeIdSync()) {
    const items = await resolveWorkspaceGitMeta(paths)
    return { ok: true, items }
  }

  const resolved = resolvePeerTarget(service, nodeId)
  if ('error' in resolved) {
    return { ok: true, items: [] }
  }
  if (resolved.transportPeer.descriptor.health === 'offline') {
    return { ok: true, items: [] }
  }
  if (
    resolved.transportPeer.linkPolicy
    && !canMeshEdgeControl(resolved.transportPeer.linkPolicy.controlDirection, 'outbound.observe')
  ) {
    return { ok: true, items: [] }
  }

  const effectiveZone = resolved.runtime.isLegacyDefault ? undefined : resolved.effectiveZoneId
  const assertion = resolved.runtime.auth.signPrincipalAssertion(
    principal,
    ...(effectiveZone ? [{ zoneId: effectiveZone }] : []),
  )
  const res = await service.httpClient.requestPeerJson<{ readonly ok?: unknown; readonly items?: unknown }>({
    peer: effectivePeerDescriptor(resolved.transportPeer),
    method: 'POST',
    pathAndQuery: '/mesh/v1/workspaces/git-meta',
    body: {
      schemaVersion: MESH_SCHEMA_VERSION,
      paths,
      assertion,
      ...(effectiveZone ? { zoneId: effectiveZone } : {}),
      ...(resolved.delegated ? { targetNodeId: nodeId } : {}),
    },
    principalAssertion: assertion,
    authOverride: resolved.runtime.auth,
    timeoutMs: input.timeoutMs ?? DEFAULT_PEER_WORKSPACE_GIT_META_TIMEOUT_MS,
  })

  if (!res.ok || !res.data || res.data.ok !== true || !Array.isArray(res.data.items)) {
    return { ok: true, items: [] }
  }
  const items = res.data.items.filter(isValidWorkspaceGitMetaItem)
  return { ok: true, items }
}
