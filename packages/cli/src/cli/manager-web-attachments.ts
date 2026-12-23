import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { resolveHomeConfigPath } from '../config/home-config.js'
import { CONVERSATIONS_UI_CONFIG_NAMESPACE, type LayeredConfigEngine } from '../config/layered-config.js'
import {
  isValidRolloutImageRef,
  isValidStagedAttachmentPreviewId,
  isValidStagedProfileId,
  readCodexRolloutInputImage,
  readStagedImageAttachment,
} from '../launcher/attachment-preview.js'
import {
  AttachmentStagingError,
  parseMultipartSingleFile,
  removeStagedAttachment,
  stageAttachmentBuffer,
  stageAttachmentStream,
} from '../launcher/attachment-staging.js'
import { searchWorkspaceEntries } from '../launcher/workspace-entries.js'
import { cloneWorkspaceRepo, DEFAULT_WORKSPACE_CLONE_DIR, resolveWorkspaceGitMeta } from '../launcher/workspace-git.js'
import type { MeshNodeService } from '../mesh/node-service.js'
import type { ManagerPrincipal } from './manager-auth-principal.js'
import { discoverWorkspaceSkills } from './workspace-skills.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerWebOpenResult } from './manager-web-renderer-open.js'
import { managerWebBody as body, managerWebJson as json, managerWebObject as object } from './manager-web-http.js'

export const ATTACHMENT_PREVIEW_ENDPOINT = '/api/renderer/attachments/preview'
export const WORKSPACE_SKILLS_ENDPOINT = '/api/renderer/workspace/skills'
export const WORKSPACE_GIT_META_ENDPOINT = '/api/renderer/workspace/git-meta'
export const WORKSPACE_GIT_CLONE_ENDPOINT = '/api/renderer/workspace/git-clone'

interface AttachmentHttpSession {
  readonly controller: AbortController
  readonly rendererOpen?: Promise<ManagerWebOpenResult>
  readonly principal?: ManagerPrincipal
}

function decodeHeaderFilename(rawHeader: string | string[] | undefined, queryName: string | null): string {
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  const candidate = headerValue?.trim() || queryName?.trim() || ''
  if (!candidate) return 'attachment'
  try {
    return decodeURIComponent(candidate)
  } catch {
    return candidate
  }
}

function resolveAttachmentHomeDir(owner: ManagerOwner, configuredHomeDir?: string): string {
  if (configuredHomeDir) return configuredHomeDir
  if (owner.homeDir) return owner.homeDir
  return path.dirname(resolveHomeConfigPath())
}

/**
 * Authenticated local HTTP routes for binary attachment staging and fast workspace file/folder search.
 * Called inside `startManagerWeb` AFTER Host, Origin, Bearer token, and active session verification.
 */
