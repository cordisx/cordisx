import type { WorkspaceGitMeta } from '../launcher/workspace-git.js'
import {
  ATTACHMENT_MAX_FILE_BYTES,
  type CordisXAttachmentRemoveResult,
  type CordisXAttachmentUploadInput,
  type CordisXAttachmentUploadResult,
  type CordisXWorkspaceSearchEntriesInput,
  type CordisXWorkspaceSearchEntriesResult,
} from '../platform-attachments.js'
import { classifyHttpDisconnect, readHttpErrorCode, type TerminalDisconnectReason } from './reconnect-classifier.js'

const UPLOAD_BINDING = '__cordisxPlatformAttachmentUploadV1'
const REMOVE_BINDING = '__cordisxPlatformAttachmentRemoveV1'
const ATTACHMENT_PREVIEW_BINDING = '__cordisxPlatformAttachmentPreviewV1'
const WORKSPACE_SEARCH_BINDING = '__cordisxPlatformWorkspaceSearchV1'
const WORKSPACE_SKILLS_BINDING = '__cordisxPlatformWorkspaceSkillsV1'
const WORKSPACE_GIT_META_BINDING = '__cordisxPlatformWorkspaceGitMetaV1'
const WORKSPACE_GIT_CLONE_BINDING = '__cordisxPlatformWorkspaceGitCloneV1'
const CHANNEL_SENDER_AVATAR_BINDING = '__cordisxPlatformChannelSenderAvatarV1'
const SAFE_CHANNEL_AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/u
const SAFE_PREVIEW_IMAGE_MIME_RE = /^image\/(?:png|jpeg|webp|gif)\b/iu
const MAX_PREVIEW_BLOBS = 64

export interface CordisXWorkspaceSkillEntry {
  readonly name: string
  readonly description?: string
  readonly scope: 'workspace' | 'user'
  readonly sourceDir:
    | '.agents'
    | '.codex'
    | '.claude'
    | '.claude-code'
    | '.gemini/antigravity'
    | '.gemini/config'
    | '.agent'
    | '.aiden'
    | '.dsh'
    | string
  readonly relativePath: string
}

export interface CordisXWorkspaceSkillsRequest {
  readonly workspacePath?: string
  readonly runtimeId?: string
  readonly query?: string
  readonly limit?: number
}

export type CordisXWorkspaceSkillsResult =
  | { readonly ok: true; readonly skills: readonly CordisXWorkspaceSkillEntry[] }
  | { readonly ok: false; readonly error: string; readonly code: string }

export interface CordisXAttachmentPreviewRequest {
  readonly stagedId?: string
  readonly stagedProfileId?: string
  readonly rolloutImage?: {
    readonly sessionId: string
    readonly lineOffset: number
    readonly imageIndex: number
  }
}

export type CordisXAttachmentPreviewResult =
  | { readonly ok: true; readonly objectUrl: string; readonly mediaType: string }
  | { readonly ok: false; readonly code: string }

export interface CordisXChannelSenderAvatarRequest {
  readonly adapterId: string
  readonly userId: string
  readonly accountId?: string
  readonly tenantId?: string
}

export type CordisXChannelSenderAvatarResult =
  | { readonly ok: true; readonly dataUrl: string | null }
  | { readonly ok: false; readonly code: string }

export interface CordisXWorkspaceGitMetaRequest {
  readonly paths: readonly string[]
  readonly nodeId?: string
}

export interface CordisXWorkspaceGitMetaResult {
  readonly ok: boolean
  readonly items: readonly WorkspaceGitMeta[]
  readonly error?: string
}

export interface CordisXWorkspaceGitCloneRequest {
  readonly originUrl: string
  readonly targetDir?: string
  readonly repoName?: string
}

export interface CordisXWorkspaceGitCloneResult {
  readonly ok: boolean
  readonly path?: string
  readonly alreadyExisted?: boolean
  readonly code?: string
  readonly error?: string
}

type BindingWindow = Window & Record<string, unknown>

function toUploadBody(
  file: Blob | Uint8Array | ArrayBuffer,
): { readonly body: Blob | Uint8Array; readonly size: number } {
  if (typeof Blob !== 'undefined' && file instanceof Blob) {
    return { body: file, size: file.size }
  }
  if (file instanceof Uint8Array) {
    return { body: file, size: file.byteLength }
  }
  if (file instanceof ArrayBuffer) {
    const view = new Uint8Array(file)
    return { body: view, size: view.byteLength }
  }
  throw new Error('invalid-attachment-body')
}

/**
 * Install Host-private binary attachment staging and workspace search bindings on `window`.
 * Keeps the Manager session bearer token strictly inside Host closures while avoiding Base64 JSON RPC.
 */
export function installIndependentAttachmentBindings(input: {
  readonly window: Window
  readonly sessionToken: string
  readonly rendererAdmission?: Promise<boolean>
  readonly isClosed: () => boolean
  readonly onUnauthorized: () => void
  readonly onTerminalDisconnect?: (reason: TerminalDisconnectReason) => void
}): (() => void) & { rebindSession(nextToken: string): void } {
  const host = input.window as BindingWindow
  const active = new Set<AbortController>()
  let currentSessionToken = input.sessionToken

  const withRequest = async <T>(
    timeoutMs: number,
    unavailable: T,
    run: (signal: AbortSignal) => Promise<Response>,
    parse: (response: Response) => Promise<T>,
  ): Promise<T> => {
    if (input.isClosed()) return unavailable
    if (input.rendererAdmission !== undefined) {
      const admitted = await input.rendererAdmission.catch(() => false)
      if (!admitted || input.isClosed()) return unavailable
    }
    const controller = new AbortController()
    active.add(controller)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await run(controller.signal)
      if ((response.status === 401 || response.status === 410 || response.status === 403) && !input.isClosed()) {
        const errorCode = await readHttpErrorCode(response)
        const classified = classifyHttpDisconnect(response.status, errorCode)
        if (classified.kind === 'terminal') {
          if (input.onTerminalDisconnect) input.onTerminalDisconnect(classified.reason)
          else input.onUnauthorized()
          return unavailable
        }
        if (response.status === 401) {
          input.onUnauthorized()
          return unavailable
        }
      }
      return await parse(response)
    } catch {
      return unavailable
    } finally {
      clearTimeout(timer)
      active.delete(controller)
    }
  }

  const upload = async (request: CordisXAttachmentUploadInput): Promise<CordisXAttachmentUploadResult> => {
    const unavailable: CordisXAttachmentUploadResult = {
      ok: false,
      error: 'Attachment upload is unavailable',
      code: 'unavailable',
    }
    if (!request || typeof request.name !== 'string' || !request.name.trim()) {
      return { ok: false, error: 'Attachment filename is required', code: 'invalid-request' }
    }
    let payload: { readonly body: Blob | Uint8Array; readonly size: number }
    try {
      payload = toUploadBody(request.file)
    } catch {
      return { ok: false, error: 'Attachment file data is invalid', code: 'invalid-request' }
    }
    if (payload.size > ATTACHMENT_MAX_FILE_BYTES) {
      return { ok: false, error: 'Attachment exceeds the 25 MiB per-file limit', code: 'file-too-large' }
    }
    return await withRequest(
      60_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/attachments/upload', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/octet-stream',
            'x-cordisx-attachment-name': encodeURIComponent(request.name),
            ...(request.mediaType ? { 'x-cordisx-attachment-media-type': request.mediaType } : {}),
          },
          body: payload.body as BodyInit,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXAttachmentUploadResult | undefined
        if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
        return unavailable
      },
    )
  }

  const remove = async (request: { readonly id: string }): Promise<CordisXAttachmentRemoveResult> => {
    const unavailable: CordisXAttachmentRemoveResult = {
      ok: false,
      error: 'Attachment removal is unavailable',
      code: 'unavailable',
    }
    if (!request || typeof request.id !== 'string' || !request.id) {
      return { ok: false, error: 'Attachment id is required', code: 'invalid-request' }
    }
    return await withRequest(
      10_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/attachments/remove', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ id: request.id }),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXAttachmentRemoveResult | undefined
        if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
        return unavailable
      },
    )
  }

  const searchEntries = async (
    request: CordisXWorkspaceSearchEntriesInput,
  ): Promise<CordisXWorkspaceSearchEntriesResult> => {
    const unavailable: CordisXWorkspaceSearchEntriesResult = {
      ok: false,
      error: 'Workspace search is unavailable',
      code: 'unavailable',
    }
    if (!request || typeof request.cwd !== 'string' || !request.cwd.trim()) {
      return { ok: false, error: 'Workspace cwd is required', code: 'invalid-cwd' }
    }
    return await withRequest(
      10_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/workspace/entries', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            cwd: request.cwd,
            ...(request.query === undefined ? {} : { query: request.query }),
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          }),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXWorkspaceSearchEntriesResult | undefined
        if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed
        return unavailable
      },
    )
  }

  const resolveChannelSenderAvatar = async (
    request: CordisXChannelSenderAvatarRequest,
  ): Promise<CordisXChannelSenderAvatarResult> => {
    const unavailable: CordisXChannelSenderAvatarResult = { ok: false, code: 'unavailable' }
    if (
      !request || typeof request.adapterId !== 'string' || !request.adapterId.trim()
      || typeof request.userId !== 'string' || !request.userId.trim()
    ) {
      return { ok: false, code: 'invalid-request' }
    }
    return await withRequest(
      10_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/channel/sender-avatar', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            adapterId: request.adapterId.trim(),
            userId: request.userId.trim(),
            ...(typeof request.accountId === 'string' && request.accountId.trim()
              ? { accountId: request.accountId.trim() }
              : {}),
            ...(typeof request.tenantId === 'string' && request.tenantId.trim()
              ? { tenantId: request.tenantId.trim() }
              : {}),
          }),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as { ok?: unknown; dataUrl?: unknown } | undefined
        if (!parsed || parsed.ok !== true) return unavailable
        const dataUrl = typeof parsed.dataUrl === 'string' && SAFE_CHANNEL_AVATAR_DATA_URL_RE.test(parsed.dataUrl)
          ? parsed.dataUrl
          : null
        return { ok: true, dataUrl }
      },
    )
  }

  const listWorkspaceSkills = async (
    request?: CordisXWorkspaceSkillsRequest,
  ): Promise<CordisXWorkspaceSkillsResult> => {
    const unavailable: CordisXWorkspaceSkillsResult = {
      ok: false,
      error: 'Workspace skills catalog is unavailable',
      code: 'unavailable',
    }
    if (request !== undefined && (typeof request !== 'object' || request === null || Array.isArray(request))) {
      return { ok: false, error: 'Invalid workspace skills request', code: 'invalid-request' }
    }
    const bodyPayload: Record<string, unknown> = {}
    if (request?.workspacePath !== undefined) {
      if (typeof request.workspacePath !== 'string') {
        return { ok: false, error: 'Workspace path must be a string', code: 'invalid-workspace-path' }
      }
      bodyPayload.workspacePath = request.workspacePath
    }
    if (request?.runtimeId !== undefined) {
      if (typeof request.runtimeId !== 'string') {
        return { ok: false, error: 'Runtime id must be a string', code: 'invalid-runtime-id' }
      }
      bodyPayload.runtimeId = request.runtimeId
    }
    if (request?.query !== undefined) {
      if (typeof request.query !== 'string') {
        return { ok: false, error: 'Skill search query must be a string', code: 'invalid-query' }
      }
      bodyPayload.query = request.query
    }
    if (request?.limit !== undefined) {
      if (typeof request.limit !== 'number') {
        return { ok: false, error: 'Skill search limit must be a number', code: 'invalid-limit' }
      }
      bodyPayload.limit = request.limit
    }
    return await withRequest(
      10_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/workspace/skills', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(bodyPayload),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXWorkspaceSkillsResult | undefined
        if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') return unavailable
        if (parsed.ok) {
          return Array.isArray(parsed.skills) ? parsed : unavailable
        }
        return typeof parsed.error === 'string' && typeof parsed.code === 'string' ? parsed : unavailable
      },
    )
  }

  const resolveWorkspaceGitMetaBridge = async (
    request: CordisXWorkspaceGitMetaRequest,
  ): Promise<CordisXWorkspaceGitMetaResult> => {
    const unavailable: CordisXWorkspaceGitMetaResult = {
      ok: false,
      items: [],
      error: 'Workspace git metadata is unavailable',
    }
    if (
      !request
      || typeof request !== 'object'
      || !Array.isArray(request.paths)
      || !request.paths.every(entry => typeof entry === 'string')
      || (request.nodeId !== undefined && typeof request.nodeId !== 'string')
    ) {
      return { ok: false, items: [], error: 'Invalid workspace git-meta request' }
    }
    if (request.paths.length === 0) {
      return { ok: true, items: [] }
    }
    const bodyPayload: Record<string, unknown> = { paths: [...request.paths] }
    if (request.nodeId !== undefined && request.nodeId.trim().length > 0) {
      bodyPayload.nodeId = request.nodeId.trim()
    }
    return await withRequest(
      10_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/workspace/git-meta', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(bodyPayload),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXWorkspaceGitMetaResult | undefined
        if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') return unavailable
        if (parsed.ok) {
          return Array.isArray(parsed.items) ? { ok: true, items: parsed.items } : unavailable
        }
        return {
          ok: false,
          items: Array.isArray(parsed.items) ? parsed.items : [],
          ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
        }
      },
    )
  }

  const cloneWorkspaceRepoBridge = async (
    request: CordisXWorkspaceGitCloneRequest,
  ): Promise<CordisXWorkspaceGitCloneResult> => {
    const unavailable: CordisXWorkspaceGitCloneResult = {
      ok: false,
      code: 'clone-failed',
      error: 'Repository clone is unavailable',
    }
    if (
      !request
      || typeof request !== 'object'
      || typeof request.originUrl !== 'string'
      || request.originUrl.trim().length === 0
      || (request.targetDir !== undefined && typeof request.targetDir !== 'string')
      || (request.repoName !== undefined && typeof request.repoName !== 'string')
    ) {
      return { ok: false, code: 'invalid-origin', error: 'Invalid workspace git-clone request' }
    }
    const bodyPayload: Record<string, unknown> = { originUrl: request.originUrl }
    if (request.targetDir !== undefined && request.targetDir.trim().length > 0) {
      bodyPayload.targetDir = request.targetDir
    }
    if (request.repoName !== undefined && request.repoName.trim().length > 0) {
      bodyPayload.repoName = request.repoName
    }
    return await withRequest(
      130_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/workspace/git-clone', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(bodyPayload),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        const parsed = await response.json().catch(() => undefined) as CordisXWorkspaceGitCloneResult | undefined
        if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') return unavailable
        if (parsed.ok) {
          if (typeof parsed.path !== 'string') return unavailable
          return {
            ok: true,
            path: parsed.path,
            alreadyExisted: parsed.alreadyExisted === true,
          }
        }
        return {
          ok: false,
          ...(typeof parsed.code === 'string' ? { code: parsed.code } : {}),
          ...(typeof parsed.error === 'string' ? { error: parsed.error } : { error: 'Repository clone failed' }),
        }
      },
    )
  }

  const previewBlobs = new Map<string, { readonly objectUrl: string; readonly mediaType: string }>()
  const previewAttachment = async (
    request: CordisXAttachmentPreviewRequest,
  ): Promise<CordisXAttachmentPreviewResult> => {
    const unavailable: CordisXAttachmentPreviewResult = { ok: false, code: 'unavailable' }
    if (!request || typeof request !== 'object') return { ok: false, code: 'invalid-request' }
    const payload: Record<string, unknown> = {}
    if (typeof request.stagedId === 'string' && request.stagedId) {
      payload.stagedId = request.stagedId
      if (typeof request.stagedProfileId === 'string' && request.stagedProfileId) {
        payload.stagedProfileId = request.stagedProfileId
      }
    }
    if (request.rolloutImage && typeof request.rolloutImage === 'object') {
      payload.rolloutImage = {
        sessionId: request.rolloutImage.sessionId,
        lineOffset: request.rolloutImage.lineOffset,
        imageIndex: request.rolloutImage.imageIndex,
      }
    }
    if (Object.keys(payload).length === 0) return { ok: false, code: 'invalid-request' }
    const cacheKey = JSON.stringify(payload)
    const cached = previewBlobs.get(cacheKey)
    if (cached) {
      previewBlobs.delete(cacheKey)
      previewBlobs.set(cacheKey, cached)
      return { ok: true, objectUrl: cached.objectUrl, mediaType: cached.mediaType }
    }
    return await withRequest(
      15_000,
      unavailable,
      async signal =>
        await input.window.fetch('/api/renderer/attachments/preview', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${currentSessionToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal,
        }),
      async response => {
        if (!response.ok) return { ok: false, code: response.status === 404 ? 'not-found' : 'unavailable' }
        const contentType = response.headers.get('content-type') ?? ''
        const mimeMatch = SAFE_PREVIEW_IMAGE_MIME_RE.exec(contentType)
        if (!mimeMatch) return { ok: false, code: 'invalid-content-type' }
        const blob = await response.blob()
        if (input.isClosed() || blob.size === 0) return unavailable
        const objectUrl = URL.createObjectURL(blob)
        const mediaType = mimeMatch[0].toLowerCase()
        previewBlobs.set(cacheKey, { objectUrl, mediaType })
        while (previewBlobs.size > MAX_PREVIEW_BLOBS) {
          const oldestKey = previewBlobs.keys().next().value
          if (oldestKey === undefined) break
          const oldest = previewBlobs.get(oldestKey)
          previewBlobs.delete(oldestKey)
          if (oldest) URL.revokeObjectURL(oldest.objectUrl)
        }
        return { ok: true, objectUrl, mediaType }
      },
    )
  }

  host[UPLOAD_BINDING] = upload
  host[REMOVE_BINDING] = remove
  host[ATTACHMENT_PREVIEW_BINDING] = previewAttachment
  host[WORKSPACE_SEARCH_BINDING] = searchEntries
  host[WORKSPACE_SKILLS_BINDING] = listWorkspaceSkills
  host[WORKSPACE_GIT_META_BINDING] = resolveWorkspaceGitMetaBridge
  host[WORKSPACE_GIT_CLONE_BINDING] = cloneWorkspaceRepoBridge
  host[CHANNEL_SENDER_AVATAR_BINDING] = resolveChannelSenderAvatar

  const dispose = () => {
    for (const controller of active) controller.abort()
    active.clear()
    for (const entry of previewBlobs.values()) {
      URL.revokeObjectURL(entry.objectUrl)
    }
    previewBlobs.clear()
    if (host[UPLOAD_BINDING] === upload) delete host[UPLOAD_BINDING]
    if (host[REMOVE_BINDING] === remove) delete host[REMOVE_BINDING]
    if (host[ATTACHMENT_PREVIEW_BINDING] === previewAttachment) delete host[ATTACHMENT_PREVIEW_BINDING]
    if (host[WORKSPACE_SEARCH_BINDING] === searchEntries) delete host[WORKSPACE_SEARCH_BINDING]
    if (host[WORKSPACE_SKILLS_BINDING] === listWorkspaceSkills) delete host[WORKSPACE_SKILLS_BINDING]
    if (host[WORKSPACE_GIT_META_BINDING] === resolveWorkspaceGitMetaBridge) delete host[WORKSPACE_GIT_META_BINDING]
    if (host[WORKSPACE_GIT_CLONE_BINDING] === cloneWorkspaceRepoBridge) delete host[WORKSPACE_GIT_CLONE_BINDING]
    if (host[CHANNEL_SENDER_AVATAR_BINDING] === resolveChannelSenderAvatar) delete host[CHANNEL_SENDER_AVATAR_BINDING]
  }
  return Object.assign(dispose, {
    rebindSession: (nextToken: string) => {
      if (/^[a-f0-9]{64}$/u.test(nextToken)) currentSessionToken = nextToken
    },
  })
}