export async function handleManagerWebAttachmentHttp(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly owner: ManagerOwner
  readonly homeDir?: string
  readonly userHomeDir?: string
  readonly session: AttachmentHttpSession
  readonly principal?: ManagerPrincipal
  readonly meshService?: MeshNodeService | undefined
  readonly layeredConfigEngine?: LayeredConfigEngine | undefined
  readonly activeSession: () => boolean
  readonly revoked: () => void
}): Promise<boolean> {
  const { request, response, url, owner, session, activeSession, revoked } = input
  const principal = input.principal ?? session.principal
  const pathname = url.pathname
  if (
    pathname !== '/api/renderer/attachments/upload'
    && pathname !== '/api/renderer/attachments/remove'
    && pathname !== ATTACHMENT_PREVIEW_ENDPOINT
    && pathname !== '/api/renderer/workspace/entries'
    && pathname !== WORKSPACE_SKILLS_ENDPOINT
    && pathname !== WORKSPACE_GIT_META_ENDPOINT
    && pathname !== WORKSPACE_GIT_CLONE_ENDPOINT
  ) {
    return false
  }
  if (request.method !== 'POST') {
    json(response, 405, { ok: false, error: 'Method not allowed', code: 'method-not-allowed' })
    return true
  }
  if (session.rendererOpen === undefined) {
    json(response, 503, { ok: false, error: 'Renderer session is not open', code: 'renderer-unavailable' })
    return true
  }
  const handle = await session.rendererOpen
  if (!activeSession()) {
    revoked()
    return true
  }
  if (typeof handle === 'string') {
    json(response, 503, { ok: false, error: 'Renderer session is unavailable', code: 'renderer-unavailable' })
    return true
  }
  if (!await owner.isCurrent().catch(() => false) || !activeSession()) {
    revoked()
    return true
  }

  const homeDir = resolveAttachmentHomeDir(owner, input.homeDir)

  if (pathname === '/api/renderer/attachments/upload') {
    const contentType = String(request.headers['content-type'] ?? 'application/octet-stream')
    try {
      let attachment
      if (contentType.toLowerCase().startsWith('multipart/form-data')) {
        const parsed = await parseMultipartSingleFile(request, contentType)
        if (!activeSession()) {
          revoked()
          return true
        }
        attachment = await stageAttachmentBuffer({
          homeDir,
          profileId: owner.profileId,
          name: parsed.name,
          ...(parsed.mediaType === undefined ? {} : { mediaType: parsed.mediaType }),
          bytes: parsed.bytes,
        })
      } else {
        const name = decodeHeaderFilename(request.headers['x-cordisx-attachment-name'], url.searchParams.get('name'))
        const declaredMediaType = typeof request.headers['x-cordisx-attachment-media-type'] === 'string'
          ? request.headers['x-cordisx-attachment-media-type']
          : contentType
        attachment = await stageAttachmentStream({
          homeDir,
          profileId: owner.profileId,
          name,
          mediaType: declaredMediaType,
          stream: request as AsyncIterable<Buffer>,
        })
      }
      if (!activeSession()) {
        revoked()
        return true
      }
      json(response, 200, { ok: true, attachment })
      return true
    } catch (error) {
      if (error instanceof AttachmentStagingError) {
        const status = error.code === 'file-too-large' ? 413 : error.code === 'staging-failed' ? 500 : 400
        json(response, status, { ok: false, error: error.message, code: error.code })
        return true
      }
      json(response, 500, { ok: false, error: 'Failed to stage attachment', code: 'staging-failed' })
      return true
    }
  }

  if (!request.headers['content-type']?.startsWith('application/json')) {
    json(response, 405, { ok: false, error: 'Expected application/json', code: 'method-not-allowed' })
    return true
  }
  let payload: Record<string, unknown> | undefined
  try {
    payload = object(await body(request))
  } catch {
    json(response, 400, { ok: false, error: 'Invalid JSON request body', code: 'invalid-request' })
    return true
  }
  if (!activeSession()) {
    revoked()
    return true
  }
  if (!payload) {
    json(response, 400, { ok: false, error: 'Invalid request payload', code: 'invalid-request' })
    return true
  }

  if (pathname === '/api/renderer/attachments/remove') {
    if (Object.keys(payload).some(key => key !== 'id') || typeof payload.id !== 'string') {
      json(response, 400, { ok: false, error: 'Invalid attachment remove request', code: 'invalid-request' })
      return true
    }
    try {
      const removed = await removeStagedAttachment({
        homeDir,
        profileId: owner.profileId,
        id: payload.id,
      })
      if (!activeSession()) {
        revoked()
        return true
      }
      json(response, 200, { ok: true, removed })
      return true
    } catch (error) {
      const message = error instanceof AttachmentStagingError ? error.message : 'Invalid attachment id'
      const code = error instanceof AttachmentStagingError ? error.code : 'invalid-request'
      json(response, 400, { ok: false, error: message, code })
      return true
    }
  }

  if (pathname === ATTACHMENT_PREVIEW_ENDPOINT) {
    const allowedPreviewKeys = new Set(['stagedId', 'stagedProfileId', 'rolloutImage'])
    if (Object.keys(payload).some(key => !allowedPreviewKeys.has(key))) {
      json(response, 400, { ok: false, error: 'Invalid attachment preview request', code: 'invalid-request' })
      return true
    }
    const stagedId = payload.stagedId
    const stagedProfileId = payload.stagedProfileId === undefined ? owner.profileId : payload.stagedProfileId
    const rolloutImage = payload.rolloutImage
    const hasStaged = stagedId !== undefined
    const hasRollout = rolloutImage !== undefined
    if (!hasStaged && !hasRollout) {
      json(response, 400, { ok: false, error: 'Missing image preview reference', code: 'invalid-request' })
      return true
    }
    if (hasStaged && (!isValidStagedAttachmentPreviewId(stagedId) || !isValidStagedProfileId(stagedProfileId))) {
      json(response, 400, { ok: false, error: 'Invalid staged attachment reference', code: 'invalid-request' })
      return true
    }
    if (hasRollout && !isValidRolloutImageRef(rolloutImage)) {
      json(response, 400, { ok: false, error: 'Invalid rollout image reference', code: 'invalid-request' })
      return true
    }
    const userHome = input.userHomeDir && path.isAbsolute(input.userHomeDir) ? input.userHomeDir : os.homedir()
    let resolved
    if (hasStaged) {
      resolved = await readStagedImageAttachment({
        homeDirs: [homeDir, path.join(userHome, '.cordisx')],
        profileId: stagedProfileId as string,
        id: stagedId as string,
      })
    }
    if (!resolved && hasRollout) {
      resolved = await readCodexRolloutInputImage({
        ref: rolloutImage as Parameters<typeof readCodexRolloutInputImage>[0]['ref'],
        userHomeDir: userHome,
      })
    }
    if (!activeSession()) {
      revoked()
      return true
    }
    if (!resolved) {
      json(response, 404, { ok: false, error: 'Image preview not found', code: 'not-found' })
      return true
    }
    response.writeHead(200, {
      'content-type': resolved.mediaType,
      'content-length': String(resolved.bytes.byteLength),
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      'content-disposition': 'inline',
    })
    response.end(resolved.bytes)
    return true
  }

  if (pathname === WORKSPACE_SKILLS_ENDPOINT) {
    if (
      Object.keys(payload).some(key => !['workspacePath', 'runtimeId', 'query', 'limit'].includes(key))
      || (payload.workspacePath !== undefined && typeof payload.workspacePath !== 'string')
      || (payload.runtimeId !== undefined && typeof payload.runtimeId !== 'string')
      || (payload.query !== undefined && typeof payload.query !== 'string')
      || (payload.limit !== undefined && typeof payload.limit !== 'number')
    ) {
      json(response, 400, { ok: false, error: 'Invalid workspace skills request', code: 'invalid-request' })
      return true
    }
    const result = await discoverWorkspaceSkills(
      {
        ...(payload.workspacePath === undefined ? {} : { workspacePath: payload.workspacePath }),
        ...(payload.runtimeId === undefined ? {} : { runtimeId: payload.runtimeId }),
        ...(payload.query === undefined ? {} : { query: payload.query }),
        ...(payload.limit === undefined ? {} : { limit: payload.limit }),
      },
      {
        signal: session.controller.signal,
        ...(input.userHomeDir === undefined ? {} : { userHomeDir: input.userHomeDir }),
      },
    )
    if (!activeSession()) {
      revoked()
      return true
    }
    json(response, result.ok ? 200 : 400, result)
    return true
  }

  if (pathname === WORKSPACE_GIT_META_ENDPOINT) {
    if (principal?.kind === 'guest') {
      json(response, 403, {
        ok: false,
        code: 'forbidden',
        error: 'Guest sessions cannot inspect workspace git metadata',
        items: [],
      })
      return true
    }
    if (
      Object.keys(payload).some(key => key !== 'paths' && key !== 'nodeId')
      || !Array.isArray(payload.paths)
      || !payload.paths.every(entry => typeof entry === 'string')
      || (payload.nodeId !== undefined && typeof payload.nodeId !== 'string')
    ) {
      json(response, 400, {
        ok: false,
        error: 'Invalid workspace git-meta request',
        code: 'invalid-request',
        items: [],
      })
      return true
    }
    const paths = payload.paths as readonly string[]
    const requestedNodeId = typeof payload.nodeId === 'string' ? payload.nodeId.trim() : ''
    let items
    if (requestedNodeId && requestedNodeId !== input.meshService?.getSelfNodeIdSync()) {
      if (!input.meshService) {
        items = [] as const
      } else {
        const peerResult = await input.meshService.queryPeerWorkspaceGitMeta({
          nodeId: requestedNodeId,
          paths,
          ...(principal ? { principal } : {}),
        })
        items = peerResult.items
      }
    } else {
      items = await resolveWorkspaceGitMeta(paths, { signal: session.controller.signal })
    }
    if (!activeSession()) {
      revoked()
      return true
    }
    json(response, 200, { ok: true, items })
    return true
  }

  if (pathname === WORKSPACE_GIT_CLONE_ENDPOINT) {
    if (principal?.kind !== 'owner') {
      json(response, 403, {
        ok: false,
        code: 'forbidden',
        error: 'Only the workspace owner can clone repositories',
      })
      return true
    }
    if (
      Object.keys(payload).some(key => key !== 'originUrl' && key !== 'targetDir' && key !== 'repoName')
      || typeof payload.originUrl !== 'string'
      || payload.originUrl.trim().length === 0
      || (payload.targetDir !== undefined && typeof payload.targetDir !== 'string')
      || (payload.repoName !== undefined && typeof payload.repoName !== 'string')
    ) {
      json(response, 400, {
        ok: false,
        code: 'invalid-origin',
        error: 'Invalid workspace git-clone request',
      })
      return true
    }
    let effectiveTargetDir = typeof payload.targetDir === 'string' && payload.targetDir.trim().length > 0
      ? payload.targetDir.trim()
      : ''
    if (!effectiveTargetDir && input.layeredConfigEngine) {
      try {
        const resolved = await input.layeredConfigEngine.resolve({
          namespace: CONVERSATIONS_UI_CONFIG_NAMESPACE.namespace,
          accountId: principal.accountId,
        })
        const configured = resolved?.effective.defaultCloneDir
        if (typeof configured === 'string' && configured.trim().length > 0) {
          effectiveTargetDir = configured.trim()
        }
      } catch {
        // Fallback to default clone dir when layered config cannot be read.
      }
    }
    if (!effectiveTargetDir) {
      effectiveTargetDir = DEFAULT_WORKSPACE_CLONE_DIR
    }
    const result = await cloneWorkspaceRepo({
      originUrl: payload.originUrl,
      targetDir: effectiveTargetDir,
      ...(typeof payload.repoName === 'string' && payload.repoName.trim().length > 0
        ? { repoName: payload.repoName }
        : {}),
      ...(input.userHomeDir === undefined ? {} : { userHomeDir: input.userHomeDir }),
      signal: session.controller.signal,
    })
    if (!activeSession()) {
      revoked()
      return true
    }
    const status = result.ok
      ? 200
      : result.code === 'target-exists'
      ? 409
      : result.code === 'forbidden'
      ? 403
      : result.code === 'clone-failed'
      ? 500
      : 400
    json(response, status, result)
    return true
  }

  // POST /api/renderer/workspace/entries
  if (
    Object.keys(payload).some(key => !['cwd', 'query', 'limit'].includes(key))
    || typeof payload.cwd !== 'string'
    || (payload.query !== undefined && typeof payload.query !== 'string')
    || (payload.limit !== undefined && typeof payload.limit !== 'number')
  ) {
    json(response, 400, { ok: false, error: 'Invalid workspace search request', code: 'invalid-request' })
    return true
  }
  const result = await searchWorkspaceEntries(
    {
      cwd: payload.cwd,
      ...(payload.query === undefined ? {} : { query: payload.query }),
      ...(payload.limit === undefined ? {} : { limit: payload.limit }),
    },
    { signal: session.controller.signal },
  )
  if (!activeSession()) {
    revoked()
    return true
  }
  json(response, result.ok ? 200 : 400, result)
  return true
}
